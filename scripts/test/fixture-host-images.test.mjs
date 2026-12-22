// A fixture host's OS images come from a copy of a filled host's bucket, keyed by what it holds and
// verified as it is copied (scripts/lib/fixture-host-images.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { foreignKeys, hostImagesKey, provideHostImages as provideHostImagesImpl, restoreHostImages, saveHostImages } from '../lib/fixture-host-images.mjs';
import { tempDir } from './helpers/temp-dir.mjs';
// `fill` has no default, so inference leaves it out of the options.
const provideHostImages = /** @type {(...args: any[]) => ReturnType<typeof provideHostImagesImpl>} */ (provideHostImagesImpl);

const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64);
const STAMP = 'files.desktop-assets.json';
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const snapshot = dir => {
  const out = {};
  const walk = at => { for (const name of readdirSync(at).sort()) { const path = join(at, name); try { readdirSync(path); walk(path); } catch { out[path.slice(dir.length + 1)] = readFileSync(path, 'utf8'); } } };
  if (existsSync(dir)) walk(dir);
  return out;
};
async function scratch(t) {
  const dir = tempDir(t, 'fixture-host-images-');
  return { stateDir: join(dir, 'state'), cache: join(dir, 'cache') };
}

test('the key names the admitted roots, the bucket and the Miniflare version, in any order', () => {
  const key = hostImagesKey({ roots: [A, B], bucket: 'files', miniflare: '5.1' });
  assert.match(key, /^[0-9a-f]{64}$/u);
  assert.equal(hostImagesKey({ roots: [B, A, A], bucket: 'files', miniflare: '5.1' }), key);
  assert.notEqual(hostImagesKey({ roots: [A, C], bucket: 'files', miniflare: '5.1' }), key);
  assert.notEqual(hostImagesKey({ roots: [A], bucket: 'files', miniflare: '5.1' }), key);
  assert.notEqual(hostImagesKey({ roots: [A, B], bucket: 'other', miniflare: '5.1' }), key);
  assert.notEqual(hostImagesKey({ roots: [A, B], bucket: 'files', miniflare: '5.2' }), key);
  assert.throws(() => hostImagesKey({ roots: [], bucket: 'files', miniflare: '5.1' }), /HOST_IMAGES_ROOTS/);
  assert.throws(() => hostImagesKey({ roots: ['x'], bucket: 'files', miniflare: '5.1' }), /HOST_IMAGES_ROOTS/);
});

test('only the shared image store and the Desktop assets may be in a copied bucket', () => {
  assert.deepEqual(foreignKeys([`shared/roots/v3/${A}`, `shared/packs/v3/${B}`, `assets/${A}/chess.json`]), []);
  assert.deepEqual(foreignKeys([`shared/roots/v3/${A}`, 't/page/log', `assets/x/chess.json`, `shared-files/${A}`]),
    ['t/page/log', 'assets/x/chess.json', `shared-files/${A}`]);
});

test('a saved bucket is restored exactly, a missing one leaves the state alone, a damaged one is refused and deleted', async t => {
  const { stateDir, cache } = await scratch(t);
  put(join(stateDir, 'r2/bucket-object/abc.sqlite'), 'records');
  put(join(stateDir, 'r2/files/blobs/0001'), 'pack bytes');
  put(join(stateDir, STAMP), '{"assets/x":"1"}');
  put(join(stateDir, 'd1/accounts.sqlite'), 'accounts');
  const original = snapshot(stateDir);
  saveHostImages({ stateDir, stamp: STAMP, key: A, dir: cache });
  assert.deepEqual(Object.keys(snapshot(join(cache, A, 'state'))).sort(), ['files.desktop-assets.json', 'r2/bucket-object/abc.sqlite', 'r2/files/blobs/0001'],
    'the bucket and the stamp, never the accounts');

  // A fresh host's own bucket (an object of its own, no stamp) is replaced by the copy; its accounts stay
  put(join(stateDir, 'r2/files/blobs/0002'), 'fresh');
  await rm(join(stateDir, STAMP));
  assert.equal(restoreHostImages({ stateDir, stamp: STAMP, key: A, dir: cache }), 'restored');
  assert.deepEqual(snapshot(stateDir), original);

  assert.equal(restoreHostImages({ stateDir, stamp: STAMP, key: B, dir: cache }), 'absent');
  assert.deepEqual(snapshot(stateDir), original, 'no copy: the state is untouched');

  writeFileSync(join(cache, A, 'state/r2/files/blobs/0001'), 'pack bytez');
  assert.equal(restoreHostImages({ stateDir, stamp: STAMP, key: A, dir: cache }), 'damaged', 'a copy whose file differs from its digest is refused');
  assert.equal(existsSync(join(cache, A)), false, 'a damaged copy is deleted');
  assert.equal(existsSync(join(stateDir, 'r2')), false, 'and none of it is left in the host');
  assert.equal(existsSync(join(stateDir, STAMP)), false, 'nor its stamp, so the assets are seeded again');
  assert.equal(readFileSync(join(stateDir, 'd1/accounts.sqlite'), 'utf8'), 'accounts');

  // A copy holding a file its manifest does not list is refused as well
  saveHostImages({ stateDir: join(dirname(stateDir), 'other'), stamp: STAMP, key: C, dir: cache });
  put(join(cache, C, 'state/r2/extra'), 'x');
  assert.equal(restoreHostImages({ stateDir, stamp: STAMP, key: C, dir: cache }), 'damaged');
});

