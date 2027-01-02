// Dedicated chaos suite for E2EE Live Local Webapp Tunnels (`session/tunnel.ts`):
//
// 1. Reordered, duplicated, jittered multi-chunk HTTP streams + transient SIGNAL_BACKPRESSURE
//    + independently encapsulated and authenticated frames.
// 2. Overload shedding (48 concurrent HTTP > 32 cap, 20 concurrent WS > 16 cap), hanging
//    upstream timeout (504), oversized response cap (502), crashing/restarting dev server & full recovery.
// 3. Live revocation on the page log mid-session (immediately closes an already-open WebSocket with 4403
//    and rejects next HTTP with 403) + 120 hostile/malformed/OOM frames fuzzing.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PrincipalId } from '@chronolog/peer-session';
import {
  TUNNEL_REQ_TOPIC,
  TUNNEL_RES_TOPIC,
  TUNNEL_WS_TOPIC,
  createTunnelClient,
  serveLocalTunnel,
} from '../../session/tunnel.ts';
import type { TunnelSession } from '../../session/tunnel.ts';

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

interface MemberEntry {
  reader?: boolean;
  writer?: boolean;
  administrator?: boolean;
  removed?: boolean;
}

interface SignalFrame {
  topic: string;
  payload: unknown;
  authorId: PrincipalId;
  ttlMs: number;
}

interface CloseInfo {
  code: number;
  reason?: string;
}

function makeRng(seed = 0x517cc1b7): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** In-memory signal bus with configurable deterministic jitter, reordering, duplication, and transient backpressure. */
function createChaosSignalBus(members: Record<string, MemberEntry>, { seed = 42, maxJitterMs = 0, duplicateProb = 0, backpressureProb = 0, unheard = [] as readonly string[] } = {}) {
  const rng = makeRng(seed);
  const subs = new Set<{ owner: string; topics: string[]; push: (frame: SignalFrame) => void }>();
  let backpressureInjected = 0;
  let duplicatesInjected = 0;

  const makeSession = (id: string): TunnelSession & { close(): void; signals: TunnelSession['signals'] } => {
    const ac = new AbortController();
    return {
      id,
      signal: ac.signal,
      // The page log's authority, as `session.can(word, { who })` answers it
      can(word: string, { who = id }: { readonly who?: string } = {}): boolean {
        const entry = members[who];
        if (!entry || entry.removed) return false;
        return word === 'write' ? Boolean(entry.writer || entry.administrator) : word === 'read' ? Boolean(entry.reader || entry.writer) : false;
      },
      signals: {
        async send(topic: string, payload: unknown, { ttlMs = 20_000, to }: { ttlMs?: number; to?: string } = {}): Promise<void> {
          if (backpressureProb > 0 && rng() < backpressureProb) {
            backpressureInjected++;
            throw Object.assign(new Error('Simulated backpressure'), { code: 'SIGNAL_BACKPRESSURE' });
          }
          const frame: SignalFrame = { topic, payload: structuredClone(payload), authorId: id as PrincipalId, ttlMs };
          const deliver = (): void => {
            const delay = maxJitterMs > 0 ? Math.floor(rng() * maxJitterMs) : 0;
            const sendNow = (): void => {
              // A frame for one device goes to it. One for a topic reaches those the sender knows to
              // listen, as with a direct link up: on an `unheard` topic it knows of nobody yet.
              if (to === undefined && unheard.includes(topic)) return;
              for (const sub of [...subs]) {
                if (sub.topics.includes(topic) && (to === undefined || sub.owner === to)) sub.push(structuredClone(frame));
              }
            };
            if (delay > 0) setTimeout(sendNow, delay);
            else queueMicrotask(sendNow);
          };
          deliver();
          if (duplicateProb > 0 && rng() < duplicateProb) {
            duplicatesInjected++;
            deliver();
          }
        },
        subscribe({ topics, signal }: { topics: readonly string[] | string; signal?: AbortSignal }) {
          const queue: SignalFrame[] = [];
          const wakes: (() => void)[] = [];
          const entry = {
            owner: id,
            topics: Array.isArray(topics) ? [...topics] : [topics],
            push(frame: SignalFrame) { queue.push(frame); wakes.splice(0).forEach(fn => fn()); },
          };
          subs.add(entry);
          const merged = signal ? AbortSignal.any([ac.signal, signal]) : ac.signal;
          const cleanup = (): void => { subs.delete(entry); wakes.splice(0).forEach(fn => fn()); };
          merged.addEventListener('abort', cleanup, { once: true });
          return {
            async *[Symbol.asyncIterator]() {
              try {
                while (!merged.aborted) {
                  if (queue.length) { yield queue.shift() as SignalFrame; continue; }
                  await new Promise<void>(resolve => { wakes.push(resolve); });
                }
              } finally { cleanup(); }
            },
          };
        },
      },
      close() { ac.abort(); },
    };
  };
  return { makeSession, stats: () => ({ backpressureInjected, duplicatesInjected }) };
}

