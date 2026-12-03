// Passkey self-admission (session/keyring.mjs + the admission controller's keyring actions) with
// real Chronolog sessions, ML-DSA-65 signatures, X-Wing lockboxes and the blind TopicKernel host
// double. A random 32-byte secret stands in for the passkey's per-page secret.
import test from 'node:test';
import assert from 'node:assert/strict';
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
  assert.equal(one.wrapKey.publicKey.length, 2432);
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
    assert.equal(box.suite, 'hpke-xwing-aes256gcm', 'the device holds its own post-quantum lockbox');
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
    const policy = await laptop.session.observations.trustDevices({
      source: 'a'.repeat(64), policy: { topic: '$devices', accountId: 'acct_owner' },
    });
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

test('Home enrollment settles current device evidence and refuses a revoked administrator', { timeout: 60_000 }, async () => {
  const { createPhysicalSession } = await import('../../collaboration/test/physical-fixture.mjs');
  const { prepareHomeCustody } = await import('../../session/home-sharing.mjs');
  const domain = await import('../../docs/tutorial/templates/home/domain.mjs');
  const home = await createPhysicalSession({
    definition: domain.definition, imports: { 'app/home': domain.imports['app/home'] }, topics: { home: domain.topics.home },
  });
  const w = await keyringWorld();
  try {
    await home.groups.create({
      topics: { homeRecovery: domain.topics.homeRecovery }, imports: { 'app/home-recovery': domain.imports['app/home-recovery'] },
      memberPolicy: { members: ['owner'] }, members: [home.identity.publicKey],
    });
    const owner = await w.participant();
    const identity = await owner.admission.call('admission.sharing.identity');
    const initialCustody = await prepareHomeCustody(home, owner.session.logId);
    const initialSecret = secret();
    await owner.admission.call('admission.keyring.enroll', initialSecret, { scope: 'home', custody: initialCustody });
    await owner.admission.call('admission.sharing.configure', { source: home.logId });
    const grant = await home.observations.authorizeDevice({ target: owner.session.logId, publicKey: identity.publicKey, wrapKey: identity.wrapKey });
    const currentCustody = await prepareHomeCustody(home, owner.session.logId);
    assert.equal((await owner.admission.call('admission.sharing.unlock', { ...grant, secret: initialSecret, custodyPacket: currentCustody.packet })).phase, 'admitted');
    initialSecret.fill(0);
    assert.equal(owner.session.isAdministrator(identity.publicKey), true);

    // Another authenticated source projection advances the required replay coverage.
    // The existing grant has to be recomputed against that coverage before use.
    const later = await home.observations.authorizeDevice({ target: owner.session.logId, publicKey: identity.publicKey, wrapKey: identity.wrapKey });
    const custody = await prepareHomeCustody(home, owner.session.logId);
    await owner.session.observations.receive(later.packet);
    assert.equal(owner.session.isAdministrator(identity.publicKey), false, 'the old grant cannot be used while its source coverage is reconciling');
    let enrolled;
    try { enrolled = await owner.admission.call('admission.keyring.enroll', secret(), { scope: 'home', custody }); }
    catch (error) {
      // Preserve the original failure while exposing whether an awaited read changes
      // the authority snapshot. Never retry enrollment or substitute cached rights.
      const summarize = member => member === null || member === undefined ? null : ({ administrator: member.administrator, generation: member.observation?.expected?.generation });
      const details = { before: summarize(owner.session.member(identity.publicKey)), revision: owner.session.revision(), status: owner.session.status };
      try {
        const roster = (await owner.session.query('$admission', { kind: 'roster' })).value;
        details.queried = summarize(roster.members.find(member => member.publicKey === identity.publicKey));
        details.after = summarize(owner.session.member(identity.publicKey));
        details.afterRevision = owner.session.revision();
        const source = (await home.query('$devices', { generation: grant.generation })).value;
        details.sourceGrant = { valid: source?.valid, generation: source?.generation };
      } catch (inspection) { details.inspectionError = inspection.code ?? inspection.message; }
      console.error('Home enrollment authority failure', JSON.stringify(details, (_key, value) => typeof value === 'bigint' ? value.toString() : value));
      throw error;
    }
    assert.equal(enrolled.created, true);
    assert.equal(owner.session.isAdministrator(identity.publicKey), true);
    assert.equal(owner.session.member(identity.publicKey).observation.expected.generation, grant.generation, 'reconciliation preserves the independent device grant');
    assert.equal(owner.session.isReader(enrolled.keyring), true);

    await home.observations.revokeDevice(grant.generation);
    const revokedCustody = await prepareHomeCustody(home, owner.session.logId);
    const rejectedSecret = secret();
    const rejectedKeys = await deriveKeyringKeys(rejectedSecret, owner.session.logId);
    try {
      await assert.rejects(owner.admission.call('admission.keyring.enroll', rejectedSecret, { scope: 'home', custody: revokedCustody }), { code: 'ADMINISTRATOR_REQUIRED' });
      assert.equal(owner.session.isAdministrator(identity.publicKey), false, 'current revocation is never replaced with cached administrator authority');
      assert.equal(owner.session.isMember(rejectedKeys.publicKey), false, 'a revoked administrator cannot enroll a new recovery key');
    } finally { rejectedKeys.wipe(); rejectedSecret.fill(0); }
  } finally { await w.close(); await home.close(); }
});

