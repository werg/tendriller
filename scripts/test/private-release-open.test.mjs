// Opening a private release reads what the page needs to start, not the whole app.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPrivateRelease, privateReleaseTreeRoot, sha256Hex } from '../../session/private-publication.mjs';
import { generateEncryptedPublicShell } from '../../contract/sandbox-package.mjs';

async function release(sizes) {
  const bodies = new Map(), files = [];
  for (const [path, size] of sizes) {
    const bytes = new Uint8Array(size).fill(path.length);
    const hash = await sha256Hex(bytes);
    const content = { id: (await sha256Hex(new TextEncoder().encode(path))) };
    bodies.set(content.id, bytes);
    files.push({ path, size, type: 'application/octet-stream', hash, content });
  }
  const reads = [];
  const app = { content: { get: async ref => { reads.push(ref.id); return bodies.get(ref.id); } } };
  return { app, reads, record: { entry: 'app.mjs', css: ['app.css'], treeRoot: await privateReleaseTreeRoot(files), files } };
}

test('a private release opens with its entry, HTML and CSS and at most 2 MiB of small files; the rest load on demand', async () => {
  const KiB = 1024;
  // 12 small assets of 300 KiB: 3.6 MiB in all, each under the 512 KiB file limit
  const assets = Array.from({ length: 12 }, (_, i) => [`img/${String(i).padStart(2, '0')}.png`, 300 * KiB]);
  const { app, reads, record } = await release([['app.mjs', 700 * KiB], ['app.html', 4 * KiB], ['app.css', 2 * KiB], ...assets, ['big.wasm', 900 * KiB]]);
  const opened = await openPrivateRelease(/** @type {any} */ (app), /** @type {any} */ (record));
  assert.deepEqual(opened.files.map(f => f.path), ['app.mjs', 'app.html', 'app.css', 'img/00.png', 'img/01.png', 'img/02.png', 'img/03.png', 'img/04.png', 'img/05.png'],
    'the entry (even over 512 KiB), the HTML, the CSS, then small files up to 2 MiB');
  assert.equal(reads.length, 9);
  assert.deepEqual(opened.lazy.map(f => f.path), ['img/06.png', 'img/07.png', 'img/08.png', 'img/09.png', 'img/10.png', 'img/11.png', 'big.wasm']);
  const later = await opened.readFile('img/11.png');
  assert.equal(later.bytes.byteLength, 300 * KiB, 'a file left out reads when the app asks for it');
  assert.equal(reads.length, 10);
  const all = await openPrivateRelease(/** @type {any} */ (app), /** @type {any} */ (record), { eagerTotalBytes: Infinity });
  assert.equal(all.lazy.map(f => f.path).join(), 'big.wasm', 'without the total cap only the large file waits');
});

test('a concurrent cache commit cannot strand a private release during page recovery (membership seed 31)', async () => {
  const { app, record } = await release([['app.mjs', 128], ['app.css', 32]]);
  const get = app.content.get, calls = [];
  /** @type {any} */ (app.content.get) = async (ref, options) => {
    calls.push([ref.id, options.expectedBytes]);
    if (calls.length === 1) throw Error('CONTENT_CACHE_CONTENTION');
    return get(ref);
  };
  const opened = await openPrivateRelease(/** @type {any} */ (app), /** @type {any} */ (record));
  assert.deepEqual(opened.files.map(f => f.path), ['app.mjs', 'app.css']);
  assert.deepEqual(calls, [[record.files[0].content.id, 128], [record.files[1].content.id, 32], [record.files[0].content.id, 128]]);
});

test('release reads bound persistent contention and still reject corrupt or missing content', async () => {
  for (const [reason, attempts] of [['CONTENT_CACHE_CONTENTION', 3], ['private_content_mismatch', 2], ['private_content_missing', 1]]) {
    const { app, record } = await release([['app.mjs', 128]]);
    let calls = 0;
    app.content.get = async () => {
      calls++;
      if (reason === 'private_content_missing') return null;
      if (reason === 'CONTENT_CACHE_CONTENTION' || calls === 1) throw Error('CONTENT_CACHE_CONTENTION');
      return new Uint8Array(128);
    };
    await assert.rejects(openPrivateRelease(/** @type {any} */ (app), /** @type {any} */ (record)), (/** @type {any} */ error) => (error.code ?? error.message) === reason);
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
  await assert.rejects(openPrivateRelease(/** @type {any} */ (app), /** @type {any} */ (record)), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('openPrivateRelease batch-prefetches missing eager roots in one closure RPC and caches decrypted opens', async () => {
  const { app, reads, record } = await release([['app.mjs', 256], ['app.html', 128], ['app.css', 64], ['page.mjs', 512]]);
  const fetched = [];
  app.cas = { getRaw: async () => null };
  app.session = {
    fetchContent: async (hashes, _opts, extra) => {
      fetched.push({ hashes: [...hashes].sort(), links: extra?.links === true });
      return { fetched: hashes.length };
    },
  };
  const first = await openPrivateRelease(/** @type {any} */ (app), /** @type {any} */ (record));
  const second = await openPrivateRelease(/** @type {any} */ (app), /** @type {any} */ (record));
  assert.equal(first, second, 'repeated opens of the same treeRoot reuse the cached decrypted release');
  assert.equal(fetched.length, 1, 'all eager files prefetch in one batched closure RPC');
  assert.equal(fetched[0].links, true);
  assert.equal(fetched[0].hashes.length, 4);
  assert.equal(reads.length, 4, 'each eager file is read and decrypted once');
});

test('generateEncryptedPublicShell modulepreloads kit-private-shell alongside shell.mjs', () => {
  const files = generateEncryptedPublicShell({ configuration: { applicationId: 'a'.repeat(64) } });
  const html = new TextDecoder().decode(files.get('index.html'));
  assert.match(html, /<link rel="modulepreload" href="\/_tendril\/sdk\/kit-private-shell\.mjs">/u);
});