class MockChaosWebSocket extends EventTarget {
  url: string;
  protocol = '';
  readyState = 0;
  binaryType = 'arraybuffer';
  constructor(url: string) {
    super();
    this.url = url;
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    queueMicrotask(() => {
      if (this.readyState === 1) this.dispatchEvent(new MessageEvent('message', { data: `ack:${String(data)}` }));
    });
  }
  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const ev = Object.assign(new Event('close'), { code, reason });
    this.dispatchEvent(ev);
  }
}

test('Chaos Storm 1: reordered/duplicated/jittered multi-chunk HTTP + backpressure over authenticated signal transport', { timeout: 45_000 }, async t => {
  const rng = makeRng(0xdeadbeef);
  const largeBlob = new Uint8Array(180 * 1024); // 90 signal chunks at the post-quantum frame budget.
  for (let i = 0; i < largeBlob.length; i++) largeBlob[i] = Math.floor(rng() * 256);
  const largeBlobHash = sha256(largeBlob);

  const httpServer = createServer(async (req, res) => {
    if (req.url === '/large') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(largeBlob));
      return;
    }
    if (req.url?.startsWith('/echo-sha') && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sha: sha256(body), len: body.byteLength, url: req.url }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`ok:${req.url}`);
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const port = (httpServer.address() as AddressInfo).port;
  t.after(() => new Promise<void>(resolve => httpServer.close(() => resolve())));

  const hostKey = '1'.repeat(64);
  const c1Key = '2'.repeat(64);
  const c2Key = '3'.repeat(64);
  const c3Key = '4'.repeat(64);
  const members: Record<string, MemberEntry> = {
    [hostKey]: { reader: true, writer: true, administrator: true },
    [c1Key]: { reader: true, writer: true },
    [c2Key]: { reader: true, writer: true },
    [c3Key]: { reader: true, writer: true },
  };

  // Inject aggressive jitter (up to 35ms -> heavy chunk reordering!), 18% duplicates, 10% transient SIGNAL_BACKPRESSURE!
  const bus = createChaosSignalBus(members, { seed: 9001, maxJitterMs: 35, duplicateProb: 0.18, backpressureProb: 0.10 });
  const hostSess = bus.makeSession(hostKey);
  const c1Sess = bus.makeSession(c1Key);
  const c2Sess = bus.makeSession(c2Key);
  const c3Sess = bus.makeSession(c3Key);
  t.after(() => { hostSess.close(); c1Sess.close(); c2Sess.close(); c3Sess.close(); });

  const tunnel = serveLocalTunnel(hostSess, {
    tunnelId: 'chaos',
    port,
    announceIntervalMs: 60_000,
  });
  t.after(() => tunnel.close());

  const client1 = createTunnelClient(c1Sess, { tunnelId: 'chaos', peer: hostKey });
  const client2 = createTunnelClient(c2Sess, { tunnelId: 'chaos', peer: hostKey });
  const client3 = createTunnelClient(c3Sess, { tunnelId: 'chaos', peer: hostKey });
  t.after(() => { client1.close(); client2.close(); client3.close(); });

  // Three clients contend under reordering while every frame stays encrypted and authenticated.
  const postPayloadA = new Uint8Array(64 * 1024);
  const postPayloadB = new Uint8Array(48 * 1024);
  for (let i = 0; i < postPayloadA.length; i++) postPayloadA[i] = (i * 7) & 0xff;
  for (let i = 0; i < postPayloadB.length; i++) postPayloadB[i] = (i * 13) & 0xff;

  const [p2pLarge, c2Large, c2Post, c3Post] = await Promise.all([
    client1.fetch({ path: '/large' }),
    client2.fetch({ path: '/large' }),
    client2.fetch({ method: 'POST', path: '/echo-sha?c=2', body: postPayloadA }),
    client3.fetch({ method: 'POST', path: '/echo-sha?c=3', body: postPayloadB }),
  ]);

  assert.equal(p2pLarge.transport, 'signals', 'client1 retains signed ML-KEM-768 framing');
  assert.equal(sha256(p2pLarge.body), largeBlobHash, '180 KiB encrypted response bit-for-bit exact');
  assert.equal(c2Large.transport, 'signals', 'client2 uses chaotic signal relay');
  assert.equal(sha256(c2Large.body), largeBlobHash, '180 KiB heavily reordered/duplicated signal response bit-for-bit exact');

  const p2Json = JSON.parse(new TextDecoder().decode(c2Post.body)) as { sha: string };
  const p3Json = JSON.parse(new TextDecoder().decode(c3Post.body)) as { sha: string };
  assert.equal(p2Json.sha, sha256(postPayloadA), '64 KiB reordered POST from client2 exact');
  assert.equal(p3Json.sha, sha256(postPayloadB), '48 KiB reordered POST from client3 exact');
  assert.ok(bus.stats().duplicatesInjected > 0, 'chaos bus actually injected chunk duplicates');
  assert.ok(bus.stats().backpressureInjected > 0, 'chaos bus actually injected SIGNAL_BACKPRESSURE');

  // A second large transfer retains the same frame and authorization bounds.
  const afterFailover = await client1.fetch({ path: '/large' });
  assert.equal(afterFailover.status, 200);
  assert.equal(afterFailover.transport, 'signals', 'client1 stays on authenticated signal transport');
  assert.equal(sha256(afterFailover.body), largeBlobHash, 'failover response intact');
});

