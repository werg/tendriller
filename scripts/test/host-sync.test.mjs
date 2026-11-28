// session/host-sync.mjs against a real Chronolog sync-v3 handler over an in-memory store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplicationSession, createLogGenesis, defineApplication, defineCommand, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createHttpSyncHandler, decodeHttpSyncPayload } from '@chronolog/peer-session/mirror';
import { acquireHostSync } from '../../session/host-sync.mjs';

const REDUCER = `export default {
  reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), tx.payload], events: [] }; },
  query(state) { return Array.isArray(state) ? state : []; },
};`;
const definition = defineApplication({ id: 'host-sync-test', version: '1', commands: {
  say: defineCommand({ description: 'Say', input: { type: 'string' }, prepare: text => [{ topic: 'notes', input: text }] }),
}, queries: {} });

/** A blind sync-v3 host: stores fact bytes per scope by id, no verification. */
function memoryHost() {
  const facts = { control: new Map(), mailbox: new Map() };
  const store = {
    async listIds(scope) { return [...facts[scope].keys()]; },
    async getFacts(scope, ids) { return ids.filter(id => facts[scope].has(id)).map(id => facts[scope].get(id)); },
    async putFacts(scope, items) { for (const item of items) facts[scope].set(item.id, item); return { accepted: items.length }; },
  };
  return { facts, handler: createHttpSyncHandler({ store, basePath: '/_tendril' }) };
}

test('a synchronize() called mid-round includes facts authored just before the call', async () => {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({
    creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    privateLog: false, imports: { 'app/notes': REDUCER }, topics: { notes: { module: 'app/notes' } },
  });
  const session = await createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes, definition });
  const host = memoryHost();
  // The round's first push request is held open: its body was built before the new fact existed.
  let release, holding = false, heldStarted;
  const held = new Promise(resolve => { release = resolve; });
  const pushing = new Promise(resolve => { heldStarted = resolve; });
  const fetch = async (url, init) => {
    const push = init?.body instanceof Uint8Array ? decodeHttpSyncPayload(init.body).push ?? [] : [];
    if (!holding && push.length) { holding = true; heldStarted(); await held; }
    return host.handler(new Request(url, init));
  };
  const handle = acquireHostSync(session, { syncEndpoint: { baseUrl: 'https://host.test/_tendril', fetch } });
  try {
    // Genesis-era facts give the first round something to push.
    await (await session.command('say', 'before the round', { operationId: 'before-1' })).materialized();
    const first = handle.synchronize();
    await pushing;
    const authored = await session.command('say', 'authored while a round runs', { operationId: 'mid-round-1' });
    await authored.materialized();
    const local = (await session.exportFacts()).publicOps.length;
    const second = handle.synchronize();
    release();
    await second;
    const hosted = host.facts.control.size + host.facts.mailbox.size;
    assert.ok(hosted >= local, `every local fact (${local}) is on the host when the mid-round synchronize() resolves (host has ${hosted})`);
    await first;
  } finally {
    handle.release();
    await session.close();
  }
});