test('only the most recently used copies are kept', async t => {
  const { stateDir, cache } = await scratch(t);
  put(join(stateDir, 'r2/x'), 'x');
  saveHostImages({ stateDir, stamp: STAMP, key: A, dir: cache, keep: 2 });
  saveHostImages({ stateDir, stamp: STAMP, key: B, dir: cache, keep: 2 });
  utimesSync(join(cache, A), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  utimesSync(join(cache, B), new Date(Date.now() - 30_000), new Date(Date.now() - 30_000));
  assert.equal(restoreHostImages({ stateDir, stamp: STAMP, key: A, dir: cache }), 'restored', 'a restore marks its copy used');
  saveHostImages({ stateDir, stamp: STAMP, key: C, dir: cache, keep: 2 });
  assert.deepEqual(readdirSync(cache).sort(), [A, C]);
});

/** A host whose bucket (`r2/held.json`) says which roots it holds whole, as a Miniflare host's records do. */
function fakeHost(stateDir, roots, { foreign = [] } = {}) {
  const held = () => { try { return JSON.parse(readFileSync(join(stateDir, 'r2/held.json'), 'utf8')); } catch { return []; } };
  const host = {
    stateDir, stamp: STAMP, bucket: 'files', miniflare: '5.1', restarts: 0, fills: 0,
    roots: async () => roots,
    lacking: async wanted => wanted.filter(root => !held().includes(root)),
    bucketKeys: async () => [...held().map(root => `shared/roots/v3/${root}`), ...foreign],
    restart: async whileStopped => { host.restarts++; return whileStopped(); },
    fill: (only = roots) => async () => { host.fills++; put(join(stateDir, 'r2/held.json'), JSON.stringify(only)); },
  };
  return host;
}

test('the first host is filled and saved; the next with the same roots is copied and never filled', async t => {
  const { stateDir, cache } = await scratch(t);
  const first = fakeHost(stateDir, [A, B]);
  const filled = await provideHostImages(first, { fill: first.fill(), dir: cache });
  assert.equal(filled.source, 'fill');
  assert.equal(filled.roots, 2);
  assert.deepEqual([first.fills, first.restarts], [1, 1], 'filled once, then stopped once to be saved');
  assert.ok(existsSync(join(cache, filled.key, 'manifest.json')));

  const nextState = join(dirname(stateDir), 'next');
  const next = fakeHost(nextState, [B, A]);
  const copied = await provideHostImages(next, { fill: next.fill(), dir: cache });
  assert.deepEqual([copied.source, copied.key], ['copy', filled.key], 'the next host with the same roots is copied');
  assert.deepEqual([next.fills, next.restarts], [0, 1], 'copied while stopped, never filled');
  assert.deepEqual(JSON.parse(readFileSync(join(nextState, 'r2/held.json'), 'utf8')), [A, B]);

  // Another root set is another copy: its host is filled
  const other = fakeHost(join(dirname(stateDir), 'other'), [A, C]);
  assert.equal((await provideHostImages(other, { fill: other.fill(), dir: cache })).source, 'fill');
  assert.equal(other.fills, 1);
});

test('a damaged copy is filled over and saved again; a host in use or a fill that falls short fails', async t => {
  const { stateDir, cache } = await scratch(t);
  const first = fakeHost(stateDir, [A]);
  const { key } = await provideHostImages(first, { fill: first.fill(), dir: cache });
  writeFileSync(join(cache, key, 'state/r2/held.json'), JSON.stringify([C]));
  const logged = [];
  const next = fakeHost(join(dirname(stateDir), 'next'), [A]);
  const again = await provideHostImages(next, { fill: next.fill(), dir: cache, log: line => { logged.push(line); } });
  assert.equal(again.source, 'fill');
  assert.equal(next.fills, 1);
  assert.ok(logged.some(line => line.includes('damaged')), logged.join('\n'));
  assert.ok(existsSync(join(cache, key, 'manifest.json')), 'saved again');

  const used = fakeHost(join(dirname(stateDir), 'used'), [A], { foreign: ['t/page/log'] });
  await assert.rejects(provideHostImages(used, { fill: used.fill(), dir: cache }), /HOST_IMAGES_HOST_IN_USE/, 'a bucket in use is refused');
  assert.equal(used.restarts, 0, 'a bucket in use is never replaced');

  const short = fakeHost(join(dirname(stateDir), 'short'), [B, C]);
  await assert.rejects(provideHostImages(short, { fill: short.fill([B]), dir: cache }), /HOST_IMAGES_INCOMPLETE.*1 roots/);
  assert.equal(existsSync(join(cache, hostImagesKey({ roots: [B, C], bucket: 'files', miniflare: '5.1' }))), false, 'nothing saved');
});

test('copy: false fills every time and neither reads nor writes a copy', async t => {
  const { stateDir, cache } = await scratch(t);
  const first = fakeHost(stateDir, [A]);
  await provideHostImages(first, { fill: first.fill(), dir: cache });
  const cold = fakeHost(join(dirname(stateDir), 'cold'), [A]);
  const result = await provideHostImages(cold, { fill: cold.fill(), dir: cache, copy: false });
  assert.deepEqual([result.source, cold.fills, cold.restarts], ['fill', 1, 0]);
});
