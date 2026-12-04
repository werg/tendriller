// Real signed admission flows over the shared blind-host fixture.
import './helpers/public-sdk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSigningIdentity, openApplicationDevice } from '@chronolog/peer-session';
import { authorityRecord } from '../../contract/authority.mjs';
import { MemoryStore, until, world, owner, relay, messages } from './helpers/admission-world.mjs';

test('an unclaimed page pins the intended owner email and admits that account’s browser', async () => {
  const w = await world({ owner: { accountId: 'pending:abcdefghijkl', email: 'owner@example.test' } });
  try {
    const signer = await createSigningIdentity();
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer });
    assert.ok(agent.session.admission.roster().admission.accounts.includes(`email:${await w.host.emailDigest('owner@example.test')}`));
    const browser = await w.participant({ principal: { account: { accountId: 'acct_new_owner', email: 'owner@example.test' } } });
    await until(() => browser.admission.state.phase === 'admitted', 'owner by email admitted');
    // Matched only by its email digest, the owner device adds its account id on entering paranoid
    // mode, so it stays an owner device the reducer lets turn it off.
    await browser.admission.call('admission.paranoid', true);
    assert.ok(browser.session.admission.roster().admission.accounts.includes('acct_new_owner'));
    assert.equal((await browser.admission.call('admission.paranoid', false)).paranoid, false);
  } finally { await w.close(); }
});

test('admission surfaces a rejected notice when a pending attestation fails host-key verification', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const rogue = await createSigningIdentity();
    const rogueAtt = await (await import('@chronolog/authority')).signHostAttestationV2({
      subject: 'device',
      pageId: 'test',
      logId: admin.session.logId,
      accountId: 'acct_owner',
      email: 'owner@example.test',
      publicKey: rogue.publicKey,
      wrapKey: 'ab'.repeat(1184),
      label: 'Bad-host device',
      inviteId: null,
      issuedAt: Date.now(),
      expiresAtMs: Date.now() + 60_000,
      nonce: '00'.repeat(32),
    }, rogue);
    const { authorityRecord } = await import('../../contract/authority.mjs');
    const { encodeRecord } = await import('@chronolog/authority');
    w.host.state.pending.set(rogue.publicKey, authorityRecord(encodeRecord(rogueAtt)));
    await admin.admission.refresh();
    assert.ok(
      admin.admission.state.notices.some(n => n.kind === 'rejected' && n.publicKey === rogue.publicKey && n.reason === 'attestation_signature_invalid'),
      'rejected notice must surface host-key signature mismatch',
    );
  } finally { await w.close(); }
});

test('an agent admitted while two administrator devices are online unseals its epoch key and can write', async () => {
  const w = await world();
  try {
    const first = await w.participant({ principal: owner });
    const second = await w.participant({ principal: owner });
    await until(() => second.admission.state.phase === 'admitted', 'second admitted');
    const note = await first.session.command('say', 'before the agent', { operationId: 'two-admins-1' });
    await note.materialized();

    const signer = await createSigningIdentity(), store = new MemoryStore();
    const agentDevice = await openApplicationDevice({ store, create: true, managedSigner: signer });
    const agentWrap = agentDevice.wrapKey;
    await agentDevice.close();
    await w.host.grantAgent({ publicKey: signer.publicKey, wrapKey: agentWrap.publicKey, handle: 'atlas' });
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer, store, create: false });
    // Both administrators race to admit (and heal lockboxes for) the agent.
    await Promise.all([first.admission.refresh(), second.admission.refresh(), agent.admission.refresh()]);
    await until(() => agent.admission.state.phase === 'admitted', 'agent admitted');
    await Promise.all([first.admission.refresh(), second.admission.refresh(), agent.admission.refresh()]);
    await until(() => agent.session.status.keyState === 'ready', `agent unsealed its epoch key (keyState ${agent.session.status.keyState})`, 10_000);
    assert.equal(agent.session.status.canAuthorData, true);
    await relay(first, agent);
    assert.deepEqual(await messages(agent), ['before the agent']);
  } finally { await w.close(); }
});

test('with only a writer online, an attested owner device and an attested agent are admitted automatically', async () => {
  const w = await world();
  try {
    const creator = await w.participant({ principal: owner, ownerGrant: 'writer' });
    const writer = await w.participant({ principal: owner });
    await until(() => writer.admission.state.phase === 'admitted', 'writer admitted by the creator');
    assert.equal(creator.session.member(writer.device.identity.publicKey).administrator, false);
    await creator.close();
    const phone = await w.participant({ principal: owner });
    await until(async () => { await writer.admission.refresh(); return phone.admission.state.phase === 'admitted'; }, 'the writer admits the attested phone');
    const signer = await createSigningIdentity(), store = new MemoryStore();
    const agentDevice = await openApplicationDevice({ store, create: true, managedSigner: signer });
    const agentWrap = agentDevice.wrapKey;
    await agentDevice.close();
    await w.host.grantAgent({ publicKey: signer.publicKey, wrapKey: agentWrap.publicKey, handle: 'atlas' });
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer, store, create: false });
    await until(async () => { await writer.admission.refresh(); return agent.admission.state.phase === 'admitted'; }, 'the writer admits the attested agent');
    assert.equal(writer.session.member(signer.publicKey).subject, 'agent', 'the member carries the attested subject');
    const record = writer.session.member(signer.publicKey);
    assert.deepEqual([record.writer, record.administrator, record.publisher], [true, false, true]);
    await agent.session.command('say', 'agent can write');
  } finally { await w.close(); }
});

for (const online of ['admin', 'writer']) {
  test(`an invitee presenting the link while its first sign-in is in flight is admitted (${online} online)`, async () => {
    const w = await world();
    try {
      const admin = await w.participant({ principal: owner });
      const invite = await admin.admission.call('admission.invite', { binding: { kind: 'email', email: 'friend@example.test' }, role: 'writer' });
      let member = admin;
      if (online === 'writer') {
        const helper = await w.participant({ principal: { account: { accountId: 'acct_helper', email: null } } });
        await helper.admission.call('admission.redeem', (await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'writer' })).fragment);
        await until(() => helper.admission.state.phase === 'admitted', 'writer helper admitted');
        await admin.close();
        member = helper;
      }
      // The boot pass is still attesting without the invite when the page presents it.
      let inFlight;
      const started = new Promise(resolve => { inFlight = resolve; });
      const friend = await w.participant({
        principal: { account: { accountId: 'acct_friend', email: 'friend@example.test' } },
        wrapPeers: peers => ({ ...peers, async enroll(proof, presented) {
          if (!presented) { inFlight(); await new Promise(resolve => setTimeout(resolve, 150)); }
          return peers.enroll(proof, presented);
        } }),
      });
      await started;
      await friend.admission.call('admission.redeem', invite.fragment);
      await until(async () => { await member.admission.refresh(); return friend.admission.state.phase === 'admitted'; }, 'invitee admitted', 10_000);
      assert.equal(member.session.member(friend.device.identity.publicKey).writer, true);
    } finally { await w.close(); }
  });
}
