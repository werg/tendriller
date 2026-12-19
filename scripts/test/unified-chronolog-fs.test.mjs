// End-to-end test of the unified Chronolog POSIX / Plan 9 namespace across:
//   - /db  (zero-copy MerklePageFile /db/main.sqlite read by real sqlite3.wasm, tables/*.{jsonl,csv}, schema.sql, writable /db/exec)
//   - /src (read-write Git source repo backed by real chronolog/source, auto-commit, and direct page_build pageDir="auto")
//   - /sys (live topic JSON + writable /sys/topics/wm/ctl applied via wm.applyFrom)
//   - /proc (/proc/self/info.json)
//   - page_fs + page_os_exec automatic write-topic inference
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session';
import { computeBlobDagHash, MemoryBytesStore, seedStandardModules, wasiProcV3BuildKey } from '@chronolog/peer-session/kernel';
import { createOs, prebuildWasiToolBuilds, putWasiToolPackage } from '@chronolog/wasm-os';
import { buildPageOnSandbox, installSandboxBuilder, installTendrillerSdkPackage } from '../../session/sandbox-build.mjs';
import { invokeLogTool, pageFsOp } from '../../contract/sandbox-tools.mjs';
import { createSourceRepo } from '../../contract/source.mjs';
import { selectWriteTopicsForCommand } from '../../session/os-bridge.mjs';
import { pageLogDomains } from '../../session/log-page.mjs';
import { resolveDesktopDomain, topics as desktopTopics, WM_REDUCER_SOURCE } from '../../docs/tutorial/templates/desktop/domain.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');

