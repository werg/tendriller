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
  assert.equal((await broker.call('room_reply', { requestId, answer: 'done', listenAfter: false })).queued, true);
  assert.equal((await waiting).answer, 'done');
  await assert.rejects(broker.call('room_reply', { requestId, answer: 'again', listenAfter: false }));
  local.onDisconnect();
  assert.equal(local.isPaired(), false);
  await assert.rejects(local.request('local', { requestId, text: '@local hi' }));
});

test('room_reply keeps listening by default (listenAfter: true) and returns the next request directly', async (t) => {
  let clock = 0;
  const broker = await roomBroker(origin, { now: () => clock, defaultTimeoutSeconds: 5 });
  const local = roomAgents({
    fetcher: (url, opts) => fetch(url, { ...opts, headers: { ...opts.headers, origin } }),
  });
  t.after(() => {
    local.onDisconnect();
    broker.close();
  });
  const { code } = await broker.call('room_pair');
  await local.onPair(code);

  const req1 = crypto.randomUUID();
  const req2 = crypto.randomUUID();
  const firstPending = local.request('local', { requestId: req1, text: '@local first question' });
  const got1 = await broker.call('room_requests');
  assert.deepEqual(got1.requests, [{ requestId: req1, text: '@local first question' }]);

  // Reply without listenAfter -> blocks and returns the next @local request in the same call
  const replyPromise = broker.call('room_reply', { requestId: req1, answer: 'first answer' });
  assert.equal((await firstPending).answer, 'first answer');
  const secondPending = local.request('local', { requestId: req2, text: '@local second question' });
  const afterReply = await replyPromise;
  assert.equal(afterReply.queued, true);
  assert.equal(afterReply.listened, true);
  assert.deepEqual(afterReply.requests, [{ requestId: req2, text: '@local second question' }]);
  assert.match(afterReply._text, /Then listened \(listenAfter\)/u);
  assert.match(afterReply._text, /second question/u);

  // Explicit listenAfter: false returns immediately with a continuation reminder
  const noListen = await broker.call('room_reply', { requestId: req2, answer: 'second answer', listenAfter: false });
  assert.equal((await secondPending).answer, 'second answer');
  assert.equal(noListen.queued, true);
  assert.equal(noListen.listened, false);
  assert.match(noListen._text, /listenAfter: false/u);
  assert.match(noListen._text, /room_requests/u);

  // Idle timeout while paired includes a clear "keep listening" nudge
  const timedOut = await broker.call('room_requests', { timeoutSeconds: 0 });
  assert.equal(timedOut.paired, true);
  assert.equal(timedOut.timedOut, true);
  assert.match(timedOut._text, /Call `room_requests` again immediately/u);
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
