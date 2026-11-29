import assert from 'node:assert/strict';
import test from 'node:test';
import { bytesToHex, encryptedEnvelopeDigest } from '@chronolog/peer-session';
import { encodeEncryptedEnvelope } from '@chronolog/peer-session/kernel';
import { createHttpSyncHandler, FactIdSet } from '@chronolog/peer-session/mirror';
import { participateApplication } from '../../session/participation.mjs';

const NONCE = 'a1b2c3d4e5f6';
const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
const envelope = n => encodeEncryptedEnvelope({
  version: 1, logId: new Uint8Array(32), opId: new Uint8Array(32).fill(n), author: new Uint8Array(32).fill(7),
  epoch: 0, nonce: new Uint8Array(24), ciphertext: new Uint8Array(32).fill(n),
});
const digest = raw => bytesToHex(encryptedEnvelopeDigest(raw));

/** In-memory sync-v3 host recording every pushed fact id. */
function syncHost(initial = []) {
  const held = new Map(initial.map(raw => [digest(raw), raw]));
  const pushed = [], requests = [];
  const store = {
    async listIds(scope) { return scope === 'mailbox' ? [...held.keys()] : []; },
    async getFacts(scope, ids) { return scope === 'mailbox' ? ids.filter(id => held.has(id)).map(id => ({ id, bytes: held.get(id) })) : []; },
    async putFacts(scope, items) {
      for (const item of items) { pushed.push(item.id); if (scope === 'mailbox') held.set(item.id, item.bytes); }
      return { accepted: items.length, meta: { controlRevision: `${NONCE}.0`, mailboxRevision: `${NONCE}.${held.size}` } };
    },
    async getMeta() { return { controlRevision: `${NONCE}.0`, mailboxRevision: `${NONCE}.${held.size}` }; },
  };
  const handler = createHttpSyncHandler({ store, basePath: '/_tendril' });
  return {
    held, pushed, requests,
    endpoint: { baseUrl: 'https://host.test/_tendril', fetch: (url, init) => { requests.push(String(url)); return handler(new Request(url, init)); } },
  };
}

function peersFor(host, extra = {}) {
  return {
    syncEndpoint: host.endpoint,
    async discover() { return { applicationId: 'app', peers: [], revision: `${NONCE}.0` }; },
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
    ...extra,
  };
}

/** The `connectHttpSync` surface of a private-log session holding `local` envelopes. */
function mockSession(local = [], { wantsSnapshot = false, keyMissing = false } = {}) {
  const abort = new AbortController(), envelopes = new Map(local.map(raw => [digest(raw), raw]));
  const factListeners = new Set(), changeListeners = new Set();
  let hasKey = !keyMissing;
  const session = {
    identity: { publicKey: '11'.repeat(32) }, device: { storageId: 'self', identity: { publicKey: '11'.repeat(32) } },
    signal: abort.signal, genesis: { privateLog: true }, isReader: () => true,
    factIds(scope) { const ids = new FactIdSet(); if (scope === 'private') for (const id of envelopes.keys()) ids.add(id); return ids; },
    exportFactsById(scope, ids) {
      return { publicOps: [], evidence: [], encryptedEnvelopes: scope === 'private' ? ids.map(id => envelopes.get(id)).filter(Boolean) : [] };
    },
    async mergeFacts(delta, { source } = {}) {
      for (const raw of delta.encryptedEnvelopes) envelopes.set(digest(raw), raw);
      for (const listener of factListeners) listener({ items: delta.encryptedEnvelopes.map(() => ({ source })) });
    },
    onFacts(listener) { factListeners.add(listener); return () => factListeners.delete(listener); },
    onChange(listener) { changeListeners.add(listener); return () => changeListeners.delete(listener); },
    missingCasDependencies: () => [], diagnostics: () => [],
    async exportFacts() { return { encryptedEnvelopes: [...envelopes.values()], publicOps: [], casNodes: [] }; },
    async connectPeer() { throw new Error('unused'); },
    wantsSnapshotBootstrap: () => wantsSnapshot && envelopes.size === 0,
    currentEpoch: () => 0, hasEpochKey: () => hasKey,
    imported: [],
    async importMaterializedSnapshot(bytes) { session.imported.push({ bytes, envelopesHeld: envelopes.size }); return true; },
  };
  return {
    session, envelopes,
    author(n) { const raw = envelope(n); envelopes.set(digest(raw), raw); for (const listener of factListeners) listener({ items: [{ source: 'local' }] }); },
    deliverKey() { hasKey = true; for (const listener of changeListeners) listener(); },
    close: () => abort.abort(),
  };
}

