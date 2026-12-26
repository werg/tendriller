import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  DESKTOP_ASSETS_CACHE,
  assetCacheKey,
  assetUrl,
  decodeBase64,
  decompressGzip,
  pageScopeBase,
  retryDropped,
  unpackAsset,
} from '../../docs/tutorial/templates/desktop/app-assets.ts';
import { EXTERNAL_DESKTOP_ASSETS } from '../../docs/tutorial/templates/desktop/desktop-assets.ts';
import { publishDesktopAssets } from '../publish-runtime.ts';

const root = resolve(import.meta.dirname, '../..');
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const md5 = (bytes: Uint8Array): string => createHash('md5').update(bytes).digest('hex');

interface UploadedAsset {
  key: string;
  type: string;
  path: string;
  bytes: Buffer;
}

test('pageScopeBase and assetUrl resolve content-addressed _tendril/assets URLs across subdomain, keyed, and private paths', () => {
  const digest = 'a'.repeat(64);
  const externalAssets = { 'freedoom-0.json': { sha256: digest, size: 100 } };

  assert.equal(
    pageScopeBase('https://chronolog-os.tendriller.site/_publications/3/runtime-chunk-ABC.mjs').href,
    'https://chronolog-os.tendriller.site/',
  );
  assert.equal(
    pageScopeBase('https://tendriller.site/s/secretkey/_publications/3/runtime-chunk-ABC.mjs').href,
    'https://tendriller.site/s/secretkey/',
  );
  assert.equal(
    pageScopeBase('https://chronolog-os.tendriller.site/_tendril/private/rel_123/page.mjs').href,
    'https://chronolog-os.tendriller.site/',
  );
  assert.equal(
    assetUrl('freedoom-0', { externalAssets, moduleUrl: 'https://chronolog-os.tendriller.site/_publications/3/runtime-chunk-ABC.mjs' }),
    `https://chronolog-os.tendriller.site/_tendril/assets/${digest}/freedoom-0.json`,
  );
  assert.equal(
    assetUrl('freedoom-0', { externalAssets, moduleUrl: 'https://tendriller.site/s/secretkey/_publications/3/runtime-chunk-ABC.mjs' }),
    `https://tendriller.site/s/secretkey/_tendril/assets/${digest}/freedoom-0.json`,
  );
  // Local kit-shipped asset resolves next to the publication
  assert.equal(
    assetUrl('fifteen', { externalAssets, moduleUrl: 'https://chronolog-os.tendriller.site/_publications/3/runtime-chunk-ABC.mjs' }),
    'https://chronolog-os.tendriller.site/_publications/3/fifteen.json',
  );
});

test('an external app bundle the host lacks is asked for once, at its content address, and named in the error', async t => {
  // Chess's bundle is never in the release (build.mjs leaves it out): a second try at the release's
  // own path could only answer 404 too
  const asked: string[] = [];
  const fetch = globalThis.fetch;
  globalThis.fetch = async url => { asked.push(String(url)); return new Response('missing', { status: 404 }); };
  t.after(() => { globalThis.fetch = fetch; });
  await assert.rejects(unpackAsset('chess', 0), /This page's host does not hold the app bundle chess\.json \(404\)/u);
  assert.equal(asked.length, 1);
  assert.ok(asked[0].endsWith(`/_tendril/assets/${EXTERNAL_DESKTOP_ASSETS['chess.json'].sha256}/chess.json`), asked[0]);
});

test('publishDesktopAssets uploads only missing or mismatched objects and fails closed on integrity mismatch', async t => {
  const scratch = join(root, '.build');
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'desktop-assets-pub-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const aBytes = Buffer.from(JSON.stringify({ ok: 'a' }));
  const bBytes = Buffer.from(JSON.stringify({ ok: 'b' }));
  await writeFile(join(dir, 'a.json'), aBytes);
  await writeFile(join(dir, 'b.json'), bBytes);

  const manifestPath = join(dir, 'desktop-assets.mjs');
  const manifestData = {
    'a.json': { sha256: sha256(aBytes), size: aBytes.length, etag: md5(aBytes) },
    'b.json': { sha256: sha256(bBytes), size: bBytes.length, etag: md5(bBytes) },
  };
  await writeFile(manifestPath, `export const EXTERNAL_DESKTOP_ASSETS = Object.freeze(${JSON.stringify(manifestData)});\n`);

  const configPath = join(dir, 'wrangler.jsonc');
  await writeFile(configPath, JSON.stringify({
    account_id: 'a'.repeat(32),
    r2_buckets: [{ binding: 'FILES', bucket_name: 'test-files' }],
  }));

  const aKey = `assets/${sha256(aBytes)}/a.json`;
  const retained = new Map([
    [aKey, { key: aKey, size: aBytes.length, etag: md5(aBytes), http_metadata: { contentType: 'application/json' } }],
  ]);
  const uploads: UploadedAsset[] = [];
  const res = await publishDesktopAssets({
    configPath,
    manifestPath,
    sourceDir: dir,
    list: async () => retained,
    upload: async file => { uploads.push({ ...file, bytes: await readFile(file.path) }); },
  });
  assert.deepEqual(res, { total: 2, uploaded: 1 });
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].key, `assets/${sha256(bBytes)}/b.json`);
  assert.equal(uploads[0].type, 'application/json');
  assert.deepEqual(uploads[0].bytes, bBytes);

  // Tampering with source bytes fails closed before listing or uploading
  await writeFile(join(dir, 'b.json'), Buffer.from('{"tampered":true}'));
  await assert.rejects(
    publishDesktopAssets({ configPath, manifestPath, sourceDir: dir, list: async () => new Map(), upload: async () => { throw Error('should not upload'); } }),
    /integrity check failed/,
  );
});

