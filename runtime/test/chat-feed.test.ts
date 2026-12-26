import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatFeed } from '../../session/chat-feed.ts';
import { fake } from '../../scripts/test/helpers/fake.ts';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
  };
}

interface FakeCall {
  name: string;
  input: Record<string, unknown>;
  operationId: string;
}

function fakeBackend({ failFirst = false, storeDespiteFailure = false }: { failFirst?: boolean; storeDespiteFailure?: boolean } = {}) {
  const calls: FakeCall[] = [];
  const stored = new Map<string, unknown>();
  let fail = failFirst;
  return {
    calls, stored,
    describe: () => ({ commands: [{ name: 'agentMessage' }], queries: [{ name: 'agentFeed' }] }),
    async command(name: string, input: unknown, options?: { operationId?: string }) {
      const record = input as Record<string, unknown>;
      const operationId = options?.operationId ?? '';
      calls.push({ name, input: record, operationId });
      if (fail) {
        fail = false;
        if (storeDespiteFailure) stored.set(operationId, record);
        throw Object.assign(new Error('ENDPOINT_CLOSED'), { code: 'ENDPOINT_CLOSED' });
      }
      stored.set(operationId, record);
      return { id: operationId, operationId, stored: true };
    },
    async query(name: string) {
      assert.equal(name, 'agentFeed');
      return { value: { messages: [], activity: [], receipts: {} } };
    },
    operations: {
      async retry(id: string) {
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
  await assert.rejects(
    first.send({ channel: 'chat', to: [], text: 'keep me' }, { operationId: 'op-2' }),
    (err: Error & { operationId?: string }) => err.operationId === 'op-2',
  );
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

test('an undeclared chat command fails plainly instead of falling back to raw topic writes', async () => {
  const backend = fakeBackend();
  backend.describe = () => ({ commands: [{ name: 'other' }], queries: [] });
  const feed = createChatFeed(fake(backend));
  await assert.rejects(
    feed.send({ channel: 'chat', to: [], text: 'x' }),
    (err: Error & { code?: string; status?: number }) => err.code === 'CHAT_COMMAND_UNDECLARED',
  );
  assert.equal(await feed.read(), null);
  assert.equal(backend.calls.length, 0);
});

test('readiness is judged before anyone types: undeclared command or feed, then chat topics the page log lacks', async () => {
  const standard = { commands: [{ name: 'agentMessage' }, { name: 'agentReceipt' }], queries: [{ name: 'agentFeed' }] };
  let released = 0;
  const make = (description: ReturnType<typeof fakeBackend>['describe'] extends () => infer R ? R : never, topics?: string[]) => ({
    ...fakeBackend(),
    describe: () => description,
    ...(topics === undefined ? {} : { readView: async () => ({ topics: [...topics], release: () => { released++; } }) }),
  });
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
