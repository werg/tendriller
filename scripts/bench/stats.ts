import type { BenchRequestItem } from '../harness/front-worker.ts';

// Small statistics and table helpers for the benchmark report.

export interface NumericSummary {
  n: number;
  median: number | null;
  p90: number | null;
  min: number | null;
  max: number | null;
}

export interface RouteAggregate {
  endpoint: string;
  count: number;
  statuses: Record<string, number>;
  bytes: number;
  requestBytes: number;
  errors?: Record<string, number>;
  ms: NumericSummary;
  serverTiming: Record<string, NumericSummary>;
}

export interface CheckpointPublicationCost {
  publications: number;
  refused: Record<string, number>;
  requests: number;
  bytes: number;
  requestsPerPublication: number | null;
  bytesPerPublication: number | null;
  perPublication: Array<{ requests: number; bytes: number }>;
}

export interface PerfSnapshot {
  marks?: Record<string, number>;
  spans?: Record<string, { ms: number; start: number }>;
  entries?: Array<{ name: string; detail?: Record<string, unknown> }>;
}

export interface WaterfallRow {
  start: number;
  duration: number;
  cached?: boolean;
}

export function quantile(values: number[], q: number): number | null {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

export function summarize(values: number[]): NumericSummary {
  const finite = values.filter(Number.isFinite);
  if (!finite.length) return { n: 0, median: null, p90: null, min: null, max: null };
  const round = (value: number): number => Math.round(value * 10) / 10;
  return {
    n: finite.length,
    median: round(quantile(finite, 0.5)!),
    p90: round(quantile(finite, 0.9)!),
    min: round(Math.min(...finite)),
    max: round(Math.max(...finite)),
  };
}

/** Summaries for every numeric key present in any run. */
export function summarizeRuns(runs: Array<Record<string, unknown>>, keys?: string[]): Record<string, NumericSummary> {
  const names = keys ?? [...new Set(runs.flatMap((run) => Object.keys(run).filter((key) => typeof run[key] === 'number')))];
  return Object.fromEntries(names.map((name) => [name, summarize(runs.map((run) => run[name] as number))]));
}

/** The run whose `key` is the median, used to pick a representative waterfall. */
export function medianRun<T extends { metrics?: Record<string, number | null | undefined> }>(runs: T[], key: string): T | undefined {
  const ranked = runs
    .filter((run) => Number.isFinite(run.metrics?.[key]))
    .sort((a, b) => (a.metrics![key] as number) - (b.metrics![key] as number));
  return ranked[Math.floor((ranked.length - 1) / 2)] ?? runs[0];
}

export function table(rows: Array<Record<string, unknown>>, columns: string[]): string {
  const cells = rows.map((row) =>
    columns.map((column) => {
      const value = row[column];
      return value === null || value === undefined ? '-' : typeof value === 'number' ? String(value) : String(value);
    }),
  );
  const widths = columns.map((column, index) => Math.max(column.length, ...cells.map((row) => row[index].length)));
  const line = (values: string[]): string =>
    values.map((value, index) => (index === 0 ? value.padEnd(widths[index]) : value.padStart(widths[index]))).join('  ');
  return [line(columns), widths.map((width) => '-'.repeat(width)).join('  '), ...cells.map(line)].join('\n');
}

/**
 * The most requests of a waterfall that ran one after the other, each begun once the one before had
 * ended: how many round trips a slow connection adds, whatever each took here. Requests the
 * browser's own cache answered cost none.
 */
export function requestSteps(rows: WaterfallRow[]): number {
  let steps = 0;
  let end = -Infinity;
  for (const row of rows.filter((r) => Number.isFinite(r.duration) && r.cached !== true).sort((a, b) => a.start + a.duration - b.start - b.duration)) {
    if (row.start < end) continue;
    steps++;
    end = row.start + row.duration;
  }
  return steps;
}

/** Parse a Server-Timing header into {name: dur}. */
export function parseServerTiming(header: string | undefined): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const part of String(header ?? '').split(',')) {
    const [name, ...params] = part.trim().split(';');
    if (!name) continue;
    const dur = params.map((param) => /^\s*dur=([\d.]+)/.exec(param)).find(Boolean);
    out[name.trim()] = dur ? Number(dur[1]) : null;
  }
  return out;
}

/** Aggregate host request log items per method+route. */
export function aggregateRoutes(items: BenchRequestItem[]): RouteAggregate[] {
  interface MutableGroup {
    endpoint: string;
    count: number;
    ms: number[];
    statuses: Record<string, number>;
    serverTiming: Record<string, number[]>;
    bytes: number;
    requestBytes: number;
    errors: Record<string, number>;
  }
  const groups = new Map<string, MutableGroup>();
  for (const item of items) {
    const key = `${item.method} ${item.route}${item.ws ? ' [ws]' : ''}`;
    let group = groups.get(key);
    if (!group) {
      group = { endpoint: key, count: 0, ms: [], statuses: {}, serverTiming: {}, bytes: 0, requestBytes: 0, errors: {} };
      groups.set(key, group);
    }
    group.count++;
    if (typeof item.ms === 'number' && Number.isFinite(item.ms)) group.ms.push(item.ms);
    const statusKey = String(item.status ?? 'none');
    group.statuses[statusKey] = (group.statuses[statusKey] ?? 0) + 1;
    if (typeof item.bytes === 'number' && Number.isFinite(item.bytes)) group.bytes += item.bytes;
    if (typeof item.requestBytes === 'number' && Number.isFinite(item.requestBytes)) group.requestBytes += item.requestBytes;
    if (item.errorBody) {
      const reason = `${item.status} ${item.errorBody}`;
      group.errors[reason] = (group.errors[reason] ?? 0) + 1;
    }
    for (const [name, dur] of Object.entries(parseServerTiming(item.serverTiming))) {
      if (typeof dur === 'number' && Number.isFinite(dur)) (group.serverTiming[name] ??= []).push(dur);
    }
  }
  return [...groups.values()]
    .sort((a, b) => b.count - a.count)
    .map((group) => ({
      endpoint: group.endpoint,
      count: group.count,
      statuses: group.statuses,
      bytes: group.bytes,
      requestBytes: group.requestBytes,
      // Refusal reasons (status and body start) with their counts, most frequent first
      ...(Object.keys(group.errors).length
        ? { errors: Object.fromEntries(Object.entries(group.errors).sort((a, b) => b[1] - a[1]).slice(0, 5)) }
        : {}),
      ms: summarize(group.ms),
      serverTiming: Object.fromEntries(Object.entries(group.serverTiming).map(([name, values]) => [name, summarize(values)])),
    }));
}

