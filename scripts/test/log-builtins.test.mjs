// What a page tab shows while it waits on a heavy builtin (session/log-builtins.mjs): only loads a
// fold or read needed, never a prefetch nobody waits on; retry loads again and lets the page's
// folds try the fact they stopped at. A fake BuiltinRuntime stands in for Chronolog's.
import assert from 'node:assert/strict';
import test from 'node:test';
import { builtinExtensions, waitedBuiltins, watchWaitedBuiltins } from '../../session/log-builtins.mjs';

function fakeRuntime() {
  const states = new Map(), listeners = new Set(), uses = new Set();
  const ready = new Set();
  let loads = 0, failNext = false;
  const emit = () => { for (const fn of listeners) fn(); };
  return {
    loads: () => loads,
    failNext() { failNext = true; },
    set(builtin, entry) { states.set(`${entry.kind ?? 'code'}:${builtin}`, { key: builtin, kind: 'code', builtin, label: builtin, loadedBytes: 0, totalBytes: null, reason: 'required', error: null, ...entry }); if (entry.phase === 'ready') ready.add(builtin); emit(); },
    use(builtin) { for (const fn of uses) fn(builtin, 'log'); },
    state: () => [...states.values()],
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    onUse(fn) { uses.add(fn); return () => uses.delete(fn); },
    ready: builtin => ready.has(builtin) ? {} : undefined,
    async load(builtin) {
      loads += 1;
      this.set(builtin, { phase: 'fetching' });
      if (failNext) { failNext = false; this.set(builtin, { phase: 'failed', error: 'BUILTIN_FETCH_FAILED:503' }); throw Error('BUILTIN_FETCH_FAILED:503'); }
      this.set(builtin, { phase: 'ready', loadedBytes: 10, totalBytes: 10 });
      return {};
    },
  };
}

test('a prefetch nobody waits on shows nothing, a required load shows until ready, and a use joins a running prefetch', () => {
  const runtime = fakeRuntime();
  const seen = [];
  const watch = watchWaitedBuiltins(/** @type {any} */ (runtime), { onChange: view => seen.push(view) });
  runtime.set('chronolog:sqlite', { phase: 'fetching', reason: 'declared' });
  runtime.set('chronolog:sqlite', { phase: 'failed', reason: 'declared', error: 'BUILTIN_FETCH_FAILED:503' });
  assert.deepEqual(watch.state(), []);
  assert.deepEqual(seen, []);

  runtime.set('chronolog:sqlite', { phase: 'fetching', reason: 'required', loadedBytes: 1, totalBytes: 4 });
  assert.deepEqual(watch.state(), [{ builtin: 'chronolog:sqlite', label: 'SQL', phase: 'fetching', loadedBytes: 1, totalBytes: 4, error: null }]);
  runtime.set('chronolog:sqlite', { phase: 'ready', loadedBytes: 4, totalBytes: 4 });
  assert.deepEqual(watch.state(), []);
  assert.deepEqual(seen.map(view => view.map(v => v.phase)), [['fetching'], []]);

  // The machine prefetches (`recent`), then a fold needs it: it shows from the use on
  runtime.set('chronolog:machine', { phase: 'fetching', reason: 'recent' });
  assert.deepEqual(watch.state(), []);
  runtime.use('chronolog:machine');
  assert.equal(watch.state()[0].label, 'the Linux machine');
  watch.close();
});

test('code and content of one builtin add up, and a cancelled content prefetch is no failure', () => {
  const view = waitedBuiltins([
    /** @type {any} */ ({ kind: 'code', builtin: 'chronolog:machine', phase: 'ready', loadedBytes: 2, totalBytes: 2 }),
    /** @type {any} */ ({ kind: 'content', builtin: 'chronolog:machine', phase: 'fetching', loadedBytes: 30, totalBytes: 50 }),
    /** @type {any} */ ({ kind: 'content', builtin: 'chronolog:machine', phase: 'failed', loadedBytes: 0, totalBytes: 0, error: 'aborted' }),
  ], new Set(['chronolog:machine']));
  assert.deepEqual(view, [{ builtin: 'chronolog:machine', label: 'the Linux machine', phase: 'fetching', loadedBytes: 32, totalBytes: 52, error: null }]);
  assert.equal(waitedBuiltins([/** @type {any} */ ({ kind: 'code', builtin: 'chronolog:sqlite', phase: 'fetching', loadedBytes: 1, totalBytes: null })], new Set(['chronolog:sqlite']))[0].totalBytes, null);
});

test('the owner methods push what the tab shows; retry loads again and syncs, and a failed retry rejects with the code', async () => {
  const runtime = fakeRuntime();
  let syncs = 0;
  const /** @type {any} */ ext = builtinExtensions(/** @type {any} */ ({ builtins: /** @type {any} */ (runtime), sync: async () => { syncs += 1; } }));
  assert.deepEqual(ext.access, { 'builtins.state': 'read', 'builtins.retry': 'read' });
  const pushed = [];
  const stop = ext.subscribe(message => pushed.push(message));
  runtime.set('chronolog:sqlite', { phase: 'failed', error: 'BUILTIN_FETCH_FAILED:503' });
  assert.deepEqual(pushed.at(-1), { topic: 'builtins', state: [{ builtin: 'chronolog:sqlite', label: 'SQL', phase: 'failed', loadedBytes: 0, totalBytes: null, error: 'BUILTIN_FETCH_FAILED:503' }] });

  runtime.failNext();
  await assert.rejects(ext.methods['builtins.retry']('chronolog:sqlite'), /BUILTIN_FETCH_FAILED:503/u);
  assert.equal(syncs, 0);
  assert.equal(ext.methods['builtins.state']()[0].phase, 'failed');

  assert.deepEqual(await ext.methods['builtins.retry']('chronolog:sqlite'), []);
  assert.equal(syncs, 1);
  assert.deepEqual(pushed.at(-1), { topic: 'builtins', state: [] });
  await assert.rejects(ext.methods['builtins.retry']('chronolog:other'), { code: 'BUILTIN_UNKNOWN' });
  stop();
  ext.close();
  // A session whose application has no runtime offers nothing
  assert.deepEqual(builtinExtensions(/** @type {any} */ ({})).methods, {});
});
