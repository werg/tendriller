// Boot and admission timeline: a small process-wide recorder of named instants and spans.
//
// Every entry is also written to the realm's Performance timeline as a `tendril:<name>`
// mark (instants) or measure (spans), so the phases show up in the DevTools Performance
// panel next to network and CPU activity. Times are wall-clock epoch milliseconds with
// sub-millisecond resolution (`performance.timeOrigin + performance.now()`), which lets a
// dedicated Worker's entries be replayed onto the page's timeline (`replayTimeline`).
//
// Recording is cheap (an array push and one Performance entry) and bounded; it never does
// network or storage work.

import type { Caught } from './log-primitives.ts';

/** One boot/admission timeline entry. */
export interface TimelineEntry {
  readonly name: string;
  /** Wall-clock epoch milliseconds (sub-ms resolution). */
  readonly at: number;
  /** Present on spans (performance measures). */
  readonly ms?: number;
  readonly detail?: Readonly<Record<string, unknown>>;
  /** The realm the entry was recorded in when replayed from elsewhere (e.g. `'worker'`). */
  readonly source?: string;
}

const MAX_ENTRIES = 400;
const PREFIX = 'tendril:';
const entries: TimelineEntry[] = [];
const listeners = new Set<(entry: TimelineEntry) => void>();

const perf = globalThis.performance;
const epochNow = (): number =>
  perf?.timeOrigin !== undefined && typeof perf.now === 'function' ? perf.timeOrigin + perf.now() : Date.now();
const round = (value: number): number => Math.round(value * 100) / 100;

function record(entry: TimelineEntry): TimelineEntry {
  if (entries.length >= MAX_ENTRIES) entries.shift();
  entries.push(entry);
  for (const listener of listeners) {
    try {
      listener(entry);
    } catch {
      /* Observers never break recording. */
    }
  }
  return entry;
}

function toPerformance(entry: TimelineEntry): void {
  if (!perf || typeof perf.mark !== 'function' || perf.timeOrigin === undefined) return;
  const startTime = Math.max(0, entry.at - perf.timeOrigin);
  const detail = { ...(entry.detail ?? {}), ...(entry.source ? { source: entry.source } : {}) };
  try {
    if (entry.ms === undefined) perf.mark(PREFIX + entry.name, { startTime, detail });
    else perf.measure(PREFIX + entry.name, { start: startTime, duration: entry.ms, detail });
  } catch {
    /* Older engines without the options form. */
  }
}

const clean = (detail: Readonly<Record<string, unknown>> | undefined): Readonly<Record<string, unknown>> | undefined =>
  detail && typeof detail === 'object' && Object.keys(detail).length ? detail : undefined;

/** Record a named instant. */
export function mark(name: string, detail?: Record<string, unknown>): TimelineEntry {
  const cleaned = clean(detail);
  const entry: TimelineEntry = { name, at: round(epochNow()), ...(cleaned ? { detail: cleaned } : {}) };
  toPerformance(entry);
  return record(entry);
}

/** Record a span that started at `startedAt` (epoch ms from `now()`) and ends now. */
export function measure(name: string, startedAt: number, detail?: Record<string, unknown>): TimelineEntry {
  const end = epochNow();
  const cleaned = clean(detail);
  const entry: TimelineEntry = {
    name,
    at: round(startedAt),
    ms: round(end - startedAt),
    ...(cleaned ? { detail: cleaned } : {}),
  };
  toPerformance(entry);
  return record(entry);
}

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  Boolean(value) && typeof (value as { then?: unknown }).then === 'function';

/** Time `fn` (sync or async) as a span; failures are recorded with `detail.error`. */
export function span<T>(name: string, fn: () => T, detail?: Record<string, unknown>): T {
  const startedAt = epochNow();
  let result: T;
  try {
    result = fn();
  } catch (error) {
    measure(name, startedAt, { ...detail, error: errorCode(error) });
    throw error;
  }
  if (isThenable(result)) {
    return result.then(
      (value) => {
        measure(name, startedAt, detail);
        return value;
      },
      (error) => {
        measure(name, startedAt, { ...detail, error: errorCode(error) });
        throw error;
      },
    ) as T;
  }
  measure(name, startedAt, detail);
  return result;
}

/** Epoch milliseconds on the timeline's clock. */
export const now = epochNow;

/** A copy of every entry recorded in this realm (oldest first). */
export function timeline(): TimelineEntry[] {
  return entries.slice();
}

/** Observe entries as they are recorded; returns an unsubscribe function. */
export function onTimeline(listener: (entry: TimelineEntry) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Append entries recorded in another realm (a dedicated Worker) to this realm's timeline and
 * Performance timeline, tagged with `source`. Entries keep their epoch timestamps.
 */
export function replayTimeline(list: readonly TimelineEntry[], { source = 'worker' }: { source?: string } = {}): void {
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item.name !== 'string' || !Number.isFinite(item.at)) continue;
    const cleaned = clean(item.detail);
    const entry: TimelineEntry = {
      name: item.name,
      at: item.at,
      ...(Number.isFinite(item.ms) ? { ms: item.ms } : {}),
      ...(cleaned ? { detail: cleaned } : {}),
      source,
    };
    toPerformance(entry);
    record(entry);
  }
}

function errorCode(error: unknown): string {
  const failure = error as Caught;
  return String(failure?.code ?? failure?.message ?? error ?? 'error').slice(0, 80);
}
