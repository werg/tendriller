// Opening a private release reads what the page needs to start, not the whole app.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPrivateRelease, privateReleaseTreeRoot, sha256Hex } from '../../contract/private-publication.ts';
import { fake } from './helpers/fake.ts';

interface ReleaseFile {
  path: string;
  size: number;
  type: string;
  hash: string;
  content: { id: string };
}

interface FakeApp {
  content: {
    get(ref: string | { id?: string; hash?: string }, options?: { expectedBytes?: number }): Promise<Uint8Array | null>;
  };
  signal?: AbortSignal;
  cas?: { getMany(hashes: readonly string[]): Promise<({ links: readonly string[] } | null)[]> };
  session?: {
    fetchContent(hashes: readonly string[], opts: unknown, extra?: { links?: boolean }): Promise<number>;
  };
}

async function release(sizes: [string, number][]) {
  const bodies = new Map<string, Uint8Array>();
  const files: ReleaseFile[] = [];
  for (const [path, size] of sizes) {
    const bytes = new Uint8Array(size).fill(path.length);
    const hash = await sha256Hex(bytes);
    const content = { id: await sha256Hex(new TextEncoder().encode(path)) };
    bodies.set(content.id, bytes);
    files.push({ path, size, type: 'application/octet-stream', hash, content });
  }
  const reads: string[] = [];
  const app: FakeApp = {
    content: { get: async (ref, _options = undefined) => { const id = typeof ref === 'string' ? ref : ref.id ?? ref.hash ?? ''; reads.push(id); return bodies.get(id) ?? null; } },
  };
  return { app, reads, record: { entry: 'app.mjs', css: ['app.css'], treeRoot: await privateReleaseTreeRoot(files as unknown as Parameters<typeof privateReleaseTreeRoot>[0]), files } };
}

test('a private release opens with its entry, HTML and CSS and at most 2 MiB of small files; the rest load on demand', async () => {
  const KiB = 1024;
  // 12 small assets of 300 KiB: 3.6 MiB in all, each under the 512 KiB file limit
  const assets: [string, number][] = Array.from({ length: 12 }, (_, i) => [`img/${String(i).padStart(2, '0')}.png`, 300 * KiB]);
  const { app, reads, record } = await release([['app.mjs', 700 * KiB], ['app.html', 4 * KiB], ['app.css', 2 * KiB], ...assets, ['big.wasm', 900 * KiB]]);
  const opened = await openPrivateRelease(fake(app), fake(record));
  assert.deepEqual(opened.files.map(f => f.path), ['app.mjs', 'app.html', 'app.css', 'img/00.png', 'img/01.png', 'img/02.png', 'img/03.png', 'img/04.png', 'img/05.png'],
    'the entry (even over 512 KiB), the HTML, the CSS, then small files up to 2 MiB');
  assert.equal(reads.length, 9);
  assert.deepEqual(opened.lazy.map(f => f.path), ['img/06.png', 'img/07.png', 'img/08.png', 'img/09.png', 'img/10.png', 'img/11.png', 'big.wasm']);
  const later = await opened.readFile('img/11.png');
  assert.ok(later);
  assert.equal(later.bytes.byteLength, 300 * KiB, 'a file left out reads when the app asks for it');
  assert.equal(reads.length, 10);
  const all = await openPrivateRelease(fake(app), fake(record), { eagerTotalBytes: Infinity });
  assert.equal(all.lazy.map(f => f.path).join(), 'big.wasm', 'without the total cap only the large file waits');
});

