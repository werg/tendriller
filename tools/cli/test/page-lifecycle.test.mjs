import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reseedPublication } from '../lib/page-lifecycle.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// `tendril page publish` uploads from pages/<slug>/dist/, so a page published that way has no
// retained blobs: the re-seed must find its release's files in the output.
test('re-seeding re-sends the page log release from the verified build output', async () => {
  const output = await mkdtemp(join(tmpdir(), 'reseed-output-'));
  const html = Buffer.from('<!doctype html><title>Kept</title>'), script = Buffer.from('export const kept = true;\n');
  await writeFile(join(output, 'index.html'), html);
  await mkdir(join(output, 'assets'));
  await writeFile(join(output, 'assets', 'page.mjs'), script);
  const files = [
    { path: 'index.html', type: 'text/html; charset=utf-8', size: html.length, hash: sha256(html) },
    { path: 'assets/page.mjs', type: 'text/javascript', size: script.length, hash: sha256(script) },
  ];
  const treeRoot = `cas:sha256-${'a'.repeat(64)}`;
  const session = { content: { get: async () => null } };
  // The page log's main release keys its files by path
  const app = { releases: () => ({ main: { treeRoot, entry: 'index.html', author: 'b'.repeat(64),
    files: Object.fromEntries(files.map(({ path, ...f }) => [path, f])) } }) };
  const published = [];
  const control = {
    preparePublication: async request => ({ request }),
    publish: async (publication, assets) => { published.push({ publication, assets }); return { treeRoot }; },
  };
  const result = await reseedPublication({ session, app, control }, { output });
  assert.equal(result.republished, true);
  assert.equal(published[0].publication.request.treeRoot, treeRoot);
  assert.deepEqual(published[0].publication.request.files, files);
  assert.deepEqual(published[0].assets.map(asset => [asset.hash, Buffer.from(asset.bytes, 'base64').toString()]).sort(),
    [[sha256(html), html.toString()], [sha256(script), script.toString()]].sort());

  // A file rebuilt since the last publish no longer matches its signed hash and is never sent.
  await writeFile(join(output, 'assets', 'page.mjs'), 'export const kept = false;\n');
  await assert.rejects(reseedPublication({ session, app, control }, { output }), { code: 'reseed_assets_missing', missing: ['assets/page.mjs'] });
  assert.equal(published.length, 1);
});
