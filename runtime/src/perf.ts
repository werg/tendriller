// Local, no-network performance inspection: the `tendril:*` boot timeline (page and
// session Worker phases recorded by `@tendriller/core/timeline`) plus navigation timing.
import type { RuntimePerf } from "../../contract/index.mjs";

const PREFIX = "tendril:";
const round = (value: number) => Math.round(value * 10) / 10;

/** Record a runtime milestone on the page's Performance timeline. */
export function runtimeMark(name: string, detail?: Record<string, unknown>): void {
  try { performance.mark(PREFIX + name, detail ? { detail } : undefined); } catch { /* No Performance timeline. */ }
}

export function readPerf(): RuntimePerf {
  const marks: Record<string, number> = {}, spans: Record<string, { start: number; ms: number }> = {};
  const entries: { name: string; t: number; ms?: number; source?: string; detail?: unknown }[] = [];
  let list: PerformanceEntry[] = [];
  try { list = [...performance.getEntriesByType("mark"), ...performance.getEntriesByType("measure")]; } catch { /* Unsupported. */ }
  for (const entry of list.filter(item => item.name.startsWith(PREFIX)).sort((a, b) => a.startTime - b.startTime)) {
    const name = entry.name.slice(PREFIX.length), detail = (entry as PerformanceMark).detail as Record<string, unknown> | null;
    const source = typeof detail?.source === "string" ? detail.source : undefined;
    const row = { name, t: round(entry.startTime), ...(entry.entryType === "measure" ? { ms: round(entry.duration) } : {}),
      ...(source ? { source } : {}), ...(detail && Object.keys(detail).some(key => key !== "source") ? { detail } : {}) };
    entries.push(row);
    if (row.ms === undefined) { if (!(name in marks)) marks[name] = row.t; }
    else if (!(name in spans)) spans[name] = { start: row.t, ms: row.ms };
  }
  let navigation: RuntimePerf["navigation"] = null;
  try {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (nav) navigation = { ttfb: round(nav.responseStart), domContentLoaded: round(nav.domContentLoadedEventEnd) || null,
      load: round(nav.loadEventEnd) || null, transferSize: nav.transferSize, type: nav.type };
  } catch { /* Unsupported. */ }
  return { timeOrigin: performance.timeOrigin, now: round(performance.now()), navigation, marks, spans, entries };
}
