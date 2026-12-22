// The Desktop's one timeline: the whole computer (files, windows, terminal screens, notebook,
// games) at any moment of its history, and back to now. Pure state, no DOM (timeline-bar.mjs
// draws it), so its rules are tested in Node (scripts/test/machine-timeline.test.mjs).
//
// Moments come from the page log (`@chronolog/wasm-os/timeline` `machineMoments`). Viewing one
// opens the machine as it was (`openPast`: a read view from checkpoints, nothing runs again).
// While a moment is shown the Desktop is in the past: every shared write is refused with
// `VIEWING_PAST` (`guard`), so nothing done there changes the present. Leaving it takes
// Back to now, Restore (which writes to the present on purpose) or Fork from here.
//
// Until the pinned Chronolog has `readViewAt` (U-TT), opening a moment fails with
// `TIME_TRAVEL_UNAVAILABLE`: the Desktop still shows what each window kept of that moment
// (`retainedAt`) and says files need a newer Chronolog, never a guess.

/** The error a write gets while the Desktop shows an earlier moment. */
export function viewingPastError() {
  return Object.assign(new Error('You are looking at an earlier moment. Go back to now, or fork from here, to change things.'), { code: 'VIEWING_PAST' });
}

/** @typedef {Partial<import('@chronolog/wasm-os/timeline').Moment> & { id: string }} Moment */
/** @typedef {{ moments?: Moment[], next?: string | null, more?: boolean }} MomentPage */
/** The machine as it was. @typedef {{ release?: () => unknown }} Past */
/** @typedef {{ code: string, message: string }} PastError */
/**
 * @template {Past} P
 * @typedef {Readonly<{ mode: 'present' | 'past', moments: readonly Moment[], loaded: boolean, loading: boolean, error: string | null, selected: Moment | null, past: P | null, opening: boolean, pastError: PastError | null }>} TimelineState
 */

/** The most moments the bar keeps (the latest ones); older ones load on request. */
export const MOMENT_LIMIT = 2000;

/**
 * A timeline over `listMoments({ cursor })` (pages of `{ moments, next, more }`, oldest first) and
 * `openPast(moment)` (a read-only machine with `release()`). `onChange(state)` hears every change.
 * @template {Past} P
 * @param {{ listMoments: (options: { cursor?: string }) => Promise<MomentPage | null | undefined> | MomentPage, openPast: (moment: Moment) => Promise<P> | P, onChange?: (state: TimelineState<P>) => unknown, limit?: number }} options
 */
