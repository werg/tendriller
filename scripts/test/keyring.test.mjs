// Passkey self-admission (session/keyring.mjs + the admission controller's keyring actions) with
// real Chronolog sessions, ML-DSA-65 signatures, ML-KEM-768 lockboxes and the blind TopicKernel host
// double. A random 32-byte secret stands in for the passkey's per-page secret.
import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizeHomeDevice, exportHomeGrant, revokeHomeDevice } from './helpers/native-home.mjs';
import { keyedMapGet, openApplicationDevice } from '@chronolog/peer-session';
import { deriveKeyringKeys, keyringMemberRecord, keyringPrfSalt, keyringScopeOf } from '../../session/admission.mjs';
import { keyringWorld, MemoryStore, until } from './helpers/keyring-world.mjs';

const secret = () => crypto.getRandomValues(new Uint8Array(32));
const hex = bytes => Buffer.from(bytes).toString('hex');

const messages = async participant => (await participant.session.readEvents({ topics: ['message'] })).events.map(event => event.payload);

test('keyring keys derive deterministically per log, and the member record is reader-only', async () => {
  const s = secret(), logA = 'a'.repeat(64), logB = 'b'.repeat(64);
  const [one, two, other] = await Promise.all([deriveKeyringKeys(s, logA), deriveKeyringKeys(s, logA), deriveKeyringKeys(s, logB)]);
  assert.equal(one.publicKey, two.publicKey);
  assert.equal(one.wrapKey.publicKey, two.wrapKey.publicKey);
  assert.equal(one.wrapKey.publicKey.length, 2368);
  assert.notEqual(one.publicKey, other.publicKey, 'another log gets an unrelated keyring');
  assert.notEqual(one.wrapKey.publicKey, other.wrapKey.publicKey);
  const record = keyringMemberRecord(one, 'page');
  assert.deepEqual([record.reader, record.writer, record.administrator, record.publisher, record.subject], [true, false, false, false, 'keyring']);
  assert.equal(keyringScopeOf(record), 'page');
  assert.equal(keyringScopeOf(keyringMemberRecord(one)), 'account');
  assert.equal((await keyringPrfSalt(logA)).length, 32);
  assert.notEqual(hex(await keyringPrfSalt(logA)), hex(await keyringPrfSalt(logB)));
  await assert.rejects(deriveKeyringKeys(new Uint8Array(4), logA), { code: 'KEYRING_SECRET_INVALID' });
  one.wipe(); two.wipe(); other.wipe();
  assert.ok(one.wrapKey.privateKey.every(byte => byte === 0));
});

