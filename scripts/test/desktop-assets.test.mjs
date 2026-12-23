import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { assetUrl, pageScopeBase, retryDropped, unpackAsset } from '../../docs/tutorial/templates/desktop/app-assets.mjs';
import { EXTERNAL_DESKTOP_ASSETS } from '../../docs/tutorial/templates/desktop/desktop-assets.mjs';
import { publishDesktopAssets } from '../publish-runtime.mjs';

const root = resolve(import.meta.dirname, '../..');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const md5 = bytes => createHash('md5').update(bytes).digest('hex');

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
  const asked = [];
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

  const retained = new Map([
    [`assets/${sha256(aBytes)}/a.json`, { size: aBytes.length, etag: md5(aBytes), http_metadata: { contentType: 'application/json' } }],
  ]);
  const uploads = [];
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
