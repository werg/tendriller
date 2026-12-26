import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session';
import { connectLogApplication, serveLogApplication } from '@chronolog/peer-session/log-service';
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel';
import { createOs, runOnOs } from '@chronolog/wasm-os';
import { bindProcTree } from '@chronolog/wasm-os/proc-tree';
import { pageEnv } from '../../../contract/page-env.ts';
import { runComputerTool } from '../lib/computer-tools.ts';
import { localPageEnvKit } from '../lib/page-env-kit.ts';
import { bindingExtensions } from '../../../session/log-bindings.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';
import { carrying } from '../../../scripts/test/helpers/present.ts';

interface ToolResult {
  accepted: boolean;
  processes: { pid: string }[];
  branchId: string;
  factIds: string[];
  result: { stdout: string };
  writes: unknown[];
  operations: unknown[];
}

// The page tools against a real owner session and the Chronolog OS this checkout installs
// (@chronolog/wasm-os, the one the CLI resolves without TENDRIL_SANDBOX_ROOT).
test('local computer operations on real owner', async (t) => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, {
    creator: identity,
    creatorAccountId: 'alice',
    domains: [{ domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['os/dev', 'vfs', 'db', 'procs'] }],
  });
  const app = await LogApplicationSession.open({
    genesis,
    host,
    identity,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  });
  t.after(() => app.close());
  await app.sync();
  const imports = await seedStandardModules(app.cas);
  for (const [topic, module] of [['vfs', 'chronolog/vfs'], ['db', 'chronolog/sql']]) {
    assert.equal((await app.session.bindTopic({
      domain: 'os',
      topic,
      module: imports[module],
      imports,
      config: { takesFrom: ['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*'], clockBehindMs: 86_400_000 },
    })).ok, true);
  }
  await app.sync();
  await createOs(app, { name: 'dev' });
  // (module (memory (export "memory") 1 4) (func (export "_start")))
  const wasmBytes = new Uint8Array([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 5, 4, 1, 1, 1, 4,
    7, 0x13, 2, 6, ...new TextEncoder().encode('memory'), 2, 0, 6, ...new TextEncoder().encode('_start'), 0, 0, 0x0a, 4, 1, 2, 0, 0x0b,
  ]);
  assert.equal(WebAssembly.validate(wasmBytes), true);
  const { descriptorRef } = await bindProcTree(app, { wasmBytes, maxMemoryBytes: 262144 });
  assert.ok(descriptorRef);
  const { port1, port2 } = new MessageChannel();
  const stop = serveLogApplication(app, port1, { extensions: bindingExtensions(app) });
  t.after(() => { stop(); port1.close(); port2.close(); });
  const remote = await connectLogApplication(port2);
  // What this test reads of the tools' answers, which are untyped.
  const call = (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> =>
    runComputerTool(remote, 'page_' + name, args) as Promise<ToolResult>;
  const kit = await localPageEnvKit(remote);
  const manifest = {
    format: 'chronolog-env/v1',
    packages: { jq: 'starter:jq' },
    seeds: { '/mnt/work/seed': 'hello' },
    sql: ['CREATE TABLE setup(v TEXT)'],
    daemons: { watcher: { descriptorRef } },
  };
  const request = { manifest, topic: 'os/dev' };
  const plan = await pageEnv(remote, kit, { ...request, preview: true });
  assert.ok('changed' in plan && plan.changed && plan.installed);
  assert.deepEqual(plan.installed.map((p) => p.name), ['jq']);
  await assert.rejects(pageEnv(remote, kit, { ...request, manifest: { ...manifest, packages: { jq: 'starter:no-such-tool' } } }));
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
  assert.equal((await runOnOs(app, { name: 'dev', cmd: 'cat /mnt/result' })).result?.stdout, 'edit\n');
  assert.equal((await call('proc_list')).processes.length, 2);
});

