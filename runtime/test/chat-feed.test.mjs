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
  const feed = createChatFeed(backend, { storage: memoryStorage(), key: 'k' });
  const result = await feed.send({ channel: 'chat', to: [], text: 'hi' }, { operationId: 'op-1' });
  assert.equal(result.resumed, true);
  assert.equal(backend.calls.length, 1);
  assert.equal(feed.pending, null);
});

test('an unsent intent survives reload and resubmits its exact operation ID and payload once', async () => {
  const storage = memoryStorage();
  const backend = fakeBackend({ failFirst: true });
  const first = createChatFeed(backend, { storage, key: 'k' });
  await assert.rejects(first.send({ channel: 'chat', to: [], text: 'keep me' }, { operationId: 'op-2' }), err => err.operationId === 'op-2');
  const reloaded = createChatFeed(backend, { storage, key: 'k' });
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
  const feed = createChatFeed(backend, { storage, key: 'k' });
  assert.equal(await feed.reconcile(), null);
  assert.equal(storage.map.size, 0);
});

test('the feed is the declared agentFeed snapshot, with no event-paging cap', async () => {
  const messages = Array.from({ length: 5000 }, (_, i) => ({ author: 'a'.repeat(64), operationId: `m${i}`, text: `m${i}` }));
  const feed = createChatFeed(fakeBackend({ messages }));
  const snapshot = await feed.read();
  assert.equal(snapshot.messages.length, 5000, 'history beyond 4096 events is kept');
  assert.equal(snapshot.messages.at(-1).text, 'm4999');
});

test('an undeclared chat command fails plainly instead of falling back to raw topic writes', async () => {
  const backend = fakeBackend();
  backend.describe = () => ({ commands: [{ name: 'other' }], queries: [] });
  const feed = createChatFeed(backend);
  await assert.rejects(feed.send({ channel: 'chat', to: [], text: 'x' }), err => err.code === 'CHAT_COMMAND_UNDECLARED');
  assert.equal(await feed.read(), null);
  assert.equal(backend.calls.length, 0);
});

test('attachments use the one content.put path with the log visibility', async () => {
  const backend = fakeBackend();
  backend.genesis = { privateLog: false };
  const stored = await createChatFeed(backend).putAttachment(new Uint8Array(3), { mediaType: 'image/png' });
  assert.deepEqual(stored, { contentId: 'c-3', ref: { id: 'c-3', visibility: 'public' } });
});

test('readiness is judged before anyone types: undeclared command or feed, then unbound chat topics of the standard pipe', async () => {
  const standard = { commands: [{ name: 'agentMessage' }, { name: 'agentReceipt' }], queries: [{ name: 'agentFeed' }] };
  const make = (description, reducers) => ({ ...fakeBackend(), genesis: { privateLog: false }, describe: () => description, ...(reducers === undefined ? {} : { topic: async name => name === '$reducers' ? reducers : null }) });
  assert.deepEqual({ ...await createChatFeed(make({ commands: [{ name: 'putNote' }], queries: [] })).readiness() }, { ready: false, reason: 'command_undeclared', missing: ['agentMessage'] });
  assert.deepEqual({ ...await createChatFeed(make({ commands: [{ name: 'agentMessage' }], queries: [] })).readiness() }, { ready: false, reason: 'feed_undeclared', missing: ['agentFeed'] });
  const unbound = await createChatFeed(make(standard, { topics: { notes: { module: 'app/notes' } } })).readiness();
  assert.deepEqual({ ...unbound }, { ready: false, reason: 'topic_unbound', missing: ['agent/message', 'agent/receipt'] });
  const half = await createChatFeed(make(standard, { topics: { 'agent/message': {} } })).readiness();
  assert.deepEqual([...half.missing], ['agent/receipt']);
  assert.equal((await createChatFeed(make(standard, { topics: { 'agent/message': {}, 'agent/receipt': {} } })).readiness()).ready, true);
  // Bindings are read fresh: a live `$reducers` publication makes the same feed ready.
  let reducers = { topics: {} };
  const live = createChatFeed({ ...fakeBackend(), genesis: { privateLog: false }, describe: () => standard, topic: async name => name === '$reducers' ? reducers : null });
  assert.equal((await live.readiness()).ready, false);
  reducers = { topics: { 'agent/message': {}, 'agent/receipt': {} } };
  assert.equal((await live.readiness()).ready, true);
  // Unreadable bindings, or a page mapping the chat onto its own topics, are judged by the definition alone.
  assert.equal((await createChatFeed({ ...fakeBackend(), describe: () => standard, topic: async () => { throw new Error('denied'); } }).readiness()).ready, true);
  assert.equal((await createChatFeed(make({ commands: [{ name: 'agentMessage' }], queries: [{ name: 'agentFeed' }] }, { topics: { custom_chat_log: {} } })).readiness()).ready, true);
});

test('readiness sees encrypted chat bindings without publishing them to the public control registry', async () => {
  const standard = { commands: [{ name: 'agentMessage' }, { name: 'agentReceipt' }], queries: [{ name: 'agentFeed' }] };
  const group = 'e'.repeat(64);
  const registry = {
    '$reducers': { topics: {} },
    '$keys': { groups: { default: {}, [group]: {} } },
    'chronolog.reducers.default': { topics: { 'agent/message': { module: 'app/session-events' } } },
    [`chronolog.reducers.${group}`]: { topics: { 'agent/receipt': {}, [`g.${'f'.repeat(64)}.agent/receipt`]: {} } },
  };
  let released = 0;
  const feed = createChatFeed({
    ...fakeBackend(),
    describe: () => standard,
    readView: async () => ({ topic: name => registry[name] ?? null, release: () => { released++; } }),
    topic: () => { assert.fail('Read bindings at the captured revision'); },
  });
  assert.deepEqual(await feed.readiness(), { ready: false, reason: 'topic_unbound', missing: ['agent/receipt'] });
  registry[`chronolog.reducers.${group}`].topics[`g.${group}.agent/receipt`] = { module: 'app/session-events' };
  assert.deepEqual(await feed.readiness(), { ready: true, reason: null, missing: [] });
  assert.deepEqual(registry.$reducers.topics, {});
  assert.equal(released, 2);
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
  assert.deepEqual(await createChatFeed(backend).readiness(), expected);
  const nullForUnreadable = name => name === 'chronolog.reducers.default' ? null : backend.topic(name);
  assert.deepEqual(await createChatFeed({ ...backend, topic: nullForUnreadable }).readiness(), expected);
});
