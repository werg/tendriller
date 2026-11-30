import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bytesToHex, createApplicationSession, createLogGenesis, decodeSignedOperation, encodeRecord, openApplicationDevice, operationIdDigest,
} from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createHttpSyncHandler } from '@chronolog/peer-session/mirror';
import { participateApplication } from '../../session/participation.mjs';
import { acquireHostSync } from '../../session/host-sync.mjs';
import { trackHistory } from '../../session/history.mjs';

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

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
      logId: writer.logId,
      firstSeq: 1,
      lastSeq: 1,
      ops: [facts.publicOps[0]],
    });
    const packHash = bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', packBytes)));

    const calls = { advertise: 0, discover: 0, listenInvitations: 0, directOpen: 0, feed: 0, pack: 0, sync: 0 };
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

    const history = trackHistory(viewer, { peers });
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
      assert.equal(history.value, 'current');
      assert.equal(calls.sync, 0, 'the initial history check shares the feed read');
      assert.equal(calls.pack, 1, 'viewer should fetch each immutable pack once');
      assert.equal(calls.advertise, 0, 'passive public viewer must not advertise in discovery');
      assert.equal(calls.discover, 0, 'passive public viewer must not read discovery directory');
      assert.equal(calls.listenInvitations, 0, 'passive public viewer must not open invitation listener');
      assert.equal(calls.directOpen, 0, 'passive public viewer must not dial WebRTC peers');
    } finally {
      history.close();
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
    const coveredIds = coveredFacts.publicOps.map(bytes => bytesToHex(operationIdDigest(decodeSignedOperation(bytes).coreBytes)));
    assert.equal(coveredIds.length, 2);

    // Author one more op AFTER the snapshot.
    await (await writer.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { key: 'k3', value: 'v3' } }] })).materialized();
    const allFacts = await writer.exportFacts();
    assert.equal(allFacts.publicOps.length, 3);

    const factsById = new Map(allFacts.publicOps.map(bytes => [bytesToHex(operationIdDigest(decodeSignedOperation(bytes).coreBytes)), { id: bytesToHex(operationIdDigest(decodeSignedOperation(bytes).coreBytes)), kind: 'public-op', bytes }]));
    const requests = [];
    const handler = createHttpSyncHandler({
      basePath: '/_tendril',
      store: {
        async listIds(scope) { return scope === 'control' ? [...factsById.keys()] : []; },
        async getFacts(scope, ids) {
          if (scope !== 'control') return [];
          requests.push([...ids]);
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
      assert.equal(requests[0]?.length, 1, 'the initial round only requests the uncovered op');
      assert.ok(!coveredIds.includes(requests[0][0]), 'covered ops are fetched only for the background audit');
    } finally {
      link.release();
    }
  } finally {
    await writer.close();
    await reader.close();
  }
});
