/**
 * One readiness state per session: "can this device read or author, and is its state current?"
 * derived ONLY from Chronolog's `session.status` and `session.revision()` (and the session's own
 * access queries over its verified control state), never from host-side facts.
 *
 * ```js
 * readiness = {
 *   access:  'none' | 'awaiting' | 'reader' | 'writer' | 'administrator' | 'removed',
 *   role:    'peer' | 'viewer',                 // roleOf(access, log): see below
 *   control: 'own' | 'pending-verification',  // status.controlSnapshot (absent: own)
 *   state:   'own' | 'pending-verification',  // status.snapshot (absent: own)
 *   history: 'current' | 'catching-up' | ...,    // status.extensions.history (absent: current)
 *   keys:    status.keyState ?? null,
 *   canAuthor: status.canAuthor !== false,
 *   fold:    'idle' | 'pending' | 'failed' | 'stuck' | 'opening',  // materialization of held facts
 *   basis:   revision.basis ?? null,              // Chronolog 37fb4b0+, absent before
 *   settled: control !== 'pending-verification' && state !== 'pending-verification' && history === 'current',
 * }
 * ```
 *
 * `readinessOf(session)` is shared per session. It subscribes to both `onChange` and `onStatus`
 * once (while anything subscribes) and notifies only when a field changed. Transition edges are
 * named (`became-reader`, `control-settled`, `state-settled`, `removed`), so "do X once when Y"
 * is one subscription. `value` always derives afresh (cheap), so a read between notices is current.
 *
 * `role` is this device's place in the page's topology. A `viewer` reads a public log without
 * writing it (not a writer, not an administrator): it joins no peer overlay (no discovery,
 * invitations or links) and reads from the host alone (`host-sync.mjs`). Everyone else is a
 * `peer`. It follows membership: a viewer made a writer becomes a peer, and back.
 */

export const READINESS_FIELDS = Object.freeze(['access', 'role', 'control', 'state', 'history', 'keys', 'presentation', 'canAuthor', 'fold', 'basis', 'settled', 'waitingHistory', 'excluded']);
export const READINESS_EDGES = Object.freeze(['became-reader', 'control-settled', 'state-settled', 'removed']);
const READS = new Set(['reader', 'writer', 'administrator']);
const RANK = Object.freeze({ none: 0, awaiting: 0, removed: 0, reader: 1, writer: 2, administrator: 3 });

/** True when `access` reads the log (`reader`, `writer`, `administrator`). */
export const reads = access => READS.has(access);
/** True when `access` is at least `role` (`reader` < `writer` < `administrator`). */
export const atLeast = (access, role) => (RANK[access] ?? 0) >= (RANK[role] ?? Infinity) && READS.has(access);

/**
 * The topology role of a participant with `access` on a log: `viewer` on a public log below
 * `writer`, else `peer`. The one rule for this device (`readiness.role`) and for others (`roleOf`).
 */
export const roleFor = (access, privateLog) => privateLog === false && !atLeast(access, 'writer') ? 'viewer' : 'peer';

const call = (fn, fallback) => { try { return fn(); } catch { return fallback; } };

function deriveAccess(session, status) {
  if (status?.phase === 'closed' || session.signal?.aborted) return 'none';
  const key = call(() => session.device?.identity?.publicKey ?? session.identity?.publicKey, null);
  if (typeof key !== 'string') return 'none';
  const has = name => typeof session[name] === 'function' && call(() => session[name](key) === true, false);
  const isPrivate = session.genesis?.privateLog !== false;
  // (A session double without access queries is judged by its roles alone.)
  if (isPrivate && typeof session.isReader === 'function' && !has('isReader')) {
    // On-log removal: an administrator-signed `removeMember` lists the key in
    // `$admission.admission.removed`; readmission clears it.
    if (has('isMember')) return 'awaiting';
    const removed = call(() => session.admission?.roster?.()?.admission?.removed, null);
    return Array.isArray(removed) && removed.includes(key) ? 'removed' : 'awaiting';
  }
  if (has('isAdministrator')) return 'administrator';
  if (has('isWriter')) return 'writer';
  return 'reader';
}

/** The topology role of `identity` on `session`'s log, from its verified control state. */
export function roleOf(session, identity) {
  const has = name => typeof session[name] === 'function' && call(() => session[name](identity) === true, false);
  return roleFor(has('isAdministrator') ? 'administrator' : has('isWriter') ? 'writer' : 'reader', session.genesis?.privateLog);
}

/**
 * Pending dependencies that never block the fold: `history/<opId>` (a late op parked before an
 * adopted frontier until history or a newer checkpoint arrives) and `excluded/<opId>` (an op the
 * closed history frontier excluded). A session booted from a snapshot stays usable; they are
 * counted in `waitingHistory` / `excluded` instead.
 */
