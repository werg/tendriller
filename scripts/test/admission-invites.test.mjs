// Real signed admission flows over the shared blind-host fixture.
import './helpers/public-sdk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSigningIdentity, decodeRecord } from '@chronolog/peer-session';
import { authorityRecordBytes } from '../../contract/authority.mjs';
import { until, world, owner } from './helpers/admission-world.mjs';
import { createWrapKeyPair } from '@chronolog/peer-session';

test('invites: email, single-use and public links admit with their role through the same attestation path', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const emailInvite = await admin.admission.call('admission.invite', { binding: { kind: 'email', email: 'Friend@Example.test' }, role: 'reader' });
    const openInvite = await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'writer' });
    assert.equal(emailInvite.binding.email, 'friend@example.test', 'the inviter sees the address it typed');
    assert.ok(!JSON.stringify(admin.session.admission.roster()).toLowerCase().includes('friend@example.test'), 'the on-log binding holds only an HMAC of the email');
    assert.match(admin.session.admission.roster().admission.invites[0].binding.email, /^i1:[0-9a-f]{64}$/u);
    const publicInvite = await admin.admission.call('admission.invite', { binding: { kind: 'public', max: 1 } });
    assert.equal(publicInvite.role, 'reader');
    assert.ok(!JSON.stringify(admin.session.admission.roster()).includes(openInvite.fragment.split('.')[1]), 'state holds only the secret digest');

    const friend = await w.participant({ principal: { account: { accountId: 'acct_friend', email: 'friend@example.test' } } });
    await friend.admission.call('admission.redeem', `#${emailInvite.fragment}`);
    await until(() => friend.admission.state.phase === 'admitted', 'email invitee admitted');
    await until(() => admin.session.member(friend.device.identity.publicKey) !== null, 'admin sees the email admission');
    const friendGrant = admin.session.member(friend.device.identity.publicKey);
    assert.deepEqual([friendGrant.reader, friendGrant.writer, friendGrant.administrator], [true, false, false]);

    const mallory = await w.participant({ principal: { account: { accountId: 'acct_mallory', email: 'mallory@example.test' } } });
    await mallory.admission.call('admission.redeem', emailInvite.fragment);
    assert.equal(mallory.admission.state.error, 'invite_email_mismatch');

    const a = await w.participant({ principal: { account: { accountId: 'acct_a', email: null } } });
    await a.admission.call('admission.redeem', openInvite.fragment);
    await until(() => a.admission.state.phase === 'admitted', 'open invitee admitted');
    await until(() => admin.session.member(a.device.identity.publicKey) !== null, 'admin sees the open admission');
    assert.equal(admin.session.member(a.device.identity.publicKey).writer, true);

    const b = await w.participant({ principal: { account: { accountId: 'acct_b', email: null } } });
    await b.admission.call('admission.redeem', openInvite.fragment);
    assert.equal(b.admission.state.error, 'invite_redeemed');

    // A misbehaving host's second redemption of a single-use invite is never auto-admitted.
    await w.host.forge({ subject: 'device', accountId: 'acct_b', email: null, publicKey: b.device.identity.publicKey, wrapKey: b.wrapKey.publicKey, label: 'double', inviteId: openInvite.inviteId });
    await admin.admission.refresh();
    assert.equal(admin.session.member(b.device.identity.publicKey), null);
    assert.equal(admin.admission.state.pending.find(entry => entry.publicKey === b.device.identity.publicKey)?.reason, 'invite_exhausted');
    assert.equal(admin.admission.state.invites.find(item => item.inviteId === openInvite.inviteId).redemptions, 1);

    const p1 = await w.participant({ principal: { account: { accountId: 'acct_p1', email: null } } });
    await p1.admission.call('admission.redeem', publicInvite.fragment);
    await until(() => p1.admission.state.phase === 'admitted', 'public invitee admitted');

    const p2 = await w.participant({ principal: { account: { accountId: 'acct_p2', email: null } } });
    await p2.admission.call('admission.redeem', publicInvite.fragment);
    assert.equal(p2.admission.state.error, 'invite_exhausted');

    await admin.admission.call('admission.revokeInvite', emailInvite.inviteId);
    const late = await w.participant({ principal: { account: { accountId: 'acct_friend', email: 'friend@example.test' } } });
    await late.admission.call('admission.redeem', emailInvite.fragment);
    assert.equal(late.admission.state.error, 'invite_revoked');
    await assert.rejects(friend.admission.call('admission.invite', { binding: { kind: 'open' } }), { code: 'ADMINISTRATOR_REQUIRED' });
  } finally { await w.close(); }
});

