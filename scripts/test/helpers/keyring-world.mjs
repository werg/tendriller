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
export const until = async (predicate, label, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() > deadline) throw Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

export async function keyringWorld({ privateLog = true } = {}) {
  const host = await createAdmissionHost();
  const opened = [];
  async function participant({ principal = owner, subject = 'device', create = true, signer, admissionOptions = {} } = {}) {
    const store = new MemoryStore();
    const device = await openApplicationDevice({ store, create: true, ...(signer ? { managedSigner: signer } : {}) });
    const peers = host.client(principal);
    const genesis = await openPageGenesis({
      store: device.store, identity: device.identity, wrapKey: device.wrapKey, pqWrapKey: device.pqWrapKey?.publicKey,
      peers, applicationId: host.state.applicationId, create, imports, topics, privateLog,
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