test('a new owner device lets itself in with the passkey while no member is online, and reads the page', async () => {
  const w = await keyringWorld();
  try {
    const laptop = await w.participant();
    await (await laptop.session.command('say', 'before the passkey', { operationId: 'm-1' })).materialized();
    assert.equal(laptop.admission.state.keyringEnroll, true);
    const passkey = secret();
    const enrolled = await laptop.admission.call('admission.keyring.enroll', hex(passkey), { scope: 'account' });
    assert.equal(enrolled.created, true);
    await until(() => laptop.admission.state.keyrings.length === 1, 'keyring listed');
    const keyring = laptop.session.member(enrolled.keyring);
    assert.deepEqual([keyring.reader, keyring.writer, keyring.administrator, keyring.subject], [true, false, false, 'keyring']);
    assert.equal(keyring.admittedBy, laptop.device.identity.publicKey);
    assert.deepEqual(laptop.admission.state.keyrings, [{ publicKey: enrolled.keyring, scope: 'account' }]);
    // Enrolling the same passkey again changes nothing.
    assert.equal((await laptop.admission.call('admission.keyring.enroll', hex(passkey))).created, false);
    await (await laptop.session.command('say', 'after the passkey', { operationId: 'm-2' })).materialized();
    await until(async () => w.host.state.envelopes?.size !== 0, 'laptop uploaded');
    await laptop.admission.refresh();
    await laptop.close();

    // Nobody is online: without the passkey this phone would wait.
    const phone = await w.participant();
    await until(() => phone.admission.state.phase === 'waiting-admission' && phone.admission.state.keyringUnlock, 'phone offers the passkey');
    await assert.rejects(phone.admission.call('admission.keyring.unlock', hex(secret())), { code: 'KEYRING_NO_MATCH' });
    const state = await phone.admission.call('admission.keyring.unlock', hex(passkey));
    assert.equal(state.phase, 'admitted');
    const self = phone.session.member(phone.device.identity.publicKey);
    assert.equal(self.admittedBy, enrolled.keyring, 'the keyring signed the admission');
    assert.deepEqual([self.reader, self.writer, self.administrator], [true, true, true], 'exactly the on-log owner grant');
    const box = keyedMapGet(phone.session.topic('$keys').groups.default.epochs['0'].boxes, phone.device.identity.publicKey);
    assert.equal(box.suite, 'hpke-mlkem768-aes256gcm', 'the device holds its own post-quantum lockbox');
    await until(async () => (await messages(phone)).length === 2, 'phone reads the page');
    assert.deepEqual((await messages(phone)).sort(), ['after the passkey', 'before the passkey']);
    // It authors at once.
    await (await phone.session.command('say', 'from the phone', { operationId: 'p-1' })).materialized();
    // The blind host accepted the keyring-signed operation.
    assert.ok(keyedMapGet(w.host.state.control.permissions.members, phone.device.identity.publicKey), 'the host replayed the admission');
  } finally { await w.close(); }
});

test('rotation seals to the keyring without the passkey; paranoid mode and removal take it away', async () => {
  const w = await keyringWorld();
  try {
    const laptop = await w.participant();
    const passkey = secret();
    const { keyring } = await laptop.admission.call('admission.keyring.enroll', hex(passkey));
    // Admit and remove another device: the removal rotates to epoch 1, sealed to the keyring by its public keys.
    const tablet = await w.participant();
    await until(() => tablet.admission.state.phase === 'admitted', 'tablet admitted by the laptop');
    await laptop.admission.call('admission.remove', tablet.device.identity.publicKey);
    assert.equal(laptop.session.currentEpoch(), 1);
    assert.ok(keyedMapGet(laptop.session.topic('$keys').groups.default.epochs['1'].boxes, keyring), 'epoch 1 is sealed to the keyring');
    await (await laptop.session.command('say', 'after rotation', { operationId: 'r-1' })).materialized();
    await laptop.admission.refresh();
    laptop.admission.close();

    const phone = await w.participant();
    await until(() => phone.admission.state.keyringUnlock, 'phone offers the passkey');
    assert.equal((await phone.admission.call('admission.keyring.unlock', passkey)).phase, 'admitted');
    assert.equal(phone.session.hasEpochKey(1), true);
    await until(async () => (await messages(phone)).includes('after rotation'), 'phone reads after the rotation');

    // Strict mode removes every keyring (rotating) and turns the offer off. The phone is an
    // administrator (the owner grant), so it can switch the page to paranoid mode itself.
    const result = await phone.admission.call('admission.paranoid', true);
    assert.deepEqual(result.keyringsRemoved, [keyring]);
    assert.equal(phone.admission.state.keyrings.length, 0);
    assert.equal(phone.session.currentEpoch(), 2, 'the keyring removal rotated');
    await phone.admission.refresh();
    phone.admission.close();
    const late = await w.participant();
    await until(() => late.admission.state.phase === 'waiting-approval', 'paranoid mode holds the late device');
    assert.equal(late.admission.state.keyringUnlock, false);
    await assert.rejects(late.admission.call('admission.keyring.unlock', hex(passkey)), { code: 'KEYRING_NO_MATCH' });
  } finally { await w.close(); }
});

