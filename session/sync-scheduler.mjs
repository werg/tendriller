/**
 * One sync scheduler per session: the only place that decides WHEN this session contacts its
 * host. Modules never set timers for that; they mark a scope dirty and own what a round does:
 *
 *   scheduler.dirty(scope, { reason, urgency, at })      // scope: control | admissions | mailbox | directory | checkpoint
 *   scheduler.own(scopes, handler)                        // handler(scopes, reasons, ctx) runs that scope's work in a round
 *   scheduler.dirty(scope, { at, task, reason })          // one task at `at` (a module's deferred step), no round
 *
 * - Push first. Discovery frames, readiness edges and local work mark scopes dirty. `urgent`
 *   marks start a round at once; others after a short coalescing window (`coalesceMs`, 250 ms).
 * - One round at a time, coalesced. A round takes every due scope; marks arriving mid-round join
 *   the next one (one follow-up, never a queue). A round runs its critical part first
 *   (`control`, `admissions`), then its tail (`mailbox`, `directory`, `checkpoint`). The tail
 *   may still run while the next round's critical part starts: control and admissions never
 *   wait behind a long mailbox reconcile.
 * - One backoff policy. A handler that throws backs its scopes off: 1 s doubling to 5 min, never
 *   sooner than the host's Retry-After (`cause.retryAfterMs`); only success resets the failure
 *   count. `resetBackoff()` (a reconnect, a woken page) retries at once but keeps the count, so
 *   a client whose every reconnect fails again still backs off further each time.
 * - A failure no retry can cure (`isPermanentSyncFailure`: this build cannot run the log's
 *   pinned runtime, or the cause says `permanent: true`) parks its scopes for 15 min doubling to
 *   6 h. Pushes, fallbacks and `resetBackoff()` do not wake a parked scope; only success,
 *   `resetBackoff({ permanent: true })` or a new session does.
 * - Bounded fallbacks replace polls (`fallback(name, ...)`): e.g. while this device awaits its
 *   admission, control and admissions every 1 → 5 s for two minutes, then once a minute, after
 *   15 minutes every 5 min
 *   (`awaitingFallbackDelay`). Fallbacks pause while hidden (`setVisible(false)`); becoming
 *   visible runs one round of every armed fallback at once.
 * - Idle invariant: nothing dirty, no task, no fallback armed, no backoff: no timer, no request.
 * - `stats()` counts rounds and tasks per scope and reason, fallback fires and failures.
 */

export const SYNC_SCOPES = Object.freeze(['control', 'admissions', 'mailbox', 'directory', 'checkpoint']);
const CRITICAL = new Set(['control', 'admissions']);
/**
 * The lanes a round runs on, one run at a time each: the critical part, then the mailbox (after
 * the critical part of the same round: it reconciles with the control state that part read), and
 * beside them the directory and the checkpoint, which never wait for host sync.
 */
const LANES = Object.freeze([
  Object.freeze({ name: 'critical', scopes: Object.freeze(['control', 'admissions']), after: null }),
  Object.freeze({ name: 'mailbox', scopes: Object.freeze(['mailbox']), after: 'critical' }),
  Object.freeze({ name: 'directory', scopes: Object.freeze(['directory']), after: null }),
  Object.freeze({ name: 'checkpoint', scopes: Object.freeze(['checkpoint']), after: null }),
]);
const LANE_OF = new Map(LANES.flatMap(lane => lane.scopes.map(scope => [scope, lane.name])));
export const SYNC_BACKOFF = Object.freeze({ minMs: 1000, maxMs: 300_000, maxRetryAfterMs: 300_000 });
/** Parked scopes: a failure that retrying cannot cure waits 15 min doubling to 6 h. */
export const PERMANENT_BACKOFF = Object.freeze({ minMs: 15 * 60_000, maxMs: 6 * 3_600_000 });
const PERMANENT_CODES = new Set(['UNSUPPORTED_REDUCER_RUNTIME', 'unsupported_reducer_runtime']);

