/**
 * The page's direct links as a bounded local report: which members this device has a direct
 * WebRTC link to and why (a ring neighbour of the page's mesh, a member of a topic group it
 * joined, a link it asked for, or one the peer asked for). It reads them from the page's session
 * (`session.peers`: Chronolog's peer mesh, docs/PEER_CONNECTIONS.md). Local observation only: it
 * never opens a link, sends a probe or reads the host.
 */
export const TRANSPORT_DIAGNOSTIC_PROTOCOL = 'tendriller.transport-diagnostics.v2';
export const TRANSPORT_DIAGNOSTIC_LIMIT = 64;
const peer = value => typeof value === 'string' && /^[0-9a-f]{3904}$/.test(value);
const handle = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{1,31}$/.test(value) ? value : null;
const label = value => typeof value === 'string' && value.length <= 64 && /^[^\u0000-\u001f\u007f]+$/u.test(value.trim()) ? value.trim() : null;
const email = value => typeof value === 'string' && value.length <= 254 && /^[^\s@\u0000-\u001f]+@[^\s@\u0000-\u001f]+$/u.test(value) ? value : null;
const UNKNOWN_PEER = Object.freeze({ role: 'unknown', handle: null, label: null, email: null, administrator: null });
const admin = value => typeof value === 'boolean' ? value : null;
/** Closed-vocabulary peer description; anything else is an anonymous peer. */
const describe = value => value?.role === 'agent' ? Object.freeze({ role: 'agent', handle: handle(value.handle), label: null, email: null, administrator: admin(value.administrator) })
  : value?.role === 'own-device' ? Object.freeze({ role: 'own-device', handle: null, label: label(value.label), email: null, administrator: admin(value.administrator) })
  : value?.role === 'member' ? Object.freeze({ role: 'member', handle: null, label: null, email: email(value.email), administrator: admin(value.administrator) }) : UNKNOWN_PEER;
/** Why a link is held, in a closed vocabulary (a group's topic name is not reported). */
const viaOf = reasons => Object.freeze(['neighbour', 'group', 'requested', 'accepted'].filter(kind =>
  (Array.isArray(reasons) ? reasons : []).some(reason => typeof reason === 'string' && (reason === kind || (kind === 'group' && reason.startsWith('group:'))))));
const peersOf = source => typeof source?.peers?.list === 'function' && typeof source.peers.onChange === 'function' ? source.peers : null;

/** `source` is the page's session (its `peers`); without them the report is `unavailable`. */
export function createTransportDiagnostics(source, /** @type {{ signal?: AbortSignal, describePeer?: any }} */ { signal, describePeer } = {}) {
  if (describePeer !== undefined && typeof describePeer !== 'function') throw TypeError('describePeer must be a function');
  // Maps a verified signing key to a bounded local description; the key itself never leaves.
  const peerOf = peerId => { if (!describePeer) return UNKNOWN_PEER; try { return describe(describePeer(peerId)); } catch { return UNKNOWN_PEER; } };
  const peers = peersOf(source);
  const listeners = new Set();
  let closed = false, rows = null, limited = false, failure = null, stopPush = () => {};
  const unavailable = () => !peers || peers.enabled === false;
  function status() {
    const phase = closed ? 'closed' : unavailable() ? 'unavailable' : rows === null ? 'unknown' : rows.length > 0 ? 'connected' : 'disconnected';
    return Object.freeze({ protocol: TRANSPORT_DIAGNOSTIC_PROTOCOL,
      state: closed ? 'closed' : unavailable() ? 'unavailable' : 'available', phase,
      authenticatedPeers: unavailable() ? null : rows?.length ?? null, limited, error: failure,
      connections: Object.freeze((rows ?? []).map((row, index) => Object.freeze({ link: index + 1, peer: peerOf(row.peerId), via: row.via }))),
    });
  }
  const notify = (listener, value) => { try { void Promise.resolve(listener(value)).catch(() => {}); } catch {} };
  function emit() { const value = status(); for (const listener of [...listeners]) if (listeners.has(listener)) notify(listener, value); }
  /** Adopt the mesh's link list, keeping only well-formed links (at most the limit). */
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
    if (closed || unavailable()) return Promise.resolve(status());
    try { adopt(peers.list()); } catch { failure = 'read_failed'; emit(); }
    return Promise.resolve(status());
  }
  if (peers && !unavailable()) {
    try { stopPush = peers.onChange(adopt) ?? (() => {}); } catch { failure = 'read_failed'; }
    void refresh();
  }
  signal?.addEventListener('abort', close, { once: true }); if (signal?.aborted) close();
  return Object.freeze({ status, refresh, close,
    onChange(listener) { if (closed) return () => {}; listeners.add(listener); notify(listener, status()); return () => listeners.delete(listener); },
  });
}

/** One explicit local sample, with its temporary observer always detached. */
export async function readTransportDiagnostics(source, options) {
  const inspector = createTransportDiagnostics(source, options);
  try { return await inspector.refresh(); } finally { inspector.close(); }
}
