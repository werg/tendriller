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

const MAX_ENTRIES = 400;
const PREFIX = 'tendril:';
const entries = [];
const listeners = new Set();
const once = new Set();

const perf = globalThis.performance;
const epochNow = () => perf?.timeOrigin !== undefined && typeof perf.now === 'function' ? perf.timeOrigin + perf.now() : Date.now();
const round = value => Math.round(value * 100) / 100;

function record(entry) {
  if (entries.length >= MAX_ENTRIES) entries.shift();
  entries.push(entry);
  for (const listener of listeners) { try { listener(entry); } catch { /* Observers never break recording. */ } }
  return entry;
}

function toPerformance(entry) {
  if (!perf || typeof perf.mark !== 'function' || perf.timeOrigin === undefined) return;
  const startTime = Math.max(0, entry.at - perf.timeOrigin);
  const detail = { ...(entry.detail ?? {}), ...(entry.source ? { source: entry.source } : {}) };
  try {
    if (entry.ms === undefined) perf.mark(PREFIX + entry.name, { startTime, detail });
    else perf.measure(PREFIX + entry.name, { start: startTime, duration: entry.ms, detail });
  } catch { /* Older engines without the options form. */ }
}

const clean = detail => detail && typeof detail === 'object' && Object.keys(detail).length ? detail : undefined;

/** Record a named instant. */
export function mark(name, detail) {
  const entry = { name, at: round(epochNow()), ...(clean(detail) ? { detail: clean(detail) } : {}) };
  toPerformance(entry);
  return record(entry);
}

/** Record a named instant only the first time it happens in this realm (e.g. `admission:member`). */
export function markOnce(name, detail) {
  if (once.has(name)) return null;
  once.add(name);
  return mark(name, detail);
}

/** Record a span that started at `startedAt` (epoch ms from `now()`) and ends now. */
export function measure(name, startedAt, detail) {
  const end = epochNow();
  const entry = { name, at: round(startedAt), ms: round(end - startedAt), ...(clean(detail) ? { detail: clean(detail) } : {}) };
  toPerformance(entry);
  return record(entry);
}

/** Time `fn` (sync or async) as a span; failures are recorded with `detail.error`. */
export function span(name, fn, detail) {
  const startedAt = epochNow();
  let result;
  try { result = fn(); } catch (error) { measure(name, startedAt, { ...detail, error: errorCode(error) }); throw error; }
  if (result && typeof result.then === 'function') {
    return result.then(
      value => { measure(name, startedAt, detail); return value; },
      error => { measure(name, startedAt, { ...detail, error: errorCode(error) }); throw error; },
    );
  }
  measure(name, startedAt, detail);
  return result;
}

/** Epoch milliseconds on the timeline's clock. */
export const now = epochNow;

/** A copy of every entry recorded in this realm (oldest first). */
export function timeline() { return entries.slice(); }

/** Observe entries as they are recorded; returns an unsubscribe function. */
export function onTimeline(listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Append entries recorded in another realm (a dedicated Worker) to this realm's timeline and
 * Performance timeline, tagged with `source`. Entries keep their epoch timestamps.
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

/**
 * Summarize a timeline relative to `origin` (epoch ms, default the realm's timeOrigin):
 * `{ origin, marks: { name: msSinceOrigin }, spans: { name: { start, ms } }, entries }`.
 * Repeated names keep their first occurrence in `marks`/`spans`; `entries` keeps all.
 */
export function summarizeTimeline(list = entries, origin = perf?.timeOrigin ?? (list[0]?.at ?? 0)) {
  const marks = {}, spans = {};
  const rows = list.map(entry => ({ name: entry.name, t: round(entry.at - origin), ...(entry.ms !== undefined ? { ms: entry.ms } : {}),
    ...(entry.source ? { source: entry.source } : {}), ...(entry.detail ? { detail: entry.detail } : {}) }));
  for (const row of rows) {
    if (row.ms === undefined) { if (!(row.name in marks)) marks[row.name] = row.t; }
    else if (!(row.name in spans)) spans[row.name] = { start: row.t, ms: row.ms };
  }
  return { origin, marks, spans, entries: rows };
}

function errorCode(error) {
  return String(error?.code ?? error?.message ?? error ?? 'error').slice(0, 80);
}

/** Test helper: forget every entry and once-marker in this realm. */
export function resetTimeline() { entries.length = 0; once.clear(); }
