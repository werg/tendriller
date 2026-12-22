import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatFeed } from '../../session/chat-feed.mjs';

function memoryStorage() {
  const map = new Map();
  return { map, getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k) };
}

function fakeBackend({ failFirst = false, storeDespiteFailure = false, messages = [] } = {}) {
  const calls = [];
  const stored = new Map();
  let fail = failFirst;
  return {
    calls, stored,
    describe: () => ({ commands: [{ name: 'agentMessage' }], queries: [{ name: 'agentFeed' }] }),
    async command(name, input, options) {
      calls.push({ name, input, operationId: options?.operationId });
      if (fail) {
        fail = false;
        if (storeDespiteFailure) stored.set(options.operationId, input);
        throw Object.assign(new Error('ENDPOINT_CLOSED'), { code: 'ENDPOINT_CLOSED' });
      }
      stored.set(options.operationId, input);
      return { id: options.operationId, operationId: options.operationId, stored: true };
    },
    async query(name) {
      assert.equal(name, 'agentFeed');
      return { value: { messages, activity: [], receipts: {} } };
    },
    operations: {
      async retry(id) {
        if (!stored.has(id)) throw Object.assign(new Error('OPERATION_UNKNOWN'), { code: 'OPERATION_UNKNOWN' });
        return { id, operationId: id, stored: true };
      },
      get: () => null,
      async *subscribe() {},
    },
    async *changes() {},
    readView() { throw new Error('the chat feed never re-derives events itself'); },
    events: { publish() { throw new Error('no events.publish fallback'); }, read() { throw new Error('no event paging'); } },
    submit() { throw new Error('no submit fallback'); },
    content: {
      async put(bytes, options) { return { id: `c-${bytes.byteLength}`, visibility: options.visibility }; },
      putBlob() { throw new Error('no putBlob fallback'); },
    },
  };
}

test('an uncertain reply whose operation was stored is confirmed through operations.retry, never sent twice', async () => {
  const backend = fakeBackend({ failFirst: true, storeDespiteFailure: true });
  const feed = createChatFeed(/** @type {any} */ (backend), { storage: memoryStorage(), key: 'k' });
  const result = await feed.send({ channel: 'chat', to: [], text: 'hi' }, { operationId: 'op-1' });
  assert.equal(result.resumed, true);
  assert.equal(backend.calls.length, 1);
  assert.equal(feed.pending, null);
});

test('an unsent intent survives reload and resubmits its exact operation ID and payload once', async () => {
  const storage = memoryStorage();
  const backend = fakeBackend({ failFirst: true });
  const first = createChatFeed(/** @type {any} */ (backend), { storage, key: 'k' });
  await assert.rejects(first.send({ channel: 'chat', to: [], text: 'keep me' }, { operationId: 'op-2' }), (/** @type {any} */ err) => err.operationId === 'op-2');
  const reloaded = createChatFeed(/** @type {any} */ (backend), { storage, key: 'k' });
  const unsent = await reloaded.reconcile();
  assert.equal(unsent?.operationId, 'op-2');
  // A changed payload passed with the retained ID never replaces the original intent.
  const result = await reloaded.send({ channel: 'chat', to: [], text: 'edited' }, { operationId: 'op-2' });
  assert.equal(result.resumed, false);
  assert.deepEqual(backend.calls.map(c => [c.operationId, c.input.text]), [['op-2', 'keep me'], ['op-2', 'keep me']]);
  assert.equal(storage.map.size, 0);
  // A fresh operation ID is an ordinary new send.
  await reloaded.send({ channel: 'chat', to: [], text: 'again' }, { operationId: 'op-3' });
  assert.equal(backend.calls.length, 3);
});

test('reconcile clears a retained send that was stored before the reload', async () => {
  const storage = memoryStorage();
  const backend = fakeBackend({ failFirst: true, storeDespiteFailure: true });
  storage.setItem('k', JSON.stringify({ operationId: 'op-4', payload: { channel: 'chat', to: [], text: 'x' }, createdAt: 1 }));
  backend.stored.set('op-4', {});
  const feed = createChatFeed(/** @type {any} */ (backend), { storage, key: 'k' });
  assert.equal(await feed.reconcile(), null);
  assert.equal(storage.map.size, 0);
});

