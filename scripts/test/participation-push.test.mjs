import assert from 'node:assert/strict';
import test from 'node:test';
import { createHttpSyncHandler, FactIdSet } from '@chronolog/peer-session/mirror';
import { participateApplication } from '../../session/participation.mjs';

const NONCE = 'a1b2c3d4e5f6';
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

function harness({ admitted = false } = {}) {
  const selfKey = '11'.repeat(1952), sessionAbort = new AbortController();
  const host = { c: 3, a: 0, d: 5, m: 0 };
  const calls = { sync: 0, discover: 0, advertise: 0 };
  const changes = new Set();
  const frames = [];
  let wake;
  const vector = () => `${NONCE}.${host.c}.${host.a}.${host.d}.${host.m}`;
  const push = frame => { frames.push(frame); wake?.(); };
  const meta = () => ({ controlRevision: `${NONCE}.${host.c}`, mailboxRevision: `${NONCE}.${host.m}` });
  const handler = createHttpSyncHandler({ basePath: '/_tendril', store: {
    async listIds() { return []; }, async getFacts() { return []; },
    async putFacts() { return { accepted: 0, meta: meta() }; }, async getMeta() { return meta(); },
  } });
  const peers = {
    syncEndpoint: { baseUrl: 'https://host.test/_tendril', fetch: async (url, init) => { calls.sync++; await tick(); return handler(new Request(url, init)); } },
    async discover() { calls.discover++; await tick(); return { applicationId: 'app', peers: [], revision: `${NONCE}.${host.d}` }; },
    async advertise() { calls.advertise++; return { ok: true }; },
    async withdraw() { return { ok: true }; },
    watchDiscovery(_id, { signal }) {
      return { ready: Promise.resolve(), closed: Promise.resolve({ code: 1000, reason: '' }), close() {},
        notifications: { async *[Symbol.asyncIterator]() {
          while (!signal.aborted) {
            if (frames.length) { yield frames.shift(); continue; }
            await new Promise(resolve => { wake = resolve; signal.addEventListener('abort', resolve, { once: true }); });
          }
        } } };
    },
    listenInvitations(_id, { signal }) {
      return { ready: Promise.resolve(), closed: Promise.resolve({ code: 1000, reason: '' }), close() {},
        invitations: { async *[Symbol.asyncIterator]() { await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); } } };
    },
    async invite() {}, rendezvous() { return { ready: new Promise(() => {}), close() {} }; }, relay() { throw new Error('unused'); },
  };
  const session = {
    identity: { publicKey: selfKey }, device: { storageId: 'self', identity: { publicKey: selfKey } }, signal: sessionAbort.signal,
    genesis: { privateLog: true }, isReader: () => admitted,
    onChange(listener) { changes.add(listener); return () => changes.delete(listener); }, onFacts: () => () => {},
    factIds: () => new FactIdSet(), exportFactsById: () => ({ publicOps: [], encryptedEnvelopes: [], evidence: [] }),
    missingCasDependencies: () => [], diagnostics: () => [],
    // Chronolog's sync link: refused facts are offered again when this device's standing changes.
    isBlockedAuthor: () => false, member: () => null, snapshotCoveredFactIds: () => [], coveredFactIds: () => new Set(),
    async exportFacts() { return { encryptedEnvelopes: [], publicOps: [], casNodes: [] }; },
    async mergeFacts() {}, async connectPeer() { throw new Error('unused'); },
  };
  const notifications = [];
  const controller = participateApplication(session, {
    peers, passiveDialDelayMs: 0,
    async openDirectConnection() { throw new Error('unused'); },
    onNotification: n => notifications.push(n),
  });
  return { host, calls, push, vector, notifications, controller,
    change: value => { for (const listener of changes) listener(value); },
    close: () => { sessionAbort.abort(); return controller.close(); } };
}

test('boot reads each host scope once even when the first ready arrives mid-refresh', async () => {
  const h = harness();
  h.push({ type: 'ready', rev: h.vector() });
  await tick(); await tick(); await tick(); await tick();
  assert.equal(h.calls.discover, 1);
  // The link's own first pass and the boot refresh coalesce into at most two root exchanges.
  assert.ok(h.calls.sync >= 1 && h.calls.sync <= 2, `sync requests: ${h.calls.sync}`);
  assert.equal(h.notifications.length, 1);
  await h.close();
});

test('a pushed change re-reads only its scope; an unchanged vector costs nothing', async () => {
  const h = harness();
  await new Promise(resolve => setTimeout(resolve, 300));
  const base = { ...h.calls };
  h.host.d++;
  h.push({ type: 'changed', rev: h.vector() });
  await tick(); await tick();
  assert.deepEqual(h.calls, { ...base, discover: base.discover + 1 });
  h.push({ type: 'changed', rev: h.vector() });
  await tick(); await tick();
  assert.deepEqual(h.calls, { ...base, discover: base.discover + 1 });
  h.host.c++;
  h.push({ type: 'changed', rev: h.vector() });
  await tick(); await tick(); await tick();
  assert.equal(h.calls.sync, base.sync + 1);
  assert.equal(h.calls.discover, base.discover + 1);
  // A notification without a vector (older host) still refreshes everything.
  h.push({ type: 'changed' });
  await tick(); await tick(); await tick();
  assert.equal(h.calls.discover, base.discover + 2);
  await h.close();
});

test('pending-work reads stay inside the local owner and initiate no host traffic', async () => {
  const h = harness({ admitted: true });
  try {
    await new Promise(resolve => setTimeout(resolve, 300));
    const before = { ...h.calls };
    for (let i = 0; i < 20; i++) {
      const work = await h.controller.extensions.call('participation.pendingWork');
      assert.deepEqual(work, h.controller.pendingWork);
      assert.equal(work.network, false);
      assert.deepEqual(work.checkpoint, { evaluating: false, scheduled: false, deferred: false, writing: false, auditScheduled: false, auditing: false });
    }
    assert.deepEqual(h.calls, before);
  } finally { await h.close(); }
});

test('pending-work reads report an awaiting device\'s scheduled fallback without starting it', async () => {
  const h = harness();
  try {
    await new Promise(resolve => setTimeout(resolve, 300));
    const before = { ...h.calls };
    for (let i = 0; i < 20; i++) {
      const work = await h.controller.extensions.call('participation.pendingWork');
      assert.deepEqual(work, h.controller.pendingWork);
      assert.equal(work.network, true, 'the already scheduled admission fallback is network work');
      assert.deepEqual(work.checkpoint, { evaluating: false, scheduled: false, deferred: false, writing: false, auditScheduled: false, auditing: false });
    }
    assert.deepEqual(h.calls, before, 'reading diagnostics does not run the fallback');
  } finally { await h.close(); }
});

test('a local audit basis notification does not re-advertise an unchanged settled route', async () => {
  const h = harness();
  try {
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(h.calls.advertise, 1, 'the live watcher and invitation listener have confirmed this advertisement');
    const before = { ...h.calls };
    h.change({ revision: { stateRoot: 'b'.repeat(64), basis: { state: 'replayed', control: 'replayed' } } });
    await tick(); await tick();
    assert.deepEqual(h.calls, before, 'the actual introduction adapter memo prevents audit-only HTTP traffic');
  } finally { await h.close(); }
});