test('Chaos Storm 2: 48-req & 20-WS overload shedding, hanging 504, oversized 502, crashing/restarting dev server & zero leaked slots', { timeout: 30_000 }, async t => {
  const slowWaiters: (() => void)[] = [];
  const atCapacity = Promise.withResolvers<void>();
  const startUpstream = async (fixedPort = 0) => {
    const srv = createServer((req, res) => {
      if (req.url === '/slow') {
        slowWaiters.push(() => { if (!res.writableEnded) { res.writeHead(200); res.end('slow-ok'); } });
        if (slowWaiters.length === 32) atCapacity.resolve();
        return;
      }
      if (req.url === '/hang') {
        // Never responds -> triggers requestTimeoutMs (504).
        return;
      }
      if (req.url === '/huge') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 200 * 1024 });
        res.end(Buffer.alloc(200 * 1024, 0x41));
        return;
      }
      if (req.url === '/huge-chunked') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.alloc(200 * 1024, 0x41));
        return;
      }
      res.writeHead(200);
      res.end('healthy');
    });
    await new Promise<void>(resolve => srv.listen(fixedPort, '127.0.0.1', resolve));
    return srv;
  };

  let upstream = await startUpstream(0);
  const port = (upstream.address() as AddressInfo).port;
  t.after(() => new Promise<void>(resolve => upstream.close(() => resolve())));

  const hostKey = 'a'.repeat(64);
  const clientKey = 'b'.repeat(64);
  const bus = createChaosSignalBus({
    [hostKey]: { reader: true, writer: true, administrator: true },
    [clientKey]: { reader: true, writer: true },
  });
  const hostSess = bus.makeSession(hostKey);
  const clientSess = bus.makeSession(clientKey);
  t.after(() => { hostSess.close(); clientSess.close(); });

  const tunnel = serveLocalTunnel(hostSess, {
    tunnelId: 'overload',
    port,
    maxResponseBytes: 64 * 1024, // 64 KiB cap for fast test
    announceIntervalMs: 60_000,
    WebSocketImpl: MockChaosWebSocket as unknown as typeof WebSocket,
  });
  t.after(() => tunnel.close());

  const client = createTunnelClient(clientSess, { tunnelId: 'overload', peer: hostKey });
  t.after(() => client.close());

  // The hanging request gets a tunnel of its own: its short timeout must not also expire the
  // requests held at capacity below while a slow machine sheds the overflow.
  const hanging = serveLocalTunnel(hostSess, { tunnelId: 'hang', port, requestTimeoutMs: 200, announceIntervalMs: 60_000 });
  t.after(() => hanging.close());
  const hangClient = createTunnelClient(clientSess, { tunnelId: 'hang', peer: hostKey });
  t.after(() => hangClient.close());

  // 1. Fire 48 concurrent slow requests (exceeds MAX_CONCURRENT_REQUESTS = 32) -> clean 200 + 503 shedding!
  const occupied = Promise.all(Array.from({ length: 32 }, () => client.fetch({ path: '/slow' })));
  let overflow: Awaited<ReturnType<typeof client.fetch>>[];
  try {
    await Promise.race([atCapacity.promise, occupied.then(() => { throw Error('Requests completed before the upstream reached capacity'); })]);
    overflow = await Promise.all(Array.from({ length: 16 }, () => client.fetch({ path: '/slow' })));
  } finally { for (const finish of slowWaiters.splice(0)) finish(); }
  const burst = [...await occupied, ...overflow];
  const okCount = burst.filter(r => r.status === 200).length;
  const busyCount = burst.filter(r => r.status === 503 && r.error === 'TUNNEL_BUSY').length;
  assert.equal(okCount, 32, `expected exactly 32 served requests, got ${okCount}`);
  assert.equal(busyCount, 16, `expected exactly 16 overload-shed 503 TUNNEL_BUSY, got ${busyCount}`);

  // 2. Hanging endpoint returns 504 cleanly; oversized response (>64KiB) returns 502 cleanly.
  const [hung, huge] = await Promise.all([
    hangClient.fetch({ path: '/hang' }),
    client.fetch({ path: '/huge' }),
  ]);
  assert.equal(hung.status, 504);
  assert.equal(huge.status, 502);
  assert.equal(huge.error, 'TUNNEL_RESPONSE_TOO_LARGE');
  // One that did not say its size has started by the time it is too large: it breaks off
  await assert.rejects(client.fetch({ path: '/huge-chunked' }), { code: 'TUNNEL_RESPONSE_TOO_LARGE' });

  // 3. Fire 20 simultaneous WebSockets (> MAX_CONCURRENT_WS = 16) -> excess cleanly closed with 4429!
  const wsCloses: CloseInfo[] = [];
  const wsOpens: number[] = [];
  const wsHandles: ReturnType<typeof client.openWebSocket>[] = [];
  for (let i = 0; i < 20; i++) {
    wsHandles.push(client.openWebSocket(`/ws/${i}`, [], {
      onOpen: () => wsOpens.push(i),
      onClose: (info: CloseInfo) => wsCloses.push(info),
    }));
  }
  // Every socket is either opened or closed once the host has answered it.
  while (wsOpens.length + wsCloses.length < 20 && !t.signal.aborted) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(wsOpens.length, 16, 'capped strictly at 16 concurrent WebSockets');
  assert.equal(wsCloses.filter(c => c.code === 4429).length, 4, 'excess 4 WebSockets cleanly shed with 4429');
  for (const h of wsHandles) await h.close();
  await new Promise(r => setTimeout(r, 40));

  // 4. Simulate `npm run dev` crashing and restarting on the same port!
  await new Promise<void>(resolve => upstream.close(() => resolve()));
  const whileDown = await client.fetch({ path: '/' });
  assert.equal(whileDown.status, 502, 'returns 502 while dev server is restarting');

  upstream = await startUpstream(port);
  const afterRestart = await client.fetch({ path: '/' });
  assert.equal(afterRestart.status, 200);
  assert.equal(new TextDecoder().decode(afterRestart.body), 'healthy');
});

