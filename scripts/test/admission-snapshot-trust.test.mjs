// Real signed admission flows over the shared blind-host fixture.
import './helpers/public-sdk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { until, world, owner, relay, messages } from './helpers/admission-world.mjs';
import { createPageGenesisWith } from './helpers/admission-genesis.mjs';

test('snapshot signature authority is absent from genesis, state, and the admission wire contract', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    assert.equal(admin.session.topic('$admission').snapshotTrust, undefined);
    assert.equal(admin.admission.state.snapshotTrust, undefined);
    await assert.rejects(admin.admission.call('admission.snapshotTrust', 'administrators'));
    await assert.rejects(admin.admission.call('admission.snapshotTrust', 'none'));
  } finally { await w.close(); }
});


test('every admission preset omits signer-authorized state bootstrap policy', async () => {
  for (const options of [{ authority: { mode: 'open' } }, { authority: { mode: 'multisig', threshold: 1 } }, { hostKey: 'f'.repeat(3904) }, { hostKey: 'f'.repeat(3904), paranoid: true }]) {
    const created = await createPageGenesisWith(options);
    assert.equal(created.genesis.initialTopics.$admission.snapshotTrust, undefined);
  }
  await assert.rejects(createPageGenesisWith({ hostKey: 'f'.repeat(3904), paranoid: true, fuel: 'trusted' }), { code: 'GENESIS_INPUT_INVALID' });
});

test('a forged snapshot bundle a member sealed is rejected by a fresh device in verify mode, with one notice naming the sealer', async () => {
  const { encodeSnapshotBundle, openSnapshotBundle, snapshotCoverage } = await import('@chronolog/peer-session/testing');
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const writerInvite = await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'writer' });
    // The writer's forged ops must never reach anyone through the host, so it can go offline.
    const writerOffline = { value: false };
    const writer = await w.participant({ principal: { account: { accountId: 'acct_writer', email: null } }, offline: writerOffline });
    await writer.admission.call('admission.redeem', writerInvite.fragment);
    await until(() => writer.admission.state.phase === 'admitted' && writer.session.status.canAuthorData !== false, 'writer admitted');
    const readerInvite = await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'reader' });
    const freshOffline = { value: false };
    const fresh = await w.participant({ principal: { account: { accountId: 'acct_fresh', email: null } }, offline: freshOffline });
    await fresh.admission.call('admission.redeem', readerInvite.fragment);
    await until(() => fresh.admission.state.phase === 'admitted' && fresh.session.status.keyState === 'ready', 'fresh device admitted with keys');
    const sealer = writer.device.identity.publicKey;
    const { logId } = writer.session;
    const key = epoch => writer.session.epochKey(epoch) ?? undefined;
    assert.equal(fresh.session.genesis.initialTopics.$admission.snapshotTrust, undefined);
    // A bundle is adopted only when it covers everything the fresh device holds, and the replay
    // verdict must come from the covered facts alone. A fresh device left online keeps synchronizing
    // with the host in the background, and under load a late control op (an admin's member duties)
    // can land between the forge and the import (bundle refused) or during the replay. Cut both off the
    // host and let replies already in flight land; from here on nothing reaches the fresh device
    // except what this test hands it.
    writerOffline.value = true;
    freshOffline.value = true;
    await until(() => !writerOffline.inFlight && !freshOffline.inFlight, 'host replies in flight landed');
    await new Promise(resolve => setTimeout(resolve, 0));
    await fresh.session.retryMaterialization();
    await relay(fresh, writer);
    // What the bundle claims to cover: the writer's history at this point.
    for (const text of ['one', 'two']) await (await writer.session.command('say', text)).materialized();
    const covered = await openSnapshotBundle(await writer.session.exportMaterializedSnapshot(), logId, true, key);
    const coveredFacts = await writer.session.exportFacts();
    // The state it actually carries: the writer's state after messages nobody else ever receives.
    const forgedTexts = ['forged-1', 'forged-2'];
    for (const text of forgedTexts) await (await writer.session.command('say', text)).materialized();
    const carried = await openSnapshotBundle(await writer.session.exportMaterializedSnapshot(), logId, true, key);
    const forged = await encodeSnapshotBundle({
      logId,
      cache: { ...carried.cache, frontierOpIds: covered.header.ops.ids, frontierMaxTimestampMs: covered.cache.frontierMaxTimestampMs },
      casNodes: carried.casNodes,
      partitions: carried.header.partitions,
      envelopes: snapshotCoverage(covered.header.envelopes.ids),
      evidence: [],
      sealer: writer.device.identity,
      encryption: { epoch: carried.header.epoch, key: key(carried.header.epoch) },
    });
    const adopted = await fresh.session.importMaterializedSnapshot(forged);
    assert.equal(adopted, true, 'staged for independent verification');
    assert.equal(fresh.session.status.snapshot, 'pending-verification');
    assert.deepEqual((await messages(fresh)).filter(text => forgedTexts.includes(text)), [], 'unverified forged values never reach live reads');
    // The covered ops arrive; the background replay disproves the bundle.
    await fresh.session.mergeFacts(coveredFacts);
    await fresh.session.settleProvisionalSnapshot().catch(() => {});
    await until(() => (fresh.session.status.snapshotRejections ?? []).length === 1, 'the replay disproves the bundle');
    const [rejection] = fresh.session.status.snapshotRejections;
    assert.equal(rejection.sealer, sealer);
    assert.equal(rejection.reason, 'replay_mismatch');
    await until(() => fresh.admission.state.notices.some(n => n.kind === 'snapshot-rejected'), 'the notice is shown');
    const notices = fresh.admission.state.notices.filter(n => n.kind === 'snapshot-rejected');
    assert.equal(notices.length, 1, 'one notice per rejected bundle, however often the status repeats it');
    assert.equal(notices[0].publicKey, sealer);
    assert.equal(notices[0].trusted, false);
    assert.match(notices[0].id, /^snapshot-/u, 'a stable id, so a dismissed notice stays dismissed after reload');
    assert.deepEqual((await messages(fresh)).filter(text => forgedTexts.includes(text)), [], 'the forged state is gone');
    assert.equal(await fresh.session.importMaterializedSnapshot(forged), false, 'never adopted again');
    fresh.session.setConnectedPeers(1); fresh.session.setConnectedPeers(0);
    assert.equal(fresh.admission.state.notices.filter(n => n.kind === 'snapshot-rejected').length, 1);
  } finally { await w.close(); }
});
