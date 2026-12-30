import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uploadReleaseAssets } from '../../../session/publication.ts';
import { RESOURCE_LIMITS } from '../../../contract/limits.ts';
import { carrying } from '../../../scripts/test/helpers/present.ts';

test('the served SDK is read back from its tree, and a changed one is not', async () => {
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
