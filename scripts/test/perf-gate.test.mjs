// The performance gate (scripts/bench/gate.mjs) fails on a counter regression on any machine,
// and on a slower page only when time budgets are enforced.
import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetsFrom, check, counterKey, mergeBudgets } from '../bench/gate.mjs';

const stat = (median, max = median, p90 = max) => ({ median, max, p90, min: median });
const scenario = (counters, data = 3000) => ({
  summary: { tendrilReady: stat(2000, 2100, 2100), dataRendered: stat(data, data + 100, data + 100) },
  counters: Object.fromEntries(Object.entries(counters).map(([key, value]) => [key, stat(value)])),
});
const result = (counters = { 'vm.native.call': 18, 'cbor.encode': 464, 'kernel.materialize.ms': 300 }, data) =>
  ({ scenarios: { cold: scenario(counters, data), warm: scenario(counters, 250), 'fresh-large': scenario(counters, data), 'cold-agent': scenario(counters, data) } });

test('a baseline passes its own budgets; totals in ms are not counted', () => {
  const budgets = budgetsFrom(result());
  assert.equal(budgets.scenarios.cold.counters['kernel.materialize.ms'], undefined);
  assert.deepEqual(check(result(), budgets).filter(row => !row.ok), []);
});

test('per-kind byte sizes are not counted, while their call counts are', () => {
  // Chronolog counts a signed signal as `signal.sign:<topic>` and its size as `signal.bytes:<topic>`
  const budgets = budgetsFrom(result());
  const rows = check(result({ 'vm.native.call': 18, 'cbor.encode': 464, 'signal.bytes:rtc': 11_390, 'signal.sign:rtc': 120 }), budgets);
  assert.equal(rows.some(row => row.metric === 'signal.bytes:rtc'), false);
  assert.deepEqual(rows.filter(row => !row.ok && row.enforced).map(row => `${row.scenario} ${row.metric}`),
    ['cold signal.sign:rtc', 'warm signal.sign:rtc', 'fresh-large signal.sign:rtc', 'cold-agent signal.sign:rtc']);
});

test('a new hot path fails at once, whatever the machine: the 70,835 view-bridge calls', () => {
  const budgets = budgetsFrom(result());
  const failed = check(result({ 'vm.native.call': 18, 'cbor.encode': 464, 'vm.bridge.view': 70_835 }), budgets).filter(row => !row.ok && row.enforced);
  assert.deepEqual(failed.map(row => `${row.scenario} ${row.metric}`), ['cold vm.bridge.view', 'warm vm.bridge.view', 'fresh-large vm.bridge.view', 'cold-agent vm.bridge.view']);
});

test('a known counter fails past 1.35x its baseline worst run plus 15 slack', () => {
  const budgets = budgetsFrom(result());
  const expected = Math.ceil(464 * 1.35 + 15);
  assert.equal(budgets.scenarios.cold.counters['cbor.encode'], expected);
  assert.ok(check(result({ 'vm.native.call': 18, 'cbor.encode': expected }), budgets).every(row => row.ok));
  assert.ok(check(result({ 'vm.native.call': 18, 'cbor.encode': expected + 1 }), budgets).some(row => !row.ok && row.metric === 'cbor.encode'));
});

test('memory ceilings (jsHeapUsedMiB, hostRssMiB) are always enforced when present in budgets', () => {
  const base = result();
  base.scenarios.cold.summary.jsHeapUsedMiB = stat(60, 64, 64);
  base.scenarios.cold.summary.hostRssMiB = stat(220, 240, 240);
  const budgets = budgetsFrom(base);
  assert.equal(budgets.scenarios.cold.memory.jsHeapUsedMiB, Math.ceil(Math.max(64 * 1.5, 64 + 32)));
  assert.equal(budgets.scenarios.cold.memory.hostRssMiB, Math.ceil(Math.max(240 * 1.5, 240 + 32)));
  assert.ok(check(base, budgets).every(row => row.ok));
  const leaked = result();
  leaked.scenarios.cold.summary.jsHeapUsedMiB = stat(120, 140, 140);
  leaked.scenarios.cold.summary.hostRssMiB = stat(220, 240, 240);
  const failed = check(leaked, budgets).filter(row => !row.ok && row.enforced);
  assert.deepEqual(failed.map(row => `${row.scenario} ${row.kind} ${row.metric}`), ['cold memory jsHeapUsedMiB']);
});

test('a slower page only warns until time budgets are enforced; missing counters or scenarios always fail', () => {
  const budgets = budgetsFrom(result());
  const slow = result(undefined, 3000 * 4);
  assert.ok(check(slow, budgets).some(row => !row.ok && !row.enforced && row.metric === 'dataRendered'));
  assert.ok(check(slow, budgets).every(row => row.ok || !row.enforced));
  assert.ok(check(slow, budgets, { enforceTimes: true }).some(row => !row.ok && row.enforced && row.metric === 'dataRendered'));
  const noCounters = result(); delete noCounters.scenarios.cold.counters;
  assert.ok(check(noCounters, budgets).some(row => !row.ok && row.enforced && row.metric === 'worker:perf-counters'));
  const missing = result(); delete missing.scenarios.warm;
  assert.ok(check(missing, budgets).some(row => !row.ok && row.enforced && row.scenario === 'warm'));
});

