// Real signed admission flows over the shared blind-host fixture.
import './helpers/public-sdk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex, keyedMapGet, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryStore, until, world, owner } from './helpers/admission-world.mjs';
import { createWrapKeyPair, hpkeOpenEpochKey, importWrapPrivateKey } from '@chronolog/peer-session';
import { hostedMcpExtensions } from '../../docs/tutorial/shared/helpers/hosted-mcp.mjs';

test('every admitted member opens its mandatory ML-KEM-768 lockbox', async () => {
  const chronolog = await import('@chronolog/peer-session');
  const w = await world();
  try {
    const first = await w.participant({ principal: owner });
    // A PQ-capable second device is admitted first, so the epoch's lockboxes (and suite) are ML-KEM-768.
    const second = await w.participant({ principal: owner });
    await until(() => second.admission.state.phase === 'admitted' && second.session.status.keyState === 'ready', 'ML-KEM-768 device admitted');
    const epoch = first.session.currentEpoch();
    const member = await openApplicationDevice({ store: new MemoryStore(), create: true });
    await first.session.admitMember({ publicKey: member.identity.publicKey, wrapKey: member.wrapKey.publicKey,
      label: 'ML-KEM-768 member', subject: 'agent', reader: true, writer: true, administrator: false });
    const keys = first.session.keysState();
    const entry = keys.epochs?.[String(epoch)] ?? Object.values(keys.groups ?? {})[0]?.epochs?.[String(epoch)];
    assert.ok(entry, `epoch ${epoch} in keysState: ${JSON.stringify(Object.keys(keys))}`);
    const box = keyedMapGet(entry.boxes, member.identity.publicKey);
    assert.ok(box, 'a lockbox was sealed for the member');
    assert.equal(box.suite, 'hpke-mlkem768-aes256gcm');
    const opened = await chronolog.hpkeOpenEpochKey(member.wrapKey.privateKey, member.wrapKey.publicKey, box, first.session.logId, epoch)
      .catch(error => error);
    assert.ok(opened instanceof Uint8Array, `the member opens its lockbox (epoch suite ${entry.suite}, box suite ${box.suite}, encapsulated key ${box.encapsulatedKey.length / 2} bytes): ${opened?.message ?? ''}`);
    if (typeof chronolog.epochKeyCommitmentV2 === 'function') assert.equal(chronolog.epochKeyCommitmentV2(opened), entry.keyCommitment);
    await member.close();
  } finally { await w.close(); }
});

test('backfilled ML-KEM-768 lockboxes preserve their suite and reject downgrade attempts', async () => {
  const chronolog = await import('@chronolog/peer-session');
  const w = await world();
  try {
    const first = await w.participant({ principal: owner });
    const second = await w.participant({ principal: owner });
    await until(() => second.admission.state.phase === 'admitted' && second.session.status.keyState === 'ready', 'ML-KEM-768 device admitted');
    const epoch = first.session.currentEpoch(), logId = first.session.logId;
    const ownBox = keyedMapGet(first.session.keysState().groups.default.epochs[String(epoch)].boxes, first.device.identity.publicKey);
    const epochKey = await chronolog.hpkeOpenEpochKey(first.device.wrapKey.privateKey, first.device.wrapKey.publicKey, ownBox, logId, epoch);
    const member = await openApplicationDevice({ store: new MemoryStore(), create: true });
    await first.session.admitMember({ publicKey: member.identity.publicKey, wrapKey: member.wrapKey.publicKey,
      label: 'ML-KEM-768 member', subject: 'agent', reader: true, writer: true, administrator: false });
    const sealed = await chronolog.hpkeSealEpochKey(member.wrapKey.publicKey, epochKey, logId, epoch);
    await assert.rejects(chronolog.hpkeSealEpochKey(member.wrapKey.publicKey, epochKey, logId, epoch, 'hpke-x25519-aes256gcm'));
    await assert.rejects(chronolog.hpkeOpenEpochKey(member.wrapKey.privateKey, member.wrapKey.publicKey, { ...sealed, suite: 'hpke-x25519-aes256gcm' }, logId, epoch));
    await first.session.submit({ awaitMaterialized: true, updates: [{ topic: '$keys',
      input: { action: 'grantGroupBoxes', member: member.identity.publicKey, epochBoxes: { [String(epoch)]: sealed }, replace: true } }] });
    const entry = first.session.keysState().groups.default.epochs[String(epoch)];
    const box = keyedMapGet(entry.boxes, member.identity.publicKey);
    assert.equal(box.suite, 'hpke-mlkem768-aes256gcm');
    const opened = await chronolog.hpkeOpenEpochKey(member.wrapKey.privateKey, member.wrapKey.publicKey, box, logId, epoch)
      .catch(error => error);
    assert.ok(opened instanceof Uint8Array, `the member opens its granted lockbox (epoch suite ${entry.suite}, stored box suite ${box.suite}, encapsulated key ${box.encapsulatedKey.length / 2} bytes): ${opened?.message ?? ''}`);
    await member.close();
  } finally { await w.close(); }
});



test('hosted MCP: the assistant keeps reading after a rotation; disconnecting removes it and rotates the key', async () => {
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner });
    const grantWrap = await createWrapKeyPair(); // the OAuth grant's ML-KEM-768 key pair
    const hosted = hostedMcpExtensions({ session: admin.session, admission: admin.admission });
    const { publicKey } = await hosted.call('hosted.seal', [{ wrapPublicKey: grantWrap.publicKey, aad: 'test', handle: 'helper' }]);
    const record = admin.session.member(publicKey);
    assert.equal(record.wrapKey, grantWrap.publicKey, 'the hosted identity is sealed to the grant key');
    assert.equal(record.subject, 'agent');
    const opens = async epoch => {
      const box = keyedMapGet(admin.session.topic('$keys').groups.default.epochs[String(epoch)]?.boxes, publicKey);
      if (!box) return null;
      return bytesToHex(await hpkeOpenEpochKey(await importWrapPrivateKey(grantWrap.privateKey), grantWrap.publicKey, box, admin.session.logId, epoch));
    };
    const keyOf = epoch => bytesToHex(new Map(admin.session.exportEpochKeys()).get(epoch));
    // Another member leaves: the rotation reseals the new epoch to the hosted identity too.
    const other = await w.participant({ principal: owner });
    await until(() => other.admission.state.phase === 'admitted', 'other admitted');
    await admin.admission.call('admission.remove', other.device.identity.publicKey);
    const rotated = admin.session.currentEpoch();
    assert.ok(rotated > 0);
    assert.equal(await opens(rotated), keyOf(rotated), 'the connected assistant opens the rotated key with its grant key');
    // Disconnect: signed removal plus rotation; the next epoch has no box for it.
    await hosted.call('hosted.remove', [{ publicKey }]);
    assert.equal(admin.session.member(publicKey), null);
    assert.ok(admin.session.admission.roster().admission.removed.includes(publicKey));
    const after = admin.session.currentEpoch();
    assert.ok(after > rotated, 'disconnecting rotates the page key');
    assert.equal(await opens(after), null, 'a disconnected assistant cannot open later keys');
  } finally { await w.close(); }
});
