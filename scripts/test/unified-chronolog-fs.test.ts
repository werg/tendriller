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
import { createLog, createLogIdentity, generateEpochKey, groupEpoch, LogApplicationSession, LogService } from '@chronolog/peer-session';
import { computeBlobDagHash, openContentList, MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel';
import { createOs, putWasiToolPackage } from '@chronolog/wasm-os';
import { buildPageOnSandbox, installSandboxBuilder, installTendrillerSdkPackage, publishSandboxBuild } from '../../session/sandbox-build.ts';
import { openPrivateRelease, readPrivateReleases } from '../../session/private-publication.ts';
import { invokeLogTool, pageFsOp } from '../../contract/sandbox-tools.ts';
import { createSourceRepo, readSourceTreeText } from '../../contract/source.ts';
import type { SourceQueryAnswers } from '../../contract/source-types.d.mts';
import { localVfsAdapter } from '../../docs/tutorial/shared/helpers/local-sandbox.ts';
import { currentSourceHeadSha } from '../../docs/tutorial/shared/helpers/source-preview.ts';
import { selectWriteTopicsForCommand } from '../../session/os-bridge.ts';
import { WM_REDUCER_SOURCE } from '../../docs/tutorial/templates/desktop/domain.ts';
import './helpers/core-from-source.ts';
import { fake } from './helpers/fake.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');

test('Unified Chronolog POSIX/Plan 9 namespace works end-to-end with real SQLite, Git source, wm ctl, and in-VM page_build', { timeout: 120_000 }, async (t) => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, {
    creator: identity, creatorAccountId: 'unified-tester',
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
    derive: { policy: { mode: 'execute' }, attest: 'own' },
  });
  t.after(() => app.close());
  await app.sync();

  const std = await seedStandardModules(app.cas);
  const wmHash = await app.cas.put(new TextEncoder().encode(WM_REDUCER_SOURCE), [], 'public');
  const allImports = { ...std, 'app/wm': `cas:sha256-${wmHash}` };
  const runConfig = { takesFrom: ['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*'], clockBehindMs: 86_400_000 };
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: allImports, config: runConfig })).ok, true);
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'db', module: std['chronolog/sql'], imports: allImports, config: runConfig })).ok, true);
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'source', module: std['chronolog/source'], exportName: 'sourceRepo', imports: allImports, config: runConfig })).ok, true);
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'wm', module: allImports['app/wm'], imports: allImports, config: runConfig })).ok, true);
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
  const verifyDirect = await app.query('db', { query: 'sql', arguments: { sql: 'SELECT title FROM tasks WHERE id = 3', params: [] } }) as { rows: unknown[][] };
  assert.deepEqual(verifyDirect.rows, [['Direct SQLite Write']], 'direct sqlite3 /db/main.sqlite INSERT persisted to db topic');

  // Read live table views & DDL via `page_fs`
  const jsonl = await pageFsOp(app, { op: 'read', path: '/db/db/tables/tasks.jsonl', topic: 'os/desktop', domain: 'os' });
  assert.equal(jsonl.content, '{"id":1,"title":"Unified FS"}\n{"id":2,"title":"Plan 9 DB"}\n{"id":3,"title":"Direct SQLite Write"}\n');
  const ddl = await pageFsOp(app, { op: 'read', path: '/db/db/schema.sql', topic: 'os/desktop', domain: 'os' });
  assert.match(ddl.content ?? '', /CREATE TABLE tasks/u);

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

  const srcSummary = await app.query('source', { kind: 'summary' }) as SourceQueryAnswers['summary'];
  assert.equal(srcSummary.commitCount, 3, '3 /src writes produced 3 chained Git commits on chronolog/source');
  assert.match(srcSummary.head ?? '', /^[0-9a-f]{40}$/u);

  // The Desktop's live preview rebuilds when this changes, so it must follow every commit
  const noDrive = fake<Parameters<typeof currentSourceHeadSha>[0]>({ tree: () => ({ list: async () => [] }) });
  assert.equal(await currentSourceHeadSha(noDrive, app, '/src'), srcSummary.head);

  // A private sandbox prints what its commands print, saved or not
  const branch = await app.branch({ domain: 'os' });
  try {
    const sandbox = localVfsAdapter(branch as unknown as Parameters<typeof localVfsAdapter>[0], 'vfs', { osTopic: 'os/desktop' });
    for (const mode of ['commit', 'ephemeral'] as const) {
      const ran = await sandbox.run('echo private; ls /nowhere', { mode, cwd: '/mnt' });
      assert.equal(ran.stdout, 'private\n', `${mode}: ${ran.stderr}`);
      assert.equal(ran.ok, false, mode);
      assert.notEqual(ran.exitCode, 0, mode);
      assert.notEqual(ran.stderr, '', mode);
    }
    assert.equal((await sandbox.run('echo fine', { cwd: '/mnt' })).ok, true);
  } finally { await branch.close(); }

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
  assert.match(readBack.content ?? '', /unified \/src v2/u);
  const editedHead = await currentSourceHeadSha(noDrive, app, '/src');
  assert.match(editedHead ?? '', /^[0-9a-f]{40}$/u);
  assert.notEqual(editedHead, srcSummary.head);
  assert.equal((await app.query('source', { kind: 'summary' }) as SourceQueryAnswers['summary']).commitCount, 4);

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
  assert.match(built.treeRoot ?? '', /^cas:sha256-[0-9a-f]{64}$/u);
  assert.ok(built.entries);
  const builtPageEntry = built.entries.find(e => e.path === 'page.mjs');
  assert.ok(builtPageEntry);
  const builtPageJs = new TextDecoder().decode(builtPageEntry.bytes);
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
  const parsedWm = JSON.parse(wmJson.content ?? '{}') as { desktopMeta?: { name?: string } };
  assert.equal(parsedWm.desktopMeta?.name, 'Plan 9 Unified VM');

  const procInfo = await pageFsOp(app, { op: 'read', path: '/proc/self/info.json', topic: 'os/desktop', domain: 'os' });
  const parsedProc = JSON.parse(procInfo.content ?? '{}') as { sourceTopic?: string; dbTopics?: string[] };
  assert.equal(parsedProc.sourceTopic, 'source');
  assert.deepEqual(parsedProc.dbTopics, ['db']);
});