test('Unified Chronolog POSIX/Plan 9 namespace works end-to-end with real SQLite, Git source, wm ctl, and in-VM page_build', { timeout: 120_000 }, async (t) => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity({ accountId: 'unified-tester' });
  const genesis = await createLog(host, {
    creator: identity,
    domains: [{
      domain: 'os',
      isDefaultDomain: true,
      topics: ['vfs', 'os/desktop', 'db', 'source', 'wm'],
    }],
  });
  const app = await LogApplicationSession.open({
    genesis,
    identity,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true },
  });
  t.after(() => app.close());
  await app.sync();

  const std = await seedStandardModules(app.cas);
  const wmHash = await app.cas.put(new TextEncoder().encode(WM_REDUCER_SOURCE), [], 'public');
  const allImports = { ...std, 'app/wm': `cas:sha256-${wmHash}` };
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: allImports })).ok, true);
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'db', module: std['chronolog/sql'], imports: allImports })).ok, true);
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'source', module: std['chronolog/source'], exportName: 'sourceRepo', imports: allImports })).ok, true);
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'wm', module: allImports['app/wm'], imports: allImports })).ok, true);
  await app.sync();

  const shellWasmBytes = new Uint8Array(await readFile(resolve(ROOT, 'node_modules/@chronolog/wasm-os/artifacts/chronolog-shell.wasm')));
  const builderWasmBytes = new Uint8Array(await readFile(resolve(ROOT, 'node_modules/@chronolog/wasm-os-tools/artifacts/tendril-build.wasm')));
  const sqliteWasmBytes = new Uint8Array(await readFile(resolve(ROOT, 'node_modules/@chronolog/wasm-os-tools/artifacts/sqlite3.wasm')));
  await createOs(app, { name: 'desktop', domain: 'os', drive: 'vfs', shellWasmBytes });
  await installSandboxBuilder(app, { topic: 'os/desktop', domain: 'os', wasmBytes: builderWasmBytes });
  await installTendrillerSdkPackage(app, { topic: 'os/desktop', domain: 'os' });
  // Install sqlite3 as /pkg/sqlite3 WITH pre-instrumented `tool.builds` pinned!
  const sqlitePkg = await putWasiToolPackage(app.cas, {
    name: 'sqlite3',
    wasmBytes: sqliteWasmBytes,
    prebuild: true,
    limits: { maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 4_000_000_000 },
  });
  assert.ok(sqlitePkg.manifest?.tool?.builds && Object.keys(sqlitePkg.manifest.tool.builds).length >= 1, 'pre-instrumented tool.builds pinned on sqlite3 package');
  const inst = await app.submit({
    domain: 'os',
    operationId: 'install.sqlite3',
    updates: [{ topic: 'os/desktop', command: 'installPackage', input: { name: 'sqlite3', ref: sqlitePkg.ref } }],
  });
  assert.equal((await inst.materialized()).outcome, 'accepted');

  // 1. /db: Write SQL via Plan 9 `/db/exec` (no manual `writes` needed — auto-inferred!)
  const dbWrite = await pageFsOp(app, {
    op: 'write',
    path: '/db/exec',
    content: "CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT);\nINSERT INTO tasks VALUES (1, 'Unified FS'), (2, 'Plan 9 DB');\n",
    topic: 'os/desktop',
    domain: 'os',
  });
  assert.equal(dbWrite.ok, true);

  // Query live `/db/main.sqlite` directly using REAL `sqlite3.wasm` over zero-copy MerklePageFile!
  const sqlQuery = await invokeLogTool(app, {
    topic: 'os/desktop',
    domain: 'os',
    preview: false,
    ephemeral: 'always',
    cmd: 'sqlite3 /db/main.sqlite "SELECT id, title FROM tasks ORDER BY id"',
  });
  assert.equal(sqlQuery.accepted, true);
  assert.equal(sqlQuery.result?.exitCode, 0, sqlQuery.result?.stderr);
  assert.equal(sqlQuery.result?.stdout?.trim(), '1|Unified FS\n2|Plan 9 DB');

  // Direct writable `sqlite3 /db/main.sqlite "INSERT ..."` (auto-forwards mutations to `/db/exec` + auto-infers `db` write topic!)
  const directWrite = await invokeLogTool(app, {
    topic: 'os/desktop',
    domain: 'os',
    preview: false,
    cmd: `sqlite3 /db/main.sqlite "INSERT INTO tasks VALUES (3, 'Direct SQLite Write'); SELECT COUNT(*) FROM tasks;"`,
  });
  assert.equal(directWrite.accepted, true, JSON.stringify(directWrite));
  assert.equal(directWrite.result?.exitCode, 0, directWrite.result?.stderr);
  assert.equal(directWrite.result?.stdout?.trim(), '3');
  const verifyDirect = await app.query('db', { query: 'sql', arguments: { sql: 'SELECT title FROM tasks WHERE id = 3', params: [] } });
  assert.deepEqual(verifyDirect.rows, [['Direct SQLite Write']], 'direct sqlite3 /db/main.sqlite INSERT persisted to db topic');

  // Read live table views & DDL via `page_fs`
  const jsonl = await pageFsOp(app, { op: 'read', path: '/db/db/tables/tasks.jsonl', topic: 'os/desktop', domain: 'os' });
  assert.equal(jsonl.content, '{"id":1,"title":"Unified FS"}\n{"id":2,"title":"Plan 9 DB"}\n{"id":3,"title":"Direct SQLite Write"}\n');
  const ddl = await pageFsOp(app, { op: 'read', path: '/db/db/schema.sql', topic: 'os/desktop', domain: 'os' });
  assert.match(ddl.content, /CREATE TABLE tasks/u);

  // 2. /src: Write page source directly to `/src` -> auto-commits deterministic Git commits to `chronolog/source`!
  await pageFsOp(app, {
    op: 'write',
    path: '/src/tendril.json',
    content: JSON.stringify({ format: 'tendriller-page/v1', entry: 'page.mjs', html: 'index.html' }, null, 2) + '\n',
    topic: 'os/desktop',
    domain: 'os',
  });
  await pageFsOp(app, {
    op: 'write',
    path: '/src/index.html',
    content: '<!doctype html><html><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>\n',
    topic: 'os/desktop',
    domain: 'os',
  });
  await pageFsOp(app, {
    op: 'write',
    path: '/src/page.mjs',
    content: 'export const greeting = "hello from /src";\nconsole.log(greeting);\n',
    topic: 'os/desktop',
    domain: 'os',
  });

  const srcSummary = await app.query('source', { kind: 'summary' });
  assert.equal(srcSummary.commitCount, 3, '3 /src writes produced 3 chained Git commits on chronolog/source');
  assert.match(srcSummary.head, /^[0-9a-f]{40}$/u);

  // Edit `/src/page.mjs` via `page_fs edit`
  await pageFsOp(app, {
    op: 'edit',
    path: '/src/page.mjs',
    oldText: 'hello from /src',
    newText: 'unified /src v2',
    topic: 'os/desktop',
    domain: 'os',
  });
  const readBack = await pageFsOp(app, { op: 'read', path: '/src/page.mjs', topic: 'os/desktop', domain: 'os' });
  assert.match(readBack.content, /unified \/src v2/u);
  assert.equal((await app.query('source', { kind: 'summary' })).commitCount, 4);

  // Build directly from `/src` via `page_build` (`pageDir: 'auto'`) with zero copying into `/mnt`!
  const built = await buildPageOnSandbox(app, {
    topic: 'os/desktop',
    domain: 'os',
    pageDir: 'auto',
    outDir: '/mnt/dist',
    preview: true,
    minify: true,
    lint: false,
  });
  assert.equal(built.ok, true, JSON.stringify(built));
  assert.equal(built.pageDir, '/src');
  assert.match(built.treeRoot, /^cas:sha256-[0-9a-f]{64}$/u);
  const builtPageJs = new TextDecoder().decode(built.entries.find(e => e.path === 'page.mjs').bytes);
  assert.match(builtPageJs, /unified \/src v2/u);

  // 3. /sys & /proc: Read live topics & dispatch atomic wm command via `/sys/topics/wm/ctl`
  await pageFsOp(app, {
    op: 'write',
    path: '/sys/topics/wm/ctl',
    content: JSON.stringify({ command: 'setDesktopMeta', arguments: { name: 'Plan 9 Unified VM', description: 'Live via /sys/topics/wm/ctl' } }) + '\n',
    topic: 'os/desktop',
    domain: 'os',
  });
  const wmJson = await pageFsOp(app, { op: 'read', path: '/sys/topics/wm.json', topic: 'os/desktop', domain: 'os' });
  const parsedWm = JSON.parse(wmJson.content);
  assert.equal(parsedWm.desktopMeta?.name, 'Plan 9 Unified VM');

  const procInfo = await pageFsOp(app, { op: 'read', path: '/proc/self/info.json', topic: 'os/desktop', domain: 'os' });
  const parsedProc = JSON.parse(procInfo.content);
  assert.equal(parsedProc.sourceTopic, 'source');
  assert.deepEqual(parsedProc.dbTopics, ['db']);
});

