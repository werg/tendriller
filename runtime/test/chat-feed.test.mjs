import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatFeed } from '../../session/chat-feed.mjs';
import { fake } from '../../scripts/test/helpers/fake.mjs';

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
  const feed = createChatFeed(fake(backend), { storage: memoryStorage(), key: 'k' });
  const result = await feed.send({ channel: 'chat', to: [], text: 'hi' }, { operationId: 'op-1' });
  assert.equal(result.resumed, true);
  assert.equal(backend.calls.length, 1);
  assert.equal(feed.pending, null);
});

test('an unsent intent survives reload and resubmits its exact operation ID and payload once', async () => {
  const storage = memoryStorage();
  const backend = fakeBackend({ failFirst: true });
  const first = createChatFeed(fake(backend), { storage, key: 'k' });
  await assert.rejects(first.send({ channel: 'chat', to: [], text: 'keep me' }, { operationId: 'op-2' }), (/** @type {Error & { operationId?: string }} */ err) => err.operationId === 'op-2');
  const reloaded = createChatFeed(fake(backend), { storage, key: 'k' });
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
  const feed = createChatFeed(fake(backend), { storage, key: 'k' });
  assert.equal(await feed.reconcile(), null);
  assert.equal(storage.map.size, 0);
});

test('the feed is the declared agentFeed snapshot, with no event-paging cap', async () => {
  const messages = Array.from({ length: 5000 }, (_, i) => ({ author: 'a'.repeat(64), operationId: `m${i}`, text: `m${i}` }));
  const feed = createChatFeed(fake(fakeBackend({ messages })));
  const snapshot = await feed.read();
  assert.equal(snapshot.messages.length, 5000, 'history beyond 4096 events is kept');
  assert.equal(snapshot.messages.at(-1).text, 'm4999');
});

test('an undeclared chat command fails plainly instead of falling back to raw topic writes', async () => {
  const backend = fakeBackend();
  backend.describe = () => ({ commands: [{ name: 'other' }], queries: [] });
  const feed = createChatFeed(fake(backend));
  await assert.rejects(feed.send({ channel: 'chat', to: [], text: 'x' }), (/** @type {Error & { code?: string, status?: number }} */ err) => err.code === 'CHAT_COMMAND_UNDECLARED');
  assert.equal(await feed.read(), null);
  assert.equal(backend.calls.length, 0);
});

test('attachments use the one content.put path and leave their visibility to the page', async () => {
  const backend = fakeBackend();
  const stored = await createChatFeed(fake(backend)).putAttachment(new Uint8Array(3), { mediaType: 'image/png' });
  assert.deepEqual(stored, { contentId: 'c-3', ref: { id: 'c-3', visibility: undefined } });
});

test('readiness is judged before anyone types: undeclared command or feed, then chat topics the page log lacks', async () => {
  const standard = { commands: [{ name: 'agentMessage' }, { name: 'agentReceipt' }], queries: [{ name: 'agentFeed' }] };
  let released = 0;
  // A page log's read view names its active topics
  const make = (description, topics) => ({ ...fakeBackend(), describe: () => description,
    ...(topics === undefined ? {} : { readView: async () => ({ topics: [...topics], release: () => { released++; } }) }) });
  assert.deepEqual({ ...await createChatFeed(fake(make({ commands: [{ name: 'putNote' }], queries: [] }))).readiness() }, { ready: false, reason: 'command_undeclared', missing: ['agentMessage'] });
  assert.deepEqual({ ...await createChatFeed(fake(make({ commands: [{ name: 'agentMessage' }], queries: [] }))).readiness() }, { ready: false, reason: 'feed_undeclared', missing: ['agentFeed'] });
  const unbound = await createChatFeed(fake(make(standard, ['notes']))).readiness();
  assert.deepEqual({ ...unbound }, { ready: false, reason: 'topic_unbound', missing: ['agent/message'] });
  assert.equal((await createChatFeed(fake(make(standard, ['notes', 'agent/message']))).readiness()).ready, true);
  assert.equal(released, 2, 'each check releases its view');
  // A backend without views, an unreadable view, or a page mapping the chat onto its own topics is judged by the definition alone.
  assert.equal((await createChatFeed(fake(make(standard))).readiness()).ready, true);
  assert.equal((await createChatFeed(fake({ ...fakeBackend(), describe: () => standard, readView: async () => { throw new Error('denied'); } })).readiness()).ready, true);
  assert.equal((await createChatFeed(fake(make({ commands: [{ name: 'agentMessage' }], queries: [{ name: 'agentFeed' }] }, ['custom_chat_log']))).readiness()).ready, true);
});

test('readiness does not call an unreadable private registry unbound', async () => {
  const standard = { commands: [{ name: 'agentMessage' }, { name: 'agentReceipt' }], queries: [{ name: 'agentFeed' }] };
  const expected = { ready: true, reason: null, missing: [] };
  // A view that names no topics, then one that may not be read at all: neither says a topic is unbound.
  let released = 0;
  const unnamed = { ...fakeBackend(), describe: () => standard, readView: async () => ({ release: () => { released++; } }) };
  assert.deepEqual(await createChatFeed(fake(unnamed)).readiness(), expected);
  assert.equal(released, 1, 'the check releases its view');
  const refused = { ...unnamed, readView: async () => { throw new Error('not accessible to this participant'); } };
  assert.deepEqual(await createChatFeed(fake(refused)).readiness(), expected);
});