const NON_BLOCKING = /^(?:history|excluded)\//u;
const countDeps = (status, prefix) => (status?.pendingDependencies ?? []).filter(dep => typeof dep === 'string' && dep.startsWith(prefix)).length;

function deriveFold(status) {
  if (status?.stuck) return 'stuck';
  if (status?.materializationError) return 'failed';
  if ((status?.phase ?? 'ready') !== 'ready' || (status?.database ?? 'ready') !== 'ready') return 'opening';
  const blocking = (status?.pendingDependencies ?? []).filter(dep => typeof dep !== 'string' || !NON_BLOCKING.test(dep)).length;
  if ((status?.pendingOperations ?? 0) > 0 || blocking > 0) return 'pending';
  return 'idle';
}

/** The readiness of `session` now (a pure read of its status, revision and access queries). */
export function deriveReadiness(session) {
  const status = call(() => session.status, null) ?? {};
  const revision = typeof session.revision === 'function' ? call(() => session.revision(), null) : null;
  const control = status.controlSnapshot ?? 'own';
  const state = status.snapshot ?? 'own';
  const history = status.extensions?.history ?? 'current';
  const access = deriveAccess(session, status);
  return Object.freeze({
    access,
    role: roleFor(access, session.genesis?.privateLog),
    control,
    state,
    history,
    keys: status.keyState ?? null,
    presentation: status.presentation ?? 'replayed',
    canAuthor: status.canAuthor !== false,
    fold: deriveFold(status),
    basis: revision?.basis ?? null,
    settled: control !== 'pending-verification' && state !== 'pending-verification' && history === 'current',
    waitingHistory: countDeps(status, 'history/'),
    excluded: countDeps(status, 'excluded/'),
  });
}

const same = (a, b) => a === b || (a && b && typeof a === 'object' && JSON.stringify(a) === JSON.stringify(b));
/** The fields that differ between two readiness values. */
export function changedFields(previous, next) {
  return READINESS_FIELDS.filter(field => !same(previous?.[field], next?.[field]));
}

/** The named edges from `previous` to `next`. */
export function readinessEdges(previous, next) {
  const edges = [];
  if (!previous) return edges;
  if (!reads(previous.access) && reads(next.access)) edges.push('became-reader');
  if (previous.control === 'pending-verification' && next.control !== 'pending-verification') edges.push('control-settled');
  if (previous.state === 'pending-verification' && next.state !== 'pending-verification') edges.push('state-settled');
  if (previous.access !== 'removed' && next.access === 'removed') edges.push('removed');
  return edges;
}

const shared = new WeakMap();

/**
 * The session's shared readiness:
 * - `value`: the current readiness (derived on read).
 * - `subscribe(listener, { fields })`: `listener(next, previous, changed)` when any of `fields`
 *   (default all) changed; returns the unsubscribe.
 * - `on(edge, listener)`: `listener(next, previous)` on a named edge; returns the unsubscribe.
 */
export function readinessOf(session) {
  let readiness = shared.get(session);
  if (!readiness) shared.set(session, readiness = createReadiness(session));
  return readiness;
}

function createReadiness(session) {
  const subscribers = new Set();
  let last = null, stops = null;
  function recompute() {
    const next = deriveReadiness(session);
    const previous = last;
    const changed = changedFields(previous, next);
    if (!changed.length) return;
    last = next;
    const edges = readinessEdges(previous, next);
    for (const entry of [...subscribers]) {
      if (!subscribers.has(entry)) continue;
      if (entry.edge ? !edges.includes(entry.edge) : !entry.fields.some(field => changed.includes(field))) continue;
      try { entry.listener(next, previous, changed); } catch {}
    }
  }
  function attach() {
    if (stops) return;
    last = deriveReadiness(session);
    const stopChange = typeof session.onChange === 'function' ? session.onChange(recompute) : null;
    const stopStatus = typeof session.onStatus === 'function' ? session.onStatus(recompute) : null;
    stops = [stopChange, stopStatus];
  }
  function detach() {
    if (subscribers.size || !stops) return;
    for (const stop of stops) { try { stop?.(); } catch {} }
    stops = null; last = null;
  }
  function add(entry) {
    attach();
    subscribers.add(entry);
    return () => { subscribers.delete(entry); detach(); };
  }
  return Object.freeze({
    get value() { return deriveReadiness(session); },
    /** Re-derive now and notify (for a caller that changed what access queries answer). */
    recompute() { if (stops) recompute(); },
    subscribe(listener, { fields = READINESS_FIELDS } = {}) {
      const wanted = [...fields].filter(field => READINESS_FIELDS.includes(field));
      return add({ listener, fields: wanted });
    },
    on(edge, listener) {
      if (!READINESS_EDGES.includes(edge)) throw TypeError(`Unknown readiness edge ${edge}`);
      return add({ listener, edge });
    },
  });
}
