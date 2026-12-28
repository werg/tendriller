#!/usr/bin/env node
// Compare two `npm run bench` result files: per scenario and metric, the medians,
// the relative change, and a two-sided Mann-Whitney U p-value over the raw runs
// (exact for small samples), so a change is only called out when it is unlikely
// to be run-to-run noise.
//
//   npm run bench:compare -- before.json after.json [--all] [--alpha 0.05] [--json]
//
// Either side may be a comma-separated list of files whose runs are pooled (for example
// several chaos or stress seeds; their reports carry bench-shaped `scenarios`).
//
// `--gate` is the release check (CI, after scripts/bench/paired.ts): the two sides were measured
// visit by visit in turns, so run i of file k on one side is paired with run i of file k on the
// other. Per scenario and headline metric the change is the Hodges-Lehmann estimate of the paired
// ratios and the noise is its confidence interval (Wilcoxon signed rank, 1 - alpha; alpha 0.01
// here). Red (exit 1): the candidate is worse by more than `--share` (0.05) and the whole interval
// is above zero, or the candidate failed a scenario the live release ran. A scenario the live
// release cannot run is reported and is not red.
//
//   node scripts/bench/compare.ts --gate live-1.json,live-2.json candidate-1.json,candidate-2.json [--share 0.05] [--summary FILE]
import { appendFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { desktopScenarios, flattenPerf, quantile, table } from './stats.ts';
import type { PerfSnapshot } from './stats.ts';

interface BenchScenarioData {
  runs?: Array<{ metrics?: Record<string, number>; perf?: PerfSnapshot }>;
  samples?: Array<Record<string, number>>;
  error?: unknown;
}

interface BenchResultFile {
  format?: string;
  startedAt?: string;
  options?: { runs?: number; scenarios?: string[]; throttle?: unknown };
  environment?: { gitHead?: string; gitDirtyFiles?: number };
  scenarios?: Record<string, BenchScenarioData>;
}

export interface PairedChange {
  n: number;
  change: number;
  low: number;
  high: number;
}

export interface GateRow {
  scenario: string;
  metric: string;
  live?: number | null;
  candidate?: number | null;
  n?: number;
  change?: number;
  low?: number;
  high?: number;
  noise?: number;
  verdict: string;
  red: boolean;
}

export interface GateOutcome {
  rows: GateRow[];
  share: number;
  alpha: number;
  red: boolean;
}

/** One result, or several pooled: runs and samples of equal scenario names are concatenated. */
async function load(list: string): Promise<BenchResultFile> {
  const results = await Promise.all(
    list
      .split(',')
      .filter(Boolean)
      .map(async (path) => JSON.parse(await readFile(path, 'utf8')) as BenchResultFile),
  );
  if (results.length === 1) return results[0];
  const scenarios: Record<string, BenchScenarioData> = {};
  for (const result of results) {
    for (const [name, scenario] of Object.entries(result.scenarios ?? {})) {
      const pooled = (scenarios[name] ??= { runs: [], samples: [] });
      pooled.runs!.push(...(scenario.runs ?? []));
      pooled.samples!.push(...(scenario.samples ?? []));
    }
  }
  return { ...results[0], scenarios };
}

const HEADLINE = new Set([
  'ttfb', 'applicationReady', 'canAuthor', 'tendrilReady', 'dataRendered', 'usable', 'requests', 'hostRequests',
  'localMs', 'remoteMs', 'cliMs', 'afterCliMs', 'ms', 'roundTripMs', 'visibleMs', 'canWrite', 'desktop.interactive', 'desktop.session-ready',
]);
// Every bench metric (durations, request and byte counts) is lower-is-better.

/** Raw samples per scenario and metric key. */
function samples(result: BenchResultFile): Record<string, Record<string, number[]>> {
  const out: Record<string, Record<string, number[]>> = {};
  for (const [name, scenario] of Object.entries(result.scenarios ?? {})) {
    const metrics: Record<string, number[]> = (out[name] = {});
    const add = (key: string, value: unknown): void => {
      if (typeof value === 'number' && Number.isFinite(value)) (metrics[key] ??= []).push(value);
    };
    for (const run of scenario.runs ?? []) {
      for (const [key, value] of Object.entries(run.metrics ?? {})) add(key, value);
      for (const [key, value] of Object.entries(flattenPerf(run.perf))) {
        if (!key.endsWith('@start')) add(key, value);
      }
    }
    for (const sample of scenario.samples ?? []) {
      for (const key of ['localMs', 'remoteMs', 'cliMs', 'afterCliMs']) add(key, sample[key]);
    }
  }
  return out;
}

/**
 * The metrics a release is held to; every one is lower-is-better. Bytes are `requestBytes`, what the
 * page and its Workers download: `transferBytes` sees only the document's own fetches, so a file that
 * moves between the document and a Worker changes it with nothing more on the line.
 */
export const GATE_METRICS = ['dataRendered', 'usable', 'canAuthor', 'requests', 'requestBytes'];
/** The load scenarios a bench `--scenarios` entry yields. */
const YIELDS: Record<string, string[]> = {
  private: ['private', 'private-warm'],
  large: ['large', 'large-warm', 'large-phone', 'large-phone-warm'],
};
const LOAD_SCENARIOS = new Set(['cold', 'warm', 'private', 'fresh-large', 'large']);

/**
 * Paired change of `[before, after]` values: the Hodges-Lehmann estimate of the log ratios and its
 * distribution-free 1 - alpha interval from the Wilcoxon signed-rank statistic, as relative changes.
 * Fewer pairs than the interval needs give an unbounded one.
 */
export function pairedChange(pairs: Array<[number, number]>, alpha = 0.01): PairedChange | null {
  const logs = pairs.filter(([a, b]) => a > 0 && b > 0).map(([a, b]) => Math.log(b / a));
  const n = logs.length;
  if (!n) return null;
  const walsh: number[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) walsh.push((logs[i] + logs[j]) / 2);
  }
  walsh.sort((x, y) => x - y);
  // How many of the 2^n sign patterns give each rank sum
  let ways = [1];
  for (let rank = 1; rank <= n; rank++) {
    const next = new Array<number>(ways.length + rank).fill(0);
    ways.forEach((count, sum) => {
      next[sum] += count;
      next[sum + rank] += count;
    });
    ways = next;
  }
  let cut = 0;
  for (let below = 0; cut < ways.length; cut++) {
    below += ways[cut];
    if (below / 2 ** n > alpha / 2) break;
  }
  const relative = (value: number): number => Math.expm1(value);
  return {
    n,
    change: relative(quantile(walsh, 0.5)!),
    low: cut ? relative(walsh[cut - 1]) : -1,
    high: cut ? relative(walsh[walsh.length - cut]) : Infinity,
  };
}

