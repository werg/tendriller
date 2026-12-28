import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBuildTool } from '../lib/sandbox-build.ts';
import { uploadReleaseAssets } from '../../../session/publication.ts';
import { RESOURCE_LIMITS } from '../../../contract/limits.ts';
import { handleMcpBuildTool } from '../lib/mcp-build-handlers.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';
import { carrying } from '../../../scripts/test/helpers/present.ts';

const commitSha = 'a'.repeat(40), treeRoot = 'cas:sha256-' + 'b'.repeat(64);
const args = { branch: 'review', commitSha, treeRoot };
function fixture() {
  const calls: unknown[][] = [];
  const files = new Map([['index.html', { mode: '100644', bytes: Buffer.from('hello') }]]);
  return {
    calls, files, source: { assertPublicSourceSafe() {} },
    repo: { isPrivateLog: async () => false as boolean, branches: async () => ({ defaultBranch: 'stable' }),
      readAllFiles: async (ref?: string) => { calls.push(['read', ref]); return { commit: { sha: commitSha }, files }; } },
    context: { host: { request: async () => {} }, page: { pageUrl: 'https://demo.example/' } },
    session: { publishRelease: async (release: { branch: string; treeRoot: string }) => calls.push(['sign', release.branch, release.treeRoot]) },
    publication: {
      async preparePublication(items: readonly { path: string; bytes: Uint8Array }[]) {
        assert.deepEqual(items, [{ path: 'index.html', bytes: Buffer.from('hello') }]);
        return { treeRoot, files: [{ path: 'index.html', size: 5 }], assets: [] };
      },
      async uploadReleaseAssets() { calls.push(['upload']); return 1; },
      releaseFileRecord: () => ({}),
    },
  };
}

test('static page build never loads the SDK or signs, preview pins the exact commit and output', async () => {
  const state = fixture();
  const receipt = carrying(await runBuildTool('page_build', { ref: 'feature' }, fake(state)), 'bytes', 'published');
  assert.equal(receipt.published, false);
  assert.equal(receipt.bytes, 5);
  assert.equal(receipt.treeRoot, treeRoot);
  assert.deepEqual(state.calls, [['read', 'feature']]);
  const preview = carrying(await runBuildTool('page_preview', args, fake(state)), 'url');
  assert.equal(preview.url, 'https://demo.example/~review/');
  assert.deepEqual(state.calls.slice(1), [['read', commitSha], ['upload'], ['sign', 'review', treeRoot]]);
});

test('private or indeterminate visibility, default branches and malformed pins fail before reading source', async () => {
  for (const privacy of [true, null, undefined]) {
    const state = fixture();
    await assert.rejects(runBuildTool('page_build', {}, fake({ ...state, repo: { ...state.repo, isPrivateLog: async () => privacy as boolean } })), { code: 'private_source' });
    assert.deepEqual(state.calls, []);
  }
  for (const override of [{ branch: 'main' }, { branch: 'stable' }, { branch: '../' }, { commitSha: 'head' }, { treeRoot: '' }]) {
    const state = fixture();
    await assert.rejects(runBuildTool('page_preview', { ...args, ...override }, fake(state)));
    assert.deepEqual(state.calls, []);
  }
});

test('refuse an output mismatch, reserved path, custom hook or cancellation before upload', async () => {
  const state = fixture();
  await assert.rejects(runBuildTool('page_preview', { ...args, treeRoot: 'cas:sha256-' + '0'.repeat(64) }, fake(state)),
    { code: 'preview_tree_mismatch' });
  for (const path of ['build.mjs', 'publish.mjs', 'instance.json', '_tendril/path']) {
    state.files.set(path, { mode: '100644', bytes: Buffer.from('throw Error()') });
    await assert.rejects(runBuildTool('page_preview', args, fake(state)));
    state.files.delete(path);
  }
  await assert.rejects(runBuildTool('page_preview', args, fake({ ...state, signal: AbortSignal.abort() })));
  assert.equal(state.calls.every(([kind]) => kind === 'read'), true);
});

test('default public MCP build uses served SDK imports and records a replayable map', async () => {
  const [{ readRuntimeBundle, servedRuntime }, { ContentAddressedStore, MemoryBytesStore }, { putTreeDag }] = await Promise.all([
    import('../lib/runtime-bundle.ts'), import('@chronolog/peer-session/log-service'), import('@chronolog/peer-session/kernel'),
  ]);
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const runtime = await servedRuntime();
  const { ref } = await putTreeDag(cas, Object.fromEntries(runtime.files), 'public');
  assert.equal(ref, runtime.treeRoot);
  const reloaded = carrying(await readRuntimeBundle(cas, ref), 'served', 'imports');
  assert.equal(reloaded.served, true);
  assert.equal(reloaded.imports['@tendriller/kit'], '/_tendril/sdk/kit.mjs');
  const changed = await putTreeDag(cas, { 'importmap.json': Buffer.from('{"imports":{}}') }, 'public');
  await assert.rejects(readRuntimeBundle(cas, changed.ref), { code: 'runtime_tree_mismatch' });
});

test('an attached page with an OS bound builds a ref in its log; one without takes the isolated toolchain', async () => {
  // The in-log build reads the ref from the log's (empty) source; the other asks for a build context.
  const call = (topics: Record<string, { module: string }>) => handleMcpBuildTool({ name: 'page_build', args: { page: 'demo', ref: 'feature' }, session: fake({
    identity: { publicKey: 'aa' }, content: { get: async () => null }, query: async () => null,
    extensions: { call: async (name: string) => name === 'log.bindings' ? { topics } : { log: true, privateLog: false } },
  }), pages: fake({ buildContext: async () => { throw Error('BUILT_ISOLATED'); } }) });
  await assert.rejects(call({ 'os/commons': { module: 'm' } }), /No source commit at feature/);
  await assert.rejects(call({ notes: { module: 'm' } }), /BUILT_ISOLATED/);
});

test('a release file past the host’s limit is named before anything is sent', async () => {
  const sent: unknown[] = [];
  const size = RESOURCE_LIMITS.file_bytes + 1;
  await assert.rejects(uploadReleaseAssets(async (_path, init) => {
    sent.push(init?.body);
    return { missing: ['a'.repeat(64)] };
  }, [{ path: 'worker.mjs', hash: 'a'.repeat(64), size, type: 'text/javascript' }], [{ hash: 'a'.repeat(64), bytes: '' }]),
  { code: 'release_assets_too_large', message: /^worker\.mjs is 8388609 bytes/u });
  // Only the question which files the host lacks
  assert.deepEqual(sent, [{ have: ['a'.repeat(64)] }]);
});
