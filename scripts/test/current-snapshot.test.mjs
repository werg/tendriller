import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveView } from '@chronolog/peer-session';
import { currentSnapshotReads, openPagePictures, zeroRecordState } from '../../docs/tutorial/shared/helpers/persisted-view.mjs';

// The real public live view, with Worker-like read replies held at a deterministic boundary.
// Each read captures its coherent revision/value before waiting; transport status and later
// data may change while that older reply is in flight.
function fixture(t, { history = 'catching-up', value = [], digest = 'empty', pending = 0 } = {}) {
  const reads = [], waiting = new Map(), changes = new Set(), statuses = new Set(), painted = [];
  let current = { value, digest }, shown;
  const source = {
    status: { pendingOperations: pending, extensions: { history } },
    onStatus(/** @type {(status: import('@chronolog/peer-session').ReactiveStatus & { pendingOperations?: number }) => void} */ listener) { statuses.add(listener); return () => statuses.delete(listener); },
    onChange(listener) { changes.add(listener); return () => changes.delete(listener); },
    readView(options) {
      const captured = current, revision = { digest: captured.digest, eventsFrom: 0, evidence: 'unchanged' };
      let release;
      const promise = new Promise(resolve => { release = () => resolve({ revision, query: async () => captured.value, release() {} }); });
      reads.push({ options, release });
      waiting.get(reads.length)?.(reads.at(-1));
      return promise;
    },
  };
  const barrier = currentSnapshotReads(source);
  const live = createLiveView(barrier, view => /** @type {typeof view & { query(): unknown }} */ (view).query());
  live.subscribe(snapshot => { shown = snapshot; painted.push({ value: snapshot.value, state: zeroRecordState(barrier.historyFor(snapshot)).kind }); });
  t.after(() => live.close());
  return {
    reads, painted, barrier, live,
    get shown() { return shown; },
    get state() { return zeroRecordState(barrier.historyFor(shown)).kind; },
    history(next) { source.status.extensions.history = next; return barrier.updateHistory(next); },
    data(value, digest) { current = { value, digest }; },
    pending(count) { source.status = { ...source.status, pendingOperations: count }; for (const listener of statuses) listener(source.status); },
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

test('a saved snapshot or a read taken while writes wait cannot certify current emptiness; one taken after they are sent can', { timeout: 5000 }, async t => {
  const f = fixture(t, { pending: 1 });
  const first = await f.read(1);
  first.release();
  const saved = await f.live.ready();
  f.history('current');
  assert.equal(f.barrier.historyFor({ ...saved, stale: true }), 'catching-up', 'a copy saved on this device is never current');
  assert.equal(f.barrier.historyFor(saved), 'catching-up', 'a read begun before current is not current');
  const refreshed = f.barrier.refresh(f.live);
  (await f.read(2)).release();
  (await f.read(3)).release();
  assert.equal(await refreshed, undefined, 'a read taken while a write waits certifies nothing');
  assert.equal(f.state, 'syncing');
  // The last write is sent: no revision changes and no change is announced, yet the view is read again
  f.pending(0);
  (await f.read(4)).release();
  for (let i = 0; i < 50 && /** @type {string} */ (f.state) !== 'empty'; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state, 'empty');
  assert.equal(f.reads.length, 4);
});

test('a write authored or sent while a read is in flight keeps that read from certifying emptiness', { timeout: 5000 }, async t => {
  for (const [before, after] of [[0, 1], [1, 0]]) {
    const f = fixture(t, { history: 'current', pending: before });
    const first = await f.read(1);
    f.pending(after);
    first.release();
    const snapshot = await f.live.ready();
    assert.equal(f.barrier.historyFor(snapshot), 'catching-up', `${before} waiting when the read began, ${after} when it ended`);
  }
});

test('sending writes reads nothing again when the shown read was taken with none waiting', { timeout: 5000 }, async t => {
  const f = fixture(t);
  (await f.read(1)).release();
  await f.live.ready();
  f.history('current');
  const refreshed = f.barrier.refresh(f.live);
  (await f.read(2)).release();
  await refreshed;
  f.pending(1);
  f.pending(0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.reads.length, 2);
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
  assert.deepEqual(/** @type {{ value?: unknown }} */ (current).value, ['kept']);
  assert.equal(f.reads.length, 2);
});

test('openPagePictures delegates to openPictures and guards storage after tendril.local.closed', async () => {
  const memory = new Map();
  let storeCreated = 0;
  /** @type {Parameters<NonNullable<import('../../docs/tutorial/shared/helpers/persisted-view.mjs').OpenPagePicturesOptions['openPictures']>>[0][]} */
  const calls = [];
  const runtime = { local: { closed: false } };
  /** @type {NonNullable<import('../../docs/tutorial/shared/helpers/persisted-view.mjs').OpenPagePicturesOptions['openPictures']>} */
  const fakeOpen = options => {
    calls.push(options);
    return /** @type {import('../../docs/tutorial/shared/helpers/persisted-view.mjs').PagePictures} */ (/** @type {unknown} */ ({
      sets: Promise.resolve([]),
      store: options.store,
    }));
  };
  const fakeStore = {
    async get(key) { return memory.get(key) ?? null; },
    async put(key, value) { memory.set(key, value); },
  };
  const programs = new Map([['notes', 'hash-1']]);
  const published = { by: 'service', pictures: [] };

  const pics = await openPagePictures({
    profileId: 'prof-1',
    logId: 'log-1',
    account: 'acct-1',
    programs,
    published,
    store: fakeStore,
    runtime,
    openPictures: fakeOpen,
  });
  assert.ok(pics);
  const first = calls.at(-1);
  assert.ok(first);
  assert.equal(first.profileId, 'prof-1');
  assert.equal(first.logId, 'log-1');
  assert.equal(first.account, 'acct-1');
  assert.equal(first.programs, programs);
  assert.equal(first.published, published);
  assert.ok(first.store);

  await first.store.put('k1', 'v1');
  assert.equal(await first.store.get('k1'), 'v1');

  // Once local data closes (removal or sign-out-and-remove), reads return null and writes are no-ops.
  runtime.local.closed = true;
  assert.equal(await first.store.get('k1'), null);
  await first.store.put('k2', 'v2');
  assert.equal(memory.has('k2'), false);

  // Opening while already closed neither opens profilePictures nor passes published pictures.
  await openPagePictures({
    profileId: 'prof-1',
    logId: 'log-1',
    account: 'acct-1',
    published,
    runtime,
    openPictures: fakeOpen,
    profilePictures: () => { storeCreated++; return fakeStore; },
  });
  const second = calls.at(-1);
  assert.ok(second);
  assert.equal(second.published, undefined);
  assert.ok(second.store);
  assert.equal(await second.store.get('k1'), null);
  await second.store.put('k3', 'v3');
  assert.equal(storeCreated, 0, 'must not open IndexedDB after tendril.local.closed');
});
