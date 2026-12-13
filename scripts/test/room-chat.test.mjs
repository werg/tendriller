import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mountRoomChat } from '../../docs/tutorial/shared/helpers/room-chat.mjs';
import { roomView, encodeRoom } from '../../docs/tutorial/shared/helpers/room-events.mjs';
import { roomAgents } from '../../docs/tutorial/shared/helpers/room-agents.mjs';
import { roomResult, directedRequest } from '../../docs/tutorial/shared/helpers/room-protocol.mjs';
const a = { user: 'ada', principal: 'a', author: 'device1' };
const b = { user: 'bob', principal: 'b', author: 'device2' };
function event(from, kind, data) {
  return { from, body: encodeRoom({ id: crypto.randomUUID(), kind, ...data }), timeMs: 1 };
}

test('replies keep their links, reactions converge per account, relayed proposals cannot impersonate another requester', () => {
  const id = crypto.randomUUID(),
    target = 'a:' + id;
  const ask = event(a, 'post', { text: '@cloud help', id });
  const result = { id, requestId: id, answer: 'Here', file: { name: 'hello.py', content: 'print(1)' } };
  const history = [
    ask,
    event(b, 'result', result),
    event(b, 'post', { text: 'Hey', replyTo: target }),
    event(b, 'reaction', { to: target, emoji: '👍', active: true }),
    event(b, 'reaction', { to: target, emoji: '👍', active: true }),
  ];
  const v = roomView(history, b.author);
  assert.equal(v.files.size, 0);
  assert.equal(v.messages[1].replyTo, target);
  assert.deepEqual(v.messages[0].reactions, [{ emoji: '👍', count: 1, isSelf: true }]);
  history.push(
    event(b, 'reaction', { to: target, emoji: '👍', active: false }),
    event(a, 'result', result),
    event(a, 'result', result),
  );
  const restored = roomView(structuredClone(history), b.author);
  assert.deepEqual(restored.messages[0].reactions, []);
  assert.equal(restored.messages.length, 3);
  assert.deepEqual(restored.files.get(target + ':reply'), {
    path: '/shared/proposals/' + id + '/hello.py',
    text: 'print(1)',
  });
  assert.match(restored.messages[2].senderHandle, /via ada/);
});
test('only the author of an accepted direct request invokes a provider. Replay, mentions and ordinary replies do no work', async () => {
  const log = [],
    calls = [],
    writes = [];
  let provider,
    refused = false;
  const opts = {
    session: { publicKeyHex: a.author },
    agents: {
      group: () => ({ cloud: true }),
      onDisconnect() {},
      async request(target, input) {
        calls.push({ target, input });
        return { ...input, answer: 'test', file: { name: 'x.py', content: 'code' } };
      },
    },
    chat: {
      register(p) {
        provider = p;
      },
      setMessages() {},
    },
    getMessages: () => log,
    createFile: (f) => writes.push(f),
    submit: async ([mail]) => {
      if (refused) throw Error('refused');
      log.push({ from: a, body: mail.input.arguments.body, timeMs: 1 });
    },
  };
  const room = mountRoomChat(opts);
  for (const text of ['Hey @cloud', '@cloudy hello', 'use @local', '@cloud.com']) await room.send(text);
  assert.equal(calls.length, 0);
  refused = true;
  await assert.rejects(room.send('@cloud hello'), /refused/);
  refused = false;
  assert.equal(calls.length, 0);
  await room.send('@Cloud show code');
  await delay(0);
  room.sync();
  room.close();
  mountRoomChat(opts);
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(calls[0].input).sort(), ['requestId', 'text']);
  assert.equal(calls[0].input.text, '@cloud show code');
  assert.equal(writes.length, 0);
  const messageId = 'a:' + calls[0].input.requestId + ':reply';
  await assert.rejects(provider.onApplyProposal({ messageId, proposalId: 'other' }), /unavailable/);
  await provider.onApplyProposal({ messageId, proposalId: messageId });
  assert.equal(writes.length, 1);
});
test('proposal boundary discards command-like data, rejects paths, oversized text and mismatched request ids', () => {
  const requestId = crypto.randomUUID(),
    answer = 'ok';
  for (const name of ['../page.mjs', '/system/a.py', '.npmrc', 'a/../../b.js', 'a\\b.js', '..', 'foo.js\n'])
    assert.throws(() => roomResult({ requestId, answer, file: { name, content: 'x' } }, requestId));
  assert.throws(() => roomResult({ requestId, answer }, crypto.randomUUID()));
  assert.deepEqual(
    roomResult(
      { requestId, answer, command: 'publish', file: { name: 'main.py', content: '1', path: '/system' } },
      requestId,
    ),
    { requestId, answer, file: { name: 'main.py', content: '1' } },
  );
  assert.throws(() => directedRequest('@cloud ' + '🖥'.repeat(800)));
  assert.equal(directedRequest('hello @cloud'), null);
});
test('cloud transport sends no log context or URL credentials to the model endpoint', async (t) => {
  const old = globalThis.location;
  globalThis.location = new URL('https://page.test/');
  t.after(() => {
    if (old) globalThis.location = old;
    else delete globalThis.location;
  });
  const requestId = crypto.randomUUID();
  const service = roomAgents({
    configuration: { page_url: 'https://page.test/' },
    fetcher: async (url, opts) => {
      assert.equal(url.href, 'https://page.test/_tendril/agents/cloud');
      if (!opts.body) return Response.json({ available: true });
      assert.deepEqual(JSON.parse(opts.body), { text: '@cloud hi', requestId });
      return Response.json({ answer: 'ok', requestId });
    },
  });
  await service.checkCloud();
  assert.equal(service.group().cloud, true);
  assert.equal(
    (await service.request('cloud', { requestId, text: '@cloud hi', files: ['private'] })).answer,
    'ok',
  );
  await assert.rejects(service.request('cloud', { requestId, text: '@local hi' }));
});

