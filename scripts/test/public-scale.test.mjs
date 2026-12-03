import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bytesToHex, createApplicationSession, createLogGenesis, decodeSignedOperation, encodeRecord, openApplicationDevice, operationIdDigest,
} from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createHttpSyncHandler, encodeHttpSyncPayload } from '@chronolog/peer-session/mirror';
import { participateApplication } from '../../session/participation.mjs';
import { acquireHostSync } from '../../session/host-sync.mjs';
import { trackHistory } from '../../session/history.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { readinessOf } from '../../session/readiness.mjs';

const sha256 = async bytes => bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
const idOf = bytes => bytesToHex(operationIdDigest(decodeSignedOperation(bytes).coreBytes));

/** A `tendril-history-segment/v1` and its manifest entry. */
async function historySegment(logId, kind, firstSeq, lastSeq, ops) {
  const bytes = encodeRecord({ format: 'tendril-history-segment/v1', logId, kind, firstSeq, lastSeq, ops });
  return { bytes, entry: { hash: await sha256(bytes), kind, firstSeq, lastSeq, count: ops.length, bytes: bytes.byteLength } };
}

/** A history head as the host serves it: sync-v3 CBOR with the manifest in `meta`. */
function historyHead(logId, { segments = [], controlOps = [], ops = [], stateSnapshot = null, revision = '1.0', controlRevision = 'c1', mailboxRevision = 'm1' } = {}) {
  const manifest = { format: 'tendril-history-manifest/v1', logId, revision, segments, stateSnapshot, controlSnapshot: null,
    coverage: { ops: { throughSeq: 0, count: 0 }, control: { count: 0 } } };
  return encodeHttpSyncPayload({
    format: 'chronolog-http-sync/v3', ranges: [], want: [],
    push: [...controlOps, ...ops].map(bytes => ({ id: idOf(bytes), bytes })),
    meta: { logId, controlRevision, mailboxRevision, historyRevision: revision, controlTail: controlOps.length, manifest: encodeRecord(manifest) },
  }).slice();
}

