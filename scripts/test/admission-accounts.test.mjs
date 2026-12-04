// Real signed admission flows over the shared blind-host fixture.
import './helpers/public-sdk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSigningIdentity, encodeSignedOperation, hexToBytes, httpSyncFactId, keyedMapGet, signOperationCore } from '@chronolog/peer-session';
import { createHttpSyncClient, FactIdSet } from '@chronolog/peer-session/mirror';
import { until, world, owner } from './helpers/admission-world.mjs';

test('an invited account\'s new device joins at the account\'s role without the invite; removing the account ends it', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const invite = await admin.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'reader' });
    const reader = { account: { accountId: 'acct_reader', email: null } };
    const laptop = await w.participant({ principal: reader });
    await laptop.admission.call('admission.redeem', invite.fragment);
    await until(() => laptop.admission.state.phase === 'admitted', 'first device admitted by the invite');
    // The second device carries no invite (the single-use link is spent): an online member admits it as a reader.
    const phone = await w.participant({ principal: reader });
    await until(() => phone.admission.state.accountRole === 'reader' || phone.admission.state.phase === 'admitted', 'the waiting device knows its account role');
    await until(() => phone.admission.state.phase === 'admitted', 'second device admitted without the invite');
    const grant = admin.session.member(phone.device.identity.publicKey);
    assert.deepEqual([grant.reader, grant.writer, grant.administrator], [true, false, false], 'never more than the account holds');
    assert.match(phone.admission.state.fingerprint, /^[0-9a-f]{4}( [0-9a-f]{4}){3}$/u);
    // Another account gets nothing from it.
    const stranger = await w.participant({ principal: { account: { accountId: 'acct_stranger', email: null } } });
    await until(() => admin.admission.state.pending.some(entry => entry.publicKey === stranger.device.identity.publicKey), 'stranger pending');
    const pendingStranger = admin.admission.state.pending.find(entry => entry.publicKey === stranger.device.identity.publicKey);
    assert.equal(pendingStranger.reason, 'account_not_authorized');
    assert.equal(pendingStranger.accountRole, null);

    // Paranoid: the new device waits for one approval, which admits it at the account's role.
    await admin.admission.call('admission.paranoid', true);
    const tablet = await w.participant({ principal: reader });
    await until(() => tablet.admission.state.phase === 'waiting-approval', 'paranoid: waiting for approval');
    await until(() => tablet.admission.state.accountRole === 'reader', 'the waiting device shows its account role');
    await until(() => admin.admission.state.pending.some(entry => entry.publicKey === tablet.device.identity.publicKey), 'admin sees the request');
    const request = admin.admission.state.pending.find(entry => entry.publicKey === tablet.device.identity.publicKey);
    assert.equal(request.accountRole, 'reader');
    assert.equal(request.fingerprint, tablet.admission.state.fingerprint, 'both screens show the same fingerprint');
    await admin.admission.call('admission.approve', tablet.device.identity.publicKey);
    await until(() => tablet.admission.state.phase === 'admitted', 'approved without a reload');
    assert.equal(admin.session.member(tablet.device.identity.publicKey).writer, false);
    // Deny: the device learns it was declined.
    const spare = await w.participant({ principal: reader });
    await until(() => admin.admission.state.pending.some(entry => entry.publicKey === spare.device.identity.publicKey), 'admin sees the spare');
    await admin.admission.call('admission.remove', spare.device.identity.publicKey);
    await until(() => spare.admission.state.denied === true, 'the denied device says so');
    await admin.admission.call('admission.paranoid', false);

    // Removing every device of the account ends its role: its next device waits like a stranger's.
    const removed = await admin.admission.call('admission.removeAccount', 'acct_reader');
    assert.deepEqual([...removed.removed].sort(), [laptop, phone, tablet].map(item => item.device.identity.publicKey).sort());
    const later = await w.participant({ principal: reader });
    await until(() => admin.admission.state.pending.some(entry => entry.publicKey === later.device.identity.publicKey), 'later device pending');
    assert.equal(admin.admission.state.pending.find(entry => entry.publicKey === later.device.identity.publicKey).reason, 'account_not_authorized');
    assert.equal(later.admission.state.accountRole, null);
    await assert.rejects(admin.admission.call('admission.removeAccount', 'acct_owner'), { code: 'ADMISSION_SELF_REMOVAL' });
  } finally { await w.close(); }
});

