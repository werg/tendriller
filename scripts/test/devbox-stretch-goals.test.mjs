// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  PKG_STORE_FORMAT,
  createSharedPkgStore,
  pkgStoreKey,
} from '../../contract/pkg-store.mjs';
import {
  SLSA_PROVENANCE_FORMAT,
  createSlsaBuildProvenance,
  extractLockfileIntegrities,
  verifySlsaBuildProvenance,
} from '../../contract/build-provenance.mjs';
import {
  PROC_TIMELINE_FORMAT,
  buildProcExecutionTimeline,
  createProcDebugger,
} from '../../contract/proc-debugger.mjs';
import {
  TEST_RECEIPT_FORMAT,
  rewriteNodeTestImports,
  runSandboxTestSuite,
} from '../../contract/sandbox-test-runner.mjs';
import {
  MACHINE_FORK_COMPARE_FORMAT,
  runSpeculativeMachineForks,
} from '../../contract/machine-fork-compare.mjs';
import {
  DEVBOX_MCP_TOOL_SPECS,
  isSandboxMcpTool,
  sandboxMcpToolAccess,
} from '../../contract/sandbox-mcp.mjs';
import {
  buildPreviewDocument,
  dispatchVirtualPortRequest,
  listVirtualPorts,
  postHmrPatch,
  registerVirtualPort,
} from '../../docs/tutorial/shared/helpers/source-preview.mjs';
import { installNpmPackage } from '../../docs/tutorial/shared/helpers/pkg-registry.mjs';
import { fake } from './helpers/fake.mjs';
import { present } from './helpers/present.mjs';