test('public read access cannot turn a revoked observed member into a successful Home unlock', {timeout:60_000}, async()=>{
  const {createPhysicalSession}=await import('../../collaboration/test/physical-fixture.mjs');
  const {prepareHomeCustody}=await import('../../session/home-sharing.mjs');
  const domain=await import('../../docs/tutorial/templates/home/domain.mjs');
  const home=await createPhysicalSession({definition:domain.definition,imports:{'app/home':domain.imports['app/home']},topics:{home:domain.topics.home}});
  const w=await keyringWorld({privateLog:false});
  try{
    await home.groups.create({topics:{homeRecovery:domain.topics.homeRecovery},imports:{'app/home-recovery':domain.imports['app/home-recovery']},memberPolicy:{members:['owner']},members:[home.identity.publicKey]});
    const owner=await w.participant();
    await owner.session.observations.trustDevices({source:home.logId,policy:{topic:'$devices',accountId:'acct_owner',reader:true,writer:true,administrator:false,publisher:false}});
    await owner.admission.refresh();owner.admission.close();
    const child=await w.participant();
    const identity=await child.admission.call('admission.sharing.identity');
    const grant=await home.observations.authorizeDevice({target:child.session.logId,publicKey:identity.publicKey,wrapKey:identity.wrapKey});
    const custody=await prepareHomeCustody(home,child.session.logId);
    grant.packet=await home.observations.share('grant-'+grant.generation,child.session.logId);
    const unlocked=await child.admission.call('admission.sharing.unlock',grant);
    assert.equal(unlocked.phase,'admitted');
    assert.equal(child.session.isWriter(identity.publicKey),true,'public admission needs only verified source evidence, with original admission controller closed');
    await owner.session.observations.receive(custody.packet);
    await owner.session.observations.receive(grant.packet);
    await owner.session.observations.reconcile();
    // An independent target administrator installs a maintained member record;
    // the record remains visible with false effective roles when its source revokes.
    const admitted=await owner.session.admitMember({publicKey:identity.publicKey,wrapKey:identity.wrapKey,reader:true,writer:true,
      observation:{source:home.logId,projection:grant.packet.certificate.projection,expected:grant.packet.certificate.result.value,exportName:'grant-'+grant.generation}});
    assert.equal((await admitted.materialized()).outcome,'accepted');
    await child.session.mergeFacts(await owner.session.exportFacts());
    assert.equal(child.session.member(identity.publicKey).writer,true);
    await home.observations.revokeDevice(grant.generation);
    await child.admission.call('admission.sharing.receive',await home.observations.share('grant-'+grant.generation,child.session.logId),(await prepareHomeCustody(home,child.session.logId)).packet);
    assert.equal(child.session.isReader(identity.publicKey),true,'public data remains readable without membership');
    assert.equal(child.session.member(identity.publicKey).reader,false,'retained member has no effective reader permission');
    assert.equal(child.session.isWriter(identity.publicKey),false);
    await assert.rejects(child.admission.call('admission.sharing.unlock',{secret:hex(secret()),...grant,custodyPacket:custody.packet}),{code:'ADMISSION_POLICY_REJECTED'});
    assert.equal(child.session.isWriter(identity.publicKey),false);
    const fresh=await home.observations.authorizeDevice({target:child.session.logId,publicKey:identity.publicKey,wrapKey:identity.wrapKey});
    assert.notEqual(fresh.generation,grant.generation);
    assert.equal((await child.admission.call('admission.sharing.unlock',fresh)).phase,'admitted');
    assert.equal(child.session.isWriter(identity.publicKey),true,'a fresh source generation permits explicit readmission');
  }finally{await w.close();await home.close();}
});
