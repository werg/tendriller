import assert from 'node:assert/strict';
import test from 'node:test';
import { createLogIdentity, importSigningPrivateKey } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createBytesStoreCasMirrorStore, createCasMirrorClient, createCasMirrorHandler } from '@chronolog/peer-session/mirror';
import { buildPureRuntimePage, createWasmPageExecutor, servedRuntime } from '../lib/runtime-bundle.mjs';

test('two public builder signatures and an independently reviewed tree restore an Oxc page without recompiling', async t => {
  const store = createBytesStoreCasMirrorStore(new MemoryBytesStore());
  const handler = createCasMirrorHandler({ store, allowWrites: true });
  const mirror = createCasMirrorClient('https://mirror.example', { fetch: (url, init) => handler(new Request(url, init)) });
  const wasm = createWasmPageExecutor();
  t.after(() => wasm.close());
  const job = {
    wasm, runtime: await servedRuntime(), configuration: { applicationId: 'public' },
    files: new Map([['page/index.html', Buffer.from('<html><head></head><body></body></html>')],
      ['page/page.mjs', Buffer.from('document.title="Hello"')], ['page/domain.mjs', Buffer.from('export const definition = {};')]]),
  };
  const builders = await Promise.all([createLogIdentity(), createLogIdentity()].map(async id => ({
    publicKey: id.publicKeyHex, privateKey: await importSigningPrivateKey(id.signingSeed, false),
  })));
  const trustedSigners = builders.map(id => id.publicKey);
  const options = /** @type {any} */ ({ mirror, readPolicy: async () => ({ threshold: 2, trustedSigners, requireAudit: false }) });
  const one = await buildPureRuntimePage(/** @type {any} */ (job), { ...options, signer: builders[0] });
  assert.equal(one.cacheHit, false);
  const review = { ...options, expectedTreeRoot: one.treeRoot };
  const missing = { ...job, wasm: { compiler: wasm.compiler, build: () => { throw Error('rebuild'); } } };
  await assert.rejects(buildPureRuntimePage(/** @type {any} */ (missing), review), /rebuild/);
  const two = await buildPureRuntimePage(/** @type {any} */ (job), { ...review, signer: builders[1] });
  assert.equal(one.drvRef, two.drvRef);
  const hit = await buildPureRuntimePage(/** @type {any} */ (missing), review);
  assert.equal(hit.cacheHit, true);
  assert.equal(hit.treeRoot, one.treeRoot);
  for (const [name, bytes] of one.built) assert.deepEqual(Buffer.from(hit.built.get(name)), Buffer.from(bytes));
  let policyReads = 0;
  await assert.rejects(buildPureRuntimePage(/** @type {any} */ (missing), { ...review, readPolicy: async () => ({
    threshold: 2, trustedSigners, disputedDerivations: ++policyReads === 1 ? [] : [one.drvRef],
  }) }), /rebuild/);
  assert.equal(policyReads, 2, 'a dispute arriving during restore forces an independent build');
  const different = { ...missing, configuration: { applicationId: 'another' } };
  await assert.rejects(buildPureRuntimePage(/** @type {any} */ (different), review), /rebuild/);
  let reads = 0;
  await assert.rejects(buildPureRuntimePage(/** @type {any} */ (missing), { ...review, readPolicy: async () => ({
    threshold: 2, trustedSigners: ++reads === 1 ? trustedSigners : trustedSigners.slice(1),
  }) }), /rebuild/);
  await assert.rejects(buildPureRuntimePage(/** @type {any} */ (missing), { ...review,
    readPolicy: async () => ({ threshold: 2, trustedSigners, requireAudit: true }) }), /rebuild/);
});
