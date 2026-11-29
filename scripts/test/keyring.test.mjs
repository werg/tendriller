// Passkey self-admission (session/keyring.mjs + the admission controller's keyring actions) with
// real Chronolog sessions, Ed25519 signatures, X-Wing lockboxes and the blind TopicKernel host
// double. A random 32-byte secret stands in for the passkey's per-page secret.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createApplicationSession, defineApplication, defineCommand, defineQuery, keyedMapGet, openApplicationDevice,
} from '@chronolog/peer-session';
import { createAdmission, deriveKeyringKeys, keyringMemberRecord, keyringPrfSalt, keyringScopeOf, openPageGenesis } from '../../session/admission.mjs';
import { createAdmissionHost } from './helpers/admission-host.mjs';

class MemoryStore {
  #map = new Map();
  async get(key) { return this.#map.get(key)?.slice() ?? null; }
  async put(key, value) { this.#map.set(key, value.slice()); }
  async delete(key) { this.#map.delete(key); }
  async initialize(entries) { for (const entry of entries) if (!this.#map.has(entry.key)) this.#map.set(entry.key, entry.value.slice()); }
}

const MESSAGE_REDUCER = `
export default {
  reduce(state, tx) {
    const list = Array.isArray(state) ? [...state] : [];
    list.push({ text: tx.payload, author: tx.author });
    return { ok: true, state: list, events: [{ topic: 'message', payload: tx.payload }] };
  },
  query(state) { return Array.isArray(state) ? state : []; },
};
`;
const definition = defineApplication({
  id: 'keyring-test', version: '1',
  commands: { say: defineCommand({ description: 'Say', input: { type: 'string' }, prepare: text => [{ topic: 'messages', input: text }] }) },
  queries: { messages: defineQuery({ description: 'Messages', input: { type: 'null' }, read: view => view.readEvents() }) },
});
const imports = { 'app/messages': MESSAGE_REDUCER };
const topics = { messages: { module: 'app/messages' } };
const owner = { account: { accountId: 'acct_owner', email: 'owner@example.test' } };
const secret = () => crypto.getRandomValues(new Uint8Array(32));
const hex = bytes => Buffer.from(bytes).toString('hex');

const until = async (predicate, label, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() > deadline) throw Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

async function world() {
  const host = await createAdmissionHost();
  const opened = [];
  async function participant({ principal = owner, subject = 'device', create = true, signer, admissionOptions = {} } = {}) {
    const store = new MemoryStore();
    const device = await openApplicationDevice({ store, create: true, ...(signer ? { managedSigner: signer } : {}) });
    const peers = host.client(principal);
    const genesis = await openPageGenesis({
      store: device.store, identity: device.identity, wrapKey: device.wrapKey, pqWrapKey: device.pqWrapKey?.publicKey,
      peers, applicationId: host.state.applicationId, create, imports, topics,
    });
    const session = await createApplicationSession({
      device, definition, genesis: genesis.genesisBytes, casNodes: genesis.casNodes, publicOps: genesis.publicOps,
      ...(genesis.epoch0Key ? { epochKeys: new Map([[0, genesis.epoch0Key]]) } : {}),
    });
    const admission = createAdmission(session, { peers, wrapKey: device.wrapKey, store: device.store, subject, memberIntervalMs: 50, waitingIntervalMs: 20, ...admissionOptions });
    const value = { device, session, admission, peers, close: async () => { admission.close(); await session.close(); } };
    opened.push(value);
    return value;
  }
  return { host, participant, close: async () => { for (const value of opened.splice(0).reverse()) await value.close().catch(() => {}); } };
}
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
  const w = await world();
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
  const w = await world();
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
  const w = await world();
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