test('owner-account devices admitted by attestation are administrators by default; the policy grant is configurable', async () => {
  const w = await world();
  try {
    const creator = await w.participant({ principal: owner });
    const laptop = await w.participant({ principal: owner });
    await until(() => laptop.admission.state.phase === 'admitted', 'laptop admitted');
    assert.equal(laptop.session.member(laptop.device.identity.publicKey).administrator, true);
    assert.equal(laptop.admission.state.administrator, true);

    // The attested administrator administers the page from its own device.
    await laptop.admission.call('admission.ownerGrant', 'writer');
    await until(() => creator.session.admission.roster().admission.grant.administrator === false, 'creator sees the narrowed grant');
    assert.deepEqual(laptop.session.admission.roster().admission.grant, { reader: true, writer: true, administrator: false, publisher: false });
    await assert.rejects(laptop.admission.call('admission.ownerGrant', 'owner'), { code: 'ADMISSION_GRANT_INVALID' });

    const phone = await w.participant({ principal: owner });
    await until(() => phone.admission.state.phase === 'admitted', 'phone admitted');
    await until(() => creator.session.member(phone.device.identity.publicKey) !== null, 'creator sees phone');
    const grant = creator.session.member(phone.device.identity.publicKey);
    assert.deepEqual([grant.reader, grant.writer, grant.administrator], [true, true, false]);
  } finally { await w.close(); }
});

test('the host cannot admit: it has no membership key, and its attestation of another account is never auto-admitted', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const intruder = await createSigningIdentity();
    // Even if the host signs an `$admission` op with its own key, the deterministic `$admission`
    // reducer rejects non-administrator authors.
    const forged = await signOperationCore({
      version: 1,
      logId: hexToBytes(admin.session.applicationId),
      author: hexToBytes(w.host.host.publicKey),
      authorTimestampMs: BigInt(Date.now() + 1000),
      operationId: 'forged-host-admit',
      nonce: crypto.getRandomValues(new Uint8Array(16)),
      visibility: 'public',
      updates: [{
        topic: '$admission',
        input: {
          action: 'setMember',
          member: { publicKey: intruder.publicKey, wrapKey: 'ab'.repeat(1184), reader: true, writer: true, administrator: true, publisher: false },
        },
      }],
    }, w.host.host.privateKey);
    const forgedRaw = encodeSignedOperation(forged), forgedId = await httpSyncFactId('control', forgedRaw);
    const endpoint = w.host.client(owner).syncEndpoint, ids = new FactIdSet();
    ids.add(forgedId);
    await createHttpSyncClient(endpoint.baseUrl, { fetch: endpoint.fetch }).reconcile('control', {
      ids, getFacts: async () => [{ id: forgedId, bytes: forgedRaw }], onReceive: async () => [],
    });
    assert.equal(keyedMapGet(w.host.state.control.permissions.members, intruder.publicKey), undefined);

    // A host-signed attestation without the owner account stays pending in attested mode.
    await w.host.forge({ subject: 'device', accountId: 'acct_stranger', email: 'stranger@example.test', publicKey: intruder.publicKey, wrapKey: 'cd'.repeat(1184), label: 'stranger' });
    await admin.admission.refresh();
    assert.equal(admin.session.member(intruder.publicKey), null);
    assert.equal(admin.admission.state.pending.find(entry => entry.publicKey === intruder.publicKey)?.reason, 'account_not_authorized');

    // Strict mode: not even an owner-account attestation admits without approval.
    await admin.admission.call('admission.paranoid', true);
    const other = await createSigningIdentity();
    await w.host.forge({ subject: 'device', accountId: 'acct_owner', email: await w.host.emailDigest('owner@example.test'), publicKey: other.publicKey, wrapKey: 'ef'.repeat(1184), label: 'owner?' });
    await admin.admission.refresh();
    assert.equal(admin.session.member(other.publicKey), null);
  } finally { await w.close(); }
});
