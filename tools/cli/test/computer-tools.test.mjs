import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runComputerTool } from '../lib/computer-tools.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';
import { carrying } from '../../../scripts/test/helpers/present.mjs';

function fixture() {
  const calls = [], pending = [];
  const branch = {
    pending, simulate: async submission => ({ outcomes: submission.updates.map(() => ({ outcome: 'accepted' })), states: {} }),
    async submit(submission) {
      calls.push(['stage', submission]);
      const factId = String(pending.length);
      pending.push({ factId, submission });
      return { accepted: true, outcomes: [], factId, states: {} };
    },
    async publish() { calls.push(['promote']); return pending.map(({ factId }) => ({ operationId: 'op-' + factId })); },
    async close() { calls.push(['close']); },
  };
  const session = {
    async branch(opts) { calls.push(['open', opts]); return branch; },
    async simulate(payload) { calls.push(['simulate', payload]); return { outcomes: [{ outcome: 'accepted' }] }; },
    async submit(payload) { calls.push(['write', payload]); return { materialized: async () => ({ outcome: 'accepted' }) }; },
    async sync() { calls.push(['sync']); },
  };
  // What these tests read of the tools' answers, which are untyped.
  /** @typedef {{ branchId: string, factIds: string[], discarded: unknown, accepted: boolean,
   *   operations: { operationId: string }[], materialized: { outcome: string }, lock: { format: string, packages: unknown } }} ToolResult */
  /** @type {(key: string, args?: Record<string, unknown>) => Promise<ToolResult>} */
  const call = (key, args = {}) => /** @type {Promise<ToolResult>} */ (runComputerTool(fake(session), 'page_' + key, args));
  return { calls, call, branch };
}

test('fork handles are attachment scoped and publication requires exact ordered review', async () => {
  const { calls, call } = fixture();
  const { branchId } = await call('branch_fork');
  assert.deepEqual(calls[0], ['open', { domain: 'os', shared: false, follow: false }]);
  await assert.rejects(fixture().call('branch_diff', { branchId }), { code: 'branch_missing' });
  await call('branch_run', { branchId, cmd: 'echo hi > hello' });
  const first = (await call('branch_diff', { branchId }));
  await call('proc_spawn', { branchId, pid: 'watcher' });
  await assert.rejects(call('branch_publish', { branchId, factIds: first.factIds }), { code: 'branch_changed' });
  await assert.rejects(call('branch_publish', { branchId, factIds: ['1', '0'] }), { code: 'branch_changed' });
  assert.equal(calls.length, 3);
  const { factIds } = await call('branch_diff', { branchId });
  const receipt = (await call('branch_publish', { branchId, factIds }));
  assert.deepEqual(receipt.operations.map(item => item.operationId), ['op-0', 'op-1']);
  assert.deepEqual(calls.slice(3), [['promote'], ['close'], ['sync']]);
  await assert.rejects(call('branch_publish', { branchId, factIds }), { code: 'branch_missing' });
});

test('serialize fork use and discard even after a command failed', async () => {
  const { call, branch, calls } = fixture();
  const { branchId } = await call('branch_fork');
  const deferred = Promise.withResolvers();
  branch.submit = () => deferred.promise;
  const pending = call('branch_run', { branchId, argv: ['echo', 'one'] });
  await assert.rejects(call('branch_discard', { branchId }), { code: 'branch_busy' });
  deferred.reject(Error('lost'));
  await assert.rejects(pending, /lost/);
  assert.ok(((await call('branch_discard', { branchId }))).discarded);
  assert.deepEqual(calls.slice(1), [['close']]);
});

test('process operations simulate by default and keep stable IDs on live writes', async () => {
  const { call, calls } = fixture();
  const args = { pid: 'watcher', kind: 'stdin', data: 'test' };
  assert.equal(((await call('proc_deliver', args))).accepted, true);
  assert.deepEqual(calls, [['simulate', { updates: [{ topic: 'procs', command: 'deliver', input: { command: 'deliver', arguments: args } }] }]]);
  await assert.rejects(call('proc_deliver', { ...args, preview: false }), { code: 'invalid_arguments' });
  await assert.rejects(call('proc_signal', { pid: 'watcher', signal: 'unknown' }), { code: 'invalid_arguments' });
  await assert.rejects(call('proc_signal', { pid: 'watcher', signal: 'SIGKILL', preview: 'false' }), { code: 'invalid_arguments' });
  const result = (await call('proc_deliver', { ...args, operationId: 'my.op', preview: false, drive: 'vfs' }));
  assert.equal(result.materialized.outcome, 'accepted');
  assert.equal(carrying(calls[1][1], 'operationId').operationId, 'my.op');
  assert.equal(carrying(calls[1][1], 'updates').updates[1].command, 'applyFrom');
  assert.equal(calls.length, 3);
});

test('offline locking refuses network resolution before loading any runtime', async () => {
  const { call, calls } = fixture();
  for (const fields of [
    { packages: { watch: 'npm:watch@1.0.0' } }, { libraries: { pypi: { x: '1.0.0' } } }, { channels: { example: {} } },
    { packages: { py: 'starter:../unknown' } }, { presets: 'web' },
  ]) {
    await assert.rejects(call('env_lock', { manifest: { format: 'chronolog-env/v1', ...fields } }), { code: 'invalid_arguments' });
  }
  assert.deepEqual(calls, []);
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

test('offline env_lock resolves bundled starter packages without TENDRIL_SANDBOX_ROOT', async () => {
  const prev = process.env.TENDRIL_SANDBOX_ROOT;
  delete process.env.TENDRIL_SANDBOX_ROOT;
  try {
    const { call } = fixture();
    const { lock } = await call('env_lock', {
      manifest: { format: 'chronolog-env/v1', packages: { 'tendril-build': 'starter:tendril-build' } },
    });
    assert.equal(lock.format, 'chronolog-env-lock/v1');
    assert.match(lock.packages['tendril-build']?.ref ?? '', /^cas:sha256-[a-f0-9]{64}$/u);
  } finally {
    if (prev !== undefined) process.env.TENDRIL_SANDBOX_ROOT = prev;
  }
});

test('spawn carries the child capability ceiling and a bounded absolute wake deadline', async () => {
  const { call, calls } = fixture();
  const args = { pid: 'bot', parentPid: 'watcher', wakeAtMs: 1_900_000_000_000,
    capabilities: { vfsAllow: ['/mnt/bot'], topicWrites: ['vfs'], fuelBudget: 10000 } };
  await call('proc_spawn', args);
  assert.deepEqual(calls[0][1].updates[0].input, { command: 'spawn', arguments: args });
  for (const wakeAtMs of ['1', 1.5, -1, 9e15]) {
    await assert.rejects(call('proc_spawn', { ...args, wakeAtMs }), { code: 'invalid_arguments' });
  }
});

test('only explicit governance actions reach the page builder topic', async () => {
  const { call, calls } = fixture();
  const args = { action: 'attest', input: { action: 'configure', claims: [], challenge: 'id' } };
  await call('builder_decide', args);
  assert.deepEqual(calls[0], ['simulate', { updates: [{ topic: '$builders', command: 'attest',
    input: { action: 'attest', claims: [], challenge: 'id' } }] }]);
  await assert.rejects(call('builder_decide', { ...args, action: 'prove' }), { code: 'invalid_arguments' });
  await assert.rejects(call('builder_decide', { ...args, preview: false }), { code: 'invalid_arguments' });
  await call('builder_decide', { ...args, operationId: 'vote', preview: false });
  assert.equal(calls[1][1].target, 'log');
});
