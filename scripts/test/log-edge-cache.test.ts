import assert from 'node:assert/strict';
import { get } from 'node:http';
import { resolve } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

// A Worker around the edge cache of the log's answers: what `load` gives is compressed as Chronolog
// compresses a large answer, and says which load it was.
const worker = `
import { readLogPull } from './server/src/log-edge.ts';
import { encodeLogWire } from '@chronolog/peer-session/log-service';
let loads = 0;
const answer = () => {
  const plain = new Uint8Array(5000).fill(7); plain[0] = 0; plain[1] = ++loads;
  return new Response(new Blob([plain]).stream().pipeThrough(new CompressionStream('gzip')), {
    headers: { 'content-encoding': 'gzip', 'content-type': 'application/octet-stream', 'cache-control': 'public, max-age=60' }, encodeBody: 'manual' });
};
export default { fetch() {
  const url = new URL('https://page.test/_tendril/log/boot');
  url.searchParams.set('a', encodeLogWire([{ logId: 'log' }]));
  return readLogPull('https://page.test', 'page', 'key', url, '', undefined, async () => answer(), 'log', true);
} };`;

test('a compressed boot answer served from the edge cache is compressed once, as the first one was', async t => {
  const bundle = await build({ stdin: { contents: worker, resolveDir: resolve(import.meta.dirname, '../..'), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser', conditions: ['workerd', 'worker', 'browser', 'import', 'default'], external: ['module', 'node:*'] });
  const host = new Miniflare(convertV4MiniflareOptions({ modules: true, compatibilityDate: '2026-06-01', script: bundle.outputFiles[0]!.text }));
  t.after(() => host.dispose());
  const url = await host.ready;
  const fetched = () => new Promise<Buffer>((done, fail) => get(url, { headers: { 'accept-encoding': 'gzip' } }, res => {
    const parts: Buffer[] = [];
    res.on('data', part => parts.push(part));
    res.on('end', () => done(Buffer.concat(parts)));
  }).on('error', fail));
  for (const which of ['the first', 'the cached one']) {
    const plain = gunzipSync(await fetched());
    assert.deepEqual([plain.length, plain[0], plain[1]], [5000, 0, 1], which);
  }
});

// Gets a public page's content by hash, `?log=` naming the log the address names (none without it)
const blobs = `
import { readLogPull } from './server/src/log-edge.ts';
let loads = 0;
export default { fetch(request) {
  const log = new URL(request.url).searchParams.get('log');
  const url = new URL('https://page.test/_tendril/log/getBlob?h=' + 'ab'.repeat(32) + '&t=pack&e=gzip' + (log === null ? '' : '&l=' + log));
  return readLogPull('https://page.test', 'page', 'key', url, '', undefined,
    async () => new Response(String(++loads), { headers: { 'cache-control': 'public, max-age=31536000, immutable' } }), 'log', true);
} };`;

test('a public page keeps a bundle at the edge whether or not its address names the log, and not one of another log', async t => {
  const bundle = await build({ stdin: { contents: blobs, resolveDir: resolve(import.meta.dirname, '../..'), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser', conditions: ['workerd', 'worker', 'browser', 'import', 'default'], external: ['module', 'node:*'] });
  const host = new Miniflare(convertV4MiniflareOptions({ modules: true, compatibilityDate: '2026-06-01', script: bundle.outputFiles[0]!.text }));
  t.after(() => host.dispose());
  const url = await host.ready;
  const loadOf = async (query: string) => await (await fetch(new URL(query, url))).text();
  assert.equal(await loadOf('/'), '1');
  assert.equal(await loadOf('/'), '1', 'no log named: the second answer is the kept one');
  assert.equal(await loadOf('/?log=log'), '1', 'the page log: the same content, so the same kept answer');
  assert.equal(await loadOf('/?log=other'), '2');
  assert.equal(await loadOf('/?log=other'), '3', 'another log is not kept');
});

// Answers a public page's boot, `?pictures` asking as a page's Worker does and without it as other clients do
const boots = `
import { readLogPull } from './server/src/log-edge.ts';
import { encodeLogWire } from '@chronolog/peer-session/log-service';
let loads = 0;
export default { fetch(request) {
  const pictures = new URL(request.url).searchParams.has('pictures');
  const url = new URL('https://page.test/_tendril/log/boot');
  url.searchParams.set('a', encodeLogWire([pictures ? { logId: 'log', pictures: true, cursors: {} } : { logId: 'log', cursors: {} }]));
  return readLogPull('https://page.test', 'page', 'key', url, '', undefined,
    async () => new Response(String(++loads), { headers: { 'cache-control': 'public, max-age=60' } }), 'log', true);
} };`;

test('a boot answer with pictures and one without are each kept, apart', async t => {
  const bundle = await build({ stdin: { contents: boots, resolveDir: resolve(import.meta.dirname, '../..'), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser', conditions: ['workerd', 'worker', 'browser', 'import', 'default'], external: ['module', 'node:*'] });
  const host = new Miniflare(convertV4MiniflareOptions({ modules: true, compatibilityDate: '2026-06-01', script: bundle.outputFiles[0]!.text }));
  t.after(() => host.dispose());
  const url = await host.ready;
  const loadOf = async (query: string) => await (await fetch(new URL(query, url))).text();
  assert.equal(await loadOf('/?pictures'), '1');
  assert.equal(await loadOf('/'), '2', 'the answer without pictures is its own');
  assert.equal(await loadOf('/?pictures'), '1');
  assert.equal(await loadOf('/'), '2');
});