test('a many-file source commit uploads in batches, and shell commands infer the topics they write', async () => {
  // 2. A commit's trees and files reach the page's owner in batches (`source.put`): the 48 files in
  // one call and the trees in one call per level, never a request per object (25 ms simulated RTT)
  const store = new Map<string, Uint8Array>();
  let putCount = 0, putCalls = 0;
  const mockSession = {
    identity: { publicKey: 'test-pk' },
    content: {
      put: async () => { throw new Error('a commit stores its objects through source.put, never one content.put each'); },
      get: async (ref: string | { hash: string }) => store.get(typeof ref === 'string' ? ref : ref.hash) ?? null,
    },
    query: async (_topic: string, input: { kind?: string } | null) => {
      if (input?.kind === 'resolve') return { sha: null };
      if (input?.kind === 'summary') return { head: null, defaultBranch: 'main' };
      return null;
    },
    extensions: {
      call: async (name: string, args: unknown[]) => {
        if (name === 'source.meta') return { log: true, privateLog: false, bound: true };
        if (name === 'source.put') {
          putCalls += 1;
          await new Promise(r => setTimeout(r, 25));
          return (args[1] as { bytes: Uint8Array; mediaType: string; names?: string[] }[]).map(({ bytes, mediaType, names }) => {
            putCount += 1;
            const hash = computeBlobDagHash(bytes);
            store.set(hash, bytes);
            // The owner's content lists: here a directory's reference keeps its text
            if (names) { store.set(`cas:sha256-${hash}`, bytes); return `cas:sha256-${hash}`; }
            return { profile: 'chronolog-blob-v2', visibility: 'public', hash, bytes: bytes.byteLength, mediaType };
          });
        }
        if (name === 'source.tree') return store.get(String(args[1]));
        return { bound: true };
      },
    },
    submit: async ({ updates }: { updates: unknown[] }) => ({
      id: 'op-parallel',
      updates,
      materialized: async () => ({ outcome: 'accepted' }),
    }),
  };
  const repo = createSourceRepo(mockSession as unknown as Parameters<typeof createSourceRepo>[0]);
  const files: Record<string, string> = {};
  for (let i = 0; i < 48; i++) files[`dir${i % 6}/file-${i}.txt`] = `hello file ${i}\n`;
  const committed = await repo.commit({ message: 'parallel 48-file commit', files });
  assert.ok(committed.treeHash && committed.commitSha);
  assert.match(committed.commitSha, /^[0-9a-f]{40}$/u);
  assert.equal(putCount, 48 + 7, '48 files, 6 directories and the root tree, each stored once');
  assert.equal(putCalls, 3, 'one owner call for the files, one per tree level: never one per object');

  // 3. Base-tree dedup on full `files` commit (editing 2 of 48 files uploads only 2 blobs, not 48)
  const putsBeforeSecond = putCount;
  const mockSession2 = {
    ...mockSession,
    query: async (_topic: string, input: { kind?: string } | null) => {
      if (input?.kind === 'resolve') return { sha: committed.commitSha };
      if (input?.kind === 'summary') return { head: committed.commitSha, defaultBranch: 'main' };
      if (input?.kind === 'commits') {
        const treeHash = committed.treeHash!.replace(/^cas:sha256-/u, '');
        return {
          commits: [{
            sha: committed.commitSha,
            raw: Buffer.from(`tree ${committed.treeSha}\nauthor A <a@b> 1 +0000\ncommitter A <a@b> 1 +0000\n\ninit\n`).toString('base64'),
            parents: [],
            treeSha: committed.treeSha,
            treeRef: committed.treeHash,
            treeHash,
            files: 48,
            bytes: 0,
          }],
        };
      }
      return null;
    },
  };
  const repo2 = createSourceRepo(mockSession2 as unknown as Parameters<typeof createSourceRepo>[0]);
  const files2 = { ...files, 'dir0/file-0.txt': 'edited file 0\n', 'dir1/file-1.txt': 'edited file 1\n' };
  const committed2 = await repo2.commit({ message: 'incremental 2-file edit', files: files2 });
  assert.ok(committed2.commitSha);
  assert.match(committed2.commitSha, /^[0-9a-f]{40}$/u);
  const newPuts = putCount - putsBeforeSecond;
  assert.ok(newPuts <= 6, `expected <= 6 CAS puts (2 changed blobs + 3 changed trees) on incremental files commit, got ${newPuts}`);

  // 4. Unified browser os-bridge write-topic inference via contract/sandbox-tools.ts
  const allTopics = ['db', 'source', 'wm', 'mail', 'sudo'];
  assert.deepEqual(selectWriteTopicsForCommand('ls /mnt/shared', allTopics), []);
  assert.deepEqual(selectWriteTopicsForCommand('sqlite3 /db/main.sqlite "INSERT INTO t VALUES (1)"', allTopics), ['db']);
  assert.deepEqual(selectWriteTopicsForCommand('sed -i s/a/b/ /src/page.mjs', allTopics), ['source']);
  assert.deepEqual(selectWriteTopicsForCommand('echo "{}" > /sys/topics/wm/ctl', allTopics), ['wm']);
});

