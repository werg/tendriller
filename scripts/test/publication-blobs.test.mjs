import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  attachAgentContentPinner,
  retainPublicationBlobs,
  recoverPublicationAsset,
  recoverPublication,
} from '../../session/publication-blobs.mjs';
import { computeBlobDagHash, computeCasHash, encodeTreeNode } from '@chronolog/peer-session/kernel';

const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

const dagHash = bytes => computeBlobDagHash(new Uint8Array(bytes));

/** A content store keyed like Chronolog public blobs (`key`: blob-DAG hash by default). */
/** A release `{ files, treeRoot }` whose tree node a mock session serves from its local CAS. */
function withRelease(session, files, entries) {
  const tree = encodeTreeNode({ format: 'chronolog-tree/v1', entries: Object.fromEntries(entries.map(([path, bytes]) => [path, `cas:sha256-${dagHash(bytes)}`])) });
  const root = computeCasHash(tree.bytes, tree.links);
  session.readCasPayload = async hash => hash === root ? { payload: tree.bytes } : null;
  return { files, treeRoot: `cas:sha256-${root}` };
}

function createMockBlobSession({ key = dagHash } = {}) {
  const blobs = new Map();
  const pinned = new Set();
  return {
    blobs,
    pinned,
    content: {
      async put(bytes) {
        const copy = new Uint8Array(bytes);
        const hash = key(copy);
        blobs.set(hash, copy);
        return { hash, bytes: copy.byteLength };
      },
      async get(target, options = {}) {
        const hash = typeof target === 'string' ? target : (target?.hash ?? target?.id);
        const found = blobs.get(hash) ?? null;
        if (found === null) return null;
        if (options.expectedBytes !== undefined && found.byteLength !== options.expectedBytes) {
          throw new Error('CONTENT_BLOB_INVALID');
        }
        return new Uint8Array(found);
      },
      async pin(target) {
        const key = typeof target === 'string' ? target : (target?.hash ?? target?.id);
        if (key) pinned.add(key);
      },
      async unpin(target) {
        const key = typeof target === 'string' ? target : (target?.hash ?? target?.id);
        pinned.delete(key);
      },
      async pruneCache() { return { evictedCount: 0, evictedBytes: 0 }; },
    },
  };
}

test('retainPublicationBlobs no-ops gracefully on sessions without content.put, verifies hashes, and pins retained blobs', async () => {
  const html = new TextEncoder().encode('<!doctype html><h1>v1</h1>');
  const htmlHash = sha256Hex(html);

  const unsupported = await retainPublicationBlobs({ content: {} }, [{ hash: htmlHash, bytes: html }]);
  assert.deepEqual(unsupported, { supported: false, retained: 0, skipped: 1 });

  const session = createMockBlobSession();
  const retained = await retainPublicationBlobs(session, [
    { hash: htmlHash, bytes: Buffer.from(html).toString('base64') },
    { hash: htmlHash, bytes: html }, // duplicate hash skipped cleanly
  ]);
  assert.deepEqual(retained, { supported: true, retained: 1, skipped: 1 });
  assert.deepEqual(await session.content.get(dagHash(html)), html);
  assert.equal(session.pinned.has(dagHash(html)), true);

  await assert.rejects(
    retainPublicationBlobs(session, [{ hash: '00'.repeat(32), bytes: html }]),
    /PUBLICATION_HASH_MISMATCH|hash mismatch/i,
  );
  assert.equal(session.blobs.has(dagHash(html)), true);
});

