import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bytesToHex, createApplicationSession, createLogGenesis, encodeRecord, openApplicationDevice, operationIdDigest,
} from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createHttpSyncHandler } from '@chronolog/peer-session/mirror';
import { MESH_LIMITS, participateApplication, selectMeshPeers } from '../../session/participation.mjs';
import { admissionLeaderDelayMs } from '../../session/admission.mjs';
import { acquireHostSync } from '../../session/host-sync.mjs';

const hexId = n => n.toString(16).padStart(64, '0');

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

test('selectMeshPeers: full mesh <= 12 peers, bounded random-k + anchors above threshold', () => {
  const selfId = hexId(1);
  const small = Array.from({ length: MESH_LIMITS.fullMeshThreshold }, (_, i) => ({ identity: hexId(i + 1) }));
  const smallPicked = selectMeshPeers(small, { selfId });
  assert.equal(smallPicked.length, MESH_LIMITS.fullMeshThreshold - 1);
  assert.ok(!smallPicked.some(p => p.identity === selfId));

  const large = Array.from({ length: 60 }, (_, i) => ({ identity: hexId(i + 1) }));
  const anchorSet = new Set([hexId(45), hexId(52), hexId(59)]);
  const firstTenIds = new Set(large.slice(1, 1 + MESH_LIMITS.maxOutbound).map(p => p.identity));
  let variedFromPrefix = false;
  for (let seed = 1; seed <= 8; seed++) {
    const picked = selectMeshPeers(large, {
      selfId,
      isAnchor: id => anchorSet.has(id),
      random: mulberry32(seed * 97),
    });
    assert.equal(picked.length, MESH_LIMITS.maxOutbound);
    assert.ok(!picked.some(p => p.identity === selfId));
    const pickedAnchors = picked.filter(p => anchorSet.has(p.identity));
    assert.ok(pickedAnchors.length >= MESH_LIMITS.anchorCount, 'must include up to anchorCount anchors');
    if (picked.some(p => !firstTenIds.has(p.identity))) variedFromPrefix = true;
  }
  assert.ok(variedFromPrefix, 'random-k selection must not pile onto the first N peers in list order');

  // Respects existing connected peers so total outbound stays capped at maxOutbound.
  const connected = new Set([hexId(2), hexId(3), hexId(4), hexId(5), hexId(6)]);
  const remaining = selectMeshPeers(large, { selfId, connected, random: mulberry32(7) });
  assert.equal(remaining.length, MESH_LIMITS.maxOutbound - connected.size);
  assert.ok(remaining.every(p => !connected.has(p.identity)));
});

test('admissionLeaderDelayMs: solo admin admits immediately; N online admins elect one deterministic rank-0 leader', () => {
  const admins = Array.from({ length: 8 }, (_, i) => hexId(100 + i));
  const target = hexId(999);
  assert.equal(admissionLeaderDelayMs(target, admins[0], []), 0);
  assert.equal(admissionLeaderDelayMs(target, admins[0], [admins[0]]), 0);

  const delays = admins.map(me => admissionLeaderDelayMs(target, me, admins, { stepMs: 400, maxDelayMs: 2400 }));
  assert.equal(delays.filter(d => d === 0).length, 1, 'exactly one admin must be rank 0 (0ms)');
  assert.ok(delays.every(d => d >= 0 && d <= 2400));
  // Determinism across repeated calls and permutations of candidate list order.
  const reversed = [...admins].reverse();
  const delays2 = admins.map(me => admissionLeaderDelayMs(target, me, reversed, { stepMs: 400, maxDelayMs: 2400 }));
  assert.deepEqual(delays, delays2);

  // Leadership distributes across different targets rather than always picking the same admin.
  const leaders = new Set();
  for (let i = 0; i < 32; i++) {
    const t = hexId(2000 + i);
    const leader = admins.find(me => admissionLeaderDelayMs(t, me, admins) === 0);
    assert.ok(leader);
    leaders.add(leader);
  }
  assert.ok(leaders.size >= 4, `expected distributed leadership across admins, got ${leaders.size}`);
});