test('reviewing a stale proposal preserves edits and checks the absent path inside the submitted write', async () => {
  const { reviewedRoomFile } = await import('../../docs/tutorial/shared/helpers/room-chat.mjs');
  const path = '/shared/proposals/' + crypto.randomUUID() + '/hello.py';
  const text = 'print(42)';
  let entry = null,
    calls = 0,
    writer = true;
  const create = reviewedRoomFile({
    session: { readView: async () => ({ query: async () => entry }) },
    canWrite: () => writer,
    async submit([cmd]) {
      ++calls;
      assert.equal(cmd.topic, 'vfs');
      assert.equal(cmd.command, 'writeFile');
      assert.equal(cmd.input.arguments.onConflict, 'reject');
      assert.equal(cmd.input.arguments.expectedVersion, 0);
      assert.deepEqual(cmd.input.arguments.basedOnReads, { [path]: null });
      entry = { text };
    },
  });
  await create({ path, text });
  await create({ path, text });
  assert.equal(calls, 1);
  entry = { text: 'print(43)' };
  await assert.rejects(create({ path, text }), /different file already exists/);
  assert.equal(entry.text, 'print(43)');
  await assert.rejects(create({ path: '/shared/app/page.tsx', text }), /proposals/);
  writer = false;
  await assert.rejects(create({ path, text }), /access is required/);
  assert.equal(calls, 1);
});
test('a lost cloud response is read by id without repeating the paid post', async (t) => {
  const old = globalThis.location;
  globalThis.location = new URL('https://page.test/');
  t.after(() => {
    if (old) globalThis.location = old;
    else delete globalThis.location;
  });
  let posts = 0,
    reads = 0;
  const requestId = crypto.randomUUID();
  const agent = roomAgents({
    configuration: { page_url: location.href },
    fetcher: async (url, options) => {
      if (options.method === 'POST') {
        posts++;
        throw Error('connection lost');
      }
      if (!url.search) return Response.json({ available: true });
      reads++;
      assert.equal(url.searchParams.get('requestId'), requestId);
      return Response.json({ answer: 'recovered', requestId });
    },
  });
  await agent.checkCloud();
  assert.equal((await agent.request('cloud', { text: '@cloud hello', requestId })).answer, 'recovered');
  assert.equal(posts, 1);
  assert.equal(reads, 1);
});

test('a loading room seeds the first committed history without an artificial empty delivery', () => {
  let list = null;
  const batches = [];
  const room = mountRoomChat({
    chat: {register() {}, setMessages(rows) { batches.push(rows.length); }},
    getMessages: () => list,
  });
  assert.deepEqual(batches, []);
  list = [{from:{author:'other',user:'other'},timeMs:1,body:encodeRoom({id:crypto.randomUUID(),kind:'post',text:'@ada past'})}];
  room.sync();
  assert.deepEqual(batches, [1]);
  list = [];
  room.sync();
  assert.deepEqual(batches, [1,0]);
  room.close();
});
