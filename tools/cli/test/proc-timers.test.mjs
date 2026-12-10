import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProcessTimers } from '../lib/proc-timers.mjs';

function setup({ config = 'page:procs:bot', due = 100, now = 50, outcome = 'accepted', settled = true } = {}) {
  const calls = [], writes = [], reports = [];
  const row = { pid: 'bot', status: 'waiting', lifecycle: 'resident', waitReason: 'input', nextDeadlineMs: due,
    pendingContinuation: { incarnation: 1, checkpointRoot: 'root', stepId: 'step-1', reason: 'input', wakeAtMs: due } };
  const rows = [{ ...row, pid: 'other' }, row];
  let listener, syncs = 0;
  const state = { procs: { bot: { ownerKey: 'local' } }, drive: 'vfs' };
  const app = {
    publicKeyHex: 'local',
    async simulate() { return { states: { procs: state }, outcomes: [{ outcome: 'accepted' }] }; },
    onChange(fn) { listener = fn; return () => { listener = undefined; }; },
    async sync() { syncs++; },
    session: {
      serviceNowMs: () => now,
      domainOfTopic: topic => ['procs', 'vfs'].includes(topic) ? 'os' : undefined,
      async queryFinal(domain, topic, input) {
        if (input.query === 'get') {
          assert.deepEqual(input.arguments, { pid: 'bot' });
          return { kind: 'final', value: { pendingContinuation: row.pendingContinuation, inbox: row.inbox } };
        }
        assert.deepEqual([domain, topic, input], ['os', 'procs', { query: 'tree', arguments: {} }]);
        return { kind: settled ? 'final' : 'pending', value: rows };
      },
    },
    async submit(submission) {
      writes.push(submission);
      if (outcome === 'accepted') { row.status = 'exited'; listener?.({ changedTopics: ['procs'] }); }
      return { finalized: async () => ({ outcome }) };
    },
  };
  const watcher = createProcessTimers({ pageId: 'page', config, app, report: r => reports.push(r),
    request: async (path, { method, body }) => calls.push([path, method, body]) });
  return { watcher, writes, calls, rows, reports, row, state, advance: at => { now = at; }, syncs: () => syncs, listener: () => listener };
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
  assert.deepEqual(writes[0].updates, [{ topic: 'procs', command: 'step', input: { command: 'step', arguments: {
    pid: 'bot', deadlineMs: 100, fence: { incarnation: 1, expectedCheckpointRoot: 'root', consumedStepId: 'step-1' },
  } } }]);
  assert.equal(writes[0].target, 'log');
  assert.equal(writes[0].authorTimeMs, 100);
  assert.match(writes[0].operationId, /^timer\.[0-9a-f]{64}$/u);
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
  assert.notEqual(writes[0].operationId, writes[1].operationId);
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

test('a settled inbox requests a wake without injecting a synthetic timer and commits its drive delta', async () => {
  const { watcher, writes, listener, row, state, calls } = setup({ due: null });
  await watcher.ready;
  row.inboxLen = 1;
  state.driveOutput = { commands: [{ command: 'writeFile' }] };
  listener()({ changedTopics: ['procs'] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.at(-1), ['/proc-deadline', 'POST', { nextDeadlineMs: 0 }]);
  await watcher.wake();
  assert.equal(writes.length, 1);
  assert.equal('deadlineMs' in writes[0].updates[0].input.arguments, false);
  assert.deepEqual(writes[0].updates[1], { topic: 'vfs', command: 'applyFrom',
    input: { command: 'applyFrom', arguments: { topic: 'procs' } } });
  watcher.close();
});

test('a different process owner cannot use the agent’s VFS rights', async () => {
  const { watcher, writes, state, reports } = setup({ now: 100 });
  state.driveOutput = { commands: [{ command: 'writeFile' }] };
  state.procs.bot.ownerKey = 'different';
  await watcher.ready;
  assert.deepEqual(writes, []);
  assert.deepEqual(reports, [{ state: 'proc_timer_drive_denied' }]);
  watcher.close();
});

test('runtime summaries without inboxLen wake from the assigned process details', async () => {
  const { watcher, writes, row } = setup({ due: null });
  row.inbox = [{ kind: 'message', data: 'ready' }];
  await watcher.ready;
  assert.equal(writes.length, 1);
  assert.equal('deadlineMs' in writes[0].updates[0].input.arguments, false);
  watcher.close();
});
