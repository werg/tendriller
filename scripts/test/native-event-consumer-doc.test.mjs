import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { defineApplication } from '@chronolog/peer-session';
import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.mjs';
import { agentRequestCommands, agentRequestQueries } from '../../docs/tutorial/shared/helpers/agent-requests.mjs';
import { pageClient, pageLogHost } from './page-log-fixture.mjs';

// Execute the published example itself: the native API and cleanup contract
// must stay usable without a private package import or an undocumented method.
const guide = await readFile(new URL('../../docs/AGENT_RESTART.md', import.meta.url), 'utf8');
const example = guide.match(/```js\n(\/\/ native-event-consumer-example\n[\s\S]*?)\n```/)[1];
const { consumeNativeEvents } = await import('data:text/javascript;base64,' + Buffer.from(example).toString('base64'));

// A handled cursor names the event it follows: position 1, after `handled-event`
const HANDLED = '1:handled-event';

function fixture(/** @type {{ failRead?: boolean, failCommit?: boolean, cancelOnAcquire?: boolean, staleCursor?: boolean, change?: boolean }} */ { failRead, failCommit, cancelOnAcquire, staleCursor, change } = {}) {
  const owner = new AbortController(), cancellation = new AbortController();
  let released = 0, observed = 0, cursor = HANDLED, committed = 0;
  const failure = Error('Retained failure');
  const session = {
    signal: owner.signal,
    // changes() sends no initial notification: the documented consumer subscribes first, then reads once.
    async *changes() { if (change) yield change; },
    async readView() {
      observed++;
      if (cancelOnAcquire) cancellation.abort(failure);
      return {
        async query(topic, request) {
          assert.equal(topic, 'agent/message');
          assert.deepEqual(request, { query: 'feed', arguments: { cursor: '0', limit: 65 } }, 'reads from the event before the cursor');
          if (failRead) throw failure;
          // A late operation folded in before the handled event moves it: the cursor no longer matches
          const before = staleCursor ? 'late-event' : 'handled-event';
          return { events: [{ id: before }, { id: 'stable-event' }], cursor: '2', hasMore: false };
        },
        async release() { released++; },
      };
    },
  };
  const run = () => consumeNativeEvents(session, { topic: 'agent/message', signal: cancellation.signal,
    loadCursor: () => cursor,
    async commitBatch(batch, { signal }) {
      signal.throwIfAborted();
      if (failCommit) throw failure;
      committed++; cursor = batch.cursor;
    },
  });
  return { run, failure, get released() { return released; }, get observed() { return observed; },
    get cursor() { return cursor; }, get committed() { return committed; } };
}

for (const scenario of ['failRead', 'failCommit', 'cancelOnAcquire', 'staleCursor']) {
  test(`documented event consumer releases its captured view on ${scenario} without advancing handled work`, async () => {
    const f = fixture({ [scenario]: true });
    await assert.rejects(f.run(), (/** @type {Error & { code?: string }} */ error) => scenario === 'staleCursor'
      ? error.code === 'EVENT_CURSOR_STALE' : error === f.failure);
    assert.equal(f.released, 1); assert.equal(f.committed, 0);
    assert.equal(f.cursor, HANDLED);
  });
}

test('documented event consumer reads once after subscribing, then treats a stream that yields nothing and ends as failure', async () => {
  const ended = fixture();
  await assert.rejects(ended.run(), /Event observation ended/);
  assert.equal(ended.released, 1); assert.equal(ended.committed, 1); assert.equal(ended.cursor, '2:stable-event');
});

test('documented event consumer subscribes before its initial read and a change during that read wakes a second pass', async () => {
  const owner = new AbortController(), cancellation = new AbortController(), order = [], batches = [];
  let wake, reads = 0;
  const session = { signal: owner.signal,
    changes({ signal }) { order.push('subscribe'); return { [Symbol.asyncIterator]() { return { next() {
      order.push('next');
      return new Promise((resolve, reject) => { wake = () => resolve({ done: false, value: { kind: 'materialized' } }); signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
    }, async return() { return { done: true }; } }; } }; },
    async readView() {
      order.push('read'); const pass = reads++;
      // The change lands while the first coherent read is in progress; it is not lost.
      if (pass === 0) queueMicrotask(() => wake());
      // The feed grows by one event per pass
      return { async query(_topic, { arguments: { cursor } }) {
        const events = Array.from({ length: pass + 1 }, (_, i) => ({ id: 'pass-' + i })).slice(Number(cursor));
        return { events, cursor: String(pass + 1), hasMore: false };
      }, async release() { order.push('release'); } };
    } };
  const running = consumeNativeEvents(session, { topic: 'agent/message', signal: cancellation.signal, loadCursor: () => undefined,
    commitBatch: batch => { batches.push(batch.cursor); if (batches.length === 2) cancellation.abort(Error('done')); } });
  await assert.rejects(running, error => error === cancellation.signal.reason);
  assert.deepEqual(order.slice(0, 3), ['subscribe', 'next', 'read'], 'the first pending next() exists before the initial read');
  assert.deepEqual(batches, ['1:pass-0', '2:pass-1']);
});

test('documented consumer reads a page log\'s retained feed and resumes its actual cursor', { timeout: 30000 }, async t => {
  const host = pageLogHost();
  t.after(() => host.close());
  const pipe = agentPipe();
  const definition = defineApplication({ id: 'event-consumer-doc', version: '1', commands: agentRequestCommands, queries: agentRequestQueries });
  const session = pageClient(await host.open({ imports: pipe.imports, topics: pipe.topics, definition }), definition);
  for (const text of ['first', 'second']) {
    const operation = await session.command('agentMessage', { channel: 'chat', to: [], text });
    assert.equal((await operation.materialized()).outcome, 'accepted');
  }
  let released = 0, cursor;
  const observed = { signal: session.signal, changes: session.changes.bind(session),
    async readView() {
      const view = await session.readView();
      return { query: view.query.bind(view), async release() { await view.release(); released++; } };
    } };
  for (const expected of [['first', 'second'], []]) {
    const cancellation = new AbortController(), handled = Promise.withResolvers(), events = [];
    const run = consumeNativeEvents(observed, { topic: 'agent/message', signal: cancellation.signal, loadCursor: () => cursor,
      commitBatch(batch) { events.push(...batch.events.map(event => event.payload.text)); cursor = batch.cursor; handled.resolve(); } });
    const ended = assert.rejects(run, error => error === cancellation.signal.reason);
    await handled.promise;
    // Let the local commit finish and its captured view release before cancelling
    // the idle changes wait. This is read/cursor evidence, not external-effect qualification.
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, expected); assert.match(cursor, /^2:/u);
    cancellation.abort(Error('Consumer stopped')); await ended;
  }
  assert.equal(released, 2);
  assert.equal(session.status.phase, 'ready', 'consumer cleanup never closes the owned session');
});
