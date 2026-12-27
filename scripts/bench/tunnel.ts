#!/usr/bin/env node
// E2EE Live Local Webapp Tunnel Benchmark (`scripts/bench/tunnel.ts`).
//
// Measures `serveLocalTunnel` + `createTunnelClient` over a real Chronolog `LogService` with
// real loopback HTTP + WebSocket servers across BOTH transports:
//   1. `v: 2` signal relay (ML-DSA-65 signed signals + AES-256-GCM transfer-key streaming):
//      small GET, 64 KiB GET, 256 KiB GET, 64 KiB POST, WebSocket RTT.
//   2. Direct WebRTC DataChannel (`app:tunnel:<id>`, 48 KiB binary chunks):
//      256 KiB GET, 1 MiB GET, WebSocket RTT.
//
// Usage:
//   node scripts/bench/tunnel.ts [--assert] [--iters 12] [--out FILE]
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { WebSocketServer } from 'ws';
import {
  createTunnelClient,
  serveLocalTunnel,
  type ServedLocalTunnel,
  type TunnelClient,
  type TunnelDataStream,
  type TunnelPeerHandle,
  type TunnelPeers,
} from '../../session/tunnel.ts';
import { pageClient, pageLogHost } from '../test/page-log-fixture.ts';

const { values } = parseArgs({
  options: {
    assert: { type: 'boolean', default: false },
    out: { type: 'string' },
    iters: { type: 'string', default: '12' },
    json: { type: 'boolean', default: false },
  },
});
const iters = Math.max(5, Number(values.iters) || 12);

function stats(samples: number[]) {
  const sorted = samples.slice().sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))] ?? 0;
  return {
    n: sorted.length,
    p50Ms: Math.round(pick(0.5) * 100) / 100,
    p95Ms: Math.round(pick(0.95) * 100) / 100,
    maxMs: Math.round((sorted[sorted.length - 1] ?? 0) * 100) / 100,
  };
}

const imports = { 'app/notes': 'export default { reduce(state, tx) { return { ok: true, state: [...(state ?? []), tx.payload] }; } };' };
const topics = { notes: { module: 'app/notes', initialState: [] } };

function createDirectPeerPair(peerAId: string, peerBId: string): { peersA: TunnelPeers; peersB: TunnelPeers } {
  const onStreamA = new Set<(stream: TunnelDataStream) => void>();
  const onStreamB = new Set<(stream: TunnelDataStream) => void>();
  const makeChannelSide = (label: string, pushPeer: (bytes: Uint8Array) => void) => {
    const abort = new AbortController();
    const queue: Uint8Array[] = [];
    const waiters: ((result: IteratorResult<Uint8Array>) => void)[] = [];
    let closed = false;
    let closeFn: () => void = () => {};
    const push = (bytes: Uint8Array) => {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ value: bytes, done: false });
      else queue.push(bytes);
    };
    const closeLocal = () => {
      if (closed) return;
      closed = true;
      if (!abort.signal.aborted) abort.abort();
      while (waiters.length) waiters.shift()?.({ value: undefined, done: true });
    };
    const stream: TunnelDataStream = {
      label,
      get readyState() { return closed ? 'closed' : 'open'; },
      bufferedAmount: 0,
      signal: abort.signal,
      send(data) {
        if (closed) throw new Error('closed');
        const bytes = data instanceof Uint8Array ? data.slice() : new TextEncoder().encode(String(data));
        queueMicrotask(() => pushPeer(bytes));
      },
      messages(sig) {
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                if (queue.length) return Promise.resolve({ value: queue.shift()!, done: false });
                if (closed || sig?.aborted) return Promise.resolve({ value: undefined, done: true });
                return new Promise(resolveNext => {
                  const onAbort = () => {
                    const idx = waiters.indexOf(done);
                    if (idx >= 0) waiters.splice(idx, 1);
                    resolveNext({ value: undefined, done: true });
                  };
                  const done = (res: IteratorResult<Uint8Array>) => {
                    sig?.removeEventListener('abort', onAbort);
                    resolveNext(res);
                  };
                  waiters.push(done);
                  sig?.addEventListener('abort', onAbort, { once: true });
                });
              },
            };
          },
        };
      },
      close() { closeFn(); },
    };
    return { push, closeLocal, stream, setClose: (fn: () => void) => { closeFn = fn; } };
  };
  const makePair = (label: string, initiatorIsA: boolean): TunnelDataStream => {
    let sideBRef: ReturnType<typeof makeChannelSide>;
    const sideA = makeChannelSide(label, bytes => sideBRef.push(bytes));
    const sideB = makeChannelSide(label, bytes => sideA.push(bytes));
    sideBRef = sideB;
    const closeBoth = () => { sideA.closeLocal(); sideB.closeLocal(); };
    sideA.setClose(closeBoth);
    sideB.setClose(closeBoth);
    if (initiatorIsA) for (const fn of [...onStreamB]) fn(sideB.stream);
    else for (const fn of [...onStreamA]) fn(sideA.stream);
    return initiatorIsA ? sideA.stream : sideB.stream;
  };
  const handleA: TunnelPeerHandle = { peerId: peerBId, streams: { available: true, open: label => makePair(label, true), onStream: fn => { onStreamA.add(fn); return () => onStreamA.delete(fn); } } };
  const handleB: TunnelPeerHandle = { peerId: peerAId, streams: { available: true, open: label => makePair(label, false), onStream: fn => { onStreamB.add(fn); return () => onStreamB.delete(fn); } } };
  return {
    peersA: { peers: () => [handleA], onPeer: () => () => {} },
    peersB: { peers: () => [handleB], onPeer: () => () => {} },
  };
}