test('a dropped connection retries the download; an answer from the host is final', async () => {
  let calls = 0;
  const waits = [1, 1];
  assert.equal(await retryDropped(async () => { if (++calls < 3) throw new TypeError('network error'); return 'bytes'; }, { waits }), 'bytes');
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(retryDropped(async () => { calls++; throw new TypeError('network error'); }, { waits }), TypeError);
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(retryDropped(async () => { calls++; throw Error('does not hold (404)'); }, { waits }), /404/);
  assert.equal(calls, 1);
});

function makeMemoryCacheStorage() {
  const buckets = new Map<string, Map<string, Uint8Array>>();
  let deletes = 0;
  let puts = 0;
  const storage = {
    async open(name: string) {
      let store = buckets.get(name);
      if (!store) buckets.set(name, store = new Map<string, Uint8Array>());
      return {
        async match(key: string | Request): Promise<Response | undefined> {
          const k = typeof key === 'string' ? key : key.url;
          const bytes = store.get(k);
          return bytes ? new Response(new Uint8Array(bytes), { headers: { 'Content-Type': 'application/json' } }) : undefined;
        },
        async put(key: string | Request, response: Response): Promise<void> {
          puts++;
          const k = typeof key === 'string' ? key : key.url;
          store.set(k, new Uint8Array(await response.arrayBuffer()));
        },
        async delete(key: string | Request): Promise<boolean> {
          deletes++;
          const k = typeof key === 'string' ? key : key.url;
          return store.delete(k);
        },
      };
    },
  };
  return { storage, buckets, stats: () => ({ puts, deletes }) };
}

test('decodeBase64 matches between native Uint8Array.fromBase64 fast path and atob fallback', () => {
  const sample = new Uint8Array([0, 1, 2, 127, 128, 254, 255, 72, 101, 108, 108, 111]);
  const b64 = Buffer.from(sample).toString('base64');
  assert.deepEqual(decodeBase64(b64), sample);

  const uint8Ctor = Uint8Array as unknown as { fromBase64?: unknown };
  const orig = uint8Ctor.fromBase64;
  try {
    uint8Ctor.fromBase64 = undefined;
    assert.deepEqual(decodeBase64(b64), sample);
  } finally {
    uint8Ctor.fromBase64 = orig;
  }
});

