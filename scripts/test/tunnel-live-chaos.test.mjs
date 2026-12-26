// Real-LogService + Real-Socket Chaos Suite for E2EE Live Local Webapp Tunnels (`session/tunnel.mjs`).
//
// Unlike `tunnel-chaos.test.mjs` (which uses an in-memory mock signal bus), this suite drives
// `serveLocalTunnel` + `createTunnelClient` over a real Chronolog `LogService` with ML-DSA-65
// signed signals, `v: 2` AES-256-GCM transfer-key streaming, real loopback HTTP + WebSocket
// servers, live page-log device revocation, and upstream dev-server crash/restart recovery.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { createTunnelClient, serveLocalTunnel } from '../../session/tunnel.mjs';
import { createRng, parseSeed } from '../../test/chaos/prng.mjs';
import { pageClient, pageLogHost } from './page-log-fixture.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const imports = { 'app/notes': 'export default { reduce(state, tx) { return { ok: true, state: [...(state ?? []), tx.payload] }; } };' };
const topics = { notes: { module: 'app/notes', initialState: [] } };

test('Live-LogService Tunnel Chaos: multi-client v2 streaming, real WebSocket storms, revocation, and upstream restart', { timeout: 120_000 }, async t => {
  const seed = parseSeed(process.env.TUNNEL_CHAOS_SEED) ?? 20261226;
  const rng = createRng(seed);

  // Build deterministic binary payloads spanning single-chunk and multi-chunk v2 streams.
  const makeBlob = size => {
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
        const parts = [];
        for await (const chunk of req) parts.push(chunk);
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
          const bytes = Buffer.isBuffer(data) ? data : Buffer.from(/** @type {ArrayBuffer} */ (data));
          const flipped = Buffer.allocUnsafe(bytes.length);
          for (let i = 0; i < bytes.length; i++) flipped[i] = bytes[i] ^ 0x5a;
          ws.send(flipped, { binary: true });
        } else {
          ws.send(`hmr-ack:${String(data)}`);
        }
      });
    });
    await new Promise(resolve => httpServer.listen(fixedPort, '127.0.0.1', resolve));
    const port = /** @type {import('node:net').AddressInfo} */ (httpServer.address()).port;
    const stop = async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise(resolve => wss.close(() => resolve()));
      await new Promise(resolve => httpServer.close(() => resolve()));
    };
    return { port, stop };
  };

  let upstream = await startUpstream(0);
  const upstreamPort = upstream.port;
  t.after(async () => { if (upstreamOnline) await upstream.stop().catch(() => {}); });

  const host = pageLogHost();
  t.after(() => host.close());

  // Intercept relayed signals at the service to prove zero plaintext crosses the log service.
  const observedFrames = [];
  const origRelay = host.service.relaySignalFrame.bind(host.service);
  host.service.relaySignalFrame = async (...args) => {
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
  const wsMessages = [];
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
  assert.deepEqual([.../** @type {Uint8Array} */ (binReply.data)], [...binSample].map(b => b ^ 0x5a));
  await wsHandle.close(1000, 'done');

  // 3. Upstream crash & restart recovery on the same port (also verifies remote WS close propagates).
  let ws2Opened = false;
  let ws2Closed = null;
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
  const revokedRes = await clientB.fetch({ method: 'GET', path: '/blob/small' }).catch(err => ({ error: err?.code ?? String(err) }));
  assert.ok(
    ('status' in revokedRes && revokedRes.status === 403) || 'error' in revokedRes,
    `revoked peer must be denied tunnel access, got ${JSON.stringify(revokedRes)}`,
  );
  const stillGood = await clientA.fetch({ method: 'GET', path: '/after-revoke' });
  assert.equal(stillGood.status, 200);
  assert.equal(new TextDecoder().decode(stillGood.body), `ok:/after-revoke:${secretMarker}`);
});