test('a keyring lets in only owner devices, never an agent; only administrators enroll; remove rotates', async () => {
  const w = await keyringWorld();
  try {
    const laptop = await w.participant();
    const first = await laptop.admission.call('admission.keyring.enroll', hex(secret()), { scope: 'page' });
    assert.deepEqual(laptop.admission.state.keyrings, [{ publicKey: first.keyring, scope: 'page' }]);
    const removed = await laptop.admission.call('admission.keyring.remove', {});
    assert.deepEqual(removed.removed, [first.keyring]);
    assert.equal(laptop.session.currentEpoch(), 1, 'removing the keyring rotates the page key');
    assert.equal(laptop.admission.state.keyrings.length, 0);

    // A reader-only owner grant: the next owner device cannot enroll a keyring.
    await laptop.admission.call('admission.ownerGrant', 'reader');
    const reader = await w.participant();
    await until(() => reader.admission.state.phase === 'admitted', 'reader device admitted by the laptop');
    assert.equal(reader.admission.state.keyringEnroll, false);
    await assert.rejects(reader.admission.call('admission.keyring.enroll', hex(secret())), { code: 'ADMINISTRATOR_REQUIRED' });
    await laptop.admission.call('admission.ownerGrant', 'admin');

    const passkey = secret();
    await laptop.admission.call('admission.keyring.enroll', hex(passkey));
    await laptop.admission.refresh();
    laptop.admission.close();
    reader.admission.close();

    const { createSigningIdentity } = await import('@chronolog/peer-session');
    const signer = await createSigningIdentity();
    const store = new MemoryStore();
    const agentDevice = await openApplicationDevice({ store, create: true, managedSigner: signer });
    await w.host.grantAgent({ publicKey: signer.publicKey, wrapKey: agentDevice.wrapKey.publicKey, handle: 'atlas' });
    await agentDevice.close();
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer, create: false });
    await until(() => agent.admission.state.phase === 'waiting-admission', 'agent waits');
    await assert.rejects(agent.admission.call('admission.keyring.unlock', hex(passkey)), { code: 'KEYRING_OWNER_ONLY' });
  } finally { await w.close(); }
});

test('Home observation policy keeps host-attested devices pending for verified admission', { timeout: 60_000 }, async () => {
  const w = await keyringWorld();
  try {
    const laptop = await w.participant();
    const policy = await laptop.session.authority.trust({source:'a'.repeat(64),accountId:'acct_owner'});
    assert.equal((await policy.materialized()).outcome, 'accepted');
    await laptop.admission.refresh();
    const phone = await w.participant();
    await phone.admission.refresh();
    await laptop.admission.refresh();
    await phone.admission.refresh();
    assert.equal(phone.session.isReader(phone.device.identity.publicKey), false,
      'an online administrator must not turn a host attestation into an independent grant after Home takes over device admission');
    assert.equal(laptop.admission.state.pending.find(entry => entry.publicKey === phone.device.identity.publicKey)?.reason, 'observation_required');

    // Agent authorization and an administrator's explicit approval remain independent grants.
    const { createSigningIdentity } = await import('@chronolog/peer-session');
    const signer = await createSigningIdentity();
    const agentDevice = await openApplicationDevice({ store: new MemoryStore(), create: true, managedSigner: signer });
    await w.host.grantAgent({ publicKey: signer.publicKey, wrapKey: agentDevice.wrapKey.publicKey, handle: 'atlas' });
    await agentDevice.close();
    await laptop.admission.refresh();
    assert.equal(laptop.session.isReader(signer.publicKey), true, 'host-attested agent retains its separate authorization');
    assert.equal(laptop.session.member(signer.publicKey).subject, 'agent');
    await laptop.admission.call('admission.approve', phone.device.identity.publicKey);
    await phone.admission.refresh();
    await until(() => phone.admission.state.phase === 'admitted', 'explicit administrator approval remains available');
    assert.equal(phone.session.member(phone.device.identity.publicKey).admittedBy, laptop.device.identity.publicKey);
  } finally { await w.close(); }
});

