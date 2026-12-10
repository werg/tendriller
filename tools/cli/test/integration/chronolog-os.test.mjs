import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { runComputerTool } from '../../lib/computer-tools.mjs';

// Run against a built Chronolog OS checkout, including its pinned peer-session and reducers.
// TENDRIL_SANDBOX_ROOT=../chronolog-os node --experimental-import-meta-resolve --test tools/cli/test/integration/chronolog-os.test.mjs
const root = pathToFileURL(resolve(process.env.TENDRIL_SANDBOX_ROOT, 'package.json'));
const load = spec => import(import.meta.resolve(spec, root.href));
const [
  { createLog, createLogIdentity, LogApplicationSession, LogService },
  { serveLogApplication, connectLogApplication }, { MemoryBytesStore }, { seedStandardModules },
  { createOs, runOnOs }, { bindProcTree }, { lockEnv }, { default: binaryen },
] = await Promise.all([
  '@chronolog/peer-session', '@chronolog/peer-session/log-service', '@chronolog/records', '@chronolog/materializer',
  './packages/wasm-os/src/os.mjs', './packages/wasm-os/src/proc-tree.mjs', './packages/wasm-os/src/env.mjs', 'binaryen',
].map(load));

test('local computer operations on real owner', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity({ accountId: 'alice' });
  const genesis = await createLog(host, {
    creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['os/dev', 'vfs', 'db', 'procs'], order: 'arrival' }],
  });
  const app = await LogApplicationSession.open({
    genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  });
  t.after(() => app.close());
  await app.sync();
  const imports = await seedStandardModules(app.cas);
  for (const [topic, module] of [['vfs', 'chronolog/vfs'], ['db', 'chronolog/sql']]) {
    assert.equal((await app.session.bindTopic({ domain: 'os', topic, module: imports[module], imports })).ok, true);
  }
  await app.sync();
  await createOs(app, { name: 'dev' });
  const mod = binaryen.parseText('(module (memory (export "memory") 1 4) (func (export "_start") (nop)))');
  const { descriptorRef } = await bindProcTree(app, { wasmBytes: mod.emitBinary(), maxMemoryBytes: 262144 });
  mod.dispose();
  const { port1, port2 } = new MessageChannel();
  const stop = serveLogApplication(app, port1);
  t.after(() => { stop(); port1.close(); port2.close(); });
  const remote = await connectLogApplication(port2);
  const call = (name, args = {}) => runComputerTool(remote, 'page_' + name, args);
  const lock = await lockEnv({ format: 'chronolog-env/v1', packages: { jq: 'starter:jq' }, seeds: { '/mnt/work/seed': 'hello' },
    sql: ['CREATE TABLE setup(v TEXT)'], daemons: { watcher: { descriptorRef } } }, { cas: app.cas });
  assert.equal((await call('env_apply', { lock })).accepted, true);
  assert.equal((await call('env_inspect')).revision, 0);
  assert.equal((await call('env_apply', { lock, preview: false, operationId: 'my.env' })).materialized.outcome, 'accepted');
  assert.equal((await call('env_inspect')).revision, 1);
  assert.equal((await call('env_apply', { lock })).changed, false);
  assert.equal((await call('proc_list')).processes[0].pid, 'watcher');
  assert.equal((await call('proc_deliver', { pid: 'watcher', data: 'hello' })).accepted, true);
  assert.equal((await call('proc_signal', { pid: 'watcher', signal: 'SIGTERM' })).accepted, true);
  const fork = await call('branch_fork');
  const branch = { branchId: fork.branchId };
  const ran = await call('branch_run', { ...branch, cmd: 'cat /mnt/work/seed; echo edit > /mnt/result' });
  assert.deepEqual(ran.writes, [{ command: 'writeFile', path: '/result' }]);
  assert.equal(ran.result.stdout, 'hello');
  assert.equal(await app.query('vfs', { query: 'stat', arguments: { path: '/result' } }), null);
  assert.equal((await call('proc_spawn', { ...branch, pid: 'test', descriptorRef, runFirstQuantum: false })).accepted, true);
  const diff = await call('branch_diff', branch);
  assert.equal(diff.factIds.length, 2);
  const promoted = await call('branch_publish', { ...branch, factIds: diff.factIds });
  assert.equal(promoted.operations.length, 2);
  assert.equal((await runOnOs(app, { name: 'dev', cmd: 'cat /mnt/result' })).result.stdout, 'edit\n');
  assert.equal((await call('proc_list')).processes.length, 2);
});
