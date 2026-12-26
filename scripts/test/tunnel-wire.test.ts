// A tunnel between two devices of a page log: every frame is an ML-KEM-768 envelope in a signal
// the page's log service relays and names the sender of; the service never holds plaintext.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createTunnelClient, serveLocalTunnel } from '../../session/tunnel.ts';
import { pageClient, pageLogHost } from './page-log-fixture.ts';

const imports = { 'app/notes': 'export default { reduce(state, tx) { return { ok: true, state: [...(state ?? []), tx.payload] }; } };' };
const topics = { notes: { module: 'app/notes', initialState: [] as unknown[] } };

test('ML-KEM-768 tunnel chunks traverse the page log\'s relayed signals both ways', { timeout: 60_000 }, async t => {
  const host = pageLogHost();
  t.after(() => host.close());
  const owner = await host.open({ imports, topics });
  const guest = await host.open({ account: 'acct:guest', imports, topics });
  await host.syncAll();
  assert.ok(guest.app.isWriter());
  const [served, visiting] = [pageClient(owner), pageClient(guest)];
  assert.equal(served.identity.publicKey.length, 3904);
  // Recognizable bytes: the relay must only ever carry their envelope
  const payload = Uint8Array.from({ length: 2_048 * 3 + 1 }, (_, index) => index % 251);
  const marker = 'tunnel-plaintext-marker';
  const received: Uint8Array[] = [];
  const server = serveLocalTunnel(served, { port: 5173, tunnelId: 'pq-wire', announceIntervalMs: 60_000,
    fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
      const body = init?.body;
      received.push(body instanceof Uint8Array ? Uint8Array.from(body) : body instanceof ArrayBuffer ? new Uint8Array(body.slice(0)) : new Uint8Array());
      return new Response(new Blob([payload, marker]), { headers: { 'Content-Type': 'application/octet-stream' } });
    } });
  const client = createTunnelClient(visiting, { peer: served.identity.publicKey, tunnelId: 'pq-wire' });
  t.after(async () => { client.close(); await server.close(); });
  const response = await client.fetch({ method: 'POST', path: '/large', body: payload });
  assert.equal(response.status, 200);
  assert.equal(response.transport, 'signals');
  assert.deepEqual(response.body.slice(0, payload.length), payload, 'full and final short chunks survive both directions');
  assert.equal(new TextDecoder().decode(response.body.slice(payload.length)), marker);
  assert.deepEqual(received, [payload]);
});

test('a device that is not on the page log gets no tunnel', { timeout: 60_000 }, async t => {
  const host = pageLogHost();
  t.after(() => host.close());
  const owner = await host.open({ imports, topics });
  const outsider = await host.open({ account: null, imports, topics });
  await host.syncAll();
  assert.equal(outsider.app.isMember(), false);
  const served = pageClient(owner);
  const server = serveLocalTunnel(served, { port: 5173, tunnelId: 'closed', announceIntervalMs: 60_000,
    fetchImpl: async () => { throw Error('an outsider never reaches the local server'); } });
  const client = createTunnelClient(pageClient(outsider), { peer: served.identity.publicKey, tunnelId: 'closed', timeoutMs: 5_000 });
  t.after(async () => { client.close(); await server.close(); });
  await assert.rejects(client.fetch({ method: 'GET', path: '/' }));
});
