// The sync scheduler under real Chronolog sessions and participation: an idle, settled, connected
// member page has no timers and sends no requests; an awaiting device's fallback stops at admission.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApplicationSession, createLogGenesis, defineApplication, defineCommand, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createHttpSyncHandler } from '@chronolog/peer-session/mirror';
import { participateApplication } from '../../session/participation.mjs';
import { synchronizeHost } from '../../session/host-sync.mjs';
import { schedulerOf } from '../../session/sync-scheduler.mjs';
import { readinessOf } from '../../session/readiness.mjs';

const NOTES = `export default {
  reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), tx.payload], events: [] }; },
  query(state) { return Array.isArray(state) ? state : []; },
};`;
const definition = defineApplication({ id: 'scheduler-idle', version: '1', commands: {
  add: defineCommand({ description: 'Add a note', input: { type: 'string' }, prepare: text => [{ topic: 'notes', input: text }] }),
}, queries: {} });

const until = async (predicate, label, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() > deadline) throw Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

function memoryHost() {
  const facts = { control: new Map(), mailbox: new Map() };
  let requests = 0;
  const store = {
    async listIds(scope) { return [...facts[scope].keys()]; },
    async getFacts(scope, ids) { return ids.filter(id => facts[scope].has(id)).map(id => facts[scope].get(id)); },
    async putFacts(scope, items) { for (const item of items) facts[scope].set(item.id, item); return { accepted: items.length }; },
  };
  const handler = createHttpSyncHandler({ store, basePath: '/_tendril' });
  return {
    get requests() { return requests; },
    syncEndpoint: { baseUrl: 'https://host.test/_tendril', fetch: (url, init) => { requests++; return handler(new Request(url, init)); } },
  };
}

function peersFor(host, counts) {
  const idle = signal => new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  return {
    syncEndpoint: host.syncEndpoint,
    async discover() { counts.discover++; return { applicationId: 'app', peers: [], revision: 'a1b2c3d4e5f6.0' }; },
    async advertise() { counts.advertise++; return { ok: true }; }, async withdraw() { return { ok: true }; },
    watchDiscovery(_id, { signal }) {
      return { ready: Promise.resolve(), closed: Promise.resolve({ code: 1000, reason: '' }), close() {}, probe() { counts.probe++; },
        notifications: { async *[Symbol.asyncIterator]() { yield { type: 'ready' }; await idle(signal); } } };
    },
    listenInvitations(_id, { signal }) {
      return { ready: Promise.resolve(), closed: Promise.resolve({ code: 1000, reason: '' }), close() {},
        invitations: { async *[Symbol.asyncIterator]() { await idle(signal); } } };
    },
    async invite() {}, rendezvous() { return { ready: new Promise(() => {}), close() {} }; }, relay() { throw new Error('unused'); },
  };
}

async function page(t, { admitted }) {
  const owner = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const member = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const seed = device => ({ publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true });
  const genesis = await createLogGenesis({
    creator: { ...seed(owner), administrator: true, publisher: true }, members: admitted ? [seed(member)] : [],
    privateLog: true, imports: { 'app/notes': NOTES }, topics: { notes: { module: 'app/notes' } },
  });
  const open = (device, keys) => createApplicationSession({ device, genesis: genesis.genesisBytes, casNodes: genesis.casNodes, definition, ...(keys ? { epochKeys: new Map([[0, genesis.epoch0Key]]) } : {}) });
  const ownerSession = await open(owner, true);
  t.after(() => ownerSession.close());
  for (let i = 0; i < 3; i++) await (await ownerSession.command('add', `note ${i}`)).materialized();
  const host = memoryHost();
  await synchronizeHost(ownerSession, { syncEndpoint: host.syncEndpoint });
  const session = await open(member, admitted);
  const counts = { discover: 0, advertise: 0, probe: 0 };
  const participation = participateApplication(session, { peers: peersFor(host, counts), passiveDialDelayMs: 0, async openDirectConnection() { throw new Error('unused'); } });
  t.after(async () => { await participation.close(); await session.close(); });
  return { owner, member, ownerSession, session, host, counts, participation };
}

test('an idle, settled, connected member page has no scheduler timer and sends no requests', { timeout: 30_000 }, async t => {
  const { session, host, counts } = await page(t, { admitted: true });
  await until(async () => (await session.query('notes')).value.length === 3, 'first data');
  const scheduler = schedulerOf(session);
  await until(() => scheduler.idle, 'the boot rounds settle');
  assert.equal(readinessOf(session).value.access, 'writer');
  const before = { requests: host.requests, ...counts };
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(host.requests, before.requests, 'no host request while idle');
  assert.deepEqual({ ...counts }, { discover: before.discover, advertise: before.advertise, probe: before.probe }, 'no discovery request, no heartbeat');
  assert.ok(scheduler.idle, 'still idle: nothing dirty, no fallback, no timer');
  const stats = scheduler.stats();
  assert.ok(stats.rounds.control?.refresh >= 1 && stats.rounds.mailbox?.refresh >= 1, JSON.stringify(stats));
  assert.equal(stats.fallbacks.awaiting ?? 0, 0, 'a member never runs the awaiting fallback');
});

test('an awaiting device runs bounded fallback rounds with a heartbeat, and they stop at admission', { timeout: 30_000 }, async t => {
  const { ownerSession, member, session, host, counts } = await page(t, { admitted: false });
  const scheduler = schedulerOf(session);
  await until(() => counts.probe >= 2, 'fallback rounds with a heartbeat', 8_000);
  assert.ok(scheduler.stats().fallbacks.awaiting >= 2);
  await (await ownerSession.admitMember({ publicKey: member.identity.publicKey, wrapKey: member.wrapKey.publicKey, reader: true, writer: true })).materialized();
  await synchronizeHost(ownerSession, { syncEndpoint: host.syncEndpoint });
  const admittedAt = Date.now();
  await until(async () => (await session.query('notes')).value.length === 3, 'first data after admission', 8_000);
  assert.ok(Date.now() - admittedAt < 6_000);
  assert.ok(scheduler.stats().rounds.mailbox?.['became-reader'] >= 1, 'the readiness edge ran the first reader round');
  await until(() => scheduler.idle, 'idle once admitted');
  const probes = counts.probe, requests = host.requests;
  await new Promise(resolve => setTimeout(resolve, 2_500));
  assert.equal(counts.probe, probes, 'no heartbeat once admitted');
  assert.equal(host.requests, requests, 'no fallback rounds once admitted');
});