test('Desktop collapses into one unified app domain and parallel writeGitTree uploads 48 files concurrently', async () => {
  // 1. Desktop unified single-domain check
  const domains = pageLogDomains({ topics: desktopTopics, privateLog: false });
  assert.equal(domains.length, 1, 'Desktop should declare a single unified public domain');
  assert.equal(domains[0].domain, 'app');
  for (const t of ['wm', 'vfs', 'db', 'source', 'runs', 'mail', 'sudo', 'os/journals']) {
    assert.ok(domains[0].topics.includes(t), `unified app domain must include ${t}`);
  }
  assert.equal(resolveDesktopDomain({ genesis: { domains } }), 'app');
  assert.equal(resolveDesktopDomain({ genesis: { domains: [{ domain: 'app', topics: ['source'] }, { domain: 'os', topics: ['wm', 'vfs'] }] } }), 'os');

  // 2. Parallel writeGitTree latency & determinism benchmark (48 files x 25ms simulated RTT)
  let inFlight = 0;
  let peakInFlight = 0;
  const store = new Map();
  let putCount = 0;
  const mockSession = {
    identity: { publicKey: 'test-pk' },
    content: {
      put: async (bytes) => {
        inFlight += 1;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        await new Promise(r => setTimeout(r, 25));
        inFlight -= 1;
        putCount += 1;
        const hash = computeBlobDagHash(bytes);
        store.set(hash, bytes);
        return { visibility: 'public', hash, bytes: bytes.byteLength };
      },
      get: async (ref) => store.get(typeof ref === 'string' ? ref : ref.hash) ?? null,
    },
    query: async (_topic, input) => {
      if (input?.kind === 'resolve') return { sha: null };
      if (input?.kind === 'summary') return { head: null, defaultBranch: 'main' };
      return null;
    },
    extensions: {
      call: async (name) => {
        if (name === 'source.meta') return { log: true, privateLog: false, bound: true };
        return { bound: true };
      },
    },
    submit: async ({ updates }) => ({
      id: 'op-parallel',
      updates,
      materialized: async () => ({ outcome: 'accepted' }),
    }),
  };
  const repo = createSourceRepo(mockSession);
  const files = {};
  for (let i = 0; i < 48; i++) files[`dir${i % 6}/file-${i}.txt`] = `hello file ${i}\n`;
  const t0 = performance.now();
  const committed = await repo.commit({ message: 'parallel 48-file commit', files });
  const elapsedMs = performance.now() - t0;
  assert.match(committed.commitSha, /^[0-9a-f]{40}$/u);
  assert.ok(peakInFlight >= 8, `expected parallel blob uploads (peakInFlight=${peakInFlight})`);
  assert.ok(elapsedMs < 600, `expected 48 x 25ms uploads in < 600ms via concurrency=16, got ${elapsedMs.toFixed(0)}ms`);
  assert.ok(typeof wasiProcV3BuildKey === 'function' && typeof prebuildWasiToolBuilds === 'function');

  // 3. Base-tree dedup on full `files` commit (editing 2 of 48 files uploads only 2 blobs, not 48)
  const putsBeforeSecond = putCount;
  const mockSession2 = {
    ...mockSession,
    query: async (_topic, input) => {
      if (input?.kind === 'resolve') return { sha: committed.commitSha };
      if (input?.kind === 'summary') return { head: committed.commitSha, defaultBranch: 'main' };
      if (input?.kind === 'commits') {
        const treeHash = committed.treeHash.replace(/^cas:sha256-/u, '');
        return {
          commits: [{
            sha: committed.commitSha,
            raw: Buffer.from(`tree ${committed.treeSha}\nauthor A <a@b> 1 +0000\ncommitter A <a@b> 1 +0000\n\ninit\n`).toString('base64'),
            parents: [],
            treeSha: committed.treeSha,
            treeRef: { visibility: 'public', hash: treeHash, bytes: store.get(treeHash)?.byteLength ?? 0 },
            treeHash,
            files: 48,
            bytes: 0,
          }],
        };
      }
      return null;
    },
  };
  const repo2 = createSourceRepo(mockSession2);
  const files2 = { ...files, 'dir0/file-0.txt': 'edited file 0\n', 'dir1/file-1.txt': 'edited file 1\n' };
  const committed2 = await repo2.commit({ message: 'incremental 2-file edit', files: files2 });
  assert.match(committed2.commitSha, /^[0-9a-f]{40}$/u);
  const newPuts = putCount - putsBeforeSecond;
  assert.ok(newPuts <= 6, `expected <= 6 CAS puts (2 changed blobs + 3 changed trees) on incremental files commit, got ${newPuts}`);

  // 4. Unified browser os-bridge write-topic inference via contract/sandbox-tools.mjs
  const allTopics = ['db', 'source', 'wm', 'mail', 'sudo'];
  assert.deepEqual(selectWriteTopicsForCommand('ls /mnt/shared', allTopics), []);
  assert.deepEqual(selectWriteTopicsForCommand('sqlite3 /db/main.sqlite "INSERT INTO t VALUES (1)"', allTopics), ['db']);
  assert.deepEqual(selectWriteTopicsForCommand('sed -i s/a/b/ /src/page.mjs', allTopics), ['source']);
  assert.deepEqual(selectWriteTopicsForCommand('echo "{}" > /sys/topics/wm/ctl', allTopics), ['wm']);
});

