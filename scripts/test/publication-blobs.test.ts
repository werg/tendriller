import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  attachAgentContentPinner,
  retainPublicationBlobs,
  recoverPublicationAsset,
  recoverPublication,
  type PublicationFileDescriptor,
} from '../../session/publication-blobs.ts';
import { computeBlobDagHash, computeCasHash, encodeCasNode, encodeTreeNode } from '@chronolog/peer-session/kernel';

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const dagHash = (bytes: Uint8Array): string => computeBlobDagHash(new Uint8Array(bytes));

type ContentTarget = string | { hash?: string; id?: string };

interface MockBlobSession {
  blobs: Map<string, Uint8Array>;
  pinned: Set<string>;
  cas?: { get(hash: string): Promise<{ bytes: Uint8Array } | null> };
  readView?: () => Promise<{ topics: string[]; topic(name: string): unknown; release(): void }>;
  onChange?: (listener: (event: { kind: string; changedTopics: string[] }) => void) => () => void;
  content: {
    put(bytes: Uint8Array): Promise<{ profile: 'chronolog-blob-v2'; visibility: 'public'; mediaType: string; hash: string; bytes: number }>;
    get(target: ContentTarget, options?: { expectedBytes?: number }): Promise<Uint8Array | null>;
    pin(target: ContentTarget): Promise<void>;
    unpin(target: ContentTarget): Promise<void>;
    pruneCache(): Promise<{ evictedCount: number; evictedBytes: number }>;
  };
}

/** A release `{ files, treeRoot }` whose tree node a mock session serves from its local CAS. */
function withRelease(
  session: MockBlobSession,
  files: PublicationFileDescriptor[],
  entries: [string, Uint8Array][],
): { files: PublicationFileDescriptor[]; treeRoot: string } {
  const tree = encodeTreeNode({
    format: 'chronolog-tree/v1',
    entries: Object.fromEntries(entries.map(([path, bytes]) => [path, `cas:sha256-${dagHash(bytes)}`])),
  });
  const root = computeCasHash(tree.bytes, tree.links);
  session.cas = { get: async (hash: string) => (hash === root ? { bytes: tree.bytes } : null) };
  return { files, treeRoot: `cas:sha256-${root}` };
}

/** A content store keyed like Chronolog public blobs (`key`: blob-DAG hash by default). */
function createMockBlobSession({ key = dagHash }: { key?: (bytes: Uint8Array) => string } = {}): MockBlobSession {
  const blobs = new Map<string, Uint8Array>();
  const pinned = new Set<string>();
  return {
    blobs,
    pinned,
    content: {
      async put(bytes: Uint8Array) {
        const copy = new Uint8Array(bytes);
        const hash = key(copy);
        blobs.set(hash, copy);
        return { profile: 'chronolog-blob-v2' as const, visibility: 'public' as const, mediaType: 'application/octet-stream', hash, bytes: copy.byteLength };
      },
      async get(target: ContentTarget, options: { expectedBytes?: number } = {}) {
        const hash = typeof target === 'string' ? target : (target?.hash ?? target?.id);
        const found = hash === undefined ? null : (blobs.get(hash) ?? null);
        if (found === null) return null;
        if (options.expectedBytes !== undefined && found.byteLength !== options.expectedBytes) {
          throw new Error('CONTENT_BLOB_INVALID');
        }
        return new Uint8Array(found);
      },
      async pin(target: ContentTarget) {
        const id = typeof target === 'string' ? target : (target?.hash ?? target?.id);
        if (id) pinned.add(id);
      },
      async unpin(target: ContentTarget) {
        const id = typeof target === 'string' ? target : (target?.hash ?? target?.id);
        if (id) pinned.delete(id);
      },
      async pruneCache() { return { evictedCount: 0, evictedBytes: 0 }; },
    },
  };
}

