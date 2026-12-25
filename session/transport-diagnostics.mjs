/** @typedef {import('../contract/transport-diagnostics.mjs').TransportDiagnosticOptions} TransportDiagnosticOptions */
/** @typedef {import('../contract/transport-diagnostics.mjs').TransportPeer} TransportPeer */
/** @typedef {import('../contract/transport-diagnostics.mjs').TransportPeerDescription} TransportPeerDescription */
/** @typedef {import('../contract/transport-diagnostics.mjs').TransportDiagnosticSource} TransportDiagnosticSource */
/** @typedef {import('../contract/transport-diagnostics.mjs').TransportDiagnostics} TransportDiagnostics */
/** @typedef {import('../contract/transport-diagnostics.mjs').TransportDiagnosticReport} TransportDiagnosticReport */
/** @typedef {import('../contract/transport-diagnostics.mjs').TransportDiagnosticConnection} TransportDiagnosticConnection */

/**
 * The page's direct links as a bounded local report: which members this device has a direct
 * WebRTC link to and why (a ring neighbour of the page's mesh, a member of a topic group it
 * joined, a link it asked for, or one the peer asked for). It reads them from the page's session
 * (`session.peers`: Chronolog's peer mesh, docs/PEER_CONNECTIONS.md). Local observation only: it
 * never opens a link, sends a probe or reads the host.
 */
export const TRANSPORT_DIAGNOSTIC_PROTOCOL = 'tendriller.transport-diagnostics.v2';
export const TRANSPORT_DIAGNOSTIC_LIMIT = 64;
/** @param {unknown} value @returns {value is string} */
const peer = value => typeof value === 'string' && /^(?:[0-9a-f]{64}|[0-9a-f]{3904})$/.test(value);
/** @param {unknown} value */
const handle = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{1,31}$/.test(value) ? value : null;
/** @param {unknown} value */
const label = value => typeof value === 'string' && value.length <= 64 && /^[^\u0000-\u001f\u007f]+$/u.test(value.trim()) ? value.trim() : null;
/** @param {unknown} value */
const email = value => typeof value === 'string' && value.length <= 254 && /^[^\s@\u0000-\u001f]+@[^\s@\u0000-\u001f]+$/u.test(value) ? value : null;
/** @type {TransportPeer} */
const UNKNOWN_PEER = Object.freeze({ role: 'unknown', handle: null, label: null, email: null, administrator: null });
/** @param {unknown} value */
const admin = value => typeof value === 'boolean' ? value : null;
/**
 * Closed-vocabulary peer description; anything else is an anonymous peer.
 * @param {Partial<Record<keyof TransportPeer, unknown>> | null | undefined} value
 * @returns {TransportPeer}
 */
const describe = value => value?.role === 'agent' ? Object.freeze({ role: 'agent', handle: handle(value.handle), label: null, email: null, administrator: admin(value.administrator) })
  : value?.role === 'own-device' ? Object.freeze({ role: 'own-device', handle: null, label: label(value.label), email: null, administrator: admin(value.administrator) })
  : value?.role === 'member' ? Object.freeze({ role: 'member', handle: null, label: null, email: email(value.email), administrator: admin(value.administrator) }) : UNKNOWN_PEER;
/**
 * Why a link is held, in a closed vocabulary (a group's topic name is not reported).
 * @param {unknown} reasons
 * @returns {TransportDiagnosticConnection['via']}
 */
const viaOf = reasons => Object.freeze(/** @type {const} */ (['neighbour', 'group', 'requested', 'accepted']).filter(kind =>
  (Array.isArray(reasons) ? reasons : []).some(reason => typeof reason === 'string' && (reason === kind || (kind === 'group' && reason.startsWith('group:'))))));
/** @param {TransportDiagnosticSource | null | undefined} source */
const peersOf = source => typeof source?.peers?.list === 'function' && typeof source.peers.onChange === 'function' ? source.peers : null;

/**
 * `source` is the page's session (its `peers`); without them the report is `unavailable`.
 * @param {TransportDiagnosticSource | null} [source]
 * @param {TransportDiagnosticOptions} [options]
 * @returns {TransportDiagnostics}
 */
