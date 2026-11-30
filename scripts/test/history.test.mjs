// `status.extensions.history` (session/history.mjs): the initial catch-up state derived from the admission
// phase and host sync-v3 convergence, against a real Chronolog sync-v3 handler in memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplicationSession, createLogGenesis, defineApplication, defineCommand, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createHttpSyncHandler } from '@chronolog/peer-session/mirror';
import { deriveHistory, roundConverged, trackHistory } from '../../session/history.mjs';
import { acquireHostSync, hostRoundsStarted, synchronizeHost } from '../../session/host-sync.mjs';
import { publishHistory } from '../../session/worker.mjs';

const REDUCER = `export default {
  reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), tx.payload], events: [] }; },
  query(state) { return Array.isArray(state) ? state : []; },
};`;
const definition = defineApplication({ id: 'history-test', version: '1', commands: {
  say: defineCommand({ description: 'Say', input: { type: 'string' }, prepare: text => [{ topic: 'notes', input: text }] }),
}, queries: {} });

function memoryHost() {
  const facts = { control: new Map(), mailbox: new Map() };
  // `state.refuse(scope, item)`: the host refuses that fact for good (as Tendriller's host refuses a
  // read-only member's envelope: `auth`) and never stores it.
  const store = {
    async listIds(scope) { return [...facts[scope].keys()]; },
    async getFacts(scope, ids) { return ids.filter(id => facts[scope].has(id)).map(id => facts[scope].get(id)); },
    async putFacts(scope, items) {
      const rejected = [];
      for (const item of items) {
        if (state.refuse?.(scope, item)) { rejected.push({ id: item.id, code: 'auth' }); state.refused++; continue; }
        facts[scope].set(item.id, item);
      }
      return { accepted: items.length - rejected.length, ...(rejected.length ? { rejected } : {}) };
    },
  };
  const handler = createHttpSyncHandler({ store, basePath: '/_tendril' });
  const state = { offline: false, hang: null, held: 0, refuse: null, refused: 0 };
  const fetch = async (url, init) => {
    if (state.offline) throw Object.assign(new TypeError('Failed to fetch'), { code: 'host_unreachable' });
    // A request held until `state.hang` resolves (then refused as a dropped connection), or its signal aborts.
    if (state.hang) {
      const held = state.hang;
      state.held++;
      await new Promise((resolve, reject) => {
        void held.then(() => reject(Object.assign(new TypeError('Failed to fetch'), { code: 'host_unreachable' })));
        if (init?.signal?.aborted) reject(init.signal.reason); else init?.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    }
    return handler(new Request(url, init));
  };
  return { state, facts, peers: { syncEndpoint: { baseUrl: 'https://host.test/_tendril', fetch } } };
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

test('roundConverged with `after` counts a round by when its scopes last asked the host, not when it started', () => {
  const ok = { converged: true, pulled: 0 };
  // A round already running at admission whose requests came after it proves the admitted view.
  const running = { ok: true, control: ok, mailbox: ok, mailboxHeld: false, requests: { control: 5, mailbox: 7 } };
  assert.equal(roundConverged(running, { mailboxRequired: true, after: 4 }), true);
  assert.equal(roundConverged(running, { mailboxRequired: true, after: 6 }), false, 'its control scope asked before readiness');
  assert.equal(roundConverged(running, { mailboxRequired: false, after: 6 }), false);
  assert.equal(roundConverged({ ...running, requests: { control: 5, mailbox: null } }, { mailboxRequired: true, after: 4 }), false,
    'a mailbox scope that sent no request proves nothing');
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

test('a round ended by closing its link (another tab took the network role) never leaves the device unknown', async () => {
  const { session, host } = await world();
  // Participation's run: its round is in flight when the tab turns out to be a follower and
  // releases the link (HTTP_SYNC_CLOSED). The round's failure lands after the tracker's own round.
  let unhang; host.state.hang = new Promise(resolve => { unhang = resolve; });
  const participation = acquireHostSync(session, host.peers);
  const paused = participation.synchronize().then(() => null, error => error);
  await until(() => host.state.held > 0, 'the participation round is waiting for the host');
  const history = trackHistory(session, { peers: host.peers, minRetryMs: 10, maxRetryMs: 20 });
  const seen = [];
  history.subscribe(value => seen.push(value));
  try {
    participation.release();
    host.state.hang = null;
    await until(() => history.value === 'current', 'the tracker\'s own round converges');
    unhang();
    const closed = await paused;
    assert.ok(closed, 'the released round failed');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(history.value, 'current', 'the closed round\'s late failure is not unreachability');
    assert.ok(!seen.includes('unknown'), `never unknown: ${seen.join(', ')}`);
  } finally { unhang(); history.close(); await session.close(); }
});

test('after current, a failed round is unknown and the tracker probes the host again until it answers', async () => {
  const { session, host } = await world();
  const history = trackHistory(session, { peers: host.peers, minRetryMs: 10, maxRetryMs: 20 });
  try {
    await until(() => history.value === 'current', 'current');
    host.state.offline = true;
    await synchronizeHost(session, host.peers).catch(() => {});
    assert.equal(history.value, 'unknown');
    const before = hostRoundsStarted(session);
    host.state.offline = false;
    await until(() => history.value === 'current', 'current again without any other caller');
    assert.ok(hostRoundsStarted(session) > before, 'the tracker ran the round');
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

test('an envelope the host refuses for good (a read-only member\'s write) never keeps a private log catching-up', async () => {
  const { session, host } = await world({ privateLog: true });
  const history = trackHistory(session, { peers: host.peers, minRetryMs: 10, maxRetryMs: 20 });
  try {
    await until(() => history.value === 'current', 'current before the refused write');
    // A modified client's write: stored and rejected locally, refused by the host (`auth`).
    const before = new Set(session.factIds('private').ids(''));
    host.state.refuse = scope => scope === 'mailbox';
    await (await session.command('say', 'refused by the host', { operationId: 'refused-1' })).materialized();
    const refused = [...session.factIds('private').ids('')].filter(id => !before.has(id));
    assert.equal(refused.length, 1, 'the device holds one envelope the host will not store');
    const round = await synchronizeHost(session, host.peers);
    assert.ok(host.state.refused > 0 && !host.facts.mailbox.has(refused[0]), 'the host refused the envelope');
    assert.ok(round.mailbox.refused?.some(item => item.id === refused[0] && item.code === 'auth'), 'the refusal is reported as refused for good');
    assert.ok(!round.mailbox.rejected?.some(item => item.id === refused[0]), 'not as a retryable rejection');
    assert.equal(round.mailbox.converged, true, 'apart from what it refused, the host holds what the device holds');
    await until(() => history.value === 'current', 'current despite the refused envelope');
    assert.deepEqual(session.status.extensions?.hostRefused, { facts: 1, control: 0, mailbox: 1, codes: { auth: 1 } }, 'published as hostRefused');
  } finally { history.close(); await session.close(); }
});

test('a change of this device\'s access offers refused facts again', async () => {
  const { session, host } = await world({ privateLog: true });
  const handle = acquireHostSync(session, host.peers);
  try {
    host.state.refuse = scope => scope === 'mailbox';
    await (await session.command('say', 'refused at first', { operationId: 'refused-2' })).materialized();
    const id = [...session.factIds('private').ids('')].at(-1);
    let round = await handle.synchronize();
    assert.ok(round.mailbox.refused?.some(item => item.id === id), 'refused for good');
    host.state.refuse = null;
    round = await handle.synchronize();
    assert.ok(!host.facts.mailbox.has(id), 'not offered again while the access is unchanged');
    // The device's access changes (administrator to writer): every client offers it again.
    session.isAdministrator = () => false;
    session.setStatusExtension('probe', 1);
    round = await handle.synchronize();
    assert.ok(host.facts.mailbox.has(id), 'offered again after the access change, and stored');
    assert.equal(round.mailbox.refused?.length ?? 0, 0);
    await until(() => session.status.extensions?.hostRefused === undefined, 'hostRefused cleared');
  } finally { handle.release(); await session.close(); }
});

test('the owner publishes history as the history status extension', async () => {
  const { session, host } = await world();
  const history = trackHistory(session, { peers: host.peers, minRetryMs: 10, maxRetryMs: 20 });
  const stop = publishHistory(session, history);
  try {
    const statuses = [];
    const stopStatus = session.onStatus(status => statuses.push(status.extensions?.history));
    await until(() => session.status.extensions?.history === 'current', 'history in status.extensions');
    assert.ok(statuses.includes('current'), 'a history change is a status notice');
    stopStatus();
    stop();
    assert.equal(session.status.extensions?.history, undefined, 'stopping removes the extension');
  } finally { stop(); history.close(); await session.close(); }
});

test('a history change caused by a status notice reaches later status listeners after that notice, not before it', async () => {
  // Chronolog delivers each status notice to its listeners in turn. The tracker listens first;
  // publishing synchronously from its listener emitted a nested notice, so a listener registered
  // after it (the owner's relay to the tab) got the new history and then the outer, older notice
  // (connectedPeers: 1, history: unknown) as its last word: "Offline" with a connected peer.
  const { session, host } = await world();
  host.state.offline = true;
  const history = trackHistory(session, { peers: host.peers, minRetryMs: 60_000, maxRetryMs: 60_000 });
  const stop = publishHistory(session, history);
  try {
    await until(() => session.status.extensions?.history === 'unknown', 'unknown while the host is unreachable');
    const seen = [];
    const stopStatus = session.onStatus(status => seen.push({ peers: status.connectedPeers, history: status.extensions?.history }));
    session.setConnectedPeers(1);
    await new Promise(resolve => setTimeout(resolve, 20));
    stopStatus();
    assert.equal(history.value, 'catching-up');
    assert.deepEqual(seen.at(-1), { peers: 1, history: 'catching-up' }, `the last notice is current: ${JSON.stringify(seen)}`);
  } finally { stop(); history.close(); await session.close(); }
});
