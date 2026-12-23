// The bench's HTTP/2 front (scripts/harness/h2-front.mjs) counts the bytes it carries each way, which
// the bench records next to its process memory (the front's buffers are part of that process).
import test from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import https from 'node:https';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { localhostCertificate, precompressedFiles, startH2Front } from '../harness/h2-front.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

test('the front counts request and response bodies each way, and a refused upstream adds nothing', async t => {
  const { key, cert } = await localhostCertificate();
  const upstream = https.createServer({ key, cert }, (req, res) => {
    let received = 0;
    req.on('data', chunk => { received += chunk.length; });
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(Buffer.alloc(received * 3, 7)); });
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const front = await startH2Front({ upstreamPort: upstream.address().port });
  t.after(async () => { await front.close(); upstream.close(); });
  assert.deepEqual([front.stats().bytesToHost, front.stats().bytesFromHost], [0, 0]);

  const client = http2.connect(`https://localhost:${front.port}`, { rejectUnauthorized: false });
  t.after(() => client.close());
  const send = async body => {
    const stream = client.request({ ':method': 'POST', ':path': '/echo' });
    stream.end(body);
    let length = 0;
    for await (const chunk of stream) length += chunk.length;
    return length;
  };
  assert.equal(await send(Buffer.alloc(40_000, 1)), 120_000);
  assert.equal(await send(Buffer.alloc(1_000, 2)), 3_000);
  assert.deepEqual([front.stats().bytesToHost, front.stats().bytesFromHost], [41_000, 123_000]);

  // An upstream that is gone: a 502, and no bytes counted from the host
  upstream.close(); upstream.closeAllConnections();
  const stream = client.request({ ':method': 'GET', ':path': '/gone' }); stream.end();
  const [headers] = await once(stream, 'response');
  stream.resume(); await once(stream, 'end');
  assert.equal(headers[':status'], 502);
  assert.equal(front.stats().bytesFromHost, 123_000);
});

test('the bench measures its own memory after a full collection, with the bytes its front carried', async () => {
  const { hostMemory, meterHostFront } = await import('../bench/browser.mjs');
  meterHostFront({ stats: () => ({ bytesToHost: 3 * 2 ** 20, bytesFromHost: 96 * 2 ** 20 }) });
  let dropped = Array.from({ length: 64 }, (_, i) => Buffer.alloc(2 ** 20, i));
  const kept = Buffer.alloc(8 * 2 ** 20, 1);
  const before = process.memoryUsage().arrayBuffers;
  assert.equal(dropped.length, 64);
  dropped = null;
  const metrics = await hostMemory();
  meterHostFront(null);
  assert.ok(before >= 72 * 2 ** 20, `${before}`);
  // The 64 MiB nobody holds any more are not counted; the 8 MiB still held are
  assert.ok(metrics.hostArrayBuffersAfterGcMiB < before / 2 ** 20 - 60, JSON.stringify(metrics));
  assert.ok(metrics.hostArrayBuffersAfterGcMiB >= 8, JSON.stringify(metrics));
  assert.ok(metrics.hostHeapUsedAfterGcMiB > 0 && metrics.hostRssMiB >= metrics.hostHeapUsedAfterGcMiB);
  assert.deepEqual([metrics.hostFrontToHostMiB, metrics.hostFrontFromHostMiB], [3, 96]);
  assert.equal(kept.length, 8 * 2 ** 20);
  assert.equal((await hostMemory()).hostFrontToHostMiB, undefined);
});

test('a slow line delays every reply by its round trip and makes them share its rate', async t => {
  const { key, cert } = await localhostCertificate();
  const upstream = https.createServer({ key, cert }, (req, res) => { req.resume(); res.end(Buffer.alloc(25_000, 7)); });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const front = await startH2Front({ upstreamPort: upstream.address().port });
  const client = http2.connect(`https://localhost:${front.port}`, { rejectUnauthorized: false });
  t.after(async () => { client.close(); await front.close(); upstream.close(); upstream.closeAllConnections(); });
  const get = async () => {
    const stream = client.request({ ':path': '/' }); stream.end();
    let length = 0;
    for await (const chunk of stream) length += chunk.length;
    return length;
  };
  front.setLine({ kbps: 1000, latencyMs: 100 }); // 125 bytes a millisecond
  const started = performance.now();
  assert.deepEqual(await Promise.all([get(), get()]), [25_000, 25_000]);
  // 50 000 bytes at 125 a millisecond, after one round trip
  assert.ok(performance.now() - started >= 495, `${performance.now() - started}`);
  front.setLine(null);
  const again = performance.now();
  assert.equal(await get(), 25_000);
  assert.ok(performance.now() - again < 200, `${performance.now() - again}`);
});

test('brotli is asked for first only where the measured build holds a copy, as production sends it', async t => {
  const directory = tempDir(t, 'h2-precompressed-');
  await mkdir(join(directory, '_tendril/runtime/abc/sdk/chunks'), { recursive: true });
  await mkdir(join(directory, '_tendril/runtime/abc/wasm'));
  await writeFile(join(directory, '_tendril/runtime/abc/sdk/chunks/x.mjs.br'), 'x');
  await writeFile(join(directory, '_tendril/runtime/abc/wasm/engine.wasm.br'), 'x');
  const { key, cert } = await localhostCertificate();
  const upstream = https.createServer({ key, cert }, (req, res) => res.end(String(req.headers['accept-encoding'])));
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const front = await startH2Front({ upstreamPort: upstream.address().port, precompressed: precompressedFiles(directory) });
  const client = http2.connect(`https://localhost:${front.port}`, { rejectUnauthorized: false });
  t.after(async () => { client.close(); await front.close(); upstream.close(); upstream.closeAllConnections(); });
  const asked = async (path, accept = 'gzip, deflate, br') => {
    const stream = client.request({ ':path': path, 'accept-encoding': accept }); stream.end();
    let text = '';
    for await (const chunk of stream) text += chunk;
    return text;
  };
  assert.equal(await asked('/_tendril/sdk/chunks/x.mjs'), 'br, gzip');
  assert.equal(await asked('/s/abc/_tendril/sdk/chunks/x.mjs'), 'br, gzip');
  assert.equal(await asked('/_tendril/runtime/abc/wasm/engine.wasm'), 'br, gzip');
  assert.equal(await asked('/_tendril/runtime/abc/kernel.mjs'), 'gzip, deflate, br');
  assert.equal(await asked('/_tendril/sdk/chunks/y.mjs'), 'gzip, deflate, br');
  assert.equal(await asked('/_tendril/sdk/chunks/x.mjs', 'gzip'), 'gzip');
});
