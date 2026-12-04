// Real signed admission flows over the shared blind-host fixture.
import './helpers/public-sdk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSigningIdentity, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryStore, until, world, owner, relay } from './helpers/admission-world.mjs';

test('paranoid mode is one op and never enables signer-authorized snapshot state', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    assert.equal(admin.admission.state.paranoid, false);
    assert.deepEqual(await admin.admission.call('admission.paranoid'), { paranoid: false });
    const on = await admin.admission.call('admission.paranoid', true);
    assert.equal(on.paranoid, true);
    assert.match(on.note, /admitted before stay/u);
    const topic = admin.session.topic('$admission');
    assert.equal(topic.admission.mode, 'paranoid');
    assert.equal(topic.snapshotTrust, undefined);
    assert.equal(admin.admission.state.paranoid, true);
    assert.equal(admin.admission.state.snapshotTrust, undefined);
    await assert.rejects(admin.admission.call('admission.snapshotTrust', 'administrators'));
    await assert.rejects(admin.admission.call('admission.paranoid', 'yes'), { code: 'PARANOID_INPUT_INVALID' });
    const before = admin.session.member(admin.device.identity.publicKey);
    const off = await admin.admission.call('admission.paranoid', false);
    assert.equal(off.paranoid, false);
    assert.equal(admin.session.topic('$admission').snapshotTrust, undefined);
    assert.equal(admin.admission.state.paranoid, false);
    assert.equal(admin.session.member(admin.device.identity.publicKey).attested.accountId, 'acct_owner', 'the genesis creator records its verified owner-device proof');
    const after = admin.session.member(admin.device.identity.publicKey);
    for (const role of ['reader', 'writer', 'administrator', 'publisher']) assert.equal(after[role], before[role], `${role} is preserved`);
  } finally { await w.close(); }
});

test('paranoid downgrade refuses an administrator agent and a device from another account', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    await admin.admission.call('admission.paranoid', true);
    const signer = await createSigningIdentity(), store = new MemoryStore();
    const device = await openApplicationDevice({ store, create: true, managedSigner: signer });
    await w.host.grantAgent({ publicKey: signer.publicKey, wrapKey: device.wrapKey.publicKey, handle: 'agent' });
    await device.close();
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer, store, create: false });
    const guest = await w.participant({ principal: { account: { accountId: 'acct_other', email: 'other@example.test' } } });
    await until(() => [agent, guest].every(value => admin.admission.state.pending.some(entry => entry.publicKey === value.device.identity.publicKey)), 'both administrator candidates pending');
    for (const value of [agent, guest]) {
      await admin.admission.call('admission.approve', value.device.identity.publicKey, { administrator: true });
      await until(() => value.admission.state.phase === 'admitted', 'administrator admitted');
      assert.equal(value.session.isAdministrator(value.device.identity.publicKey), true);
      await assert.rejects(value.admission.call('admission.paranoid', false), error =>
        error.code === 'ADMISSION_POLICY_REJECTED' && error.rejectionCode === 'paranoid_downgrade_forbidden');
      assert.equal(value.session.topic('$admission').admission.mode, 'paranoid');
      assert.equal(value.session.topic('$admission').snapshotTrust, undefined);
    }
  } finally { await w.close(); }
});

test('a sealed paranoid downgrade rolls back its self-attestation and the policy change atomically', async () => {
  const w = await world();
  try {
    // A page created paranoid has not yet recorded its creator's own attestation.
    const admin = await w.participant({ principal: owner, genesisOptions: { paranoid: true } });
    const sealed = await admin.session.submit({ visibility: 'public', updates: [{ topic: '$seals', input: {
      action: 'sealPath', topic: '$admission', path: 'admission.mode', mode: 'frozen',
    } }], awaitMaterialized: true });
    assert.equal((await sealed.materialized()).outcome, 'accepted');
    assert.equal(admin.session.member(admin.device.identity.publicKey).attested, undefined);
    await assert.rejects(admin.admission.call('admission.paranoid', false), { code: 'ADMISSION_POLICY_REJECTED' });
    assert.equal(admin.session.member(admin.device.identity.publicKey).attested, undefined);
    assert.equal(admin.session.topic('$admission').admission.mode, 'paranoid');
    assert.equal(admin.session.topic('$admission').snapshotTrust, undefined);
  } finally { await w.close(); }
});

