// The performance gate (scripts/bench/gate.mjs) fails on a counter regression on any machine,
// and on a slower page only when time budgets are enforced.
import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetsFrom, check } from '../bench/gate.mjs';

const stat = (median, max = median, p90 = max) => ({ median, max, p90, min: median });
const scenario = (counters, data = 3000) => ({
  summary: { tendrilReady: stat(2000, 2100, 2100), dataRendered: stat(data, data + 100, data + 100) },
  counters: Object.fromEntries(Object.entries(counters).map(([key, value]) => [key, stat(value)])),
});
const result = (counters = { 'vm.native.call': 18, 'cbor.encode': 464, 'kernel.materialize.ms': 300 }, data) =>
  ({ scenarios: { cold: scenario(counters, data), warm: scenario(counters, 250), 'fresh-large': scenario(counters, data) } });

test('a baseline passes its own budgets; totals in ms are not counted', () => {
  const budgets = budgetsFrom(result());
  assert.equal(budgets.scenarios.cold.counters['kernel.materialize.ms'], undefined);
  assert.deepEqual(check(result(), budgets).filter(row => !row.ok), []);
});

test('a new hot path fails at once, whatever the machine: the 70,835 view-bridge calls', () => {
  const budgets = budgetsFrom(result());
  const failed = check(result({ 'vm.native.call': 18, 'cbor.encode': 464, 'vm.bridge.view': 70_835 }), budgets).filter(row => !row.ok && row.enforced);
  assert.deepEqual(failed.map(row => `${row.scenario} ${row.metric}`), ['cold vm.bridge.view', 'warm vm.bridge.view', 'fresh-large vm.bridge.view']);
});

test('a known counter fails past 3x its baseline worst run plus slack', () => {
  const budgets = budgetsFrom(result());
  assert.equal(budgets.scenarios.cold.counters['cbor.encode'], 464 * 3 + 50);
  assert.ok(check(result({ 'vm.native.call': 18, 'cbor.encode': 1442 }), budgets).every(row => row.ok));
  assert.ok(check(result({ 'vm.native.call': 18, 'cbor.encode': 1443 }), budgets).some(row => !row.ok && row.metric === 'cbor.encode'));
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