test('a viewer (readiness.role) on a public log runs no discovery, invitations or links and reads the history head + segments', async () => {
  const writerDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const viewerDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({
    privateLog: false,
    creator: { publicKey: writerDev.identity.publicKey, wrapKey: writerDev.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    imports: {
      'app/notes': `export default {
        reduce(state, tx) {
          const next = { ...(state && typeof state === 'object' ? state : {}) };
          if (tx.payload && typeof tx.payload.key === 'string') next[tx.payload.key] = tx.payload.value;
          return { ok: true, state: next, events: [] };
        }
      };`,
    },
    topics: {
      $admission: {
        module: 'chronolog/admission',
        export: 'openAdmission',
        initialState: { admins: [writerDev.identity.publicKey], members: {}, openRead: true, openWrite: false, admission: null },
      },
      notes: { module: 'app/notes' },
    },
  });
  const writer = await createApplicationSession({
    device: writerDev, genesis: created.genesisBytes, casNodes: created.casNodes,
  });
  const viewer = await createApplicationSession({
    device: viewerDev, genesis: created.genesisBytes, casNodes: created.casNodes,
  });

  try {
    // Writer authors two public operations: op1 is archived into a history segment, op2 stays in the tail.
    await (await writer.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { op: 'set', key: 'a', value: 'from-pack' } }] })).materialized();
    await (await writer.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { op: 'set', key: 'b', value: 'from-tail' } }] })).materialized();
    const facts = await writer.exportFacts();
    assert.equal(facts.publicOps.length, 2);

    const segment = await historySegment(writer.logId, 'ops', 1, 1, [facts.publicOps[0]]);
    const head = historyHead(writer.logId, { segments: [segment.entry], ops: [facts.publicOps[1]] });

    const calls = { advertise: 0, discover: 0, listenInvitations: 0, directOpen: 0, feed: 0, segment: 0, sync: 0 };
    const peers = {
      syncEndpoint: { baseUrl: 'https://public.invalid/_tendril', fetch: async () => { calls.sync++; return new Response(null, { status: 404 }); } },
      watchDiscovery(_peerId, { signal } = {}) {
        let stop;
        const done = new Promise(resolve => { stop = resolve; });
        signal?.addEventListener('abort', stop, { once: true });
        const notifications = (async function* () {
          yield { type: 'ready', rev: '000000000001.1.0.0.2' };
          await done;
        })();
        return { notifications, close() { stop?.(); } };
      },
      async discover() { calls.discover++; return { applicationId: 'app', peers: [], revision: 'd1' }; },
      async advertise() { calls.advertise++; return { peerId: viewerDev.identity.publicKey, expiresAt: Date.now() + 60_000 }; },
      async withdraw() {},
      listenInvitations() { calls.listenInvitations++; return { invitations: (async function* () {})(), close() {} }; },
      async invite() {},
      rendezvous() { throw new Error('unexpected rendezvous'); },
      relay() { throw new Error('unexpected relay'); },
      async fetchHistoryHead({ ifNoneMatch } = {}) {
        calls.feed++;
        if (ifNoneMatch === 'W/"h1"') return { notModified: true, etag: 'W/"h1"' };
        return { bytes: head, etag: 'W/"h1"' };
      },
      async fetchHistorySegment(hash) {
        calls.segment++;
        return hash === segment.entry.hash ? segment.bytes : null;
      },
      async fetchSnapshot() { return null; },
      async fetchSnapshotByHash() { return null; },
    };

    const participation = participateApplication(viewer, {
      peers,
      openDirectConnection: async () => { calls.directOpen++; throw new Error('unexpected direct dial'); },
    });

    const history = trackHistory(viewer, { peers });
    try {
      // Wait for the viewer to pull the head + segment and materialize both keys.
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const notes = viewer.topic('notes');
        if (notes?.a === 'from-pack' && notes?.b === 'from-tail') break;
        await new Promise(r => setTimeout(r, 25));
      }
      const notes = viewer.topic('notes');
      assert.equal(notes?.a, 'from-pack', 'viewer should materialize the archived op');
      assert.equal(notes?.b, 'from-tail', 'viewer should materialize live tail op');
      assert.ok(calls.feed >= 1, 'viewer should pull the history head');
      assert.equal(history.value, 'current');
      assert.equal(calls.sync, 0, 'the initial history check shares the head read');
      assert.equal(calls.segment, 1, 'viewer should fetch each segment once');
      assert.equal(calls.advertise, 0, 'a viewer does not advertise in discovery');
      assert.equal(calls.discover, 0, 'a viewer does not read discovery directory');
      assert.equal(calls.listenInvitations, 0, 'a viewer does not open invitation listener');
      assert.equal(calls.directOpen, 0, 'a viewer does not dial WebRTC peers');
    } finally {
      history.close();
      await participation.close();
    }
  } finally {
    await writer.close();
    await viewer.close();
  }
});

