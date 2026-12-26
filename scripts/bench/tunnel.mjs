#!/usr/bin/env node
// E2EE Live Local Webapp Tunnel Benchmark (`scripts/bench/tunnel.mjs`).
//
// Measures `serveLocalTunnel` + `createTunnelClient` over a real Chronolog `LogService` with
// ML-DSA-65 signed signals, `v: 2` AES-256-GCM transfer-key streaming, and real loopback HTTP
// and WebSocket servers:
//   - Small GET RTT (`smallGet`)
//   - 64 KiB & 256 KiB multi-chunk v2 GET latency & throughput (`get64k`, `get256k`)
//   - 64 KiB POST upload latency (`post64k`)
//   - Bidirectional WebSocket message RTT (`wsRtt`)
//
// Usage:
//   node scripts/bench/tunnel.mjs [--assert] [--iters 12] [--out FILE]
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { WebSocketServer } from 'ws';
import { createTunnelClient, serveLocalTunnel } from '../../session/tunnel.mjs';
import { pageClient, pageLogHost } from '../test/page-log-fixture.mjs';

const { values } = parseArgs({
  options: {
    assert: { type: 'boolean', default: false },
    out: { type: 'string' },
    iters: { type: 'string', default: '12' },
    json: { type: 'boolean', default: false },
  },
});
const iters = Math.max(5, Number(values.iters) || 12);

function stats(samples) {
  const sorted = samples.slice().sort((a, b) => a - b);
  const pick = q => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
  return {
    n: sorted.length,
    p50Ms: Math.round(pick(0.5) * 100) / 100,
    p95Ms: Math.round(pick(0.95) * 100) / 100,
    maxMs: Math.round(sorted[sorted.length - 1] * 100) / 100,
  };
}

const imports = { 'app/notes': 'export default { reduce(state, tx) { return { ok: true, state: [...(state ?? []), tx.payload] }; } };' };
const topics = { notes: { module: 'app/notes', initialState: [] } };

export async function runTunnelBench() {
  const blob64k = Uint8Array.from({ length: 64 * 1024 }, (_, i) => i & 0xff);
  const blob256k = Uint8Array.from({ length: 256 * 1024 }, (_, i) => (i * 7) & 0xff);
  const smallBytes = new TextEncoder().encode('hello-tunnel-bench');

  const httpServer = createServer(async (req, res) => {
    if (req.url === '/small') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(Buffer.from(smallBytes));
      return;
    }
    if (req.url === '/64k') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(blob64k));
      return;
    }
    if (req.url === '/256k') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(blob256k));
      return;
    }
    if (req.url === '/upload' && req.method === 'POST') {
      let len = 0;
      for await (const chunk of req) len += chunk.byteLength;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ len }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  wss.on('connection', ws => {
    ws.on('message', data => ws.send(String(data)));
  });
  await new Promise(resolveListen => httpServer.listen(0, '127.0.0.1', resolveListen));
  const port = /** @type {import('node:net').AddressInfo} */ (httpServer.address()).port;

  const host = pageLogHost();
  let server, client;
  try {
    const owner = await host.open({ account: 'acct:owner', imports, topics });
    const peer = await host.open({ account: 'acct:peer', imports, topics });
    await host.syncAll();

    const served = pageClient(owner);
    const visiting = pageClient(peer);
    server = serveLocalTunnel(served, { port, tunnelId: 'bench-tunnel', announceIntervalMs: 60_000 });
    client = createTunnelClient(visiting, { peer: served.identity.publicKey, tunnelId: 'bench-tunnel', timeoutMs: 30_000 });

    // Warmup discovery + keypair generation
    const warm = await client.fetch({ method: 'GET', path: '/small' });
    if (warm.status !== 200) throw new Error(`Warmup failed: ${warm.status}`);

    const smallGet = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      const res = await client.fetch({ method: 'GET', path: '/small' });
      smallGet.push(performance.now() - t0);
      if (res.status !== 200 || res.body.byteLength !== smallBytes.byteLength) throw new Error('small GET mismatch');
    }

    const get64k = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      const res = await client.fetch({ method: 'GET', path: '/64k' });
      get64k.push(performance.now() - t0);
      if (res.status !== 200 || res.body.byteLength !== blob64k.byteLength) throw new Error('64k GET mismatch');
    }

    const get256k = [];
    const largeIters = Math.max(5, Math.floor(iters / 2));
    for (let i = 0; i < largeIters; i++) {
      const t0 = performance.now();
      const res = await client.fetch({ method: 'GET', path: '/256k' });
      get256k.push(performance.now() - t0);
      if (res.status !== 200 || res.body.byteLength !== blob256k.byteLength) throw new Error('256k GET mismatch');
    }

    const post64k = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      const res = await client.fetch({ method: 'POST', path: '/upload', body: blob64k });
      post64k.push(performance.now() - t0);
      if (res.status !== 200) throw new Error('64k POST failed');
    }

    // Bidirectional WebSocket RTT
    let onMsg = null;
    let opened = false;
    const ws = client.openWebSocket('/ws', [], {
      onOpen: () => { opened = true; },
      onMessage: msg => { onMsg?.(msg); },
    });
    for (let i = 0; i < 100 && !opened; i++) await new Promise(r => setTimeout(r, 20));
    if (!opened) throw new Error('Tunnel WebSocket did not open');

    const wsRtt = [];
    for (let i = 0; i < iters; i++) {
      const token = `ping-${i}`;
      const t0 = performance.now();
      await new Promise((resolveMsg, rejectMsg) => {
        const timer = setTimeout(() => rejectMsg(new Error('WS RTT timeout')), 5000);
        onMsg = msg => {
          if (msg.data === token) { clearTimeout(timer); onMsg = null; resolveMsg(undefined); }
        };
        void ws.send(token).catch(rejectMsg);
      });
      wsRtt.push(performance.now() - t0);
    }
    await ws.close(1000, 'bench-done');

    const s256 = stats(get256k);
    const throughput256kMiBs = s256.p50Ms > 0 ? Math.round(((256 / 1024) / (s256.p50Ms / 1000)) * 100) / 100 : 0;

    return {
      format: 'tendriller-bench-tunnel-v1',
      timestamp: new Date().toISOString(),
      smallGet: stats(smallGet),
      get64k: stats(get64k),
      get256k: { ...s256, throughputMiBs: throughput256kMiBs },
      post64k: stats(post64k),
      wsRtt: stats(wsRtt),
      peakRssMiB: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
    };
  } finally {
    client?.close();
    await server?.close().catch(() => {});
    host.close();
    for (const c of wss.clients) c.terminate();
    await new Promise(r => wss.close(() => r()));
    await new Promise(r => httpServer.close(() => r()));
  }
}

