// First visit whose only online member is the agent program, on a page whose host holds a
// control bundle. The new device adopts that bundle provisionally at boot: reads come from it,
// but membership and keys wait for the device's own background control replay, whose
// completion is a status notice only (`status.controlSnapshot` clears), not a change. An
// admission that arrives while the replay runs must still give first data at once, and a device
// whose admission push never arrives must find it by its own host rounds, not the slow poll.
// Real Chronolog sessions and participation against an in-memory sync-v3 host.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApplicationSession, createLiveView, createLogGenesis, defineApplication, defineCommand, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createHttpSyncHandler } from '@chronolog/peer-session/mirror';
import { participateApplication } from '../../session/participation.mjs';
import { synchronizeHost } from '../../session/host-sync.mjs';
import { adoptedSnapshotReads } from '../../docs/tutorial/shared/helpers/persisted-view.mjs';

const NOTES = `export default {
  reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), tx.payload], events: [] }; },
  query(state) { return Array.isArray(state) ? state : []; },
};`;
const definition = defineApplication({ id: 'agent-only', version: '1', commands: {
  add: defineCommand({ description: 'Add a note', input: { type: 'string' }, prepare: text => [{ topic: 'notes', input: text }] }),
}, queries: {} });

const until = async (predicate, label, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() > deadline) throw Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

/** In-memory sync-v3 host. `hold()` keeps control facts from leaving it until `release()`. */
function memoryHost() {
  const facts = { control: new Map(), mailbox: new Map() };
  let gate = null, open = () => {};
  const store = {
    async listIds(scope) { return [...facts[scope].keys()]; },
    async getFacts(scope, ids) {
      if (scope === 'control') await gate;
      return ids.filter(id => facts[scope].has(id)).map(id => facts[scope].get(id));
    },
    async putFacts(scope, items) { for (const item of items) facts[scope].set(item.id, item); return { accepted: items.length }; },
  };
  const handler = createHttpSyncHandler({ store, basePath: '/_tendril' });
  return {
    syncEndpoint: { baseUrl: 'https://host.test/_tendril', fetch: (url, init) => handler(new Request(url, init)) },
    hold() { gate = new Promise(resolve => { open = resolve; }); },
    release() { open(); gate = null; },
  };
}

/** Host peers surface; the discovery socket says `ready` and then nothing (no push arrives). */
function peersFor(host, snapshot) {
  const idle = signal => new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  return {
    syncEndpoint: host.syncEndpoint,
    async fetchSnapshot() { return { bytes: snapshot }; },
    async discover() { return { applicationId: 'app', peers: [], revision: 'a1b2c3d4e5f6.0' }; },
    async advertise() { return { ok: true }; }, async withdraw() { return { ok: true }; },
    watchDiscovery(_id, { signal }) {
      return { ready: Promise.resolve(), closed: Promise.resolve({ code: 1000, reason: '' }), close() {},
        notifications: { async *[Symbol.asyncIterator]() { yield { type: 'ready' }; await idle(signal); } } };
    },
    listenInvitations(_id, { signal }) {
      return { ready: Promise.resolve(), closed: Promise.resolve({ code: 1000, reason: '' }), close() {},
        invitations: { async *[Symbol.asyncIterator]() { await idle(signal); } } };
    },
    async invite() {}, rendezvous() { return { ready: new Promise(() => {}), close() {} }; }, relay() { throw new Error('unused'); },
  };
}

