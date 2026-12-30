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

import { backgroundWrite } from '@tendriller/core/refused-writes';
import type { Moment as OsMoment } from '@chronolog/wasm-os/timeline';
import type { ProcStep } from '@chronolog/wasm-os/shapes';
import type { SharedPoint } from './shared-points.ts';

export type { ProcStep };

/** The error a write gets while the Desktop shows an earlier moment. */
export function viewingPastError() {
  return Object.assign(new Error('You are looking at an earlier moment. Go back to now, or fork from here, to change things.'), { code: 'VIEWING_PAST' });
}

export type Moment = Partial<OsMoment> & { id: string };

export interface MomentPage {
  moments?: Moment[];
  next?: string | null;
  more?: boolean;
}

/** The machine as it was. */
export interface Past {
  release?: () => unknown;
}

export interface PastError {
  code: string;
  message: string;
}

export type TimelineState<P extends Past> = Readonly<{
  mode: 'present' | 'past';
  moments: readonly Moment[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  selected: Moment | null;
  past: P | null;
  opening: boolean;
  pastError: PastError | null;
}>;

/** The most moments the bar keeps (the latest ones); older ones load on request. */
export const MOMENT_LIMIT = 2000;

export interface MachineTimelineOptions<P extends Past> {
  listMoments: (options: { cursor?: string }) => Promise<MomentPage | null | undefined> | MomentPage;
  openPast: (moment: Moment) => Promise<P> | P;
  onChange?: (state: TimelineState<P>) => unknown;
  limit?: number;
}

/**
 * A timeline over `listMoments({ cursor })` (pages of `{ moments, next, more }`, oldest first) and
 * `openPast(moment)` (a read-only machine with `release()`). `onChange(state)` hears every change.
 */
export function createMachineTimeline<P extends Past = Past>({ listMoments, openPast, onChange = () => {}, limit = MOMENT_LIMIT }: MachineTimelineOptions<P>) {
  let state: TimelineState<P> = Object.freeze({
    mode: 'present', moments: Object.freeze([]), loaded: false, loading: false, error: null,
    selected: null, past: null, opening: false, pastError: null,
  });
  let epoch = 0;
  let loadingPromise: Promise<void> | null = null;
  let destroyed = false;
  const set = (patch: Partial<TimelineState<P>>) => {
    state = Object.freeze({ ...state, ...patch });
    if (!destroyed) onChange(state);
  };
  const release = (past: Past | null | undefined) => { try { void Promise.resolve(past?.release?.()).catch(() => {}); } catch {} };

  // Where to read again from: after the last page whose moments were all final. A provisional
  // moment can still move or go (an earlier-authored write arriving late), so the pages from the
  // first one holding a provisional moment are read again on every load.
  let stable: { cursor: string | null; count: number } = { cursor: null, count: 0 };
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
    const seen = new Set<string>();
    moments = moments.filter(m => !seen.has(m.id) && Boolean(seen.add(m.id)));
    if (moments.length > limit) {
      const drop = moments.length - limit;
      moments = moments.slice(drop);
      stable = { cursor: stable.cursor, count: Math.max(0, stable.count - drop) };
    }
    set({ moments: Object.freeze(moments), loaded: true, error: null });
  }

  /** Load the moments (first call) or the ones after the last loaded (later calls). */
  function load(): Promise<void> {
    if (loadingPromise) return loadingPromise;
    set({ loading: true });
    loadingPromise = pull().catch((error: Error | undefined) => { if (!destroyed) set({ error: error?.message ?? String(error) }); })
      .finally(() => { loadingPromise = null; if (!destroyed) set({ loading: false }); });
    return loadingPromise;
  }

  /**
   * Show the machine right after moment `id` (or the moment at `index`). The latest moment is
   * now: choosing it goes back to now. A later choice wins over an earlier one still opening.
   */
  async function view(target: number | string): Promise<P | null> {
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
      const failure = error as { code?: string; message?: string } | null | undefined;
      set({ opening: false, pastError: { code: failure?.code ?? 'TIME_TRAVEL_FAILED', message: failure?.message ?? String(error) } });
      return null;
    }
  }

  /** One moment earlier (`-1`) or later (`+1`) than the one shown; from now, -1 is the moment before the latest. */
  function step(delta: number): Promise<P | null> | null {
    const count = state.moments.length;
    if (!count) return null;
    const at = state.mode === 'past' ? state.moments.findIndex(m => m.id === state.selected?.id) : count - 1;
    if (at < 0) return null;
    const to = Math.max(0, Math.min(count - 1, at + delta));
    if (to === at) return null;
    return view(to);
  }

  /** Leave the past: the Desktop shows and changes the present again. */
  function backToNow(): void {
    epoch++;
    release(state.past);
    set({ mode: 'present', selected: null, past: null, opening: false, pastError: null });
  }

  return {
    get state(): TimelineState<P> { return state; },
    load, view, step, backToNow,
    /** Whether shared writes may happen now. */
    canWrite: (): boolean => state.mode === 'present',
    /** Throw `VIEWING_PAST` while an earlier moment is shown. */
    guard(): void { if (state.mode !== 'present') throw viewingPastError(); },
    /** `fn` that first checks the guard: for every path that writes the shared machine. */
    guarded: <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => (...args: A): Promise<R> => {
      if (state.mode !== 'present') return Promise.reject(viewingPastError());
      return fn(...args);
    },
    destroy(): void {
      destroyed = true;
      epoch++;
      release(state.past);
    },
  };
}