test('retainPublicationBlobs verifies hashes, and pins retained blobs', async () => {
  const html = new TextEncoder().encode('<!doctype html><h1>v1</h1>');
  const htmlHash = sha256Hex(html);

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

/** A page session's captured views over `state` (`{ [topic]: value }`), recording each topic read. */
function withViews(session: MockBlobSession, state: Record<string, unknown>, reads: string[] = []): string[] {
  session.readView = async () => ({
    topics: Object.keys(state),
    topic(name: string) { reads.push(name); return state[name] ?? null; },
    release() {},
  });
  return reads;
}

test('recoverPublication falls back to the page log content when the host prunes old versions (404)', async () => {
  const v1Html = new TextEncoder().encode('<!doctype html><h1>Pruned historical v1</h1>');
  const sharedCss = new TextEncoder().encode('body { color: #222; }');
  const v1HtmlFile: PublicationFileDescriptor = { path: 'index.html', hash: sha256Hex(v1Html), size: v1Html.byteLength, type: 'text/html' };
  const sharedCssFile: PublicationFileDescriptor = { path: 'app.css', hash: sha256Hex(sharedCss), size: sharedCss.byteLength, type: 'text/css' };
  // Peer 1 retained v1's blobs locally when publishing; host later pruned v1's HTML (404), keeping only shared CSS.
  const peerSession = createMockBlobSession();
  const publication = withRelease(peerSession, [v1HtmlFile, sharedCssFile], [['index.html', v1Html], ['app.css', sharedCss]]);
  await retainPublicationBlobs(peerSession, [{ hash: v1HtmlFile.hash, bytes: v1Html }]);

  const recovered = await recoverPublication(peerSession, publication, {
    seedFromHost: true,
    async fetchHost(file: PublicationFileDescriptor) {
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
  const file: PublicationFileDescriptor = { path: 'app.js', hash: sha256Hex(realBytes), size: realBytes.byteLength, type: 'text/javascript' };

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
  withViews(agentMock, { gallery: { items: [{ ref: { profile: 'authored-content-v1', id: mediaHash, bytes: mediaBytes.byteLength } }] } });
  const pinner = attachAgentContentPinner(agentMock);
  const res = await pinner.scanNow();
  assert.equal(res.pinned >= 0, true);
  assert.equal(agentMock.pinned.has(mediaHash), true);
  pinner.close();
});

test('content pinner rescans only changed topics, unpins dropped references and stays within its byte budget', async () => {
  const session = createMockBlobSession({ key: sha256Hex });
  const items: { profile: string; id: string; bytes: number }[] = [];
  for (const label of ['a', 'b', 'c']) {
    const bytes = new TextEncoder().encode(`photo-${label}`.padEnd(100, '.'));
    await session.content.put(bytes);
    items.push({ profile: 'authored-content-v1', id: sha256Hex(bytes), bytes: bytes.byteLength });
  }
  const state: Record<string, { items: typeof items }> = { gallery: { items: [items[0], items[1]] }, notes: { items: [] } };
  let onChange: ((event: { kind: string; changedTopics: string[] }) => void) | undefined;
  session.onChange = listener => { onChange = listener; return () => {}; };
  const reads = withViews(session, state);
  const pinner = attachAgentContentPinner(session, { maxBytes: 250 });
  await pinner.scanNow();
  assert.deepEqual([...session.pinned].sort(), [items[0].id, items[1].id].sort());

  // Only the changed topic is re-read; a reference removed from state is unpinned.
  reads.length = 0;
  state.gallery = { items: [items[1]] };
  onChange?.({ kind: 'materialized', changedTopics: ['gallery'] });
  await pinner.scanNow();
  assert.deepEqual(reads, ['gallery']);
  assert.equal(session.pinned.has(items[0].id), false);

  // Exceeding the byte budget releases the oldest pin instead of growing without bound.
  state.notes = { items: [items[0], items[2]] };
  onChange?.({ kind: 'materialized', changedTopics: ['notes'] });
  await pinner.scanNow();
  assert.ok(session.pinned.size <= 2, 'at most 250 bytes of 100-byte items stay pinned');
  assert.equal(session.pinned.has(items[1].id), false, 'the oldest pin is released first');
  pinner.close();
});

test('the pinner evicts what nothing references once the cache is over its budget', { timeout: 30_000 }, async t => {
  const [{ pageClient, pageLogHost }, { agentPipe }] = await Promise.all([
    import('./page-log-fixture.ts'),
    import('../../docs/tutorial/shared/helpers/agent-pipe.ts'),
  ]);
  const host = pageLogHost();
  const pipe = agentPipe();
  t.after(() => host.close());
  const session = pageClient(await host.open({ account: 'agent:keeper', imports: pipe.imports, topics: pipe.topics }));
  for (let i = 0; i < 4; i++) await session.content.put(new Uint8Array(1000).fill(i + 1));
  const cached = async () => (await (await session.content.store()).stats()).totalBytes;
  assert.ok(await cached() >= 4000, `cached ${await cached()}`);
  const pinner = attachAgentContentPinner(session, { maxBytes: 2000 });
  t.after(() => pinner.close());
  await pinner.scanNow();
  assert.ok(await cached() <= 2000, `cached ${await cached()}`);
});

test('a release the host pruned is recovered from the page log content another device retained', { timeout: 30_000 }, async t => {
  const [{ pageClient, pageLogHost }, { agentPipe }] = await Promise.all([
    import('./page-log-fixture.ts'),
    import('../../docs/tutorial/shared/helpers/agent-pipe.ts'),
  ]);
  const host = pageLogHost();
  const pipe = agentPipe();
  t.after(() => host.close());
  const open = async (account: string) => pageClient(await host.open({ account, imports: pipe.imports, topics: pipe.topics }));
  const publisher = await open('agent:publisher');
  const reader = await open('acct:owner');
  await host.syncAll();
  const htmlV1 = new TextEncoder().encode('<!doctype html><h1>Pruned historical release v1</h1>');
  const jsV1 = new TextEncoder().encode('console.log("historical bundle");'.repeat(2500));
  const files: PublicationFileDescriptor[] = [
    { path: 'index.html', hash: sha256Hex(htmlV1), size: htmlV1.byteLength, type: 'text/html' },
    { path: 'app.js', hash: sha256Hex(jsV1), size: jsV1.byteLength, type: 'text/javascript' },
  ];
  // The publishing device retains the release's files as the page log's content (put there and on the log service)
  assert.deepEqual(
    await retainPublicationBlobs(publisher, [
      { hash: files[0].hash, bytes: htmlV1, type: 'text/html' },
      { hash: files[1].hash, bytes: jsV1, type: 'text/javascript' },
    ]),
    { supported: true, retained: 2, skipped: 0 },
  );
  // The release's tree names each path's blob; the host's CAS mirror serves the tree node
  const tree = encodeTreeNode({
    format: 'chronolog-tree/v1',
    entries: { 'index.html': `cas:sha256-${dagHash(htmlV1)}`, 'app.js': `cas:sha256-${dagHash(jsV1)}` },
  });
  const root = computeCasHash(tree.bytes, tree.links);
  const mirror = { fetchNode: async (hash: string) => (hash === root ? { hash, bytes: encodeCasNode(tree.bytes, tree.links) } : null) };
  const recovered = await recoverPublication(reader, { files, treeRoot: `cas:sha256-${root}` }, {
    mirror,
    fetchHost: async () => new Response('pruned', { status: 404 }),
  });
  assert.equal(recovered.complete, true);
  assert.equal(recovered.fromHost, 0);
  assert.equal(recovered.fromPeers, 2);
  assert.deepEqual(recovered.files.find(f => f.path === 'index.html')?.bytes, htmlV1);
  assert.deepEqual(recovered.files.find(f => f.path === 'app.js')?.bytes, jsV1);
});
