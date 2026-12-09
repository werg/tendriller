// Direct WebRTC links between members of a page log: Chronolog's `connectLogPeer` family, one link
// per peer device, opened only when both devices ask for it.
//
// Both sides of a link call `connect(peer)` with the other's key (the call room does so for the
// participants of a call); the rendezvous runs over the log's signed `rtc` signals and Chronolog
// refuses a peer the log does not let read (`LOG_RTC_NOT_A_MEMBER`) and this device itself
// (`LOG_RTC_SELF`). A link whose peer stops being a reader is closed. A peer with no link stays on
// the page's relay (its log service): `links()` says which peers are direct, which are still
// connecting and which fell back, and why.
//
// Where each piece runs:
// - natively (`openNativeLogPeers`, `log-peers-native.mjs`), everything runs in the process that
//   holds the session and its signing key, over `connectNativeLogPeer`;
// - in a browser, the page Worker holds the session: it signs and signals
//   (`connectWorkerLogPeer`) and serves `rtc.connect` / `rtc.links` to its tab
//   (`logPeerExtensions`), while the RTCPeerConnection, media tracks and `app:*` data channels
//   live in the tab (`tabLogPeers` in `browser-rtc.mjs`, `attachment.rtc`).

/** How long a rendezvous and negotiation may take before the attempt fails (`direct_timeout`). */
export const LOG_PEER_TIMEOUT_MS = 30_000;

const closedError = () => Object.assign(Error('LOG_RTC_CLOSED'), { code: 'LOG_RTC_CLOSED' });

/** Why a direct attempt ended without a link: `direct_timeout` or `direct_failed`. */
export function directFailureReason(error) {
  const text = `${error?.code ?? ''} ${error?.name ?? ''} ${error?.message ?? ''}`;
  return /TIMEOUT|TimeoutError|timed out/iu.test(text) ? 'direct_timeout' : 'direct_failed';
}

/**
 * The link registry of one session. `open(peer, { signal, timeoutMs })` opens one connection
 * (resolving with an object carrying `signal` and `close()`); `handle(link)` turns an open link
 * into the peer handle `peers()` lists (natively; a Worker's handles live in its tab).
 */
export function createLogPeerLinks(app, { open, handle = null, timeoutMs = LOG_PEER_TIMEOUT_MS }) {
  const links = new Map(); // peerId -> { peerId, connectionId, phase, reason, stop, connection, handle, pending }
  const linkListeners = new Set(), peerListeners = new Set();
  let counter = 0, closed = false;

  const row = link => Object.freeze({
    peerId: link.peerId,
    connectionId: link.connectionId,
    phase: link.phase,
    kind: link.phase === 'connected' ? 'direct' : link.phase === 'failed' ? 'relay' : 'unknown',
    reason: link.phase === 'failed' ? link.reason : null,
  });
  const rows = () => [...links.values()].map(row);
  const emitLinks = () => {
    const value = rows();
    for (const listener of [...linkListeners]) { try { listener(value); } catch { /* Observers are isolated. */ } }
  };
  const emitPeer = (type, peer) => {
    for (const listener of [...peerListeners]) { try { listener({ type, peer }); } catch { /* Observers are isolated. */ } }
  };
  // A closed connection leaves the registry (only the link it belongs to: a newer one may be up).
  const retire = link => {
    if (links.get(link.peerId) !== link) return;
    links.delete(link.peerId);
    link.stop.abort(closedError());
    emitLinks();
    if (link.handle) emitPeer('disconnected', link.handle);
  };

  function connect(peerId) {
    if (closed || app.signal?.aborted) return Promise.reject(closedError());
    const current = links.get(peerId);
    if (current?.phase === 'connected') return Promise.resolve();
    if (current?.phase === 'connecting') return current.pending;
    const link = { peerId, connectionId: `link-${++counter}`, phase: 'connecting', reason: null, stop: new AbortController(), connection: null, handle: null };
    links.set(peerId, link);
    emitLinks();
    link.pending = (async () => {
      let connection;
      try {
        connection = await open(peerId, { signal: link.stop.signal, timeoutMs });
      } catch (error) {
        if (links.get(peerId) === link) { link.phase = 'failed'; link.reason = directFailureReason(error); emitLinks(); }
        throw error;
      }
      if (links.get(peerId) !== link || link.stop.signal.aborted) {
        await connection.close().catch(() => {});
        throw closedError();
      }
      link.connection = connection;
      link.phase = 'connected';
      link.handle = handle ? handle(link) : null;
      connection.signal.addEventListener('abort', () => retire(link), { once: true });
      emitLinks();
      if (link.handle) emitPeer('connected', link.handle);
      if (connection.signal.aborted) retire(link);
    })();
    link.pending.catch(() => {});
    return link.pending;
  }

  function disconnect(peerId) {
    const link = links.get(peerId);
    if (!link) return Promise.resolve();
    const connection = link.connection;
    retire(link);
    return connection ? connection.close().catch(() => {}) : Promise.resolve();
  }

  // Members only: a peer the log no longer lets read loses its link.
  const stopChange = typeof app.onChange === 'function' ? app.onChange(() => {
    for (const link of [...links.values()]) if (link.phase !== 'failed' && !app.isReader(link.peerId)) void disconnect(link.peerId);
  }) : () => {};

  async function close() {
    if (closed) return;
    closed = true;
    try { stopChange?.(); } catch {}
    await Promise.all([...links.keys()].map(disconnect));
    linkListeners.clear(); peerListeners.clear();
  }
  app.signal?.addEventListener?.('abort', () => { void close(); }, { once: true });

  const handles = () => [...links.values()].filter(link => link.phase === 'connected' && link.handle).map(link => link.handle);
  return Object.freeze({
    connect,
    disconnect,
    links: rows,
    onLinks(listener) { linkListeners.add(listener); return () => { linkListeners.delete(listener); }; },
    peers: handles,
    getPeer: peerId => { const link = links.get(peerId); return link?.phase === 'connected' ? link.handle ?? undefined : undefined; },
    onPeer(listener) {
      peerListeners.add(listener);
      for (const peer of handles()) { try { listener({ type: 'connected', peer }); } catch {} }
      return () => { peerListeners.delete(listener); };
    },
    close,
  });
}

/**
 * The owner extensions a page Worker serves its tab for its links: `rtc.connect(peer)` (resolves
 * once the tab holds the connection) and `rtc.links()`, with each change pushed as
 * `{ topic: 'rtc', links }`.
 */
export function logPeerExtensions(links) {
  return {
    methods: {
      'rtc.connect': async peerId => {
        if (typeof peerId !== 'string') throw Object.assign(Error('rtc.connect takes a peer device key'), { code: 'LOG_RTC_PEER_INVALID' });
        await links.connect(peerId);
        return true;
      },
      'rtc.links': () => links.links(),
    },
    access: { 'rtc.connect': 'read', 'rtc.links': 'read' },
    subscribe: emit => links.onLinks(value => emit({ topic: 'rtc', links: value })),
  };
}
