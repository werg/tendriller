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

const until = async (predicate, label, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

/** A blind sync-v3 host: stores fact bytes per scope by id, no verification. */
function memoryHost({ getMeta } = {}) {
  const facts = { control: new Map(), mailbox: new Map() };
  const store = {
    ...(getMeta ? { getMeta } : {}),
    async listIds(scope) { return [...facts[scope].keys()]; },
    async getFacts(scope, ids) { return ids.filter(id => facts[scope].has(id)).map(id => facts[scope].get(id)); },
    async putFacts(scope, items) { for (const item of items) facts[scope].set(item.id, item); return { accepted: items.length }; },
  };
  return { facts, handler: createHttpSyncHandler({ store, basePath: '/_tendril' }) };
}

test('host sync follows complete CAS digests without splitting post-quantum keys and proofs', async () => {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({ privateLog: false,
    creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true },
    imports: { 'app/notes': REDUCER }, topics: { notes: { module: 'app/notes' } },
  });
  const session = await createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes, definition });
  const digest = 'fe'.repeat(32), requested = new Set(), host = memoryHost();
  const observed = new Proxy(session, { get(target, key) {
    if (key === 'exportCasNodes') return (roots, ...options) => {
      for (const root of roots) requested.add(root);
      return target.exportCasNodes(roots, ...options);
    };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  let handle;
  try {
    await (await session.command('say', JSON.stringify({ publicKey: 'ab'.repeat(1952), wrapKey: 'cd'.repeat(1216),
      signature: 'ef'.repeat(3309), content: `cas:sha256-${digest}` }))).materialized();
    handle = acquireHostSync(observed, { syncEndpoint: { baseUrl: 'https://host.test/_tendril',
      fetch: (url, init) => host.handler(new Request(url, init)) } });
    await handle.synchronize();
    assert.ok(requested.has(digest), 'the complete named CAS digest still reaches the exporter');
    for (const prefix of ['ab', 'cd', 'ef']) assert.equal(requested.has(prefix.repeat(32)), false,
      'a long cryptographic value never becomes a sequence of false content addresses');
  } finally { handle?.release(); await session.close(); }
});

test('successful mailbox rounds publish changed trim evidence locally, and releasing the link is idempotent', async () => {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({ privateLog: true,
    creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true },
  });
  const session = await createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key]]) });
  let trimmed = 2, bytes = 100;
  const host = memoryHost({ getMeta: scope => scope === 'mailbox'
    ? { mailboxTrimmed: trimmed, mailboxBytes: bytes, mailboxMaxBytes: 1000, mailboxItems: 1, mailboxMaxItems: 10 } : {} });
  const handle = acquireHostSync(session, { syncEndpoint: {
    baseUrl: 'https://host.test/_tendril', fetch: (url, init) => host.handler(new Request(url, init)),
  } });
  try {
    await handle.synchronize();
    const first = session.status.extensions.hostStorage;
    assert.deepEqual(first, { state: 'trimmed', trimmed: 2, bytes: 100, maxBytes: 1000, items: 1, maxItems: 10, unavailable: 0 });
    bytes = 200;
    await handle.synchronize();
    assert.deepEqual(session.status.extensions.hostStorage, first, 'the same trim count produces no status change');
    trimmed++;
    await handle.synchronize();
    assert.deepEqual(session.status.extensions.hostStorage, { ...first, trimmed: 3, bytes: 200 });
    assert.doesNotThrow(() => { handle.release(); handle.release(); });
  } finally { handle.release(); await session.close(); }
});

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

test('after a snapshot import a round fetches only envelopes it does not cover; the covered ones follow in the background', async () => {
  const { readSnapshotBundleHeader } = await import('@chronolog/peer-session/kernel');
  const { onHostRound } = await import('../../session/host-sync.mjs');
  const writerDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const freshDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const seed = device => ({ publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true });
  const created = await createLogGenesis({
    creator: { ...seed(writerDevice), administrator: true, publisher: true }, members: [seed(freshDevice)],
    privateLog: true, imports: { 'app/notes': REDUCER }, topics: { notes: { module: 'app/notes' } },
  });
  const open = device => createApplicationSession({
    device, genesis: created.genesisBytes, casNodes: created.casNodes, definition, epochKeys: new Map([[0, created.epoch0Key]]),
  });
  const writer = await open(writerDevice);
  const fresh = await open(freshDevice);
  const host = memoryHost();
  // Every mailbox reply, in order: how many envelopes the host sent.
  const replies = [];
  const fetch = async (url, init) => {
    const response = await host.handler(new Request(url, init));
    if (!String(url).endsWith('/sync/mailbox')) return response;
    const bytes = new Uint8Array(await response.arrayBuffer());
    replies.push(decodeHttpSyncPayload(bytes).push.length);
    return new Response(bytes, { status: response.status, headers: response.headers });
  };
  const peers = { syncEndpoint: { baseUrl: 'https://host.test/_tendril', fetch } };
  const writerSync = acquireHostSync(writer, peers);
  let handle;
  try {
    for (let n = 0; n < 6; n++) await (await writer.command('say', `covered ${n}`)).materialized();
    const bundle = await writer.exportMaterializedSnapshot();
    for (let n = 0; n < 2; n++) await (await writer.command('say', `newer ${n}`)).materialized();
    await writerSync.synchronize();
    const hosted = host.facts.mailbox.size;
    const header = await readSnapshotBundleHeader(bundle, writer.logId);
    assert.ok(header.envelopes.count >= 6 && hosted - header.envelopes.count === 2, 'the host holds the covered history and two newer envelopes');

    assert.equal(await fresh.importMaterializedSnapshot(bundle), true, 'adopted provisionally');
    const rounds = [];
    onHostRound(fresh, round => rounds.push(round));
    handle = acquireHostSync(fresh, peers);
    handle.coverMailbox(header.envelopes.ids);
    replies.length = 0;
    await handle.synchronize();
    assert.equal(replies.reduce((sum, n) => sum + n, 0), 2, 'the round downloads only the two envelopes the snapshot does not cover');
    assert.equal(rounds.at(-1).mailbox.converged, true, 'and proves the mailbox converged');
    assert.equal(rounds.at(-1).mailbox.pulled, 2);
    assert.ok(Number.isSafeInteger(rounds.at(-1).requests.mailbox), 'the round names its last mailbox request');
    assert.deepEqual((await fresh.query('notes')).value.length, 8, 'the snapshot plus the newer envelopes: everything reads at once');

    // The covered envelopes follow, so the provisional snapshot can be verified by replay.
    await until(() => fresh.factIds('private').size === hosted, 'covered envelopes fetched in the background');
    await fresh.settleProvisionalSnapshot().catch(() => {});
    assert.equal(fresh.snapshotProvisional, false, 'the replay settled the snapshot');
    assert.deepEqual(fresh.status.snapshotRejections ?? [], []);
    replies.length = 0;
    await handle.synchronize();
    assert.deepEqual(replies, [0], 'afterwards a round is the ordinary reconcile, with nothing to fetch');
  } finally {
    handle?.release(); writerSync.release();
    await fresh.close(); await writer.close();
  }
});
