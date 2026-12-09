import { connectWorkerLogPeer, serveWorkerWebRtcConnections } from '@chronolog/peer-session/webrtc';

export const BROWSER_RTC_PROTOCOL = 'tendriller/browser-rtc-provider/v2';
export const MAX_RTC_MESSAGE_BYTES = 2 * 1024 * 1024 + 65536;

export function checkRtcMessage(value) {
  let bytes = 0, nodes = 0; const seen = new Set();
  function visit(item, depth) {
    if (++nodes > 65536 || depth > 32) throw Error('RTC_MESSAGE_LIMIT');
    if (typeof item === 'string') bytes += new TextEncoder().encode(item).length;
    else if (item instanceof Uint8Array || item instanceof ArrayBuffer) bytes += item.byteLength;
    else if (typeof item === 'bigint') bytes += item.toString().length;
    else if (item === null || item === undefined || ['boolean', 'number'].includes(typeof item)) bytes += 16;
    else if (typeof item === 'object') {
      if (seen.has(item) || (!Array.isArray(item) && ![Object.prototype, null].includes(Object.getPrototypeOf(item)))) throw Error('RTC_MESSAGE_INVALID');
      seen.add(item);
      for (const [key, child] of Object.entries(item)) { bytes += key.length * 3; visit(child, depth + 1); }
      seen.delete(item);
    } else throw Error('RTC_MESSAGE_INVALID');
    if (bytes > MAX_RTC_MESSAGE_BYTES) throw Error('RTC_MESSAGE_LIMIT');
  }
  visit(value, 0);
}

/**
 * Demultiplexes a single 1:1 Worker <-> active-tab channel into an isolated RTC endpoint.
 * All WebRTC PeerConnections, MediaStreamTracks and `app:*` DataChannels live directly
 * in the active tab; only bounded opaque sync/signal/renegotiation frames cross to the Worker.
 */
export function createTabRtcEndpoint(port, { signal } = {}) {
  const endpoint = new EventTarget();
  let closed = false;
  const onMessage = ({ data }) => {
    if (closed || data?.protocol !== BROWSER_RTC_PROTOCOL || data.type !== 'rtc') return;
    endpoint.dispatchEvent(new MessageEvent('message', { data: data.payload }));
  };
  endpoint.postMessage = payload => {
    if (closed) return;
    checkRtcMessage(payload);
    port.postMessage({ protocol: BROWSER_RTC_PROTOCOL, type: 'rtc', payload });
  };
  const close = () => {
    if (closed) return;
    closed = true;
    port.removeEventListener('message', onMessage);
    signal?.removeEventListener('abort', close);
    endpoint.dispatchEvent(new Event('close'));
  };
  endpoint.close = close;
  port.addEventListener('message', onMessage);
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) close();
  return endpoint;
}