test('role: a viewer made a writer becomes a peer (directory read, advertisement, dial); demoted, it stops them', async () => {
  const writerDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const viewerDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const writerKey = writerDev.identity.publicKey, viewerKey = viewerDev.identity.publicKey;
  const created = await createLogGenesis({
    privateLog: false,
    creator: { publicKey: writerKey, wrapKey: writerDev.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    topics: {
      $admission: {
        module: 'chronolog/admission', export: 'openAdmission',
        initialState: { admins: [writerKey], members: {}, openRead: true, openWrite: false, admission: null },
      },
    },
  });
  const writer = await createApplicationSession({ device: writerDev, genesis: created.genesisBytes, casNodes: created.casNodes });
  const viewer = await createApplicationSession({ device: viewerDev, genesis: created.genesisBytes, casNodes: created.casNodes });
  const opId = bytes => bytesToHex(operationIdDigest(decodeSignedOperation(bytes).coreBytes));
  const hostOps = async () => (await writer.exportFacts()).publicOps;
  const handler = createHttpSyncHandler({
    basePath: '/_tendril',
    store: {
      async listIds(scope) { return scope === 'control' ? (await hostOps()).map(opId) : []; },
      async getFacts(scope, ids) {
        if (scope !== 'control') return [];
        const byId = new Map((await hostOps()).map(bytes => [opId(bytes), bytes]));
        return ids.filter(id => byId.has(id)).map(id => ({ id, kind: 'public-op', bytes: byId.get(id) }));
      },
      async putFacts(_scope, items) { return { accepted: items.length }; },
    },
  });
  const calls = { feed: 0, sync: 0, discover: 0, advertise: 0, listenInvitations: 0, watch: 0, watchClosed: 0, rendezvous: 0 };
  const peers = {
    syncEndpoint: { baseUrl: 'https://host.invalid/_tendril', fetch: (url, init) => { calls.sync++; return handler(new Request(url, init)); } },
    watchDiscovery(_peerId, { signal } = {}) {
      calls.watch++;
      let stop;
      const done = new Promise(resolve => { stop = () => { calls.watchClosed++; resolve(); }; });
      signal?.addEventListener('abort', () => stop(), { once: true });
      const notifications = (async function* () { yield { type: 'ready', rev: '000000000001.1.0.0.2' }; await done; })();
      return { ready: Promise.resolve(), notifications, close() { stop?.(); } };
    },
    async discover() {
      calls.discover++;
      return { applicationId: 'app', revision: `d${calls.discover}`,
        peers: [{ advertisement: { peerId: writerKey, instance: 'writer-tab', storageId: 'writer-store', routes: [{ kind: 'invitation', peerId: writerKey, instance: 'writer-tab' }] }, expiresAt: Date.now() + 60_000 }] };
    },
    async advertise() { calls.advertise++; return { peerId: viewerKey, expiresAt: Date.now() + 60_000 }; },
    async withdraw() {},
    listenInvitations(_peerId, { signal } = {}) {
      calls.listenInvitations++;
      const closed = new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
      return { ready: Promise.resolve(), invitations: (async function* () { await closed; })(), close() {} };
    },
    async invite() {},
    rendezvous() { calls.rendezvous++; throw Object.assign(new Error('no rendezvous here'), { code: 'rendezvous_unavailable' }); },
    relay() { throw new Error('unexpected relay'); },
    async fetchHistoryHead() {
      calls.feed++;
      const ops = await hostOps();
      return { bytes: historyHead(writer.logId, { ops, controlRevision: `c${ops.length}`, revision: `${ops.length}.0` }), etag: null };
    },
    async fetchHistorySegment() { return null; },
    async fetchSnapshot() { return null; },
  };
  const setWriter = async writes => (await writer.submit({ visibility: 'public',
    updates: [{ topic: '$admission', input: { action: 'setMember', member: { publicKey: viewerKey, reader: true, writer: writes } } }] })).materialized();
  const until = async (check, ms = 5_000) => { const end = Date.now() + ms; while (!check() && Date.now() < end) await new Promise(r => setTimeout(r, 20)); return check(); };
  const participation = participateApplication(viewer, { peers, passiveDialDelayMs: 1, openDirectConnection: async () => { throw new Error('unexpected direct dial'); } });
  try {
    await until(() => calls.feed > 0);
    await participation.resume();
    assert.equal(readinessOf(viewer).value.role, 'viewer');
    assert.deepEqual([calls.discover, calls.advertise, calls.listenInvitations, calls.watch, calls.rendezvous, calls.sync], [0, 0, 0, 0, 0, 0],
      'a viewer reads the feed alone');

    await setWriter(true);
    await participation.resume();
    assert.ok(await until(() => calls.discover > 0 && calls.advertise > 0 && calls.rendezvous > 0),
      `promoted: directory read, advertised, dialed (${JSON.stringify(calls)})`);
    assert.equal(readinessOf(viewer).value.role, 'peer');
    assert.ok(calls.watch > 0 && calls.listenInvitations > 0, 'promoted: discovery and invitation sockets open');

    await setWriter(false);
    await participation.resume();
    assert.ok(await until(() => readinessOf(viewer).value.role === 'viewer'), 'demoted by the next host round');
    assert.ok(await until(() => calls.watchClosed >= calls.watch), 'demoted: the discovery socket closed (the host drops the advertisement)');
    const before = { ...calls };
    await participation.resume();
    await new Promise(r => setTimeout(r, 100));
    assert.deepEqual([calls.discover, calls.advertise, calls.rendezvous, calls.watch], [before.discover, before.advertise, before.rendezvous, before.watch],
      'demoted: no directory read, advertisement or dial');
    assert.ok(calls.feed > before.feed, 'demoted: reads the feed again');
  } finally {
    await participation.close();
    await writer.close();
    await viewer.close();
  }
});

async function coveredPublicSnapshot(snapshotTrust, { withPeers = false } = {}) {
  const writerDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const readerDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  // An attested public page (Chronolog's open admission does not keep `snapshotTrust` yet).
  const created = await createPageGenesis({
    identity: writerDev.identity, wrapKey: writerDev.wrapKey.publicKey, hostKey: 'ab'.repeat(1952), privateLog: false, snapshotTrust,
    imports: {
      'app/notes': `export default {
        reduce(state, tx) {
          const next = { ...(state && typeof state === 'object' ? state : {}) };
          if (tx.payload && typeof tx.payload.key === 'string') next[tx.payload.key] = tx.payload.value;
          return { ok: true, state: next, events: [] };
        }
      };`,
    },
    topics: { notes: { module: 'app/notes' } },
  });
  const writer = await createApplicationSession({ device: writerDev, genesis: created.genesisBytes, casNodes: created.casNodes });
  const reader = await createApplicationSession({ device: readerDev, genesis: created.genesisBytes, casNodes: created.casNodes });
  const opId = bytes => bytesToHex(operationIdDigest(decodeSignedOperation(bytes).coreBytes));
  await (await writer.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { key: 'k1', value: 'v1' } }] })).materialized();
  await (await writer.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { key: 'k2', value: 'v2' } }] })).materialized();
  const snapBytes = await writer.exportMaterializedSnapshot();
  const coveredIds = (await writer.exportFacts()).publicOps.map(opId);
  assert.equal(coveredIds.length, 2);
  // One more op AFTER the snapshot.
  await (await writer.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { key: 'k3', value: 'v3' } }] })).materialized();
  const factsById = new Map((await writer.exportFacts()).publicOps.map(bytes => [opId(bytes), { id: opId(bytes), kind: 'public-op', bytes }]));
  // Every id the host served, per request.
  const served = [];
  const handler = createHttpSyncHandler({
    basePath: '/_tendril',
    store: {
      async listIds(scope) { return scope === 'control' ? [...factsById.keys()] : []; },
      async getFacts(scope, ids) {
        if (scope !== 'control') return [];
        served.push([...ids]);
        return ids.filter(id => factsById.has(id)).map(id => factsById.get(id));
      },
      async putFacts(_scope, items) { return { accepted: items.length }; },
    },
  });
  assert.equal(await reader.importMaterializedSnapshot(snapBytes), true);
  // With peers: the host archived all three ops (two segments: the covered k1+k2, seq 1-2, and
  // k3, seq 3); its manifest's snapshot covers through seq 2.
  const writerOps = [...factsById.values()].map(item => item.bytes);
  const ordered = [...coveredIds.map(id => factsById.get(id).bytes), ...writerOps.filter(bytes => !coveredIds.includes(opId(bytes)))];
  const covered = await historySegment(writer.logId, 'ops', 1, 2, ordered.slice(0, 2));
  const uncovered = await historySegment(writer.logId, 'ops', 3, 3, ordered.slice(2));
  const fetched = [];
  const stateSnapshot = { drvRef: null, outputRef: `cas:sha256-${'ab'.repeat(32)}`, coversThroughSeq: 2,
    claim: null, bundle: { sealer: writerDev.identity.publicKey, epoch: -1, stateRoot: '', historyDigest: '', opCount: coveredIds.length, size: snapBytes.byteLength } };
  const link = acquireHostSync(reader, {
    syncEndpoint: { baseUrl: 'https://host.invalid/_tendril', fetch: (url, init) => handler(new Request(url, init)) },
    ...(withPeers ? {
      async fetchHistoryHead() { return { bytes: historyHead(writer.logId, { segments: [covered.entry, uncovered.entry], stateSnapshot }), etag: 'W/"h"' }; },
      async fetchHistorySegment(hash) { fetched.push(hash); return hash === covered.entry.hash ? covered.bytes : hash === uncovered.entry.hash ? uncovered.bytes : null; },
    } : {}),
  });
  link.coverControl(coveredIds);
  const close = async () => { link.release(); await writer.close(); await reader.close(); };
  return { reader, link, served, coveredIds, close, writerOps, logId: writer.logId, opCount: coveredIds.length, fetched, uncoveredSegment: uncovered.entry.hash };
}
const servedCovered = (served, coveredIds) => served.flat().filter(id => coveredIds.includes(id));
const until = async (check, ms = 5_000) => { const end = Date.now() + ms; while (!check() && Date.now() < end) await new Promise(r => setTimeout(r, 20)); return check(); };