test('participateApplication passive viewer on public read-only log skips discovery/WebRTC and consumes public feed + packs', async () => {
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
    // Writer authors two public operations: op1 goes into an immutable pack, op2 stays in the live tail.
    await (await writer.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { op: 'set', key: 'a', value: 'from-pack' } }] })).materialized();
    await (await writer.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { op: 'set', key: 'b', value: 'from-tail' } }] })).materialized();
    const facts = await writer.exportFacts();
    assert.equal(facts.publicOps.length, 2);

    const packBytes = encodeRecord({
      format: 'tendril-public-pack/v1',
      logId: bytesToHex(writer.logId ? new Uint8Array(0) : new Uint8Array(0)),
      firstSeq: 1,
      lastSeq: 1,
      ops: [facts.publicOps[0]],
    });
    const packHash = hexId(42);

    const calls = { advertise: 0, discover: 0, listenInvitations: 0, directOpen: 0, feed: 0, pack: 0 };
    const peers = {
      syncEndpoint: { baseUrl: 'https://public.invalid/_tendril', fetch: async () => new Response(null, { status: 404 }) },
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
      async fetchPublicFeed({ sinceSeq = 0 } = {}) {
        calls.feed++;
        if (sinceSeq >= 2) return { notModified: true, etag: 'W/"v2"' };
        return {
          logId: writer.logId,
          stateRoot: writer.stateRoot,
          historyDigest: writer.historyDigest,
          controlRevision: 'c1',
          mailboxRevision: 'm2',
          snapshot: null,
          packs: [{ hash: packHash, firstSeq: 1, lastSeq: 1, count: 1, bytes: packBytes.byteLength, createdAt: Date.now() }],
          tailSeq: 2,
          tailOps: [bytesToBase64(facts.publicOps[1])],
          controlOps: [],
          etag: 'W/"v2"',
        };
      },
      async fetchPublicPack(hash) {
        calls.pack++;
        return hash === packHash ? packBytes : null;
      },
      async fetchSnapshot() { return null; },
      async fetchSnapshotByHash() { return null; },
    };

    const participation = participateApplication(viewer, {
      peers,
      openDirectConnection: async () => { calls.directOpen++; throw new Error('unexpected direct dial'); },
    });

    try {
      // Wait for passive viewer to pull the public feed + pack and materialize both keys.
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const notes = viewer.topic('notes');
        if (notes?.a === 'from-pack' && notes?.b === 'from-tail') break;
        await new Promise(r => setTimeout(r, 25));
      }
      const notes = viewer.topic('notes');
      assert.equal(notes?.a, 'from-pack', 'viewer should materialize packed op');
      assert.equal(notes?.b, 'from-tail', 'viewer should materialize live tail op');
      assert.ok(calls.feed >= 1, 'viewer should pull public feed');
      assert.equal(calls.pack, 1, 'viewer should fetch each immutable pack once');
      assert.equal(calls.advertise, 0, 'passive public viewer must not advertise in discovery');
      assert.equal(calls.discover, 0, 'passive public viewer must not read discovery directory');
      assert.equal(calls.listenInvitations, 0, 'passive public viewer must not open invitation listener');
      assert.equal(calls.directOpen, 0, 'passive public viewer must not dial WebRTC peers');
    } finally {
      await participation.close();
    }
  } finally {
    await writer.close();
    await viewer.close();
  }
});

test('acquireHostSync coverControl prevents re-downloading public ops already covered by an adopted snapshot', async () => {
  const writerDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const readerDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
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
  const writer = await createApplicationSession({ device: writerDev, genesis: created.genesisBytes, casNodes: created.casNodes });
  const reader = await createApplicationSession({ device: readerDev, genesis: created.genesisBytes, casNodes: created.casNodes });

  try {
    await (await writer.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { key: 'k1', value: 'v1' } }] })).materialized();
    await (await writer.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { key: 'k2', value: 'v2' } }] })).materialized();
    const snapBytes = await writer.exportMaterializedSnapshot();
    assert.ok(snapBytes instanceof Uint8Array);
    const coveredFacts = await writer.exportFacts();
    const coveredIds = coveredFacts.publicOps.map(bytes => bytesToHex(operationIdDigest(bytes)));
    assert.equal(coveredIds.length, 2);

    // Author one more op AFTER the snapshot.
    await (await writer.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { key: 'k3', value: 'v3' } }] })).materialized();
    const allFacts = await writer.exportFacts();
    assert.equal(allFacts.publicOps.length, 3);

    const factsById = new Map(allFacts.publicOps.map(bytes => [bytesToHex(operationIdDigest(bytes)), { id: bytesToHex(operationIdDigest(bytes)), kind: 'public-op', bytes }]));
    const requestedIds = [];
    const handler = createHttpSyncHandler({
      basePath: '/_tendril',
      store: {
        async listIds(scope) { return scope === 'control' ? [...factsById.keys()] : []; },
        async getFacts(scope, ids) {
          if (scope !== 'control') return [];
          requestedIds.push(...ids);
          return ids.filter(id => factsById.has(id)).map(id => factsById.get(id));
        },
        async putFacts(_scope, items) { return { accepted: items.length }; },
      },
    });

    const adopted = await reader.importMaterializedSnapshot(snapBytes);
    assert.equal(adopted, true);
    const link = acquireHostSync(reader, {
      syncEndpoint: { baseUrl: 'https://host.invalid/_tendril', fetch: (url, init) => handler(new Request(url, init)) },
    });
    try {
      link.coverControl(coveredIds);
      await link.synchronize();
      const notes = reader.topic('notes');
      assert.equal(notes?.k1, 'v1');
      assert.equal(notes?.k2, 'v2');
      assert.equal(notes?.k3, 'v3');
      // Only the 1 uncovered op (k3) should have been fetched during the initial round.
      assert.equal(requestedIds.length, 1, `expected only 1 uncovered op requested, got ${requestedIds.length}`);
      assert.ok(!coveredIds.includes(requestedIds[0]), 'covered op must not be re-downloaded');
    } finally {
      link.release();
    }
  } finally {
    await writer.close();
    await reader.close();
  }
});