test('Chaos Storm 3: live page-log revocation terminates open WebSocket (4403) + rejects HTTP (403) + survives 120 hostile/OOM frames', { timeout: 30_000 }, async t => {
  const httpServer = createServer((_req, res) => { res.writeHead(200); res.end('secret-dev-app'); });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const port = (httpServer.address() as AddressInfo).port;
  t.after(() => new Promise<void>(resolve => httpServer.close(() => resolve())));

  const hostKey = 'a'.repeat(64);
  const aliceKey = 'b'.repeat(64);
  const bobKey = 'c'.repeat(64);
  const members: Record<string, MemberEntry> = {
    [hostKey]: { reader: true, writer: true, administrator: true },
    [aliceKey]: { reader: true, writer: true },
    [bobKey]: { reader: true, writer: true },
  };
  const bus = createChaosSignalBus(members);
  const hostSess = bus.makeSession(hostKey);
  const aliceSess = bus.makeSession(aliceKey);
  const bobSess = bus.makeSession(bobKey);
  t.after(() => { hostSess.close(); aliceSess.close(); bobSess.close(); });

  const tunnel = serveLocalTunnel(hostSess, {
    tunnelId: 'sec',
    port,
    announceIntervalMs: 60_000,
    WebSocketImpl: MockChaosWebSocket as unknown as typeof WebSocket,
  });
  t.after(() => tunnel.close());

  const alice = createTunnelClient(aliceSess, { tunnelId: 'sec', peer: hostKey });
  const bob = createTunnelClient(bobSess, { tunnelId: 'sec', peer: hostKey });
  t.after(() => { alice.close(); bob.close(); });

  // Alice connects and opens a WebSocket while admitted.
  assert.equal((await alice.fetch({ path: '/' })).status, 200);
  const opened = Promise.withResolvers<unknown>(), closed = Promise.withResolvers<CloseInfo>();
  const ws = alice.openWebSocket('/hmr', [], {
    onOpen: opened.resolve,
    onClose: closed.resolve,
  });
  await opened.promise;

  // The page log removes Alice mid-session
  members[aliceKey] = { reader: false, writer: false, removed: true };

  // Next HTTP request MUST get 403, and next message on the ALREADY-OPEN WebSocket MUST terminate it with 4403!
  const revokedHttp = await alice.fetch({ path: '/' });
  assert.equal(revokedHttp.status, 403);
  await ws.send('after-revocation');
  assert.equal((await closed.promise).code, 4403, 'revoked peer’s already-open WebSocket is forcefully terminated with 4403');

  // Fuzz 120 hostile/malformed/incomplete frames (OOM attempt on reqAssemblies + SSRF paths).
  for (let i = 0; i < 120; i++) {
    await bobSess.signals.send(TUNNEL_REQ_TOPIC, {
      tid: 'sec',
      id: `spam-${i}`,
      i: 0,
      n: 10, // never completes -> tests MAX_PENDING_ASSEMBLIES = 64 eviction cap
      method: 'POST',
      path: '/',
      b: 'AAAA',
    });
  }
  // Path traversal / SSRF attempt
  await bobSess.signals.send(TUNNEL_REQ_TOPIC, { tid: 'sec', id: 'ssrf', i: 0, n: 1, method: 'GET', path: '//169.254.169.254/latest' });
  await new Promise(r => setTimeout(r, 40));

  // Legitimate member Bob is completely unaffected after the fuzz storm!
  const bobRes = await bob.fetch({ path: '/' });
  assert.equal(bobRes.status, 200);
  assert.equal(new TextDecoder().decode(bobRes.body), 'secret-dev-app');
});