test('coverControl: a round fetches only the uncovered ops; a provisional snapshot backfills the covered ones for its verifying replay', async () => {
  const { reader, link, served, coveredIds, close } = await coveredPublicSnapshot('verify');
  try {
    assert.equal(reader.status.snapshot, 'provisional');
    await link.synchronize();
    const notes = reader.topic('notes');
    assert.deepEqual([notes?.k1, notes?.k2, notes?.k3], ['v1', 'v2', 'v3']);
    assert.equal(served[0]?.length, 1, 'the round requests only the uncovered op');
    assert.ok(!coveredIds.includes(served[0][0]));
    assert.ok(await until(() => link.controlCoverage === 'held'), `the backfill holds the covered ops (${link.controlCoverage})`);
    assert.deepEqual(servedCovered(served, coveredIds).sort(), [...coveredIds].sort());
  } finally { await close(); }
});

test('coverControl: a trusted snapshot sends no backfill request; an explicit audit fetches the covered ops', async () => {
  const { reader, link, served, coveredIds, close } = await coveredPublicSnapshot('administrators');
  try {
    assert.equal(reader.status.snapshot, 'trusted');
    await link.synchronize();
    assert.equal(reader.topic('notes')?.k3, 'v3');
    await link.synchronize();
    await new Promise(r => setTimeout(r, 200));
    assert.equal(link.controlCoverage, 'covered', 'the cover stands');
    assert.deepEqual(servedCovered(served, coveredIds), [], 'no covered op was requested');
    const result = await link.audit();
    assert.deepEqual(servedCovered(served, coveredIds).sort(), [...coveredIds].sort(), 'the audit fetched the covered ops');
    assert.equal(result, 'confirmed');
  } finally { await close(); }
});

