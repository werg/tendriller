// Non-paranoid cold devices render provisional snapshot data immediately. Original signed
// facts independently verify or correct it; permissions and persistent verified caches stay separate.
// A reload preserves pending verification and previously computed local views separately.
// Real Chronolog sessions, participation and history tracking use an in-memory sync-v3 host;
// delayed reads exercise the same asynchronous boundary as a browser Worker.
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
import { syncState } from '../../docs/tutorial/shared/helpers/persisted-view.mjs';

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
    if (Date.now() > deadline) throw Error(`Timed out: ${typeof label === 'function' ? label() : label}`);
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
    if (state.gate) await state.gate;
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
const acrossPort = (session, delayMs = 8) => ({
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

test('a cold device renders snapshot data while originals verify in the background', { timeout: 60_000 }, async t => {
  const { genesis, snapshot, host, admit, controlOps } = await firstVisitWorld(t);
  const admission = fakeAdmission('waiting-admission');
  const { device, session } = await openCold(t, { genesis, host, bundle: async () => snapshot, admission, controlOps });
  const statuses = [];
  session.onStatus(status => statuses.push(status.extensions?.history ?? null));
  const storage = memoryStorage();
  const results = [];
  const liveErrors = [];
  // A busy tab: its first read crosses the port 40 ms after the adoption's change notice, after
  // the prefetched suffix started folding.
  const live = createLiveView(acrossPort(session, 40), derive, { persistKey: 'tendril-live:notes:test', storage, onError: error => liveErrors.push({ message: error?.message ?? String(error), code: error?.code ?? null }) });
  live.subscribe(snap => results.push({ count: snap.value.length, history: session.status.extensions?.history ?? null, snapshot: session.status.snapshot ?? null, basis: snap.revision.basis?.state, held: session.factIds('private').size, digest: snap.revision.digest, error: live.error ? { message: live.error.message ?? String(live.error), code: live.error.code ?? null } : null }));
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
  assert.ok(first.basis === 'provisional' || first.count <= first.held, 'candidate data is explicitly distinguished from replayed data');
  assert.ok(firstDataMs < 3_000, `first usable data arrives within the recovery budget (${firstDataMs} ms)`);

  await until(() => results.at(-1).count === 18, () => `the suffix folds: ${JSON.stringify({ results: results.slice(-6), status: session.status, liveErrors, liveError: live.error ? { message: live.error.message ?? String(live.error), code: live.error.code ?? null } : null, held: session.factIds('private').size, notes: session.topic('notes') })}`);
  await until(() => session.status.extensions?.history === 'current', 'current after a converged round');
  assert.deepEqual(live.snapshot.value, ALL_NOTES, 'the view converges on the agent\'s notes, in order');
  assert.deepEqual(liveErrors, [], 'asynchronous read captures complete without retention or replay errors');
  assert.ok(statuses.lastIndexOf('catching-up') < statuses.indexOf('current'), 'history went from catching-up to current');
  await until(() => JSON.parse(storage.items.get('tendril-live:notes:test') ?? 'null')?.value?.length === 18, 'the verified saved copy follows replay');
});

test('a disproved snapshot re-derives the view and the saved copy from signed operations', { timeout: 60_000 }, async t => {
  // Public and private candidates both require independent original-fact replay.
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
  let releaseHistory;
  host.state.gate = new Promise(resolve => { releaseHistory = resolve; });
  t.after(() => releaseHistory());

  const { session } = await openCold(t, { genesis, host, bundle: async () => forged, admission: fakeAdmission('admitted') });
  const storage = memoryStorage();
  const values = [];
  const live = createLiveView(acrossPort(session), derive, { persistKey: 'tendril-live:notes:forged', storage });
  live.subscribe(snap => values.push(snap.value.map(note => note.split(' ')[0])));
  t.after(() => live.close());

  await until(() => session.snapshotProvisional || (session.status.snapshotRejections?.length ?? 0) > 0, 'candidate staged or rejected');
  await until(() => values.some(value => value.includes('forged')), 'provisional data is usable before original facts arrive');
  assert.ok([...storage.items.values()].every(value => !value.includes('forged')), 'provisional data never enters the verified view cache');
  releaseHistory();
  await until(() => (session.status.snapshotRejections?.length ?? 0) === 1, 'the background replay disproves it');
  await until(() => live.snapshot?.value.length === 8 && live.snapshot.value.every(note => note.startsWith('real')), 'the view re-derives from signed operations');
  assert.equal(session.status.snapshotRejections[0].sealer, forgerDevice.identity.publicKey);
  await until(() => session.status.snapshot === undefined, 'independently replayed');
  await until(() => JSON.parse(storage.items.get('tendril-live:notes:forged') ?? 'null')?.value?.every(note => note.startsWith('real')), 'the saved copy is re-derived too');
});

test('a reload during the first visit, before the snapshot was verified, keeps its candidate pending until original history arrives', { timeout: 60_000 }, async t => {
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
  await until(() => first.session.snapshotProvisional, 'candidate waits for original history');
  await until(() => live.snapshot?.revision.basis?.state === 'provisional' && live.snapshot.value.length >= 12, 'candidate data is presented');
  const savedCount = JSON.parse(storage.items.get('tendril-live:notes:reload') ?? 'null')?.value?.length ?? 0;
  assert.equal(first.session.snapshotProvisional, true, 'still unverified at the reload');
  live.close();
  await first.close();

  host.state.delayMs = 0;
  // Deterministic: the covered history the verifying replay needs stays on the host until the
  // pending status was asserted, however fast the runner is.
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
  assert.deepEqual(painted[0], { count: savedCount, stale: true }, 'only the previously verified local view is restored as stale presentation');
  await until(() => reloaded.snapshot?.revision.basis?.state === 'provisional' && reloaded.snapshot.value.length >= 12, 'the saved pending candidate supplies live presentation before the host responds');
  assert.equal(session.status.snapshot, 'pending-verification', 'restaged without authorizing candidate state');
  releaseHost();
  // Verified in the background once the covered history arrives; Chronolog's stored bundle goes with it.
  await until(() => session.snapshotProvisional === false && session.status.snapshot === undefined, 'verified');
  assert.deepEqual(reloaded.snapshot.value, ALL_NOTES);
  await until(async () => !(await store.get(`v2/${session.logId}/pending-snapshot`))?.byteLength, 'the stored pending bundle is removed');
});

test('syncState reports pending independent snapshot verification', () => {
  const current = { extensions: { history: 'current' } };
  assert.equal(syncState(current).kind, 'current');
  assert.equal(syncState({ ...current, snapshot: 'pending-verification' }).kind, 'syncing');
  assert.equal(syncState({ extensions: { history: 'catching-up' } }).kind, 'syncing');
  assert.deepEqual(syncState({ ...current, snapshot: 'pending-verification', presentation: 'provisional' }), { kind: 'checking', syncing: true, text: 'Checking in background…' });
});
