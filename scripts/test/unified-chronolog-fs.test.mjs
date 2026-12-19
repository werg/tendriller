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
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel';
import { createOs } from '@chronolog/wasm-os';
import { buildPageOnSandbox, installSandboxBuilder, installTendrillerSdkPackage } from '../../session/sandbox-build.mjs';
import { invokeLogTool, pageFsOp } from '../../contract/sandbox-tools.mjs';
import { WM_REDUCER_SOURCE } from '../../docs/tutorial/templates/desktop/domain.mjs';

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
  const sqliteRef = `cas:sha256-${(await app.cas.put(sqliteWasmBytes, [], 'public'))}`;
  // Install sqlite3 as /pkg/sqlite3
  const { putBlobDag } = await import('@chronolog/peer-session/kernel');
  const sqliteDag = await putBlobDag(app.cas, sqliteWasmBytes, 'public');
  const inst = await app.submit({
    domain: 'os',
    operationId: 'install.sqlite3',
    updates: [{ topic: 'os/desktop', command: 'installPackage', input: { name: 'sqlite3', ref: `cas:sha256-${sqliteDag.hash}` } }],
  });
  assert.equal((await inst.materialized()).outcome, 'accepted');
  assert.ok(sqliteRef);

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

  // Read live table views & DDL via `page_fs`
  const jsonl = await pageFsOp(app, { op: 'read', path: '/db/db/tables/tasks.jsonl', topic: 'os/desktop', domain: 'os' });
  assert.equal(jsonl.content, '{"id":1,"title":"Unified FS"}\n{"id":2,"title":"Plan 9 DB"}\n');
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
