import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { importWasmOsModule, resolveWasmArtifact } from '../lib/wasm-os-runtime.ts';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

test('in-log Oxc Wasm build works on BOTH public and encrypted private pages (including ephemeral preview)', async () => {
  const shellWasmBytes = new Uint8Array(await readFile(resolveWasmArtifact('chronolog-shell.wasm')));
  const builderWasmBytes = new Uint8Array(await readFile(resolveWasmArtifact('tendril-build.wasm')));
  const [
    { createLog, createLogIdentity, generateEpochKey, groupEpoch, LogApplicationSession, LogService },
    { MemoryBytesStore, seedStandardModules },
    { createOs },
    { buildPageOnSandbox, installSandboxBuilder, installTendrillerSdkPackage, packageEncryptedSandboxBuild, publishSandboxBuild },
    { readPrivateReleases, openPrivateRelease },
  ] = await Promise.all([
    import('@chronolog/peer-session'),
    import('@chronolog/peer-session/kernel'),
    importWasmOsModule('os.mjs'),
    import('@tendriller/core/sandbox-build'),
    import('@tendriller/core/private-publication'),
  ]);

  const sourceFiles = {
    'tendril.json': encoder.encode(JSON.stringify({
      format: 'tendriller-page/v1',
      name: 'private-sandbox-demo',
      entry: 'page.tsx',
      html: 'index.html',
    })),
    'index.html': encoder.encode('<!doctype html><html><head><title>{{title}}</title></head><body><div id="root">{{secretNote}}</div><script type="module" src="./page.mjs"></script></body></html>'),
    'helper.ts': encoder.encode('export function tag(x: string): string { return `[${x}]`; }\n'),
    'page.tsx': encoder.encode([
      "import { openBrowserOwner } from '@tendriller/core/browser-owner';",
      "import { tag } from './helper.ts';",
      'export const label: string = tag(typeof openBrowserOwner);',
      'export function mount() { return label; }',
    ].join('\n')),
    'domain.mjs': encoder.encode('export const definition = { id: "private-sandbox-demo" };\nexport function reduce(s) { return { ok: true, state: s ?? {} }; }\n'),
  };

  // 1. Encrypted private page log with private domain + Wasm OS sandbox
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const groupId = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
  const epochKey = generateEpochKey();
  const genesis = await createLog(host, {
    creator: owner, creatorAccountId: 'owner-private-build',
    settings: { '/': { readers: { group: groupId } } },
    initialGroups: [groupEpoch(groupId, epochKey)],
  });
  const app = await LogApplicationSession.open({
    genesis,
    identity: owner,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  });

  try {
    app.session.setGroupKey(groupId, epochKey);
    await app.sync();
    const std = await seedStandardModules(app.cas);
    await app.session.bindTopic({ topic: 'vfs', module: std['chronolog/vfs'], imports: std });
    await createOs(app, { name: 'dev', drive: 'vfs', shellWasmBytes });
    await installSandboxBuilder(app, { topic: 'os/dev', wasmBytes: builderWasmBytes });
    await installTendrillerSdkPackage(app, { topic: 'os/dev', baseUrl: '/_tendril/sdk' });

    const committed = async () => {
      const history = await app.history({ limit: 1000 });
      assert.equal(history.more, false, 'one page holds every command');
      return history.commands.length;
    };
    const countBefore = await committed();
    assert.ok(countBefore > 0, 'the setup above committed commands');

    // 2. Ephemeral in-log build (preview: true) inside the private page's own Chronolog
    const built = await buildPageOnSandbox(app, {
      topic: 'os/dev',
      pageDir: '/mnt/src',
      outDir: '/mnt/dist',
      preview: true,
      minify: true,
      lint: true,
      sourceFiles,
    });
    assert.equal(built.ok, true, `Expected build ok, got: ${JSON.stringify(built)}`);
    assert.equal(built.protocol, 'tendriller-page-build/v3-wasm');
    assert.equal(built.lint?.ok, true);
    assert.ok(built.treeRoot?.startsWith('cas:sha256-'));
    // Ephemeral preview commits ZERO facts to the private log!
    assert.equal(await committed(), countBefore, 'preview: true must commit zero facts');

    assert.ok(built.entries);
    const byPath = new Map(built.entries.map(e => [e.path, decoder.decode(e.bytes)]));
    assert.ok(byPath.get('page.mjs')?.includes('./helper.mjs'));
    assert.ok(byPath.get('page.mjs')?.includes('/_tendril/sdk/core-browser-owner.mjs'));
    assert.ok(!byPath.get('page.mjs')?.includes(': string'));

    // 3. Package as zero-esbuild two-layer encrypted release
    const packaged = await packageEncryptedSandboxBuild(built, {
      configuration: { applicationId: 'app-priv-1', page_url: 'https://priv.example/', params: { secretNote: 'top-secret' } },
      params: { title: 'Private Workspace', secretNote: 'top-secret' },
      pageName: 'Private Workspace',
      rawHtml: decoder.decode(sourceFiles['index.html']),
      entry: 'page.tsx',
    });

    // Public boot shell has ZERO app code, ZERO secret params, and points Worker directly at /_tendril/sdk/
    const pubConfig = JSON.parse(decoder.decode(packaged.publicFiles.get('configuration.json')));
    assert.equal(pubConfig.privateApp, true);
    assert.equal('params' in pubConfig, false);
    const pubWorker = decoder.decode(packaged.publicFiles.get('worker.mjs'));
    assert.ok(pubWorker.includes('/_tendril/sdk/kit-page-worker.mjs'));
    const pubHtml = decoder.decode(packaged.publicFiles.get('index.html'));
    assert.ok(!pubHtml.includes('top-secret'));
    assert.ok(!pubHtml.includes('Private Workspace'));

    // Encrypted layer has interpolated app.html + auto-registering app.mjs + compiled TSX modules
    const encMap = new Map(packaged.encryptedFiles.map(f => [f.path, decoder.decode(f.bytes)]));
    assert.ok(encMap.get('app.html')?.includes('top-secret'));
    assert.ok(encMap.get('app.html')?.includes('Private Workspace'));
    assert.ok(encMap.get('app.mjs')?.includes('registerDefinition'));
    assert.ok(encMap.get('app.mjs')?.includes('./page.mjs'));
    assert.equal(packaged.receipt.engine, 'tendril-build.wasm');

    // 4. Publish sealed encrypted release straight into the private page's `tendriller.releases` topic
    const uploadedPublic: { path: string; method?: string }[] = [];
    const pubResult = await publishSandboxBuild({
      request: async (path, init) => { uploadedPublic.push({ path, method: init?.method }); return { ok: true }; },
      session: app,
      built,
      branch: 'main',
      configuration: { applicationId: 'app-priv-1' },
      params: { title: 'Private Workspace', secretNote: 'top-secret' },
      pageName: 'Private Workspace',
    });
    assert.equal(pubResult.encrypted, true);
    assert.ok(pubResult.treeRoot.startsWith('tree:sha256-'));

    const releases = readPrivateReleases(app);
    assert.ok(releases.default?.branches?.main?.current?.treeRoot === pubResult.treeRoot);
    const opened = await openPrivateRelease(app, releases.default.branches.main.current);
    const openedPaths = new Set(opened.files.map(f => f.path));
    assert.ok(openedPaths.has('app.mjs'));
    assert.ok(openedPaths.has('app.html'));
    assert.ok(openedPaths.has('page.mjs'));
    assert.ok(openedPaths.has('helper.mjs'));
    assert.ok(openedPaths.has('tendriller-build.json'));
  } finally {
    await app.close();
  }
});

