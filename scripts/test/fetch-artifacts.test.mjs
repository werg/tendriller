import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cacheDir, fetchArtifacts, readManifest } from '../fetch-artifacts.mjs';

const bytes = new TextEncoder().encode('an image tarball');
const sha = createHash('sha256').update(bytes).digest('hex');
const entry = { name: '@example/image', file: 'example-image-1.0.0.tgz', url: 'https://example.test/image.tgz', sha256: sha };

async function setup(t, entries = [entry]) {
  const dir = await mkdtemp(join(tmpdir(), 'fetch-artifacts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifest = join(dir, 'external.json');
  await writeFile(manifest, JSON.stringify(entries));
  return { manifest, target: join(dir, 'external'), cache: join(dir, 'cache'), log: () => {} };
}
const serving = (body, calls = []) => async url => { calls.push(url); return new Response(body); };

test('fetches each artifact once into the cache by its SHA-256, and places it verified', async t => {
  const where = await setup(t);
  const calls = [];
  const [placed] = await fetchArtifacts({ ...where, fetchImpl: serving(bytes, calls) });
  assert.deepEqual(new Uint8Array(await readFile(placed)), bytes);
  assert.deepEqual(new Uint8Array(await readFile(join(where.cache, `${sha}.tgz`))), bytes);
  // Placed and cached: no download; a lost placement comes back from the cache
  await fetchArtifacts({ ...where, fetchImpl: serving(bytes, calls) });
  await rm(placed);
  await fetchArtifacts({ ...where, fetchImpl: () => assert.fail('the cache holds it') });
  assert.deepEqual(new Uint8Array(await readFile(placed)), bytes);
  assert.equal(calls.length, 1);
});

test('refuses a download whose SHA-256 differs from the manifest, and keeps nothing of it', async t => {
  const where = await setup(t);
  await assert.rejects(fetchArtifacts({ ...where, fetchImpl: serving(new TextEncoder().encode('tampered')) }),
    error => error.code === 'ARTIFACT_FETCH_FAILED' && /SHA-256/u.test(error.message));
  await assert.rejects(readFile(join(where.cache, `${sha}.tgz`)), { code: 'ENOENT' });
  await assert.rejects(readFile(join(where.target, entry.file)), { code: 'ENOENT' });
});

test('fails loudly offline or on an HTTP error, and replaces a corrupt cached copy', async t => {
  const where = await setup(t);
  const offline = async () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }); };
  await assert.rejects(fetchArtifacts({ ...where, fetchImpl: offline }), /cannot download .*ENOTFOUND/u);
  await assert.rejects(fetchArtifacts({ ...where, fetchImpl: async () => new Response('gone', { status: 404 }) }), /answered 404/u);
  // A truncated copy in the cache is fetched again
  await fetchArtifacts({ ...where, fetchImpl: serving(bytes) });
  await writeFile(join(where.cache, `${sha}.tgz`), 'trunc');
  await rm(join(where.target, entry.file));
  await fetchArtifacts({ ...where, fetchImpl: serving(bytes) });
  assert.deepEqual(new Uint8Array(await readFile(join(where.cache, `${sha}.tgz`))), bytes);
});

test('the manifest names a file, an https URL and a SHA-256; the cache directory follows the environment', async t => {
  for (const bad of [{ ...entry, sha256: 'abc' }, { ...entry, url: 'http://example.test/x.tgz' }, { ...entry, file: '../x.tgz' }]) {
    const where = await setup(t, [bad]);
    await assert.rejects(readManifest(where.manifest), /malformed entry/u);
  }
  assert.equal(cacheDir({ TENDRILLER_ARTIFACT_CACHE: '/srv/cache' }), '/srv/cache');
  assert.equal(cacheDir({ XDG_CACHE_HOME: '/xdg' }), '/xdg/tendriller-artifacts');
  // The checked-in manifest is well formed
  assert.ok((await readManifest()).length > 0);
});