test('write-topic inference, /src edits and searches, and preview stylesheets', async () => {
  const { inferChronologWriteTopics, pageFsOp: fsOp } = await import('../../contract/sandbox-tools.ts');
  const { buildPreviewDocument } = await import('../../docs/tutorial/templates/desktop/live-preview.ts');

  // Read-only inspection of control files must not trigger write inference
  assert.deepEqual(inferChronologWriteTopics('ls -l /db/exec /sys/topics/wm/ctl', null, '/mnt', ['vfs', 'db', 'wm']), []);
  assert.deepEqual(inferChronologWriteTopics('sqlite3 /db/main.sqlite < seed.sql', null, '/mnt', ['vfs', 'db']), ['db']);
  assert.deepEqual(inferChronologWriteTopics('sqlite3 main.sqlite "INSERT INTO t VALUES (1)"', null, '/db', ['vfs', 'db']), ['db']);
  assert.deepEqual(inferChronologWriteTopics('touch foo.txt', null, '/src2', ['vfs', 'source']), []);

  // pageFsOp on /src: rejects empty oldText, preserves $& in newText, forwards operationId & resolved domain, adds -- to rg
  const calls: { domain?: string; operationId?: string; updates: { input: { command: { stdin?: string; argv?: string[] } } }[] }[] = [];
  const simCalls: { input: { command: { argv: string[] } } }[][] = [];
  const fakeSession = {
    genesis: { domains: [{ domain: 'app', isDefaultDomain: true, topics: ['os/desktop', 'vfs', 'source'] }] },
    authority: { latest: () => ({ registers: { bindings: new Map([['os/desktop', { domain: 'app' }]]) } }) },
    query: async (_topic: string, q: { query?: string; operationId?: string } | null) => {
      if (q?.query === 'result') return { operationId: q.operationId, result: { exitCode: 0, stdout: '', stderr: '' } };
      return { format: 'chronolog-tool/v1' };
    },
    submit: async ({ domain, operationId, updates }: { domain?: string; operationId?: string; updates: { input: { command: { stdin?: string; argv?: string[] } } }[] }) => {
      calls.push({ domain, operationId, updates });
      return {
        materialized: async () => ({ outcome: 'accepted' }),
      };
    },
    simulate: async ({ updates }: { updates: { input: { command: { argv: string[] } } }[] }) => {
      simCalls.push(updates);
      return {
        outcomes: [{ outcome: 'accepted' as const, result: { result: ran } }],
        states: { 'os/desktop': {} },
      };
    },
  };
  let ran = { exitCode: 0, stdout: 'const x = PRICE;\n', stderr: '' };
  const session = fakeSession as unknown as Parameters<typeof fsOp>[0];
  await assert.rejects(
    fsOp(session, { op: 'edit', path: '/src/a.mjs', oldText: '', newText: 'x', topic: 'os/desktop' }),
    { code: 'invalid_edit' },
  );
  const edited = await fsOp(session, {
    op: 'edit', path: '/src/a.mjs', oldText: 'PRICE', newText: "'$&'", topic: 'os/desktop', operationId: 'stable-edit-1',
  });
  assert.equal(edited.operationId, 'stable-edit-1');
  assert.equal(calls.at(-1)?.domain, 'app');
  assert.equal(calls.at(-1)?.operationId, 'stable-edit-1');
  assert.equal(calls.at(-1)?.updates[0].input.command.stdin, "const x = '$&';\n");

  await fsOp(session, { op: 'search', path: '/src', pattern: '-flag', topic: 'os/desktop' });
  const rgArgv = simCalls.at(-1)?.[0].input.command.argv ?? [];
  assert.equal(rgArgv.indexOf('--') + 1, rgArgv.indexOf('-flag'), 'rg must separate flags from pattern with --');
  // No match is an answer; a search that could not run is an error, and one that ran in part says so
  ran = { exitCode: 1, stdout: '', stderr: '' };
  assert.equal((await fsOp(session, { op: 'search', path: '/src', pattern: 'none', topic: 'os/desktop' })).stdout, '');
  ran = { exitCode: 2, stdout: '', stderr: 'rg: /src/gone: No such file or directory (os error 2)\n' };
  await assert.rejects(fsOp(session, { op: 'search', path: '/src/gone', pattern: 'x', topic: 'os/desktop' }), { code: 'search_failed', message: /No such file/u });
  ran = { exitCode: 2, stdout: '/src/a.mjs:1:x\n', stderr: 'rg: /src/b: unreadable\n' };
  const part = await fsOp(session, { op: 'search', path: '/src', pattern: 'x', topic: 'os/desktop' });
  assert.deepEqual([part.stdout, part.stderr], ['/src/a.mjs:1:x\n', 'rg: /src/b: unreadable']);
  // buildPreviewDocument supports href before rel on stylesheet <link>
  const doc = buildPreviewDocument('<html><head><link href="./a.css" rel="stylesheet"></head><body></body></html>', {
    assets: { 'a.css': 'body{color:red}' },
  });
  assert.match(doc, /<style data-vfs-href="\.\/a\.css">body\{color:red\}<\/style>/u);
});

