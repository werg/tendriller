// First data on a first visit: a cold device renders the host's snapshot bundle as soon as its
// page keys arrive, before the session is current (`status.extensions.history`) and before the
// envelopes newer than the snapshot fold; a disproved snapshot re-derives every view and the
// saved live-view copy; a reload re-adopts a still-provisional snapshot (Chronolog stores it).
// Real Chronolog sessions, participation and history tracking against an in-memory sync-v3
// host; the live view reads like the starter templates (`adoptedSnapshotReads`) through a
// delayed proxy, like a tab whose `readView` crosses the Worker port.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bytesToHex, createApplicationSession, createLiveView, createLogGenesis, decodeSignedOperation, defineApplication, defineCommand, openApplicationDevice, operationIdDigest } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createHttpSyncHandler } from '@chronolog/peer-session/mirror';
import { encodeSnapshotBundle, openSnapshotBundle, snapshotCoverage } from '@chronolog/peer-session/testing';
import { participateApplication } from '../../session/participation.mjs';
import { trackHistory } from '../../session/history.mjs';
import { synchronizeHost } from '../../session/host-sync.mjs';
import { publishHistory } from '../../session/worker.mjs';
import { adoptedSnapshotReads, syncState } from '../../docs/tutorial/shared/helpers/persisted-view.mjs';

const NOTES = `export default {
  reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), tx.payload], events: [] }; },
  query(state) { return Array.isArray(state) ? state : []; },
};`;
const definition = defineApplication({ id: 'first-data', version: '1', commands: {
  add: defineCommand({ description: 'Add a note', input: { type: 'string' }, prepare: text => [{ topic: 'notes', input: text }] }),
}, queries: {} });
const derive = async view => await view.query('notes', null);

const until = async (predicate, label, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() > deadline) throw Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

/** In-memory sync-v3 host. `delayMs` slows every request (a far host); `requests` counts them. */
function memoryHost() {
  const facts = { control: new Map(), mailbox: new Map() };
  const state = { delayMs: 0, requests: 0 };
  const store = {
    async listIds(scope) { return [...facts[scope].keys()]; },
    async getFacts(scope, ids) { return ids.filter(id => facts[scope].has(id)).map(id => facts[scope].get(id)); },
    async putFacts(scope, items) { for (const item of items) facts[scope].set(item.id, item); return { accepted: items.length }; },
  };
  const handler = createHttpSyncHandler({ store, basePath: '/_tendril' });
  const fetch = async (url, init) => {
    state.requests++;
    if (state.delayMs) await new Promise(resolve => setTimeout(resolve, state.delayMs));
    return handler(new Request(url, init));
  };
  return { facts, state, syncEndpoint: { baseUrl: 'https://host.test/_tendril', fetch } };
}

/** The host peers client surface participation uses, with `fetchSnapshot` serving `bundle()`. */
function peersFor(host, bundle) {
  return {
    syncEndpoint: host.syncEndpoint,
    async fetchSnapshot() { const bytes = await bundle(); return bytes ? { bytes } : null; },
    async discover() { return { applicationId: 'app', peers: [], revision: 'a1b2c3d4e5f6.0' }; },
    async advertise() { return { ok: true }; }, async withdraw() { return { ok: true }; },
    watchDiscovery(_id, { signal }) {
      return { ready: Promise.resolve(), closed: Promise.resolve({ code: 1000, reason: '' }), close() {},
        notifications: { async *[Symbol.asyncIterator]() { yield { type: 'ready' }; await new Promise(r => signal.addEventListener('abort', r, { once: true })); } } };
    },
    listenInvitations(_id, { signal }) {
      return { ready: Promise.resolve(), closed: Promise.resolve({ code: 1000, reason: '' }), close() {},
        invitations: { async *[Symbol.asyncIterator]() { await new Promise(r => signal.addEventListener('abort', r, { once: true })); } } };
    },
    async invite() {}, rendezvous() { return { ready: new Promise(() => {}), close() {} }; }, relay() { throw new Error('unused'); },
  };
}

/** A tab's view of the Worker session: `readView` crosses a port, so it arrives a little later. */
const acrossPort = (session, delayMs = 8) => adoptedSnapshotReads({
  get status() { return session.status; },
  onChange: listener => session.onChange(listener),
  onStatus: listener => session.onStatus(listener),
  async readView(options) { await new Promise(resolve => setTimeout(resolve, delayMs)); return session.readView(options); },
});

function fakeAdmission(phase) {
  const listeners = new Set();
  const admission = {
    state: { phase },
    subscribe(fn) { listeners.add(fn); fn(admission.state); return () => listeners.delete(fn); },
    set(next) { admission.state = { phase: next }; for (const fn of listeners) fn(admission.state); },
  };
  return admission;
}