test('after a reload, a device whose adopted frontier settled never downloads the history it covers (covered reconcile, segment skip)', async () => {
  const writerDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createPageGenesis({
    identity: writerDev.identity, wrapKey: writerDev.wrapKey.publicKey, hostKey: 'ab'.repeat(1952), privateLog: false,
    imports: { 'app/notes': `export default { reduce(state, tx) { return { ok: true, state: { ...(state ?? {}), [tx.payload.key]: tx.payload.value }, events: [] }; } };` },
    topics: { notes: { module: 'app/notes' } },
  });
  const writer = await createApplicationSession({ device: writerDev, genesis: created.genesisBytes, casNodes: created.casNodes });
  // Another device of the same identity adopts the writer's own bundle: verified, so settled at once.
  const readerStore = new MemoryBytesStore();
  const openReader = async create => createApplicationSession({
    device: await openApplicationDevice({ store: readerStore, ...(create ? { create: true } : {}), managedSigner: writerDev.identity, managedWrapKey: writerDev.wrapKey }),
    genesis: created.genesisBytes, casNodes: created.casNodes,
  });
  let reader = await openReader(true);
  const opId = bytes => bytesToHex(operationIdDigest(decodeSignedOperation(bytes).coreBytes));
  try {
    for (const key of ['k1', 'k2']) await (await writer.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { key, value: key } }] })).materialized();
    assert.equal(await reader.importMaterializedSnapshot(await writer.exportMaterializedSnapshot()), true);
    const covered = [...reader.coveredFactIds('public')];
    assert.ok(covered.length >= 2, 'the settled frontier covers the history');
    // A reload: the link's in-memory cover is gone; the persisted coverage is what remains.
    await reader.close();
    reader = await openReader(false);
    for (let i = 0; i < 100 && reader.coveredFactIds('public').size < covered.length; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(reader.coveredFactIds('public').size, covered.length);
    await (await writer.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { key: 'k3', value: 'k3' } }] })).materialized();
    const factsById = new Map((await writer.exportFacts()).publicOps.map(bytes => [opId(bytes), { id: opId(bytes), kind: 'public-op', bytes }]));
    const served = [];
    const handler = createHttpSyncHandler({
      basePath: '/_tendril',
      store: {
        async listIds(scope) { return scope === 'control' ? [...factsById.keys()] : []; },
        async getFacts(scope, ids) { if (scope !== 'control') return []; served.push(...ids); return ids.filter(id => factsById.has(id)).map(id => factsById.get(id)); },
        async putFacts(_scope, items) { return { accepted: items.length }; },
        // The control meta names the history revision, so a round consults the history head.
        async getMeta(scope) { return scope === 'control' ? { historyRevision: '1.0' } : undefined; },
      },
    });
    // The host archived the history: a segment the served snapshot covers, and one after it.
    const ordered = [...covered.map(id => factsById.get(id).bytes), ...[...factsById.values()].filter(item => !covered.includes(item.id)).map(item => item.bytes)];
    const coveredSegment = await historySegment(writer.logId, 'ops', 1, covered.length, ordered.slice(0, covered.length));
    const rest = await historySegment(writer.logId, 'ops', covered.length + 1, ordered.length, ordered.slice(covered.length));
    const stateSnapshot = { drvRef: null, outputRef: `cas:sha256-${'cd'.repeat(32)}`, coversThroughSeq: covered.length, claim: null,
      bundle: { sealer: writerDev.identity.publicKey, epoch: -1, stateRoot: '', historyDigest: '', opCount: covered.length, size: 1 } };
    const fetched = [];
    const link = acquireHostSync(reader, {
      syncEndpoint: { baseUrl: 'https://host.invalid/_tendril', fetch: (url, init) => handler(new Request(url, init)) },
      async fetchHistoryHead() { return { bytes: historyHead(writer.logId, { segments: [coveredSegment.entry, rest.entry], stateSnapshot }), etag: 'W/"r"' }; },
      async fetchHistorySegment(hash) { fetched.push(hash); return hash === coveredSegment.entry.hash ? coveredSegment.bytes : hash === rest.entry.hash ? rest.bytes : null; },
    });
    try {
      // A critical control pass (admissions) and an ordinary round.
      await link.synchronize({ critical: true });
      await link.synchronize();
      assert.equal(reader.topic('notes')?.k3, 'k3');
      assert.deepEqual(served.filter(id => covered.includes(id)), [], 'no covered op was requested');
      // The persisted coverage still skips the covered segment after the reload.
      assert.ok(!fetched.includes(coveredSegment.entry.hash), 'the covered segment is skipped');
      assert.ok(fetched.includes(rest.entry.hash), 'the segment after it is fetched');
    } finally { link.release(); }
  } finally { await writer.close(); await reader.close(); }
});

