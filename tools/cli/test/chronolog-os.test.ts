import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session';
import { connectLogApplication, serveLogApplication } from '@chronolog/peer-session/log-service';
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel';
import { createOs, runOnOs } from '@chronolog/wasm-os';
import { bindProcTree } from '@chronolog/wasm-os/proc-tree';
import { pageEnv } from '../../../contract/page-env.ts';
import { handleStdioMcpMessage, type McpPages } from '../lib/mcp-stdio.ts';
import { tendrilExtensions } from '../../../session/log-tendril.ts';
import { localPageEnvKit } from '../lib/page-env-kit.ts';
import { bindingExtensions } from '../../../session/log-bindings.ts';
import { ensureTendrilProgram } from '../../../session/os-tendril-package.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';
import { carrying } from '../../../scripts/test/helpers/present.ts';

// The page tools against a real owner session and the Chronolog OS this checkout installs
// (@chronolog/wasm-os, the one the CLI resolves without TENDRIL_SANDBOX_ROOT).
test('an environment and lines of shell on a page whose owner is another process', async (t) => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, {
    creator: identity,
    creatorAccountId: 'alice',
  });
  const app = await LogApplicationSession.open({
    genesis,
    host,
    identity,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  });
  t.after(() => app.close());
  await app.sync();
  const imports = await seedStandardModules(app.cas);
  for (const [topic, module] of [['vfs', 'chronolog/vfs'], ['db', 'chronolog/sql']]) {
    assert.equal((await app.session.bindTopic({
      topic,
      module: imports[module],
      imports,
      config: { takesFrom: ['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*'], clockBehindMs: 86_400_000 },
    })).ok, true);
  }
  await app.sync();
  await createOs(app, { name: 'dev' });
  await ensureTendrilProgram(app, 'os/dev');
  // (module (memory (export "memory") 1 4) (func (export "_start")))
  const wasmBytes = new Uint8Array([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 5, 4, 1, 1, 1, 4,
    7, 0x13, 2, 6, ...new TextEncoder().encode('memory'), 2, 0, 6, ...new TextEncoder().encode('_start'), 0, 0, 0x0a, 4, 1, 2, 0, 0x0b,
  ]);
  assert.equal(WebAssembly.validate(wasmBytes), true);
  const { descriptorRef } = await bindProcTree(app, { wasmBytes, maxMemoryBytes: 262144 });
  assert.ok(descriptorRef);
  const { port1, port2 } = new MessageChannel();
  const bindings = bindingExtensions(app), tendril = tendrilExtensions(app);
  const stop = serveLogApplication(app, port1, { extensions: { methods: { ...bindings.methods, ...tendril.methods }, access: { ...bindings.access, ...tendril.access } } });
  t.after(() => { stop(); port1.close(); port2.close(); });
  const remote = await connectLogApplication(port2);
  const kit = await localPageEnvKit(remote);
  const manifest = {
    format: 'chronolog-env/v1',
    packages: { rg: 'starter:rg' },
    seeds: { '/mnt/work/seed': 'hello' },
    sql: ['CREATE TABLE setup(v TEXT)'],
    daemons: { watcher: { descriptorRef } },
  };
  const request = { manifest, topic: 'os/dev' };
  const plan = await pageEnv(remote, kit, { ...request, preview: true });
  assert.ok('changed' in plan && plan.changed && plan.installed);
  assert.deepEqual(plan.installed.map((p) => p.name), ['rg']);
  await assert.rejects(pageEnv(remote, kit, { ...request, manifest: { ...manifest, packages: { rg: 'starter:no-such-tool' } } }));
  const environment = async () => await remote.query('os/dev', { query: 'environment' }) as { envRevision: number };
  assert.equal((await environment()).envRevision, 0);
  const before = await remote.extensions.call('log.bindings', []);
  const applied = await pageEnv(remote, kit, { ...request, operationId: 'my.env' });
  assert.ok('changed' in applied && applied.changed);
  assert.deepEqual(await remote.extensions.call('log.bindings', []), before);
  assert.equal((await runOnOs(app, { name: 'dev', cmd: 'jq -n 42' })).result?.stdout, '42\n');
  assert.equal((await environment()).envRevision, 1);
  const again = await pageEnv(remote, kit, request);
  assert.ok('changed' in again && !again.changed);
  // The local MCP server runs the page's shell here, and tendril commands of the same line beside the log
  const pages = fake<McpPages>({ only: 'dev', open: async () => fake({ session: remote }) });
  const line = async (name: 'read' | 'change', command: string, args: Record<string, unknown> = {}) => {
    const answer = carrying(await handleStdioMcpMessage(pages, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { command, ...args } } }), 'result');
    return (answer.result as { structuredContent: { exitCode: number; stdout: string; stderr: string; cwd?: string; files?: string[] } }).structuredContent;
  };
  const tried = await line('read', 'cat /mnt/work/seed; echo edit > /mnt/result');
  assert.equal(tried.stdout, 'hello', JSON.stringify(tried));
  assert.match(tried.stderr, /Nothing on the page was changed/u);
  assert.equal(await app.query('vfs', { query: 'stat', arguments: { path: '/result' } }), null);
  const kept = await line('change', 'X=1; cat > /mnt/result; tendril people agents | jq -c .agents; echo $X; pwd', { cwd: '/mnt/work', stdin: 'edit\n' });
  assert.deepEqual(kept, { exitCode: 0, stdout: '[]\n1\n/mnt/work\n', stderr: '', cwd: '/mnt/work', files: ['/mnt/result'] });
  assert.equal((await runOnOs(app, { name: 'dev', cmd: 'cat /mnt/result' })).result?.stdout, 'edit\n');
});

test('pin verification survives a CAS round-trip and rejects changed SDK mirror bytes', async (t) => {
  const [
    { buildRuntimeBundle, readRuntimeBundle, exportRuntimeBundle, loadRuntimeDirectory },
    { writeFile },
    { ContentAddressedStore },
  ] = await Promise.all([
    import('../lib/runtime-bundle.ts'),
    import('node:fs/promises'),
    import('@chronolog/peer-session/kernel'),
  ]);
  const directory = tempDir(t, 'tendril-runtime-');
  const mirror = resolve(directory, 'sdk');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const sdk = await buildRuntimeBundle({
    workspaceRoot: directory,
    cas,
    modules: ['@tendriller/kit'],
    esbuild: fake({
      async build({ outdir }: { outdir: string }) {
        return { outputFiles: [{ path: resolve(outdir, 'sdk-0.mjs'), contents: Buffer.from('export const name = "Kit"') }] };
      },
    }),
  });
  const loaded = await readRuntimeBundle(cas, sdk.treeRoot);
  await exportRuntimeBundle(mirror, loaded);
  assert.deepEqual((await loadRuntimeDirectory(mirror, sdk.treeRoot)).imports, sdk.imports);
  await writeFile(resolve(mirror, 'runtime/sdk-0.mjs'), 'changed');
  await assert.rejects(loadRuntimeDirectory(mirror, sdk.treeRoot), { code: 'runtime_tree_mismatch' });
});
