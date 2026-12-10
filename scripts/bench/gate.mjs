// Performance gate: compares a bench result (`npm run bench`) with committed budgets.
//
//   node scripts/bench/gate.mjs --result <bench.json> [--budgets scripts/bench/budgets.json] [--enforce-times]
//   node scripts/bench/gate.mjs --result <baseline.json> --write-budgets [--budgets <out>]
//
// Two kinds of budget per load scenario (cold, warm, fresh-large):
// - Counters: Chronolog's boot work counters (`worker:perf-counters`: QuickJS calls and bridges,
//   SQLite, CBOR, hashing; reducer counters keyed by mode and export, not module hash: `counterKey`).
//   Call counts are deterministic for a workload, so their ceilings hold
//   on any machine and are always enforced. A counter the baseline never saw has a small fixed
//   allowance: a new hot path (70,835 view-bridge calls once slipped to production) fails at once.
// - Times: medians of the user-facing metrics (tendrilReady, dataRendered). They depend on the
//   machine, so they are reported, and fail the gate only with --enforce-times (once the budgets
//   were written on the runner that enforces them).
// The large-page scenarios (large, large-warm, large-phone, large-phone-warm; `--scenarios large`)
// are opt-in and heavy, so their budgets are `optional` (a result without them skips them) and
// pinned to the fixture they were measured on (`fixture`: result.options.large; another fixture
// fails, its counters are not comparable). Their time budgets are tighter: the baseline median
// +20%, but at least the median + 1,000 ms (a floor, so short metrics such as a warm reopen do not
// fail on scheduling noise). Add or refresh only them, keeping every other budget:
//   node scripts/bench/gate.mjs --result <large-baseline.json> --write-budgets --scenarios large,large-warm,large-phone,large-phone-warm
// Exit 1 when an enforced budget is exceeded or a scenario is missing; the report goes to stdout.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

// cold-agent: a fresh device whose only online member is the agent program (no owner browser as a
// peer). A staging regression once left such devices waiting ~16 s for admission and without data
// while every scenario with a browser peer online stayed fast.
export const SCENARIOS = ['cold', 'warm', 'fresh-large', 'cold-agent'];
export const LARGE_SCENARIOS = ['large', 'large-warm', 'large-phone', 'large-phone-warm'];
export const TIME_METRICS = ['tendrilReady', 'dataRendered', 'usable'];
export const MEMORY_METRICS = ['jsHeapUsedMiB', 'hostRssMiB'];
/** Time metrics of a scenario: a large page's cold visit also budgets history and its background replay. */
export const timeMetricsOf = name => ['large', 'large-phone'].includes(name) ? [...TIME_METRICS, 'historyCurrent'] : TIME_METRICS;
const TIME_FACTOR = 2.0, COUNTER_FACTOR = 1.35, COUNTER_SLACK = 15, NEW_COUNTER_ALLOWANCE = 50;
const MEMORY_FACTOR = 1.5, MEMORY_FLOOR_MIB = 32;
export const LARGE_TIME = Object.freeze({ factor: 1.2, floorMs: 1000 });
const largeTimeBudget = median => Math.round(Math.max(median * LARGE_TIME.factor, median + LARGE_TIME.floorMs));
const memoryBudget = maxMiB => Math.ceil(Math.max(maxMiB * MEMORY_FACTOR, maxMiB + MEMORY_FLOOR_MIB));
// Totals and byte counts are timings or sizes, not call counts.
const isCount = name => !name.endsWith('.ms') && !name.endsWith('.bytes');

/**
 * Reducer counters are named `reducer.<mode>.<module hash prefix>:<export>.<metric>`. The hash
 * changes with every edit of a standard module, so budgets key them by mode and export alone
 * (`reducer.metered.attestedAdmission.fuel`). Exports of different modules that share a name
 * (`default`) add up under one key.
 */
export const counterKey = name => name.replace(/^(reducer\.[a-z]+\.)[0-9a-f]{8}:/u, '$1');

