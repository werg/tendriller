/** One boot/admission timeline entry; `at` is wall-clock epoch milliseconds (sub-ms resolution). */
export interface TimelineEntry {
  readonly name: string;
  readonly at: number;
  /** Present on spans (performance measures). */
  readonly ms?: number;
  readonly detail?: Readonly<Record<string, unknown>>;
  /** Realm the entry was recorded in when replayed from elsewhere (e.g. `'worker'`). */
  readonly source?: string;
}
/** Record a named instant (also a `tendril:<name>` Performance mark). */
export function mark(name: string, detail?: Record<string, unknown>): TimelineEntry;
/** Record a span from `startedAt` (from `now()`) to now (also a `tendril:<name>` Performance measure). */
export function measure(name: string, startedAt: number, detail?: Record<string, unknown>): TimelineEntry;
/** Time a sync or async function as a span; failures add `detail.error`. */
export function span<T>(name: string, fn: () => T, detail?: Record<string, unknown>): T;
/** Epoch milliseconds on the timeline clock. */
export function now(): number;
export function timeline(): TimelineEntry[];
export function onTimeline(listener: (entry: TimelineEntry) => void): () => void;
/** Append entries recorded in another realm (a dedicated Worker), tagged with `source`. */
export function replayTimeline(entries: readonly TimelineEntry[], options?: { source?: string }): void;