export function createMachineTimeline({ listMoments, openPast, onChange = () => {}, limit = MOMENT_LIMIT }) {
  /** @type {TimelineState<P>} */
  let state = Object.freeze({ mode: 'present', moments: Object.freeze([]), loaded: false, loading: false, error: null,
    selected: null, past: null, opening: false, pastError: null });
  let epoch = 0;
  /** @type {Promise<void> | null} */
  let loadingPromise = null;
  let destroyed = false;
  const set = (/** @type {Partial<TimelineState<P>>} */ patch) => {
    state = Object.freeze({ ...state, ...patch });
    if (!destroyed) onChange(state);
  };
  const release = (/** @type {Past | null | undefined} */ past) => { try { void Promise.resolve(past?.release?.()).catch(() => {}); } catch {} };

  // Where to read again from: after the last page whose moments were all final. A provisional
  // moment can still move or go (an earlier-authored write arriving late), so the pages from the
  // first one holding a provisional moment are read again on every load.
  /** @type {{ cursor: string | null, count: number }} */
  let stable = { cursor: null, count: 0 };
  async function pull() {
    let moments = state.moments.slice(0, stable.count);
    let cursor = stable.cursor;
    let settled = true;
    for (;;) {
      const page = await listMoments(cursor ? { cursor } : {});
      if (destroyed) return;
      const got = page?.moments ?? [];
      moments.push(...got);
      if (page?.next) cursor = page.next;
      settled &&= got.every(m => m.final);
      if (settled) stable = { cursor, count: moments.length };
      if (!page?.more) break;
    }
    // A moment listed twice (provisional, then final) keeps one place
    const seen = new Set();
    moments = moments.filter(m => !seen.has(m.id) && seen.add(m.id));
    if (moments.length > limit) {
      const drop = moments.length - limit;
      moments = moments.slice(drop);
      stable = { cursor: stable.cursor, count: Math.max(0, stable.count - drop) };
    }
    set({ moments: Object.freeze(moments), loaded: true, error: null });
  }

  /** Load the moments (first call) or the ones after the last loaded (later calls). */
  function load() {
    if (loadingPromise) return loadingPromise;
    set({ loading: true });
    loadingPromise = pull().catch((/** @type {Error | undefined} */ error) => { if (!destroyed) set({ error: error?.message ?? String(error) }); })
      .finally(() => { loadingPromise = null; if (!destroyed) set({ loading: false }); });
    return loadingPromise;
  }

  /**
   * Show the machine right after moment `id` (or the moment at `index`). The latest moment is
   * now: choosing it goes back to now. A later choice wins over an earlier one still opening.
   */
  async function view(/** @type {number | string} */ target) {
    const moment = typeof target === 'number' ? state.moments[target] : state.moments.find(m => m.id === target);
    if (!moment) {
      set({ pastError: { code: 'TIME_TRAVEL_UNKNOWN_FACT', message: 'That moment is not in this desktop\'s history.' } });
      return null;
    }
    if (moment.id === state.moments.at(-1)?.id) { backToNow(); return null; }
    const mine = ++epoch;
    release(state.past);
    set({ mode: 'past', selected: moment, past: null, opening: true, pastError: null });
    try {
      const past = await openPast(moment);
      if (mine !== epoch || destroyed) { release(past); return null; }
      set({ past, opening: false });
      return past;
    } catch (error) {
      if (mine !== epoch || destroyed) return null;
      // Still in the past: what windows kept of it shows, and the reason files do not
      const failure = /** @type {{ code?: string, message?: string } | null | undefined} */ (error);
      set({ opening: false, pastError: { code: failure?.code ?? 'TIME_TRAVEL_FAILED', message: failure?.message ?? String(error) } });
      return null;
    }
  }

  /** One moment earlier (`-1`) or later (`+1`) than the one shown; from now, -1 is the moment before the latest. */
  function step(/** @type {number} */ delta) {
    const count = state.moments.length;
    if (!count) return null;
    const at = state.mode === 'past' ? state.moments.findIndex(m => m.id === state.selected?.id) : count - 1;
    if (at < 0) return null;
    const to = Math.max(0, Math.min(count - 1, at + delta));
    if (to === at) return null;
    return view(to);
  }

  /** Leave the past: the Desktop shows and changes the present again. */
  function backToNow() {
    epoch++;
    release(state.past);
    set({ mode: 'present', selected: null, past: null, opening: false, pastError: null });
  }

  return {
    get state() { return state; },
    load, view, step, backToNow,
    /** Whether shared writes may happen now. */
    canWrite: () => state.mode === 'present',
    /** Throw `VIEWING_PAST` while an earlier moment is shown. */
    guard() { if (state.mode !== 'present') throw viewingPastError(); },
    /** `fn` that first checks the guard: for every path that writes the shared machine. */
    /**
     * @template {unknown[]} A
     * @template R
     * @param {(...args: A) => Promise<R>} fn
     */
    guarded: fn => (/** @type {A} */ ...args) => {
      if (state.mode !== 'present') return Promise.reject(viewingPastError());
      return fn(...args);
    },
    destroy() {
      destroyed = true;
      epoch++;
      release(state.past);
    },
  };
}

/**
 * Background work that keeps running while a person looks at the past: process wake-ups that were
 * due, and a shared simulation's clock (its segments and saves), which others are playing in.
 */
export const backgroundWrite = (/** @type {{ operationId?: string } | null | undefined} */ submission) => /^(?:wake|sim)\./u.test(submission?.operationId ?? '');

/**
 * `session` with its writes (`submit`, `write`, `command`) refused with `VIEWING_PAST` while
 * `timeline.canWrite()` is false, except `background(submission)` work (`backgroundWrite`).
 * Everything else (reads, queries, branches) passes through. Restore and fork use the session
 * itself: they change the present, or a fork, on purpose.
 */
/**
 * @template {object} S
 * @param {S} session
 * @param {{ canWrite(): boolean }} timeline
 * @param {{ background?: (submission: { operationId?: string }) => unknown }} [options]
 * @returns {S}
 */