test('Private encrypted page: /src read/write auto-seals convergent ContentReferences and builds & publishes in-log via pageDir="auto"', { timeout: 120_000 }, async (t) => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const groupId = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
  const epochKey = generateEpochKey();
  const genesis = await createLog(host, {
    creator: owner, creatorAccountId: 'private-src-owner',
    domains: [{
      domain: 'app',
      privacy: { content: { group: groupId } },
      isDefaultDomain: true,
      topics: ['vfs', 'os/dev', 'source', 'tendriller.releases'],
    }],
    initialGroups: [groupEpoch(groupId, epochKey)],
  });
  const app = await LogApplicationSession.open({
    genesis,
    identity: owner,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  });
  t.after(() => app.close());
  app.session.setGroupKey(groupId, epochKey);
  await app.sync();

  const std = await seedStandardModules(app.cas);
  const runConfig = { takesFrom: ['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*'], clockBehindMs: 86_400_000 };
  assert.equal((await app.session.bindTopic({ domain: 'app', topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: runConfig })).ok, true);
  assert.equal((await app.session.bindTopic({ domain: 'app', topic: 'source', module: std['chronolog/source'], exportName: 'sourceRepo', imports: std, config: runConfig })).ok, true);
  await app.sync();

  const shellWasmBytes = new Uint8Array(await readFile(resolve(ROOT, 'node_modules/@chronolog/wasm-os/artifacts/chronolog-shell.wasm')));
  const builderWasmBytes = new Uint8Array(await readFile(resolve(ROOT, 'node_modules/@chronolog/wasm-os-tools/artifacts/tendril-build.wasm')));
  await createOs(app, { name: 'dev', domain: 'app', drive: 'vfs', shellWasmBytes });
  await installSandboxBuilder(app, { topic: 'os/dev', domain: 'app', wasmBytes: builderWasmBytes });
  await installTendrillerSdkPackage(app, { topic: 'os/dev', domain: 'app' });

  // 1. Write source files directly into `/src` on the PRIVATE page (auto-sealed via convergent private ContentReferences!)
  await pageFsOp(app, {
    op: 'write',
    path: '/src/tendril.json',
    content: JSON.stringify({ format: 'tendriller-page/v1', entry: 'page.mjs', html: 'index.html' }, null, 2) + '\n',
    topic: 'os/dev',
    domain: 'app',
  });
  await pageFsOp(app, {
    op: 'write',
    path: '/src/index.html',
    content: '<!doctype html><html><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>\n',
    topic: 'os/dev',
    domain: 'app',
  });
  await pageFsOp(app, {
    op: 'write',
    path: '/src/page.mjs',
    content: 'export const secretBanner = "encrypted-src-v1";\n',
    topic: 'os/dev',
    domain: 'app',
  });

  // Verify the commit in `source` stores sealed `authored-content-v1` ContentReferences (NEVER plaintext public refs!)
  const summary = await app.query('source', { kind: 'summary' }) as SourceQueryAnswers['summary'];
  assert.equal(summary.commitCount, 3);
  const { commits } = await app.query('source', { kind: 'commits', shas: [summary.head] }) as SourceQueryAnswers['commits'];
  const treeHash = String(commits[0].treeRef).replace(/^cas:sha256-/u, '');
  assert.equal(await app.cas.get(treeHash, 'public'), null, 'private /src directories are not stored in public CAS');
  const list = await app.cas.get(treeHash, 'private');
  assert.ok(list);
  assert.equal((openContentList(treeHash, () => [list]).text as { profile?: string }).profile, 'chronolog-blob-v2', 'private /src directories are sealed');

  // 2. Edit `/src/page.mjs` in-place via `page_fs edit` (reads encrypted `/src`, edits, seals new commit!)
  await pageFsOp(app, {
    op: 'edit',
    path: '/src/page.mjs',
    oldText: 'encrypted-src-v1',
    newText: 'encrypted-src-v2',
    topic: 'os/dev',
    domain: 'app',
  });
  const readBack = await pageFsOp(app, { op: 'read', path: '/src/page.mjs', topic: 'os/dev', domain: 'app' });
  assert.match(readBack.content ?? '', /encrypted-src-v2/u);

  // Verify `createSourceRepo` can ALSO read the exact same private commits written from `/src`!
  const repo = createSourceRepo(fake<Parameters<typeof createSourceRepo>[0]>({
    content: app.content,
    query: (topic: string, input: unknown) => app.query(topic, input),
    extensions: { call: async (name: string, args?: readonly unknown[]) => (name === 'source.meta' ? { bound: true, privateLog: true } : name === 'source.tree' ? readSourceTreeText(app, String(args?.[1])) : null) },
  }));
  const repoRead = await repo.readAllFiles('main');
  const repoPage = repoRead.files.get('page.mjs');
  assert.ok(repoPage);
  assert.match(new TextDecoder().decode(repoPage.bytes), /encrypted-src-v2/u);

  // 3. Build directly from encrypted `/src` (`pageDir: 'auto'`, ephemeral `preview: true`) & publish sealed encrypted release!
  const { next: beforeBuild } = await app.history({ tail: true, limit: 1 });
  const built = await buildPageOnSandbox(app, {
    topic: 'os/dev',
    domain: 'app',
    pageDir: 'auto',
    preview: true,
    minify: true,
  });
  assert.equal(built.ok, true, JSON.stringify(built));
  assert.equal(built.pageDir, '/src');
  assert.deepEqual((await app.history({ cursor: beforeBuild })).commands, [], 'ephemeral preview build from encrypted /src commits zero facts');

  const pub = await publishSandboxBuild({
    request: async () => ({ ok: true }),
    session: app,
    built,
    branch: 'main',
    configuration: { applicationId: 'priv-src-app' },
  });
  assert.equal(pub.encrypted, true);
  const releases = readPrivateReleases(app);
  const opened = await openPrivateRelease(app, releases.default.branches.main.current);
  const openedPage = opened.files.find(f => f.path === 'page.mjs');
  assert.ok(openedPage);
  const builtPageJs = new TextDecoder().decode(openedPage.bytes);
  assert.match(builtPageJs, /encrypted-src-v2/u);
});
