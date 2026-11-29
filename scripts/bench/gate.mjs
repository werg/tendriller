// Performance gate: compares a bench result (`npm run bench`) with committed budgets.
//
//   node scripts/bench/gate.mjs --result <bench.json> [--budgets scripts/bench/budgets.json] [--enforce-times]
//   node scripts/bench/gate.mjs --result <baseline.json> --write-budgets [--budgets <out>]
//
// Two kinds of budget per load scenario (cold, warm, fresh-large):
// - Counters: Chronolog's boot work counters (`worker:perf-counters`: QuickJS calls and bridges,
//   SQLite, CBOR, hashing). Call counts are deterministic for a workload, so their ceilings hold
//   on any machine and are always enforced. A counter the baseline never saw has a small fixed
//   allowance: a new hot path (70,835 view-bridge calls once slipped to production) fails at once.
// - Times: medians of the user-facing metrics (tendrilReady, dataRendered). They depend on the
//   machine, so they are reported, and fail the gate only with --enforce-times (once the budgets
//   were written on the runner that enforces them).
// Exit 1 when an enforced budget is exceeded or a scenario is missing; the report goes to stdout.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const SCENARIOS = ['cold', 'warm', 'fresh-large'];
export const TIME_METRICS = ['tendrilReady', 'dataRendered'];
const TIME_FACTOR = 2.5, COUNTER_FACTOR = 3, COUNTER_SLACK = 50, NEW_COUNTER_ALLOWANCE = 200;
// Totals and byte counts are timings or sizes, not call counts.
const isCount = name => !name.endsWith('.ms') && !name.endsWith('.bytes');

/** Budgets from a baseline result: counters at 3x the worst run (+ slack), times at 2.5x p90. */
export function budgetsFrom(result) {
  const scenarios = {};
  for (const name of SCENARIOS) {
    const scenario = result.scenarios?.[name];
    if (!scenario?.summary) throw Error(`baseline has no ${name} scenario`);
    scenarios[name] = {
      times: Object.fromEntries(TIME_METRICS.filter(key => scenario.summary[key]).map(key => [key, Math.round(scenario.summary[key].p90 * TIME_FACTOR)])),
      counters: Object.fromEntries(Object.entries(scenario.counters ?? {}).filter(([key]) => isCount(key))
        .map(([key, value]) => [key, Math.ceil(value.max * COUNTER_FACTOR + COUNTER_SLACK)])),
    };
  }
  return { format: 'tendriller-perf-budgets/v1', newCounterAllowance: NEW_COUNTER_ALLOWANCE, scenarios };
}

/** Every budget check for `result`: { scenario, kind, metric, value, budget, ok, enforced }. */
export function check(result, budgets, { enforceTimes = false } = {}) {
  const rows = [];
  for (const [name, budget] of Object.entries(budgets.scenarios)) {
    const scenario = result.scenarios?.[name];
    if (!scenario?.summary) { rows.push({ scenario: name, kind: 'scenario', metric: 'present', value: null, budget: null, ok: false, enforced: true }); continue; }
    for (const [metric, limit] of Object.entries(budget.times)) {
      const value = scenario.summary[metric]?.median ?? null;
      rows.push({ scenario: name, kind: 'time', metric, value, budget: limit, ok: value !== null && value <= limit, enforced: enforceTimes });
    }
    const seen = scenario.counters ?? {};
    if (!Object.keys(seen).length) rows.push({ scenario: name, kind: 'counter', metric: 'worker:perf-counters', value: null, budget: null, ok: false, enforced: true });
    for (const [metric, value] of Object.entries(seen)) {
      if (!isCount(metric)) continue;
      const limit = budget.counters[metric] ?? budgets.newCounterAllowance;
      rows.push({ scenario: name, kind: 'counter', metric, value: value.max, budget: limit, ok: value.max <= limit, enforced: true });
    }
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    result: { type: 'string' },
    budgets: { type: 'string', default: new URL('./budgets.json', import.meta.url).pathname },
    'write-budgets': { type: 'boolean', default: false },
    'enforce-times': { type: 'boolean', default: false },
  } });
  if (!values.result) throw Error('--result <bench.json> is required');
  const result = JSON.parse(readFileSync(values.result, 'utf8'));
  if (values['write-budgets']) {
    writeFileSync(values.budgets, JSON.stringify(budgetsFrom(result), null, 2) + '\n');
    console.log(`perf gate: wrote budgets to ${values.budgets}`);
  } else {
    const rows = check(result, JSON.parse(readFileSync(values.budgets, 'utf8')), { enforceTimes: values['enforce-times'] });
    const failed = rows.filter(row => !row.ok && row.enforced), over = rows.filter(row => !row.ok && !row.enforced);
    for (const row of rows.filter(row => row.kind !== 'counter' || !row.ok))
      console.log(`${row.ok ? 'ok  ' : row.enforced ? 'FAIL' : 'warn'} ${row.scenario.padEnd(12)} ${row.kind.padEnd(8)} ${row.metric.padEnd(48)} ${String(row.value).padStart(10)} / ${row.budget}`);
    for (const row of rows.filter(row => row.kind === 'counter' && !row.ok))
      console.log(`FAIL ${row.scenario.padEnd(12)} counter  ${row.metric.padEnd(48)} ${String(row.value).padStart(10)} / ${row.budget}`);
    console.log(`perf gate: ${rows.length} checks, ${failed.length} failed${over.length ? `, ${over.length} time budget(s) over (not enforced)` : ''}`);
    process.exitCode = failed.length ? 1 : 0;
  }
}