/** `counters` ({ name: { max, median, ... } }) keyed by `counterKey`; colliding entries add up. */
export function byCounterKey(counters = {}) {
  const out = {};
  for (const [name, value] of Object.entries(counters)) {
    const key = counterKey(name), known = out[key];
    out[key] = known === undefined ? { ...value }
      : Object.fromEntries(Object.entries(value).map(([field, number]) => [field, field === 'n' ? Math.max(known.n ?? 0, number) : (known[field] ?? 0) + number]));
  }
  return out;
}

/**
 * Budgets from a baseline result: counters at 1.35x the worst run (+ 15 slack), memory at
 * max(1.5x max, max + 32 MiB), times at 2.0x p90 (large-page scenarios: max(median x 1.2,
 * median + 1,000 ms)). `scenarios` limits which are written.
 */
export function budgetsFrom(result, { scenarios: names } = {}) {
  const scenarios = {};
  for (const name of names ?? [...SCENARIOS, ...LARGE_SCENARIOS.filter(name => result.scenarios?.[name]?.summary)]) {
    const scenario = result.scenarios?.[name];
    if (!scenario?.summary) throw Error(`baseline has no ${name} scenario`);
    const large = LARGE_SCENARIOS.includes(name);
    if (large && !result.options?.large) throw Error(`baseline ${name} has no options.large fixture`);
    const memory = Object.fromEntries(MEMORY_METRICS.filter(key => Number.isFinite(scenario.summary[key]?.max))
      .map(key => [key, memoryBudget(scenario.summary[key].max)]));
    scenarios[name] = {
      ...(large ? { optional: true, fixture: result.options.large, timeRule: { ...LARGE_TIME } } : {}),
      times: Object.fromEntries(timeMetricsOf(name).filter(key => Number.isFinite(scenario.summary[key]?.median))
        .map(key => [key, large ? largeTimeBudget(scenario.summary[key].median) : Math.round(scenario.summary[key].p90 * TIME_FACTOR)])),
      ...(Object.keys(memory).length ? { memory } : {}),
      counters: Object.fromEntries(Object.entries(byCounterKey(scenario.counters)).filter(([key]) => isCount(key))
        .map(([key, value]) => [key, Math.ceil(value.max * COUNTER_FACTOR + COUNTER_SLACK)])),
    };
  }
  return { format: 'tendriller-perf-budgets/v1', newCounterAllowance: NEW_COUNTER_ALLOWANCE, scenarios };
}

/** Every budget check for `result`: { scenario, kind, metric, value, budget, ok, enforced }. */
export function check(result, budgets, { enforceTimes = false } = {}) {
  const failures = new Set([...(result.failures ?? []), ...Object.entries(result.scenarios ?? {})
    .filter(([, scenario]) => scenario.error || scenario.runs?.some(run => run.timedOut)).map(([name]) => name)]);
  const rows = [...failures].map(name => ({ scenario: name, kind: 'scenario', metric: 'completed', value: false, budget: true, ok: false, enforced: true }));
  for (const [name, budget] of Object.entries(budgets.scenarios)) {
    const scenario = result.scenarios?.[name];
    if (!scenario?.summary && budget.optional) { rows.push({ scenario: name, kind: 'scenario', metric: 'skipped', value: null, budget: null, ok: true, enforced: false }); continue; }
    if (!scenario?.summary) { rows.push({ scenario: name, kind: 'scenario', metric: 'present', value: null, budget: null, ok: false, enforced: true }); continue; }
    if (budget.fixture) {
      // Counters of another page shape are not comparable.
      const same = sameFixture(budget.fixture, result.options?.large);
      rows.push({ scenario: name, kind: 'fixture', metric: 'options.large', value: same ? 'same' : 'different', budget: 'same', ok: same, enforced: true });
      if (!same) continue;
    }
    for (const [metric, limit] of Object.entries(budget.times)) {
      const value = scenario.summary[metric]?.median ?? null;
      rows.push({ scenario: name, kind: 'time', metric, value, budget: limit, ok: value !== null && value <= limit, enforced: enforceTimes });
    }
    for (const [metric, limit] of Object.entries(budget.memory ?? {})) {
      const value = scenario.summary[metric]?.max ?? null;
      rows.push({ scenario: name, kind: 'memory', metric, value, budget: limit, ok: value !== null && value <= limit, enforced: true });
    }
    for (const [endpoint, limit] of Object.entries(budget.hostRoutes ?? {})) {
      const counts = (scenario.runs ?? []).map(run => (run.hostRoutes ?? []).find(r => r.endpoint === endpoint)?.count ?? 0);
      const value = counts.length ? Math.max(...counts) : 0;
      rows.push({ scenario: name, kind: 'route', metric: endpoint, value, budget: limit, ok: value <= limit, enforced: true });
    }
    const seen = byCounterKey(scenario.counters);
    if (!Object.keys(seen).length) rows.push({ scenario: name, kind: 'counter', metric: 'worker:perf-counters', value: null, budget: null, ok: false, enforced: true });
    for (const [metric, value] of Object.entries(seen)) {
      if (!isCount(metric)) continue;
      const limit = budget.counters[metric] ?? budgets.newCounterAllowance;
      rows.push({ scenario: name, kind: 'counter', metric, value: value.max, budget: limit, ok: value.max <= limit, enforced: true });
    }
  }
  return rows;
}

