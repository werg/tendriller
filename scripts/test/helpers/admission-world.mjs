// Shared world for the admission tests (admission.test.mjs and admission-policy.test.mjs): a
// blind TopicKernel host double, real Chronolog sessions and a message reducer.
import { createApplicationSession, defineApplication, defineCommand, defineQuery, openApplicationDevice } from '@chronolog/peer-session';
import { createAdmission, openPageGenesis } from '../../../session/admission.mjs';
import { createAdmissionHost } from './admission-host.mjs';

export class MemoryStore {
  #map = new Map();
  async get(key) { return this.#map.get(key)?.slice() ?? null; }
  async put(key, value) { this.#map.set(key, value.slice()); }
  async delete(key) { this.#map.delete(key); }
  async initialize(entries) { for (const entry of entries) if (!this.#map.has(entry.key)) this.#map.set(entry.key, entry.value.slice()); }
}

export const MESSAGE_REDUCER = `
export default {
  reduce(state, tx) {
    const list = Array.isArray(state) ? [...state] : [];
    list.push({ text: tx.payload, author: tx.author, opId: tx.opId });
    return { ok: true, state: list, events: [{ topic: 'message', payload: tx.payload }] };
  },
  query(state) { return Array.isArray(state) ? state : []; },
};
`;

export const definition = defineApplication({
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

export const imports = { 'app/messages': MESSAGE_REDUCER };
export const topics = { messages: { module: 'app/messages' } };

export const until = async (predicate, label, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() > deadline) throw Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

export async function world({ owner } = {}) {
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

export const owner = { account: { accountId: 'acct_owner', email: 'owner@example.test' } };
export const relay = async (from, to) => {
  await to.session.mergeFacts(await from.session.exportFacts());
  await to.session.retryMaterialization();
};
export const messages = async participant => (await participant.session.readEvents({ topics: ['message'] })).events.map(event => event.payload);