test('recoverPublication falls back to Chronolog P2P blobs when host prunes old versions (404)', async () => {
  const v1Html = new TextEncoder().encode('<!doctype html><h1>Pruned historical v1</h1>');
  const sharedCss = new TextEncoder().encode('body { color: #222; }');
  const v1HtmlFile = { path: 'index.html', hash: sha256Hex(v1Html), size: v1Html.byteLength, type: 'text/html' };
  const sharedCssFile = { path: 'app.css', hash: sha256Hex(sharedCss), size: sharedCss.byteLength, type: 'text/css' };
  // Peer 1 retained v1's blobs locally when publishing; host later pruned v1's HTML (404), keeping only shared CSS.
  const peerSession = createMockBlobSession();
  const publication = withRelease(peerSession, [v1HtmlFile, sharedCssFile], [['index.html', v1Html], ['app.css', sharedCss]]);
  await retainPublicationBlobs(peerSession, [{ hash: v1HtmlFile.hash, bytes: v1Html }]);

  const recovered = await recoverPublication(peerSession, publication, {
    seedFromHost: true,
    async fetchHost(file) {
      if (file.hash === sharedCssFile.hash) {
        return new Response(sharedCss, { status: 200, headers: { 'Content-Type': 'text/css' } });
      }
      return new Response(JSON.stringify({ error: { code: 'publication_not_found' } }), { status: 404 });
    },
  });

  assert.equal(recovered.complete, true);
  assert.equal(recovered.fromHost, 1);
  assert.equal(recovered.fromPeers, 1);
  assert.equal(recovered.missing.length, 0);
  assert.deepEqual(recovered.assets.get(v1HtmlFile.hash), v1Html);
  assert.deepEqual(recovered.assets.get(sharedCssFile.hash), sharedCss);
  assert.equal(recovered.files.find(f => f.path === 'index.html')?.source, 'peer');
  assert.equal(recovered.files.find(f => f.path === 'app.css')?.source, 'host');
  // seedFromHost seeded & pinned the host-fetched CSS into the local peer blob store too
  assert.equal(peerSession.blobs.has(dagHash(sharedCss)), true);
  assert.equal(peerSession.pinned.has(dagHash(sharedCss)), true);
});

test('recoverPublicationAsset rejects tampered peer bytes and reports missing blobs cleanly', async () => {
  const realBytes = new TextEncoder().encode('authentic v1 bundle');
  const file = { path: 'app.js', hash: sha256Hex(realBytes), size: realBytes.byteLength, type: 'text/javascript' };

  const missingSession = createMockBlobSession();
  const notFound = await recoverPublicationAsset(missingSession, file, {
    fetchHost: async () => new Response('not found', { status: 404 }),
  });
  assert.equal(notFound, null);

  const tamperedBytes = new TextEncoder().encode('TAMPERED! v1 bundle');
  const corruptSession = {
    content: {
      async get() { return tamperedBytes; },
    },
  };
  await assert.rejects(
    recoverPublicationAsset(corruptSession, file, {
      blob: `cas:sha256-${dagHash(realBytes)}`,
      fetchHost: async () => new Response('not found', { status: 404 }),
    }),
  );
  // Without the file's blob ref (from a release treeRoot) peers are never asked.
  assert.equal(await recoverPublicationAsset(corruptSession, file, { fetchHost: async () => new Response('', { status: 404 }) }), null);

  // attachAgentContentPinner discovers and pins referenced content objects automatically
  const mediaBytes = new TextEncoder().encode('agent-pinned-photo');
  const mediaHash = sha256Hex(mediaBytes);
  const agentMock = createMockBlobSession({ key: sha256Hex });
  await agentMock.content.put(mediaBytes);
  agentMock.topic = name => name === '$reducers'
    ? { topics: { gallery: {} } }
    : name === 'gallery'
      ? { items: [{ ref: { profile: 'authored-content-v1', id: mediaHash, bytes: mediaBytes.byteLength } }] }
      : null;
  const pinner = attachAgentContentPinner(agentMock);
  const res = await pinner.scanNow();
  assert.equal(res.pinned >= 0, true);
  assert.equal(agentMock.pinned.has(mediaHash), true);
  pinner.close();
});

test('content pinner rescans only changed topics, unpins dropped references and stays within its byte budget', async () => {
  const session = createMockBlobSession({ key: sha256Hex });
  const items = [];
  for (const label of ['a', 'b', 'c']) {
    const bytes = new TextEncoder().encode(`photo-${label}`.padEnd(100, '.'));
    await session.content.put(bytes);
    items.push({ profile: 'authored-content-v1', id: sha256Hex(bytes), bytes: bytes.byteLength });
  }
  const state = { gallery: { items: [items[0], items[1]] }, notes: { items: [] } };
  const reads = [];
  let onChange;
  session.onChange = listener => { onChange = listener; return () => {}; };
  session.topic = name => {
    if (name === '$reducers') return { topics: { gallery: {}, notes: {} } };
    reads.push(name);
    return state[name] ?? null;
  };
  const pinner = attachAgentContentPinner(session, { maxBytes: 250 });
  await pinner.scanNow();
  assert.deepEqual([...session.pinned].sort(), [items[0].id, items[1].id].sort());

  // Only the changed topic is re-read; a reference removed from state is unpinned.
  reads.length = 0;
  state.gallery = { items: [items[1]] };
  onChange({ kind: 'materialized', changedTopics: ['gallery'] });
  await pinner.scanNow();
  assert.deepEqual(reads, ['gallery']);
  assert.equal(session.pinned.has(items[0].id), false);

  // Exceeding the byte budget releases the oldest pin instead of growing without bound.
  state.notes = { items: [items[0], items[2]] };
  onChange({ kind: 'materialized', changedTopics: ['notes'] });
  await pinner.scanNow();
  assert.ok(session.pinned.size <= 2, 'at most 250 bytes of 100-byte items stay pinned');
  assert.equal(session.pinned.has(items[1].id), false, 'the oldest pin is released first');
  pinner.close();
});