const participate = (session, peers) => participateApplication(session, { peers, passiveDialDelayMs: 0, async openDirectConnection() { throw new Error('unused'); } });

test('a fresh session holding what the host holds uploads nothing (sync-v3 reconciliation)', async () => {
  const shared = [envelope(1), envelope(2), envelope(3)];
  const host = syncHost(shared);
  const device = mockSession(shared);
  const controller = participate(device.session, peersFor(host));
  await tick(300);
  assert.ok(host.requests.some(url => url.endsWith('/sync/mailbox')), 'the mailbox scope was reconciled');
  assert.deepEqual(host.pushed, [], 'zero redundant uploads after bootstrap');
  device.close(); await controller.close();
});

test('a fresh session uploads exactly the envelopes the host lacks and pulls the rest', async () => {
  const host = syncHost([envelope(1), envelope(2)]);
  const device = mockSession([envelope(2), envelope(3)]);
  const controller = participate(device.session, peersFor(host));
  await tick(300);
  assert.deepEqual(host.pushed, [digest(envelope(3))]);
  assert.ok(device.envelopes.has(digest(envelope(1))));
  device.close(); await controller.close();
});

test('a newly authored fact reaches the host without waiting for a notification', async () => {
  const host = syncHost();
  const device = mockSession([envelope(1)]);
  const controller = participate(device.session, peersFor(host));
  await tick(300);
  device.author(2);
  await tick(600);
  assert.deepEqual(host.pushed, [digest(envelope(1)), digest(envelope(2))]);
  device.close(); await controller.close();
});

test('while a fetched snapshot waits for its key the mailbox is held, then adopted before envelopes arrive', async () => {
  const host = syncHost([envelope(1), envelope(2)]);
  const device = mockSession([], { wantsSnapshot: true, keyMissing: true });
  let fetches = 0;
  const peers = peersFor(host, { async fetchSnapshot() { fetches++; return { bytes: new Uint8Array([1, 2, 3]), opCount: 2 }; } });
  const controller = participate(device.session, peers);
  await tick(300);
  assert.equal(fetches, 1, 'the ciphertext is prefetched before the key arrives');
  assert.equal(device.envelopes.size, 0, 'no envelopes downloaded while the snapshot waits');
  assert.equal(device.session.imported.length, 0);
  device.deliverKey();
  await tick(300);
  assert.equal(fetches, 1, 'the prefetched bytes are reused');
  assert.equal(device.session.imported.length, 1);
  assert.equal(device.session.imported[0].envelopesHeld, 0, 'adopted before any mailbox envelope');
  assert.equal(device.envelopes.size, 2, 'the suffix follows the snapshot');
  device.close(); await controller.close();
});

test('a reloaded device never re-uploads the snapshot of history it booted with', async () => {
  // A page with 40 operations: before, every boot uploaded a whole snapshot after its first sync,
  // a request that could land after the page looked converged and idle.
  const shared = Array.from({ length: 40 }, (_, n) => envelope(n + 1));
  const host = syncHost(shared);
  const device = mockSession(shared);
  const uploads = [];
  device.session.exportMaterializedSnapshot = async () => new Uint8Array(64);
  const controller = participate(device.session, peersFor(host, {
    async uploadSnapshot(bytes) { uploads.push(device.envelopes.size); return { stored: true }; },
  }));
  await tick(300);
  await controller.resume(); await tick(100);
  assert.deepEqual(uploads, [], 'the booted history is already the host\'s');
  for (let n = 0; n < 25; n++) device.author(100 + n);
  await tick(300);
  await controller.resume(); await tick(100);
  assert.deepEqual(uploads, [65], 'twenty-five operations this session added earn one upload');
  device.close(); await controller.close();
});