/** True for a failure that no retry with this build can cure (walks `cause` chains). */
export function isPermanentSyncFailure(cause) {
  for (let error = cause, depth = 0; error && typeof error === 'object' && depth < 4; error = error.cause, depth++) {
    if (error.permanent === true) return true;
    if (PERMANENT_CODES.has(String(error.code ?? '')) || PERMANENT_CODES.has(String(error.error?.code ?? ''))) return true;
    if (typeof error.message === 'string' && /\bUNSUPPORTED_REDUCER_RUNTIME\b|\bunsupported_reducer_runtime\b/.test(error.message)) return true;
  }
  return false;
}

/** The parked delay after `failures` consecutive permanent failures (1-based). */
export function permanentBackoffDelay(failures) {
  return Math.min(PERMANENT_BACKOFF.maxMs, PERMANENT_BACKOFF.minMs * 2 ** Math.max(0, Math.min(failures - 1, 16)));
}
export const COALESCE_MS = 250;

/** The delay after `failures` consecutive failures (1-based): 1 s doubling to 5 min, Retry-After first. */
export function backoffDelay(failures, retryAfterMs = 0) {
  const backoff = Math.min(SYNC_BACKOFF.maxMs, SYNC_BACKOFF.minMs * 2 ** Math.max(0, Math.min(failures - 1, 16)));
  const after = Number(retryAfterMs);
  return Number.isFinite(after) && after > 0 ? Math.max(backoff, Math.min(after, SYNC_BACKOFF.maxRetryAfterMs)) : backoff;
}

/**
 * A retry delay for many devices refused at once (a 429 from a busy page): `minMs` doubling to
 * `maxMs` per failure (1-based), never sooner than the host's Retry-After, then stretched by a
 * random `0 .. jitter` share so the refused devices spread out instead of returning together.
 * The jitter only lengthens a delay, never shortens it below the backoff or the Retry-After.
 */
export function jitteredBackoff(failures, { retryAfterMs = 0, minMs = SYNC_BACKOFF.minMs, maxMs = SYNC_BACKOFF.maxMs, jitter = 0.25, random = Math.random } = {}) {
  const backoff = Math.min(maxMs, minMs * 2 ** Math.max(0, Math.min(failures - 1, 16)));
  const after = Number(retryAfterMs);
  const base = Number.isFinite(after) && after > 0 ? Math.max(backoff, Math.min(after, SYNC_BACKOFF.maxRetryAfterMs)) : backoff;
  const spread = Math.min(Math.max(Number(random()) || 0, 0), 1) * Math.max(0, jitter);
  return Math.round(base * (1 + spread));
}

/**
 * Delay before the next round of a device awaiting admission: 1 s doubling to 5 s during the
 * first two minutes of waiting (an agent or online member admits within seconds), then 60 s (a
 * device waiting for a human's approval), and after 15 minutes 5 min (a forgotten tab must not
 * cost a host round a minute all day; the discovery push still carries the fast path).
 * `count` rounds were scheduled before.
 */
export function awaitingFallbackDelay(count, waitedMs) {
  if (waitedMs >= 900_000) return 300_000;
  return waitedMs >= 120_000 ? 60_000 : Math.min(5000, 1000 * 2 ** Math.min(count, 3));
}

const shared = new WeakMap();
/** The session's scheduler (created on first use; `options` apply only then: tests). */
export function schedulerOf(session, options) {
  let scheduler = shared.get(session);
  if (!scheduler || scheduler.closed) shared.set(session, scheduler = createSyncScheduler({ ...options, signal: session?.signal }));
  return scheduler;
}