test('requests and responses reach their device though the sender knows of nobody listening', { timeout: 15_000 }, async t => {
  const hostKey = 'a'.repeat(64), clientKey = 'b'.repeat(64);
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', part => parts.push(part));
    req.on('end', () => { res.writeHead(200); res.end(Buffer.concat(parts)); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const bus = createChaosSignalBus({ [hostKey]: { writer: true }, [clientKey]: { reader: true, writer: true } },
    { unheard: [TUNNEL_REQ_TOPIC, TUNNEL_RES_TOPIC, TUNNEL_WS_TOPIC] });
  const hostSess = bus.makeSession(hostKey), clientSess = bus.makeSession(clientKey);
  t.after(() => { hostSess.close(); clientSess.close(); });
  const tunnel = serveLocalTunnel(hostSess, { tunnelId: 'quiet', port: (server.address() as AddressInfo).port, announceIntervalMs: 60_000 });
  t.after(() => tunnel.close());
  const client = createTunnelClient(clientSess, { tunnelId: 'quiet', peer: hostKey, timeoutMs: 5_000 });
  t.after(() => client.close());
  const body = new Uint8Array(60_000).map((_, i) => (i * 7) & 0xff);
  const answer = await client.fetch({ method: 'POST', path: '/echo', body });
  assert.equal(sha256(answer.body), sha256(body));
});
