// Passkey self-admission (session/keyring.mjs + the admission controller's keyring actions) with
// real Chronolog sessions, Ed25519 signatures, X-Wing lockboxes and the blind TopicKernel host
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
  assert.equal(one.pqWrapKey.publicKey, two.pqWrapKey.publicKey);
  assert.equal(one.pqWrapKey.publicKey.length, 2432);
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

test('Home links, resumes an interrupted rotation, and retires only that child keyring', async () => {
  const { homeCommand } = await import('../../tools/cli/lib/home.mjs');
  const { createPhysicalSession } = await import('../../collaboration/test/physical-fixture.mjs');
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
    const child = await w.participant();
    await until(() => child.admission.state.keyringEnroll, 'child ready for enrollment');
    const pages = { home: { id: 'my-home' }, child: { id: 'my-child', bare_url: 'https://child.example/' } };
    const workspace = {
      config: { pages },
      page: async slug => pages[slug],
      client: async () => ({ home: { get: async () => ({ home: { account: pages.home, orgs: [] } }) } }),
    };
    let detached = 0, interrupt = false;
    const extensions = { async call(name, args) {
      if (interrupt && name === 'admission.keyring.remove') throw Error('Child unavailable');
      return child.admission.call(name, ...args);
    } };
    const attach = async (_, id) => ({
      session: id === pages.home.id ? home : { applicationId: 'native-endpoint', extensions },
      async detach() { detached++; },
    });
    const run = (action, flags = {}) => homeCommand(workspace, [action, 'child'], flags, { attach });
    const read = async () => (await home.query('homeRecovery', { logId: child.session.logId })).value;
    assert.equal((await run('link')).enrolled, true);
    const original = await read();
    assert.equal(original.pending, false);
    assert.ok(child.session.isMember(original.keyring));
    assert.ok(!JSON.stringify((await home.query('directory')).value).includes(original.secret));
    interrupt = true;
    await assert.rejects(run('rotate'), /Child unavailable/u);
    const pending = await read();
    assert.equal(pending.pending, true);
    assert.equal(pending.previous, original.keyring);
    assert.notEqual(pending.secret, original.secret);
    interrupt = false;
    await run('rotate');
    const active = await read();
    assert.equal(active.secret, pending.secret);
    assert.equal(active.pending, false);
    assert.ok(child.session.isMember(active.keyring));
    assert.equal(child.session.isMember(original.keyring), false);
    assert.equal(detached, 6);
  } finally { await w.close(); await home.close(); }
});
