// What a page tab shows while it waits on a heavy builtin (session/log-builtins.ts): only loads a
// fold or read needed, never a prefetch nobody waits on; retry loads again and lets the page's
// folds try the fact they stopped at. A fake BuiltinRuntime stands in for Chronolog's.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { RuntimeLoadReason } from '@chronolog/peer-session';
import { builtinExtensions, watchWaitedBuiltins, type BuiltinsNotice, type ProvidedBuiltin, type WaitedBuiltin } from '../../session/log-builtins.ts';
import { fake } from './helpers/fake.ts';
import { present } from './helpers/present.ts';

interface BuiltinEntry {
  key: string;
  builtin: ProvidedBuiltin;
  label: string;
  phase: 'fetching' | 'compiling' | 'ready' | 'failed';
  loadedBytes: number;
  totalBytes: number | null;
  reason: RuntimeLoadReason;
  error: string | null;
}

type UseListener = (builtin: ProvidedBuiltin, logId: string | null) => void;

function fakeRuntime() {
  const states = new Map<string, BuiltinEntry>();
  const listeners = new Set<() => void>();
  const uses = new Set<UseListener>();
  const ready = new Set<string>();
  let loads = 0;
  let failNext = false;
  const emit = (): void => { for (const fn of listeners) fn(); };
  return {
    loads: () => loads,
    failNext() { failNext = true; },
    set(builtin: ProvidedBuiltin, entry: Partial<BuiltinEntry> & Pick<BuiltinEntry, 'phase'>) {
      const full: BuiltinEntry = {
        key: builtin,
        builtin,
        label: builtin,
        loadedBytes: 0,
        totalBytes: null,
        reason: 'required',
        error: null,
        ...entry,
      };
      states.set(builtin, full);
      if (entry.phase === 'ready') ready.add(builtin);
      emit();
    },
    use(builtin: ProvidedBuiltin) { for (const fn of uses) fn(builtin, 'log'); },
    state: () => [...states.values()],
    subscribe(fn: (states: readonly BuiltinEntry[]) => void) { const wrap = () => fn([...states.values()]); listeners.add(wrap); return () => { listeners.delete(wrap); }; },
    onUse(fn: UseListener) { uses.add(fn); return () => { uses.delete(fn); }; },
    ready: (builtin: ProvidedBuiltin) => (ready.has(builtin) ? {} : undefined),
    async load(builtin: ProvidedBuiltin) {
      loads += 1;
      this.set(builtin, { phase: 'fetching' });
      if (failNext) {
        failNext = false;
        this.set(builtin, { phase: 'failed', error: 'BUILTIN_FETCH_FAILED:503' });
        throw Error('BUILTIN_FETCH_FAILED:503');
      }
      this.set(builtin, { phase: 'ready', loadedBytes: 10, totalBytes: 10 });
      return {};
    },
  };
}

test('a prefetch nobody waits on shows nothing, a required load shows until ready, and a use joins a running prefetch', () => {
  const runtime = fakeRuntime();
  const seen: Array<readonly WaitedBuiltin[]> = [];
  const watch = watchWaitedBuiltins(fake(runtime), { onChange: view => seen.push(view) });
  runtime.set('chronolog:sqlite', { phase: 'fetching', reason: 'declared' });
  runtime.set('chronolog:sqlite', { phase: 'failed', reason: 'declared', error: 'BUILTIN_FETCH_FAILED:503' });
  assert.deepEqual(watch.state(), []);
  assert.deepEqual(seen, []);

  runtime.set('chronolog:sqlite', { phase: 'fetching', reason: 'required', loadedBytes: 1, totalBytes: 4 });
  assert.deepEqual(watch.state(), [{ builtin: 'chronolog:sqlite', label: 'SQL', phase: 'fetching', loadedBytes: 1, totalBytes: 4, error: null }]);
  runtime.set('chronolog:sqlite', { phase: 'ready', loadedBytes: 4, totalBytes: 4 });
  assert.deepEqual(watch.state(), []);
  assert.deepEqual(seen.map((view: readonly WaitedBuiltin[]) => view.map(v => v.phase)), [['fetching'], []]);

  // A prefetch (`recent`), then a fold needs it: it shows from the use on
  const watch2 = watchWaitedBuiltins(fake(fakeRuntime()), { onChange: () => {} });
  const runtime2 = fakeRuntime();
  const watchJoin = watchWaitedBuiltins(fake(runtime2), { onChange: () => {} });
  runtime2.set('chronolog:sqlite', { phase: 'fetching', reason: 'recent' });
  assert.deepEqual(watchJoin.state(), []);
  runtime2.use('chronolog:sqlite');
  assert.equal(watchJoin.state()[0].label, 'SQL');
  watch2.close();
  watchJoin.close();
  watch.close();
});

test('the owner methods push what the tab shows; retry loads again and syncs, and a failed retry rejects with the code', async () => {
  const runtime = fakeRuntime();
  let syncs = 0;
  const ext = builtinExtensions(fake({ builtins: runtime, sync: async () => { syncs += 1; } }));
  const pushed: BuiltinsNotice[] = [];
  const stop = ext.subscribe(message => pushed.push(message));
  runtime.set('chronolog:sqlite', { phase: 'failed', error: 'BUILTIN_FETCH_FAILED:503' });
  assert.deepEqual(pushed.at(-1), {
    topic: 'builtins',
    state: [{ builtin: 'chronolog:sqlite', label: 'SQL', phase: 'failed', loadedBytes: 0, totalBytes: null, error: 'BUILTIN_FETCH_FAILED:503' }],
  });

  const retry = present(ext.methods['builtins.retry']);
  const state = present(ext.methods['builtins.state']);
  runtime.failNext();
  await assert.rejects(retry('chronolog:sqlite'), /BUILTIN_FETCH_FAILED:503/u);
  assert.equal(syncs, 0);
  assert.equal(state()[0].phase, 'failed');

  assert.deepEqual(await retry('chronolog:sqlite'), []);
  assert.equal(syncs, 1);
  assert.deepEqual(pushed.at(-1), { topic: 'builtins', state: [] });
  await assert.rejects(retry('chronolog:other'), { code: 'BUILTIN_UNKNOWN' });
  stop();
  ext.close();
});