export function createSyncScheduler({
  coalesceMs = COALESCE_MS, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout, signal,
  visible = globalThis.document ? globalThis.document.visibilityState !== 'hidden' : true,
} = {}) {
  const owners = new Set();
  // scope -> { reasons: Set, dueAt }
  const marks = new Map();
  const tasks = new Set();
  const activeTasks = new Set();
  const fallbacks = new Map();
  const backoff = new Map(); // scope -> { failures, until, retryAfterUntil, permanent }
  let lastFailure = null;
  const stats = { rounds: {}, tasks: {}, fallbacks: {}, failures: {} };
  let timer = null, timerAt = Infinity, pumping = false, closed = false;
  const running = new Map(); // lane name -> the promise of its run
  // Scopes taken by a round that has not ended yet (a reserved tail included).
  const active = new Map();
  const hold = scopes => { for (const scope of scopes) active.set(scope, (active.get(scope) ?? 0) + 1); };
  const unhold = scopes => {
    const ended = [...scopes];
    for (const scope of ended) { const n = (active.get(scope) ?? 1) - 1; if (n > 0) active.set(scope, n); else active.delete(scope); }
    // Owners hear when a round that ran their scopes has ended (`own(..., { settled })`).
    for (const owner of [...owners]) if (owner.settled && ended.some(scope => owner.scopes.has(scope))) { try { owner.settled(); } catch {} }
  };
  let isVisible = visible !== false;
  const bump = (table, scope, reason) => { const row = table[scope] ??= {}; row[reason] = (row[reason] ?? 0) + 1; };

  // --- marks ---
  const settled = Promise.resolve();
  const handle = (cancel, done) => Object.freeze({ cancel, done });
  function dirty(scope, { reason = 'unspecified', urgency = 'normal', at, task } = {}) {
    if (closed || !SYNC_SCOPES.includes(scope)) return handle(() => {}, settled);
    const t = now();
    if (typeof task === 'function') {
      let resolve;
      const done = new Promise(r => { resolve = r; });
      const entry = { scope, reason, at: Number.isFinite(at) ? at : t, task, resolve };
      tasks.add(entry);
      schedulePump();
      return handle(() => { if (tasks.delete(entry)) { resolve(); schedulePump(); } }, done);
    }
    const urgent = urgency === 'urgent' && !Number.isFinite(at);
    const dueAt = Number.isFinite(at) ? at : urgent ? t : t + coalesceMs;
    let mark = marks.get(scope);
    if (mark) { mark.reasons.add(reason); mark.dueAt = Math.min(mark.dueAt, dueAt); mark.urgent ||= urgent; }
    else marks.set(scope, mark = { reasons: new Set([reason]), dueAt, urgent, waiters: [] });
    const done = new Promise(resolve => { mark.waiters.push(resolve); });
    schedulePump();
    return handle(() => {}, done);
  }

  // --- the pump: one timer for the earliest due thing, none when idle ---
  function schedulePump() {
    if (closed) return;
    if (!pumping) { pumping = true; queueMicrotask(pump); }
  }
  function nextDueAt() {
    let at = Infinity;
    for (const [scope, mark] of marks) {
      // A mark whose lane is busy waits for the lane (its end pumps again), not for a timer.
      if (running.has(LANE_OF.get(scope))) continue;
      at = Math.min(at, Math.max(mark.dueAt, heldUntil(scope, mark)));
    }
    for (const entry of tasks) at = Math.min(at, entry.at);
    if (isVisible) for (const fallback of fallbacks.values()) if (fallback.armed && fallback.dueAt !== null) at = Math.min(at, fallback.dueAt);
    return at;
  }
  const backoffUntil = scope => backoff.get(scope)?.until ?? 0;
  // An urgent mark (a push, a readiness edge) does not wait out the exponential backoff, only the
  // host's own Retry-After.
  const heldUntil = (scope, mark) => mark.urgent ? backoff.get(scope)?.retryAfterUntil ?? 0 : backoffUntil(scope);
  function arm(at) {
    if (timer !== null && timerAt === at) return;
    if (timer !== null) { clearTimer(timer); timer = null; timerAt = Infinity; }
    if (!Number.isFinite(at)) return;
    timerAt = at;
    timer = setTimer(() => { timer = null; timerAt = Infinity; pump(); }, Math.max(0, at - now()));
    timer?.unref?.();
  }
  function pump() {
    pumping = false;
    if (closed) return;
    const t = now();
    for (const entry of [...tasks]) {
      if (entry.at > t) continue;
      tasks.delete(entry);
      activeTasks.add(entry);
      bump(stats.tasks, entry.scope, entry.reason);
      let ran;
      try { ran = Promise.resolve(entry.task()); } catch (error) { ran = Promise.reject(error); }
      void ran.catch(() => {}).finally(() => { activeTasks.delete(entry); entry.resolve(); });
    }
    if (isVisible) for (const fallback of fallbacks.values()) if (fallback.armed && fallback.dueAt !== null && fallback.dueAt <= t) fire(fallback);
    startRounds(t);
    arm(nextDueAt());
  }
  const due = (scope, t) => { const mark = marks.get(scope); return mark && mark.dueAt <= t && heldUntil(scope, mark) <= t; };
  function takeDue(t, scopes) {
    const taken = new Map();
    for (const scope of scopes) if (due(scope, t)) { taken.set(scope, marks.get(scope)); marks.delete(scope); }
    return taken;
  }
  /**
   * Start what the free lanes can run, as one round (sharing `ctx`). The mailbox part of a round
   * that also has a critical part runs after it (its lane is reserved meanwhile); no lane waits
   * for another lane's earlier round: control never waits behind a long mailbox reconcile, and
   * the directory never waits behind host sync.
   */
  function startRounds(t) {
    const parts = [];
    for (const lane of LANES) {
      if (running.has(lane.name)) continue;
      const taken = takeDue(t, lane.scopes);
      if (taken.size) parts.push({ lane, taken });
    }
    if (!parts.length) return;
    const ctx = roundContext();
    const started = new Map();
    for (const { lane, taken } of parts) {
      hold(taken.keys());
      const before = lane.after ? started.get(lane.after) : null;
      const run = (async () => { if (before) await before.catch(() => {}); await runScopes(taken, ctx); })()
        .finally(() => { unhold(taken.keys()); if (running.get(lane.name) === run) running.delete(lane.name); schedulePump(); });
      started.set(lane.name, run);
      running.set(lane.name, run);
    }
  }
  /** Shared by one round's owners: `once(key, fn)` runs `fn` once per round (e.g. one host sync). */
  function roundContext() {
    const memo = new Map();
    return Object.freeze({ once(key, fn) { if (!memo.has(key)) memo.set(key, Promise.resolve().then(fn)); return memo.get(key); } });
  }

  async function runScopes(taken, ctx) {
    const scopes = new Set(taken.keys());
    const reasons = new Map([...taken].map(([scope, mark]) => [scope, mark.reasons]));
    for (const [scope, mark] of taken) for (const reason of mark.reasons) bump(stats.rounds, scope, reason);
    const work = [];
    for (const owner of [...owners]) {
      const mine = new Set([...scopes].filter(scope => owner.scopes.has(scope)));
      if (!mine.size) continue;
      work.push(Promise.resolve().then(() => owner.handler(mine, reasons, ctx)).then(
        () => { for (const scope of mine) succeeded(scope); },
        cause => { for (const scope of mine) failed(scope, cause); },
      ));
    }
    await Promise.all(work);
    for (const mark of taken.values()) for (const resolve of mark.waiters) resolve();
    for (const fallback of fallbacks.values()) if (fallback.armed && [...fallback.scopes].some(scope => scopes.has(scope))) rescheduleFallback(fallback);
  }

  // --- backoff ---
  function failed(scope, cause) {
    if (closed) return;
    const entry = backoff.get(scope) ?? { failures: 0, until: 0, retryAfterUntil: 0, permanent: 0 };
    entry.failures++;
    const t = now(), after = Number(cause?.retryAfterMs);
    entry.permanent = isPermanentSyncFailure(cause) ? entry.permanent + 1 : 0;
    entry.until = t + (entry.permanent ? Math.max(permanentBackoffDelay(entry.permanent), backoffDelay(entry.failures, after)) : backoffDelay(entry.failures, after));
    entry.retryAfterUntil = Number.isFinite(after) && after > 0 ? t + Math.min(after, SYNC_BACKOFF.maxRetryAfterMs) : 0;
    // A parked scope holds urgent marks (pushes, readiness edges) as well.
    if (entry.permanent) entry.retryAfterUntil = Math.max(entry.retryAfterUntil, entry.until);
    // Scopes that failed on the same error (one shared round) retry together, in one round.
    if (cause && typeof cause === 'object' && lastFailure?.cause === cause) {
      entry.until = Math.max(entry.until, lastFailure.until);
      entry.retryAfterUntil = Math.max(entry.retryAfterUntil, lastFailure.retryAfterUntil);
      for (const other of lastFailure.scopes) {
        const peer = backoff.get(other);
        if (!peer) continue;
        // Its retry mark waits for `until` (a non-urgent mark is held by the backoff).
        peer.until = entry.until; peer.retryAfterUntil = entry.retryAfterUntil;
      }
      lastFailure.until = entry.until; lastFailure.retryAfterUntil = entry.retryAfterUntil; lastFailure.scopes.add(scope);
    } else lastFailure = { cause, until: entry.until, retryAfterUntil: entry.retryAfterUntil, scopes: new Set([scope]) };
    backoff.set(scope, entry);
    stats.failures[scope] = (stats.failures[scope] ?? 0) + 1;
    // The failed scope is retried once its backoff ends.
    dirty(scope, { reason: 'retry', at: entry.until });
  }
  function succeeded(scope) { backoff.delete(scope); }

  // --- bounded fallbacks ---
  /**
   * A bounded fallback round: while `active()` holds, mark `scopes` (urgent) after
   * `delay(count, waitedMs)` ms, measured from the last round that ran them. Several modules may
   * register the same `name`: their scopes are merged, the shortest delay wins, every `onFire`
   * runs, and it stays armed while any registration is active. `skip()` true pauses it until
   * re-armed. Returns `{ arm(), disarm(), release() }`.
   */
  function fallback(name, { scopes = [], delay = awaitingFallbackDelay, active = () => true, skip = () => false, onFire, reason = name } = {}) {
    let fb = fallbacks.get(name);
    if (!fb) fallbacks.set(name, fb = { name, reason, registrations: new Set(), scopes: new Set(), armed: false, count: 0, since: 0, dueAt: null });
    const registration = { scopes: new Set(scopes), delay, active, skip, onFire, armed: false };
    fb.registrations.add(registration);
    const refreshScopes = () => { fb.scopes = new Set([...fb.registrations].flatMap(item => [...item.scopes])); };
    refreshScopes();
    return Object.freeze({
      arm() {
        if (closed) return;
        registration.armed = true;
        if (!fb.armed) { fb.armed = true; fb.count = 0; fb.since = now(); fb.dueAt = null; rescheduleFallback(fb); }
        else if (fb.dueAt === null) rescheduleFallback(fb);
        schedulePump();
      },
      disarm() { registration.armed = false; settleArmed(fb); },
      release() { fb.registrations.delete(registration); refreshScopes(); settleArmed(fb); if (!fb.registrations.size) fallbacks.delete(name); },
      get armed() { return fb.armed && registration.armed; },
    });
  }
  function settleArmed(fb) {
    if ([...fb.registrations].some(item => item.armed)) return;
    fb.armed = false; fb.dueAt = null;
    schedulePump();
  }
  const liveRegistrations = fb => [...fb.registrations].filter(item => {
    if (!item.armed) return false;
    try { return item.active(); } catch { return false; }
  });
  /** The next fire: the full delay from now (an arm, or the end of a round that ran its scopes). */
  function rescheduleFallback(fb) {
    const live = liveRegistrations(fb);
    if (!live.length) { fb.armed = false; fb.dueAt = null; for (const item of fb.registrations) item.armed = false; return; }
    const t = now();
    fb.dueAt = t + Math.min(...live.map(item => item.delay(fb.count, t - fb.since)));
  }
  function fire(fb) {
    const live = liveRegistrations(fb);
    fb.dueAt = null;
    if (!live.length) { fb.armed = false; for (const item of fb.registrations) item.armed = false; return; }
    // Skipped (e.g. a control replay still deciding access): paused until re-armed.
    if (live.every(item => { try { return item.skip(); } catch { return false; } })) {
      fb.armed = false; for (const item of fb.registrations) item.armed = false; return;
    }
    // A scope still backing off: its retry runs the next round, so this one waits behind it.
    const t = now();
    if ([...fb.scopes].some(scope => backoffUntil(scope) > t)) { rescheduleFallback(fb); return; }
    fb.count++;
    stats.fallbacks[fb.name] = (stats.fallbacks[fb.name] ?? 0) + 1;
    for (const item of live) { try { item.onFire?.(); } catch {} }
    for (const scope of fb.scopes) dirty(scope, { reason: fb.reason, urgency: 'urgent' });
    // Rescheduled when the round that runs it ends (`runScopes`), from that round's end.
  }

  function setVisible(next) {
    const value = next !== false;
    if (value === isVisible) return;
    isVisible = value;
    // Visible again: one round of every armed fallback at once.
    if (isVisible) for (const fb of fallbacks.values()) if (fb.armed) fb.dueAt = now();
    schedulePump();
  }
  const onVisibility = () => setVisible(globalThis.document?.visibilityState !== 'hidden');
  if (globalThis.document?.addEventListener) globalThis.document.addEventListener('visibilitychange', onVisibility);

  function close() {
    if (closed) return;
    closed = true;
    if (timer !== null) clearTimer(timer);
    for (const mark of marks.values()) for (const resolve of mark.waiters) resolve();
    for (const entry of tasks) entry.resolve();
    timer = null; marks.clear(); tasks.clear(); fallbacks.clear(); backoff.clear(); owners.clear();
    try { globalThis.document?.removeEventListener?.('visibilitychange', onVisibility); } catch {}
  }
  signal?.addEventListener?.('abort', close, { once: true });

  return Object.freeze({
    /** The scheduler's clock (injected in tests): modules compute task and mark times with it. */
    now: () => now(),
    dirty,
    /**
     * Register `handler(scopes, reasons, ctx)` for `scopes`; a throw backs those scopes off.
     * `settled()` runs after each round part that ran any of them has ended. Returns the unregister.
     */
    own(scopes, handler, { settled } = {}) {
      const owner = { scopes: new Set(scopes), handler, settled };
      owners.add(owner);
      return () => { owners.delete(owner); };
    },
    fallback,
    /**
     * Retry backed-off scopes now (a reconnected socket, a woken or reactivated page). The failure
     * count stays until a success, so repeated failing reconnects keep backing off further.
     * Parked scopes stay parked unless `permanent: true` (e.g. after the runtime was upgraded).
     */
    resetBackoff({ permanent = false } = {}) {
      const t = now();
      for (const [scope, entry] of backoff) {
        if (entry.permanent && !permanent) continue;
        if (permanent) { backoff.delete(scope); continue; }
        // The host's own Retry-After still holds: a reconnect is no reason to ignore a 429.
        entry.until = entry.retryAfterUntil > t ? entry.retryAfterUntil : 0;
      }
      for (const [scope, mark] of marks) if (mark.reasons.has('retry') && !backoff.get(scope)?.permanent) mark.dueAt = Math.min(mark.dueAt, Math.max(t, backoff.get(scope)?.until ?? 0));
      schedulePump();
    },
    /** The scope's backoff `{ failures, until, retryAfterUntil, permanent }`, or null. */
    backoffOf(scope) { const entry = backoff.get(scope); return entry ? { ...entry } : null; },
    setVisible,
    get visible() { return isVisible; },
    /** True with nothing dirty, no task, no armed fallback, no round running and no timer. */
    get idle() { return !marks.size && !tasks.size && ![...fallbacks.values()].some(fb => fb.armed) && !running.size && timer === null; },
    /**
     * True while `scope` is taken by a round that has not ended, or marked to run within the
     * coalescing window (a retry waiting out its backoff is not pending).
     */
    pending(scope) {
      if (active.has(scope)) return true;
      const mark = marks.get(scope);
      return Boolean(mark) && Math.max(mark.dueAt, heldUntil(scope, mark)) <= now() + coalesceMs;
    },
    /** Pure work diagnostics, including delayed retries; callers choose which scopes contact the network. */
    work(scopes = SYNC_SCOPES) {
      const wanted = new Set(scopes);
      return Object.freeze({
        scheduled: [...marks.keys()].some(scope => wanted.has(scope)) || [...tasks].some(entry => wanted.has(entry.scope)) ||
          (isVisible && [...fallbacks.values()].some(fb => fb.armed && fb.dueAt !== null && [...fb.scopes].some(scope => wanted.has(scope)))),
        running: [...active.keys()].some(scope => wanted.has(scope)) || [...activeTasks].some(entry => wanted.has(entry.scope)),
      });
    },
    /** True while a round's critical part or tail runs. */
    get running() { return running.size > 0; },
    get closed() { return closed; },
    stats() {
      const copy = table => Object.fromEntries(Object.entries(table).map(([scope, row]) => [scope, { ...row }]));
      return { rounds: copy(stats.rounds), tasks: copy(stats.tasks), fallbacks: { ...stats.fallbacks }, failures: { ...stats.failures } };
    },
    close,
  });
}
