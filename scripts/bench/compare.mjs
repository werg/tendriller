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
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { desktopScenarios, flattenPerf, quantile, table } from './stats.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  all: { type: 'boolean' }, alpha: { type: 'string', default: '0.05' }, json: { type: 'boolean' }, help: { type: 'boolean' },
} });
if (values.help || positionals.length !== 2) {
  console.log('Usage: npm run bench:compare -- <before.json> <after.json> [--all] [--alpha 0.05] [--json]\n' +
    '  --all    list every metric, not only significant changes and headline metrics\n' +
    '  --json   print the comparison as JSON');
  process.exit(values.help ? 0 : 1);
}
const alpha = Number(values.alpha);
/** One result, or several pooled: runs and samples of equal scenario names are concatenated. */
async function load(list) {
  const results = await Promise.all(list.split(',').filter(Boolean).map(async path => JSON.parse(await readFile(path, 'utf8'))));
  if (results.length === 1) return results[0];
  const scenarios = {};
  for (const result of results) for (const [name, scenario] of Object.entries(result.scenarios ?? {})) {
    const pooled = scenarios[name] ??= { runs: [], samples: [] };
    pooled.runs.push(...(scenario.runs ?? [])); pooled.samples.push(...(scenario.samples ?? []));
  }
  return { ...results[0], scenarios };
}
const asBench = result => result.format === 'tendriller-bench-desktop-os-v1' ? { ...result, scenarios: desktopScenarios(result) } : result;
const [before, after] = (await Promise.all(positionals.map(load))).map(asBench);

const HEADLINE = new Set(['ttfb', 'applicationReady', 'canAuthor', 'tendrilReady', 'dataRendered', 'usable', 'requests', 'hostRequests',
  'localMs', 'remoteMs', 'cliMs', 'afterCliMs', 'ms', 'roundTripMs', 'visibleMs', 'canWrite', 'desktop.interactive', 'desktop.session-ready']);
// Every bench metric (durations, request and byte counts) is lower-is-better.

/** Raw samples per scenario and metric key. */
function samples(result) {
  const out = {};
  for (const [name, scenario] of Object.entries(result.scenarios ?? {})) {
    const metrics = out[name] = {};
    const add = (key, value) => { if (Number.isFinite(value)) (metrics[key] ??= []).push(value); };
    for (const run of scenario.runs ?? []) {
      for (const [key, value] of Object.entries(run.metrics ?? {})) add(key, value);
      for (const [key, value] of Object.entries(flattenPerf(run.perf))) if (!key.endsWith('@start')) add(key, value);
    }
    for (const sample of scenario.samples ?? []) for (const key of ['localMs', 'remoteMs', 'cliMs', 'afterCliMs']) add(key, sample[key]);
  }
  return out;
}

/** Two-sided Mann-Whitney U p-value; exact enumeration when C(n+m, n) is small, else normal approximation. */
function mannWhitney(a, b) {
  const n = a.length, m = b.length;
  if (!n || !m) return null;
  const all = [...a.map(value => ({ value, group: 0 })), ...b.map(value => ({ value, group: 1 }))].sort((x, y) => x.value - y.value);
  const ranks = new Array(all.length);
  for (let i = 0; i < all.length;) {
    let j = i; while (j + 1 < all.length && all[j + 1].value === all[i].value) j++;
    for (let k = i; k <= j; k++) ranks[k] = (i + j) / 2 + 1;
    i = j + 1;
  }
  const rankSumA = all.reduce((sum, item, index) => sum + (item.group === 0 ? ranks[index] : 0), 0);
  const u = rankSumA - n * (n + 1) / 2;
  const mean = n * m / 2;
  let combos = 1; for (let i = 1; i <= n; i++) combos = combos * (m + i) / i;
  if (combos <= 20000) {
    // Exact: distribution of the rank sum of `n` of the (tied) ranks.
    const observed = Math.abs(u - mean);
    let extreme = 0, total = 0;
    const choose = (start, left, sum) => {
      if (left === 0) { total++; if (Math.abs(sum - n * (n + 1) / 2 - mean) >= observed - 1e-9) extreme++; return; }
      for (let i = start; i <= ranks.length - left; i++) choose(i + 1, left - 1, sum + ranks[i]);
    };
    choose(0, n, 0);
    return extreme / total;
  }
  const sd = Math.sqrt(n * m * (n + m + 1) / 12);
  const z = (Math.abs(u - mean) - 0.5) / sd;
  return Math.min(1, 2 * (1 - normalCdf(z)));
}
function normalCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp(-z * z / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}

const a = samples(before), b = samples(after);
const rows = [];
for (const scenario of [...new Set([...Object.keys(a), ...Object.keys(b)])]) {
  for (const metric of [...new Set([...Object.keys(a[scenario] ?? {}), ...Object.keys(b[scenario] ?? {})])]) {
    const x = a[scenario]?.[metric] ?? [], y = b[scenario]?.[metric] ?? [];
    const mx = quantile(x, 0.5), my = quantile(y, 0.5);
    const p = mannWhitney(x, y);
    const change = mx && my !== null ? (my - mx) / Math.abs(mx) : null;
    const significant = p !== null && p < alpha;
    const verdict = !significant || change === null ? '' : change < 0 ? 'better' : 'worse';
    rows.push({ scenario, metric, before: round(mx), after: round(my), change: change === null ? null : `${change >= 0 ? '+' : ''}${(change * 100).toFixed(1)}%`,
      p: p === null ? null : Number(p.toFixed(3)), n: `${x.length}/${y.length}`, verdict });
  }
}
if (values.json) { console.log(JSON.stringify({ alpha, before: describe(before), after: describe(after), rows }, null, 2)); process.exit(0); }

console.log(`before: ${describe(before)}\nafter:  ${describe(after)}`);
if (JSON.stringify(before.options?.throttle) !== JSON.stringify(after.options?.throttle))
  console.log('WARNING: the two runs used different throttling; differences are not comparable.');
const shown = rows.filter(row => values.all || row.verdict || HEADLINE.has(row.metric));
console.log('\n' + table(shown, ['scenario', 'metric', 'before', 'after', 'change', 'p', 'n', 'verdict']));
const better = rows.filter(row => row.verdict === 'better').length, worse = rows.filter(row => row.verdict === 'worse').length;
console.log(`\n${better} better, ${worse} worse at p < ${alpha} (Mann-Whitney U; ${rows.length} metrics compared, so expect ~${Math.round(rows.length * alpha)} false positives).`);

function describe(result) {
  const env = result.environment ?? {};
  return `${env.gitHead?.slice(0, 8) ?? '?'}${env.gitDirtyFiles ? `+${env.gitDirtyFiles} dirty` : ''} ${result.startedAt ?? ''} runs=${result.options?.runs ?? '?'} throttle=${JSON.stringify(result.options?.throttle ?? {})}`;
}
function round(value) { return value === null ? null : Math.round(value * 10) / 10; }