test('resolveSandboxDomain, inferChronologWriteTopics, pageFsOp & buildPreviewDocument edge cases', async () => {
  const { inferChronologWriteTopics, pageFsOp, resolveSandboxDomain } = await import('../../contract/sandbox-tools.mjs');
  const { buildPreviewDocument } = await import('../../docs/tutorial/templates/desktop/live-preview.mjs');

  // Unified single-domain ('app') vs legacy two-domain ('os') resolution
  assert.equal(resolveSandboxDomain({ genesis: { domains: [{ domain: 'app', isDefaultDomain: true, topics: ['wm', 'vfs', 'db', 'source'] }] } }), 'app');
  assert.equal(resolveSandboxDomain({ genesis: { domains: [{ domain: 'app', isDefaultDomain: true, topics: ['source'] }, { domain: 'os', topics: ['wm', 'vfs'] }] } }), 'os');
  assert.equal(resolveSandboxDomain({ genesis: { domains: [{ domain: 'app', isDefaultDomain: true, topics: ['wm'] }] } }, 'custom'), 'custom');

  // Read-only inspection of control files must not trigger write inference
  assert.deepEqual(inferChronologWriteTopics('ls -l /db/exec /sys/topics/wm/ctl', null, '/mnt', ['vfs', 'db', 'wm']), []);
  assert.deepEqual(inferChronologWriteTopics('sqlite3 /db/main.sqlite < seed.sql', null, '/mnt', ['vfs', 'db']), ['db']);
  assert.deepEqual(inferChronologWriteTopics('sqlite3 main.sqlite "INSERT INTO t VALUES (1)"', null, '/db', ['vfs', 'db']), ['db']);
  assert.deepEqual(inferChronologWriteTopics('touch foo.txt', null, '/src2', ['vfs', 'source']), []);

  // pageFsOp on /src: rejects empty oldText, preserves $& in newText, forwards operationId & resolved domain, adds -- to rg
  const calls = [];
  const simCalls = [];
  const fakeSession = {
    genesis: { domains: [{ domain: 'app', isDefaultDomain: true, topics: ['os/desktop', 'vfs', 'source'] }] },
    authority: { latest: () => ({ registers: { bindings: new Map([['os/desktop', { domain: 'app' }]]) } }) },
    query: async (_topic, q) => {
      if (q?.query === 'result') return { operationId: q.operationId, result: { exitCode: 0, stdout: '', stderr: '' } };
      return { format: 'chronolog-tool/v1' };
    },
    submit: async ({ domain, operationId, updates }) => {
      calls.push({ domain, operationId, updates });
      return {
        materialized: async () => ({ outcome: 'accepted' }),
      };
    },
    simulate: async ({ updates }) => {
      simCalls.push(updates);
      return {
        outcomes: [{ outcome: 'accepted' }],
        states: { 'os/desktop': { results: [{ result: { exitCode: 0, stdout: 'const x = PRICE;\n', stderr: '' } }] } },
      };
    },
  };
  await assert.rejects(
    pageFsOp(fakeSession, { op: 'edit', path: '/src/a.mjs', oldText: '', newText: 'x', topic: 'os/desktop' }),
    { code: 'invalid_edit' },
  );
  const edited = await pageFsOp(fakeSession, {
    op: 'edit', path: '/src/a.mjs', oldText: 'PRICE', newText: "'$&'", topic: 'os/desktop', operationId: 'stable-edit-1',
  });
  assert.equal(edited.operationId, 'stable-edit-1');
  assert.equal(calls.at(-1).domain, 'app');
  assert.equal(calls.at(-1).operationId, 'stable-edit-1');
  assert.equal(calls.at(-1).updates[0].input.command.stdin, "const x = '$&';\n");

  await pageFsOp(fakeSession, { op: 'search', path: '/src', pattern: '-flag', topic: 'os/desktop' });
  const rgArgv = simCalls.at(-1)[0].input.command.argv;
  assert.equal(rgArgv.indexOf('--') + 1, rgArgv.indexOf('-flag'), 'rg must separate flags from pattern with --');
  // buildPreviewDocument supports href before rel on stylesheet <link>
  const doc = buildPreviewDocument('<html><head><link href="./a.css" rel="stylesheet"></head><body></body></html>', {
    assets: { 'a.css': 'body{color:red}' },
  });
  assert.match(doc, /<style data-vfs-href="\.\/a\.css">body\{color:red\}<\/style>/u);
});