test('Shared CAS Package Store verifies CAS presence, rejects SRI mismatch, and links cached packages with 0 network bytes', async () => {
  const memStorage = new Map();
  const storage = {
    getItem: k => memStorage.get(k) ?? null,
    setItem: (k, v) => memStorage.set(k, v),
  };
  const treeHash = createHash('sha256').update('file-list').digest('hex');
  const fileHash = createHash('sha256').update('export const x = 1;').digest('hex');
  const held = new Set([treeHash, fileHash]);
  const submitted = [];
  const fakeSession = {
    genesis: { domains: [{ domain: 'app', isDefaultDomain: true, privacy: { content: 'public' } }] },
    content: { async has(h) { return held.has(h); } },
    async submit(op) {
      submitted.push(op);
      return { async materialized() { return { outcome: /** @type {const} */ ('accepted') }; } };
    },
  };

  const store = createSharedPkgStore({ session: fake(fakeSession), storage }); // the store only asks `content.has` here
  store.clearMemory();
  const entry = await store.record({
    ecosystem: 'npm',
    name: 'tiny',
    version: '1.2.3',
    integrity: 'sha512-abc',
    treeRef: `cas:sha256-${treeHash}`,
    hashes: [fileHash],
    fileCount: 1,
    totalBytes: 19,
    main: 'index.js',
  });
  assert.equal(entry.format, PKG_STORE_FORMAT);
  assert.match(pkgStoreKey('npm', 'tiny', '1.2.3', 'sha512-abc'), /^npm:tiny@1\.2\.3#sha512-abc$/u);

  // SRI mismatch returns null (fail-closed)
  assert.equal(await store.lookup('npm', 'tiny', '1.2.3', 'sha512-DIFFERENT'), null);

  // Valid lookup hits CAS store and installNpmPackage skips tarball fetch completely!
  let tarballFetched = false;
  const fakeOs = {
    file() { return { async readSnapshot() { return { text: null, expectedVersion: 0 }; } }; },
    async writeFiles() { return {}; },
  };
  const info = await installNpmPackage(fake(fakeOs), 'tiny', {
    targetDir: '/shared',
    pkgStore: store,
    fetchImpl: async url => {
      if (url.endsWith('/tiny/latest')) {
        return new Response(JSON.stringify({
          name: 'tiny', version: '1.2.3',
          dist: { tarball: 'https://registry.npmjs.org/tiny/-/tiny-1.2.3.tgz', integrity: 'sha512-abc' },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      tarballFetched = true;
      throw new Error('Tarball should not be fetched on CAS store hit');
    },
  });
  assert.equal(tarballFetched, false);
  assert.equal(info.version, '1.2.3');
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].updates[0].command, 'writeTree');
  assert.equal(submitted[0].updates[0].input.arguments.tree, `cas:sha256-${treeHash}`);

  // Evicted CAS hash fails closed
  held.clear();
  assert.equal(await store.lookup('npm', 'tiny', '1.2.3', 'sha512-abc'), null);
});

test('Live Preview embeds HMR hot-swap + virtual localhost:<port> HTTP & WebSocket bridges and routes ports', async () => {
  const html = buildPreviewDocument('<!doctype html><html><head><link rel="stylesheet" href="./app.css"></head><body><div id="app"></div></body></html>', {
    assets: { 'app.css': 'body{color:red}' },
    bridgeId: 'b1',
  });
  assert.match(html, /kind==='hmr-patch'/u);
  assert.match(html, /VirtualLoopbackWebSocket/u);
  assert.match(html, /parseLoopbackUrl/u);

  const posted = [];
  assert.equal(postHmrPatch({ postMessage: msg => posted.push(msg) }, { bridgeId: 'b1', css: [{ path: 'app.css', text: 'body{color:green}' }] }), true);
  assert.equal(posted[0].kind, 'hmr-patch');
  assert.equal(posted[0].patch.css[0].text, 'body{color:green}');

  // Virtual port registry + dispatch
  const files = new Map([
    ['/shared/api/index.html', '<h1>Port 3000 App</h1>'],
  ]);
  const mockOs = {
    async writeFiles(entries) { for (const e of entries) files.set(e.path, e.text); return {}; },
    file(p) { return { async readText() { return files.get(p) ?? null; } }; },
    tree(dir) {
      return {
        async list() {
          const out = [];
          for (const p of files.keys()) if (p.startsWith(dir + '/')) out.push({ path: p, kind: 'file' });
          return out;
        },
      };
    },
  };
  await registerVirtualPort(fake(mockOs), { port: 3000, appDir: '/shared/api', label: 'Dev Server' });
  const ports = await listVirtualPorts(fake(mockOs));
  assert.equal(ports.length, 1);
  assert.equal(ports[0].port, 3000);
  const res = await dispatchVirtualPortRequest(fake(mockOs), { port: 3000, method: 'GET', url: '/' }, { appDir: '/shared/other' });
  assert.equal(res.status, 200);
  assert.equal(res.body, '<h1>Port 3000 App</h1>');
});

test('SLSA build provenance binds inputs, SRI lockfile, test receipt, and rejects tampered outputs', async () => {
  const entries = [
    { path: 'index.html', bytes: new TextEncoder().encode('<!doctype html><h1>Hi</h1>') },
    { path: 'app.mjs', bytes: new TextEncoder().encode('console.log(1);\n') },
  ];
  const lockfile = {
    lockfileVersion: 3,
    packages: {
      'node_modules/marked': { version: '18.4.2', integrity: 'sha512-markedhash==' },
    },
  };
  assert.deepEqual(extractLockfileIntegrities(lockfile), { 'node_modules/marked': 'sha512-markedhash==' });

  const prov = await createSlsaBuildProvenance({
    sourceCommit: 'abc1234',
    sourceFiles: { 'page.mjs': 'console.log(1);\n' },
    lockfile,
    compilerRef: 'cas:sha256-' + '1'.repeat(64),
    sdkImportmap: { imports: { '@tendriller/kit': '/_tendril/sdk/kit.mjs' } },
    testReceipt: { format: TEST_RECEIPT_FORMAT, ok: true, passed: 3, failed: 0, total: 3 },
    buildResult: { treeRoot: 'cas:sha256-' + '2'.repeat(64), entry: 'index.html', entries, lint: { ok: true } },
  });
  assert.equal(prov.format, SLSA_PROVENANCE_FORMAT);

  // Bit-identical reproduction verifies cleanly
  const okVer = await verifySlsaBuildProvenance(prov, {
    reproducedBuild: { treeRoot: 'cas:sha256-' + '2'.repeat(64), entries },
    expectedSourceCommit: 'abc1234',
    requirePassingTests: true,
  });
  assert.equal(okVer.ok, true);
  assert.equal(okVer.mismatches.length, 0);

  // Tampered single byte fails verification
  const tamperedEntries = [
    entries[0],
    { path: 'app.mjs', bytes: new TextEncoder().encode('console.log(2);\n') },
  ];
  const badVer = await verifySlsaBuildProvenance(prov, {
    reproducedBuild: { treeRoot: 'cas:sha256-' + '2'.repeat(64), entries: tamperedEntries },
  });
  assert.equal(badVer.ok, false);
  assert.match(badVer.mismatches[0], /Output digest mismatch for app\.mjs/u);
});

test('Deterministic Time-Travel Process Debugger builds per-step deltas, jumps to failure, and replays', async () => {
  const snaps = [
    { pid: 'py-1', step: 0, status: 'yielded', stdout: 'step0\n', stderr: '', checkpointRoot: 'cas:sha256-' + 'a'.repeat(64) },
    { pid: 'py-1', step: 1, status: 'yielded', stdout: 'step0\nstep1\n', stderr: '', checkpointRoot: 'cas:sha256-' + 'b'.repeat(64) },
    { pid: 'py-1', step: 2, status: 'exited', exitCode: 1, stdout: 'step0\nstep1\n', stderr: 'ZeroDivisionError\n', checkpointRoot: 'cas:sha256-' + 'c'.repeat(64) },
  ];
  const tl = buildProcExecutionTimeline(snaps);
  assert.equal(tl.format, PROC_TIMELINE_FORMAT);
  assert.equal(tl.totalSteps, 3);
  assert.equal(tl.frames[1].stdoutDelta, 'step1\n');
  assert.equal(tl.frames[2].stderrDelta, 'ZeroDivisionError\n');
  assert.equal(tl.frames[2].failed, true);

  // Of a long output a record keeps the end, and its whole length
  const long = buildProcExecutionTimeline([{ step: 0, stdout: 'abcdef' }, { step: 1, stdout: 'efgh', stdoutBytes: 8 }, { step: 2, stdout: 'wxyz', stdoutBytes: 26 }]);
  assert.deepEqual(long.frames.map(f => [f.stdoutDelta, f.outputMissing ?? false]), [['abcdef', false], ['gh', false], ['wxyz', true]]);

  /** @type {{ fromFrame: { step: number, checkpointRoot: string } } | null} */
  let replayedArgs = null;
  const dbg = createProcDebugger({
    pid: 'py-1',
    snapshots: snaps,
    forkAndReplay: async args => { replayedArgs = args; return { ok: true, exitCode: 0, stdout: 'fixed\n' }; },
  });
  assert.equal(dbg.findFirstFailure()?.step, 2);
  assert.equal(dbg.stepBack().frame.step, 1);
  const replay = await dbg.patchAndReplay({ patchFiles: [{ path: '/shared/app.py', text: 'print("fixed")' }] });
  assert.equal(replay.ok, true);
  assert.equal(present(replayedArgs).fromFrame.step, 1);
  assert.equal(present(replayedArgs).fromFrame.checkpointRoot, 'cas:sha256-' + 'b'.repeat(64));
});

test('MCP exposes page_test, page_machine_fork, and page_proc_debug with exact access rules', async () => {
  for (const tool of ['page_test', 'page_machine_fork', 'page_proc_debug']) {
    assert.equal(isSandboxMcpTool(tool), true);
    assert.ok(DEVBOX_MCP_TOOL_SPECS.some(s => s.name === tool), `DEVBOX_MCP_TOOL_SPECS must declare ${tool}`);
  }
  assert.equal(sandboxMcpToolAccess('page_test', { preview: true }), 'read');
  assert.equal(sandboxMcpToolAccess('page_test', { preview: false }), 'write');
  assert.equal(sandboxMcpToolAccess('page_machine_fork', {}), 'read');
  assert.equal(sandboxMcpToolAccess('page_proc_debug', {}), 'read');

  assert.match(rewriteNodeTestImports(`import test from 'node:test'; import assert from 'node:assert/strict';`), /__cl_test_shim\/test\.mjs/u);
});

test('End-to-end Chronolog OS: in-log node:test runner and speculative machine fork compare', async () => {
  const {
    LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity, notaryPolicy, createBuiltinRuntime, machineProvider,
  } = await import('@chronolog/peer-session/log-service');
  const { seedStandardModules } = await import('@chronolog/peer-session/kernel');
  const osMod = await import('@chronolog/wasm-os');

  const identity = createLogIdentity();
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const genesis = await createLog(host, {
    creator: identity,
    finality: notaryPolicy(hostIdentity.publicKeyHex, { slackMs: 60_000, intervalMs: 50 }),
    domains: [{ domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  });
  const app = await LogApplicationSession.open({
    host, genesis, identity, store: new MemoryBytesStore(), syncIntervalMs: 0,
    builtins: createBuiltinRuntime({ providers: [machineProvider()] }),
    derive: { policy: { mode: 'execute' }, attest: true },
  });
  try {
    await app.sync();
    const imports = await seedStandardModules(app.cas);
    await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports });
    await app.sync();
    await osMod.createOs(app, { name: 'dev', domain: 'os', drive: 'vfs', exceptions: 'wasm-eh-v1' });

    // 1. Real in-log `node:test` + `node:assert/strict` execution inside QuickJS Wasm!
    const receipt = await runSandboxTestSuite(app, {
      topic: 'os/dev',
      domain: 'os',
      kind: 'js',
      testFiles: [{
        path: 'math.test.mjs',
        text: `
          import test from 'node:test';
          import assert from 'node:assert/strict';
          test('adds numbers cleanly in QuickJS', () => {
            assert.equal(2 + 2, 4);
            assert.deepEqual({ a: [1, 2] }, { a: [1, 2] });
          });
        `,
      }],
    });
    assert.equal(receipt.format, TEST_RECEIPT_FORMAT);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.passed, 1);
    assert.equal(receipt.failed, 0);

    // 2. Multi-agent speculative machine forks comparing two competing implementations in parallel!
    const cmp = await runSpeculativeMachineForks(app, {
      domain: 'os',
      topic: 'os/dev',
      candidates: [
        {
          label: 'agent-buggy',
          edits: [{ path: '/shared/lib.mjs', text: 'export const double = x => x + 1;\n' }],
          testKind: 'js',
          testFiles: [{
            path: 'lib.test.mjs',
            text: `import test from 'node:test'; import assert from 'node:assert/strict'; import { double } from '/mnt/shared/lib.mjs'; test('double', () => assert.equal(double(5), 10));`,
          }],
        },
        {
          label: 'agent-fixed',
          edits: [{ path: '/shared/lib.mjs', text: 'export const double = x => x * 2;\n' }],
          testKind: 'js',
          testFiles: [{
            path: 'lib.test.mjs',
            text: `import test from 'node:test'; import assert from 'node:assert/strict'; import { double } from '/mnt/shared/lib.mjs'; test('double', () => assert.equal(double(5), 10));`,
          }],
        },
      ],
    });
    assert.equal(cmp.format, MACHINE_FORK_COMPARE_FORMAT);
    assert.equal(cmp.ok, true);
    assert.equal(cmp.winner, 'agent-fixed');
    assert.equal(cmp.candidates.find(c => c.label === 'agent-buggy')?.ok, false);
    assert.equal(cmp.candidates.find(c => c.label === 'agent-fixed')?.ok, true);
  } finally {
    await app.close();
  }
});

test('Stateful resident virtual localhost:<port> server preserves state across sequential requests', async () => {
  let counter = 0;
  let stdoutBuf = '';
  const files = new Map();
  const mockOs = {
    async writeFiles(entries) { for (const e of entries) files.set(e.path, e.text); return {}; },
    file(p) { return { async readText() { return files.get(p) ?? null; } }; },
  };
  await registerVirtualPort(fake(mockOs), { port: 4100, mode: 'resident', pid: 'srv-4100' });
  const mockSession = {
    genesis: { domains: [{ domain: 'app', isDefaultDomain: true }] },
    /** @returns {Promise<any>} any: the answer is whatever the caller asked for */
    async query(_topic, req) {
      if (req.query === 'get' && req.arguments?.pid === 'srv-4100') {
        return { pid: 'srv-4100', status: 'waiting', stdout: stdoutBuf };
      }
      return null;
    },
    async simulate() { return { outcomes: [], states: {} }; },
    async submit(op) {
      const arg = op.updates[0].input.arguments;
      const parsed = JSON.parse(arg.data.trim());
      counter++;
      stdoutBuf += JSON.stringify({ status: 200, body: { url: parsed.url, count: counter } }) + '\n';
      return { async materialized() { return { outcome: /** @type {const} */ ('accepted') }; } };
    },
  };
  const r1 = await dispatchVirtualPortRequest(fake(mockOs), { port: 4100, method: 'GET', url: '/hit' }, { session: /** @type {import('../../docs/tutorial/shared/helpers/source-preview.mjs').PreviewSession} a partial session */ (fake(mockSession)) });
  const r2 = await dispatchVirtualPortRequest(fake(mockOs), { port: 4100, method: 'GET', url: '/hit' }, { session: /** @type {import('../../docs/tutorial/shared/helpers/source-preview.mjs').PreviewSession} a partial session */ (fake(mockSession)) });
  assert.equal(r1.mode, 'resident');
  assert.deepEqual(JSON.parse(r1.body), { url: '/hit', count: 1 });
  assert.deepEqual(JSON.parse(r2.body), { url: '/hit', count: 2 });
});