test('Home bridge admission preserves independent device authorization and rejects a revoked administrator', {timeout:60_000}, async()=>{
  const {createPhysicalSession}=await import('../../collaboration/test/physical-fixture.mjs');
  const {prepareHomeBridge}=await import('../../session/home-sharing.mjs');
  const domain=await import('../../docs/tutorial/templates/home/domain.mjs');
  const home=await createPhysicalSession({nativeAuthority:true,definition:domain.definition,imports:{'app/home':domain.imports['app/home']},topics:{home:domain.topics.home}});
  const w=await keyringWorld();
  try {
    await home.groups.create({topics:{homeAccess:domain.topics.homeAccess},imports:{'app/home-access':domain.imports['app/home-access']},memberPolicy:{members:['owner'],agents:false},members:[home.identity.publicKey]});
    const owner=await w.participant(),identity=await owner.admission.call('admission.sharing.identity');
    const grant=await authorizeHomeDevice(home,{target:owner.session.logId,...identity});
    const bridge=await prepareHomeBridge(home,owner.session.logId),id='ab'.repeat(32);
    await owner.admission.call('admission.sharing.enroll',{id,...bridge});
    const capsule=await home.openReceiveBridge({target:owner.session.logId,capsule:await owner.admission.call('admission.sharing.bridge',{id}),device:{publicKey:identity.publicKey,wrapKey:identity.wrapKey,generation:grant.generation}});
    assert.equal((await owner.admission.call('admission.sharing.unlock',{capsule,sourcePacket:bridge.packet})).phase,'admitted');
    assert.equal(owner.session.member(identity.publicKey).observation.projection.query.generation,grant.generation);
    const label=bridge.packet.certificate.result.value.mailboxVerifyKey;
    assert.equal(owner.session.isMember(label),false,'receive principal never has membership');
    const enrolled=await owner.admission.call('admission.keyring.enroll',secret(),{scope:'page'});
    assert.equal(enrolled.created,true,'ordinary standards passkeys remain available to an administrator');
    await home.rotateEpoch({group:bridge.sourceGroup});
    const changed=await prepareHomeBridge(home,owner.session.logId);
    await owner.admission.call('admission.sharing.receive',await exportHomeGrant(home,{generation:grant.generation,target:owner.session.logId,...identity}),changed.packet);
    assert.equal(owner.session.isAdministrator(identity.publicKey),true,'bridge rotation does not revoke the device grant');
    assert.ok((await owner.session.keysNeedsRotation()).staleMembers.includes(label));
    await revokeHomeDevice(home,grant.generation);
    await owner.admission.call('admission.sharing.receive',await exportHomeGrant(home,{generation:grant.generation,target:owner.session.logId,...identity}),(await prepareHomeBridge(home,owner.session.logId)).packet);
    const rejectedSecret=secret(),rejected=await deriveKeyringKeys(rejectedSecret,owner.session.logId);
    try {
      await assert.rejects(owner.admission.call('admission.keyring.enroll',rejectedSecret,{scope:'page'}),{code:'ADMINISTRATOR_REQUIRED'});
      assert.equal(owner.session.isAdministrator(identity.publicKey),false);
      assert.equal(owner.session.isMember(rejected.publicKey),false);
    } finally {rejected.wipe();rejectedSecret.fill(0);}
  } finally {await w.close();await home.close();}
});