export function createTransportDiagnostics(source, { signal, describePeer } = {}) {
  if (describePeer !== undefined && typeof describePeer !== 'function') throw TypeError('describePeer must be a function');
  // Maps a verified signing key to a bounded local description; the key itself never leaves.
  const peerOf = (/** @type {string} */ peerId) => { if (!describePeer) return UNKNOWN_PEER; try { return describe(describePeer(peerId)); } catch { return UNKNOWN_PEER; } };
  const peers = peersOf(source);
  /** @type {Set<(report: TransportDiagnosticReport) => void>} */
  const listeners = new Set();
  let closed = false, /** @type {{ peerId: string, via: TransportDiagnosticConnection['via'] }[] | null} */ rows = null, limited = false,
    /** @type {TransportDiagnosticReport['error']} */ failure = null, stopPush = () => {};
  const unavailable = () => !peers || peers.enabled === false;
  /** @returns {TransportDiagnosticReport} */
  function status() {
    const phase = closed ? 'closed' : unavailable() ? 'unavailable' : rows === null ? 'unknown' : rows.length > 0 ? 'connected' : 'disconnected';
    return Object.freeze({ protocol: TRANSPORT_DIAGNOSTIC_PROTOCOL,
      state: closed ? 'closed' : unavailable() ? 'unavailable' : 'available', phase,
      authenticatedPeers: unavailable() ? null : rows?.length ?? null, limited, error: failure,
      connections: Object.freeze((rows ?? []).map((row, index) => Object.freeze({ link: index + 1, peer: peerOf(row.peerId), via: row.via }))),
    });
  }
  const notify = (/** @type {(report: TransportDiagnosticReport) => void} */ listener, /** @type {TransportDiagnosticReport} */ value) => { try { void Promise.resolve(listener(value)).catch(() => {}); } catch {} };
  function emit() { const value = status(); for (const listener of [...listeners]) if (listeners.has(listener)) notify(listener, value); }
  /**
   * Adopt the mesh's link list, keeping only well-formed links (at most the limit).
   * @param {unknown} value
   */
  function adopt(value) {
    if (closed) return;
    if (!Array.isArray(value)) { failure = 'invalid_diagnostics'; rows = []; emit(); return; }
    const next = [], seen = new Set();
    let over = value.length > TRANSPORT_DIAGNOSTIC_LIMIT;
    for (const item of value.slice(0, TRANSPORT_DIAGNOSTIC_LIMIT)) {
      if (!item || !peer(item.peer)) { over = true; continue; }
      // The mesh lists each linked session; a device's other sessions are the same peer here
      if (seen.has(item.peer)) continue;
      seen.add(item.peer);
      next.push({ peerId: item.peer, via: viaOf(item.reasons) });
    }
    rows = next; limited = over; failure = null; emit();
  }
  function close() {
    if (closed) return;
    closed = true;
    try { stopPush(); } catch {}
    signal?.removeEventListener('abort', close); rows = null;
    emit(); listeners.clear();
  }
  /** One local read of the mesh's links. */
  function refresh() {
    if (closed || !peers || unavailable()) return Promise.resolve(status());
    try { adopt(peers.list()); } catch { failure = 'read_failed'; emit(); }
    return Promise.resolve(status());
  }
  if (peers && !unavailable()) {
    try { stopPush = peers.onChange(adopt) ?? (() => {}); } catch { failure = 'read_failed'; }
    void refresh();
  }
  signal?.addEventListener('abort', close, { once: true }); if (signal?.aborted) close();
  return Object.freeze({ status, refresh, close,
    onChange(/** @type {(report: TransportDiagnosticReport) => void} */ listener) { if (closed) return () => {}; listeners.add(listener); notify(listener, status()); return () => listeners.delete(listener); },
  });
}

/**
 * One explicit local sample, with its temporary observer always detached.
 * @param {TransportDiagnosticSource | null} [source]
 * @param {TransportDiagnosticOptions} [options]
 */
export async function readTransportDiagnostics(source, options) {
  const inspector = createTransportDiagnostics(source, options);
  try { return await inspector.refresh(); } finally { inspector.close(); }
}