test('paranoid mode keeps an attested device pending until an administrator approves it', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    await admin.admission.call('admission.paranoid', true);
    assert.equal(admin.session.admission.roster().admission.mode, 'paranoid');
    const phone = await w.participant({ principal: owner });
    await until(() => admin.admission.state.pending.some(entry => entry.publicKey === phone.device.identity.publicKey), 'admin sees pending device');
    await admin.admission.refresh();
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(phone.admission.state.phase, 'waiting-approval');
    assert.equal(admin.session.member(phone.device.identity.publicKey), null);
    assert.ok(admin.admission.state.notices.some(n => n.kind === 'pending' && n.publicKey === phone.device.identity.publicKey));

    await admin.admission.call('admission.approve', phone.device.identity.publicKey);
    await until(() => phone.admission.state.phase === 'admitted', 'approved device admitted');
    // Without flags an approved owner-account device receives the policy grant, administrator included.
    assert.equal(admin.session.member(phone.device.identity.publicKey).administrator, true);

    // Flags still choose narrower rights, and another account's device is never an administrator by default.
    const tablet = await w.participant({ principal: owner });
    const guest = await w.participant({ principal: { account: { accountId: 'acct_guest', email: 'guest@example.test' } } });
    await until(() => [tablet, guest].every(item => admin.admission.state.pending.some(entry => entry.publicKey === item.device.identity.publicKey)), 'admin sees both pending');
    await admin.admission.call('admission.approve', tablet.device.identity.publicKey, { administrator: false });
    await admin.admission.call('admission.approve', guest.device.identity.publicKey);
    const tabletGrant = admin.session.member(tablet.device.identity.publicKey);
    const guestGrant = admin.session.member(guest.device.identity.publicKey);
    assert.deepEqual([tabletGrant.writer, tabletGrant.administrator, guestGrant.writer, guestGrant.administrator], [true, false, true, false]);
  } finally { await w.close(); }
});

test('paranoid off is reducer-enforced: an agent and another account\'s administrator device are refused, an owner device succeeds', async () => {
  const w = await world();
  try {
    const signer = await createSigningIdentity();
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer });
    const laptop = await w.participant({ principal: owner });
    await until(() => laptop.admission.state.phase === 'admitted', 'owner device admitted');
    // The admission recorded the owner device's verified host attestation on the member.
    const recorded = agent.session.admission.roster().members.find(m => m.publicKey === laptop.device.identity.publicKey).attested;
    assert.deepEqual([recorded.accountId, recorded.subject], ['acct_owner', 'device']);

    await agent.admission.call('admission.paranoid', true);
    const guest = await w.participant({ principal: { account: { accountId: 'acct_guest', email: 'guest@example.test' } } });
    await until(() => agent.admission.state.pending.some(entry => entry.publicKey === guest.device.identity.publicKey), 'agent sees the guest');
    await agent.admission.call('admission.approve', guest.device.identity.publicKey, { administrator: true });
    await until(() => guest.admission.state.phase === 'admitted', 'guest approved');
    assert.equal(guest.session.member(guest.device.identity.publicKey).administrator, true);

    // The agent is the genesis administrator, yet its own replica rejects the downgrade.
    await assert.rejects(agent.admission.call('admission.paranoid', false), error =>
      error.code === 'ADMISSION_POLICY_REJECTED' && error.rejectionCode === 'paranoid_downgrade_forbidden');
    // So does an administrator device of an account the page does not name.
    await assert.rejects(guest.admission.call('admission.paranoid', false), error =>
      error.code === 'ADMISSION_POLICY_REJECTED' && error.rejectionCode === 'paranoid_downgrade_forbidden');
    // Gossiped to another replica (the test host enforces nothing itself), it is rejected there too.
    await relay(agent, laptop);
    await relay(guest, laptop);
    assert.equal(laptop.session.admission.roster().admission.mode, 'paranoid');
    assert.equal(laptop.admission.state.snapshotTrust, undefined);

    await laptop.admission.refresh();
    const off = await laptop.admission.call('admission.paranoid', false);
    assert.equal(off.paranoid, false);
    await relay(laptop, agent);
    assert.equal(agent.session.admission.roster().admission.mode, 'attested');
  } finally { await w.close(); }
});

test('the creator of a browser-first page records its own host attestation, so it can leave paranoid mode', async () => {
  const w = await world();
  try {
    const browser = await w.participant({ principal: owner });
    assert.equal(browser.created, true);
    const self = () => browser.session.admission.roster().members.find(m => m.publicKey === browser.device.identity.publicKey);
    assert.equal(self().attested, undefined, 'a genesis member carries no attestation');
    await browser.admission.call('admission.paranoid', true);
    assert.deepEqual([self().attested.accountId, self().attested.subject], ['acct_owner', 'device']);
    assert.equal((await browser.admission.call('admission.paranoid', false)).paranoid, false);
  } finally { await w.close(); }
});