test('an explicit audit of a trusted snapshot fetches the archived segments it covers before replaying', async () => {
  const { reader, link, close, fetched, uncoveredSegment, coveredIds } = await coveredPublicSnapshot('administrators', { withPeers: true });
  try {
    await link.synchronize();
    assert.deepEqual(fetched, [uncoveredSegment], 'rounds skip the covered segment');
    // No cover pending (the host archived the covered ops; nothing left to backfill over sync):
    // the audit still fetches the archived covered segment before it replays.
    link.coverControl([]);
    assert.equal(link.controlCoverage, 'none');
    const result = await link.audit();
    assert.equal(new Set(fetched).size, 2, 'the audit fetched the covered segment too');
    const held = reader.factIds('public');
    assert.ok(coveredIds.every(id => held.has(id)), 'every covered op is held for the replay');
    assert.ok(['confirmed', 'none'].includes(result), result);
  } finally { await close(); }
});

test('a session that adopted a snapshot skips the history segments it covers and fetches the rest', async () => {
  const { reader, link, coveredIds, close, writerOps, logId, opCount, fetched, uncoveredSegment } = await coveredPublicSnapshot('administrators', { withPeers: true });
  try {
    await link.synchronize();
    await link.synchronize();
    assert.equal(reader.topic('notes')?.k3, 'v3');
    assert.deepEqual(fetched, [uncoveredSegment], 'only the uncovered segment is fetched, once');
    assert.equal(coveredIds.length, opCount);
    assert.ok(writerOps.length === 3 && logId === reader.logId);
  } finally { await close(); }
});
