// The bench's HTTP/2 front: the slow line it measures over and the brotli copies it serves.
import test from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import https from 'node:https';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { localhostCertificate, precompressedFiles, startH2Front } from '../harness/h2-front.ts';
import { tempDir } from './helpers/temp-dir.ts';

test('a slow line delays every reply by its round trip and makes them share its rate', async t => {
  const { key, cert } = await localhostCertificate();
  const upstream = https.createServer({ key, cert }, (req, res) => { req.resume(); res.end(Buffer.alloc(25_000, 7)); });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  const front = await startH2Front({ upstreamPort: address.port });
  const client = http2.connect(`https://localhost:${front.port}`, { rejectUnauthorized: false });
  t.after(async () => { client.close(); await front.close(); upstream.close(); upstream.closeAllConnections(); });
  const get = async (): Promise<number> => {
    const stream = client.request({ ':path': '/' });
    stream.end();
    let length = 0;
    for await (const chunk of stream) length += (chunk as Buffer).length;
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
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  const front = await startH2Front({ upstreamPort: address.port, precompressed: precompressedFiles(directory) });
  const client = http2.connect(`https://localhost:${front.port}`, { rejectUnauthorized: false });
  t.after(async () => { client.close(); await front.close(); upstream.close(); upstream.closeAllConnections(); });
  const asked = async (path: string, accept = 'gzip, deflate, br'): Promise<string> => {
    const stream = client.request({ ':path': path, 'accept-encoding': accept });
    stream.end();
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

test('a host can be made slow or faulty for some requests', async t => {
  const { key, cert } = await localhostCertificate();
  const upstream = https.createServer({ key, cert }, (req, res) => { req.resume(); res.end('answer'); });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  const front = await startH2Front({ upstreamPort: address.port });
  const client = http2.connect(`https://localhost:${front.port}`, { rejectUnauthorized: false });
  t.after(async () => { client.destroy(); await front.close(); upstream.close(); upstream.closeAllConnections(); });
  const get = async (path: string): Promise<{ status: number; ms: number }> => {
    const began = performance.now(), stream = client.request({ ':path': path });
    stream.end();
    const [headers] = await once(stream, 'response') as [http2.IncomingHttpHeaders];
    for await (const _ of stream);
    return { status: Number(headers[':status']), ms: performance.now() - began };
  };
  let silent = 1;
  front.setHost({ takesMs: path => (path === '/slow' ? 120 : 0), fault: path => (path === '/busy' ? 503 : path === '/lost' && silent-- > 0 ? 'silent' : undefined) });
  assert.ok((await get('/slow')).ms >= 115);
  assert.equal((await get('/busy')).status, 503);
  assert.equal(await Promise.race([get('/lost').then(() => 'answered'), new Promise(resolve => setTimeout(resolve, 150, 'nothing'))]), 'nothing');
  assert.equal((await get('/lost')).status, 200, 'only as long as the fault lasts');
  front.setHost(null);
  assert.equal((await get('/busy')).status, 200);
});
