// Real signed admission flows over the shared blind-host fixture.
import './helpers/public-sdk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { keyedMapGet, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryStore, until, world, owner } from './helpers/admission-world.mjs';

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
