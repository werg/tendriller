// `status.history` (session/history.mjs): the initial catch-up state derived from the admission
// phase and host sync-v3 convergence, against a real Chronolog sync-v3 handler in memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplicationSession, createLogGenesis, defineApplication, defineCommand, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createHttpSyncHandler } from '@chronolog/peer-session/mirror';
import { deriveHistory, roundConverged, trackHistory } from '../../session/history.mjs';
import { acquireHostSync, hostRoundsStarted, synchronizeHost } from '../../session/host-sync.mjs';
import { ownerFacingSession } from '../../session/worker.mjs';

const REDUCER = `export default {
  reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), tx.payload], events: [] }; },
  query(state) { return Array.isArray(state) ? state : []; },
};`;
const definition = defineApplication({ id: 'history-test', version: '1', commands: {
  say: defineCommand({ description: 'Say', input: { type: 'string' }, prepare: text => [{ topic: 'notes', input: text }] }),
}, queries: {} });

function memoryHost() {
  const facts = { control: new Map(), mailbox: new Map() };
  const store = {
    async listIds(scope) { return [...facts[scope].keys()]; },
    async getFacts(scope, ids) { return ids.filter(id => facts[scope].has(id)).map(id => facts[scope].get(id)); },
    async putFacts(scope, items) { for (const item of items) facts[scope].set(item.id, item); return { accepted: items.length }; },
  };
  const handler = createHttpSyncHandler({ store, basePath: '/_tendril' });
  const state = { offline: false };
  const fetch = async (url, init) => {
    if (state.offline) throw Object.assign(new TypeError('Failed to fetch'), { code: 'host_unreachable' });
    return handler(new Request(url, init));
  };
  return { state, peers: { syncEndpoint: { baseUrl: 'https://host.test/_tendril', fetch } } };
}

async function world({ privateLog = false } = {}) {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({
    creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    privateLog, imports: { 'app/notes': REDUCER }, topics: { notes: { module: 'app/notes' } },
  });
  const session = await createApplicationSession({
    device, genesis: created.genesisBytes, casNodes: created.casNodes, definition,
    ...(created.epoch0Key ? { epochKeys: new Map([[0, created.epoch0Key]]) } : {}),
  });
  return { session, host: memoryHost() };
}

function fakeAdmission(phase) {
  const listeners = new Set();
  const admission = {
    state: { phase },
    subscribe(fn) { listeners.add(fn); fn(admission.state); return () => listeners.delete(fn); },
    set(next) { admission.state = { phase: next }; for (const fn of listeners) fn(admission.state); },
  };
  return admission;
}

