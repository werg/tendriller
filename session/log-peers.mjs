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
//
// A device's tabs and processes share its key but each run their own session, links and
// connections: the mesh links each session on its own (`peers.list()` has one entry per session).
// A handle names both (`peerId`, `peerSession`); a call or a transfer addresses the session it
// talks to (the one whose presence is in the call), while a view shows the device once.
export { createIcePolicy, pageIceFetch, parseIceAnswer, ICE_REFRESH_MARGIN_MS, ICE_RETRY_MS } from './ice-policy.mjs';

const invalidPeer = () => Object.assign(Error('Expected a peer device key'), { code: 'LOG_RTC_PEER_INVALID' });
const invalidSession = () => Object.assign(Error('Expected a peer session id'), { code: 'LOG_RTC_SESSION_INVALID' });
const PEER_KEY = /^[0-9a-f]{64,4000}$/u;
const SESSION = /^[0-9a-f]{32}$/u;
/** One session of a device: a link always names the session it is for. */
const memberKey = (peer, session) => `${peer}:${session}`;
const sessionArg = session => {
  if (typeof session !== 'string' || !SESSION.test(session)) throw invalidSession();
  return session;
};

/**
 * Links asked for by this session's own code (a call's participants), kept beside the mesh's
 * neighbourhood until released: `hold(peer, session)` resolves once the link to that session of
 * `peer` is open; `release(peer, session)` drops one
 * hold (each hold counts).
 */
export function peerHolds(app) {
  const holds = new Map(); // memberKey -> { peer, session, count, stop }
  return Object.freeze({
    async hold(peer, session) {
      if (typeof peer !== 'string' || !PEER_KEY.test(peer)) throw invalidPeer();
      const only = sessionArg(session);
      const key = memberKey(peer, only);
      let held = holds.get(key);
      if (!held) holds.set(key, held = { peer, session: only, count: 0, stop: new AbortController() });
      held.count++;
      try {
        await app.peers.connect(peer, { signal: held.stop.signal, session: only });
      } catch (error) {
        if (holds.get(key) === held && --held.count === 0) { holds.delete(key); held.stop.abort(); }
        throw error;
      }
    },
    release(peer, session) {
      let key;
      try { key = memberKey(peer, sessionArg(session)); } catch { return; }
      const held = holds.get(key);
      if (!held) return;
      if (--held.count <= 0) { holds.delete(key); held.stop.abort(); }
    },
    held: () => [...holds.values()].map(({ peer, session }) => Object.freeze({ peer, session })),
    close() { for (const held of holds.values()) held.stop.abort(); holds.clear(); },
  });
}

function createManualPeerManager(app, { ice, endpoint }) {
  const offers = new Map(); // offerId -> PendingManualPeerOffer
  const detaches = new Set();
  let offerSeq = 0;
  let rtcPromise = null;
  const loadRtc = () => (rtcPromise ??= import('@chronolog/peer-session/webrtc').catch(err => { rtcPromise = null; throw err; }));
  const requireEndpoint = () => {
    if (!endpoint) throw Object.assign(Error('WebRTC endpoint unavailable in this tab.'), { code: 'LOG_RTC_UNAVAILABLE' });
    return endpoint;
  };
  const attach = conn => { detaches.add(app.peers.attach(conn)); };
  const iceOption = async () => {
    const configuration = await ice?.ice?.().catch(() => undefined);
    return configuration ? { configuration } : {};
  };

  return Object.freeze({
    async offer(options = {}) {
      const { createManualPeerOffer } = await loadRtc();
      const pending = await createManualPeerOffer(app, {
        endpoint: requireEndpoint(),
        ...(await iceOption()),
        ...(options?.peer ? { peer: options.peer } : {}),
        ...(Number.isFinite(options?.ttlMs) ? { ttlMs: options.ttlMs } : {}),
      });
      const offerId = `manual-${++offerSeq}`;
      offers.set(offerId, pending);
      return { offerId, token: pending.token, expiresAtMs: pending.expiresAtMs };
    },
    async complete(offerId, answerToken) {
      const pending = offers.get(offerId);
      if (!pending) throw Object.assign(Error('Manual WebRTC offer not found or expired.'), { code: 'LOG_RTC_MANUAL_UNKNOWN_OFFER' });
      offers.delete(offerId);
      const conn = await pending.complete(String(answerToken ?? '').trim());
      attach(conn);
      return { peer: conn.peer, peerSession: conn.peerSession };
    },
    async cancel(offerId) {
      const pending = offers.get(offerId);
      if (!pending) return false;
      offers.delete(offerId);
      await pending.cancel().catch(() => {});
      return true;
    },
    async accept(offerToken, options = {}) {
      const { acceptManualPeerOffer } = await loadRtc();
      const answered = await acceptManualPeerOffer(app, String(offerToken ?? '').trim(), {
        endpoint: requireEndpoint(),
        ...(await iceOption()),
        ...(Number.isFinite(options?.ttlMs) ? { ttlMs: options.ttlMs } : {}),
      });
      void answered.connected.then(attach).catch(() => {});
      return { token: answered.token, peer: answered.peer, peerSession: answered.peerSession, expiresAtMs: answered.expiresAtMs };
    },
    close() {
      for (const pending of offers.values()) void pending.cancel().catch(() => {});
      offers.clear();
      for (const detach of detaches) void Promise.resolve(detach()).catch(() => {});
      detaches.clear();
    },
  });
}

