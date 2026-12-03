import test from 'node:test';
import assert from 'node:assert/strict';
import * as peers from '../peers.mjs';
const { validatePeerBootstrap } = peers;

test('bootstrap supplies immutable bounded HTTPS introductions without credentials or route claims', () => {
  const input = { version: 2, endpoints: [{ url: 'https://PEER.example:443/introduce' }] };
  const hints = validatePeerBootstrap(input);
  assert.deepEqual(hints.endpoints, [{ url: 'https://peer.example/introduce' }]);
  input.endpoints[0].url = 'https://elsewhere.example/';
  assert.equal(hints.endpoints[0].url, 'https://peer.example/introduce');
  assert.throws(() => hints.endpoints.push({ url: 'https://elsewhere.example/' }), TypeError);
  assert.throws(() => { hints.endpoints[0].url = 'https://elsewhere.example/'; }, TypeError);
  for (const url of ['wss://peer.example/socket', 'http://peer.example/introduce', 'https://secret@peer.example/',
    'https://peer.example/#capability', 'https://peer.example/?token=secret'])
    assert.throws(() => validatePeerBootstrap({ version: 2, endpoints: [{ url }] }), { code: 'invalid_bootstrap' });
  for (const endpoints of [[{ url: 'https://peer.example/', route: 'direct' }],
    [{ url: 'https://peer.example/' }, { url: 'https://PEER.example:443/' }],
    Array.from({ length: 9 }, (_, i) => ({ url: `https://peer${i}.example/` }))])
    assert.throws(() => validatePeerBootstrap({ version: 2, endpoints }), { code: 'invalid_bootstrap' });
  assert.throws(() => validatePeerBootstrap({ version: 1, endpoints: [] }), { code: 'invalid_bootstrap' });
  for (const url of ['http://localhost/introduce', 'http://127.0.0.1/introduce', 'http://[::1]/introduce'])
    assert.equal(validatePeerBootstrap({ version: 2, endpoints: [{ url }] }).endpoints[0].url, url);
});

test('the host package exports introductions without a second application framing protocol', () => {
  for (const name of ['createPeerConnection','connectPeer','encodePeerFrame','decodePeerFrame','PEER_LIMITS']) assert.equal(peers[name], undefined);
  assert.equal(typeof peers.createPeerRendezvous, 'function');
});

test('the host client exposes no data/order actions and one sync-v3 endpoint for facts', async () => {
  const transport = async () => new Response(null, { status: 204 });
  const client = peers.createPeersClient({ base: 'https://host.test/_tendril/', request: async () => {}, fetch: transport });
  for (const name of ['submit', 'range', 'coverage', 'selectGeneration', 'administerGeneration', 'participant', 'syncControl', 'syncMailbox']) assert.equal(client[name], undefined);
  assert.equal(typeof client.prepare, 'function'); assert.equal(typeof client.enroll, 'function'); assert.equal(client.grant, undefined);
  for (const name of ['enrollAgent', 'initialize', 'admissions', 'publish', 'publication']) assert.equal(typeof client[name], 'function');
  assert.deepEqual(client.syncEndpoint, { baseUrl: 'https://host.test/_tendril', fetch: transport });
  assert.equal(peers.createPeersClient({ base: 'https://host.test', request: async () => {} }).syncEndpoint.fetch, undefined);
});

test('snapshot requests use the authenticated page transport (agents)', async () => {
  const seen = [];
  const client = peers.createPeersClient({ base: 'https://host.test/api/agent/pages/p', request: async () => {},
    fetch: async (url, init) => { seen.push([url, init.method]); return new Response(null, { status: 204 }); } });
  assert.equal(await client.fetchSnapshot(), null);
  assert.deepEqual(seen, [['https://host.test/api/agent/pages/p/peers/snapshot', 'GET']]);
});

test('snapshot and archived-history references use SHA-256 hashes, never ML-DSA identities', async () => {
  const seen = [], bytes = new Uint8Array([1, 2, 3]);
  const client = peers.createPeersClient({ base: 'https://host.test/_tendril', request: async () => {},
    fetch: async (url, init) => { seen.push([url, init]); return new Response(bytes); } });
  const hash = 'ab'.repeat(32), controller = new AbortController();
  assert.deepEqual((await client.fetchSnapshotByHash(hash, { signal: controller.signal })).bytes, bytes);
  assert.deepEqual(await client.fetchHistorySegment(hash, { signal: controller.signal }), bytes);
  assert.deepEqual(seen.map(([url]) => url), [
    `https://host.test/_tendril/peers/snapshot/${hash}`,
    `https://host.test/_tendril/history/segment/${hash}`,
  ]);
  assert.ok(seen.every(([, init]) => init.signal === controller.signal && init.credentials === 'same-origin'));
  for (const invalid of ['ab'.repeat(1952), hash.slice(2), hash + '00', hash.toUpperCase(), { toString: () => hash }]) {
    assert.equal(await client.fetchSnapshotByHash(invalid), null);
    assert.equal(await client.fetchHistorySegment(invalid), null);
  }
  assert.equal(seen.length, 2, 'invalid references never trigger a request');
});