test('a concurrent cache commit cannot strand a private release during page recovery (membership seed 31)', async () => {
  const { app, record } = await release([['app.mjs', 128], ['app.css', 32]]);
  const get = app.content.get;
  const calls: [string, number | undefined][] = [];
  app.content.get = async (ref, options) => {
    calls.push([typeof ref === 'string' ? ref : ref.id ?? '', options?.expectedBytes]);
    if (calls.length === 1) throw Error('CONTENT_CACHE_CONTENTION');
    return get(ref, options);
  };
  const opened = await openPrivateRelease(fake(app), fake(record));
  assert.deepEqual(opened.files.map(f => f.path), ['app.mjs', 'app.css']);
  // Eager files are read one at a time (parallel reads collide on the cache's one revision), so
  // the contended file is retried before the next is read
  assert.deepEqual(calls, [[record.files[0].content.id, 128], [record.files[0].content.id, 128], [record.files[1].content.id, 32]]);
});

test('release reads bound persistent contention and still reject corrupt or missing content', async () => {
  for (const [reason, attempts] of [['CONTENT_CACHE_CONTENTION', 3], ['private_content_mismatch', 2], ['private_content_missing', 1]] as const) {
    const { app, record } = await release([['app.mjs', 128]]);
    let calls = 0;
    app.content.get = async () => {
      calls++;
      if (reason === 'private_content_missing') return null;
      if (reason === 'CONTENT_CACHE_CONTENTION' || calls === 1) throw Error('CONTENT_CACHE_CONTENTION');
      return new Uint8Array(128);
    };
    await assert.rejects(openPrivateRelease(fake(app), fake(record)), (error: Error & { code?: string }) => (error.code ?? error.message) === reason);
    assert.equal(calls, attempts);
  }
});

test('closing a page during cache contention stops recovery before another read', async () => {
  const { app, record } = await release([['app.mjs', 128]]);
  const controller = new AbortController();
  app.signal = controller.signal;
  let calls = 0;
  app.content.get = async () => {
    calls++;
    controller.abort();
    throw Error('CONTENT_CACHE_CONTENTION');
  };
  await assert.rejects(openPrivateRelease(fake(app), fake(record)), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('openPrivateRelease batch-prefetches missing eager roots in one closure RPC and caches decrypted opens', async () => {
  const { app, reads, record } = await release([['app.mjs', 256], ['app.html', 128], ['app.css', 64], ['page.mjs', 512]]);
  const fetched: { hashes: string[]; links: boolean }[] = [];
  app.cas = { getMany: async hashes => hashes.map(() => null) };
  app.session = {
    fetchContent: async (hashes, _opts, extra) => {
      fetched.push({ hashes: [...hashes].sort(), links: extra?.links !== false });
      return hashes.length;
    },
  };
  const first = await openPrivateRelease(fake(app), fake(record));
  const second = await openPrivateRelease(fake(app), fake(record));
  assert.equal(first, second, 'repeated opens of the same treeRoot reuse the cached decrypted release');
  assert.equal(fetched.length, 1, 'all eager files prefetch in one batched closure RPC');
  assert.equal(fetched[0].links, true);
  assert.equal(fetched[0].hashes.length, 4);
  assert.equal(reads.length, 4, 'each eager file is read and decrypted once');
});

test('files whose manifests are on the device already are fetched together too, not one by one', async () => {
  const { app, record } = await release([['app.mjs', 256], ['app.html', 128], ['app.css', 64], ['page.mjs', 512]]);
  const manifests = new Set(record.files.map(f => f.content.id));
  const fetched: string[][] = [];
  app.cas = { getMany: async hashes => hashes.map(hash => (manifests.has(hash) ? { links: [`part-of-${hash}`] } : null)) };
  app.session = { fetchContent: async hashes => { fetched.push([...hashes].sort()); return hashes.length; } };
  await openPrivateRelease(fake(app), fake(record));
  assert.deepEqual(fetched, [[...manifests].map(id => `part-of-${id}`).sort()]);
});

test('nothing is fetched ahead when every part of the files is on the device', async () => {
  const { app, record } = await release([['app.mjs', 256], ['app.css', 64]]);
  let fetched = 0;
  app.cas = { getMany: async hashes => hashes.map(() => ({ links: [] })) };
  app.session = { fetchContent: async () => { fetched++; return 0; } };
  await openPrivateRelease(fake(app), fake(record));
  assert.equal(fetched, 0);
});
