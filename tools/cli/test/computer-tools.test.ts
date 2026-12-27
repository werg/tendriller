import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runComputerTool } from '../lib/computer-tools.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';
import { carrying } from '../../../scripts/test/helpers/present.ts';

interface ToolResult {
  branchId: string;
  factIds: string[];
  discarded: unknown;
  accepted: boolean;
  operations: { operationId: string }[];
  materialized: { outcome: string };
}

function fixture() {
  const calls: unknown[][] = [];
  const pending: { factId: string; submission: unknown }[] = [];
  const branch = {
    pending,
    async query() { return null; },
    async readView() { return { topics: ['os/dev', 'vfs'], query: async () => null, release() {} }; },
    simulate: async (submission: { updates: unknown[] }) => ({
      outcomes: submission.updates.map(() => ({ outcome: 'accepted' })),
      states: {},
    }),
    async submit(submission: unknown) {
      calls.push(['stage', submission]);
      const factId = String(pending.length);
      pending.push({ factId, submission });
      return { accepted: true, outcomes: [], factId, states: {} };
    },
    async publish() {
      calls.push(['promote']);
      return pending.map(({ factId }) => ({ operationId: 'op-' + factId }));
    },
    async close() { calls.push(['close']); },
  };
  const session = {
    async branch(opts: unknown) { calls.push(['open', opts]); return branch; },
    async simulate(payload: unknown) { calls.push(['simulate', payload]); return { outcomes: [{ outcome: 'accepted' }] }; },
    async submit(payload: unknown) { calls.push(['write', payload]); return { materialized: async () => ({ outcome: 'accepted' }) }; },
    async sync() { calls.push(['sync']); },
  };
  // What these tests read of the tools' answers, which are untyped.
  const call = (key: string, args: Record<string, unknown> = {}): Promise<ToolResult> =>
    runComputerTool(fake(session), 'page_' + key, args) as Promise<ToolResult>;
  return { calls, call, branch };
}

test('fork handles are attachment scoped and publication requires exact ordered review', async () => {
  const { calls, call } = fixture();
  const { branchId } = await call('branch_fork');
  assert.deepEqual(calls[0], ['open', { shared: false, follow: false }]);
  await assert.rejects(fixture().call('branch_diff', { branchId }), { code: 'branch_missing' });
  await call('branch_run', { branchId, cmd: 'echo hi > hello' });
  const first = await call('branch_diff', { branchId });
  await call('proc_spawn', { branchId, pid: 'watcher' });
  await assert.rejects(call('branch_publish', { branchId, factIds: first.factIds }), { code: 'branch_changed' });
  await assert.rejects(call('branch_publish', { branchId, factIds: ['1', '0'] }), { code: 'branch_changed' });
  assert.equal(calls.length, 3);
  const { factIds } = await call('branch_diff', { branchId });
  const receipt = await call('branch_publish', { branchId, factIds });
  assert.deepEqual(receipt.operations.map((item) => item.operationId), ['op-0', 'op-1']);
  assert.deepEqual(calls.slice(3), [['promote'], ['close'], ['sync']]);
  await assert.rejects(call('branch_publish', { branchId, factIds }), { code: 'branch_missing' });
});

test('process operations simulate by default and keep stable IDs on live writes', async () => {
  const { call, calls } = fixture();
  const args = { pid: 'watcher', kind: 'stdin', data: 'test' };
  assert.equal((await call('proc_deliver', args)).accepted, true);
  assert.deepEqual(calls, [['simulate', { updates: [{ topic: 'procs', command: 'deliver', input: { command: 'deliver', arguments: args } }] }]]);
  await assert.rejects(call('proc_deliver', { ...args, preview: false }), { code: 'invalid_arguments' });
  await assert.rejects(call('proc_signal', { pid: 'watcher', signal: 'unknown' }), { code: 'invalid_arguments' });
  await assert.rejects(call('proc_signal', { pid: 'watcher', signal: 'SIGKILL', preview: 'false' }), { code: 'invalid_arguments' });
  const result = await call('proc_deliver', { ...args, operationId: 'my.op', preview: false });
  assert.equal(result.materialized.outcome, 'accepted');
  assert.equal(carrying(calls[1][1] as { operationId?: string; updates: unknown[] }, 'operationId').operationId, 'my.op');
  assert.equal(carrying(calls[1][1] as { operationId?: string; updates: unknown[] }, 'updates').updates.length, 1, 'the tree has the drive take its files');
  assert.equal(calls.length, 3);
});

test('a lost promotion response retires the handle instead of silently resubmitting', async () => {
  const { call, branch } = fixture();
  const { branchId } = await call('branch_fork');
  await call('branch_run', { branchId, cmd: 'echo hi' });
  branch.publish = async () => { throw Error('lost'); };
  const { factIds } = await call('branch_diff', { branchId });
  await assert.rejects(call('branch_publish', { branchId, factIds }), { code: 'branch_publish_uncertain' });
  await assert.rejects(call('branch_publish', { branchId, factIds }), { code: 'branch_missing' });
});

test('only explicit governance actions reach the page builder topic', async () => {
  const { call, calls } = fixture();
  const args = { action: 'vote', input: { action: 'configure', outputRef: 'ref', challenge: 'id' } };
  await call('builder_decide', args);
  assert.deepEqual(calls[0], ['simulate', {
    updates: [{
      topic: '$builders',
      command: 'vote',
      input: { action: 'vote', outputRef: 'ref', challenge: 'id' },
    }],
  }]);
  await assert.rejects(call('builder_decide', { ...args, action: 'prove' }), { code: 'invalid_arguments' });
  await assert.rejects(call('builder_decide', { ...args, preview: false }), { code: 'invalid_arguments' });
  await call('builder_decide', { ...args, operationId: 'vote', preview: false });
});
