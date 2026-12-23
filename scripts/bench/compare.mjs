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
// `--gate` is the release check (CI, after scripts/bench/paired.mjs): the two sides were measured
// visit by visit in turns, so run i of file k on one side is paired with run i of file k on the
// other. Per scenario and headline metric the change is the Hodges-Lehmann estimate of the paired
// ratios and the noise is its confidence interval (Wilcoxon signed rank, 1 - alpha; alpha 0.01
// here). Red (exit 1): the candidate is worse by more than `--share` (0.05) and the whole interval
// is above zero, or the candidate failed a scenario the live release ran. A scenario the live
// release cannot run is reported and is not red.
//
//   node scripts/bench/compare.mjs --gate live-1.json,live-2.json candidate-1.json,candidate-2.json [--share 0.05] [--summary FILE]
import { appendFile, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { desktopScenarios, flattenPerf, quantile, table } from './stats.mjs';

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

/** The metrics a release is held to; every one is lower-is-better. */
export const GATE_METRICS = ['dataRendered', 'usable', 'canAuthor', 'requests', 'transferBytes', 'requestBytes'];
/** The load scenarios a bench `--scenarios` entry yields. */
const YIELDS = /** @type {Record<string, string[]>} */ ({ private: ['private', 'private-warm'], large: ['large', 'large-warm', 'large-phone', 'large-phone-warm'] });
const LOAD_SCENARIOS = new Set(['cold', 'warm', 'private', 'fresh-large', 'large']);

/**
 * Paired change of `[before, after]` values: the Hodges-Lehmann estimate of the log ratios and its
 * distribution-free 1 - alpha interval from the Wilcoxon signed-rank statistic, as relative changes.
 * Fewer pairs than the interval needs give an unbounded one.
 */
export function pairedChange(/** @type {[number, number][]} */ pairs, alpha = 0.01) {
  const logs = pairs.filter(([a, b]) => a > 0 && b > 0).map(([a, b]) => Math.log(b / a));
  const n = logs.length;
  if (!n) return null;
  const walsh = [];
  for (let i = 0; i < n; i++) for (let j = i; j < n; j++) walsh.push((logs[i] + logs[j]) / 2);
  walsh.sort((x, y) => x - y);
  // How many of the 2^n sign patterns give each rank sum
  let ways = [1];
  for (let rank = 1; rank <= n; rank++) {
    const next = new Array(ways.length + rank).fill(0);
    ways.forEach((count, sum) => { next[sum] += count; next[sum + rank] += count; });
    ways = next;
  }
  let cut = 0;
  for (let below = 0; cut < ways.length; cut++) { below += ways[cut]; if (below / 2 ** n > alpha / 2) break; }
  const relative = value => Math.expm1(value);
  return { n, change: relative(quantile(walsh, 0.5)),
    low: cut ? relative(walsh[cut - 1]) : -1, high: cut ? relative(walsh[walsh.length - cut]) : Infinity };
}

/**
 * The release check over paired result files: `live[k]` and `candidate[k]` took turns.
 * @param {any[]} live @param {any[]} candidate
 */
export function gate(live, candidate, { share = 0.05, alpha = 0.01 } = {}) {
  if (live.length !== candidate.length) throw Error('--gate needs one live result for every candidate result');
  const names = [...new Set([...live, ...candidate].flatMap(result => result?.options?.scenarios ?? Object.keys(result?.scenarios ?? {}))
    .filter(name => LOAD_SCENARIOS.has(name)).flatMap(name => YIELDS[name] ?? [name]))];
  const ran = (result, name) => { const scenario = result?.scenarios?.[name]; return scenario?.runs?.length && !scenario.error ? scenario.runs : null; };
  const rows = [];
  for (const name of names) {
    const pairs = /** @type {Record<string, [number, number][]>} */ ({});
    let candidateFailed = 0, liveMissing = 0;
    live.forEach((before, index) => {
      const a = ran(before, name), b = ran(candidate[index], name);
      if (!a) { liveMissing++; return; }
      if (!b) { candidateFailed++; return; }
      for (let run = 0; run < Math.min(a.length, b.length); run++) for (const metric of GATE_METRICS) {
        const x = a[run].metrics?.[metric], y = b[run].metrics?.[metric];
        if (Number.isFinite(x) && Number.isFinite(y)) (pairs[metric] ??= []).push([x, y]);
      }
    });
    if (candidateFailed) rows.push({ scenario: name, metric: '-', verdict: 'FAILED on the candidate', red: true });
    else if (liveMissing === live.length) {
      const either = candidate.some(result => ran(result, name));
      rows.push({ scenario: name, metric: '-', verdict: either ? 'the live release cannot run it' : 'NOT MEASURED on either', red: !either });
    }
    for (const metric of GATE_METRICS) {
      const values = pairs[metric];
      if (!values) continue;
      const paired = pairedChange(values, alpha);
      const medians = { live: quantile(values.map(pair => pair[0]), 0.5), candidate: quantile(values.map(pair => pair[1]), 0.5) };
      if (!paired) { rows.push({ scenario: name, metric, ...medians, verdict: '-', red: false }); continue; }
      const { change, low, high, n } = paired, noise = (high - low) / 2;
      const red = change > share && low > 0;
      const verdict = red ? 'SLOWER' : change < -share && high < 0 ? 'faster' : noise > share ? 'same (too noisy to tell)' : 'same';
      rows.push({ scenario: name, metric, ...medians, n, change, low, high, noise, verdict: red && !['dataRendered', 'usable', 'canAuthor'].includes(metric) ? 'MORE' : verdict, red });
    }
  }
  // Nothing compared is no evidence, not a pass
  return { rows, share, alpha, red: rows.some(row => row.red) || !rows.some(row => row.n) };
}

/** The gate's rows as a Markdown table. */
export function gateSummary(/** @type {ReturnType<typeof gate>} */ { rows, share, alpha, red }, title = 'Page loads: candidate against live') {
  const percent = value => Number.isFinite(value) ? `${value >= 0 ? '+' : ''}${(value * 100).toFixed(1)}%` : '-';
  const amount = (metric, value) => value === undefined || value === null ? '-' : metric.endsWith('Bytes') ? `${(value / 1024).toFixed(1)} KiB` : metric === 'requests' ? String(Math.round(value)) : `${Math.round(value)} ms`;
  const lines = [`### ${title}: ${red ? 'RED' : 'green'}`, '',
    `Red: worse by more than ${share * 100}% and beyond the noise (${Math.round((1 - alpha) * 100)}% interval of the paired change wholly above zero). Noise is half that interval.`, '',
    '| scenario | metric | live | candidate | change | noise | pairs | verdict |', '| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |'];
  for (const row of rows) lines.push(`| ${row.scenario} | ${row.metric} | ${amount(row.metric, row.live)} | ${amount(row.metric, row.candidate)} | ${percent(row.change)} | ${Number.isFinite(row.noise) ? `±${(row.noise * 100).toFixed(1)}%` : '-'} | ${row.n ?? '-'} | ${row.red ? `**${row.verdict}**` : row.verdict} |`);
  return lines.join('\n') + '\n';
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

function describe(result) {
  const env = result.environment ?? {};
  return `${env.gitHead?.slice(0, 8) ?? '?'}${env.gitDirtyFiles ? `+${env.gitDirtyFiles} dirty` : ''} ${result.startedAt ?? ''} runs=${result.options?.runs ?? '?'} throttle=${JSON.stringify(result.options?.throttle ?? {})}`;
}
function round(value) { return value === null ? null : Math.round(value * 10) / 10; }

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    all: { type: 'boolean' }, alpha: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
    gate: { type: 'boolean' }, share: { type: 'string', default: '0.05' }, summary: { type: 'string' }, title: { type: 'string' },
  } });
  if (values.help || positionals.length !== 2) {
    console.log('Usage: npm run bench:compare -- <before.json> <after.json> [--all] [--alpha 0.05] [--json]\n' +
      '  --all    list every metric, not only significant changes and headline metrics\n' +
      '  --json   print the comparison as JSON\n' +
      '  --gate   the release check over paired results (--share 0.05, --summary FILE, --title TEXT); exit 1 when red');
    process.exit(values.help ? 0 : 1);
  }
  if (values.gate) {
    const files = list => Promise.all(list.split(',').filter(Boolean).map(async path => {
      // A side that wrote no result ran nothing
      try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return {}; throw error; }
    }));
    const [live, candidate] = await Promise.all(positionals.map(files));
    const outcome = gate(live, candidate, { share: Number(values.share), alpha: Number(values.alpha ?? 0.01) });
    const summary = gateSummary(outcome, values.title);
    console.log(values.json ? JSON.stringify(outcome, null, 2) : summary);
    if (values.summary) await appendFile(values.summary, summary);
    process.exitCode = outcome.red ? 1 : 0;
    return;
  }
  const alpha = Number(values.alpha ?? 0.05);
  const asBench = result => result.format === 'tendriller-bench-desktop-os-v1' ? { ...result, scenarios: desktopScenarios(result) } : result;
  const [before, after] = (await Promise.all(positionals.map(load))).map(asBench);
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
  if (values.json) { console.log(JSON.stringify({ alpha, before: describe(before), after: describe(after), rows }, null, 2)); return; }

  console.log(`before: ${describe(before)}\nafter:  ${describe(after)}`);
  if (JSON.stringify(before.options?.throttle) !== JSON.stringify(after.options?.throttle))
    console.log('WARNING: the two runs used different throttling; differences are not comparable.');
  const shown = rows.filter(row => values.all || row.verdict || HEADLINE.has(row.metric));
  console.log('\n' + table(shown, ['scenario', 'metric', 'before', 'after', 'change', 'p', 'n', 'verdict']));
  const better = rows.filter(row => row.verdict === 'better').length, worse = rows.filter(row => row.verdict === 'worse').length;
  console.log(`\n${better} better, ${worse} worse at p < ${alpha} (Mann-Whitney U; ${rows.length} metrics compared, so expect ~${Math.round(rows.length * alpha)} false positives).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
