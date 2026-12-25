import { serveWorkerWebRtcConnections } from '@chronolog/peer-session/browser';

/** @typedef {import('@chronolog/peer-session/webrtc').ApplicationWorkerEndpoint} ApplicationWorkerEndpoint */
/** @typedef {import('@chronolog/peer-session/webrtc').PagePeerHandle} PagePeerHandle */
/** @typedef {import('@chronolog/peer-session/webrtc').RtcPeerConnection} RtcPeerConnection */
/** @typedef {import('./ice-policy.mjs').IcePolicyStatus} IcePolicyStatus */
/** @typedef {ApplicationWorkerEndpoint & { dispatchEvent(event: Event): boolean, close(): void }} RtcEndpoint One side of the tab-Worker RTC channel. */
/** @typedef {ReturnType<typeof startTabRtcHost>} TabRtcHost */
/** @typedef {(event: { readonly type: 'connected' | 'disconnected', readonly peer: PagePeerHandle }) => void} PagePeerListener */
/**
 * The page's direct peers as tab code sees them (`attachment.rtc`).
 * @typedef {object} TabLogPeers
 * @property {() => readonly PagePeerHandle[]} peers Every connection this tab holds: one per linked session of a device (`peerSession`).
 * @property {(peerId: string, peerSession: string) => PagePeerHandle | undefined} getPeer The connection to `peerSession` of `peerId`.
 * @property {(listener: PagePeerListener) => () => void} onPeer
 * @property {(peerId: string, peerSession: string) => Promise<void>} connect Hold a direct link to one session of another member (its
 *   device key and `peerSession`: the tab in the call, as its presence member names it) beside the mesh's own; resolves once this
 *   tab holds it. Rejects with `LOG_RTC_NOT_A_MEMBER`, `LOG_RTC_SELF` or a timeout, and the peer stays on the relay. Each `connect`
 *   is undone by one `release` with the same arguments.
 * @property {(peerId: string, peerSession: string) => Promise<unknown>} release
 * @property {() => Promise<IcePolicyStatus>} ice The page's ICE policy: TURN, whether the call SFU is available, and why the host's policy is unavailable.
 * @property {() => Promise<RTCConfiguration>} iceConfiguration The configuration a dial would use now (the call SFU's own connection takes it).
 * @property {(listener: (status: IcePolicyStatus) => void) => () => void} onIce
 */

export const BROWSER_RTC_PROTOCOL = 'tendriller/browser-rtc-provider/v2';
export const MAX_RTC_MESSAGE_BYTES = 2 * 1024 * 1024 + 65536;

/** Zero-allocation UTF-8 byte length for a JS string. @param {string} s */
function utf8ByteLength(s) {
  let len = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) len += 1;
    else if (c < 0x800) len += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { len += 4; i++; continue; }
      len += 3;
    } else len += 3;
  }
  return len;
}

