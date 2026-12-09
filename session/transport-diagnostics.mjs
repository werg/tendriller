/**
 * The page's direct links as a bounded local report: which members this device has a direct
 * WebRTC link to, which are still connecting and which fell back to the page's relay, and why.
 * It reads them from the page's owner (`rtc.links`, pushed as `{ topic: 'rtc' }`, served by the
 * page Worker from `session/log-peers.mjs`). Local observation only: it never opens a link, sends
 * a probe or reads the host.
 */
export const TRANSPORT_DIAGNOSTIC_PROTOCOL = 'tendriller.transport-diagnostics.v1';
export const TRANSPORT_DIAGNOSTIC_LIMIT = 64;
const phases = new Set(['connecting', 'connected', 'failed']);
const reasons = new Set(['direct_failed', 'direct_timeout']);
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
const ownerOf = source => typeof source?.extensions?.call === 'function' && typeof source.extensions.subscribe === 'function' ? source.extensions : null;

/** `source` is the page's session (its owner extensions); without them the report is `unavailable`. */
export function createTransportDiagnostics(source, { signal, timeoutMs = 5000, describePeer } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw TypeError('Invalid local diagnostics deadline');
  if (describePeer !== undefined && typeof describePeer !== 'function') throw TypeError('describePeer must be a function');
  // Maps a verified signing key to a bounded local description; the key itself never leaves.
  const peerOf = peerId => { if (!describePeer) return UNKNOWN_PEER; try { return describe(describePeer(peerId)); } catch { return UNKNOWN_PEER; } };
  const owner = ownerOf(source);
  const listeners = new Set();
  let closed = false, unavailable = !owner, rows = null, limited = false, failure = null, pending, stopPush = () => {}, version = 0;
  function status() {
    const connected = rows ? new Set(rows.filter(row => row.phase === 'connected').map(row => row.peerId)) : null;
    const phase = closed ? 'closed' : unavailable ? 'unavailable' : rows === null ? 'unknown'
      : connected.size > 0 ? 'connected' : rows.some(row => row.phase === 'connecting') ? 'connecting' : 'disconnected';
    return Object.freeze({ protocol: TRANSPORT_DIAGNOSTIC_PROTOCOL,
      state: closed ? 'closed' : unavailable ? 'unavailable' : 'available', phase,
      authenticatedPeers: connected?.size ?? null, limited, error: failure,
      connections: Object.freeze((rows ?? []).map((row, index) => Object.freeze({ link: index + 1, peer: peerOf(row.peerId), kind: row.kind, reason: row.reason }))),
    });
  }
  const notify = (listener, value) => { try { void Promise.resolve(listener(value)).catch(() => {}); } catch {} };
  function emit() { const value = status(); for (const listener of [...listeners]) if (listeners.has(listener)) notify(listener, value); }
  /** Adopt the owner's link list, keeping only well-formed links (at most the limit). */
  function adopt(value) {
    if (closed) return;
    version++;
    if (!Array.isArray(value)) { failure = 'invalid_diagnostics'; rows = []; emit(); return; }
    const next = [], seen = new Set();
    let over = value.length > TRANSPORT_DIAGNOSTIC_LIMIT;
    for (const item of value.slice(0, TRANSPORT_DIAGNOSTIC_LIMIT)) {
      if (!item || !peer(item.peerId) || !phases.has(item.phase) || seen.has(item.peerId)) { over = true; continue; }
      seen.add(item.peerId);
      const kind = item.phase === 'connected' ? 'direct' : item.phase === 'failed' ? 'relay' : 'unknown';
      next.push({ peerId: item.peerId, phase: item.phase, kind, reason: kind === 'relay' && reasons.has(item.reason) ? item.reason : null });
    }
    rows = next; limited = over; failure = null; emit();
  }
  function close() {
    if (closed) return;
    closed = true; version++;
    try { stopPush(); } catch {}
    signal?.removeEventListener('abort', close); rows = null;
    emit(); listeners.clear();
  }
  /** One bounded read of the owner's links; concurrent calls share it. */
  function refresh() {
    if (closed || unavailable) return Promise.resolve(status());
    if (pending) return pending;
    const atVersion = version;
    let timer;
    pending = new Promise(resolve => {
      timer = setTimeout(() => { if (!closed && version === atVersion) { failure = 'timed_out'; emit(); } resolve(); }, timeoutMs);
      Promise.resolve().then(() => owner.call('rtc.links', [])).then(value => { if (version === atVersion) adopt(value); }, error => {
        if (closed || version !== atVersion) return;
        // An owner that serves no links (a page Worker of another kind) has none to report
        if (error?.code === 'LOG_OWNER_METHOD_REFUSED') { unavailable = true; try { stopPush(); } catch {} emit(); return; }
        failure = 'read_failed'; emit();
      }).finally(resolve);
    }).then(() => { clearTimeout(timer); pending = undefined; return status(); });
    return pending;
  }
  if (owner) {
    try { stopPush = owner.subscribe(notice => { if (notice?.topic === 'rtc') adopt(notice.links); }) ?? (() => {}); } catch { failure = 'read_failed'; }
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