/**
 * The release check over paired result files: `live[k]` and `candidate[k]` took turns.
 */
export function gate(
  live: BenchResultFile[],
  candidate: BenchResultFile[],
  { share = 0.05, alpha = 0.01 }: { share?: number; alpha?: number } = {},
): GateOutcome {
  if (live.length !== candidate.length) throw Error('--gate needs one live result for every candidate result');
  const names = [
    ...new Set(
      [...live, ...candidate]
        .flatMap((result) => result?.options?.scenarios ?? Object.keys(result?.scenarios ?? {}))
        .filter((name) => LOAD_SCENARIOS.has(name))
        .flatMap((name) => YIELDS[name] ?? [name]),
    ),
  ];
  const ran = (result: BenchResultFile | undefined, name: string) => {
    const scenario = result?.scenarios?.[name];
    return scenario?.runs?.length && !scenario.error ? scenario.runs : null;
  };
  const rows: GateRow[] = [];
  for (const name of names) {
    const pairs: Record<string, Array<[number, number]>> = {};
    let candidateFailed = 0;
    let liveMissing = 0;
    live.forEach((before, index) => {
      const a = ran(before, name);
      const b = ran(candidate[index], name);
      if (!a) {
        liveMissing++;
        return;
      }
      if (!b) {
        candidateFailed++;
        return;
      }
      for (let run = 0; run < Math.min(a.length, b.length); run++) {
        for (const metric of GATE_METRICS) {
          const x = a[run].metrics?.[metric];
          const y = b[run].metrics?.[metric];
          if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
            (pairs[metric] ??= []).push([x, y]);
          }
        }
      }
    });
    if (candidateFailed) rows.push({ scenario: name, metric: '-', verdict: 'FAILED on the candidate', red: true });
    else if (liveMissing === live.length) {
      const either = candidate.some((result) => ran(result, name));
      rows.push({
        scenario: name,
        metric: '-',
        verdict: either ? 'the live release cannot run it' : 'NOT MEASURED on either',
        red: !either,
      });
    }
    for (const metric of GATE_METRICS) {
      const values = pairs[metric];
      if (!values) continue;
      const paired = pairedChange(values, alpha);
      const medians = {
        live: quantile(values.map((pair) => pair[0]), 0.5),
        candidate: quantile(values.map((pair) => pair[1]), 0.5),
      };
      if (!paired) {
        rows.push({ scenario: name, metric, ...medians, verdict: '-', red: false });
        continue;
      }
      const { change, low, high, n } = paired;
      const noise = (high - low) / 2;
      const red = change > share && low > 0;
      const verdict = red ? 'SLOWER' : change < -share && high < 0 ? 'faster' : noise > share ? 'same (too noisy to tell)' : 'same';
      rows.push({
        scenario: name,
        metric,
        ...medians,
        n,
        change,
        low,
        high,
        noise,
        verdict: red && !['dataRendered', 'usable', 'canAuthor'].includes(metric) ? 'MORE' : verdict,
        red,
      });
    }
  }
  // Nothing compared is no evidence, not a pass
  return { rows, share, alpha, red: rows.some((row) => row.red) || !rows.some((row) => row.n) };
}

