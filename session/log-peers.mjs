// Direct links between members of a page log: Chronolog's peer mesh (`LogApplicationSession.open({
// peers })`, docs/PEER_CONNECTIONS.md). Every page session runs it: each device links its ring
// neighbourhood among the online readers, the members of each topic group it joined (a shared
// window), and the peers it asks for (a call's participants). Facts and signed signals ride the
// links; the log service notarizes, and relays what no link reaches.
//
// Where each piece runs:
// - natively (the agent program), the session holds its connections: `nativePeerHandles(app)`
//   gives their media, `app:*` streams and live lanes;
// - in a browser, the page Worker holds the session and the mesh: it signs and signals
//   (`connectWorkerLogPeer`) over `peers.endpoint`, and the tab holds every RTCPeerConnection, its
//   tracks and data channels (`startTabRtcHost` / `tabLogPeers` in `browser-rtc.mjs`).
// Both ends take their ICE configuration from the page's one ICE policy (`ice-policy.mjs`).
export { createIcePolicy, pageIceFetch, parseIceAnswer, ICE_REFRESH_MARGIN_MS, ICE_RETRY_MS } from './ice-policy.mjs';

const invalidPeer = () => Object.assign(Error('Expected a peer device key'), { code: 'LOG_RTC_PEER_INVALID' });
const PEER_KEY = /^[0-9a-f]{64,4000}$/u;

/**
 * Links asked for by this session's own code (a call's participants), kept beside the mesh's
 * neighbourhood until released: `hold(peer)` resolves once the link is open; `release(peer)`
 * drops one hold (each hold counts).
 */
export function peerHolds(app) {
  const holds = new Map(); // peer -> { count, stop }
  return Object.freeze({
    async hold(peer) {
      if (typeof peer !== 'string' || !PEER_KEY.test(peer)) throw invalidPeer();
      let held = holds.get(peer);
      if (!held) holds.set(peer, held = { count: 0, stop: new AbortController() });
      held.count++;
      try {
        await app.peers.connect(peer, { signal: held.stop.signal });
      } catch (error) {
        if (holds.get(peer) === held && --held.count === 0) { holds.delete(peer); held.stop.abort(); }
        throw error;
      }
    },
    release(peer) {
      const held = holds.get(peer);
      if (!held) return;
      if (--held.count <= 0) { holds.delete(peer); held.stop.abort(); }
    },
    held: () => [...holds.keys()],
    close() { for (const held of holds.values()) held.stop.abort(); holds.clear(); },
  });
}

/**
 * The owner extensions a page session serves for its links (a page Worker to its tab; the agent
 * program to an attached terminal):
 * - `peers.connect(peer)`: hold a link to `peer` (resolves once open); `peers.release(peer)`;
 * - `peers.ice()`: the ICE policy's status (`{ turn, sfuAvailable, expiresAtMs, error }`), and
 *   `peers.iceConfiguration()`: the configuration a dial would use now (the call SFU's own
 *   connection takes it); each change of the status is pushed as `{ topic: 'peers.ice', status }`.
 * Which peers are linked comes with the session itself (`session.peers`).
 */
export function logPeerExtensions(app, { ice }) {
  const holds = peerHolds(app);
  return {
    methods: {
      'peers.connect': async peer => { await holds.hold(peer); return true; },
      'peers.release': peer => { holds.release(peer); return true; },
      'peers.ice': () => ice.status(),
      'peers.iceConfiguration': () => ice.ice(),
    },
    access: { 'peers.connect': 'read', 'peers.release': 'read', 'peers.ice': 'read', 'peers.iceConfiguration': 'read' },
    subscribe: emit => ice.onChange(status => emit({ topic: 'peers.ice', status })),
    close: () => holds.close(),
  };
}

/**
 * The page's direct peers as native code sees them (the agent program's `owner.rtc`): the open
 * links with their Werift media, `app:*` streams and live lanes (`peers()`, `getPeer`, `onPeer`),
 * `connect(peer)` / `release(peer)` to hold a link beside the neighbourhood, and the ICE status.
 */
export function nativePeerHandles(app, { ice } = {}) {
  const holds = peerHolds(app);
  const handles = new Map(); // peer -> handle of its current connection
  const listeners = new Set();
  let counter = 0;
  const handleOf = (peer, connection) => Object.freeze({
    peerId: peer,
    connectionId: `link-${++counter}`,
    transportKind: 'direct',
    media: connection.session.media,
    streams: connection.session.streams,
    live: connection.live,
    signal: connection.signal,
  });
  const emit = (type, peer) => { for (const listener of [...listeners]) { try { listener({ type, peer }); } catch { /* Observers are isolated. */ } } };
  const sync = () => {
    const linked = new Set(app.peers.list().map(info => info.peer));
    for (const [peer, handle] of handles) {
      const connection = app.peers.connection(peer);
      if (!linked.has(peer) || !connection || connection.signal !== handle.signal) { handles.delete(peer); emit('disconnected', handle); }
    }
    for (const peer of linked) {
      if (handles.has(peer)) continue;
      const connection = app.peers.connection(peer);
      if (!connection?.session) continue;
      const handle = handleOf(peer, connection);
      handles.set(peer, handle);
      emit('connected', handle);
    }
  };
  const stop = app.peers.onChange(sync);
  sync();
  return Object.freeze({
    peers: () => [...handles.values()],
    getPeer: peer => handles.get(peer),
    onPeer(listener) {
      listeners.add(listener);
      for (const peer of handles.values()) { try { listener({ type: 'connected', peer }); } catch {} }
      return () => { listeners.delete(listener); };
    },
    async connect(peer) { await holds.hold(peer); sync(); },
    release: peer => holds.release(peer),
    ice: async () => ice?.status() ?? null,
    iceConfiguration: async () => (ice ? ice.ice() : { iceServers: [] }),
    onIce: listener => ice?.onChange(listener) ?? (() => {}),
    close() { stop(); holds.close(); listeners.clear(); handles.clear(); },
  });
}
