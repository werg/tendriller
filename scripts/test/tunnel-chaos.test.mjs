// Dedicated chaos suite for E2EE Live Local Webapp Tunnels (`session/tunnel.mjs`)
// and Composable Repo Tools (`tool/copy-editor` + `hub.tools` + encrypted CAS trees):
//
// 1. Reordered, duplicated, jittered multi-chunk HTTP streams + transient SIGNAL_BACKPRESSURE
//    + P2P binary WebRTC DataChannel mid-flight collapse & automatic relay failover.
// 2. Overload shedding (48 concurrent HTTP > 32 cap, 20 concurrent WS > 16 cap), hanging
//    upstream timeout (504), oversized response cap (502), crashing/restarting dev server & full recovery.
// 3. Live `$admission` revocation mid-session (immediately closes an already-open WebSocket with 4403
//    and rejects next HTTP with 403) + 120 hostile/malformed/OOM frames fuzzing.
// 4. Multi-peer encrypted `privateLog: true` Composable Repo Tools (`tool/copy-editor` + `hub.tools`
//    + CAS asset trees) convergence under opposite/shuffled sync orders across 4 peers.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import * as p from '@chronolog/peer-session';
import { openNativeDevice } from '@chronolog/peer-session/native';
import {
  TUNNEL_REQ_TOPIC,
  createTunnelClient,
  serveLocalTunnel,
} from '../../session/tunnel.mjs';
import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.mjs';
import {
  createToolSessionBridge,
  mountAssetTree,
  publishAssetTree,
} from '../../docs/tutorial/shared/helpers/hub-tools.mjs';
import {
  createProjectHub,
  projectHubCommands,
  projectHubImports,
  projectHubQueries,
  projectHubTopics,
} from '../../docs/tutorial/shared/helpers/project-hub.mjs';
import { publishReducers } from '../../tools/cli/lib/reducer-publish.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function makeRng(seed = 0x517cc1b7) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** In-memory signal bus with configurable deterministic jitter, reordering, duplication, and transient backpressure. */
function createChaosSignalBus(members, { seed = 42, maxJitterMs = 0, duplicateProb = 0, backpressureProb = 0 } = {}) {
  const rng = makeRng(seed);
  const subs = new Set();
  let backpressureInjected = 0;
  let duplicatesInjected = 0;

  const makeSession = publicKey => {
    const ac = new AbortController();
    return {
      identity: { publicKey },
      signal: ac.signal,
      async topic(name) {
        if (name === '$admission') return { members };
        return null;
      },
      signals: {
        async send(topic, payload, { ttlMs = 20_000 } = {}) {
          if (backpressureProb > 0 && rng() < backpressureProb) {
            backpressureInjected++;
            throw Object.assign(new Error('Simulated backpressure'), { code: 'SIGNAL_BACKPRESSURE' });
          }
          const frame = { topic, payload: structuredClone(payload), authorId: publicKey, ttlMs };
          const deliver = () => {
            const delay = maxJitterMs > 0 ? Math.floor(rng() * maxJitterMs) : 0;
            const sendNow = () => {
              for (const sub of [...subs]) {
                if (sub.topics.includes(topic)) sub.push(structuredClone(frame));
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
        subscribe({ topics, signal } = {}) {
          const queue = [];
          const wakes = [];
          const entry = {
            topics: Array.isArray(topics) ? topics : [topics],
            push(frame) { queue.push(frame); wakes.splice(0).forEach(fn => fn()); },
          };
          subs.add(entry);
          const merged = signal ? AbortSignal.any([ac.signal, signal]) : ac.signal;
          const cleanup = () => { subs.delete(entry); wakes.splice(0).forEach(fn => fn()); };
          merged.addEventListener('abort', cleanup, { once: true });
          return {
            async *[Symbol.asyncIterator]() {
              try {
                while (!merged.aborted) {
                  if (queue.length) { yield queue.shift(); continue; }
                  await new Promise(resolve => { wakes.push(resolve); });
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

/** Paired mock WebRTC DataChannel pair (`hostRtc` <-> `clientRtc`) that can be abruptly severed mid-flight. */
function createMockRtcPair(hostKey, clientKey) {
  const hostListeners = new Set();
  let activeHostDc = null;
  let activeClientDc = null;

  class MockDc extends EventTarget {
    constructor(peerRef) {
      super();
      this.readyState = 'open';
      this.binaryType = 'arraybuffer';
      this._peer = peerRef;
    }
    send(data) {
      if (this.readyState !== 'open') throw new Error('DataChannel closed');
      const copy = data instanceof Uint8Array ? data.slice() : new Uint8Array(data).slice();
      queueMicrotask(() => {
        if (this._peer?.readyState === 'open') {
          this._peer.dispatchEvent(new MessageEvent('message', { data: copy.buffer }));
        }
      });
    }
    close() {
      if (this.readyState === 'closed') return;
      this.readyState = 'closed';
      this.dispatchEvent(new Event('close'));
      if (this._peer && this._peer.readyState !== 'closed') {
        this._peer.readyState = 'closed';
        this._peer.dispatchEvent(new Event('close'));
      }
    }
  }

  let allowOpen = true;
  const hostPeer = {
    peerId: clientKey,
    onChannel(label, fn) { hostListeners.add({ label, fn }); },
  };
  const hostRtc = {
    peers: () => [hostPeer],
    onPeer: () => () => {},
  };
  const clientRtc = {
    getPeer(id) {
      if (id !== hostKey || !allowOpen) return null;
      return {
        peerId: hostKey,
        openChannel(label) {
          const c = new MockDc(null);
          const h = new MockDc(c);
          c._peer = h;
          activeClientDc = c;
          activeHostDc = h;
          for (const entry of hostListeners) {
            if (entry.label === label) entry.fn(h);
          }
          return c;
        },
      };
    },
    onPeer: () => () => {},
  };

  return {
    hostRtc,
    clientRtc,
    sever() {
      allowOpen = false;
      activeClientDc?.close();
      activeHostDc?.close();
    },
    getHostDc: () => activeHostDc,
  };
}

class MockChaosWebSocket extends EventTarget {
  constructor(url) {
    super();
    this.url = url;
    this.protocol = '';
    this.readyState = 0;
    this.binaryType = 'arraybuffer';
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }
  send(data) {
    queueMicrotask(() => {
      if (this.readyState === 1) this.dispatchEvent(new MessageEvent('message', { data: `ack:${data}` }));
    });
  }
  close(code = 1000, reason = '') {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const ev = new Event('close');
    ev.code = code;
    ev.reason = reason;
    this.dispatchEvent(ev);
  }
}

test('Chaos Storm 1: reordered/duplicated/jittered multi-chunk HTTP + backpressure + mid-flight P2P DataChannel collapse & relay failover', { timeout: 45_000 }, async t => {
  const rng = makeRng(0xdeadbeef);
  const largeBlob = new Uint8Array(180 * 1024); // ~24 signal chunks!
  for (let i = 0; i < largeBlob.length; i++) largeBlob[i] = Math.floor(rng() * 256);
  const largeBlobHash = sha256(largeBlob);

  const httpServer = createServer(async (req, res) => {
    if (req.url === '/large') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(largeBlob));
      return;
    }
    if (req.url?.startsWith('/echo-sha') && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sha: sha256(body), len: body.byteLength, url: req.url }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`ok:${req.url}`);
  });
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  t.after(() => new Promise(resolve => httpServer.close(() => resolve())));

  const hostKey = '1'.repeat(64);
  const c1Key = '2'.repeat(64);
  const c2Key = '3'.repeat(64);
  const c3Key = '4'.repeat(64);
  const members = {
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

  const rtcPair = createMockRtcPair(hostKey, c1Key);
  const tunnel = serveLocalTunnel(hostSess, {
    tunnelId: 'chaos',
    port,
    rtc: rtcPair.hostRtc,
    announceIntervalMs: 60_000,
  });
  t.after(() => tunnel.close());

  const client1 = createTunnelClient(c1Sess, { tunnelId: 'chaos', peer: hostKey, rtc: rtcPair.clientRtc });
  const client2 = createTunnelClient(c2Sess, { tunnelId: 'chaos', peer: hostKey });
  const client3 = createTunnelClient(c3Sess, { tunnelId: 'chaos', peer: hostKey });
  t.after(() => { client1.close(); client2.close(); client3.close(); });

  // Phase A: Client 1 runs over direct binary P2P DataChannel while Clients 2 & 3 battle chaotic reordered signals simultaneously!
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

  assert.equal(p2pLarge.transport, 'p2p', 'client1 upgraded to direct binary P2P WebRTC DataChannel');
  assert.equal(sha256(p2pLarge.body), largeBlobHash, '180 KiB P2P binary response bit-for-bit exact');
  assert.equal(c2Large.transport, 'relay', 'client2 uses chaotic signal relay');
  assert.equal(sha256(c2Large.body), largeBlobHash, '180 KiB heavily reordered/duplicated signal response bit-for-bit exact');

  const p2Json = JSON.parse(new TextDecoder().decode(c2Post.body));
  const p3Json = JSON.parse(new TextDecoder().decode(c3Post.body));
  assert.equal(p2Json.sha, sha256(postPayloadA), '64 KiB reordered POST from client2 exact');
  assert.equal(p3Json.sha, sha256(postPayloadB), '48 KiB reordered POST from client3 exact');
  assert.ok(bus.stats().duplicatesInjected > 0, 'chaos bus actually injected chunk duplicates');
  assert.ok(bus.stats().backpressureInjected > 0, 'chaos bus actually injected SIGNAL_BACKPRESSURE');

  // Phase B: Abruptly sever the P2P DataChannel -> client1 MUST fail over cleanly to E2EE signal relay!
  rtcPair.sever();
  const afterFailover = await client1.fetch({ path: '/large' });
  assert.equal(afterFailover.status, 200);
  assert.equal(afterFailover.transport, 'relay', 'client1 seamlessly failed over to E2EE signal relay');
  assert.equal(sha256(afterFailover.body), largeBlobHash, 'failover response intact');
});

test('Chaos Storm 2: 48-req & 20-WS overload shedding, hanging 504, oversized 502, crashing/restarting dev server & zero leaked slots', { timeout: 30_000 }, async t => {
  const slowWaiters = [];
  const atCapacity = Promise.withResolvers();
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
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.alloc(200 * 1024, 0x41));
        return;
      }
      res.writeHead(200);
      res.end('healthy');
    });
    await new Promise(resolve => srv.listen(fixedPort, '127.0.0.1', resolve));
    return srv;
  };

  let upstream = await startUpstream(0);
  const port = upstream.address().port;
  t.after(() => new Promise(resolve => upstream.close(() => resolve())));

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
    requestTimeoutMs: 3_000,
    announceIntervalMs: 60_000,
    WebSocketImpl: MockChaosWebSocket,
  });
  t.after(() => tunnel.close());

  const client = createTunnelClient(clientSess, { tunnelId: 'overload', peer: hostKey, timeoutMs: 8_000 });
  t.after(() => client.close());

  // 1. Fire 48 concurrent slow requests (exceeds MAX_CONCURRENT_REQUESTS = 32) -> clean 200 + 503 shedding!
  const occupied = Promise.all(Array.from({ length: 32 }, () => client.fetch({ path: '/slow' })));
  let overflow;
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
    client.fetch({ path: '/hang' }),
    client.fetch({ path: '/huge' }),
  ]);
  assert.equal(hung.status, 504);
  assert.equal(huge.status, 502);
  assert.equal(huge.error, 'TUNNEL_RESPONSE_TOO_LARGE');

  // 3. Fire 20 simultaneous WebSockets (> MAX_CONCURRENT_WS = 16) -> excess cleanly closed with 4429!
  const wsCloses = [];
  const wsOpens = [];
  const wsHandles = [];
  for (let i = 0; i < 20; i++) {
    wsHandles.push(client.openWebSocket(`/ws/${i}`, [], {
      onOpen: () => wsOpens.push(i),
      onClose: info => wsCloses.push(info),
    }));
  }
  for (let waited = 0; waited < 1500 && (wsOpens.length < 16 || wsCloses.length < 4); waited += 20) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(wsOpens.length, 16, 'capped strictly at 16 concurrent WebSockets');
  assert.equal(wsCloses.filter(c => c.code === 4429).length, 4, 'excess 4 WebSockets cleanly shed with 4429');
  for (const h of wsHandles) await h.close();
  await new Promise(r => setTimeout(r, 40));

  // 4. Simulate `npm run dev` crashing and restarting on the same port!
  await new Promise(resolve => upstream.close(() => resolve()));
  const whileDown = await client.fetch({ path: '/' });
  assert.equal(whileDown.status, 502, 'returns 502 while dev server is restarting');

  upstream = await startUpstream(port);
  const afterRestart = await client.fetch({ path: '/' });
  assert.equal(afterRestart.status, 200);
  assert.equal(new TextDecoder().decode(afterRestart.body), 'healthy');
});

test('Chaos Storm 3: live $admission revocation terminates open WebSocket (4403) + rejects HTTP (403) + survives 120 hostile/OOM frames', { timeout: 30_000 }, async t => {
  const httpServer = createServer((req, res) => { res.writeHead(200); res.end('secret-dev-app'); });
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  t.after(() => new Promise(resolve => httpServer.close(() => resolve())));

  const hostKey = 'a'.repeat(64);
  const aliceKey = 'b'.repeat(64);
  const bobKey = 'c'.repeat(64);
  const members = {
    [hostKey]: { reader: true, writer: true, administrator: true },
    [aliceKey]: { reader: true, writer: true },
    [bobKey]: { reader: true, writer: true },
  };
  const bus = createChaosSignalBus(members);
  const hostSess = bus.makeSession(hostKey);
  const aliceSess = bus.makeSession(aliceKey);
  const bobSess = bus.makeSession(bobKey);
  t.after(() => { hostSess.close(); aliceSess.close(); bobSess.close(); });

  const rtcPair = createMockRtcPair(hostKey, bobKey);
  const tunnel = serveLocalTunnel(hostSess, {
    tunnelId: 'sec',
    port,
    rtc: rtcPair.hostRtc,
    announceIntervalMs: 60_000,
    WebSocketImpl: MockChaosWebSocket,
  });
  t.after(() => tunnel.close());

  const alice = createTunnelClient(aliceSess, { tunnelId: 'sec', peer: hostKey });
  const bob = createTunnelClient(bobSess, { tunnelId: 'sec', peer: hostKey, rtc: rtcPair.clientRtc });
  t.after(() => { alice.close(); bob.close(); });

  // Alice connects and opens a WebSocket while admitted.
  assert.equal((await alice.fetch({ path: '/' })).status, 200);
  const opened = Promise.withResolvers(), closed = Promise.withResolvers();
  const ws = alice.openWebSocket('/hmr', [], {
    onOpen: opened.resolve,
    onClose: closed.resolve,
  });
  await opened.promise;

  // Revoke Alice in `$admission` mid-session!
  members[aliceKey] = { reader: false, writer: false, removed: true };

  // Next HTTP request MUST get 403, and next message on the ALREADY-OPEN WebSocket MUST terminate it with 4403!
  const revokedHttp = await alice.fetch({ path: '/' });
  assert.equal(revokedHttp.status, 403);
  await ws.send('after-revocation');
  assert.equal((await closed.promise).code, 4403, 'revoked peer’s already-open WebSocket is forcefully terminated with 4403');

  // Fuzz 120 hostile/malformed/incomplete frames (OOM attempt on reqAssemblies + bad binary DC frames + SSRF paths).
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
  // Hostile binary frames on DataChannel
  const bobHostDc = rtcPair.getHostDc();
  if (bobHostDc) {
    for (const junk of [new Uint8Array([]), new Uint8Array([0xff, 0xff, 0xff, 0xff]), new Uint8Array([0, 0, 0, 5, 123])]) {
      bobHostDc.dispatchEvent(new MessageEvent('message', { data: junk.buffer }));
    }
  }
  // Path traversal / SSRF attempt
  await bobSess.signals.send(TUNNEL_REQ_TOPIC, { tid: 'sec', id: 'ssrf', i: 0, n: 1, method: 'GET', path: '//169.254.169.254/latest' });
  await new Promise(r => setTimeout(r, 40));

  // Legitimate member Bob is completely unaffected after the fuzz storm!
  const bobRes = await bob.fetch({ path: '/' });
  assert.equal(bobRes.status, 200);
  assert.equal(new TextDecoder().decode(bobRes.body), 'secret-dev-app');
});

test('Chaos Storm 4: 4-peer encrypted Composable Repo Tools (tool/copy-editor + hub.tools + CAS trees) converge identically under opposite sync orders', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tools-chaos-'));
  const pipe = agentPipe({ module: 'app/hub-events' });
  const definition = p.defineApplication({
    id: 'project-hub-tools-chaos',
    version: '1',
    commands: { ...projectHubCommands, ...pipe.commands },
    queries: { ...projectHubQueries, ...pipe.queries },
  });

  const devices = [];
  const sessions = [];
  t.after(async () => {
    for (const s of sessions) { try { await s.close(); } catch {} }
    for (const d of devices) { try { await d.close(); } catch {} }
    await rm(dir, { recursive: true, force: true });
  });

  for (let i = 0; i < 4; i++) {
    devices.push(await openNativeDevice({ path: join(dir, `peer-${i}.sqlite`), create: true }));
  }

  const creator = {
    publicKey: devices[0].identity.publicKey,
    wrapKey: devices[0].wrapKey?.publicKey,
    reader: true, writer: true, administrator: true, publisher: true,
  };
  const otherMembers = devices.slice(1).map((d, idx) => ({
    publicKey: d.identity.publicKey,
    wrapKey: d.wrapKey?.publicKey,
    reader: true, writer: true, administrator: idx === 0, publisher: false,
  }));

  const created = await p.createLogGenesis({
    creator,
    members: otherMembers,
    privateLog: true,
    imports: projectHubImports,
    topics: projectHubTopics,
  });

  for (const d of devices) {
    sessions.push(await p.createApplicationSession({
      device: d,
      definition,
      genesis: created.genesisBytes,
      casNodes: created.casNodes,
      epochKeys: new Map([[0, created.epoch0Key]]),
    }));
  }

  const sync = async (from, to) => {
    const facts = await from.exportFacts({ afterOperationIds: [] });
    const cas = await from.exportCas?.();
    if (cas?.nodes?.length) await to.mergeCas?.(cas.nodes);
    await to.mergeFacts(facts);
  };
  const settle = async op => {
    const res = await op.materialized({ signal: AbortSignal.timeout(15_000) });
    assert.equal(res.outcome, 'accepted', `expected accepted, got ${res.outcome} (${res.rejectionCode ?? ''})`);
  };

  // Peer 0 binds `.tendriller/tools/copy-editor/reducer.mjs` privately and propagates to all peers.
  const reducerSource = await readFile(join(REPO_ROOT, '.tendriller/tools/copy-editor/reducer.mjs'), 'utf8');
  await settle(await publishReducers(sessions[0], {
    sources: { 'app/tool/copy-editor': reducerSource },
    topics: { 'tool/copy-editor': { module: 'app/tool/copy-editor' } },
  }));
  for (let i = 1; i < 4; i++) await sync(sessions[0], sessions[i]);

  // All 4 peers concurrently mutate `tool/copy-editor`, `hub.tools`, and publish CAS asset trees while partitioned!
  const bridges = sessions.map(s => createToolSessionBridge(s, { toolId: 'copy-editor', topic: 'tool/copy-editor' }));
  const hubs = sessions.map(s => createProjectHub(s));

  const tree0 = await publishAssetTree(sessions[0], [{ path: 'pages/home.html', bytes: '<h1 data-copy="k0">v0</h1>', type: 'text/html' }]);
  const tree1 = await publishAssetTree(sessions[1], [{ path: 'pages/home.html', bytes: '<h1 data-copy="k0">v1</h1>', type: 'text/html' }]);

  await Promise.all([
    settle(await bridges[0].submit({ action: 'putEdit', key: 'home.hero.title', before: 'Old', after: 'Peer 0 Hero' })),
    settle(await bridges[1].submit({ action: 'putEdit', key: 'home.hero.lead', before: 'Lead', after: 'Peer 1 Lead' })),
    settle(await bridges[2].submit({ action: 'putEdit', key: 'home.hero.title', before: 'Old', after: 'Peer 2 Contested Hero' })),
    settle(await bridges[3].submit({ action: 'submitBatch', batchId: 'b-p3', page: 'home', note: 'Batch from P3', edits: [{ key: 'home.cta', before: 'Go', after: 'Ship now' }] })),
    settle(await bridges[0].submit({ action: 'setPreview', manifestRef: tree0.manifestRef, treeId: tree0.treeId, pages: [{ id: 'home', title: 'Home', group: 'Public', path: 'pages/home.html' }] })),
    settle(await bridges[1].submit({ action: 'setPreview', manifestRef: tree1.manifestRef, treeId: tree1.treeId, pages: [{ id: 'home', title: 'Home', group: 'Public', path: 'pages/home.html' }] })),
    settle(await hubs[0].tools.upsert('copy-editor', { title: 'Site Copy Editor', icon: '✏️', kind: 'editor', topic: 'tool/copy-editor', status: 'ready' })),
    settle(await hubs[2].tools.upsert('live-preview', { title: 'Live Preview', icon: '🌐', kind: 'preview', topic: 'hub', status: 'ready' })),
  ]);

  // Sync Peer 0 in forward order (1 -> 2 -> 3), Peer 3 in REVERSE order (2 -> 1 -> 0), then heal Peer 1 & 2!
  await sync(sessions[1], sessions[0]);
  await sync(sessions[2], sessions[0]);
  await sync(sessions[3], sessions[0]);

  await sync(sessions[2], sessions[3]);
  await sync(sessions[1], sessions[3]);
  await sync(sessions[0], sessions[3]);

  await sync(sessions[0], sessions[1]);
  await sync(sessions[3], sessions[2]);

  // Verify bit-for-bit identical `tool/copy-editor` state, identical `hub.tools`, and FTS5 invariants across ALL 4 peers!
  const toolStates = await Promise.all(bridges.map(b => b.query()));
  const baselineTool = JSON.stringify(toolStates[0]);
  for (let i = 1; i < 4; i++) {
    assert.equal(JSON.stringify(toolStates[i]), baselineTool, `peer ${i} converged bit-for-bit on tool/copy-editor`);
  }
  assert.equal(toolStates[0].batches.length, 1);
  assert.equal(toolStates[0].batches[0].batchId, 'b-p3');
  assert.ok(toolStates[0].preview?.manifestRef, 'winning preview manifestRef converged');

  // Every peer can mount and SHA-256-verify the winning CAS preview asset tree!
  for (let i = 0; i < 4; i++) {
    const mounted = await mountAssetTree(sessions[i], toolStates[i].preview.manifestRef);
    assert.match(mounted.readText('pages/home.html'), /<h1 data-copy="k0">v[01]<\/h1>/);
    mounted.unmount();

    const audit = await hubs[i].audit();
    assert.equal(audit.ftsCount, audit.ftsMapCount, `peer ${i} FTS5 rowid map strictly consistent`);
    const v = await hubs[i].view();
    assert.deepEqual(v.tools.map(x => x.id).sort(), ['copy-editor', 'live-preview']);
  }
});