/** @param {unknown} value */
export function checkRtcMessage(value) {
  let bytes = 0, nodes = 0; const seen = new Set();
  /** @param {unknown} item @param {number} depth */
  function visit(item, depth) {
    if (++nodes > 65536 || depth > 32) throw Error('RTC_MESSAGE_LIMIT');
    if (typeof item === 'string') bytes += utf8ByteLength(item);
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
 * @param {ApplicationWorkerEndpoint} port
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {RtcEndpoint}
 */
export function createTabRtcEndpoint(port, { signal } = {}) {
  const endpoint = /** @type {RtcEndpoint} */ (/** @type {unknown} */ (new EventTarget()));
  let closed = false;
  const onMessage = (/** @type {MessageEvent} */ { data }) => {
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

/**
 * Tab-side 1:1 RTC host: returns the WorkerWebRtcServer (getPeer, peers, onPeer, closeNow, close).
 * @param {ApplicationWorkerEndpoint} port
 * @param {{ signal?: AbortSignal, createPeerConnection?: (configuration: RTCConfiguration) => RtcPeerConnection, onNetworkChange?: () => void }} [options]
 */
export function startTabRtcHost(port, { signal, createPeerConnection, onNetworkChange } = {}) {
  const endpoint = createTabRtcEndpoint(port, { signal });
  /** @type {Set<RtcPeerConnection>} */
  const liveConnections = new Set();
  const baseCreatePeerConnection = createPeerConnection ?? (config => new globalThis.RTCPeerConnection(config));
  const trackedCreatePeerConnection = (/** @type {RTCConfiguration} */ config) => {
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
  // The Network Information API: in Chromium only, and not in the DOM library's types
  const network = /** @type {{ connection?: Partial<EventTarget> } | undefined} */ (globalThis.navigator)?.connection;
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
    getPeer: (/** @type {string} */ peerId, /** @type {string | null | undefined} */ peerSession) => server.getPeer(peerId, peerSession),
    peers: () => server.peers(),
    onPeer: (/** @type {PagePeerListener} */ listener) => server.onPeer(listener),
    closeNow,
    async close() {
      closeNow();
      await server.close();
    },
  });
}

/**
 * Worker side of the tab's RTC host: the endpoint the page session's peer mesh opens its links
 * over (`openLogPage({ peers: { endpoint } })`, Chronolog `connectWorkerLogPeer`): the Worker signs
 * and signals, the tab connects. The tab's network changes wake the Worker.
 * @param {ApplicationWorkerEndpoint} scope
 * @param {{ signal?: AbortSignal, onNetworkChange?: () => unknown }} [options]
 */
export function createWorkerRtcEndpoint(scope, { signal, onNetworkChange } = {}) {
  const endpoint = createTabRtcEndpoint(scope, { signal });
  const onMessage = (/** @type {MessageEvent} */ { data }) => {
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
  return { endpoint, close };
}

/**
 * The page's direct peers as tab code sees them (`attachment.rtc`): every connection the tab holds
 * for the page session's mesh (`peers()`, `getPeer(peerKey, session)`, `onPeer`, each with
 * `peerSession`, `media` and `streams`: one per linked session of a device),
 * `connect(peerKey, session)`, which asks the Worker to hold a link to that member (that session
 * of it: the one in the call) beside the mesh's own (`peers.connect`, `session/log-peers.mjs`) and
 * resolves once the tab holds the connection, and `release(peerKey, session)`. `ice()` / `iceConfiguration()` / `onIce(listener)` read the page's ICE
 * policy (TURN, whether the call SFU is available, and why the host's policy is unavailable).
 * @param {Pick<TabRtcHost, 'getPeer' | 'peers' | 'onPeer'>} host
 * @param {Pick<import('@chronolog/peer-session/log-service').RemoteLogApplication, 'extensions'>} session
 * @returns {TabLogPeers}
 */
export function tabLogPeers(host, session) {
  const whenListed = (/** @type {string} */ peerId, /** @type {string} */ peerSession, /** @type {AbortSignal} */ signal) => new Promise((/** @type {(value: void) => void} */ resolve) => {
    if (host.getPeer(peerId, peerSession)) { resolve(); return; }
    const off = host.onPeer(({ type, peer }) => {
      if (type === 'connected' && peer.peerId === peerId && peer.peerSession === peerSession) { off(); resolve(); }
    });
    signal.addEventListener('abort', () => { off(); resolve(); }, { once: true });
  });
  return Object.freeze({
    peers: () => host.peers(),
    getPeer: (/** @type {string} */ peerId, /** @type {string} */ peerSession) => host.getPeer(peerId, peerSession),
    onPeer: (/** @type {PagePeerListener} */ listener) => host.onPeer(listener),
    async connect(/** @type {string} */ peerId, /** @type {string} */ peerSession) {
      // The Worker's own attempt is bounded at 30 s
      await session.extensions.call('peers.connect', [peerId, peerSession]);
      // The Worker's answer and the tab's connection arrive over different channels
      await whenListed(peerId, peerSession, AbortSignal.timeout(5_000));
    },
    release: (/** @type {string} */ peerId, /** @type {string} */ peerSession) => session.extensions.call('peers.release', [peerId, peerSession]).catch(() => {}),
    ice: () => /** @type {Promise<IcePolicyStatus>} */ (session.extensions.call('peers.ice', [])),
    iceConfiguration: () => /** @type {Promise<RTCConfiguration>} */ (session.extensions.call('peers.iceConfiguration', [])),
    onIce: (/** @type {(status: IcePolicyStatus) => void} */ listener) => session.extensions.subscribe(notice => {
      const message = /** @type {{ topic?: string, status: IcePolicyStatus } | null | undefined} */ (notice);
      if (message?.topic === 'peers.ice') listener(message.status);
    }),
  });
}