export async function runTunnelBench() {
  const blob64k = Uint8Array.from({ length: 64 * 1024 }, (_, i) => i & 0xff);
  const blob256k = Uint8Array.from({ length: 256 * 1024 }, (_, i) => (i * 7) & 0xff);
  const blob1m = Uint8Array.from({ length: 1024 * 1024 }, (_, i) => (i * 13) & 0xff);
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
    if (req.url === '/1m') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(blob1m));
      return;
    }
    if (req.url === '/upload' && req.method === 'POST') {
      let len = 0;
      for await (const chunk of req) len += (chunk as Buffer).byteLength;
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
  await new Promise<void>(resolveListen => httpServer.listen(0, '127.0.0.1', () => resolveListen()));
  const port = (httpServer.address() as AddressInfo).port;

  const host = pageLogHost();
  let server: Readonly<ServedLocalTunnel> | undefined;
  let client: Readonly<TunnelClient> | undefined;
  let directServer: Readonly<ServedLocalTunnel> | undefined;
  let directClient: Readonly<TunnelClient> | undefined;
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

    const smallGet: number[] = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      const res = await client.fetch({ method: 'GET', path: '/small' });
      smallGet.push(performance.now() - t0);
      if (res.status !== 200 || res.body.byteLength !== smallBytes.byteLength) throw new Error('small GET mismatch');
    }

    const get64k: number[] = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      const res = await client.fetch({ method: 'GET', path: '/64k' });
      get64k.push(performance.now() - t0);
      if (res.status !== 200 || res.body.byteLength !== blob64k.byteLength) throw new Error('64k GET mismatch');
    }

    const get256k: number[] = [];
    const largeIters = Math.max(5, Math.floor(iters / 2));
    for (let i = 0; i < largeIters; i++) {
      const t0 = performance.now();
      const res = await client.fetch({ method: 'GET', path: '/256k' });
      get256k.push(performance.now() - t0);
      if (res.status !== 200 || res.body.byteLength !== blob256k.byteLength) throw new Error('256k GET mismatch');
    }

    const post64k: number[] = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      const res = await client.fetch({ method: 'POST', path: '/upload', body: blob64k });
      post64k.push(performance.now() - t0);
      if (res.status !== 200) throw new Error('64k POST failed');
    }

    const measureWsRtt = async (targetClient: Readonly<TunnelClient>): Promise<number[]> => {
      let onMsg: ((msg: { data: string | Uint8Array; binary: boolean }) => void) | null = null;
      let opened = false;
      const ws = targetClient.openWebSocket('/ws', [], {
        onOpen: () => { opened = true; },
        onMessage: msg => { onMsg?.(msg); },
      });
      for (let i = 0; i < 100 && !opened; i++) await new Promise(r => setTimeout(r, 20));
      if (!opened) throw new Error('Tunnel WebSocket did not open');

      const samples: number[] = [];
      for (let i = 0; i < iters; i++) {
        const token = `ping-${i}`;
        const t0 = performance.now();
        await new Promise<void>((resolveMsg, rejectMsg) => {
          const timer = setTimeout(() => rejectMsg(new Error('WS RTT timeout')), 5000);
          onMsg = msg => {
            if (msg.data === token) { clearTimeout(timer); onMsg = null; resolveMsg(); }
          };
          void ws.send(token).catch(rejectMsg);
        });
        samples.push(performance.now() - t0);
      }
      await ws.close(1000, 'bench-done');
      return samples;
    };

    const wsRtt = await measureWsRtt(client);

    // Direct WebRTC DataChannel fast path (`app:tunnel:bench-direct`)
    const link = createDirectPeerPair(served.identity.publicKey, visiting.identity.publicKey);
    directServer = serveLocalTunnel(served, { port, tunnelId: 'bench-direct', peers: link.peersA, announceIntervalMs: 60_000 });
    directClient = createTunnelClient(visiting, { peer: served.identity.publicKey, tunnelId: 'bench-direct', peers: link.peersB, timeoutMs: 30_000 });
    const warmDirect = await directClient.fetch({ method: 'GET', path: '/small' });
    if (warmDirect.status !== 200 || warmDirect.transport !== 'webrtc') throw new Error(`Direct warmup failed: ${warmDirect.status}/${warmDirect.transport}`);

    const directGet256k: number[] = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      const res = await directClient.fetch({ method: 'GET', path: '/256k' });
      directGet256k.push(performance.now() - t0);
      if (res.status !== 200 || res.transport !== 'webrtc' || res.body.byteLength !== blob256k.byteLength) throw new Error('direct 256k GET mismatch');
    }

    const directGet1m: number[] = [];
    for (let i = 0; i < largeIters; i++) {
      const t0 = performance.now();
      const res = await directClient.fetch({ method: 'GET', path: '/1m' });
      directGet1m.push(performance.now() - t0);
      if (res.status !== 200 || res.transport !== 'webrtc' || res.body.byteLength !== blob1m.byteLength) throw new Error('direct 1m GET mismatch');
    }

    const directWsRtt = await measureWsRtt(directClient);

    const s256 = stats(get256k);
    const throughput256kMiBs = s256.p50Ms > 0 ? Math.round(((256 / 1024) / (s256.p50Ms / 1000)) * 100) / 100 : 0;
    const sd256 = stats(directGet256k);
    const directThroughput256kMiBs = sd256.p50Ms > 0 ? Math.round(((256 / 1024) / (sd256.p50Ms / 1000)) * 100) / 100 : 0;
    const sd1m = stats(directGet1m);
    const directThroughput1mMiBs = sd1m.p50Ms > 0 ? Math.round((1 / (sd1m.p50Ms / 1000)) * 100) / 100 : 0;

    return {
      format: 'tendriller-bench-tunnel-v2',
      timestamp: new Date().toISOString(),
      smallGet: stats(smallGet),
      get64k: stats(get64k),
      get256k: { ...s256, throughputMiBs: throughput256kMiBs },
      post64k: stats(post64k),
      wsRtt: stats(wsRtt),
      directGet256k: { ...sd256, throughputMiBs: directThroughput256kMiBs },
      directGet1m: { ...sd1m, throughputMiBs: directThroughput1mMiBs },
      directWsRtt: stats(directWsRtt),
      peakRssMiB: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
    };
  } finally {
    directClient?.close();
    await directServer?.close().catch(() => {});
    client?.close();
    await server?.close().catch(() => {});
    host.close();
    for (const c of wss.clients) c.terminate();
    await new Promise<void>(r => wss.close(() => r()));
    await new Promise<void>(r => httpServer.close(() => r()));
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
  console.log(`small GET (relay):     p50=${report.smallGet.p50Ms}ms  p95=${report.smallGet.p95Ms}ms`);
  console.log(`64 KiB GET (relay):    p50=${report.get64k.p50Ms}ms  p95=${report.get64k.p95Ms}ms`);
  console.log(`256 KiB GET (relay):   p50=${report.get256k.p50Ms}ms  p95=${report.get256k.p95Ms}ms  (${report.get256k.throughputMiBs} MiB/s)`);
  console.log(`64 KiB POST (relay):   p50=${report.post64k.p50Ms}ms  p95=${report.post64k.p95Ms}ms`);
  console.log(`WebSocket RTT (relay): p50=${report.wsRtt.p50Ms}ms  p95=${report.wsRtt.p95Ms}ms`);
  console.log(`256 KiB GET (direct):  p50=${report.directGet256k.p50Ms}ms  p95=${report.directGet256k.p95Ms}ms  (${report.directGet256k.throughputMiBs} MiB/s)`);
  console.log(`1 MiB GET (direct):    p50=${report.directGet1m.p50Ms}ms  p95=${report.directGet1m.p95Ms}ms  (${report.directGet1m.throughputMiBs} MiB/s)`);
  console.log(`WebSocket RTT (direct):p50=${report.directWsRtt.p50Ms}ms  p95=${report.directWsRtt.p95Ms}ms`);
  console.log(`Peak RSS:              ${report.peakRssMiB} MiB`);
}

