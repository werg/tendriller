import test from 'node:test';
import assert from 'node:assert/strict';
import { roomBroker } from '../lib/room-mcp.mjs';
import { roomAgents } from '../../../docs/tutorial/shared/helpers/room-agents.mjs';

const origin = 'https://desktop.example';
test('pairing is origin bound and single use, delivers only directed requests, revokes on disconnect', async (t) => {
  let clock = 0;
  const broker = await roomBroker(origin, { now: () => clock });
  const { code } = await broker.call('room_pair');
  const page = (source) =>
    roomAgents({
      fetcher: (url, opts) => fetch(url, { ...opts, headers: { ...opts.headers, origin: source } }),
    });
  const local = page(origin);
  t.after(() => {
    local.onDisconnect();
    broker.close();
  });
  await assert.rejects(page('https://other.example').onPair(code));
  await local.onPair(code);
  await assert.rejects(page(origin).onPair(code));
  const requestId = crypto.randomUUID();
  const stop = new AbortController();
  const interrupted = broker.call('room_requests', {}, stop.signal);
  stop.abort();
  await assert.rejects(interrupted, {name:'AbortError'});
  const listening = broker.call('room_requests');
  await assert.rejects(local.request('local', { requestId, text: 'thoughts on @local?' }));
  const waiting = local.request('local', { requestId, text: '@local make a demo' });
  const result = await listening;
  assert.deepEqual(result.requests, [{ requestId, text: '@local make a demo' }]);
  await assert.rejects(broker.call('room_reply', { requestId: crypto.randomUUID(), answer: 'bad' }));
  await assert.rejects(
    broker.call('room_reply', { requestId, answer: 'x', file: { name: '../index.html', content: 'x' } }),
  );
  await broker.call('room_reply', { requestId, answer: 'done' });
  assert.equal((await waiting).answer, 'done');
  await assert.rejects(broker.call('room_reply', { requestId, answer: 'again' }));
  local.onDisconnect();
  assert.equal(local.isPaired(), false);
  await assert.rejects(local.request('local', { requestId, text: '@local hi' }));
});
test('room broker refuses paths, non-local HTTP, expired codes and expired sessions', async (t) => {
  await assert.rejects(roomBroker('https://desktop.example/page'));
  await assert.rejects(roomBroker('http://desktop.example'));
  let clock = 0;
  const broker = await roomBroker(origin, { now: () => clock });
  const page = roomAgents({
    fetcher: (url, opts) => fetch(url, { ...opts, headers: { ...opts.headers, origin } }),
  });
  t.after(() => {
    page.onDisconnect();
    broker.close();
  });
  const first = await broker.call('room_pair');
  clock = 300001;
  await assert.rejects(page.onPair(first.code));
  const second = await broker.call('room_pair');
  await page.onPair(second.code);
  clock += 3600001;
  assert.equal((await broker.call('room_requests')).paired, false);
});
