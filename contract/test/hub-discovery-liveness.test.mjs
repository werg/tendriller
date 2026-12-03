import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentClient, createAgentHub } from '../client.mjs';
import { PEER_DISCOVERY_PROTOCOL } from '../peers.mjs';
import { fakeHub, PAGE, TOKEN } from './support/fake-hub.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
const peerId = 'ab'.repeat(1952);

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const wire = fakeHub(), requests = [], watches = [];
  const client = createAgentClient({ service: 'https://service.test', token: TOKEN }, {
    WebSocket: wire.WebSocket,
    fetch: async (url, options) => { requests.push({ url, method: options.method }); return Response.json({}); },
  });
  t.after(() => { for (const watch of watches) watch.close(); client.close(); });
  function open(page = PAGE) {
    const watch = client.page(page).peers.watchDiscovery(peerId, { instance: 'tab-aaaaaaaa' });
    watches.push(watch);
    if (wire.last.readyState === 0) wire.last.accept();
    const { s } = wire.last.frames('open').at(-1);
    wire.last.push({ t: 'opened', s, protocol: PEER_DISCOVERY_PROTOCOL });
    wire.last.push({ t: 'data', s, text: '{"type":"ready"}' });
    return watch;
  }
  return { wire, requests, open };
}

test('native discovery stays idle and shares explicit hub probes without page data, HTTP or readiness invalidations', async t => {
  const f = fixture(t), watches = [f.open(), f.open('bbbbbbbbbbbb')];
  const readers = watches.map(watch => watch.notifications[Symbol.asyncIterator]());
  for (const reader of readers) assert.deepEqual(await reader.next(), { value: { type: 'ready' }, done: false });
  let notifications = 0;
  const next = readers.map(reader => reader.next().then(value => { if (!value.done) notifications++; return value; }));
  const connection = f.wire.last;

  t.mock.timers.tick(25_000); await flush();
  assert.deepEqual(connection.frames('ping'), [], 'discovery adds no periodic heartbeat to the shared hub');
  for (const watch of watches) watch.probe();
  await flush();
  assert.deepEqual(connection.frames('data'), [], 'a discovery ping must not enter the receive-only page stream');
  assert.deepEqual(connection.frames('ping'), [{ t: 'ping' }], 'simultaneous page probes share one transport ping');
  connection.push({ t: 'pong' }); await flush();
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(1_000); await flush();
    assert.equal(connection.frames('ping').length, i + 1, 'a pong does not start periodic probes');
    for (const watch of watches) watch.probe();
    connection.push({ t: 'pong' }); await flush();
  }
  assert.equal(f.wire.connections.length, 1);
  assert.equal(connection.frames('open').length, 2, 'healthy page watches retain their original streams');
  assert.deepEqual(connection.frames('close'), []);
  assert.deepEqual(connection.frames('data'), []);
  assert.deepEqual(f.requests, [], 'healthy native discovery needs no access or state refresh request');
  assert.equal(notifications, 0, 'transport pongs are not discovery invalidations');
  for (const watch of watches) watch.close();
  assert.deepEqual(await Promise.all(next), [{ value: undefined, done: true }, { value: undefined, done: true }]);
});

test('a native probe needs a genuine connection pong and retains the existing missing-pong recovery deadline', async t => {
  const f = fixture(t), watch = f.open(), reader = watch.notifications[Symbol.asyncIterator]();
  await reader.next();
  const connection = f.wire.last;
  watch.probe(); await flush();
  connection.push({ t: 'pong', s: 1 });
  connection.push({ t: 'pong', extra: true });
  t.mock.timers.tick(4_999); await flush();
  assert.deepEqual(f.requests, []);
  t.mock.timers.tick(1); await flush();
  assert.deepEqual(f.requests, [{ url: `https://service.test/api/agent/pages/${PAGE}/`, method: 'GET' }]);
  assert.equal(connection.frames('close').length, 1);
  // Discovery adds up to 25% jitter to the first 1 s retry.
  t.mock.timers.tick(1_250); await flush();
  const replacement = connection.frames('open').at(-1);
  assert.equal(replacement.s, 2, 'a missing transport reply reopens the page watch after normal backoff');
  connection.push({ t: 'opened', s: 2, protocol: PEER_DISCOVERY_PROTOCOL });
  let notified = false;
  const next = reader.next().then(value => { notified = true; return value; });
  connection.push({ t: 'pong' }); await flush();
  assert.equal(notified, false, 'a reply for the closed stream cannot establish replacement readiness');
  connection.push({ t: 'data', s: 2, text: '{"type":"ready"}' });
  assert.deepEqual(await next, { value: { type: 'ready' }, done: false });
});

test('only an exact discovery ping is transport control and closed streams receive no pending pong', async t => {
  const wire = fakeHub(), hub = createAgentHub({ service: 'https://service.test', token: TOKEN, WebSocket: wire.WebSocket });
  t.after(() => hub.close());
  const discovery = hub.socket(PAGE, `peers/discovery/watch?peerId=${peerId}&instance=tab-aaaaaaaa`, [PEER_DISCOVERY_PROTOCOL]);
  wire.last.accept();
  wire.last.push({ t: 'opened', s: discovery.stream, protocol: PEER_DISCOVERY_PROTOCOL });
  const rendezvous = hub.socket(PAGE, 'peers/rendezvous?channel=test', ['tendriller.rendezvous.v2']);
  wire.last.push({ t: 'opened', s: rendezvous.stream, protocol: 'tendriller.rendezvous.v2' });
  const messages = [];
  discovery.addEventListener('message', event => messages.push(event.data));
  discovery.send('{"t":"ping"}');
  assert.deepEqual(wire.last.frames('ping'), [{ t: 'ping' }]);
  assert.deepEqual(messages, [], 'sending a probe does not manufacture a successful response');
  for (const text of ['{}', '{"t":"ping","extra":true}', '{ "t": "ping" }']) discovery.send(text);
  discovery.send(new TextEncoder().encode('{"t":"ping"}'));
  rendezvous.send('{"t":"ping"}');
  assert.deepEqual(wire.last.frames('data'), [
    { t: 'data', s: discovery.stream, text: '{}' },
    { t: 'data', s: discovery.stream, text: '{"t":"ping","extra":true}' },
    { t: 'data', s: discovery.stream, text: '{ "t": "ping" }' },
    { t: 'data', s: discovery.stream, base64: btoa('{"t":"ping"}') },
    { t: 'data', s: rendezvous.stream, text: '{"t":"ping"}' },
  ], 'all other data still reaches the route-specific host admission rule');
  discovery.close();
  wire.last.push({ t: 'closed', s: discovery.stream, code: 1000 });
  wire.last.push({ t: 'pong' }); await flush();
  assert.deepEqual(messages, []);
});