/**
 * What a page's checkpoint publications cost the service, from the host log (`item.page` is the
 * page's subdomain): `publications` accepted `publishCheckpoint` requests, `requests` those plus the
 * page's `putContent` requests after its first fact and before its last publication (the bundle
 * parts; a notes page puts no other content while it is seeded and idle, so this is the bundles'
 * cost or an upper bound of it), `bytes` their request bodies, and the same per publication.
 */
export function checkpointPublicationCost(items: BenchRequestItem[], page: string): CheckpointPublicationCost {
  const mine = items.filter((item) => item.page === page).sort((a, b) => a.seq - b.seq);
  // The page's own content (its programs, put when the log is created) goes up before its first
  // fact; a publication's parts go up after that, ahead of its publishCheckpoint.
  const firstFact = mine.find((item) => /\/_tendril\/log\/submitEntr/.test(item.route ?? ''))?.seq ?? Infinity;
  const publishes = mine.filter((item) => item.route?.endsWith('/_tendril/log/publishCheckpoint') && item.status === 200);
  const lastPublish = publishes.at(-1)?.seq ?? -Infinity;
  const puts = mine.filter((item) => item.route?.endsWith('/_tendril/log/putContent') && item.seq > firstFact && item.seq < lastPublish);
  const bytes = [...publishes, ...puts].reduce((sum, item) => sum + (item.requestBytes ?? 0), 0);
  const publications = publishes.length;
  // Refused or failed publishCheckpoint requests, by status (their parts count above)
  const refused: Record<string, number> = {};
  for (const item of mine) {
    if (item.route?.endsWith('/_tendril/log/publishCheckpoint') && item.status !== 200) {
      const k = String(item.status ?? 'none');
      refused[k] = (refused[k] ?? 0) + 1;
    }
  }
  return {
    publications,
    refused,
    requests: publishes.length + puts.length,
    bytes,
    requestsPerPublication: publications ? Math.round(((publishes.length + puts.length) / publications) * 10) / 10 : null,
    bytesPerPublication: publications ? Math.round(bytes / publications) : null,
    perPublication: publishes.map((publish, index) => {
      const after = index ? publishes[index - 1].seq : firstFact;
      const parts = puts.filter((item) => item.seq > after && item.seq < publish.seq);
      return {
        requests: 1 + parts.length,
        bytes: (publish.requestBytes ?? 0) + parts.reduce((sum, item) => sum + (item.requestBytes ?? 0), 0),
      };
    }),
  };
}

/**
 * Chronolog's boot work counters (`worker:perf-counters`: QuickJS calls and bridges, SQLite, CBOR,
 * hashing, with `.ms` totals). Call counts are deterministic for a workload, so they flag a
 * regression on any machine; `.ms` totals are timings like the rest.
 */
export function perfCounters(perf: PerfSnapshot | null | undefined): Record<string, number> {
  const entry = (perf?.entries ?? []).find((item) => item.name === 'worker:perf-counters');
  const out: Record<string, number> = {};
  for (const [name, value] of Object.entries(entry?.detail ?? {})) {
    if (typeof value === 'number' && Number.isFinite(value)) out[name] = value;
  }
  return out;
}

/**
 * Flatten one run's `tendril.perf()` output into numeric keys for `summarizeRuns`:
 * `at <mark>` (ms since navigation start), `span <name>` (duration) and `span <name>@start`.
 */
export function flattenPerf(perf: PerfSnapshot | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (!perf) return out;
  for (const [name, t] of Object.entries(perf.marks ?? {})) out[`at ${name}`] = t;
  for (const [name, value] of Object.entries(perf.spans ?? {})) {
    out[`span ${name}`] = value.ms;
    out[`span ${name}@start`] = value.start;
  }
  return out;
}

/**
 * A desktop result (`desktop-os.ts`, format tendriller-bench-desktop-os-v1) as bench-shaped
 * scenarios: one scenario per step, one run per sample, its numeric fields and marks as metrics.
 */
export function desktopScenarios(result: {
  runs?: Array<{ samples?: Array<{ name: string; marks?: Record<string, number>; [key: string]: unknown }> }>;
}): Record<string, { runs: Array<{ metrics: Record<string, number> }> }> {
  const scenarios: Record<string, { runs: Array<{ metrics: Record<string, number> }> }> = {};
  for (const run of result.runs ?? []) {
    for (const sample of run.samples ?? []) {
      const metrics: Record<string, number> = {};
      for (const [key, value] of Object.entries({ ...sample, ...(sample.marks ?? {}) })) {
        if (typeof value === 'number' && Number.isFinite(value)) metrics[key] = value;
      }
      (scenarios[sample.name] ??= { runs: [] }).runs.push({ metrics });
    }
  }
  return scenarios;
}