function memoryStorage() {
  const items = new Map();
  return { items, getItem: async key => items.get(key) ?? null, setItem: async (key, value) => { items.set(key, value); } };
}

async function openCold(t, { genesis, host, bundle, admission, controlOps = [], store = new MemoryBytesStore() }) {
  const device = await openApplicationDevice({ store, create: true });
  const session = await createApplicationSession({ device, genesis: genesis.genesisBytes, casNodes: genesis.casNodes, definition });
  // The control state the page bootstrap delivers beside genesis (`worker:merge-genesis-facts`).
  if (controlOps.length) await session.mergeFacts({ publicOps: controlOps, encryptedEnvelopes: [], casNodes: [], retentions: [], evidence: [] });
  const participation = participateApplication(session, { peers: peersFor(host, bundle), passiveDialDelayMs: 0, async openDirectConnection() { throw new Error('unused'); } });
  const history = trackHistory(session, { admission, peers: { syncEndpoint: host.syncEndpoint }, minRetryMs: 20, maxRetryMs: 50 });
  const stopHistory = publishHistory(session, history);
  let closed = false;
  const close = async () => { if (closed) return; closed = true; stopHistory(); history.close(); await participation.close(); await session.close(); };
  t.after(close);
  return { device, session, close };
}

/** An agent's private page: 12 notes its snapshot covers, then 6 newer ones, all on the host. */
async function firstVisitWorld(t) {
  const agentDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const genesis = await createLogGenesis({
    creator: { publicKey: agentDevice.identity.publicKey, wrapKey: agentDevice.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    privateLog: true, imports: { 'app/notes': NOTES }, topics: { notes: { module: 'app/notes' } },
  });
  const agent = await createApplicationSession({ device: agentDevice, genesis: genesis.genesisBytes, casNodes: genesis.casNodes, definition, epochKeys: new Map([[0, genesis.epoch0Key]]) });
  t.after(() => agent.close());
  for (let i = 0; i < 12; i++) await (await agent.command('add', `covered ${i}`)).materialized();
  const snapshot = await agent.exportMaterializedSnapshot();
  assert.ok(snapshot?.byteLength, 'the agent seals a snapshot of the first 12 notes');
  for (let i = 0; i < 6; i++) await (await agent.command('add', `newer ${i}`)).materialized();
  const host = memoryHost();
  await synchronizeHost(agent, { syncEndpoint: host.syncEndpoint });
  /** The admitting control op, delivered as the host's push would. */
  const admit = async (device, session) => {
    await (await agent.admitMember({ publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true })).materialized();
    const facts = await agent.exportFacts();
    const deliveredAt = Date.now();
    await session.mergeFacts({ ...facts, encryptedEnvelopes: [], casNodes: [], retentions: [] });
    return deliveredAt;
  };
  return { agent, genesis, snapshot, host, admit, controlOps: (await agent.exportFacts()).publicOps };
}
const ALL_NOTES = [...Array.from({ length: 12 }, (_, i) => `covered ${i}`), ...Array.from({ length: 6 }, (_, i) => `newer ${i}`)];

test('a cold device renders the adopted snapshot as soon as its keys arrive, before it is current and before the suffix folds', { timeout: 60_000 }, async t => {
  const { genesis, snapshot, host, admit, controlOps } = await firstVisitWorld(t);
  const admission = fakeAdmission('waiting-admission');
  const { device, session } = await openCold(t, { genesis, host, bundle: async () => snapshot, admission, controlOps });
  const statuses = [];
  session.onStatus(status => statuses.push(status.extensions?.history ?? null));
  const storage = memoryStorage();
  const results = [];
  // A busy tab: its first read crosses the port 40 ms after the adoption's change notice, after
  // the prefetched suffix started folding.
  const live = createLiveView(acrossPort(session, 40), derive, { persistKey: 'tendril-live:notes:test', storage });
  live.subscribe(snap => results.push({ count: snap.value.length, history: session.status.extensions?.history ?? null, snapshot: session.status.snapshot ?? null, digest: snap.revision.digest }));
  t.after(() => live.close());

  // Waiting for admission: the snapshot and the newer envelopes are fetched, still ciphertext.
  await until(() => host.state.requests >= 2 && results.length > 0, 'the waiting device prefetched and painted its empty state');
  assert.equal(results.at(-1).count, 0);
  assert.equal(session.status.extensions?.history, 'awaiting-admission');

  // A far host from here on: the first round after admission (which proves `current`) is slow.
  host.state.delayMs = 400;
  const admittedAt = await admit(device, session);
  admission.set('admitted');

  await until(() => results.some(r => r.count > 0), 'first data');
  const first = results.find(r => r.count > 0);
  const firstDataMs = Date.now() - admittedAt;
  // Read unsettled (`adoptedSnapshotReads`): the adopted 12, or all 18 if the suffix fold already committed; never held behind the fold.
  assert.ok(first.count === 12 || first.count === 18, `the first result is the adopted snapshot (${first.count})`);
  assert.notEqual(first.history, 'current', 'first data did not wait for the session to be current');
  assert.equal(first.snapshot, 'provisional', 'the view is marked as resting on an unverified snapshot');
  assert.ok(firstDataMs < 400, `first data within one host round trip of the keys (${firstDataMs} ms)`);
  // The saved copy for a reload during this first visit is that first snapshot.
  await until(() => JSON.parse(storage.items.get('tendril-live:notes:test') ?? 'null')?.value?.length === 12 || results.some(r => r.count === 18), 'persisted first snapshot');

  await until(() => results.at(-1).count === 18, 'the suffix folds');
  await until(() => session.status.extensions?.history === 'current', 'current after a converged round');
  assert.deepEqual(live.snapshot.value, ALL_NOTES, 'the view converges on the agent\'s notes, in order');
  assert.ok(statuses.lastIndexOf('catching-up') < statuses.indexOf('current'), 'history went from catching-up to current');
  assert.equal(JSON.parse(storage.items.get('tendril-live:notes:test')).value.length, 18, 'the saved copy follows the live view');
});

test('a disproved snapshot re-derives the view and the saved copy from signed operations', { timeout: 60_000 }, async t => {
  // Public log: any member's bundle is provisional under snapshotTrust `verify`.
  const agentDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const forgerDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const genesis = await createLogGenesis({
    creator: { publicKey: agentDevice.identity.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    members: [{ publicKey: forgerDevice.identity.publicKey, reader: true, writer: true }],
    privateLog: false, imports: { 'app/notes': NOTES }, topics: { notes: { module: 'app/notes' } },
  });
  const open = device => createApplicationSession({ device, genesis: genesis.genesisBytes, casNodes: genesis.casNodes, definition });
  const agent = await open(agentDevice);
  t.after(() => agent.close());
  for (let i = 0; i < 8; i++) await (await agent.command('add', `real ${i}`, { authorTimestampMs: BigInt(1_000 + i) })).materialized();
  // A member seals another history's state but claims it covers exactly the agent's operations.
  const scratch = await open(forgerDevice);
  t.after(() => scratch.close());
  for (let i = 0; i < 8; i++) await (await scratch.command('add', `forged ${i}`, { authorTimestampMs: BigInt(2_000 + i) })).materialized();
  const source = await openSnapshotBundle(await scratch.exportMaterializedSnapshot(), scratch.logId, false, () => undefined);
  const facts = await agent.exportFacts();
  const opIdOf = raw => bytesToHex(operationIdDigest(decodeSignedOperation(raw).coreBytes));
  const forged = await encodeSnapshotBundle({
    logId: agent.logId, cache: { ...source.cache, frontierOpIds: facts.publicOps.map(opIdOf), frontierMaxTimestampMs: 1_007n },
    casNodes: source.casNodes, partitions: source.header.partitions, envelopes: snapshotCoverage([]), evidence: [], sealer: forgerDevice.identity,
  });
  const host = memoryHost();
  await synchronizeHost(agent, { syncEndpoint: host.syncEndpoint });
  host.state.delayMs = 150;

  const { session } = await openCold(t, { genesis, host, bundle: async () => forged, admission: fakeAdmission('admitted') });
  const storage = memoryStorage();
  const values = [];
  const live = createLiveView(acrossPort(session), derive, { persistKey: 'tendril-live:notes:forged', storage });
  live.subscribe(snap => values.push(snap.value.map(note => note.split(' ')[0])));
  t.after(() => live.close());

  await until(() => values.some(v => v[0] === 'forged'), 'the provisional snapshot is read at once');
  assert.equal(session.status.snapshot, 'provisional');
  await until(() => (session.status.snapshotRejections?.length ?? 0) === 1, 'the background replay disproves it');
  await until(() => live.snapshot?.value.length === 8 && live.snapshot.value.every(note => note.startsWith('real')), 'the view re-derives from signed operations');
  assert.equal(session.status.snapshotRejections[0].sealer, forgerDevice.identity.publicKey);
  await until(() => session.status.snapshot === undefined, 'no longer provisional');
  await until(() => JSON.parse(storage.items.get('tendril-live:notes:forged') ?? 'null')?.value?.every(note => note.startsWith('real')), 'the saved copy is re-derived too');
});

test('a reload during the first visit, before the snapshot was verified, re-adopts it instead of rendering only the newer notes', { timeout: 60_000 }, async t => {
  const { genesis, snapshot, host, admit, controlOps } = await firstVisitWorld(t);
  const store = new MemoryBytesStore(), storage = memoryStorage();
  const admission = fakeAdmission('waiting-admission');
  const first = await openCold(t, { genesis, host, bundle: async () => snapshot, admission, controlOps, store });
  const live = createLiveView(acrossPort(first.session), derive, { persistKey: 'tendril-live:notes:reload', storage });
  await until(() => host.state.requests >= 2 && live.snapshot !== null, 'waiting device prefetched');
  // So slow a host that the covered history (and so the verifying replay) cannot arrive before the reload.
  host.state.delayMs = 5_000;
  await admit(first.device, first.session);
  admission.set('admitted');
  await until(() => live.snapshot?.value.length === 18, 'snapshot and prefetched suffix');
  assert.equal(first.session.snapshotProvisional, true, 'still unverified at the reload');
  live.close();
  await first.close();

  host.state.delayMs = 0;
  // Deterministic: the covered history the verifying replay needs stays on the host until the
  // provisional state was asserted, however fast the runner is.
  let releaseHost;
  const gate = new Promise(resolve => { releaseHost = resolve; });
  const heldHost = { ...host, syncEndpoint: { baseUrl: host.syncEndpoint.baseUrl, fetch: async (url, init) => { await gate; return host.syncEndpoint.fetch(url, init); } } };
  const device = await openApplicationDevice({ store, create: false });
  const session = await createApplicationSession({ device, genesis: genesis.genesisBytes, casNodes: genesis.casNodes, definition });
  // The host serves no bundle now: the re-adoption comes from this device's own store.
  const participation = participateApplication(session, { peers: peersFor(heldHost, async () => null), passiveDialDelayMs: 0, async openDirectConnection() { throw new Error('unused'); } });
  const painted = [];
  const reloaded = createLiveView(acrossPort(session), derive, { persistKey: 'tendril-live:notes:reload', storage });
  reloaded.subscribe(snap => painted.push({ count: snap.value.length, stale: snap.stale === true }));
  t.after(async () => { releaseHost(); reloaded.close(); await participation.close(); await session.close(); });

  await until(() => painted.some(p => !p.stale), 'a live read after the reload');
  assert.deepEqual(painted[0], { count: 18, stale: true }, 'the saved first-visit copy paints first');
  assert.equal(painted.find(p => !p.stale).count, 18, 'the first live read is the re-adopted snapshot plus its suffix, never the suffix alone');
  assert.ok(painted.every(p => p.count === 18), `no partial view: ${JSON.stringify(painted)}`);
  assert.equal(session.status.snapshot ?? (session.snapshotProvisional ? 'provisional' : undefined), 'provisional', 're-adopted provisionally, not replayed');
  releaseHost();
  // Verified in the background once the covered history arrives; Chronolog's stored bundle goes with it.
  await until(() => session.snapshotProvisional === false && session.status.snapshot === undefined, 'verified');
  assert.deepEqual(reloaded.snapshot.value, ALL_NOTES);
  await until(async () => !(await store.get(`v2/${session.logId}/provisional-snapshot`))?.byteLength, 'the stored provisional bundle is removed');
});

test('adoptedSnapshotReads reads unsettled only while the state rests on an adopted bundle; syncState reads status.snapshot', () => {
  const calls = [];
  const session = { status: {}, readView: async options => { calls.push(options); return {}; }, onChange: () => () => {}, onStatus: () => () => {} };
  const reads = adoptedSnapshotReads(session);
  void reads.readView();
  session.status = { snapshot: 'provisional' };
  void reads.readView();
  session.status = { snapshot: 'trusted' };
  void reads.readView({ view: 'local' });
  assert.deepEqual(calls, [{}, { settled: false }, { settled: false, view: 'local' }]);

  const current = { extensions: { history: 'current' } };
  assert.equal(syncState(current).kind, 'current');
  assert.equal(syncState({ ...current, snapshot: 'provisional' }).kind, 'syncing', 'a replay still verifies it');
  assert.equal(syncState({ ...current, snapshot: 'trusted' }).kind, 'current', 'an administrator bundle trusted without replay is not syncing');
  assert.equal(syncState({ ...current, extensions: { history: 'current', snapshot: 'provisional' } }).kind, 'current', 'the old status extension is gone');
  assert.equal(syncState({ extensions: { history: 'catching-up' }, snapshot: 'trusted' }).kind, 'syncing');
});
