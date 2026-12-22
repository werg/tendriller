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

/**
 * One boot/admission timeline entry.
 * @typedef {object} TimelineEntry
 * @property {string} name
 * @property {number} at Wall-clock epoch milliseconds (sub-ms resolution).
 * @property {number} [ms] Present on spans (performance measures).
 * @property {Readonly<Record<string, unknown>>} [detail]
 * @property {string} [source] The realm the entry was recorded in when replayed from elsewhere (e.g. `'worker'`).
 */

const MAX_ENTRIES = 400;
const PREFIX = 'tendril:';
/** @type {TimelineEntry[]} */
const entries = [];
/** @type {Set<(entry: TimelineEntry) => void>} */
const listeners = new Set();

const perf = globalThis.performance;
const epochNow = () => perf?.timeOrigin !== undefined && typeof perf.now === 'function' ? perf.timeOrigin + perf.now() : Date.now();
/** @param {number} value */
const round = value => Math.round(value * 100) / 100;

/** @param {TimelineEntry} entry */
function record(entry) {
  if (entries.length >= MAX_ENTRIES) entries.shift();
  entries.push(entry);
  for (const listener of listeners) { try { listener(entry); } catch { /* Observers never break recording. */ } }
  return entry;
}

/** @param {TimelineEntry} entry */
function toPerformance(entry) {
  if (!perf || typeof perf.mark !== 'function' || perf.timeOrigin === undefined) return;
  const startTime = Math.max(0, entry.at - perf.timeOrigin);
  const detail = { ...(entry.detail ?? {}), ...(entry.source ? { source: entry.source } : {}) };
  try {
    if (entry.ms === undefined) perf.mark(PREFIX + entry.name, { startTime, detail });
    else perf.measure(PREFIX + entry.name, { start: startTime, duration: entry.ms, detail });
  } catch { /* Older engines without the options form. */ }
}

/** @param {Readonly<Record<string, unknown>> | undefined} detail */
const clean = detail => detail && typeof detail === 'object' && Object.keys(detail).length ? detail : undefined;

/**
 * Record a named instant.
 * @param {string} name
 * @param {Record<string, unknown>} [detail]
 * @returns {TimelineEntry}
 */
export function mark(name, detail) {
  const entry = { name, at: round(epochNow()), ...(clean(detail) ? { detail: clean(detail) } : {}) };
  toPerformance(entry);
  return record(entry);
}

/**
 * Record a span that started at `startedAt` (epoch ms from `now()`) and ends now.
 * @param {string} name
 * @param {number} startedAt
 * @param {Record<string, unknown>} [detail]
 * @returns {TimelineEntry}
 */
export function measure(name, startedAt, detail) {
  const end = epochNow();
  const entry = { name, at: round(startedAt), ms: round(end - startedAt), ...(clean(detail) ? { detail: clean(detail) } : {}) };
  toPerformance(entry);
  return record(entry);
}

/**
 * Time `fn` (sync or async) as a span; failures are recorded with `detail.error`.
 * @template T
 * @param {string} name
 * @param {() => T} fn
 * @param {Record<string, unknown>} [detail]
 * @returns {T}
 */
export function span(name, fn, detail) {
  const startedAt = epochNow();
  let result;
  try { result = fn(); } catch (error) { measure(name, startedAt, { ...detail, error: errorCode(error) }); throw error; }
  if (isThenable(result)) {
    return /** @type {T} */ (result.then(
      value => { measure(name, startedAt, detail); return value; },
      error => { measure(name, startedAt, { ...detail, error: errorCode(error) }); throw error; },
    ));
  }
  measure(name, startedAt, detail);
  return result;
}

/** @param {unknown} value @returns {value is PromiseLike<unknown>} */
const isThenable = value => Boolean(value) && typeof /** @type {{ then?: unknown }} */ (value).then === 'function';

/** Epoch milliseconds on the timeline's clock. */
export const now = epochNow;

/**
 * A copy of every entry recorded in this realm (oldest first).
 * @returns {TimelineEntry[]}
 */
export function timeline() { return entries.slice(); }

/**
 * Observe entries as they are recorded; returns an unsubscribe function.
 * @param {(entry: TimelineEntry) => void} listener
 * @returns {() => void}
 */
export function onTimeline(listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Append entries recorded in another realm (a dedicated Worker) to this realm's timeline and
 * Performance timeline, tagged with `source`. Entries keep their epoch timestamps.
 * @param {readonly TimelineEntry[]} list
 * @param {{ source?: string }} [options]
 * @returns {void}
 */
export function replayTimeline(list, { source = 'worker' } = {}) {
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item.name !== 'string' || !Number.isFinite(item.at)) continue;
    const entry = { name: item.name, at: item.at, ...(Number.isFinite(item.ms) ? { ms: item.ms } : {}),
      ...(clean(item.detail) ? { detail: item.detail } : {}), source };
    toPerformance(entry);
    record(entry);
  }
}

/** @param {unknown} error */
function errorCode(error) {
  const failure = /** @type {import('./log-primitives.mjs').Caught} */ (error);
  return String(failure?.code ?? failure?.message ?? error ?? 'error').slice(0, 80);
}