/**
 * `session` with its writes (`submit`, `write`, `command`) refused with `VIEWING_PAST` while
 * `timeline.canWrite()` is false, except `background(submission)` work (`backgroundWrite`: process
 * wake-ups that were due).
 * Everything else (reads, queries, branches) passes through. Restore and fork use the session
 * itself: they change the present, or a fork, on purpose.
 */
export function guardSession<S extends object>(
  session: S,
  timeline: { canWrite(): boolean },
  { background = backgroundWrite, refusal = viewingPastError }: { background?: (submission: { operationId?: string }) => unknown; refusal?: () => Error } = {},
): S {
  const refuse = () => Promise.reject(refusal());
  return new Proxy(session, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property === 'submit') {
        return (submission: { operationId?: string }) => (timeline.canWrite() || background(submission) ? value.call(target, submission) : refuse());
      }
      if (property === 'write' || property === 'command') {
        return (...args: unknown[]) => (timeline.canWrite() ? value.apply(target, args) : refuse());
      }
      return value.bind(target);
    },
  });
}

/** The index of the moment at or before `atMs` (or -1 when every moment is later). */
export function momentAt(moments: readonly { atMs?: number | null }[], atMs: number): number {
  let found = -1;
  for (let i = 0; i < moments.length; i++) {
    const at = moments[i]?.atMs;
    if (typeof at === 'number' && Number.isFinite(at) && at <= atMs) found = i;
  }
  return found;
}

export interface KeptWindow {
  id: string;
  pid?: string;
  points?: SharedPoint[];
}

/** What one window kept of a moment. */
export type Retained =
  | { id: string; status: 'later' | 'not-kept' | 'none' }
  | { id: string; status: 'point'; point: SharedPoint }
  | { id: string; status: 'step'; step: ProcStep };

/**
 * What each window of `windows` kept of the moment `atMs`, without the machine's past: a GUI
 * window's last point at or before it, a process window's last retained step at or before it.
 * `status` is `point`, `step`, `later` (opened after that moment), `not-kept` (its history no
 * longer reaches back so far) or `none` (it keeps no history of its own). `proc(win)` gives a
 * process window's process.
 */