test('public read access cannot turn a revoked observed member into a successful Home unlock', {timeout:60_000}, async()=>{
  const {createPhysicalSession}=await import('../../collaboration/test/physical-fixture.mjs');
  const domain=await import('../../docs/tutorial/templates/home/domain.mjs');
  const home=await createPhysicalSession({nativeAuthority:true,definition:domain.definition,imports:{'app/home':domain.imports['app/home']},topics:{home:domain.topics.home}});
  const w=await keyringWorld({privateLog:false});
  try{
    const owner=await w.participant();
    await owner.session.authority.trust({source:home.logId,accountId:'acct_owner',writer:true,administrator:false,publisher:false});
    await owner.admission.refresh();owner.admission.close();
    const child=await w.participant();
    const identity=await child.admission.call('admission.sharing.identity');
    const grant=await authorizeHomeDevice(home,{target:child.session.logId,publicKey:identity.publicKey,wrapKey:identity.wrapKey});
    grant.packet=await exportHomeGrant(home,{generation:grant.generation,target:child.session.logId,publicKey:identity.publicKey,wrapKey:identity.wrapKey});
    grant.requestId='11'.repeat(16);
    const unlocked=await child.admission.call('admission.sharing.unlock',grant);
    assert.equal(unlocked.phase,'admitted');
    assert.equal(child.session.isWriter(identity.publicKey),true,'public admission needs only verified source evidence, with original admission controller closed');
    await owner.session.observations.receive(grant.packet);
    await owner.session.observations.reconcile();
    await owner.session.mergeFacts(await child.session.exportFacts());
    const withdrawn=await owner.session.submit({awaitMaterialized:true,updates:[{topic:'$admission',input:{action:'setObservationSource',source:home.logId,policy:null}}]});
    assert.equal((await withdrawn.materialized()).outcome,'accepted');
    await child.session.mergeFacts(await owner.session.exportFacts());
    assert.equal(child.session.member(identity.publicKey),null);
    await owner.session.authority.trust({source:home.logId,accountId:'acct_owner',writer:true});
    await child.session.mergeFacts(await owner.session.exportFacts());
    grant.requestId='33'.repeat(16);
    assert.equal((await child.admission.call('admission.sharing.unlock',grant)).phase,'admitted','a new connection can reuse an unchanged source grant after target access is restored');
    // An independent target administrator installs a maintained member record;
    // the record remains visible with false effective roles when its source revokes.
    const admitted=await owner.session.admitMember({publicKey:identity.publicKey,wrapKey:identity.wrapKey,reader:true,writer:true,
      observation:{source:home.logId,projection:grant.packet.certificate.projection,expected:grant.packet.certificate.result.value}});
    assert.equal((await admitted.materialized()).outcome,'accepted');
    await child.session.mergeFacts(await owner.session.exportFacts());
    assert.equal(child.session.member(identity.publicKey).writer,true);
    await revokeHomeDevice(home,grant.generation);
    await child.admission.call('admission.sharing.receive',await exportHomeGrant(home,{generation:grant.generation,target:child.session.logId,publicKey:identity.publicKey,wrapKey:identity.wrapKey}));
    assert.equal(child.session.isReader(identity.publicKey),true,'public data remains readable without membership');
    assert.equal(child.session.member(identity.publicKey).reader,false,'retained member has no effective reader permission');
    assert.equal(child.session.isWriter(identity.publicKey),false);
    await assert.rejects(child.admission.call('admission.sharing.unlock',grant),{code:'ADMISSION_POLICY_REJECTED'});
    assert.equal(child.session.isWriter(identity.publicKey),false);
    const fresh=await authorizeHomeDevice(home,{target:child.session.logId,publicKey:identity.publicKey,wrapKey:identity.wrapKey});
    assert.notEqual(fresh.generation,grant.generation);
    fresh.requestId='22'.repeat(16);
    assert.equal((await child.admission.call('admission.sharing.unlock',fresh)).phase,'admitted');
    assert.equal(child.session.isWriter(identity.publicKey),true,'a fresh source generation permits explicit readmission');
  }finally{await w.close();await home.close();}
});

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
    assert.equal(phone.session.topic('$authority').recovery, null);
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
    assert.equal(laptop.session.topic('$authority').recovery, null);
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
