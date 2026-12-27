// Real-LogService + Real-Socket Chaos Suite for E2EE Live Local Webapp Tunnels (`session/tunnel.ts`).
//
// Unlike `tunnel-chaos.test.ts` (which uses an in-memory mock signal bus), this suite drives
// `serveLocalTunnel` + `createTunnelClient` over a real Chronolog `LogService` with ML-DSA-65
// signed signals, `v: 2` AES-256-GCM transfer-key streaming, real loopback HTTP + WebSocket
// servers, live page-log device revocation, and upstream dev-server crash/restart recovery.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import {
  createTunnelClient,
  serveLocalTunnel,
  type TunnelDataStream,
  type TunnelPeerHandle,
  type TunnelPeers,
} from '../../session/tunnel.ts';
import { createRng, parseSeed } from '../../test/chaos/prng.ts';
import { pageClient, pageLogHost } from './page-log-fixture.ts';

const sha256 = (bytes: Uint8Array | Buffer): string => createHash('sha256').update(bytes).digest('hex');
const imports = { 'app/notes': 'export default { reduce(state, tx) { return { ok: true, state: [...(state ?? []), tx.payload] }; } };' };
const topics = { notes: { module: 'app/notes', initialState: [] } };

test('Live-LogService Tunnel Chaos: multi-client v2 streaming, real WebSocket storms, revocation, and upstream restart', { timeout: 120_000 }, async t => {
  const seed = parseSeed(process.env.TUNNEL_CHAOS_SEED) ?? 20261226;
  const rng = createRng(seed);

  // Build deterministic binary payloads spanning single-chunk and multi-chunk v2 streams.
  const makeBlob = (size: number): Uint8Array => {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) out[i] = rng.int(0, 255);
    return out;
  };
  const secretMarker = 'CONFIDENTIAL_TUNNEL_BODY_MARKER_99182';
  const blobs = {
    small: new TextEncoder().encode(`small:${secretMarker}`),
    mid: makeBlob(48 * 1024 + 137),
    large: makeBlob(192 * 1024 + 511),
  };

  let upstreamOnline = true;
  const startUpstream = async (fixedPort = 0) => {
    const httpServer = createServer(async (req, res) => {
      if (req.url === '/blob/small') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(Buffer.from(blobs.small));
        return;
      }
      if (req.url === '/blob/mid') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.from(blobs.mid));
        return;
      }
      if (req.url === '/blob/large') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.from(blobs.large));
        return;
      }
      if (req.url === '/echo-sha' && req.method === 'POST') {
        const parts: Buffer[] = [];
        for await (const chunk of req) parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const body = Buffer.concat(parts);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sha: sha256(body), len: body.byteLength }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`ok:${req.url}:${secretMarker}`);
    });
    const wss = new WebSocketServer({ server: httpServer, path: '/hmr' });
    wss.on('connection', ws => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          const flipped = Buffer.allocUnsafe(bytes.length);
          for (let i = 0; i < bytes.length; i++) flipped[i] = bytes[i]! ^ 0x5a;
          ws.send(flipped, { binary: true });
        } else {
          ws.send(`hmr-ack:${String(data)}`);
        }
      });
    });
    await new Promise<void>(resolve => httpServer.listen(fixedPort, '127.0.0.1', () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;
    const stop = async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
    };
    return { port, stop };
  };

  let upstream = await startUpstream(0);
  const upstreamPort = upstream.port;
  t.after(async () => { if (upstreamOnline) await upstream.stop().catch(() => {}); });

  const host = pageLogHost();
  t.after(() => host.close());

  // Intercept relayed signals at the service to prove zero plaintext crosses the log service.
  const observedFrames: Buffer[] = [];
  const serviceObj = host.service as unknown as { relaySignalFrame: (...args: unknown[]) => Promise<unknown> };
  const origRelay = serviceObj.relaySignalFrame.bind(host.service);
  serviceObj.relaySignalFrame = async (...args: unknown[]) => {
    for (const arg of args) {
      if (arg instanceof Uint8Array) observedFrames.push(Buffer.from(arg));
    }
    return origRelay(...args);
  };

  const owner = await host.open({ account: 'acct:owner', imports, topics });
  const peerA = await host.open({ account: 'acct:peer-a', imports, topics });
  const peerB = await host.open({ account: 'acct:peer-b', imports, topics });
  await host.syncAll();

  const servedSession = pageClient(owner);
  const clientASession = pageClient(peerA);
  const clientBSession = pageClient(peerB);

  const server = serveLocalTunnel(servedSession, {
    port: upstreamPort,
    tunnelId: 'live-chaos',
    announceIntervalMs: 60_000,
  });
  const clientA = createTunnelClient(clientASession, { peer: servedSession.identity.publicKey, tunnelId: 'live-chaos', timeoutMs: 25_000 });
  const clientB = createTunnelClient(clientBSession, { peer: servedSession.identity.publicKey, tunnelId: 'live-chaos', timeoutMs: 25_000 });
  t.after(async () => {
    clientA.close();
    clientB.close();
    await server.close();
  });

  // 1. Concurrent multi-client GET + POST streams (single-chunk + 48 KiB + 192 KiB v2 streams).
  const uploadA = makeBlob(64 * 1024 + 99);
  const uploadB = makeBlob(40 * 1024 + 17);
  const [rSmall, rMid, rLarge, rPostA, rPostB] = await Promise.all([
    clientA.fetch({ method: 'GET', path: '/blob/small' }),
    clientB.fetch({ method: 'GET', path: '/blob/mid' }),
    clientA.fetch({ method: 'GET', path: '/blob/large' }),
    clientA.fetch({ method: 'POST', path: '/echo-sha', body: uploadA }),
    clientB.fetch({ method: 'POST', path: '/echo-sha', body: uploadB }),
  ]);
  assert.equal(rSmall.status, 200);
  assert.equal(new TextDecoder().decode(rSmall.body), `small:${secretMarker}`);
  assert.equal(rMid.status, 200);
  assert.equal(sha256(rMid.body), sha256(blobs.mid));
  assert.equal(rLarge.status, 200);
  assert.equal(sha256(rLarge.body), sha256(blobs.large));
  assert.equal(rPostA.status, 200);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(rPostA.body)), { sha: sha256(uploadA), len: uploadA.byteLength });
  assert.equal(rPostB.status, 200);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(rPostB.body)), { sha: sha256(uploadB), len: uploadB.byteLength });

  // Verify the log service never saw the plaintext secret marker in any relayed signal bytes.
  assert.ok(observedFrames.length > 0, 'relayed signal frames must have been captured');
  for (const buf of observedFrames) {
    assert.equal(buf.includes(secretMarker), false, 'plaintext marker leaked into relayed signal frame');
  }

  // 2. Real bidirectional WebSocket (text + binary HMR burst) over signed page-log signals.
  const wsMessages: Array<{ data: string | Uint8Array; binary: boolean }> = [];
  let wsOpened = false;
  const wsHandle = clientA.openWebSocket('/hmr', [], {
    onOpen: () => { wsOpened = true; },
    onMessage: msg => { wsMessages.push(msg); },
  });
  for (let i = 0; i < 100 && !wsOpened; i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(wsOpened, true, 'tunneled WebSocket must open against real ws server');

  for (let i = 0; i < 10; i++) await wsHandle.send(`update-${i}`);
  const binSample = Uint8Array.from([1, 2, 3, 4, 5, 0xaa, 0xff]);
  await wsHandle.send(binSample);
  for (let i = 0; i < 120 && wsMessages.length < 11; i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(wsMessages.length, 11, 'all 10 text + 1 binary WS echoes must arrive');
  const textReplies = wsMessages.filter(m => !m.binary).map(m => m.data);
  for (let i = 0; i < 10; i++) assert.ok(textReplies.includes(`hmr-ack:update-${i}`));
  const binReply = wsMessages.find(m => m.binary);
  assert.deepEqual([...(binReply!.data as Uint8Array)], [...binSample].map(b => b ^ 0x5a));
  await wsHandle.close(1000, 'done');

  // 3. Upstream crash & restart recovery on the same port (also verifies remote WS close propagates).
  let ws2Opened = false;
  let ws2Closed: { code: number; reason: string } | null = null;
  const ws2 = clientA.openWebSocket('/hmr', [], {
    onOpen: () => { ws2Opened = true; },
    onClose: ev => { ws2Closed = ev; },
  });
  for (let i = 0; i < 100 && !ws2Opened; i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(ws2Opened, true, 'second WS must open before upstream stop');
  upstreamOnline = false;
  await upstream.stop();
  for (let i = 0; i < 100 && !ws2Closed; i++) await new Promise(r => setTimeout(r, 25));
  assert.ok(ws2Closed !== null, 'upstream WS termination must propagate onClose to tunnel client');
  void ws2;
  const whileDown = await clientA.fetch({ method: 'GET', path: '/health' });
  assert.equal(whileDown.status, 502, 'stopped upstream must return 502');
  upstream = await startUpstream(upstreamPort);
  upstreamOnline = true;
  const afterRestart = await clientA.fetch({ method: 'GET', path: '/recovered' });
  assert.equal(afterRestart.status, 200);
  assert.equal(new TextDecoder().decode(afterRestart.body), `ok:/recovered:${secretMarker}`);

  // 4. Live page-log device revocation cuts off Peer B while Peer A continues uninterrupted.
  await owner.app.removeDevice(peerB.app.publicKeyHex);
  await host.syncAll();
  const revokedRes = await clientB.fetch({ method: 'GET', path: '/blob/small' }).catch(err => ({ error: (err as { code?: string })?.code ?? String(err) }));
  assert.ok(
    ('status' in revokedRes && revokedRes.status === 403) || 'error' in revokedRes,
    `revoked peer must be denied tunnel access, got ${JSON.stringify(revokedRes)}`,
  );
  const stillGood = await clientA.fetch({ method: 'GET', path: '/after-revoke' });
  assert.equal(stillGood.status, 200);
  assert.equal(new TextDecoder().decode(stillGood.body), `ok:/after-revoke:${secretMarker}`);
});

/**
 * Create a paired in-memory `TunnelPeers` pair matching Chronolog's real
 * `NativeLogPeerHandle` / `PeerDataStream` contract (`peers()`, `onPeer()`, `streams.open()`, `streams.onStream()`, `messages()`).
 */
function createDirectPeerPair(peerAId: string, peerBId: string) {
  const streamsA = new Set<TunnelDataStream>();
  const streamsB = new Set<TunnelDataStream>();
  const onStreamA = new Set<(stream: TunnelDataStream) => void>();
  const onStreamB = new Set<(stream: TunnelDataStream) => void>();
  const onPeerA = new Set<(event: { readonly type: 'connected' | 'disconnected'; readonly peer: TunnelPeerHandle }) => void>();
  const onPeerB = new Set<(event: { readonly type: 'connected' | 'disconnected'; readonly peer: TunnelPeerHandle }) => void>();
  const connAbortA = new AbortController();
  const connAbortB = new AbortController();
  let connected = true;

  const makeChannelSide = (label: string, getPeerQueue: (bytes: Uint8Array) => void) => {
    const abort = new AbortController();
    const queue: Uint8Array[] = [];
    const waiters: ((res: IteratorResult<Uint8Array>) => void)[] = [];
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
        if (closed) throw new Error('direct stream closed');
        const bytes = data instanceof Uint8Array ? data.slice() : new TextEncoder().encode(String(data));
        queueMicrotask(() => getPeerQueue(bytes));
      },
      messages(sig) {
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                if (queue.length) return Promise.resolve({ value: queue.shift()!, done: false });
                if (closed || sig?.aborted) return Promise.resolve({ value: undefined, done: true });
                return new Promise(resolve => {
                  const onAbort = () => {
                    const idx = waiters.indexOf(done);
                    if (idx >= 0) waiters.splice(idx, 1);
                    resolve({ value: undefined, done: true });
                  };
                  const done = (res: IteratorResult<Uint8Array>) => {
                    sig?.removeEventListener('abort', onAbort);
                    resolve(res);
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

  const makeStreamPair = (label: string, initiatorIsA: boolean): TunnelDataStream => {
    let sideBRef: ReturnType<typeof makeChannelSide>;
    const sideA = makeChannelSide(label, bytes => sideBRef.push(bytes));
    const sideB = makeChannelSide(label, bytes => sideA.push(bytes));
    sideBRef = sideB;
    const closeBoth = () => {
      streamsA.delete(sideA.stream);
      streamsB.delete(sideB.stream);
      sideA.closeLocal();
      sideB.closeLocal();
    };
    sideA.setClose(closeBoth);
    sideB.setClose(closeBoth);
    streamsA.add(sideA.stream);
    streamsB.add(sideB.stream);
    if (initiatorIsA) {
      for (const fn of [...onStreamB]) { try { fn(sideB.stream); } catch {} }
    } else {
      for (const fn of [...onStreamA]) { try { fn(sideA.stream); } catch {} }
    }
    return initiatorIsA ? sideA.stream : sideB.stream;
  };

  const handleA: TunnelPeerHandle = {
    peerId: peerBId,
    signal: connAbortA.signal,
    streams: {
      available: true,
      open(label) {
        if (!connected) throw new Error('peer disconnected');
        return makeStreamPair(label, true);
      },
      onStream(fn) { onStreamA.add(fn); return () => onStreamA.delete(fn); },
    },
  };
  const handleB: TunnelPeerHandle = {
    peerId: peerAId,
    signal: connAbortB.signal,
    streams: {
      available: true,
      open(label) {
        if (!connected) throw new Error('peer disconnected');
        return makeStreamPair(label, false);
      },
      onStream(fn) { onStreamB.add(fn); return () => onStreamB.delete(fn); },
    },
  };

  const peersA: TunnelPeers = {
    peers() { return connected ? [handleA] : []; },
    onPeer(fn) { onPeerA.add(fn); return () => onPeerA.delete(fn); },
  };
  const peersB: TunnelPeers = {
    peers() { return connected ? [handleB] : []; },
    onPeer(fn) { onPeerB.add(fn); return () => onPeerB.delete(fn); },
  };

  return {
    peersA,
    peersB,
    dropDirect() {
      if (!connected) return;
      connected = false;
      connAbortA.abort();
      connAbortB.abort();
      for (const s of [...streamsA]) s.close();
      for (const s of [...streamsB]) s.close();
      for (const fn of [...onPeerA]) { try { fn({ type: 'disconnected', peer: handleA }); } catch {} }
      for (const fn of [...onPeerB]) { try { fn({ type: 'disconnected', peer: handleB }); } catch {} }
    },
  };
}

test('Live-LogService Tunnel Direct WebRTC DataChannel fast path: zero-relay large HTTP/WS, live drop fallback to v2 signals, and revocation enforcement', { timeout: 120_000 }, async t => {
  const largeBlob = Uint8Array.from({ length: 192 * 1024 + 313 }, (_, i) => (i * 31 + 7) & 0xff);
  const uploadBlob = Uint8Array.from({ length: 64 * 1024 + 41 }, (_, i) => (i * 17 + 3) & 0xff);

  const httpServer = createServer(async (req, res) => {
    if (req.url === '/large') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(largeBlob));
      return;
    }
    if (req.url === '/upload' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sha: sha256(body), len: body.byteLength }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`direct-ok:${req.url}`);
  });
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  wss.on('connection', ws => {
    ws.on('message', (data, isBinary) => {
      if (isBinary) ws.send(data, { binary: true });
      else ws.send(`direct-ws:${String(data)}`);
    });
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (httpServer.address() as AddressInfo).port;
  t.after(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>(r => wss.close(() => r()));
    await new Promise<void>(r => httpServer.close(() => r()));
  });

  const host = pageLogHost();
  t.after(() => host.close());

  let relayedCount = 0;
  const serviceObj = host.service as unknown as { relaySignalFrame: (...args: unknown[]) => Promise<unknown> };
  const origRelay = serviceObj.relaySignalFrame.bind(host.service);
  serviceObj.relaySignalFrame = async (...args: unknown[]) => {
    relayedCount++;
    return origRelay(...args);
  };

  const owner = await host.open({ account: 'acct:owner', imports, topics });
  const peerA = await host.open({ account: 'acct:peer-a', imports, topics });
  const peerB = await host.open({ account: 'acct:peer-b', imports, topics });
  await host.syncAll();

  const ownerSession = pageClient(owner);
  const peerASession = pageClient(peerA);
  const peerBSession = pageClient(peerB);

  const linkA = createDirectPeerPair(ownerSession.identity.publicKey, peerASession.identity.publicKey);
  const linkB = createDirectPeerPair(ownerSession.identity.publicKey, peerBSession.identity.publicKey);

  // Host aggregates both direct peers (mirrors LogPeerConnection registry on a real page).
  const hostPeers: TunnelPeers = {
    peers() { return [...linkA.peersA.peers(), ...linkB.peersA.peers()]; },
    onPeer(fn) {
      const offA = linkA.peersA.onPeer!(fn);
      const offB = linkB.peersA.onPeer!(fn);
      return () => { offA(); offB(); };
    },
  };

  const server = serveLocalTunnel(ownerSession, {
    port,
    tunnelId: 'direct-fast',
    peers: hostPeers,
    announceIntervalMs: 60_000,
  });
  const clientA = createTunnelClient(peerASession, {
    peer: ownerSession.identity.publicKey,
    tunnelId: 'direct-fast',
    peers: linkA.peersB,
    timeoutMs: 25_000,
  });
  const clientB = createTunnelClient(peerBSession, {
    peer: ownerSession.identity.publicKey,
    tunnelId: 'direct-fast',
    peers: linkB.peersB,
    timeoutMs: 25_000,
  });
  t.after(async () => {
    clientA.close();
    clientB.close();
    await server.close();
  });

  // Let initial announce + mesh-join signals settle before zeroing the relay counter.
  for (let stable = 0, last = -1, deadline = Date.now() + 2_500; stable < 3 && Date.now() < deadline;) {
    await new Promise(r => setTimeout(r, 60));
    if (relayedCount === last) stable++;
    else { last = relayedCount; stable = 0; }
  }
  relayedCount = 0;

  // 1. Large 192 KiB GET + 64 KiB POST over direct DataChannel (zero relayed signals!).
  const [rLarge, rPost] = await Promise.all([
    clientA.fetch({ method: 'GET', path: '/large' }),
    clientA.fetch({ method: 'POST', path: '/upload', body: uploadBlob }),
  ]);
  assert.equal(rLarge.status, 200);
  assert.equal(rLarge.transport, 'webrtc');
  assert.equal(sha256(rLarge.body), sha256(largeBlob));
  assert.equal(rPost.status, 200);
  assert.equal(rPost.transport, 'webrtc');
  assert.deepEqual(JSON.parse(new TextDecoder().decode(rPost.body)), { sha: sha256(uploadBlob), len: uploadBlob.byteLength });
  assert.equal(clientA.stats().transport, 'webrtc');
  assert.equal(relayedCount, 0, 'direct DataChannel HTTP traffic must bypass the signal relay completely');

  // 2. Bidirectional WebSocket (text + binary) over direct DataChannel (still zero relayed signals!).
  const wsReplies: Array<{ data: string | Uint8Array; binary: boolean }> = [];
  let wsOpen = false;
  const ws = clientA.openWebSocket('/ws', [], {
    onOpen: () => { wsOpen = true; },
    onMessage: msg => { wsReplies.push(msg); },
  });
  for (let i = 0; i < 100 && !wsOpen; i++) await new Promise(r => setTimeout(r, 15));
  assert.equal(wsOpen, true);
  await ws.send('hello-direct');
  await ws.send(Uint8Array.from([9, 8, 7, 6]));
  for (let i = 0; i < 100 && wsReplies.length < 2; i++) await new Promise(r => setTimeout(r, 15));
  assert.equal(wsReplies.length, 2);
  assert.equal(wsReplies.find(m => !m.binary)?.data, 'direct-ws:hello-direct');
  assert.deepEqual([...(wsReplies.find(m => m.binary)?.data as Uint8Array)], [9, 8, 7, 6]);
  await ws.close(1000, 'done');
  assert.equal(relayedCount, 0, 'direct DataChannel WS traffic must also bypass the signal relay');

  // 3. Live revocation must immediately reject Peer B EVEN over an already-open direct DataChannel!
  const beforeRevoke = await clientB.fetch({ method: 'GET', path: '/peer-b-ok' });
  assert.equal(beforeRevoke.status, 200);
  assert.equal(beforeRevoke.transport, 'webrtc');
  await owner.app.removeDevice(peerB.app.publicKeyHex);
  await host.syncAll();
  const afterRevoke = await clientB.fetch({ method: 'GET', path: '/peer-b-revoked' });
  assert.equal(afterRevoke.status, 403, 'revoked peer must get 403 immediately over an open direct DataChannel');

  // 4. Mid-session direct DataChannel drop seamlessly falls back to v: 2 signal relay with zero failed requests.
  linkA.dropDirect();
  const fallbackRes = await clientA.fetch({ method: 'GET', path: '/fallback-check' });
  assert.equal(fallbackRes.status, 200);
  assert.equal(fallbackRes.transport, 'signals');
  assert.equal(new TextDecoder().decode(fallbackRes.body), 'direct-ok:/fallback-check');
  assert.equal(clientA.stats().transport, 'signals');
  assert.ok(relayedCount > 0, 'fallback request must traverse the signal relay');
});

test('Tunnel direct DataChannel: async connecting->open reuses one stream across 10 concurrent requests, and IPC attachNativeSession bridges owner.rtc end-to-end', { timeout: 120_000 }, async t => {
  const { tempDir } = await import('./helpers/temp-dir.ts');
  const { createNativeAttachmentKey, createNativeSessionSupervisor, attachNativeSession } = await import('../../session/native.ts');
  type NativeOwnerSession = import('../../session/native.ts').NativeSessionOwner['session'];

  const httpServer = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`ipc-direct:${req.url}`);
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (httpServer.address() as AddressInfo).port;
  t.after(async () => { await new Promise<void>(r => httpServer.close(() => r())); });

  const host = pageLogHost();
  t.after(() => host.close());

  let relayedCount = 0;
  const serviceObj = host.service as unknown as { relaySignalFrame: (...args: unknown[]) => Promise<unknown> };
  const origRelay = serviceObj.relaySignalFrame.bind(host.service);
  serviceObj.relaySignalFrame = async (...args: unknown[]) => {
    relayedCount++;
    return origRelay(...args);
  };

  const owner = await host.open({ account: 'acct:owner', imports, topics });
  const peerA = await host.open({ account: 'acct:peer-a', imports, topics });
  await host.syncAll();

  const ownerSession = pageClient(owner);
  const peerASession = pageClient(peerA);

  // Wrap linkA so client-side streams start in `readyState === 'connecting'` for 35ms (real WebRTC SCTP behavior)
  // and count how many times `streams.open` is invoked.
  const link = createDirectPeerPair(ownerSession.identity.publicKey, peerASession.identity.publicKey);
  let openCalls = 0;
  const asyncPeersB: TunnelPeers = {
    peers() {
      return link.peersB.peers().map(h => ({
        ...h,
        streams: {
          available: true,
          open(label: string) {
            openCalls++;
            const inner = h.streams!.open(label);
            let state = 'connecting';
            setTimeout(() => { if (inner.readyState === 'open') state = 'open'; }, 35);
            return {
              get label() { return inner.label; },
              get readyState() { return inner.readyState === 'closed' ? 'closed' : state; },
              bufferedAmount: 0,
              signal: inner.signal,
              send: (d: Uint8Array | string) => inner.send(d),
              messages: (s?: AbortSignal) => inner.messages(s),
              close: () => inner.close(),
            };
          },
          onStream: fn => h.streams!.onStream(fn),
        },
      }));
    },
    onPeer: fn => link.peersB.onPeer!(fn),
  };

  // Start a real NativeSessionSupervisor exposing `owner.rtc = link.peersA` and attach over Unix socket IPC!
  const ipcDir = await tempDir(t, 'tendril-rtc-ipc-');
  const token = createNativeAttachmentKey();
  const appId = ownerSession.applicationId ?? 'app:tunnel-ipc-test';
  // Replay already-connected peers synchronously on `onPeer` (matching real `nativePeerHandles`)
  // so this test verifies zero duplicate `onStream` registrations!
  const replayingPeersA: TunnelPeers = {
    peers: () => link.peersA.peers(),
    onPeer(fn) {
      for (const h of link.peersA.peers()) fn({ type: 'connected', peer: h });
      return link.peersA.onPeer!(fn);
    },
  };
  const supervisor = await createNativeSessionSupervisor({
    directory: ipcDir,
    profileId: 'tunnel-ipc-profile',
    bindings: [{ id: 'cli-tunnel', token, policy: { capabilities: ['signals', 'queries', 'commands'] } }],
    openOwner: () => ({
      session: { ...ownerSession, applicationId: appId } as unknown as NativeOwnerSession,
      rtc: replayingPeersA,
      attach: () => () => {},
      close: async () => {},
    }),
  });
  t.after(() => supervisor.close().catch(() => {}));

  const attached = await attachNativeSession({
    directory: ipcDir,
    token,
    applicationId: appId,
    connect: async () => ({ ...ownerSession, applicationId: appId, signal: new AbortController().signal, close: async () => {} }),
  });
  t.after(() => attached.detach().catch(() => {}));
  assert.ok(attached.rtc, 'attachNativeSession must expose proxied rtc handle when owner.rtc is present');

  const server = serveLocalTunnel(ownerSession, {
    port,
    tunnelId: 'ipc-direct',
    peers: attached.rtc,
    announceIntervalMs: 60_000,
  });
  // Let rtc-watch register on the supervisor and replay initial peers across IPC before client opens the stream.
  for (let i = 0; i < 50 && attached.rtc.peers().length === 0; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(attached.rtc.peers().length, 1, 'attached.rtc must see connected peer across IPC');
  const client = createTunnelClient(peerASession, {
    peer: ownerSession.identity.publicKey,
    tunnelId: 'ipc-direct',
    peers: asyncPeersB,
    timeoutMs: 25_000,
  });
  t.after(async () => {
    client.close();
    await server.close();
  });

  // Let initial announce + mesh-join signals settle before zeroing the relay counter.
  for (let stable = 0, last = -1, deadline = Date.now() + 2_500; stable < 3 && Date.now() < deadline;) {
    await new Promise(r => setTimeout(r, 60));
    if (relayedCount === last) stable++;
    else { last = relayedCount; stable = 0; }
  }
  relayedCount = 0;

  // Fire 10 concurrent requests while the direct DataChannel is still `'connecting'`!
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) => client.fetch({ method: 'GET', path: `/item/${i}` })),
  );
  for (let i = 0; i < 10; i++) {
    assert.equal(results[i]!.status, 200);
    assert.equal(results[i]!.transport, 'webrtc', `request ${i} should ride direct IPC-bridged DataChannel`);
    assert.equal(new TextDecoder().decode(results[i]!.body), `ipc-direct:/item/${i}`);
  }
  assert.equal(openCalls, 1, '10 concurrent requests while connecting must reuse 1 DataChannel, never leak 10');
  assert.equal(relayedCount, 0, 'all 10 IPC-bridged direct requests must bypass the signal relay completely');
});
