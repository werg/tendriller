import test from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../bench/gate.mjs';

test('a failed optional or unbudgeted benchmark scenario cannot pass the gate', () => {
  const budgets = { scenarios: {}, newCounterAllowance: 200 };
  const result = { scenarios: { navigation: { error: 'Document replaced' } }, failures: ['navigation'] };
  const rows = check(result, budgets);
  assert.ok(rows.some(row => row.scenario === 'navigation' && row.enforced && !row.ok));
  assert.deepEqual(check({ scenarios: {}, failures: [] }, budgets), []);
});


test('timeouts and recorded errors fail without depending on an optional failures index', () => {
  const budgets = { scenarios: {}, newCounterAllowance: 200 };
  for (const scenario of [{ error: 'failed' }, { runs: [{ timedOut: 'dataRendered' }] }]) {
    const rows = check({ scenarios: { cold: scenario } }, budgets);
    assert.ok(rows.some(row => row.scenario === 'cold' && row.enforced && !row.ok));
  }
});