/**
 * The owner extensions a page session serves for its links (a page Worker to its tab; the agent
 * program to an attached terminal):
 * - `peers.connect(peer, session)`: hold a link to that session of `peer` (resolves once open);
 *   `peers.release(peer, session)`;
 * - `peers.ice()`: the ICE policy's status (`{ turn, sfuAvailable, expiresAtMs, error }`), and
 *   `peers.iceConfiguration()`: the configuration a dial would use now (the call SFU's own
 *   connection takes it); each change of the status is pushed as `{ topic: 'peers.ice', status }`;
 * - `peers.manualOffer` / `peers.manualAccept` / `peers.manualComplete` / `peers.manualCancel`:
 *   serverless out-of-band WebRTC handshakes (`clrtc1.*` tokens) pinned into `app.peers`.
 * Which peers are linked comes with the session itself (`session.peers`).
 */
export function logPeerExtensions(app, /** @type {{ ice?: any, endpoint?: any }} */ { ice, endpoint = null } = {}) {
  const holds = peerHolds(app);
  const manual = createManualPeerManager(app, { ice, endpoint });
  return {
    methods: {
      'peers.connect': async (peer, session) => { await holds.hold(peer, session); return true; },
      'peers.release': (peer, session) => { holds.release(peer, session); return true; },
      'peers.ice': () => ice.status(),
      'peers.iceConfiguration': () => ice.ice(),
      'peers.manualOffer': options => manual.offer(options),
      'peers.manualComplete': (offerId, answerToken) => manual.complete(offerId, answerToken),
      'peers.manualCancel': offerId => manual.cancel(offerId),
      'peers.manualAccept': (offerToken, options) => manual.accept(offerToken, options),
    },
    access: {
      'peers.connect': 'read',
      'peers.release': 'read',
      'peers.ice': 'read',
      'peers.iceConfiguration': 'read',
      'peers.manualOffer': 'read',
      'peers.manualComplete': 'read',
      'peers.manualCancel': 'read',
      'peers.manualAccept': 'read',
    },
    subscribe: emit => ice.onChange(status => emit({ topic: 'peers.ice', status })),
    close: () => {
      holds.close();
      manual.close();
    },
  };
}

/**
 * The page's direct peers as native code sees them (the agent program's `owner.rtc`): the open
 * links with their Werift media, `app:*` streams and live lanes (`peers()`, `getPeer(peer,
 * session)`, `onPeer`; one handle per linked session), `connect(peer, session)` /
 * `release(peer, session)` to hold a link beside the neighbourhood, and the ICE status.
 */
export function nativePeerHandles(app, /** @type {{ ice?: any }} */ { ice } = {}) {
  const holds = peerHolds(app);
  const handles = new Map(); // memberKey -> handle of that session's current connection
  const listeners = new Set();
  let counter = 0;
  const handleOf = (peer, session, connection) => Object.freeze({
    peerId: peer,
    peerSession: session,
    connectionId: `link-${++counter}`,
    transportKind: 'direct',
    media: connection.session.media,
    streams: connection.session.streams,
    live: connection.live,
    signal: connection.signal,
  });
  const emit = (type, peer) => { for (const listener of [...listeners]) { try { listener({ type, peer }); } catch { /* Observers are isolated. */ } } };
  const sync = () => {
    const linked = new Map(app.peers.list().map(info => [memberKey(info.peer, info.session), info]));
    for (const [key, handle] of handles) {
      const connection = app.peers.connection(handle.peerId, handle.peerSession);
      if (!linked.has(key) || !connection || connection.signal !== handle.signal) { handles.delete(key); emit('disconnected', handle); }
    }
    for (const [key, info] of linked) {
      if (handles.has(key)) continue;
      const connection = app.peers.connection(info.peer, info.session);
      if (!connection?.session) continue;
      const handle = handleOf(info.peer, info.session, connection);
      handles.set(key, handle);
      emit('connected', handle);
    }
  };
  /** The handle of `session` of `peer`. */
  const getPeer = (peer, session) => handles.get(memberKey(peer, session));
  const stop = app.peers.onChange(sync);
  sync();
  return Object.freeze({
    peers: () => [...handles.values()],
    getPeer,
    onPeer(listener) {
      listeners.add(listener);
      for (const peer of handles.values()) { try { listener({ type: 'connected', peer }); } catch {} }
      return () => { listeners.delete(listener); };
    },
    async connect(peer, session) { await holds.hold(peer, session); sync(); },
    release: (peer, session) => holds.release(peer, session),
    ice: async () => ice?.status() ?? null,
    iceConfiguration: async () => (ice ? ice.ice() : { iceServers: [] }),
    onIce: listener => ice?.onChange(listener) ?? (() => {}),
    close() { stop(); holds.close(); listeners.clear(); handles.clear(); },
  });
}
