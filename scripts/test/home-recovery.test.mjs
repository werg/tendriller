// Full Personal Home recovery and manager replacement with original signed operations.
// Keep these histories separate from page keyrings so the normal per-file CI budget
// bounds each lifecycle without relaxing recovery or revocation assertions.
import test from 'node:test';
import assert from 'node:assert/strict';
import {keyringWorld, until} from './helpers/keyring-world.mjs';

const secret = () => crypto.getRandomValues(new Uint8Array(32));
const hex = bytes => Buffer.from(bytes).toString('hex');

test('a saved Home code recovers the access group and issues a device grant with every previous holder offline', { timeout: 90_000 }, async () => {
  const { declareLabeledGroup, normalizeGroupDeclaration } = await import('../../session/groups.mjs');
  const prf = hex(secret());
  let passkeyCopy;
  const w = await keyringWorld({ nativeHome: true, recoveryBackup: async request => {
    if (request.action === 'save-passkey') passkeyCopy = request.sealed;
    if (request.action === 'forget') passkeyCopy = null;
    return {sealed:passkeyCopy};
  } });
  try {
    const laptop = await w.participant();
    const decl = normalizeGroupDeclaration('access', { members: ['owner', 'home-recovery'], agents: false, topics: ['homeAccess'] });
    const group = await declareLabeledGroup(laptop.session, laptop.device.store, decl, {
      bindings: { homeAccess: { module: 'chronolog/crdt', export: 'lwwMap' } },
    });
    const kit = hex(secret());
    await laptop.admission.call('homeRecovery.enable', kit, {passkey:prf});
    assert.ok(passkeyCopy && !passkeyCopy.includes(kit));
    await laptop.admission.call('homeRecovery.open', kit);
    await laptop.admission.refresh();
    await laptop.close();
    const phone = await w.participant();
    await until(() => phone.admission.state.phase === 'waiting-admission', 'phone waiting');
    await assert.rejects(phone.admission.call('homeRecovery.open', hex(secret())), /expired|different/);
    await phone.admission.call('homeRecovery.open', kit);
    assert.ok(phone.session.groups.hasKey(group.id), 'phone can open the Home access key');
    const pk = phone.device.identity.publicKey;
    assert.ok((await phone.session.authority.query({ kind: 'controllers' })).controllers.includes(pk));
    const grants = await phone.session.authority.query({ kind: 'devices', publicKey: pk, target: phone.session.logId });
    assert.ok(grants.some(g => g.wrapKey === phone.device.wrapKey.publicKey && g.capabilities.includes('member')));
    await assert.rejects(phone.admission.call('homeRecovery.openPasskey', hex(secret())));
    await phone.admission.call('homeRecovery.openPasskey', prf);
    const epoch = phone.session.groups.currentEpoch(group.id);
    await phone.admission.refresh();
    assert.equal(phone.session.groups.currentEpoch(group.id), epoch, 'recovery keeps existing receive bridges usable');
    const oldDefault = phone.session.currentEpoch();
    const disabled = await phone.admission.call('homeRecovery.disable');
    assert.deepEqual(disabled.pendingRotations, []);
    assert.ok(phone.session.currentEpoch() > oldDefault, 'disabled recovery cannot read future Home operations');
    assert.ok(phone.session.currentEpoch(group.id) > epoch, 'the shared Home access key is also rotated before success');
    assert.equal(phone.session.isAdministrator(pk), true, 'the recovered manager keeps full management rights');
    assert.equal((await phone.session.authority.view()).recovery, null);
    assert.equal(passkeyCopy, null);
  } finally { await w.close(); }
});

test('a Paranoid Personal Home manager can enroll a private code and recover with every browser offline', async () => {
  const { declareLabeledGroup, normalizeGroupDeclaration } = await import('../../session/groups.mjs');
  const w = await keyringWorld({nativeHome:true});
  try {
    const laptop = await w.participant();
    const policy = normalizeGroupDeclaration('access', { members:['owner','home-recovery'], agents:false, topics:['homeAccess'] });
    const group = await declareLabeledGroup(laptop.session, laptop.device.store, policy, {
      bindings: { homeAccess: {module:'chronolog/crdt', export:'lwwMap'} },
    });
    const previousCode = hex(secret());
    await laptop.admission.call('homeRecovery.enable', previousCode);
    const before = laptop.session.currentEpoch();
    await laptop.admission.call('admission.paranoid', true);
    assert.ok(laptop.session.currentEpoch() > before);
    assert.equal((await laptop.session.authority.view()).recovery, null);
    const code = hex(secret());
    await laptop.admission.call('homeRecovery.enable', code);
    await laptop.admission.call('admission.paranoid', true);
    await laptop.close();
    const replacement = await w.participant();
    await until(() => replacement.admission.state.phase === 'waiting-approval', 'Paranoid Home awaits approval');
    await assert.rejects(replacement.admission.call('homeRecovery.open', previousCode), /expired|different/);
    await replacement.admission.call('homeRecovery.open', code);
    assert.ok(replacement.session.groups.hasKey(group.id));
    assert.ok(replacement.session.isAdministrator(replacement.device.identity.publicKey));
  } finally { await w.close(); }
});

test('replacing a Home code rotates exposed keys and only the new code can recover a manager', {timeout:90000}, async () => {
  const {declareLabeledGroup,normalizeGroupDeclaration} = await import('../../session/groups.mjs');
  const w = await keyringWorld({nativeHome:true});
  try {
    const laptop = await w.participant();
    const group = await declareLabeledGroup(laptop.session,laptop.device.store,
      normalizeGroupDeclaration('access',{members:['owner','home-recovery'],agents:false,topics:['homeAccess']}),
      {bindings:{homeAccess:{module:'chronolog/crdt',export:'lwwMap'}}});
    const oldCode = hex(secret()), newCode = hex(secret());
    await laptop.admission.call('homeRecovery.enable',oldCode);
    const beforeDefault=laptop.session.currentEpoch(),beforeAccess=laptop.session.currentEpoch(group.id);
    await laptop.admission.call('homeRecovery.enable',newCode);
    assert.ok(laptop.session.currentEpoch()>beforeDefault,'replacement rotates the default key');
    assert.ok(laptop.session.currentEpoch(group.id)>beforeAccess,'replacement rotates the access-group key');
    await laptop.close();
    const phone = await w.participant();
    await until(()=>phone.admission.state.phase==='waiting-admission','phone waits for recovery');
    await assert.rejects(phone.admission.call('homeRecovery.open',oldCode),/expired|different/);
    await phone.admission.call('homeRecovery.open',newCode);
    assert.equal(phone.session.isAdministrator(phone.device.identity.publicKey),true);
    assert.ok((await phone.session.authority.query({kind:'controllers'})).controllers.includes(phone.device.identity.publicKey));
  } finally {await w.close();}
});
