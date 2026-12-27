import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createBytesStoreCasMirrorStore, createCasMirrorClient, createCasMirrorHandler } from '@chronolog/peer-session/mirror';
import { buildPureRuntimePage, createWasmPageExecutor, servedRuntime, type BuildClaim } from '../lib/runtime-bundle.ts';

test('the claims of two builders and an independently reviewed tree restore an Oxc page without recompiling', async (t) => {
  const store = createBytesStoreCasMirrorStore(new MemoryBytesStore());
  const handler = createCasMirrorHandler({ store, allowWrites: true });
  const mirror = createCasMirrorClient('https://mirror.example', { fetch: (url, init) => handler(new Request(url, init)) });
  const wasm = createWasmPageExecutor();
  t.after(() => wasm.close());
  const job = {
    wasm,
    runtime: await servedRuntime(),
    configuration: { applicationId: 'public' },
    files: new Map<string, Buffer>([
      ['page/index.html', Buffer.from('<html><head></head><body></body></html>')],
      ['page/page.mjs', Buffer.from('document.title="Hello"')],
      ['page/domain.mjs', Buffer.from('export const definition = {};')],
    ]),
  };
  const trustedSigners = ['a'.repeat(64), 'b'.repeat(64)] as const;
  // What the page's `$builders` holds: each claim with its author
  const claims: (BuildClaim & { signer: string; kind: string })[] = [];
  const claimAs = (signer: string) => async ({ drvRef, outputRef, runtime }: BuildClaim) => { claims.push({ signer, kind: 'build', drvRef, outputRef, runtime }); };
  const policy = (extra = {}) => ({ claims: [...claims], threshold: 2, trustedSigners: [...trustedSigners], requireAudit: false, ...extra });
  const options = { mirror, readPolicy: async () => policy() };
  const one = await buildPureRuntimePage(job, { ...options, claim: claimAs(trustedSigners[0]) });
  assert.equal(one.cacheHit, false);
  const review = { ...options, expectedTreeRoot: one.treeRoot };
  const missing = { ...job, wasm: { compiler: wasm.compiler, build: () => { throw Error('rebuild'); } } };
  await assert.rejects(buildPureRuntimePage(missing, review), /rebuild/, 'one builder is no quorum');
  await claimAs(trustedSigners[0])(claims[0]!);
  await assert.rejects(buildPureRuntimePage(missing, review), /rebuild/, 'nor is one who says it twice');
  await claimAs('c'.repeat(64))(claims[0]!);
  await assert.rejects(buildPureRuntimePage(missing, review), /rebuild/, 'nor with somebody the page does not trust');
  await claimAs(trustedSigners[1])({ ...claims[0]!, outputRef: one.drvRef });
  await assert.rejects(buildPureRuntimePage(missing, review), /rebuild/, 'nor with one who got something else');
  const two = await buildPureRuntimePage(job, { ...review, claim: claimAs(trustedSigners[1]) });
  assert.equal(one.drvRef, two.drvRef);
  const hit = await buildPureRuntimePage(missing, review);
  assert.equal(hit.cacheHit, true);
  assert.equal(hit.treeRoot, one.treeRoot);
  for (const [name, bytes] of one.built) assert.deepEqual(Buffer.from(hit.built.get(name)!), Buffer.from(bytes));
  let policyReads = 0;
  await assert.rejects(buildPureRuntimePage(missing, {
    ...review,
    readPolicy: async () => policy({ disputedDerivations: ++policyReads === 1 ? [] : [one.drvRef] }),
  }), /rebuild/);
  assert.equal(policyReads, 2, 'a dispute arriving during restore forces an independent build');
  const different = { ...missing, configuration: { applicationId: 'another' } };
  await assert.rejects(buildPureRuntimePage(different, review), /rebuild/);
  let reads = 0;
  await assert.rejects(buildPureRuntimePage(missing, {
    ...review,
    readPolicy: async () => policy(++reads === 1 ? {} : { trustedSigners: trustedSigners.slice(1) }),
  }), /rebuild/);
  await assert.rejects(buildPureRuntimePage(missing, {
    ...review,
    readPolicy: async () => policy({ requireAudit: true }),
  }), /rebuild/);
});