test('external app bundle CacheStorage caches only integrity-verified bytes, serves reloads with 0 fetches, and evicts corrupt cache entries', async t => {
  // Use a real external asset entry from EXTERNAL_DESKTOP_ASSETS so externalDigest() resolves it.
  const entryName = 'chess';
  const file = `${entryName}.json` as const;
  const expectedSha = EXTERNAL_DESKTOP_ASSETS[file].sha256;
  const origFetch = globalThis.fetch;
  const origCaches = globalThis.caches;
  const { storage, buckets, stats } = makeMemoryCacheStorage();
  globalThis.caches = storage as unknown as CacheStorage;
  t.after(() => {
    globalThis.fetch = origFetch;
    globalThis.caches = origCaches;
  });

  // Negative case: tampered network payload must fail integrity check and NEVER enter CacheStorage.
  let fetchCalls = 0;
  const tamperedBytes = Buffer.from(JSON.stringify({ parts: 0, digest: '0'.repeat(64), data: '' }));
  globalThis.fetch = async () => {
    fetchCalls++;
    return new Response(tamperedBytes, { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  await assert.rejects(unpackAsset(entryName, 0), /integrity check/u);
  assert.equal(fetchCalls, 1);
  assert.equal(stats().puts, 0, 'tampered asset must never be written to CacheStorage');
  assert.equal(buckets.get(DESKTOP_ASSETS_CACHE)?.size ?? 0, 0);

  // Positive case with real verified content-addressed gzipped binary payload via manifest `encoding: "gzip"`.
  const htmlBytes = Buffer.from('<!doctype html><title>Streamed App</title>');
  const gzippedBytes = gzipSync(htmlBytes);
  const gzSha = sha256(gzippedBytes);
  const htmlDigest = sha256(htmlBytes);
  const manifestBytes = Buffer.from(JSON.stringify({
    parts: 0,
    digest: htmlDigest,
    encoding: 'gzip',
    file: 'streamed-test.html.gz',
    sha256: gzSha,
  }));

  fetchCalls = 0;
  const fetchedUrls: string[] = [];
  globalThis.fetch = async url => {
    fetchCalls++;
    const href = String(url);
    fetchedUrls.push(href);
    if (href.endsWith('/streamed-test.json')) {
      return new Response(manifestBytes, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (href.endsWith(`/_tendril/assets/${gzSha}/streamed-test.html.gz`)) {
      return new Response(gzippedBytes, { status: 200, headers: { 'Content-Type': 'application/gzip' } });
    }
    return new Response('not found', { status: 404 });
  };

  // First unpack: downloads manifest + binary gzip payload, verifies both, caches the verified gzipped binary.
  const first = await unpackAsset('streamed-test', 0);
  assert.equal(first.digest, htmlDigest);
  assert.deepEqual(Buffer.from(first.bytes), htmlBytes);
  assert.equal(fetchCalls, 2);
  const gzCacheKey = assetCacheKey(fetchedUrls[1], gzSha, 'streamed-test.html.gz');
  assert.ok(gzCacheKey.endsWith(`/_tendril/assets/${gzSha}/streamed-test.html.gz`));
  // Let microtask cache.put settle
  await Promise.resolve();
  assert.ok(buckets.get(DESKTOP_ASSETS_CACHE)?.has(gzCacheKey), 'verified content-addressed binary must be cached');

  // Second unpack: manifest is local (fetched), binary gzip payload hits CacheStorage -> 0 network fetch for the binary!
  fetchCalls = 0;
  const second = await unpackAsset('streamed-test', 0);
  assert.equal(second.digest, htmlDigest);
  assert.deepEqual(Buffer.from(second.bytes), htmlBytes);
  assert.equal(fetchCalls, 1, 'second unpack must serve verified gzipped binary from CacheStorage with 0 network fetch');

  // Corrupt the cached binary entry: must detect bad digest, evict it, and refetch cleanly from host.
  buckets.get(DESKTOP_ASSETS_CACHE)?.set(gzCacheKey, Buffer.from('corrupt-bytes'));
  fetchCalls = 0;
  const third = await unpackAsset('streamed-test', 0);
  assert.deepEqual(Buffer.from(third.bytes), htmlBytes);
  assert.equal(fetchCalls, 2, 'corrupted CacheStorage entry must be evicted and refetched');
  assert.ok(stats().deletes >= 1);

  // CacheStorage errors (private/opaque contexts) are ignored gracefully.
  globalThis.caches = {
    open: async () => { throw new Error('SecurityError'); },
  } as unknown as CacheStorage;
  const fourth = await unpackAsset('streamed-test', 0);
  assert.deepEqual(Buffer.from(fourth.bytes), htmlBytes);
  assert.equal(expectedSha.length, 64);
});

test('decompressGzip streams ReadableStream and Response payloads and rejects corrupted gzip streams', async () => {
  const payload = Buffer.from('hello streaming gzip world '.repeat(200));
  const compressed = new Uint8Array(gzipSync(payload));
  const chunked = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(compressed.subarray(0, 17));
      controller.enqueue(compressed.subarray(17));
      controller.close();
    },
  });
  const outFromStream = await decompressGzip(chunked);
  assert.deepEqual(Buffer.from(outFromStream), payload);

  const outFromResponse = await decompressGzip(new Response(compressed, { headers: { 'Content-Type': 'application/gzip' } }));
  assert.deepEqual(Buffer.from(outFromResponse), payload);

  await assert.rejects(decompressGzip(new Uint8Array([1, 2, 3, 4])));
});