test('recoverPublication works end-to-end across real Chronolog peers over unified lazy content pipe', async () => {
  const {
    createApplicationSession,
    createLogGenesis,
    openApplicationDevice,
  } = await import('@chronolog/peer-session');
  const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel');

  function framedPair() {
    const stop = new AbortController();
    const queues = [[], []], wakes = [[], []];
    const side = idx => {
      const other = idx === 0 ? 1 : 0;
      return {
        signal: stop.signal,
        async send(frame) {
          stop.signal.throwIfAborted();
          queues[other].push(frame.slice());
          wakes[other].splice(0).forEach(fn => fn());
        },
        async *frames(sig) {
          const combined = sig ? AbortSignal.any([stop.signal, sig]) : stop.signal;
          while (!combined.aborted) {
            if (queues[idx].length > 0) { yield queues[idx].shift(); continue; }
            await new Promise(resolve => {
              const wake = () => { combined.removeEventListener('abort', wake); resolve(); };
              wakes[idx].push(wake);
              combined.addEventListener('abort', wake, { once: true });
            });
          }
        },
        async close() {
          if (!stop.signal.aborted) stop.abort(new Error('CLOSED'));
          wakes[0].splice(0).forEach(fn => fn());
          wakes[1].splice(0).forEach(fn => fn());
        },
      };
    };
    return [side(0), side(1)];
  }

  const devA = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const devB = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({
    creator: { publicKey: devA.identity.publicKey, wrapKey: devA.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    members: [{ publicKey: devB.identity.publicKey, wrapKey: devB.wrapKey.publicKey, reader: true, writer: true }],
    privateLog: true,
  });

  const sessA = await createApplicationSession({ device: devA, genesis: created.genesisBytes, casNodes: created.casNodes, epochKeys: new Map([[0, created.epoch0Key]]) });
  const sessB = await createApplicationSession({ device: devB, genesis: created.genesisBytes, casNodes: created.casNodes, epochKeys: new Map([[0, created.epoch0Key]]) });
  const [c1, c2] = framedPair();
  const [linkA, linkB] = await Promise.all([sessA.connectPeer({ connection: c1 }), sessB.connectPeer({ connection: c2 })]);

  try {
    const htmlV1 = new TextEncoder().encode('<!doctype html><h1>Pruned historical release v1</h1>');
    const jsV1 = new TextEncoder().encode('console.log("historical bundle");'.repeat(2500));
    await (await sessA.publishRelease({
      entry: 'index.html',
      files: [
        { path: 'index.html', bytes: htmlV1, type: 'text/html' },
        { path: 'app.js', bytes: jsV1, type: 'text/javascript' },
      ],
      authorTimestampMs: 100n,
    })).materialized();

    await linkA.synchronize();
    await linkB.synchronize();

    // Peer B reads the historical $publications manifest and recovers pruned v1 assets (host returns 404) via Chronolog P2P!
    const rev1 = (await sessB.query('$publications', { revision: 1 })).value;
    // B addresses the files through rev1's treeRoot; the tree node comes from the host's CAS mirror
    // (here served from A's public CAS), the bytes from A over the P2P blob pipe.
    const mirror = { fetchNode: async hash => (await sessA.exportCasNodes([hash], false)).find(node => node.hash === hash) ?? null };
    assert.equal(rev1.files.find(f => f.path === 'index.html').hash, sha256Hex(htmlV1), 'files are named by SHA-256');
    const recovered = await recoverPublication(sessB, rev1, {
      mirror,
      fetchHost: async () => new Response('pruned', { status: 404 }),
    });
    assert.equal(recovered.complete, true);
    assert.equal(recovered.fromHost, 0);
    assert.equal(recovered.fromPeers, 2);
    assert.deepEqual(recovered.files.find(f => f.path === 'index.html')?.bytes, htmlV1);
    assert.deepEqual(recovered.files.find(f => f.path === 'app.js')?.bytes, jsV1);
  } finally {
    await Promise.all([linkA.close(), linkB.close(), c1.close(), c2.close(), sessA.close(), sessB.close()]);
  }
});