export function guardSession(session, timeline, { background = backgroundWrite } = {}) {
  const refuse = () => Promise.reject(viewingPastError());
  return new Proxy(session, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property === 'submit') {
        return (/** @type {{ operationId?: string }} */ submission) => (timeline.canWrite() || background(submission) ? value.call(target, submission) : refuse());
      }
      if (property === 'write' || property === 'command') {
        return (/** @type {unknown[]} */ ...args) => (timeline.canWrite() ? value.apply(target, args) : refuse());
      }
      return value.bind(target);
    },
  });
}

/** The index of the moment at or before `atMs` (or -1 when every moment is later). */
export function momentAt(/** @type {readonly { atMs?: number | null }[]} */ moments, /** @type {number} */ atMs) {
  let found = -1;
  for (let i = 0; i < moments.length; i++) {
    if (Number.isFinite(moments[i].atMs) && /** @type {number} */ (moments[i].atMs) <= atMs) found = i;
  }
  return found;
}

/** @typedef {import('@chronolog/wasm-os/shapes').ProcStep} ProcStep */
/** @typedef {{ id: string, pid?: string, points?: import('./shared-points.mjs').SharedPoint[] }} KeptWindow */
/** What one window kept of a moment. @typedef {{ id: string, status: 'later' | 'not-kept' | 'none' } | { id: string, status: 'point', point: import('./shared-points.mjs').SharedPoint } | { id: string, status: 'step', step: ProcStep }} Retained */

/**
 * What each window of `windows` kept of the moment `atMs`, without the machine's past: a GUI
 * window's last point at or before it, a process window's last retained step at or before it.
 * `status` is `point`, `step`, `later` (opened after that moment), `not-kept` (its history no
 * longer reaches back so far) or `none` (it keeps no history of its own). `proc(win)` gives a
 * process window's process.
 * @template {KeptWindow} W
 * @param {readonly (W | null | undefined)[] | null | undefined} windows
 * @param {number} atMs
 * @param {{ proc?: (win: W) => { stepHistory?: ProcStep[] } | null | undefined }} [options]
 * @returns {Retained[]}
 */
export function retainedAt(windows, atMs, { proc = () => null } = {}) {
  /** @type {Retained[]} */
  const out = [];
  for (const win of windows ?? []) {
    if (!win || typeof win.id !== 'string') continue;
    if (Array.isArray(win.points)) {
      const earlier = win.points.filter(p => Number.isFinite(p?.time) && p.time <= atMs);
      const point = earlier.at(-1) ?? null;
      if (point) out.push({ id: win.id, status: 'point', point });
      // Its first point has no parent: the window began after that moment. Otherwise older points were let go.
      else out.push({ id: win.id, status: win.points.length && !win.points[0]?.parent ? 'later' : 'not-kept' });
      continue;
    }
    const p = win.pid ? proc(win) : null;
    if (p && Array.isArray(p.stepHistory)) {
      const steps = p.stepHistory.filter(s => Number.isFinite(s?.timeMs) && /** @type {number} */ (s.timeMs) <= atMs);
      const step = steps.reduce((/** @type {ProcStep | null} */ best, s) => (!best || s.step > best.step ? s : best), null);
      if (step) out.push({ id: win.id, status: 'step', step });
      else {
        // Its history still starts at its first step: the process began after that moment
        const oldest = Math.min(...p.stepHistory.map(s => (Number.isSafeInteger(s?.step) ? s.step : Infinity)));
        out.push({ id: win.id, status: oldest <= 1 ? 'later' : 'not-kept' });
      }
      continue;
    }
    out.push({ id: win.id, status: 'none' });
  }
  return out;
}

/**
 * A moment in plain words for the bar: `14:03:12 · Ada · Ran rm -rf project`.
 * @param {Moment | { atMs?: number | null, label?: string } | null | undefined} moment
 * @param {{ who?: (moment: { atMs?: number | null, label?: string }) => string | null | undefined, time?: (ms: number) => string }} [options]
 */
export function momentText(moment, { who = () => null, time = (/** @type {number} */ ms) => new Date(ms).toLocaleTimeString() } = {}) {
  if (!moment) return 'Now';
  const name = who(moment);
  return [Number.isFinite(moment.atMs) ? time(/** @type {number} */ (moment.atMs)) : null, name, moment.label].filter(Boolean).join(' · ');
}