export function retainedAt<W extends KeptWindow>(
  windows: readonly (W | null | undefined)[] | null | undefined,
  atMs: number,
  { proc = () => null }: { proc?: (win: W) => { stepHistory?: ProcStep[] } | null | undefined } = {},
): Retained[] {
  const out: Retained[] = [];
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
      const steps = p.stepHistory.filter(s => typeof s?.timeMs === 'number' && Number.isFinite(s.timeMs) && s.timeMs <= atMs);
      const step = steps.reduce<ProcStep | null>((best, s) => (!best || s.step > best.step ? s : best), null);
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

/** A moment in plain words for the bar: `14:03:12 · Ada · Ran rm -rf project`. */
export function momentText(
  moment: Moment | { atMs?: number | null; label?: string } | null | undefined,
  { who = () => null, time = (ms: number) => new Date(ms).toLocaleTimeString() }: { who?: (moment: { atMs?: number | null; label?: string }) => string | null | undefined; time?: (ms: number) => string } = {},
): string {
  if (!moment) return 'Now';
  const name = who(moment);
  return [typeof moment.atMs === 'number' && Number.isFinite(moment.atMs) ? time(moment.atMs) : null, name, moment.label].filter(Boolean).join(' · ');
}

export const SECTION_ITEMS = 200;

/** A moment to fork at; null is now. */
export type ForkMoment = { factId: string } | null;

export interface DiffItem {
  kind: string;
  id: string;
  text?: string;
  sides: string[];
}

export interface DiffSection {
  key: string;
  title: string;
  total: number;
  items: DiffItem[];
  more: number;
}

/** What `diffMachines` answers, as far as it is listed. */
export interface MachineDiff {
  vfs?: { added?: string[]; modified?: string[]; deleted?: string[] };
  windows?: { opened?: string[]; changed?: string[]; closed?: string[] };
  procs?: { pid: string; before?: string | null; after?: string | null }[];
}

/**
 * `diffMachines(left, right)` as sections a person reads: what only one side has, what both have
 * but differently. `left` and `right` name the sides ('Main', 'Then', 'Now'). Each item
 * says which sides it can be opened on. Sections list at most `limit` items and count the rest.
 */
export function diffSections(diff: MachineDiff | null | undefined, { left = 'Left', right = 'Right', limit = SECTION_ITEMS }: { left?: string; right?: string; limit?: number } = {}): DiffSection[] {
  const section = (key: string, title: string, items: DiffItem[]): DiffSection => ({ key, title, total: items.length, items: items.slice(0, limit), more: Math.max(0, items.length - limit) });
  const files = (paths: string[] | undefined, sides: string[]): DiffItem[] => (paths ?? []).map(path => ({ kind: 'file', id: path, sides }));
  const windows = (ids: string[] | undefined, sides: string[]): DiffItem[] => (ids ?? []).map(id => ({ kind: 'window', id, sides }));
  const procs: DiffItem[] = (diff?.procs ?? []).map(p => ({
    kind: 'process', id: p.pid,
    text: `${p.before ?? 'not running'} → ${p.after ?? 'gone'}`,
    sides: p.before === null ? ['right'] : p.after === null ? ['left'] : ['left', 'right'],
  }));
  return [
    section('files-right', `Files only in ${right}`, files(diff?.vfs?.added, ['right'])),
    section('files-changed', 'Files that differ', files(diff?.vfs?.modified, ['left', 'right'])),
    section('files-left', `Files only in ${left}`, files(diff?.vfs?.deleted, ['left'])),
    section('windows-right', `Windows only in ${right}`, windows(diff?.windows?.opened, ['right'])),
    section('windows-changed', 'Windows that differ', windows(diff?.windows?.changed, ['left', 'right'])),
    section('windows-left', `Windows only in ${left}`, windows(diff?.windows?.closed, ['left'])),
    section('processes', 'Processes that differ', procs),
  ].filter(s => s.total > 0);
}

/** What two machines differ in, in one line: "3 files, 1 window and 2 processes differ", or that nothing does. */
export function diffSummary(sections: readonly Pick<DiffSection, 'key' | 'total'>[]): string {
  const count = (kind: string) => sections.filter(s => s.key.startsWith(kind)).reduce((n, s) => n + s.total, 0);
  const kinds: [string, string][] = [['files', 'file'], ['windows', 'window'], ['processes', 'process']];
  const parts = kinds
    .map(([key, one]): [number, string] => [count(key), one]).filter(([n]) => n > 0)
    .map(([n, one]) => `${n} ${n === 1 ? one : one === 'process' ? 'processes' : one + 's'}`);
  if (!parts.length) return 'They are the same.';
  const text = parts.length === 1 ? (parts[0] ?? '') : parts.slice(0, -1).join(', ') + ' and ' + parts.at(-1);
  return `${text} ${parts.length === 1 && /^1 /u.test(parts[0] ?? '') ? 'differs' : 'differ'}.`;
}