const until = async (predicate, label, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

test('deriveHistory claims current only from a converged round after admission and key arrival', () => {
  assert.equal(deriveHistory({ admissionPhase: 'waiting-admission', keysReady: false, hostReachable: true }), 'awaiting-admission');
  assert.equal(deriveHistory({ admissionPhase: 'waiting-approval', hostReachable: false }), 'awaiting-admission', 'waiting for a person is known even offline');
  assert.equal(deriveHistory({ admissionPhase: 'waiting-keys', keysReady: false, verdict: 'current', hostReachable: true }), 'catching-up');
  assert.equal(deriveHistory({ admissionPhase: 'admitted', keysReady: true, verdict: null, hostReachable: true }), 'catching-up');
  assert.equal(deriveHistory({ admissionPhase: 'admitted', keysReady: true, verdict: 'behind', hostReachable: true }), 'catching-up');
  assert.equal(deriveHistory({ admissionPhase: 'admitted', keysReady: true, verdict: 'current', hostReachable: true }), 'current');
  assert.equal(deriveHistory({ admissionPhase: 'admitted', keysReady: true, verdict: 'current', hostReachable: false }), 'unknown', 'no host and no peer: nothing can be claimed');
  assert.equal(deriveHistory({ admissionPhase: 'admitted', keysReady: true, verdict: 'current', hostReachable: false, connectedPeers: 1 }), 'current');
  assert.equal(deriveHistory({ admissionPhase: 'admitted', keysReady: true, verdict: null, hostReachable: false, connectedPeers: 2 }), 'catching-up');
  assert.equal(deriveHistory({ admissionPhase: null, keysReady: true, verdict: 'current', hostReachable: true }), 'current', 'no admission controller: keys and convergence decide');
  assert.equal(deriveHistory({ admissionPhase: 'removed', keysReady: true, verdict: 'current', hostReachable: true }), 'unknown');
});

test('roundConverged requires the mailbox scope on a private log, and never a held one', () => {
  const ok = { converged: true, pulled: 0 }, behind = { converged: false, pulled: 3 };
  assert.equal(roundConverged({ ok: true, control: ok, mailbox: null, mailboxHeld: false }, { mailboxRequired: false }), true);
  assert.equal(roundConverged({ ok: true, control: behind, mailbox: null }, { mailboxRequired: false }), false);
  assert.equal(roundConverged({ ok: true, control: ok, mailbox: null }, { mailboxRequired: true }), false);
  assert.equal(roundConverged({ ok: true, control: ok, mailbox: ok, mailboxHeld: true }, { mailboxRequired: true }), false);
  assert.equal(roundConverged({ ok: true, control: ok, mailbox: behind }, { mailboxRequired: true }), false);
  assert.equal(roundConverged({ ok: true, control: ok, mailbox: ok, mailboxHeld: false }, { mailboxRequired: true }), true);
  assert.equal(roundConverged({ ok: false, control: null, mailbox: null }, { mailboxRequired: false }), false);
});

test('awaiting admission, then one round started after admission makes the device current', async () => {
  const { session, host } = await world();
  const admission = fakeAdmission('waiting-admission');
  const history = trackHistory(session, { admission, peers: host.peers, minRetryMs: 10, maxRetryMs: 20 });
  try {
    assert.equal(history.value, 'awaiting-admission');
    // A round that started before admission proves nothing about the admitted view.
    await synchronizeHost(session, host.peers);
    assert.equal(history.value, 'awaiting-admission');
    const before = hostRoundsStarted(session);
    const seen = [];
    history.subscribe(value => seen.push(value));
    admission.set('admitted');
    await until(() => history.value === 'current', 'current after admission');
    assert.ok(hostRoundsStarted(session) > before, 'becoming ready requests its own host round');
    assert.deepEqual(seen, ['catching-up', 'current']);
  } finally { history.close(); await session.close(); }
});

test('an unreachable host with no peers is unknown; a peer makes it catching-up; recovery makes it current', async () => {
  const { session, host } = await world();
  host.state.offline = true;
  const history = trackHistory(session, { peers: host.peers, minRetryMs: 20, maxRetryMs: 40 });
  try {
    await until(() => history.value === 'unknown', 'unknown while offline');
    session.setConnectedPeers(1);
    await until(() => history.value === 'catching-up', 'a connected peer may still deliver history');
    session.setConnectedPeers(0);
    await until(() => history.value === 'unknown', 'unknown again');
    host.state.offline = false;
    await until(() => history.value === 'current', 'the retry converges once the host is back');
  } finally { history.close(); await session.close(); }
});

test('a private log is current only after a mailbox round that was not held for a snapshot', async () => {
  const { session, host } = await world({ privateLog: true });
  let hold = true;
  // Participation holds the mailbox scope while a fetched snapshot waits (participation.mjs).
  const participation = acquireHostSync(session, host.peers, { holdMailbox: () => hold });
  const history = trackHistory(session, { peers: host.peers, minRetryMs: 20, maxRetryMs: 40 });
  try {
    await (await session.command('say', 'local', { operationId: 'local-1' })).materialized();
    await participation.synchronize();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(history.value, 'catching-up', 'a held mailbox round never proves the device caught up');
    hold = false;
    await until(() => history.value === 'current', 'current after an unheld mailbox round');
  } finally { history.close(); participation.release(); await session.close(); }
});

test('the owner-facing session carries status.history and re-notifies on resume', async () => {
  const { session, host } = await world();
  const history = trackHistory(session, { peers: host.peers, minRetryMs: 10, maxRetryMs: 20 });
  const facing = ownerFacingSession(session, { history });
  try {
    const statuses = [], changes = [];
    const stopStatus = facing.session.onStatus(status => statuses.push(status.history));
    const stopChange = facing.session.onChange(change => changes.push(change));
    await until(() => facing.session.status.history === 'current', 'history forwarded in status');
    assert.ok(statuses.includes('current'), 'a history change is a status notice');
    assert.equal(session.status.history, undefined, 'the controllers keep the session itself');
    // Methods and getters still reach the session.
    assert.equal(facing.session.applicationId, session.applicationId);
    assert.equal(facing.session.revision().digest, session.revision().digest);
    const extensions = facing.extensions({ async call(name) { if (name === 'inner') return 'ok'; throw Object.assign(Error('EXTENSION_UNKNOWN'), { code: 'EXTENSION_UNKNOWN' }); } });
    assert.equal(await extensions.call('inner', []), 'ok');
    const before = statuses.length;
    assert.equal(await extensions.call('owner.resumed', []), null);
    assert.equal(statuses.length, before + 1, 'resume re-sends the status');
    assert.equal(changes.length, 1, 'resume emits one change, so live views re-derive');
    assert.equal(changes[0].kind, 'materialized');
    assert.equal(changes[0].revision.digest, session.revision().digest);
    stopStatus(); stopChange();
    facing.resumed();
    assert.equal(changes.length, 1, 'unsubscribed listeners hear nothing');
  } finally { facing.close(); history.close(); await session.close(); }
});