test('private /src read, write-through edit, and in-log auto rebuild work end-to-end with zero sourceFiles staging', async () => {
  const shellWasmBytes = new Uint8Array(await readFile(resolveWasmArtifact('chronolog-shell.wasm')));
  const builderWasmBytes = new Uint8Array(await readFile(resolveWasmArtifact('tendril-build.wasm')));
  const [
    { createLog, createLogIdentity, generateEpochKey, groupEpoch, LogApplicationSession, LogService },
    { MemoryBytesStore, seedStandardModules },
    { createOs },
    { buildPageOnSandbox, installSandboxBuilder, installTendrillerSdkPackage, publishSandboxBuild },
    { readPrivateReleases, openPrivateRelease },
    { createSourceRepo },
    { pageFsOp },
  ] = await Promise.all([
    import('@chronolog/peer-session'),
    import('@chronolog/peer-session/kernel'),
    importWasmOsModule('os.mjs'),
    import('@tendriller/core/sandbox-build'),
    import('@tendriller/core/private-publication'),
    import('@tendriller/core/source'),
    import('@tendriller/core/tool-discovery'),
  ]);

  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const groupId = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
  const epochKey = generateEpochKey();
  const genesis = await createLog(host, {
    creator: owner, creatorAccountId: 'owner-private-src',
    settings: { '/': { readers: { group: groupId } } },
    initialGroups: [groupEpoch(groupId, epochKey)],
  });
  const app = await LogApplicationSession.open({
    genesis,
    identity: owner,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  });

  try {
    app.session.setGroupKey(groupId, epochKey);
    await app.sync();
    const std = await seedStandardModules(app.cas);
    const osConfig = { takesFrom: ['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*'], clockBehindMs: 86_400_000 };
    await app.session.bindTopic({ topic: 'source', module: std['chronolog/source'], exportName: 'sourceRepo', imports: std, config: osConfig });
    await app.session.bindTopic({ topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: osConfig });
    await createOs(app, { name: 'dev', drive: 'vfs', writes: ['source', 'db', 'procs'], shellWasmBytes });
    await installSandboxBuilder(app, { topic: 'os/dev', wasmBytes: builderWasmBytes });
    await installTendrillerSdkPackage(app, { topic: 'os/dev', baseUrl: '/_tendril/sdk' });

    // 1. Seed initial private source commit via createSourceRepo (sealed private content).
    const { putSourceObjects } = await import('../../../session/log-source.ts');
    const { readSourceTreeText } = await import('../../../contract/source.ts');
    const ownerWithExtensions = Object.assign(app, { extensions: {
      async call(name: string, args: unknown[] = []) {
        if (name === 'source.meta') return { log: true, privateLog: true, bound: true, domain: 'app', topic: 'source', defaultBranch: 'main' };
        if (name === 'source.put') {
          const rest = args as unknown as (Parameters<typeof putSourceObjects> extends [unknown, ...infer Rest] ? Rest : never);
          return putSourceObjects(app, ...rest);
        }
        if (name === 'source.tree') return readSourceTreeText(app, String(args[1]));
        throw new Error(`Unexpected extension call: ${name}`);
      },
    } });
    // Deliberately the raw session, whose key is bytes where the repo types hex.
    const repo = createSourceRepo(ownerWithExtensions as unknown as Parameters<typeof createSourceRepo>[0]);
    await repo.commit({
      ref: 'refs/heads/main',
      message: 'Initial private source',
      operationId: 'seed-private-src-1',
      files: {
        'tendril.json': encoder.encode(JSON.stringify({ format: 'tendriller-page/v1', name: 'priv-src', entry: 'page.tsx', html: 'index.html' })),
        'index.html': encoder.encode('<!doctype html><html><head><title>PrivSrc</title></head><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>'),
        'page.tsx': encoder.encode("export const banner: string = 'hello-v1';\nexport function mount() { return banner; }\n"),
        'domain.mjs': encoder.encode('export const definition = { id: "priv-src" };\nexport function reduce(s) { return { ok: true, state: s ?? {} }; }\n'),
      },
    });

    // 2. Read decrypted `/src/page.tsx` seamlessly inside the private OS.
    const readRes = await pageFsOp(app, { op: 'read', path: '/src/page.tsx', topic: 'os/dev',  });
    assert.ok(readRes.content?.includes('hello-v1'), `Expected decrypted /src/page.tsx, got: ${readRes.content}`);

    // 3. Edit `/src/page.tsx` directly through `/src` inside the private OS -> seals & commits to private `source`.
    const editRes = await pageFsOp(app, {
      op: 'edit',
      path: '/src/page.tsx',
      oldText: 'hello-v1',
      newText: 'hello-v2-from-private-os',
      topic: 'os/dev',
      operationId: 'edit-private-src-1',
    });
    assert.equal(editRes.ok, true);

    // 4. Verify `chronolog/source` received an encrypted private-content commit with the updated file.
    const { files: afterFiles } = await repo.readAllFiles('refs/heads/main');
    assert.ok(decoder.decode(afterFiles.get('page.tsx')?.bytes).includes('hello-v2-from-private-os'));
    const summary = (await app.query('source', { kind: 'summary' })) as { head: string };
    const commitsRes = (await app.query('source', { kind: 'commits', shas: [summary.head] })) as { commits?: { treeRef?: string }[] };
    const root = String(commitsRes?.commits?.[0]?.treeRef).replace(/^cas:sha256-/u, '');
    const { openContentList } = await import('@chronolog/peer-session/kernel');
    const node = await app.cas.get(root, 'private');
    assert.ok(node, 'the directory list is stored in the private CAS partition');
    const listed = openContentList(root, () => [node]).text as { profile?: string; visibility?: string };
    assert.ok(
      listed.profile === 'authored-content-v1'
      || listed.visibility === 'private',
      `Expected a private directory, got: ${JSON.stringify(listed)}`,
    );

    // 5. Build directly from `/src` (pageDir: 'auto', ZERO `sourceFiles` staging!) on an ephemeral branch.
    const committed = async () => {
      const history = await app.history({ limit: 1000 });
      assert.equal(history.more, false, 'one page holds every command');
      return history.commands.length;
    };
    const countBeforeBuild = await committed();
    assert.ok(countBeforeBuild > 0, 'the setup above committed commands');
    const built = await buildPageOnSandbox(app, {
      topic: 'os/dev',
      pageDir: 'auto',
      outDir: '/mnt/dist',
      preview: true,
      minify: true,
      lint: true,
    });
    assert.equal(built.ok, true, `Expected /src auto build ok, got: ${JSON.stringify(built)}`);
    assert.equal(await committed(), countBeforeBuild, 'preview: true build must commit zero facts');
    assert.ok(built.entries);
    const builtPage = decoder.decode(built.entries.find(e => e.path === 'page.mjs')?.bytes ?? new Uint8Array());
    assert.ok(builtPage.includes('hello-v2-from-private-os'), `Built page.mjs should reflect live /src edit: ${builtPage}`);

    // 6. Publish sealed encrypted release and verify decrypted bundle serves the live `/src` edit.
    Reflect.deleteProperty(app, 'extensions');
    const pub = await publishSandboxBuild({
      request: async () => ({ ok: true }),
      session: app,
      built,
      branch: 'main',
      configuration: { applicationId: 'app-priv-src-1' },
    });
    assert.equal(pub.encrypted, true);
    const opened = await openPrivateRelease(app, readPrivateReleases(app).default.branches.main.current);
    const openedPage = decoder.decode(opened.files.find(f => f.path === 'page.mjs')?.bytes ?? new Uint8Array());
    assert.ok(openedPage.includes('hello-v2-from-private-os'));
  } finally {
    await app.close();
  }
});

