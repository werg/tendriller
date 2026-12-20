import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveView } from '@chronolog/peer-session';
import { currentSnapshotReads, zeroRecordState } from '../../docs/tutorial/shared/helpers/persisted-view.mjs';

// The real public live view, with Worker-like read replies held at a deterministic boundary.
// Each read captures its coherent revision/value before waiting; transport status and later
// data may change while that older reply is in flight.
function fixture(t, { history = 'catching-up', value = [], digest = 'empty', basis = 'replayed' } = {}) {
  const reads = [], waiting = new Map(), changes = new Set(), painted = [];
  let current = { value, digest, basis }, shown;
  const source = {
    status: { database: 'ready', extensions: { history } },
    onStatus: () => () => {},
    onChange(listener) { changes.add(listener); return () => changes.delete(listener); },
    readView(options) {
      const captured = current, revision = { digest: captured.digest, eventsFrom: 0, basis: { state: captured.basis, control: 'replayed' } };
      let release;
      const promise = new Promise(resolve => { release = () => resolve({ revision, query: async () => captured.value, release() {} }); });
      reads.push({ options, release });
      waiting.get(reads.length)?.(reads.at(-1));
      return promise;
    },
  };
  const barrier = currentSnapshotReads(source);
  const live = createLiveView(barrier, view => view.query());
  live.subscribe(snapshot => { shown = snapshot; painted.push({ value: snapshot.value, state: zeroRecordState(barrier.historyFor(snapshot)).kind }); });
  t.after(() => live.close());
  return {
    reads, painted, barrier, live,
    get shown() { return shown; },
    get state() { return zeroRecordState(barrier.historyFor(shown)).kind; },
    history(next) { source.status.extensions.history = next; return barrier.updateHistory(next); },
    data(value, digest, basis = 'replayed') { current = { value, digest, basis }; },
    changed() { for (const listener of changes) listener({ kind: 'materialized' }); },
    read(number) { return reads[number - 1] ? Promise.resolve(reads[number - 1]) : new Promise(resolve => waiting.set(number, resolve)); },
  };
}

test('a pre-current empty reply cannot claim emptiness, and the newer nonempty view stays visible', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const old = await f.read(1);
  assert.equal(f.history('current'), true);
  f.data(['first', 'second'], 'complete');
  const refreshed = f.barrier.refresh(f.live);
  old.release();
  const fresh = await f.read(2);
  assert.deepEqual(f.painted, [{ value: [], state: 'syncing' }], 'delivery after current does not certify a read begun before current');
  assert.equal(f.state, 'syncing');
  // A page log's readView has one mode, its current fold with the provisional tail: the live view
  // asks for nothing slower, and only the claim of emptiness waits
  assert.deepEqual(fresh.options ?? {}, {}, 'the live view keeps its prompt read');
  fresh.release();
  await refreshed;
  assert.deepEqual(f.shown.value, ['first', 'second']);
  assert.deepEqual(f.painted.at(-1), { value: ['first', 'second'], state: 'empty' });
  assert.equal(f.painted.some(item => item.value.length === 0 && item.state === 'empty'), false);
});

test('an unchanged genuinely empty revision clears the barrier without another change or notification', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const old = await f.read(1);
  f.history('current');
  const refreshed = f.barrier.refresh(f.live);
  old.release();
  const fresh = await f.read(2);
  assert.equal(f.state, 'syncing');
  fresh.release();
  await refreshed;
  assert.equal(f.state, 'empty');
  assert.deepEqual(f.shown.value, []);
  assert.equal(f.shown.revision.digest, 'empty');
  assert.equal(f.painted.at(-1).state, 'empty', 'refresh must overcome the live view\'s identical-revision notification dedup');
  assert.equal(f.reads.length, 2);
});

test('a later history transition invalidates an in-flight current read and does not hide its nonempty value', { timeout: 5000 }, async t => {
  const f = fixture(t, { history: 'current', value: ['kept'], digest: 'kept' });
  const old = await f.read(1);
  const refreshed = f.barrier.refresh(f.live);
  f.history('unknown');
  old.release();
  await refreshed;
  assert.deepEqual(f.shown.value, ['kept']);
  assert.equal(f.state, 'unknown');
  assert.equal(f.painted.at(-1).state, 'unknown');
  assert.equal(f.reads.length, 1);
});

test('a saved snapshot or a provisional presentation cannot certify current emptiness; a replayed read can', { timeout: 5000 }, async t => {
  const f = fixture(t, { basis: 'provisional' });
  const first = await f.read(1);
  first.release();
  const saved = await f.live.ready();
  f.history('current');
  assert.equal(f.barrier.historyFor({ ...saved, stale: true }), 'catching-up', 'a copy saved on this device is never current');
  assert.equal(f.barrier.historyFor(saved), 'catching-up', 'a read begun before current is not current');
  const refreshed = f.barrier.refresh(f.live);
  (await f.read(2)).release();
  (await f.read(3)).release();
  assert.equal(await refreshed, undefined, 'a still-provisional presentation is not a settled read');
  assert.equal(f.state, 'syncing');
  // Verification completes: the next read is replayed, and the basis change makes it a new revision.
  f.data([], 'empty', 'replayed');
  f.changed();
  (await f.read(4)).release();
  for (let i = 0; i < 50 && f.state !== 'empty'; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state, 'empty');
});

test('a first nonempty reply remains visible until an unchanged revision certifies current history', { timeout: 5000 }, async t => {
  const f = fixture(t, { value: ['kept'], digest: 'kept' });
  const first = await f.read(1);
  f.history('current');
  const refreshed = f.barrier.refresh(f.live);
  first.release();
  const second = await f.read(2);
  assert.deepEqual(f.painted, [{ value: ['kept'], state: 'syncing' }]);
  second.release();
  const current = await refreshed;
  assert.equal(current, f.shown);
  assert.equal(f.barrier.historyFor(current), 'current');
  assert.deepEqual(current.value, ['kept']);
  assert.equal(f.reads.length, 2);
});