/** The gate's rows as a Markdown table. */
export function gateSummary(
  { rows, share, alpha, red }: GateOutcome,
  title = 'Page loads: candidate against live',
): string {
  const percent = (value: number | undefined): string =>
    typeof value === 'number' && Number.isFinite(value) ? `${value >= 0 ? '+' : ''}${(value * 100).toFixed(1)}%` : '-';
  const amount = (metric: string, value: number | null | undefined): string =>
    value === undefined || value === null
      ? '-'
      : metric.endsWith('Bytes')
        ? `${(value / 1024).toFixed(1)} KiB`
        : metric === 'requests'
          ? String(Math.round(value))
          : `${Math.round(value)} ms`;
  const lines = [
    `### ${title}: ${red ? 'RED' : 'green'}`,
    '',
    `Red: worse by more than ${share * 100}% and beyond the noise (${Math.round((1 - alpha) * 100)}% interval of the paired change wholly above zero). Noise is half that interval.`,
    '',
    '| scenario | metric | live | candidate | change | noise | pairs | verdict |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |',
  ];
  for (const row of rows) {
    lines.push(
      `| ${row.scenario} | ${row.metric} | ${amount(row.metric, row.live)} | ${amount(row.metric, row.candidate)} | ${percent(row.change)} | ${typeof row.noise === 'number' && Number.isFinite(row.noise) ? `±${(row.noise * 100).toFixed(1)}%` : '-'} | ${row.n ?? '-'} | ${row.red ? `**${row.verdict}**` : row.verdict} |`,
    );
  }
  return lines.join('\n') + '\n';
}

/** Two-sided Mann-Whitney U p-value; exact enumeration when C(n+m, n) is small, else normal approximation. */
function mannWhitney(a: number[], b: number[]): number | null {
  const n = a.length;
  const m = b.length;
  if (!n || !m) return null;
  const all = [
    ...a.map((value) => ({ value, group: 0 })),
    ...b.map((value) => ({ value, group: 1 })),
  ].sort((x, y) => x.value - y.value);
  const ranks = new Array<number>(all.length);
  for (let i = 0; i < all.length;) {
    let j = i;
    while (j + 1 < all.length && all[j + 1].value === all[i].value) j++;
    for (let k = i; k <= j; k++) ranks[k] = (i + j) / 2 + 1;
    i = j + 1;
  }
  const rankSumA = all.reduce((sum, item, index) => sum + (item.group === 0 ? ranks[index] : 0), 0);
  const u = rankSumA - (n * (n + 1)) / 2;
  const mean = (n * m) / 2;
  let combos = 1;
  for (let i = 1; i <= n; i++) combos = (combos * (m + i)) / i;
  if (combos <= 20000) {
    // Exact: distribution of the rank sum of `n` of the (tied) ranks.
    const observed = Math.abs(u - mean);
    let extreme = 0;
    let total = 0;
    const choose = (start: number, left: number, sum: number): void => {
      if (left === 0) {
        total++;
        if (Math.abs(sum - (n * (n + 1)) / 2 - mean) >= observed - 1e-9) extreme++;
        return;
      }
      for (let i = start; i <= ranks.length - left; i++) choose(i + 1, left - 1, sum + ranks[i]);
    };
    choose(0, n, 0);
    return extreme / total;
  }
  const sd = Math.sqrt((n * m * (n + m + 1)) / 12);
  const z = (Math.abs(u - mean) - 0.5) / sd;
  return Math.min(1, 2 * (1 - normalCdf(z)));
}

function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}

