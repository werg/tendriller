import assert from 'node:assert/strict';
import test from 'node:test';
import { p, memoryStore, genesisForDevices } from '../../collaboration/test/physical-fixture.mjs';
import { createTunnelClient, serveLocalTunnel } from '../../session/tunnel.mjs';

test('ML-KEM-768 tunnel chunks traverse actual ML-DSA-65 signal framing within 16 KiB', { timeout: 30_000 }, async t => {
  const devices = await Promise.all([0, 1].map(() => p.openApplicationDevice({ store: memoryStore(), create: true })));
  const created = await genesisForDevices(devices);
  const definition = p.defineApplication({ id: 'tunnel-pq-wire', version: '1', commands: {}, queries: {} });
  const sessions = await Promise.all(devices.map(device => p.createApplicationSession({ device, definition,
    genesis: created.genesisBytes, casNodes: created.casNodes, epochKeys: new Map([[0, created.key]]) })));
  t.after(() => Promise.all(sessions.map(session => session.close())));
  assert.equal(sessions[0].identity.publicKey.length, 3904);
  const wireSizes = [];
  let rejectedSignatures = 0;
  let first, second;
  const deliver = async (target, bytes) => {
    wireSizes.push(bytes.byteLength);
    assert.ok(bytes.byteLength <= 16_384, `full signed frame is ${bytes.byteLength} bytes`);
    const changed = bytes.slice(); changed[changed.length - 1] ^= 1;
    // Wire authentication must reject a modified ML-DSA-65 proof before delivery.
    await assert.rejects(target.receive(changed), { code: 'SIGNAL_SIGNATURE_INVALID' });
    rejectedSignatures++;
    await target.receive(bytes);
    return true;
  };
  first = sessions[0].signals.attachRoute({ trySend: bytes => deliver(second, bytes) });
  second = sessions[1].signals.attachRoute({ trySend: bytes => deliver(first, bytes) });
  t.after(() => { first.close(); second.close(); });
  const payload = Uint8Array.from({ length: 2_048 * 3 + 1 }, (_, index) => index % 251);
  const received = [];
  const server = serveLocalTunnel(sessions[0], { port: 5173, tunnelId: 'pq-wire', announceIntervalMs: 60_000,
    fetchImpl: async (_url, init) => { received.push(Uint8Array.from(init.body ?? [])); return new Response(payload, { headers: { 'Content-Type': 'application/octet-stream' } }); } });
  const client = createTunnelClient(sessions[1], { peer: sessions[0].identity.publicKey, tunnelId: 'pq-wire' });
  t.after(async () => { client.close(); await server.close(); });
  const response = await client.fetch({ method: 'POST', path: '/large', body: payload });
  assert.equal(response.status, 200);
  assert.equal(response.transport, 'signals');
  assert.deepEqual(response.body, payload, 'full and final short chunks survive both directions');
  assert.deepEqual(received, [payload]);
  assert.ok(wireSizes.length >= 10);
  assert.ok(Math.max(...wireSizes) > 10_000, 'exercise actual post-quantum overhead');
  assert.equal(rejectedSignatures, wireSizes.length);
});