// The opt-in large-page scenarios: optional, pinned to their fixture, tighter time budgets.
const fixture = { ops: 5000, seed: 1, runs: 5 };
const largeResult = (data = 20_000, options = fixture) => ({ ...result(), options: { large: options }, scenarios: { ...result().scenarios,
  large: { summary: { ...scenario({}).summary, dataRendered: stat(data, data + 500, data + 500), historyCurrent: stat(data + 2000) },
    counters: { 'vm.native.call': stat(400) } },
  'large-warm': scenario({ 'vm.native.call': 200 }, 800) } });

test('large-page budgets are optional, pinned to their fixture, and +20% with a 1 s floor', () => {
  const budgets = budgetsFrom(largeResult());
  assert.deepEqual(Object.keys(budgets.scenarios), ['cold', 'warm', 'fresh-large', 'cold-agent', 'large', 'large-warm']);
  assert.equal(budgets.scenarios.large.optional, true);
  assert.equal(budgets.scenarios.large.times.dataRendered, 24_000);
  assert.equal(budgets.scenarios.large.times.historyCurrent, 26_400);
  // The page log has no snapshot to verify, so a large page budgets no background replay.
  assert.equal(Object.hasOwn(budgets.scenarios.large.times, 'backgroundReplayMs'), false);
  assert.equal(budgets.scenarios['large-warm'].times.dataRendered, 1_800);
  assert.equal(budgets.scenarios.large.counters['vm.native.call'], Math.ceil(400 * 1.35 + 15));
  assert.deepEqual(check(largeResult(), budgets).filter(row => !row.ok), []);
  // A result without the large scenarios skips them; a slower large page only warns.
  assert.ok(check(result(), budgets).every(row => row.ok));
  assert.ok(check(result(), budgets).some(row => row.scenario === 'large' && row.metric === 'skipped'));
  assert.ok(check(largeResult(24_001), budgets).some(row => !row.ok && !row.enforced && row.scenario === 'large' && row.metric === 'dataRendered'));
  // Another number of runs is the same page; another page shape fails.
  assert.ok(check(largeResult(20_000, { ...fixture, runs: 1 }), budgets).every(row => row.ok));
  const other = check(largeResult(20_000, { ...fixture, ops: 300 }), budgets).filter(row => !row.ok && row.enforced);
  assert.deepEqual(other.map(row => `${row.scenario} ${row.kind}`), ['large fixture', 'large-warm fixture']);
});

test('writing only the large-page budgets keeps every other budget', () => {
  const existing = budgetsFrom(result());
  const fresh = budgetsFrom(largeResult(), { scenarios: ['large', 'large-warm'] });
  assert.deepEqual(Object.keys(fresh.scenarios), ['large', 'large-warm']);
  const merged = mergeBudgets(existing, fresh);
  assert.deepEqual(merged.scenarios.cold, existing.scenarios.cold);
  assert.deepEqual(merged.scenarios.large, fresh.scenarios.large);
  assert.throws(() => budgetsFrom(result(), { scenarios: ['large'] }), /no large scenario/);
});

test('reducer counters are budgeted by export, not module hash: a standard-module edit keeps its budget', () => {
  assert.equal(counterKey('reducer.metered.9ffe46c1:attestedAdmission.fuel'), 'reducer.metered.attestedAdmission.fuel');
  assert.equal(counterKey('cbor.encode'), 'cbor.encode');
  const before = result({ 'cbor.encode': 464, 'reducer.metered.9ffe46c1:attestedAdmission.fuel': 312, 'reducer.metered.1111aaaa:default.calls': 4, 'reducer.metered.2222bbbb:default.calls': 6 });
  const budgets = budgetsFrom(before);
  assert.equal(budgets.scenarios.cold.counters['reducer.metered.attestedAdmission.fuel'], Math.ceil(312 * 1.35 + 15));
  assert.equal(budgets.scenarios.cold.counters['reducer.metered.default.calls'], Math.ceil(10 * 1.35 + 15));
  // The admission module re-hashed (53b32974): same budget, no new-counter allowance.
  const after = result({ 'cbor.encode': 464, 'reducer.metered.53b32974:attestedAdmission.fuel': 312, 'reducer.metered.3333cccc:default.calls': 10 });
  assert.deepEqual(check(after, budgets).filter(row => !row.ok), []);
  const hot = result({ 'cbor.encode': 464, 'reducer.metered.53b32974:attestedAdmission.fuel': Math.ceil(312 * 1.35 + 15) + 1, 'reducer.metered.3333cccc:default.calls': 10 });
  assert.deepEqual(check(hot, budgets).filter(row => !row.ok).map(row => row.metric), Array(4).fill('reducer.metered.attestedAdmission.fuel'));
});

test('hostRoutes ceilings catch endpoint storms (e.g. redundant GET _tendril/forks during page load)', () => {
  const base = result();
  base.scenarios.cold.runs = [{ hostRoutes: [{ endpoint: 'GET page /s/:id/_tendril/log/page', count: 1 }] }];
  const budgets = budgetsFrom(base);
  budgets.scenarios.cold.hostRoutes = { 'GET page /s/:id/_tendril/forks': 0 };
  assert.deepEqual(check(base, budgets).filter(row => !row.ok), []);
  const stormy = result();
  stormy.scenarios.cold.runs = [{ hostRoutes: [{ endpoint: 'GET page /s/:id/_tendril/forks', count: 7 }] }];
  const failed = check(stormy, budgets).filter(row => !row.ok && row.enforced);
  assert.deepEqual(failed.map(row => `${row.scenario} ${row.kind} ${row.metric}`), ['cold route GET page /s/:id/_tendril/forks']);
});
