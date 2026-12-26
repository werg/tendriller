import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fetchArtifacts } from '../fetch-artifacts.ts';
import type { Thrown } from './helpers/present.ts';
import { tempDir } from './helpers/temp-dir.ts';

const bytes = new TextEncoder().encode('an image tarball');
const sha = createHash('sha256').update(bytes).digest('hex');
const entry = { name: '@example/image', file: 'example-image-1.0.0.tgz', url: 'https://example.test/image.tgz', sha256: sha };

async function setup(t: TestContext, entries = [entry]) {
  const dir = tempDir(t, 'fetch-artifacts-');
  const manifest = join(dir, 'external.json');
  await writeFile(manifest, JSON.stringify(entries));
  return { manifest, target: join(dir, 'external'), cache: join(dir, 'cache'), log: (): void => {} };
}
const serving = (body: Uint8Array, calls: string[] = []): typeof fetch => (async (input: string | URL | Request) => {
  calls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  return new Response(body as BodyInit);
}) as typeof fetch;

test('fetches each artifact once into the cache by its SHA-256, and places it verified', async t => {
  const where = await setup(t);
  const calls: string[] = [];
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
    (error: Thrown) => error.code === 'ARTIFACT_FETCH_FAILED' && /SHA-256/u.test(error.message));
  await assert.rejects(readFile(join(where.cache, `${sha}.tgz`)), { code: 'ENOENT' });
  await assert.rejects(readFile(join(where.target, entry.file)), { code: 'ENOENT' });
});

test('fails loudly offline or on an HTTP error, and replaces a corrupt cached copy', async t => {
  const where = await setup(t);
  const offline = async (): Promise<Response> => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }); };
  await assert.rejects(fetchArtifacts({ ...where, fetchImpl: offline }), /cannot download .*ENOTFOUND/u);
  await assert.rejects(fetchArtifacts({ ...where, fetchImpl: async () => new Response('gone', { status: 404 }) }), /answered 404/u);
  // A truncated copy in the cache is fetched again
  await fetchArtifacts({ ...where, fetchImpl: serving(bytes) });
  await writeFile(join(where.cache, `${sha}.tgz`), 'trunc');
  await rm(join(where.target, entry.file));
  await fetchArtifacts({ ...where, fetchImpl: serving(bytes) });
  assert.deepEqual(new Uint8Array(await readFile(join(where.cache, `${sha}.tgz`))), bytes);
});