/** The agent's private page: notes, many earlier admissions (so a control bundle pays), all on the host. */
async function agentPage(t) {
  const agentDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const genesis = await createLogGenesis({
    creator: { publicKey: agentDevice.identity.publicKey, wrapKey: agentDevice.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    privateLog: true, imports: { 'app/notes': NOTES }, topics: { notes: { module: 'app/notes' } },
  });
  const agent = await createApplicationSession({ device: agentDevice, genesis: genesis.genesisBytes, casNodes: genesis.casNodes, definition, epochKeys: new Map([[0, genesis.epoch0Key]]) });
  t.after(() => agent.close());
  for (let i = 0; i < 6; i++) await (await agent.command('add', `note ${i}`)).materialized();
  for (let i = 0; i < 8; i++) {
    const earlier = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    await (await agent.admitMember({ publicKey: earlier.identity.publicKey, wrapKey: earlier.wrapKey.publicKey, reader: true, writer: false })).materialized();
  }
  const snapshot = await agent.exportMaterializedSnapshot();
  const controlBundle = await agent.exportControlSnapshot({ minOps: 1 });
  assert.ok(snapshot?.byteLength && controlBundle?.byteLength, 'the agent sealed a snapshot and a control bundle');
  const host = memoryHost();
  await synchronizeHost(agent, { syncEndpoint: host.syncEndpoint });
  return { agent, genesis, host, snapshot, controlBundle, controlOps: (await agent.exportFacts()).publicOps };
}

/** A new device as the page Worker opens it: control bundle, then the bootstrap's control ops. */
/**
 * A new device as the page Worker opens it: the control bundle, then the bootstrap's control ops.
 * `bootstrap: false` defers those ops: the bundle's verifying replay cannot finish without the
 * ops it covers, so the bundle stays provisional until the test merges them.
 */
async function openNewDevice(t, { genesis, host, snapshot, controlBundle, controlOps }, { bootstrap = true } = {}) {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const session = await createApplicationSession({ device, genesis: genesis.genesisBytes, casNodes: genesis.casNodes, definition });
  assert.equal(await session.importControlSnapshot(controlBundle), true, 'the control bundle is adopted');
  if (bootstrap) await session.mergeFacts({ publicOps: controlOps, encryptedEnvelopes: [], casNodes: [], retentions: [], evidence: [] });
  const participation = participateApplication(session, { peers: peersFor(host, snapshot), passiveDialDelayMs: 0, async openDirectConnection() { throw new Error('unused'); } });
  const live = createLiveView(adoptedSnapshotReads(session), view => view.query('notes', null));
  t.after(async () => { live.close(); await participation.close(); await session.close(); });
  return { device, session, live };
}

test('an admission merged while the provisional control bundle is still replaying gives first data at once', { timeout: 60_000 }, async t => {
  const world = await agentPage(t);
  // Deterministic: until the covered ops arrive, the bundle's replay cannot settle. The host
  // holds them back too, so no round of the device fetches them early.
  world.host.hold();
  const { device, session, live } = await openNewDevice(t, world, { bootstrap: false });
  await (await world.agent.admitMember({ publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true })).materialized();
  const facts = await world.agent.exportFacts();
  // The admission arrives first, as the host's `admitted` push would: only the admitting op.
  await session.mergeFacts({ publicOps: [facts.publicOps.at(-1)], encryptedEnvelopes: [], casNodes: facts.casNodes, retentions: [], evidence: [] });
  assert.equal(session.status.controlSnapshot, 'provisional', 'precondition: the control replay is still running');
  assert.equal(session.isReader(device.identity.publicKey), false, 'precondition: access waits for the replay');
  // Then the ops the bundle covers (the page bootstrap's), and the host answers again.
  await session.mergeFacts({ publicOps: world.controlOps, encryptedEnvelopes: [], casNodes: [], retentions: [], evidence: [] });
  world.host.release();
  const admittedAt = Date.now();
  await until(() => live.snapshot?.value?.length === 6, 'first data after the replay settles', 3_000);
  assert.ok(Date.now() - admittedAt < 3_000);
});

test('a device whose admission push never arrives finds its admission by its own host rounds', { timeout: 60_000 }, async t => {
  const world = await agentPage(t);
  const { device, session, live } = await openNewDevice(t, world);
  await until(() => session.status.controlSnapshot === undefined, 'the control replay settled');
  await new Promise(resolve => setTimeout(resolve, 200));
  // The agent admits it on the host only; no push and no peer link reach the device.
  await (await world.agent.admitMember({ publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true })).materialized();
  await synchronizeHost(world.agent, { syncEndpoint: world.host.syncEndpoint });
  const admittedAt = Date.now();
  await until(() => session.isReader(device.identity.publicKey), 'admitted within the first backoff rounds', 3_000);
  await until(() => live.snapshot?.value?.length === 6, 'first data', 3_000);
  assert.ok(Date.now() - admittedAt < 4_000, `admission to first data took ${Date.now() - admittedAt} ms`);
});

// A discovery socket a mobile NAT dropped silently still looks open. While a device waits on a
// push (awaiting admission), each of its own rounds pings it; a missing pong reopens the socket
// (a fresh `ready` re-reads every scope). A healthy idle socket gets no timer at all.
test('a device awaiting admission probes its discovery socket on its own rounds', { timeout: 60_000 }, async t => {
  const world = await agentPage(t);
  let probes = 0;
  const peers = peersFor(world.host, world.snapshot);
  const watch = peers.watchDiscovery;
  peers.watchDiscovery = (...args) => ({ ...watch(...args), probe() { probes++; } });
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const session = await createApplicationSession({ device, genesis: world.genesis.genesisBytes, casNodes: world.genesis.casNodes, definition });
  await session.mergeFacts({ publicOps: world.controlOps, encryptedEnvelopes: [], casNodes: [], retentions: [], evidence: [] });
  const participation = participateApplication(session, { peers, passiveDialDelayMs: 0, async openDirectConnection() { throw new Error('unused'); } });
  t.after(async () => { await participation.close(); await session.close(); });
  await until(() => probes >= 2, 'probed on its waiting rounds', 8_000);
  // Admitted: the probes stop with the waiting rounds.
  await (await world.agent.admitMember({ publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true })).materialized();
  await synchronizeHost(world.agent, { syncEndpoint: world.host.syncEndpoint });
  await until(() => session.isReader(device.identity.publicKey), 'admitted', 8_000);
  const after = probes;
  await new Promise(resolve => setTimeout(resolve, 3_000));
  assert.equal(probes, after, 'no probes once admitted');
});

// A device left waiting (for a human's approval, or in a forgotten tab) stays near-zero idle cost.
test('the awaiting-admission round schedule is fast for two minutes, then once a minute', async () => {
  const { awaitingFallbackDelay: admissionPollDelay } = await import('../../session/sync-scheduler.mjs');
  const rounds = untilMs => { let t = 0, n = 0; while (true) { t += admissionPollDelay(n, t); if (t > untilMs) return n; n++; } };
  assert.equal(admissionPollDelay(0, 0), 1000, 'the first own round follows within a second');
  assert.ok(rounds(10_000) >= 3, 'several rounds in the first ten seconds');
  assert.ok(rounds(10 * 60_000) <= 40, `at most ~40 rounds in ten minutes (${rounds(10 * 60_000)})`);
  assert.ok(rounds(60 * 60_000) <= 85, `about one a minute after that (${rounds(60 * 60_000)} in an hour)`);
});