const report = await runTunnelBench();
if (values.out) {
  await mkdir(dirname(resolve(values.out)), { recursive: true });
  await writeFile(resolve(values.out), JSON.stringify(report, null, 2) + '\n');
}
if (values.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log('=== E2EE Live Tunnel Benchmark ===');
  console.log(`small GET:      p50=${report.smallGet.p50Ms}ms  p95=${report.smallGet.p95Ms}ms`);
  console.log(`64 KiB GET:     p50=${report.get64k.p50Ms}ms  p95=${report.get64k.p95Ms}ms`);
  console.log(`256 KiB GET:    p50=${report.get256k.p50Ms}ms  p95=${report.get256k.p95Ms}ms  (${report.get256k.throughputMiBs} MiB/s)`);
  console.log(`64 KiB POST:    p50=${report.post64k.p50Ms}ms  p95=${report.post64k.p95Ms}ms`);
  console.log(`WebSocket RTT:  p50=${report.wsRtt.p50Ms}ms  p95=${report.wsRtt.p95Ms}ms`);
  console.log(`Peak RSS:       ${report.peakRssMiB} MiB`);
}

if (values.assert) {
  const failures = [];
  if (report.smallGet.p95Ms > 120) failures.push(`smallGet p95 ${report.smallGet.p95Ms}ms > 120ms`);
  if (report.get64k.p95Ms > 300) failures.push(`get64k p95 ${report.get64k.p95Ms}ms > 300ms`);
  if (report.get256k.p95Ms > 900) failures.push(`get256k p95 ${report.get256k.p95Ms}ms > 900ms`);
  if (report.post64k.p95Ms > 350) failures.push(`post64k p95 ${report.post64k.p95Ms}ms > 350ms`);
  if (report.wsRtt.p95Ms > 120) failures.push(`wsRtt p95 ${report.wsRtt.p95Ms}ms > 120ms`);
  if (failures.length) {
    console.error('Tunnel benchmark budgets exceeded:\n  - ' + failures.join('\n  - '));
    process.exit(1);
  }
}
