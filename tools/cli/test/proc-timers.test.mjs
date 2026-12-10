import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProcessTimers } from '../lib/proc-timers.mjs';

function setup({ config = 'page:procs:bot', due = 100, now = 50, outcome = 'accepted', settled = true } = {}) {
  const calls = [], writes = [], reports = [];
  const row = { pid: 'bot', status: 'waiting', lifecycle: 'resident', waitReason: 'input', nextDeadlineMs: due,
    pendingContinuation: { incarnation: 1, checkpointRoot: 'root', stepId: 'step-1', reason: 'input', wakeAtMs: due } };
  const rows = [{ ...row, pid: 'other' }, row];
  let listener, syncs = 0;
  const app = {
    onChange(fn) { listener = fn; return () => { listener = undefined; }; },
    async sync() { syncs++; },
    session: {
      serviceNowMs: () => now,
      domainOfTopic: topic => topic === 'procs' ? 'os' : undefined,
      async queryFinal(domain, topic, input) {
        assert.deepEqual([domain, topic, input], ['os', 'procs', { query: 'tree', arguments: {} }]);
        return { kind: settled ? 'final' : 'pending', value: rows };
      },
    },
    async write(...args) {
      writes.push(args);
      if (outcome === 'accepted') { row.status = 'exited'; listener?.({ changedTopics: ['procs'] }); }
      return { finalized: async () => ({ outcome }) };
    },
  };
  const watcher = createProcessTimers({ pageId: 'page', config, app, report: r => reports.push(r),
    request: async (path, { method, body }) => calls.push([path, method, body]) });
  return { watcher, writes, calls, rows, reports, row, advance: at => { now = at; }, syncs: () => syncs, listener: () => listener };
}

test('agent registers only a timestamp and wakes a single authorised settled continuation', async () => {
  const { watcher, writes, calls, advance, listener, syncs } = setup();
  await watcher.ready;
  assert.deepEqual(calls, [['/proc-deadline', 'POST', { nextDeadlineMs: 100 }]]);
  listener()({ changedTopics: ['notes'] });
  assert.equal(syncs(), 1);
  assert.equal(writes.length, 0);
  advance(100);
  await Promise.all([watcher.wake(), watcher.wake()]);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].slice(0, 3), ['procs', 'step', { command: 'step', arguments: {
    pid: 'bot', deadlineMs: 100, fence: { incarnation: 1, expectedCheckpointRoot: 'root', consumedStepId: 'step-1' },
  } }]);
  assert.match(writes[0][3].operationId, /^timer\.[0-9a-f]{64}$/u);
  assert.deepEqual(calls.slice(1), [['/proc-deadline', 'POST', { nextDeadlineMs: null }]]);
  watcher.close();
  await watcher.wake();
  assert.equal(listener(), undefined);
  assert.equal(calls.length, 2);
});

test('no implicit authority, wildcard, cross-page or unfenced operations', async () => {
  for (const config of ['', 'page:procs:*', 'other:procs:bot']) assert.equal(setup({ config }).watcher, undefined);
  for (const attrs of [{ waitReason: 'http:ticket' }, { lifecycle: 'ephemeral' }, { pendingContinuation: null },
    { nextDeadlineMs: 99 }, { status: 'killed' }]) {
    const { watcher, writes, row } = setup({ now: 100 });
    Object.assign(row, attrs);
    await watcher.ready;
    assert.deepEqual(writes, []);
    watcher.close();
  }
});

test('reconnect catches up and suppresses repeat rejections until the continuation changes', async () => {
  const { watcher, writes, row, reports } = setup({ now: 100, outcome: 'rejected' });
  await watcher.ready;
  await watcher.wake();
  assert.equal(writes.length, 1);
  assert.deepEqual(reports, [{ state: 'proc_timer_rejected' }]);
  row.pendingContinuation.stepId = 'step-2';
  await watcher.wake();
  assert.notEqual(writes[0][3].operationId, writes[1][3].operationId);
  watcher.close();
});

test('a pending read never overrides the existing alarm', async () => {
  const { watcher, writes, calls, reports } = setup({ now: 100, settled: false });
  await watcher.ready;
  assert.deepEqual(reports, [{ state: 'proc_timer_retry' }]);
  assert.deepEqual(writes, []);
  assert.deepEqual(calls, []);
  watcher.close();
});
