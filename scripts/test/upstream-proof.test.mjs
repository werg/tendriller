import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchUpstreamDescriptor, normalizeUpstreamSpec, inspectUpstream, applyFastForwardUpgrade } from '../../session/upstream.mjs';
import { assertUpstreamApplicable } from '../../session/upstream-proof.mjs';
import { upstreamProofWorld } from './helpers/upstream-proof-world.mjs';
const json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });

test('upstream release authority requires original replay and binds every published file and source root', async t => {
  const w = await upstreamProofWorld(t), spec = normalizeUpstreamSpec(w.spec);
  const remote = await fetchUpstreamDescriptor(spec, { fetcher: async () => json(w.descriptor) });
  assert.equal(remote.verified, true);
  assert.equal(remote.treeRoot, w.descriptor.treeRoot);
  assert.equal(remote.signer, w.session.identity.publicKey);
  assert.ok(Object.isFrozen(remote.files[0]));
  await assert.rejects(() => fetchUpstreamDescriptor(normalizeUpstreamSpec({ ...w.spec, logId: null }), { fetcher: async () => json(w.descriptor) }), { code: 'UPSTREAM_SOURCE_PIN_REQUIRED' });
  for (const change of [ { treeRoot: `cas:sha256-${'a'.repeat(64)}` }, { files: [{ ...w.descriptor.files[0], hash: 'b'.repeat(64) }] }, { branch: 'other' } ]) {
    await assert.rejects(() => fetchUpstreamDescriptor(spec, { fetcher: async () => json({ ...w.descriptor, ...change }) }), { code: 'UPSTREAM_RELEASE_MISMATCH' });
  }
  const unrelated = await upstreamProofWorld(t);
  await assert.rejects(() => fetchUpstreamDescriptor(spec, { fetcher: async () => json({ ...w.descriptor,
    witness: undefined, publicationOp: unrelated.descriptor.witness.operations[0], genesis: w.descriptor.witness.genesis }) }), { code: 'UPSTREAM_HISTORY_REQUIRED' });
  await assert.rejects(() => fetchUpstreamDescriptor(spec, { fetcher: async () => json({ ...w.descriptor,
    witness: { ...w.descriptor.witness, operations: [] } }) }), { code: 'UPSTREAM_RELEASE_MISSING' });
  await assert.rejects(() => fetchUpstreamDescriptor(spec, { fetcher: async () => json({ ...w.descriptor,
    witness: { ...unrelated.descriptor.witness } }) }), { code: 'UPSTREAM_LOG_ID_MISMATCH' });
  await assert.rejects(() => assertUpstreamApplicable(null, spec, { ...remote }), { code: 'UPSTREAM_VERIFICATION_REQUIRED' });
  const downgrade = normalizeUpstreamSpec({ ...w.spec, baseReleaseRev: 2 });
  await assert.rejects(() => inspectUpstream(null, { upstream: downgrade, fetcher: async () => json(w.descriptor) }), { code: 'UPSTREAM_DOWNGRADE_REFUSED' });
  const blocked = await inspectUpstream({ topic: async name => name === '$reducers' ? { runtime: { js: 'another-runtime' } } : null },
    { upstream: spec, fetcher: async () => json(w.descriptor) });
  assert.equal(blocked.blockedReason, 'runtime_incompatible');
});

for (const privateLog of [false, true]) test(`known later source evidence blocks an old publication (private target=${privateLog})`, async t => {
  const source = await upstreamProofWorld(t), target = await upstreamProofWorld(t, { privateLog }), spec = normalizeUpstreamSpec(source.spec);
  const older = await fetchUpstreamDescriptor(spec, { fetcher: async () => json(source.descriptor) });
  const next = await source.publish('<!doctype html><title>New current source</title>');
  const newer = await fetchUpstreamDescriptor(spec, { fetcher: async () => json(next.descriptor) });
  await assertUpstreamApplicable(target.session, spec, newer);
  await assert.rejects(() => assertUpstreamApplicable(target.session, spec, older), { code: 'UPSTREAM_KNOWLEDGE_CHANGED' });
  await assertUpstreamApplicable(target.session, spec, newer);
});

test('HTTP claims and caller-created inspection objects cannot authorize publishing', async () => {
  let downloads = 0;
  await assert.rejects(() => applyFastForwardUpgrade(null, { fastForwardEligible: true,
    upstream: normalizeUpstreamSpec({ url: 'https://source.example/', logId: 'a'.repeat(64) }),
    remote: { kind: 'tendril', verified: true, files: [] } }, { fetcher: async () => { downloads++; return json({}); } }), { code: 'UPSTREAM_VERIFICATION_REQUIRED' });
  assert.equal(downloads, 0);
  const unsigned = await inspectUpstream(null, { upstream: { kind: 'home-bundle', url: 'https://service.example/_tendril/home-bundle/manifest.json' },
    fetcher: async () => json({ format: 'tendriller-home-bundle/v1', files: [] }) });
  assert.equal(unsigned.fastForwardEligible, false);
  assert.equal(unsigned.blockedReason, 'artifact_pin_required');
});