test('the feed is the declared agentFeed snapshot, with no event-paging cap', async () => {
  const messages = Array.from({ length: 5000 }, (_, i) => ({ author: 'a'.repeat(64), operationId: `m${i}`, text: `m${i}` }));
  const feed = createChatFeed(/** @type {any} */ (fakeBackend({ messages })));
  const snapshot = await feed.read();
  assert.equal(snapshot.messages.length, 5000, 'history beyond 4096 events is kept');
  assert.equal(snapshot.messages.at(-1).text, 'm4999');
});

test('an undeclared chat command fails plainly instead of falling back to raw topic writes', async () => {
  const backend = fakeBackend();
  backend.describe = () => ({ commands: [{ name: 'other' }], queries: [] });
  const feed = createChatFeed(/** @type {any} */ (backend));
  await assert.rejects(feed.send({ channel: 'chat', to: [], text: 'x' }), (/** @type {any} */ err) => err.code === 'CHAT_COMMAND_UNDECLARED');
  assert.equal(await feed.read(), null);
  assert.equal(backend.calls.length, 0);
});

test('attachments use the one content.put path with the log visibility', async () => {
  const backend = fakeBackend();
  backend.genesis = { privateLog: false };
  const stored = await createChatFeed(/** @type {any} */ (backend)).putAttachment(new Uint8Array(3), { mediaType: 'image/png' });
  assert.deepEqual(stored, { contentId: 'c-3', ref: { id: 'c-3', visibility: 'public' } });
});

test('readiness is judged before anyone types: undeclared command or feed, then chat topics the page log lacks', async () => {
  const standard = { commands: [{ name: 'agentMessage' }, { name: 'agentReceipt' }], queries: [{ name: 'agentFeed' }] };
  let released = 0;
  // A page log's read view names its active topics
  const make = (description, topics) => ({ ...fakeBackend(), describe: () => description,
    ...(topics === undefined ? {} : { readView: async () => ({ topics: [...topics], release: () => { released++; } }) }) });
  assert.deepEqual({ ...await createChatFeed(/** @type {any} */ (make({ commands: [{ name: 'putNote' }], queries: [] }))).readiness() }, { ready: false, reason: 'command_undeclared', missing: ['agentMessage'] });
  assert.deepEqual({ ...await createChatFeed(/** @type {any} */ (make({ commands: [{ name: 'agentMessage' }], queries: [] }))).readiness() }, { ready: false, reason: 'feed_undeclared', missing: ['agentFeed'] });
  const unbound = await createChatFeed(/** @type {any} */ (make(standard, ['notes']))).readiness();
  assert.deepEqual({ ...unbound }, { ready: false, reason: 'topic_unbound', missing: ['agent/message'] });
  assert.equal((await createChatFeed(/** @type {any} */ (make(standard, ['notes', 'agent/message']))).readiness()).ready, true);
  assert.equal(released, 2, 'each check releases its view');
  // A backend without views, an unreadable view, or a page mapping the chat onto its own topics is judged by the definition alone.
  assert.equal((await createChatFeed(/** @type {any} */ (make(standard))).readiness()).ready, true);
  assert.equal((await createChatFeed(/** @type {any} */ ({ ...fakeBackend(), describe: () => standard, readView: async () => { throw new Error('denied'); } })).readiness()).ready, true);
  assert.equal((await createChatFeed(/** @type {any} */ (make({ commands: [{ name: 'agentMessage' }], queries: [{ name: 'agentFeed' }] }, ['custom_chat_log']))).readiness()).ready, true);
});

test('readiness does not call an unreadable private registry unbound', async () => {
  const standard = { commands: [{ name: 'agentMessage' }, { name: 'agentReceipt' }], queries: [{ name: 'agentFeed' }] };
  const backend = {
    ...fakeBackend(),
    describe: () => standard,
    topic: name => {
      if (name === '$reducers') return { topics: {} };
      if (name === '$keys') return { groups: { default: {} } };
      throw new Error('not accessible to this participant');
    },
  };
  const expected = { ready: true, reason: null, missing: [] };
  assert.deepEqual(await createChatFeed(/** @type {any} */ (backend)).readiness(), expected);
  const nullForUnreadable = name => name === 'chronolog.reducers.default' ? null : backend.topic(name);
  assert.deepEqual(await createChatFeed(/** @type {any} */ ({ ...backend, topic: nullForUnreadable })).readiness(), expected);
});