function describe(result: BenchResultFile): string {
  const env = result.environment ?? {};
  return `${env.gitHead?.slice(0, 8) ?? '?'}${env.gitDirtyFiles ? `+${env.gitDirtyFiles} dirty` : ''} ${result.startedAt ?? ''} runs=${result.options?.runs ?? '?'} throttle=${JSON.stringify(result.options?.throttle ?? {})}`;
}
function round(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10) / 10;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      all: { type: 'boolean' },
      alpha: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
      gate: { type: 'boolean' },
      share: { type: 'string', default: '0.05' },
      summary: { type: 'string' },
      title: { type: 'string' },
    },
  });
  if (values.help || positionals.length !== 2) {
    console.log(
      'Usage: npm run bench:compare -- <before.json> <after.json> [--all] [--alpha 0.05] [--json]\n' +
        '  --all    list every metric, not only significant changes and headline metrics\n' +
        '  --json   print the comparison as JSON\n' +
        '  --gate   the release check over paired results (--share 0.05, --summary FILE, --title TEXT); exit 1 when red',
    );
    process.exit(values.help ? 0 : 1);
  }
  if (values.gate) {
    const files = (list: string): Promise<BenchResultFile[]> =>
      Promise.all(
        list
          .split(',')
          .filter(Boolean)
          .map(async (path) => {
            // A side that wrote no result ran nothing
            try {
              return JSON.parse(await readFile(path, 'utf8')) as BenchResultFile;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
              throw error;
            }
          }),
      );
    const [live, candidate] = await Promise.all(positionals.map(files));
    const outcome = gate(live, candidate, { share: Number(values.share), alpha: Number(values.alpha ?? 0.01) });
    const summary = gateSummary(outcome, values.title);
    console.log(values.json ? JSON.stringify(outcome, null, 2) : summary);
    if (values.summary) await appendFile(values.summary, summary);
    process.exitCode = outcome.red ? 1 : 0;
    return;
  }
  const alpha = Number(values.alpha ?? 0.05);
  const asBench = (result: BenchResultFile): BenchResultFile =>
    result.format === 'tendriller-bench-desktop-os-v1'
      ? { ...result, scenarios: desktopScenarios(result as Parameters<typeof desktopScenarios>[0]) }
      : result;
  const [before, after] = (await Promise.all(positionals.map(load))).map(asBench);
  const a = samples(before);
  const b = samples(after);
  const rows: Array<{
    scenario: string;
    metric: string;
    before: number | null;
    after: number | null;
    change: string | null;
    p: number | null;
    n: string;
    verdict: string;
  }> = [];
  for (const scenario of [...new Set([...Object.keys(a), ...Object.keys(b)])]) {
    for (const metric of [...new Set([...Object.keys(a[scenario] ?? {}), ...Object.keys(b[scenario] ?? {})])]) {
      const x = a[scenario]?.[metric] ?? [];
      const y = b[scenario]?.[metric] ?? [];
      const mx = quantile(x, 0.5);
      const my = quantile(y, 0.5);
      const p = mannWhitney(x, y);
      const change = mx && my !== null ? (my - mx) / Math.abs(mx) : null;
      const significant = p !== null && p < alpha;
      const verdict = !significant || change === null ? '' : change < 0 ? 'better' : 'worse';
      rows.push({
        scenario,
        metric,
        before: round(mx),
        after: round(my),
        change: change === null ? null : `${change >= 0 ? '+' : ''}${(change * 100).toFixed(1)}%`,
        p: p === null ? null : Number(p.toFixed(3)),
        n: `${x.length}/${y.length}`,
        verdict,
      });
    }
  }
  if (values.json) {
    console.log(JSON.stringify({ alpha, before: describe(before), after: describe(after), rows }, null, 2));
    return;
  }

  console.log(`before: ${describe(before)}\nafter:  ${describe(after)}`);
  if (JSON.stringify(before.options?.throttle) !== JSON.stringify(after.options?.throttle)) {
    console.log('WARNING: the two runs used different throttling; differences are not comparable.');
  }
  const shown = rows.filter((row) => values.all || row.verdict || HEADLINE.has(row.metric));
  console.log('\n' + table(shown, ['scenario', 'metric', 'before', 'after', 'change', 'p', 'n', 'verdict']));
  const better = rows.filter((row) => row.verdict === 'better').length;
  const worse = rows.filter((row) => row.verdict === 'worse').length;
  console.log(`\n${better} better, ${worse} worse at p < ${alpha} (Mann-Whitney U; ${rows.length} metrics compared, so expect ~${Math.round(rows.length * alpha)} false positives).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