test('Oxc builds a fresh TypeScript page and generated Worker per fork with the same SDK', async (t) => {
  const [{ createWasmPageExecutor }, { runBuildTool }, source, publication] = await Promise.all([
    import('../lib/wasm-page-build.ts'),
    import('../lib/sandbox-build.ts'),
    import('@tendriller/core/source'),
    import('@tendriller/core/publication'),
  ]);
  const wasm = createWasmPageExecutor();
  t.after(() => wasm.close());
  const imports = {
    '@tendriller/kit/helpers/page-worker': './runtime/worker.mjs',
    '@tendriller/kit': './runtime/kit.mjs',
  };
  const runtimeFiles = new Map<string, Buffer>([
    ['runtime/worker.mjs', Buffer.from('export function servePageWorker() {}')],
    ['runtime/kit.mjs', Buffer.from('export const syncState = "Oxc";')],
    ['importmap.json', Buffer.from(JSON.stringify({ imports }))],
  ]);
  const runtime = async () => ({
    files: runtimeFiles,
    imports,
    treeRoot: (await publication.preparePublication(
      [...runtimeFiles].map(([path, bytes]) => ({ path, bytes })),
    )).treeRoot,
  });
  const files = new Map<string, { bytes: Buffer }>();
  const put = (path: string, text: string) => files.set(path, { bytes: Buffer.from(text) });
  put('tendril.json', JSON.stringify({ format: 'tendriller-page/v1', name: 'sample', entry: 'page.ts', copy: ['glue.mjs'] }));
  put('index.html', '<head></head><body><script type="module" src="./page.mjs"></script></body>');
  put('page.ts', 'import { greet } from "./sub/greet.ts"; document.title = greet();');
  put('domain.mjs', 'export const definition = {};');
  put('sub/greet.ts', 'import { syncState } from "@tendriller/kit"; export function greet(): string { return syncState; }');
  // Emscripten output: a Node-only branch that no browser takes
  put('glue.mjs', 'export async function boot(node) { if (node) { const { createRequire } = await import("module"); return createRequire; } }');
  const commit = { sha: 'a'.repeat(40) };
  const repo = { isPrivateLog: async () => false, readAllFiles: async () => ({ files: new Map([...files].map(([path, { bytes }]) => [path, { mode: '100644', bytes }])), commit }), branches: async () => ({ defaultBranch: 'main' }) };
  const context = {
    page: { applicationId: 'abc', name: 'sample', id: 'id', pageUrl: 'https://sample.example/' },
    signer: { publicKey: 'key' },
    readPrivate: async () => ({ applicationId: 'abc', publisherKey: 'key' }),
    service: 'https://example/',
  };
  let output: Map<string, Uint8Array> | undefined;
  const run = async () => {
    const started = performance.now();
    const receipt = await runBuildTool('page_build', { engine: 'wasm' }, fake({
      wasm,
      source,
      context,
      runtime,
      repo,
      publication: {
        preparePublication(items: readonly { path: string; bytes: Uint8Array }[]) {
          output = new Map(items.map((item) => [item.path, item.bytes]));
          return publication.preparePublication([...items]);
        },
      },
    }));
    t.diagnostic('Wasm build ' + Math.round(performance.now() - started) + ' ms');
    return receipt;
  };
  const first = carrying(await run(), 'protocol', 'compilerRef');
  const second = await run();
  const greet = files.get('sub/greet.ts')!;
  put('sub/greet.ts', 'import { mountDevices as syncState } from "@tendriller/kit"; export function greet(): string { return syncState; }');
  await assert.rejects(run(), /sub\/greet\.mjs imports mountDevices from '@tendriller\/kit'/u, 'the compiler itself takes it');
  files.set('sub/greet.ts', greet);
  assert.ok(first.protocol);
  assert.equal(first.protocol, 'tendriller-page-build/v3-wasm');
  assert.equal(first.treeRoot, second.treeRoot);
  assert.ok(first.compilerRef);
  assert.match(first.compilerRef, /^cas:sha256-/);
  assert.match(Buffer.from(output!.get('glue.mjs')!).toString(), /import\(['"`]module['"`]\)/, 'left as it is');
  assert.match(Buffer.from(output!.get('worker.mjs')!).toString(), /\.\/runtime\/worker\.mjs/);
  assert.match(Buffer.from(output!.get('sub/greet.mjs')!).toString(), /\.\.\/runtime\/kit\.mjs/);
  const [{ createRuntimePageRunner }, { evaluateDerivation }, { ContentAddressedStore, NativeBytesStore }] = await Promise.all([
    import('../lib/runtime-bundle.ts'),
    import('@chronolog/peer-session/kernel'),
    import('@chronolog/peer-session/native'),
  ]);
  const directory = tempDir(t, 'tendril-drv-');
  const path = resolve(directory, 'public.sqlite');
  const previous = process.env.TENDRIL_BUILD_STORE;
  process.env.TENDRIL_BUILD_STORE = path;
  let recorded: ReturnType<typeof carrying<Awaited<ReturnType<typeof run>>, 'drvRef' | 'builderRef'>>;
  try {
    recorded = carrying(await run(), 'drvRef', 'builderRef');
  } finally {
    if (previous === undefined) delete process.env.TENDRIL_BUILD_STORE;
    else process.env.TENDRIL_BUILD_STORE = previous;
  }
  files.delete('sub/greet.ts');
  await assert.rejects(run(), /Missing module/);
  const store = await NativeBytesStore.open(path);
  try {
    const cas = new ContentAddressedStore({ store });
    const evaluate = (runner: NonNullable<NonNullable<Parameters<typeof evaluateDerivation>[0]['runners']>['wasi-cas-v1']>[string]) => evaluateDerivation({
      cas,
      drvRefOrHash: recorded.drvRef,
      runners: { 'wasi-cas-v1': { [recorded.builderRef]: runner } },
    });
    await assert.rejects(evaluate(createRuntimePageRunner({
      wasm: fake({
        compiler: async () => ({ ref: 'cas:sha256-' + '0'.repeat(64), bytes: new Uint8Array() }),
      }),
    }) as unknown as NonNullable<NonNullable<Parameters<typeof evaluateDerivation>[0]['runners']>['wasi-cas-v1']>[string]), { code: 'compiler_pin_mismatch' });
    const replay = await evaluate(createRuntimePageRunner({ wasm }) as unknown as NonNullable<NonNullable<Parameters<typeof evaluateDerivation>[0]['runners']>['wasi-cas-v1']>[string]);
    assert.equal(replay.outputRef, first.treeRoot);
    assert.equal(replay.fromCache, false);
  } finally {
    await store.close();
  }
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