test('a boot-fetched snapshot and the envelopes prefetched while waiting are used on admission without another fetch or round', async () => {
  const host = syncHost([envelope(1), envelope(2)]);
  const device = mockSession([], { wantsSnapshot: true, keyMissing: true });
  let fetches = 0;
  const boot = Promise.resolve({ bytes: new Uint8Array([1, 2, 3]), opCount: 2 });
  const peers = peersFor(host, { async fetchSnapshot() { fetches++; return null; } });
  const controller = participateApplication(device.session, { peers, passiveDialDelayMs: 0, snapshotPrefetch: boot, async openDirectConnection() { throw new Error('unused'); } });
  await tick(300);
  assert.equal(fetches, 0, 'the snapshot the boot fetched is used, not fetched again');
  assert.equal(device.envelopes.size, 0, 'prefetched envelopes stay buffered ciphertext while the key is missing');
  const prefetches = host.requests.filter(url => url.endsWith('/sync/mailbox')).length;
  assert.ok(prefetches >= 1, 'the mailbox was prefetched while waiting');
  let mailboxRequestsAtMerge = null;
  const merge = device.session.mergeFacts;
  device.session.mergeFacts = async (delta, options) => {
    await merge(delta, options);
    if (mailboxRequestsAtMerge === null && device.envelopes.size === 2) mailboxRequestsAtMerge = host.requests.filter(url => url.endsWith('/sync/mailbox')).length;
  };
  device.deliverKey();
  await tick(300);
  assert.equal(device.session.imported.length, 1, 'the prefetched snapshot is imported on admission');
  assert.equal(device.session.imported[0].envelopesHeld, 0, 'adopted before any envelope is merged');
  assert.equal(device.envelopes.size, 2);
  assert.equal(mailboxRequestsAtMerge, prefetches, 'the envelopes came from the prefetch, not a mailbox round after admission');
  device.close(); await controller.close();
});

test('the mailbox stays held until the snapshot import finishes, so no request asks for covered history', async () => {
  const host = syncHost([envelope(1), envelope(2)]);
  const device = mockSession([], { wantsSnapshot: true });
  let importing = false, finish;
  const mailboxDuringImport = [];
  device.session.importMaterializedSnapshot = async () => {
    importing = true;
    await new Promise(resolve => { finish = resolve; });
    importing = false;
    return true;
  };
  const peers = peersFor({ ...host, endpoint: { ...host.endpoint, fetch: (url, init) => {
    if (importing && String(url).endsWith('/sync/mailbox')) mailboxDuringImport.push(url);
    return host.endpoint.fetch(url, init);
  } } }, { async fetchSnapshot() { return { bytes: new Uint8Array([1, 2, 3]), opCount: 2 }; } });
  const controller = participate(device.session, peers);
  await tick(300);
  assert.equal(importing, true, 'the import is running');
  assert.deepEqual(mailboxDuringImport, [], 'no mailbox request while the snapshot is being adopted');
  finish();
  await tick(300);
  assert.equal(device.envelopes.size, 2, 'the mailbox follows the import');
  device.close(); await controller.close();
});

test('a key that arrives while the snapshot downloads adopts it as soon as the download lands', async () => {
  const host = syncHost([envelope(1)]);
  const device = mockSession([], { wantsSnapshot: true, keyMissing: true });
  let land;
  const download = new Promise(resolve => { land = resolve; });
  const peers = peersFor(host, { fetchSnapshot: () => download });
  const controller = participate(device.session, peers);
  await tick(100);
  device.deliverKey();
  await tick(50);
  land({ bytes: new Uint8Array([1, 2, 3]), opCount: 1 });
  await tick(300);
  assert.equal(device.session.imported.length, 1, 'adopted without waiting for another change');
  assert.equal(device.session.imported[0].envelopesHeld, 0);
  device.close(); await controller.close();
});

