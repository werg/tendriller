import assert from 'node:assert/strict';
import test from 'node:test';
import { createWatchConsumerView } from '../first-app-publication.mjs';
import { watchSession } from '../../tools/cli/lib/session.mjs';
import { fake } from './helpers/fake.mjs';

const command = (opId, text) => ({ opId, parts: [{ topic: 'notes', command: 'add', input: { command: 'add', arguments: { text } } }] });
const snapshot = (events, cursor) => ({ kind: 'snapshot', revision: { digest: 'a'.repeat(64) }, events, cursor, hasMore: false });

test('status lines carry no events; snapshots accumulate settled commands', () => {
  const view = createWatchConsumerView();
  assert.equal(view.accept({ kind: 'status', status: { canAuthor: true } }), null);
  view.accept(JSON.stringify(snapshot([command('one', 'browser note')], 'c1')));
  assert.equal(view.observed('browser note'), true);
  assert.equal(view.observed('missing'), false);
  assert.equal(view.batches.length, 1, 'only event batches count as consumer progress');
});

test('only the current line shapes are accepted: no legacy batch, reset, unknown kind or cursorless snapshot', () => {
  const view = createWatchConsumerView();
  assert.throws(() => view.accept({ events: [], cursor: 'legacy' }), /UNKNOWN_LINE_KIND/);
  assert.throws(() => view.accept({ kind: 'reset', events: [], cursor: null }), /UNKNOWN_LINE_KIND/);
  assert.throws(() => view.accept({ ...snapshot([], 'x'), cursor: null }), /opaque cursor/);
  assert.throws(() => view.accept([]), /non-object/);
  const bounded = createWatchConsumerView({ limit: 2 });
  bounded.accept(snapshot([], 'one')); bounded.accept(snapshot([], 'two'));
  assert.throws(() => bounded.accept(snapshot([], 'three')), /BATCH_LIMIT/);
});

test('the consumer accepts the real watch stream as the settled history grows', async () => {
  const settled = [command('one', 'browser note')];
  const grew = Promise.withResolvers(), stop = new AbortController();
  const session = { signal: new AbortController().signal, status: { canAuthor: true }, revision: { digest: 'a'.repeat(64) },
    async *changes(/** @type {{ signal?: AbortSignal }} */ { signal }) {
      await Promise.race([grew.promise, new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))]);
      if (!signal.aborted) yield { kind: /** @type {const} */ ('materialized') };
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
    async history(/** @type {{ cursor?: any }} */ { cursor } = {}) {
      const from = cursor === undefined ? 0 : Number(cursor);
      return { commands: settled.slice(from), next: String(settled.length), more: false };
    } };
  const view = createWatchConsumerView(), kinds = [];
  const running = watchSession(/** @type {Parameters<typeof watchSession>[0]} a partial attachment */ (fake({ session })), value => {
    const row = /** @type {{ kind: string }} */ (value);
    kinds.push(row.kind); view.accept(value);
    if (view.observed('browser note') && !view.observed('native note')) { settled.push(command('two', 'native note')); grew.resolve(); }
  }, { signal: stop.signal, events: true, topics: ['notes'] });
  for (let i = 0; i < 200 && !view.observed('native note'); i++) await new Promise(resolve => setTimeout(resolve, 5));
  stop.abort(Object.assign(Error('Invocation interrupted'), { code: 'invocation_interrupted' }));
  await running.catch(() => {});
  assert.deepEqual(kinds, ['snapshot', 'snapshot'], 'events mode emits settled pages, never status lines');
  assert.equal(view.observed('browser note'), true);
  assert.equal(view.observed('native note'), true);
});
