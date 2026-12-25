import test from 'node:test';
import { fake } from './helpers/fake.mjs';
import assert from 'node:assert/strict';
import { branchExtensions, preparePublication } from '../../session/publication.mjs';
import { fetchRelease } from '../../session/release-url.mjs';
import { captureForkSeed, seedForkLog } from '../../session/log-forks.mjs';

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
    publishRelease: async rel => { published.push(rel); },
    session: { authority: { latest: () => ({ registers: { releases: new Map(), branchPolicies: new Map(), routes: new Map() } }) } },
  };
  const ext = branchExtensions(/** @type {typeof fake<Parameters<typeof branchExtensions>[0]>} */ (fake)(fakeApp), { request });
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
  const staged = await ext.methods['branches.publish']({ branch: 'preview', files });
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
  const live = await ext.methods['branches.publish']({ branch: 'main', files, expectedTreeRoot: staged.treeRoot });
  assert.equal(live.branch, 'main');
  assert.equal(live.previewPath, './');
  assert.equal(published.length, 2);
  assert.equal(published[1].branch, 'main');
  assert.equal(published[1].treeRoot, staged.treeRoot);
});

test('captureForkSeed and seedForkLog preserve interpreter: native for native-only domains', async () => {
  const nativeBinding = {
    domain: 'os',
    module: 'native:vfs/v1',
    exportName: 'default',
    imports: {},
    builtins: {},
    interpreter: 'native',
    topic: 'vfs', initialState: {}, interpreterRef: null, programHash: '0'.repeat(64), revision: 1,
  };
  const fakeParent = {
    logId: 'b'.repeat(64),
    genesis: {
      domains: [
        { domain: 'app', privacy: { content: /** @type {const} */ ('public') }, isDefaultDomain: true, topics: ['wm'] },
        { domain: 'os', privacy: { content: /** @type {const} */ ('public') }, isDefaultDomain: false, topics: ['vfs'] },
      ],
    },
    cas: { has: async () => false, get: async () => null },
    groupOfTopic: () => null,
    holdsGroup: () => true,
    topic: t => (t === 'vfs' ? { root: 'r1' } : undefined),
    session: {
      authority: { latest: () => ({ registers: { bindings: new Map([['vfs', nativeBinding]]) } }) },
      finality: () => ({ finalThroughMs: 0 }),
      getEngine: () => ({}),
    },
  };
  const captured = await captureForkSeed(/** @type {typeof fake<Parameters<typeof captureForkSeed>[0]>} */ (fake)(/** @type {any} */ (fakeParent)), {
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
    cas: { putManyVerified: async () => 0, put: async () => '0'.repeat(64) },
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
  await seedForkLog(/** @type {typeof fake<Parameters<typeof seedForkLog>[0]>} */ (fake)(fakeChild), fakeStore, captured, {
    contentImports: async () => ({ 'fork/seed': 'cas:sha256-' + '1'.repeat(64) }),
  });
  assert.equal(boundBatches.length, 1);
  assert.equal(boundBatches[0][0].topic, 'vfs');
  assert.equal(boundBatches[0][0].interpreter, 'native');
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