test('an in-log build compiles a domain.ts its page never imports, so the private release registers the page’s definition', async () => {
  const shellWasmBytes = new Uint8Array(await readFile(resolveWasmArtifact('chronolog-shell.wasm')));
  const builderWasmBytes = new Uint8Array(await readFile(resolveWasmArtifact('tendril-build.wasm')));
  const [
    { createLog, createLogIdentity, generateEpochKey, groupEpoch, LogApplicationSession, LogService },
    { MemoryBytesStore, seedStandardModules },
    { createOs },
    { buildPageOnSandbox, installSandboxBuilder, installTendrillerSdkPackage, packageEncryptedSandboxBuild },
  ] = await Promise.all([
    import('@chronolog/peer-session'),
    import('@chronolog/peer-session/kernel'),
    importWasmOsModule('os.mjs'),
    import('@tendriller/core/sandbox-build'),
  ]);
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const groupId = 'c'.repeat(64);
  const epochKey = generateEpochKey();
  const genesis = await createLog(host, {
    creator: owner, creatorAccountId: 'owner-domain-build',
    settings: { '/': { readers: { group: groupId } } },
    initialGroups: [groupEpoch(groupId, epochKey)],
  });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  try {
    app.session.setGroupKey(groupId, epochKey);
    await app.sync();
    const std = await seedStandardModules(app.cas);
    await app.session.bindTopic({ topic: 'vfs', module: std['chronolog/vfs'], imports: std });
    await createOs(app, { name: 'dev', drive: 'vfs', shellWasmBytes });
    await installSandboxBuilder(app, { topic: 'os/dev', wasmBytes: builderWasmBytes });
    await installTendrillerSdkPackage(app, { topic: 'os/dev', baseUrl: '/_tendril/sdk' });
    const built = await buildPageOnSandbox(app, {
      topic: 'os/dev', pageDir: '/mnt/src', outDir: '/mnt/dist', preview: true, minify: true, lint: true,
      sourceFiles: {
        'tendril.json': encoder.encode(JSON.stringify({ format: 'tendriller-page/v1', name: 'notes-like', entry: 'page.ts', html: 'index.html' })),
        'index.html': encoder.encode('<!doctype html><html><body><script type="module" src="./page.mjs"></script></body></html>'),
        'page.ts': encoder.encode('export function mount(): number { return 1; }\n'),
        // Only the Worker imports this, and the page names no Worker
        'domain.ts': encoder.encode('export const definition: { id: string } = { id: "notes-like" };\n'),
      },
    });
    assert.equal(built.ok, true, `Expected build ok, got: ${JSON.stringify(built)}`);
    const packaged = await packageEncryptedSandboxBuild(built, { configuration: { applicationId: 'app' }, params: {}, pageName: 'x', entry: 'page.ts' });
    const files = new Map(packaged.encryptedFiles.map(f => [f.path, decoder.decode(f.bytes)]));
    assert.match(files.get('domain.mjs') ?? '', /notes-like/u);
    assert.match(files.get('app.mjs') ?? '', /registerDefinition\(__domain\.definition\)/u);
  } finally {
    await app.close();
  }
});
