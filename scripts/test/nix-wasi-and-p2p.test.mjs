import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { addNixOrWasiPackage, scaffoldNixWasiPackage, validateWasmBinary, sanitizeToolName } from '../../tools/cli/lib/nix-wasi.mjs';
import { branchExtensions, preparePublication } from '../../session/publication.mjs';
import { defaultRuntimeImportmap } from '../../session/sandbox-build.mjs';
import { buildPreviewDocument } from '../../docs/tutorial/shared/helpers/source-preview.mjs';
import { fetchRelease, releaseUrl } from '../../session/release-url.mjs';
import { captureForkSeed, seedForkLog } from '../../session/log-forks.mjs';
import { ownedTempDir } from './helpers/temp-dir.mjs';

test('scaffoldNixWasiPackage creates a complete Nix + Rust wasm32-wasip1 starter and validateWasmBinary enforces magic bytes', async () => {
  const dir = ownedTempDir('tendril-nix-wasi-');
  try {
    const res = await scaffoldNixWasiPackage(dir, { name: 'Hello Tool!' });
    assert.equal(res.name, 'hello-tool');
    assert.deepEqual(res.files.sort(), ['Cargo.toml', 'README.md', 'flake.nix', 'src/main.rs']);
    const flake = await readFile(join(dir, 'flake.nix'), 'utf8');
    assert.match(flake, /wasm32-wasip1/u);
    assert.match(flake, /hello-tool\.wasm/u);
    const mainRs = await readFile(join(dir, 'src/main.rs'), 'utf8');
    assert.match(mainRs, /hello-tool 0\.1\.0/u);

    const goodWasm = join(dir, 'ok.wasm');
    await writeFile(goodWasm, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    const checked = await validateWasmBinary(goodWasm);
    assert.equal(checked.size, 8);
    assert.match(checked.sha256, /^[0-9a-f]{64}$/u);

    const badWasm = join(dir, 'bad.wasm');
    await writeFile(badWasm, 'not wasm');
    await assert.rejects(() => validateWasmBinary(badWasm), /WASM_INVALID_BINARY|Not a valid WebAssembly binary/u);
    assert.equal(sanitizeToolName('  ___  '), '___');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('branchExtensions branches.publish enforces admin bind, verifies expectedTreeRoot, and publishes preview/main releases', async () => {
  const published = [];
  const uploaded = [];
  const request = async (path, init = {}) => {
    if (path === '/log/assets') {
      const files = init.body?.files ?? [];
      uploaded.push(...files.map(f => f.hash));
      return { uploaded: files.length, have: [] };
    }
    throw new Error(`Unexpected path: ${path}`);
  };
  let isAdmin = false;
  const fakeApp = {
    logId: 'a'.repeat(64),
    can: cap => isAdmin && cap === 'bind',
    publishRelease: async rel => { published.push(rel); return { ok: true }; },
    session: { authority: { latest: () => ({ registers: { releases: new Map(), branchPolicies: new Map(), routes: new Map() } }) } },
  };
  const /** @type {any} */ ext = branchExtensions(fakeApp, { request });
  const files = [
    { path: 'index.html', text: '<!doctype html><h1>Rebuilt Desktop</h1>' },
    { path: 'page.mjs', text: 'console.log("ok");' },
  ];

  // Non-admin refused
  await assert.rejects(
    () => ext.methods['branches.publish']({ branch: 'preview', files }),
    /Only a page administrator/u,
  );

  // Admin stages preview branch
  isAdmin = true;
  const /** @type {any} */ staged = await ext.methods['branches.publish']({ branch: 'preview', files });
  assert.equal(staged.branch, 'preview');
  assert.equal(staged.fileCount, 2);
  assert.equal(staged.previewPath, '~preview/');
  assert.equal(published.length, 1);
  assert.equal(published[0].branch, 'preview');
  assert.equal(published[0].treeRoot, staged.treeRoot);

  // Mismatched expectedTreeRoot refused before upload/release
  await assert.rejects(
    () => ext.methods['branches.publish']({ branch: 'main', files, expectedTreeRoot: 'cas:sha256-' + '0'.repeat(64) }),
    /does not match reviewed/u,
  );
  assert.equal(published.length, 1);

  // Exact reviewed expectedTreeRoot succeeds on main
  const expected = (await preparePublication(files.map(f => ({ path: f.path, bytes: new TextEncoder().encode(f.text) })))).treeRoot;
  assert.equal(expected, staged.treeRoot);
  const /** @type {any} */ live = await ext.methods['branches.publish']({ branch: 'main', files, expectedTreeRoot: staged.treeRoot });
  assert.equal(live.branch, 'main');
  assert.equal(live.previewPath, './');
  assert.equal(published.length, 2);
  assert.equal(published[1].branch, 'main');
  assert.equal(published[1].treeRoot, staged.treeRoot);
});

test('a page can import every kit module that runs in a browser', async () => {
  const { imports } = defaultRuntimeImportmap();
  const kitDir = resolve(import.meta.dirname, '../../docs/tutorial/shared');
  // The page build knows no other kit module: one missing here cannot be built into any page
  const notForPages = {
    'Node programs': ['cli-lifetime', 'local', 'native-page', 'participant-lifecycle', 'publish', 'helpers/agent-consumer', 'helpers/codex-rpc',
      'helpers/daemon-health', 'helpers/kit-content', 'helpers/native-jets', 'helpers/page-data', 'helpers/prepare-host', 'helpers/wasm-os-setup',
      'media/call-agent', 'media/inference-peer', 'media/provider-openai', 'observation/native'],
    'reducer code': ['helpers/connections'],
    'parts of another kit module': ['helpers/agent-asks-view', 'helpers/chess-lens', 'helpers/demand-session', 'helpers/demand-worker', 'helpers/excalidraw-lens', 'helpers/format-lens',
      'helpers/ipynb-lens', 'helpers/predictive-echo', 'helpers/proc-operation', 'helpers/shared-os-image', 'helpers/terminal-announcer',
      'helpers/terminal-focus', 'ui/public-starter-bar', 'ui/showcase'],
  };
  const known = new Set(Object.values(notForPages).flat()), missing = [];
  for (const folder of ['', 'helpers/', 'media/', 'observation/', 'ui/']) for (const name of await readdir(join(kitDir, folder))) {
    const module = `${folder}${name.replace(/\.mjs$/u, '')}`;
    if (!name.endsWith('.mjs') || module === 'index' || known.has(module)) continue;
    if (!Object.hasOwn(imports, `@tendriller/kit/${module}`)) missing.push(module);
  }
  assert.deepEqual(missing, [], 'Add these to SHARED_SDK_ENTRIES, or say above why no page needs them');
});

test('every Desktop browser bare specifier resolves in defaultRuntimeImportmap and buildPreviewDocument rewrites SDK origins', async () => {
  const { imports } = defaultRuntimeImportmap();
  const desktopDir = resolve(import.meta.dirname, '../../docs/tutorial/templates/desktop');
  const nodeOnly = new Set(['setup.mjs', 'build.mjs', 'agent.mjs']);
  const missing = [];
  for (const name of await readdir(desktopDir)) {
    if (!name.endsWith('.mjs') || nodeOnly.has(name)) continue;
    const src = await readFile(join(desktopDir, name), 'utf8');
    for (const match of src.matchAll(/(?:from\s+|import\s*\(\s*)["'](@(?:tendriller|chronolog)\/[^"']+)["']/gu)) {
      if (!Object.hasOwn(imports, match[1])) missing.push(`${name}: ${match[1]}`);
    }
  }
  assert.deepEqual(missing, [], `Unmapped Desktop bare specifiers in defaultRuntimeImportmap: ${missing.join(', ')}`);

  const doc = buildPreviewDocument(
    '<!doctype html><html><head><script type="importmap">{"imports":{"@tendriller/core":"/_tendril/sdk/core.mjs"}}</script></head><body><script type="module" src="./page.mjs"></script></body></html>',
    {
      assets: { 'page.mjs': 'import { x } from "/_tendril/sdk/core.mjs"; console.log(x);' },
      sdkOrigin: 'https://chronolog-os.tendriller.site',
    },
  );
  assert.match(doc, /"https:\/\/chronolog-os\.tendriller\.site\/_tendril\/sdk\/core\.mjs"/u);
  assert.match(doc, /from "https:\/\/chronolog-os\.tendriller\.site\/_tendril\/sdk\/core\.mjs"/u);
});

test('captureForkSeed and seedForkLog preserve interpreter: native for native-only domains', async () => {
  const nativeBinding = {
    domain: 'os',
    module: 'native:vfs/v1',
    exportName: 'default',
    imports: {},
    builtins: {},
    interpreter: 'native',
  };
  const fakeParent = {
    logId: 'b'.repeat(64),
    genesis: {
      domains: [
        { domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['wm'] },
        { domain: 'os', privacy: { content: 'public' }, isDefaultDomain: false, topics: ['vfs'] },
      ],
    },
    cas: { has: async () => false, get: async () => null },
    groupOfTopic: () => null,
    holdsGroup: () => true,
    topic: t => (t === 'vfs' ? { root: 'r1' } : undefined),
    session: {
      authority: { latest: () => ({ registers: { bindings: new Map([['vfs', nativeBinding]]) } }) },
      finality: () => ({ settledThroughMs: 0 }),
      getEngine: () => ({}),
    },
  };
  const /** @type {any} */ captured = await captureForkSeed(/** @type {any} */ (fakeParent), {
    starter: 'state',
    parentUrl: 'https://chronolog-os.tendriller.site/',
  });
  assert.equal(captured.publicBindings.vfs.interpreter, 'native');

  const boundBatches = [];
  const storeMap = new Map();
  const fakeStore = {
    get: async k => storeMap.get(k) ?? null,
    put: async (k, v) => { storeMap.set(k, v); },
    delete: async k => { storeMap.delete(k); },
  };
  const fakeChild = {
    logId: 'c'.repeat(64),
    genesis: fakeParent.genesis,
    cas: { putManyVerified: async () => {}, put: async () => '0'.repeat(64) },
    groupOfTopic: () => null,
    holdsGroup: () => true,
    session: {
      domainOfTopic: t => (t === 'vfs' ? 'os' : 'app'),
      bindTopics: async batch => {
        boundBatches.push(batch);
        return batch.map(() => ({ ok: true }));
      },
    },
  };
  await seedForkLog(/** @type {any} */ (fakeChild), fakeStore, captured, {
    contentImports: async () => ({ 'fork/seed': 'cas:sha256-' + '1'.repeat(64) }),
  });
  assert.equal(boundBatches.length, 1);
  assert.equal(boundBatches[0][0].topic, 'vfs');
  assert.equal(boundBatches[0][0].interpreter, 'native');

  // Legacy two-domain (`app` + `os`) parent forked into unified single-domain (`app`) child remaps `os` topics to `app`.
  const unifiedBatches = [];
  const unifiedStoreMap = new Map();
  const unifiedChild = {
    logId: 'd'.repeat(64),
    genesis: {
      domains: [{ domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['wm', 'vfs'] }],
    },
    cas: { putManyVerified: async () => {}, put: async () => '0'.repeat(64) },
    groupOfTopic: () => null,
    holdsGroup: () => true,
    session: {
      domainOfTopic: () => undefined,
      bindTopics: async batch => {
        unifiedBatches.push(batch);
        return batch.map(() => ({ ok: true }));
      },
    },
  };
  await seedForkLog(
    /** @type {any} */ (unifiedChild),
    { get: async k => unifiedStoreMap.get(k) ?? null, put: async (k, v) => { unifiedStoreMap.set(k, v); }, delete: async k => { unifiedStoreMap.delete(k); } },
    captured,
    { contentImports: async () => ({ 'fork/seed': 'cas:sha256-' + '1'.repeat(64) }) },
  );
  assert.equal(unifiedBatches.length, 1);
  assert.equal(unifiedBatches[0][0].domain, 'app');
  assert.equal(unifiedBatches[0][0].interpreter, 'native');
});

test('addNixOrWasiPackage validates .wasm, skips already-installed matching SHA-256, and honors force', async () => {
  const dir = ownedTempDir('tendril-pkg-add-');
  try {
    const wasmFile = join(dir, 'demo-tool.wasm');
    const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    await writeFile(wasmFile, wasmBytes);
    const { sha256 } = await validateWasmBinary(wasmFile);

    const installedCalls = [];
    const fakeInstall = async (_session, opts) => { installedCalls.push(opts); return { ok: true, installed: true, name: opts.name }; };
    const envWithTool = { packages: [{ name: 'demo-tool', sha256, ref: `cas:sha256-${sha256}` }] };
    const fakeSession = { query: async () => envWithTool };
    const fakeDiscover = async () => [{ topic: 'os/desktop' }];

    // 1. Matching SHA-256 already installed -> cached skip!
    const cached = await addNixOrWasiPackage(wasmFile, {
      session: fakeSession,
      pagePackageInstall: fakeInstall,
      discoverLogTools: fakeDiscover,
    });
    assert.equal(cached.cached, true);
    assert.equal(cached.alreadyInstalled, true);
    assert.equal(cached.sha256, sha256);
    assert.equal(installedCalls.length, 0);

    // 2. force: true bypasses cache and installs with provenance
    const forced = await addNixOrWasiPackage(wasmFile, {
      session: fakeSession,
      pagePackageInstall: fakeInstall,
      discoverLogTools: fakeDiscover,
      force: true,
    });
    assert.equal(forced.cached, false);
    assert.equal(forced.provenance.sha256, sha256);
    assert.equal(installedCalls.length, 1);
    assert.equal(installedCalls[0].name, 'demo-tool');
    assert.equal(installedCalls[0].wasmBase64, wasmBytes.toString('base64'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('fetchRelease reads an encrypted page\'s files from its opened release, and others over the network', async t => {
  const network = globalThis.fetch;
  t.after(() => { globalThis.fetch = network; delete globalThis.__TENDRIL_PRIVATE__; });
  const asked = [];
  globalThis.fetch = async url => { asked.push(String(url)); return new Response('"public"'); };
  assert.equal(await (await fetchRelease('./a.json', 'https://example.test/chunks/x.mjs')).json(), 'public');
  assert.deepEqual(asked, ['https://example.test/a.json']);
  globalThis.__TENDRIL_PRIVATE__ = { readAsset: async path => (path.replace('./', '') === 'a.json' ? new TextEncoder().encode('"private"') : null) };
  assert.equal(await (await fetchRelease('./a.json', 'https://example.test/x.mjs')).json(), 'private');
  assert.equal(asked.length, 1);
  assert.equal(await (await fetchRelease('./b.json', 'https://example.test/x.mjs')).json(), 'public');
});

test('releaseUrl works across root and split chunks', () => {
  assert.equal(releaseUrl('icon.png', 'https://example.test/page.mjs').href, 'https://example.test/icon.png');
  assert.equal(releaseUrl('./icon.png', 'https://example.test/chunks/chunk-ABC123.mjs').href, 'https://example.test/icon.png');
  assert.equal(releaseUrl('assets/app.wasm', 'https://example.test/sub/chunks/chunk-ABC123.mjs').href, 'https://example.test/sub/assets/app.wasm');
});