/** Tab-side 1:1 RTC host: returns the WorkerWebRtcServer (getPeer, peers, onPeer, closeNow, close). */
export function startTabRtcHost(port, { signal, createPeerConnection, onNetworkChange } = {}) {
  const endpoint = createTabRtcEndpoint(port, { signal });
  const liveConnections = new Set();
  const baseCreatePeerConnection = createPeerConnection ?? (config => new globalThis.RTCPeerConnection(config));
  const trackedCreatePeerConnection = config => {
    const pc = baseCreatePeerConnection(config);
    if (pc && typeof pc.close === 'function') {
      liveConnections.add(pc);
      const forget = () => {
        if (pc.connectionState === 'closed' || pc.signalingState === 'closed') {
          liveConnections.delete(pc);
          pc.removeEventListener?.('connectionstatechange', forget);
          pc.removeEventListener?.('signalingstatechange', forget);
        }
      };
      pc.addEventListener?.('connectionstatechange', forget);
      pc.addEventListener?.('signalingstatechange', forget);
    }
    return pc;
  };
  const server = serveWorkerWebRtcConnections(endpoint, {
    signal,
    createPeerConnection: trackedCreatePeerConnection,
  });
  const notifyNetwork = () => {
    if (signal?.aborted) return;
    try { port.postMessage({ protocol: BROWSER_RTC_PROTOCOL, type: 'network-change' }); } catch { /* Worker closed. */ }
    try { onNetworkChange?.(); } catch { /* Observer error isolated. */ }
  };
  const onVisibility = () => {
    if (globalThis.document?.visibilityState === 'visible') notifyNetwork();
  };
  const network = globalThis.navigator?.connection;
  const doc = globalThis.document;
  for (const name of ['online', 'pageshow', 'focus']) globalThis.addEventListener?.(name, notifyNetwork);
  doc?.addEventListener?.('visibilitychange', onVisibility);
  doc?.addEventListener?.('resume', notifyNetwork);
  network?.addEventListener?.('change', notifyNetwork);
  const cleanupListeners = () => {
    for (const name of ['online', 'pageshow', 'focus']) globalThis.removeEventListener?.(name, notifyNetwork);
    doc?.removeEventListener?.('visibilitychange', onVisibility);
    doc?.removeEventListener?.('resume', notifyNetwork);
    network?.removeEventListener?.('change', notifyNetwork);
  };
  const closeNow = () => {
    cleanupListeners();
    endpoint.close();
    for (const pc of liveConnections) {
      try { pc.close(); } catch { /* Best-effort synchronous unload close. */ }
    }
    liveConnections.clear();
  };
  signal?.addEventListener('abort', closeNow, { once: true });
  return Object.freeze({
    getPeer: peerId => server.getPeer(peerId),
    peers: () => server.peers(),
    onPeer: listener => server.onPeer(listener),
    closeNow,
    async close() {
      closeNow();
      await server.close();
    },
  });
}

/**
 * Worker side of the tab's RTC host: `connectLogPeer(app, options)` opens a direct link to another
 * member of the page log (Chronolog `connectWorkerLogPeer`): the Worker signs and signals, the
 * tab connects. The tab's network changes wake the Worker.
 */
export function createWorkerRtcOpener(scope, { signal, onNetworkChange } = {}) {
  const endpoint = createTabRtcEndpoint(scope, { signal });
  const onMessage = ({ data }) => {
    if (data?.protocol === BROWSER_RTC_PROTOCOL && data.type === 'network-change') {
      try { void Promise.resolve(onNetworkChange?.()).catch(() => {}); } catch { /* Isolate recovery errors. */ }
    }
  };
  scope.addEventListener('message', onMessage);
  const close = () => {
    scope.removeEventListener('message', onMessage);
    endpoint.close();
  };
  signal?.addEventListener('abort', close, { once: true });
  return {
    connectLogPeer: (app, options) => connectWorkerLogPeer(app, endpoint, options),
    close,
  };
}

/** How long the tab waits for its Worker to open a link (the Worker's own attempt is bounded at 30 s). */
const CONNECT_CALL_MS = 45_000;

/**
 * The page's direct peers as tab code sees them (`attachment.rtc`): the connections the tab holds
 * (`peers()`, `getPeer`, `onPeer`, each with `media` and `streams`), and `connect(peerKey)`, which
 * asks the Worker that owns `session` to open a link (`rtc.connect`, `session/log-peers.mjs`).
 * It resolves once the tab holds the connection and rejects with the Worker's reason
 * (`LOG_RTC_NOT_A_MEMBER`, `LOG_RTC_SELF`, a timeout) when the peer stays on the relay.
 */
export function tabLogPeers(host, session) {
  const whenListed = (peerId, signal) => new Promise(resolve => {
    if (host.getPeer(peerId)) { resolve(); return; }
    const off = host.onPeer(({ type, peer }) => { if (type === 'connected' && peer.peerId === peerId) { off(); resolve(); } });
    signal.addEventListener('abort', () => { off(); resolve(); }, { once: true });
  });
  return Object.freeze({
    peers: () => host.peers(),
    getPeer: peerId => host.getPeer(peerId),
    onPeer: listener => host.onPeer(listener),
    async connect(peerId) {
      await session.extensions.call('rtc.connect', [peerId], { timeoutMs: CONNECT_CALL_MS });
      // The Worker's answer and the tab's connection arrive over different channels
      await whenListed(peerId, AbortSignal.timeout(5_000));
    },
  });
}
