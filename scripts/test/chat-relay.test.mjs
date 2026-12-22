import test from 'node:test';
import assert from 'node:assert/strict';
import { directedRequest, relayedAnswer, requestKey, RELAY_LABELS } from '../../session/chat-relay.mjs';
import { roomAgents, reviewedSharedFile } from '../../docs/tutorial/shared/helpers/room-agents.mjs';
import { fake } from './helpers/fake.mjs';

// @cloud and @local answer through the person who asked: the answer reaches the page's one
// conversation as that person's relay, never as the agent's own signature.

test('a relayed answer keeps only its text and one simply named file; anything command-like is dropped', () => {
  for (const name of ['../page.mjs', '/system/a.py', '.npmrc', 'a/../../b.js', 'a\\b.js', '..', 'foo.js\n'])
    assert.throws(() => relayedAnswer({ answer: 'ok', file: { name, content: 'x' } }));
  assert.throws(() => relayedAnswer({ answer: 'x'.repeat(1501) }));
  assert.throws(() => relayedAnswer({ answer: 'ok', file: { name: 'a.py', content: 'x'.repeat(10241) } }));
  assert.throws(() => relayedAnswer({ answer: '  ' }));
  assert.deepEqual(
    relayedAnswer({ answer: 'ok', command: 'publish', file: { name: 'main.py', content: '1', path: '/system' } }),
    { answer: 'ok', file: { name: 'main.py', content: '1' } },
  );
  assert.deepEqual(RELAY_LABELS, { cloud: 'Cloud', local: 'Local' });
  assert.ok(requestKey.test(crypto.randomUUID()));
});

test('only a message that starts with @cloud or @local is a relay request', () => {
  assert.deepEqual(directedRequest('@cloud   hello there'), { target: 'cloud', text: '@cloud hello there' });
  assert.deepEqual(directedRequest('@LOCAL fix it'), { target: 'local', text: '@local fix it' });
  assert.equal(directedRequest('hello @cloud'), null);
  assert.equal(directedRequest('@cloudy hello'), null);
  assert.throws(() => directedRequest('@cloud'), /Include a request/);
  assert.throws(() => directedRequest('@cloud ' + '🖥'.repeat(800)), /2 KiB/);
});

function withLocation(t, href) {
  const old = globalThis.location;
  globalThis.location = fake(new URL(href));
  t.after(() => { if (old) globalThis.location = old; else delete globalThis.location; });
}

test('the cloud relay sends no page context or URL credentials to the model endpoint', async (t) => {
  withLocation(t, 'https://page.test/');
  const requestId = crypto.randomUUID();
  const agents = roomAgents({
    configuration: { page_url: 'https://page.test/' },
    fetcher: async (url, opts) => {
      assert.equal(/** @type {URL} */ (url).href, 'https://page.test/_tendril/agents/cloud');
      if (!opts.body) return Response.json({ available: true });
      assert.deepEqual(JSON.parse(/** @type {string} */ (opts.body)), { text: '@cloud hi', requestId });
      return Response.json({ answer: 'ok', requestId });
    },
  });
  await agents.checkCloud();
  const { cloud, local } = agents.relays();
  assert.ok(cloud);
  assert.equal(local, null, 'no loopback agent is paired to this tab');
  assert.equal((await cloud.request(/** @type {any} any: an extra field the relay must not post */ ({ requestId, text: '@cloud hi', files: ['private'] }))).answer, 'ok');
  await assert.rejects(agents.request('cloud', { requestId, text: '@local hi' }));
});

test('a lost cloud response is read by id without repeating the paid post', async (t) => {
  withLocation(t, 'https://page.test/');
  let posts = 0, reads = 0;
  const requestId = crypto.randomUUID();
  const agents = roomAgents({
    configuration: { page_url: location.href },
    fetcher: async (url, options) => {
      if (options.method === 'POST') { posts++; throw Error('connection lost'); }
      if (!/** @type {URL} */ (url).search) return Response.json({ available: true });
      reads++;
      assert.equal(/** @type {URL} */ (url).searchParams.get('requestId'), requestId);
      return Response.json({ answer: 'recovered', requestId });
    },
  });
  await agents.checkCloud();
  assert.equal((await agents.request('cloud', { text: '@cloud hello', requestId })).answer, 'recovered');
  assert.equal(posts, 1);
  assert.equal(reads, 1);
});

test('saving a relayed file to shared files never overwrites, and checks the absent path inside the write', async () => {
  const messageId = crypto.randomUUID();
  const path = `/shared/proposals/${messageId}/hello.py`;
  const content = 'print(42)';
  let entry = null, calls = 0, writer = true;
  const save = reviewedSharedFile({
    session: /** @type {any} any: a partial session that only reads */ ({ readView: async () => ({ query: async () => entry }) }),
    canWrite: () => writer,
    async submit([cmd]) {
      ++calls;
      assert.equal(cmd.topic, 'vfs');
      assert.equal(cmd.command, 'writeFile');
      assert.equal(cmd.input.arguments.onConflict, 'reject');
      assert.equal(cmd.input.arguments.expectedVersion, 0);
      assert.deepEqual(cmd.input.arguments.basedOnReads, { [path]: null });
      entry = { text: content };
    },
  });
  assert.deepEqual(await save({ name: 'hello.py', content, messageId }), { path });
  assert.deepEqual(await save({ name: 'hello.py', content, messageId }), { path }, 'the same file again is a no-op');
  assert.equal(calls, 1);
  entry = { text: 'print(43)' };
  await assert.rejects(save({ name: 'hello.py', content, messageId }), /different file already exists/);
  assert.equal(entry.text, 'print(43)');
  await assert.rejects(save({ name: '../page.tsx', content, messageId }), /simple name/);
  writer = false;
  await assert.rejects(save({ name: 'hello.py', content, messageId }), /access is required/);
  assert.equal(calls, 1);
});