test('invite expiry is on the log: the kernel rejects a non-administrator admission at or after expiresAtMs', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const invite = await admin.admission.call('admission.invite', { binding: { kind: 'public', max: 5 }, role: 'writer', expiresInMs: 60_000 });
    const onLog = admin.session.admission.roster().admission.invites.find(i => i.inviteId === invite.inviteId);
    assert.equal(onLog.expiresAtMs, invite.expiresAtMs, 'admission.invite sends the expiry to the log');
    const helper = await w.participant({ principal: { account: { accountId: 'acct_helper', email: null } } });
    await helper.admission.call('admission.redeem', invite.fragment);
    await until(() => helper.admission.state.phase === 'admitted', 'writer helper admitted before expiry');
    // An attestation the host would no longer issue: the kernel refuses it by the op's author time.
    const extra = await createSigningIdentity(), extraWrap = await createWrapKeyPair();
    const attestation = decodeRecord(authorityRecordBytes((await w.host.forge({
      subject: 'device', accountId: 'acct_late', email: null, publicKey: extra.publicKey, wrapKey: extraWrap.publicKey, label: 'Late',
      inviteId: invite.inviteId, expiresAtMs: invite.expiresAtMs + 3_600_000,
    })).attestation));
    const member = { publicKey: extra.publicKey, wrapKey: extraWrap.publicKey, subject: 'device', reader: true, writer: true, administrator: false, publisher: false };
    const late = await helper.session.submit({ visibility: 'public', awaitMaterialized: true, authorTimestampMs: BigInt(invite.expiresAtMs),
      updates: [{ topic: '$admission', input: { action: 'setMember', member, attestation } }] });
    assert.equal((await late.inspect()).materialized.rejectionCode, 'invite_expired');
  } finally { await w.close(); }
});

test('the kernel caps invite admissions and requires the attested subject', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const invite = await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'writer' });
    assert.equal(admin.session.admission.roster().admission.invites.find(i => i.inviteId === invite.inviteId).maxUses, 1, 'an open invite admits one member');
    const helperInvite = await admin.admission.call('admission.invite', { binding: { kind: 'public', max: 5 }, role: 'writer' });
    assert.equal(admin.session.admission.roster().admission.invites.find(i => i.inviteId === helperInvite.inviteId).maxUses, 5);
    const helper = await w.participant({ principal: { account: { accountId: 'acct_helper', email: null } } });
    await helper.admission.call('admission.redeem', helperInvite.fragment);
    await until(() => helper.admission.state.phase === 'admitted', 'writer helper admitted');
    const first = await w.participant({ principal: { account: { accountId: 'acct_first', email: null } } });
    await first.admission.call('admission.redeem', invite.fragment);
    await until(() => first.admission.state.phase === 'admitted', 'first invitee admitted');
    await until(async () => { await helper.admission.refresh(); return helper.session.admission.roster().admission.invites.find(i => i.inviteId === invite.inviteId).uses === 1; }, 'the use is counted');
    // A second key past the cap: the host would refuse it; forge its attestation to reach the kernel.
    const extra = await createSigningIdentity(), extraWrap = await createWrapKeyPair();
    const forged = decodeRecord(authorityRecordBytes((await w.host.forge({
      subject: 'device', accountId: 'acct_other', email: null, publicKey: extra.publicKey, wrapKey: extraWrap.publicKey, label: 'Other', inviteId: invite.inviteId,
    })).attestation));
    const member = { publicKey: extra.publicKey, wrapKey: extraWrap.publicKey, subject: 'device', reader: true, writer: true, administrator: false, publisher: false };
    const outcomeOf = async input => (await (await helper.session.submit({ visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$admission', input }] })).inspect()).materialized;
    assert.equal((await outcomeOf({ action: 'setMember', member, attestation: forged })).rejectionCode, 'invite_exhausted');
    // An attested device admitted as an agent (or any other subject) is refused.
    const phone = await createSigningIdentity(), phoneWrap = await createWrapKeyPair();
    const phoneAtt = decodeRecord(authorityRecordBytes((await w.host.forge({
      subject: 'device', accountId: 'acct_nobody', email: null, publicKey: phone.publicKey, wrapKey: phoneWrap.publicKey, label: 'Phone',
    })).attestation));
    const asAgent = { publicKey: phone.publicKey, wrapKey: phoneWrap.publicKey, subject: 'agent', reader: true, writer: true, administrator: false, publisher: true };
    assert.equal((await outcomeOf({ action: 'setMember', member: asAgent, attestation: phoneAtt })).rejectionCode, 'attestation_subject_mismatch');
  } finally { await w.close(); }
});



