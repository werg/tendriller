// Admission of a never-opened device that adopted a member's control bundle provisionally: its
// membership waits for its own background control replay, whose completion is a status notice
// only. A pushed admission that lands meanwhile must admit it once the replay settles, without
// waiting for a poll. Real Chronolog sessions against the in-memory blind admission host.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex, createApplicationSession, defineApplication, defineCommand, defineQuery, openApplicationDevice } from '@chronolog/peer-session';
import { createAdmission, enrollEarly, openPageGenesis } from '../../session/admission.mjs';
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
    list.push({ text: tx.payload, author: tx.author, opId: tx.opId });
    return { ok: true, state: list, events: [{ topic: 'message', payload: tx.payload }] };
  },
  query(state) { return Array.isArray(state) ? state : []; },
};
`;

const definition = defineApplication({
  id: 'admission-test',
  version: '1',
  commands: {
    say: defineCommand({
      description: 'Say',
      input: { type: 'string' },
      prepare: text => [{ topic: 'messages', input: text }],
    }),
  },
  queries: {
    messages: defineQuery({
      description: 'Messages',
      input: { type: 'null' },
      read: view => view.readEvents(),
    }),
  },
});

const imports = { 'app/messages': MESSAGE_REDUCER };
const topics = { messages: { module: 'app/messages' } };

const until = async (predicate, label, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() > deadline) throw Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

async function world({ owner } = {}) {
  const host = await createAdmissionHost({ ...(owner ? { owner } : {}) });
  const opened = [];
  // `pq`: pass the device's X-Wing key like the browser bootstrap does (PQ epoch lockboxes).
  async function participant({ principal, subject = 'device', create = true, signer, store = new MemoryStore(), ownerGrant, pq = false, offline = null, wrapPeers = value => value, admissionOptions = {}, genesisOptions = {} } = {}) {
    const device = await openApplicationDevice({ store, create: true, ...(signer ? { managedSigner: signer } : {}) });
    const wrapKey = device.wrapKey;
    const base = host.client(principal);
    // `offline.value = true` cuts this participant's host sync (control facts), like a lost network.
    // `offline.inFlight` counts host requests sent before the cut that have not answered yet.
    const peers = offline ? Object.freeze({ ...base, syncEndpoint: Object.freeze({ baseUrl: base.syncEndpoint.baseUrl,
      fetch: (url, init) => {
        if (offline.value) return Promise.reject(Object.assign(new Error('offline'), { code: 'OFFLINE' }));
        offline.inFlight = (offline.inFlight ?? 0) + 1;
        return base.syncEndpoint.fetch(url, init).finally(() => { offline.inFlight--; });
      } }) }) : wrapPeers(base);
    const openedGenesis = await openPageGenesis({
      store: device.store,
      identity: device.identity,
      wrapKey,
      ...(pq && device.pqWrapKey?.publicKey ? { pqWrapKey: device.pqWrapKey.publicKey } : {}),
      peers,
      applicationId: host.state.applicationId,
      create,
      imports,
      topics,
      ...(ownerGrant ? { ownerGrant } : {}),
      ...genesisOptions,
    });
    const session = await createApplicationSession({
      device,
      definition,
      genesis: openedGenesis.genesisBytes,
      casNodes: openedGenesis.casNodes,
      publicOps: openedGenesis.publicOps,
      ...(openedGenesis.epoch0Key ? { epochKeys: new Map([[0, openedGenesis.epoch0Key]]) } : {}),
    });
    const admission = createAdmission(session, {
      peers,
      wrapKey,
      store: device.store,
      subject,
      memberIntervalMs: 50,
      waitingIntervalMs: 20,
      ...admissionOptions,
    });
    const value = {
      device,
      session,
      admission,
      peers,
      created: openedGenesis.created,
      wrapKey,
      store,
      close: async () => { admission.close(); await session.close(); },
    };
    opened.push(value);
    return value;
  }
  const close = async () => { for (const value of opened.splice(0).reverse()) await value.close().catch(() => {}); };
  return { host, participant, close };
}

const owner = { account: { accountId: 'acct_owner', email: 'owner@example.test' } };

test('an admission pushed while the adopted control bundle is still replaying admits the device without waiting for a poll', async () => {
  const w = await world();
  try {
    // `verify`: a member's control bundle is adopted provisionally and verified by a replay.
    const admin = await w.participant({ principal: owner, admissionOptions: { memberIntervalMs: 0 }, genesisOptions: { snapshotTrust: 'verify' } });
    await until(() => admin.admission.state.phase === 'admitted', 'creator admitted');
    // Earlier admissions, so the bundle covers a real control history.
    for (let i = 0; i < 6; i++) {
      const earlier = await openApplicationDevice({ store: new MemoryStore(), create: true });
      await (await admin.session.admitMember({ publicKey: earlier.identity.publicKey, wrapKey: earlier.wrapKey.publicKey, reader: true, writer: false })).materialized();
    }
    await admin.admission.refresh();
    const controlBundle = await admin.session.exportControlSnapshot({ minOps: 1 });
    assert.ok(controlBundle?.byteLength, 'the member sealed a control bundle');
    const store = new MemoryStore();
    const device = await openApplicationDevice({ store, create: true });
    const peers = w.host.client(owner);
    const applicationId = w.host.state.applicationId;
    // Boot: the device enrolls beside its genesis bootstrap; the member (the agent) admits it
    // right after, while the device's session is still opening.
    const enrollment = enrollEarly({ store: device.store, identity: device.identity, wrapKey: device.wrapKey.publicKey, peers, applicationId });
    const opened = await openPageGenesis({ store: device.store, identity: device.identity, wrapKey: device.wrapKey, peers, applicationId, create: false, imports, topics });
    await enrollment;
    await admin.admission.refresh();
    assert.ok(admin.session.isMember(device.identity.publicKey), 'the member admitted it');
    const facts = await admin.session.exportPublicControlFacts();
    const bootstrapped = new Set(opened.publicOps.map(op => bytesToHex(op)));
    const admitting = facts.publicOps.map(op => bytesToHex(op)).filter(op => !bootstrapped.has(op));
    assert.ok(admitting.length >= 1, 'the admitting commit is newer than the bootstrap');
    // Deterministic: the bundle's replay cannot settle before the ops it covers arrive, and the
    // device's own control rounds stay unanswered, so only the push and the replay can admit it.
    const held = Object.freeze({ ...peers, syncEndpoint: Object.freeze({ ...peers.syncEndpoint,
      fetch: (url, init) => String(url).endsWith('/sync/control') ? new Promise(() => {}) : peers.syncEndpoint.fetch(url, init) }) });
    const session = await createApplicationSession({ device, applicationId, definition, genesis: opened.genesisBytes, casNodes: opened.casNodes });
    assert.equal(await session.importControlSnapshot(controlBundle), true);
    const admission = createAdmission(session, { peers: held, wrapKey: device.wrapKey, store: device.store, initialControlRevision: opened.controlRevision, enrollment,
      waitingIntervalMs: 60_000, pushedWaitingIntervalMs: 60_000, nudgeIntervalMs: 0 });
    try {
      const before = session.factIds('public').size;
      admission.notify({ type: 'admitted', rev: 'a1b2c3d4e5f6.900.0.0.0', publicOps: admitting, casNodes: [] });
      await until(() => session.factIds('public').size >= before + admitting.length, 'the pushed admission merged', 3_000);
      assert.equal(session.status.controlSnapshot, 'provisional', 'precondition: the control replay is still running');
      assert.notEqual(admission.state.phase, 'admitted', 'precondition: membership waits for the replay');
      // The page bootstrap's ops (the ones the bundle covers) arrive after the push.
      await session.mergeFacts({ publicOps: opened.publicOps, encryptedEnvelopes: [], casNodes: opened.casNodes, retentions: [], evidence: [] });
      await until(() => admission.state.phase === 'admitted', 'admitted once the replay settles', 3_000);
      assert.equal(session.status.canAuthor, true);
    } finally { admission.close(); await session.close(); }
  } finally { await w.close(); }
});