/** A mock session holding `publicOps` control ops that can export a control bundle. */
function controlSession(publicOps, status = {}) {
  const device = mockSession([]);
  const exports = [];
  const privateIds = device.session.factIds;
  Object.assign(device.session, {
    factIds(scope) {
      if (scope !== 'public') return privateIds(scope);
      const ids = new FactIdSet();
      for (let i = 0; i < publicOps; i++) ids.add(i.toString(16).padStart(64, '0'));
      return ids;
    },
    status: { canAuthor: false, ...status },
    async exportControlSnapshot(options) { exports.push(options); return new Uint8Array([9, 9, 9]); },
  });
  return { ...device, exports };
}

const uploadsFor = host => {
  const uploads = [];
  return { uploads, peers: peersFor(host, { async uploadControlSnapshot(bytes) { uploads.push(bytes); return { stored: true, opCount: 0 }; } }) };
};

test('control bundle: a device whose bootstrap had none seeds the host once after its first sync', async () => {
  const host = syncHost();
  const device = controlSession(30);
  const { uploads, peers } = uploadsFor(host);
  const controller = participateApplication(device.session, { peers, passiveDialDelayMs: 0, controlSnapshotOps: 0, async openDirectConnection() { throw new Error('unused'); } });
  await tick(300);
  assert.equal(uploads.length, 1);
  assert.deepEqual(device.exports, [{ includeReachableCas: false, minOps: 16 }]);
  device.close(); await controller.close();
});

test('control bundle: no upload while within 16 ops of the host bundle, on a warm boot, or while the device\'s own bundle is provisional', async () => {
  for (const [ops, options, status] of [
    [40, { controlSnapshotOps: 30 }, {}],
    [500, {}, {}],
    [40, { controlSnapshotOps: 0 }, { controlSnapshot: 'provisional' }],
  ]) {
    const host = syncHost();
    const device = controlSession(ops, status);
    const { uploads, peers } = uploadsFor(host);
    const controller = participateApplication(device.session, { peers, passiveDialDelayMs: 0, ...options, async openDirectConnection() { throw new Error('unused'); } });
    await tick(300);
    assert.equal(uploads.length, 0, JSON.stringify({ ops, options, status }));
    assert.equal(device.exports.length, 0);
    device.close(); await controller.close();
  }
});

test('a private log whose control state has not arrived yet (epoch -1) waits for it instead of giving the snapshot up', async () => {
  const host = syncHost([envelope(1)]);
  const device = mockSession([], { wantsSnapshot: true });
  let epoch = -1;
  device.session.currentEpoch = () => epoch;
  const peers = peersFor(host, { async fetchSnapshot() { return { bytes: new Uint8Array([1, 2, 3]), opCount: 1 }; } });
  const controller = participate(device.session, peers);
  await tick(200);
  assert.equal(device.session.imported.length, 0, 'no import that could not open');
  assert.equal(device.envelopes.size, 0, 'the mailbox stays held');
  epoch = 0;
  device.deliverKey();
  await tick(200);
  assert.equal(device.session.imported.length, 1);
  assert.equal(device.session.imported[0].envelopesHeld, 0);
  device.close(); await controller.close();
});

test('adoptedStateRead resolves on the first readView and restores the session\'s own method', async () => {
  const { adoptedStateRead } = await import('../../session/participation.mjs');
  class Session { async readView() { return { revision: 'r' }; } }
  const session = new Session();
  const waiting = adoptedStateRead(session, { timeoutMs: 1000 });
  assert.ok(Object.hasOwn(session, 'readView'), 'observed while waiting');
  assert.deepEqual(await session.readView(), { revision: 'r' }, 'the read itself is unchanged');
  assert.equal(await waiting, true);
  assert.equal(Object.hasOwn(session, 'readView'), false, 'the prototype method is back');
  assert.equal(await adoptedStateRead(session, { timeoutMs: 20 }), false, 'nobody reads: it times out');
  assert.equal(Object.hasOwn(session, 'readView'), false);
});
