import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { waitFor } from '../harness/wait-for.mjs';

test('an asynchronous false does not satisfy the wait; a later true does', { timeout: 1000 }, async () => {
  let ready = false, completed = false, calls = 0;
  const waiting = waitFor(async () => { calls++; return ready; }, 'the asynchronous condition', 500)
    .then(value => { completed = true; return value; });
  await nextTurn();
  assert.equal(completed, false);
  assert.ok(calls > 0);
  ready = true;
  assert.equal(await waiting, true);
  assert.ok(calls > 1);
});

test('the total deadline bounds an unanswered RPC and rejects its late true', { timeout: 1000 }, async () => {
  let answer, calls = 0;
  const reply = new Promise(resolve => { answer = resolve; });
  const waiting = waitFor(() => { calls++; return reply; }, 'the pending browser RPC', 25);
  await assert.rejects(waiting, /Timed out after 25 ms: the pending browser RPC/);
  answer(true);
  await nextTurn();
  assert.equal(calls, 1, 'no second RPC starts while the first is pending or after expiry');
});

test('a late true cannot beat the deadline by delaying its timer callback', { timeout: 1000 }, async () => {
  await assert.rejects(waitFor(async () => {
    const finish = performance.now() + 25;
    while (performance.now() < finish) { /* Hold this turn beyond the deadline. */ }
    return true;
  }, 'the overdue true result', 10), /Timed out after 10 ms: the overdue true result/);
});
