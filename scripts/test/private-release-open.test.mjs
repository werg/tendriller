// Opening a private release reads what the page needs to start, not the whole app.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPrivateRelease, privateReleaseTreeRoot, sha256Hex } from '../../session/private-publication.mjs';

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
  const opened = await openPrivateRelease(app, record);
  assert.deepEqual(opened.files.map(f => f.path), ['app.mjs', 'app.html', 'app.css', 'img/00.png', 'img/01.png', 'img/02.png', 'img/03.png', 'img/04.png', 'img/05.png'],
    'the entry (even over 512 KiB), the HTML, the CSS, then small files up to 2 MiB');
  assert.equal(reads.length, 9);
  assert.deepEqual(opened.lazy.map(f => f.path), ['img/06.png', 'img/07.png', 'img/08.png', 'img/09.png', 'img/10.png', 'img/11.png', 'big.wasm']);
  const later = await opened.readFile('img/11.png');
  assert.equal(later.bytes.byteLength, 300 * KiB, 'a file left out reads when the app asks for it');
  assert.equal(reads.length, 10);
  const all = await openPrivateRelease(app, record, { eagerTotalBytes: Infinity });
  assert.equal(all.lazy.map(f => f.path).join(), 'big.wasm', 'without the total cap only the large file waits');
});