/** Whether two large-page fixtures seed the same page (the number of measured runs may differ). */
export function sameFixture(a, b) {
  if (!a || !b) return false;
  const shape = ({ runs: _runs, ...rest }) => JSON.stringify(Object.keys(rest).sort().map(key => [key, rest[key]]));
  return shape(a) === shape(b);
}

/** `budgets` with the scenarios of `fresh` added or replaced; every other budget is kept. */
export function mergeBudgets(budgets, fresh) {
  return { ...fresh, ...budgets, scenarios: { ...budgets?.scenarios, ...fresh.scenarios } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    result: { type: 'string' },
    budgets: { type: 'string', default: new URL('./budgets.json', import.meta.url).pathname },
    'write-budgets': { type: 'boolean', default: false },
    'enforce-times': { type: 'boolean', default: false },
    scenarios: { type: 'string' },
  } });
  if (!values.result) throw Error('--result <bench.json> is required');
  const result = JSON.parse(readFileSync(values.result, 'utf8'));
  if (values['write-budgets']) {
    // --scenarios: add or refresh only these, keeping the file's other budgets.
    const only = values.scenarios?.split(',').map(name => name.trim()).filter(Boolean);
    const fresh = budgetsFrom(result, only ? { scenarios: only } : {});
    const written = only && existsSync(values.budgets) ? mergeBudgets(JSON.parse(readFileSync(values.budgets, 'utf8')), fresh) : fresh;
    writeFileSync(values.budgets, JSON.stringify(written, null, 2) + '\n');
    console.log(`perf gate: wrote budgets to ${values.budgets}`);
  } else {
    const rows = check(result, JSON.parse(readFileSync(values.budgets, 'utf8')), { enforceTimes: values['enforce-times'] });
    const failed = rows.filter(row => !row.ok && row.enforced), over = rows.filter(row => !row.ok && !row.enforced);
    for (const row of rows.filter(row => row.kind !== 'counter'))
      console.log(`${row.ok ? 'ok  ' : row.enforced ? 'FAIL' : 'warn'} ${row.scenario.padEnd(12)} ${row.kind.padEnd(8)} ${row.metric.padEnd(48)} ${String(row.value).padStart(10)} / ${row.budget}`);
    for (const row of rows.filter(row => row.kind === 'counter' && !row.ok))
      console.log(`FAIL ${row.scenario.padEnd(12)} counter  ${row.metric.padEnd(48)} ${String(row.value).padStart(10)} / ${row.budget}`);
    console.log(`perf gate: ${rows.length} checks, ${failed.length} failed${over.length ? `, ${over.length} time budget(s) over (not enforced)` : ''}`);
    process.exitCode = failed.length ? 1 : 0;
  }
}
