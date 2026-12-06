import { createApplicationSession, defineApplication, defineCommand, defineQuery, openApplicationDevice } from '@chronolog/peer-session';
import { createAdmission, openPageGenesis } from '../../../session/admission.mjs';
import { createAdmissionHost } from './admission-host.mjs';

import { MemoryBytesStore as MemoryStore } from '@chronolog/peer-session/kernel';
export { MemoryStore };

const MESSAGE_REDUCER = `
export default {
  reduce(state, tx) {
    const list = Array.isArray(state) ? [...state] : [];
    list.push({ text: tx.payload.arguments, author: tx.author, operationId: tx.operationId, authorTimestampMs: tx.authorTimestampMs });
    return { ok: true, state: list, events: [{ topic: 'message', payload: tx.payload.arguments }] };
  },
  query(state) { return { events: (state ?? []).map(item => ({ ...item, topic: 'message', payload: item.text })), hasMore: false, cursor: '' }; },
};
`;
const definition = defineApplication({
  id: 'keyring-test', version: '1',
  commands: { say: defineCommand({ description: 'Say', input: { type: 'string' }, topic: 'messages', command: 'say' }) },
  queries: { messages: defineQuery({ description: 'Messages', input: { type: 'null' }, topic: 'messages', query: 'messages' }) },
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

export async function keyringWorld({ privateLog = true, nativeHome = false, recoveryBackup } = {}) {
  const host = await createAdmissionHost();
  const opened = [];
  async function participant({ principal = owner, subject = 'device', create = true, signer, admissionOptions = {} } = {}) {
    const store = new MemoryStore();
    const device = await openApplicationDevice({ store, create: true, ...(signer ? { managedSigner: signer } : {}) });
    const peers = { ...host.client(principal), ...(recoveryBackup ? {recoveryBackup} : {}) };
    const genesis = await openPageGenesis({
      store: device.store, identity: device.identity, wrapKey: device.wrapKey,
      peers, applicationId: host.state.applicationId, create, imports, topics, privateLog,
      ...(nativeHome ? { authorityPolicy: { format: 'chronolog-authority/v1', threshold: 1, controllers: [device.identity.publicKey] } } : {}),
    });
    const session = await createApplicationSession({
      device, definition, genesis: genesis.genesisBytes, casNodes: genesis.casNodes,
      ...(genesis.epoch0Key ? { epochKeys: new Map([[0, genesis.epoch0Key]]) } : {}),
    });
    if (genesis.publicOps.length || genesis.checkpoints?.length) {
      await session.mergeFacts({publicOps:genesis.publicOps, evidence:genesis.checkpoints ?? [], encryptedEnvelopes:[], casNodes:[], retentions:[]});
    }
    const admission = createAdmission(session, { peers, wrapKey: device.wrapKey, store: device.store, subject, memberIntervalMs: 50, waitingIntervalMs: 20, ...admissionOptions });
    const value = { device, session, admission, peers, close: async () => { admission.close(); await session.close(); } };
    opened.push(value);
    return value;
  }
  return { host, participant, close: async () => { for (const value of opened.splice(0).reverse()) await value.close().catch(() => {}); } };
}