if (values.assert) {
  const failures: string[] = [];
  if (report.smallGet.p95Ms > 120) failures.push(`smallGet p95 ${report.smallGet.p95Ms}ms > 120ms`);
  if (report.get64k.p95Ms > 300) failures.push(`get64k p95 ${report.get64k.p95Ms}ms > 300ms`);
  if (report.get256k.p95Ms > 900) failures.push(`get256k p95 ${report.get256k.p95Ms}ms > 900ms`);
  if (report.post64k.p95Ms > 350) failures.push(`post64k p95 ${report.post64k.p95Ms}ms > 350ms`);
  if (report.wsRtt.p95Ms > 120) failures.push(`wsRtt p95 ${report.wsRtt.p95Ms}ms > 120ms`);
  if (report.directGet256k.p95Ms > 80) failures.push(`directGet256k p95 ${report.directGet256k.p95Ms}ms > 80ms`);
  if (report.directGet1m.p95Ms > 200) failures.push(`directGet1m p95 ${report.directGet1m.p95Ms}ms > 200ms`);
  if (report.directWsRtt.p95Ms > 30) failures.push(`directWsRtt p95 ${report.directWsRtt.p95Ms}ms > 30ms`);
  if (failures.length) {
    console.error('Tunnel benchmark budgets exceeded:\n  - ' + failures.join('\n  - '));
    process.exit(1);
  }
}
