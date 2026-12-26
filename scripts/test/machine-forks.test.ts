import assert from 'node:assert/strict';
import test from 'node:test';
import { createForkShelf } from '../../docs/tutorial/templates/desktop/machine-forks.ts';
import type { Thrown } from './helpers/present.ts';

interface FakeHandle {
  id?: string;
  name: string;
  discarded: number;
  query(): Promise<null>;
  discard(): Promise<void>;
}

const handle = (name: string): FakeHandle => {
  const h: FakeHandle = { name, discarded: 0, query: async () => null, discard: async () => { h.discarded += 1; } };
  return h;
};

test('the fork shelf makes, lists and discards forks, and keeps a bounded number', async () => {
  const seen: string[][] = [];
  const made: FakeHandle[] = [];
  const shelf = createForkShelf({ fork: async ({ at }) => { const h = handle(at?.factId ?? 'now'); made.push(h); return h; }, onChange: list => seen.push(list.map(f => f.status)), max: 2, now: () => 7 });
  const a = await shelf.make();
  const b = await shelf.make({ at: { factId: 'f1' }, label: 'Before the cleanup' });
  assert.deepEqual([a.id, a.label, a.at, a.createdAtMs, a.status], ['fork-1', 'Fork 1', null, 7, 'ready']);
  assert.deepEqual([b.label, b.at, b.handle?.name], ['Before the cleanup', { factId: 'f1' }, 'f1']);
  assert.deepEqual(seen.slice(0, 2), [['making'], ['ready']]);
  await assert.rejects(shelf.make(), { code: 'FORK_LIMIT' }, 'a fork past the limit is refused');
  assert.equal(shelf.list().length, 2, 'a refused fork leaves no entry');
  assert.equal(await shelf.discard(a.id), true);
  assert.equal(made[0].discarded, 1, 'discarding a fork closes its branch');
  assert.equal(await shelf.discard(a.id), false);
  assert.equal(shelf.get(a.id), null);
  assert.equal(shelf.get(b.id)?.label, 'Before the cleanup');
  // A fork that fails to open leaves nothing behind
  const failing = createForkShelf({ fork: async () => { throw Object.assign(Error('no'), { code: 'TIME_TRAVEL_UNAVAILABLE' }); } });
  await assert.rejects(failing.make({ at: { factId: 'x' } }), { code: 'TIME_TRAVEL_UNAVAILABLE' });
  assert.deepEqual(failing.list(), []);
  await shelf.destroy();
  assert.equal(made[1].discarded, 1);
  await assert.rejects(shelf.make(), { code: 'FORK_CLOSED' });
});

test('a fork discarded while it is being made closes its branch when it arrives', async () => {
  let release!: () => void;
  const h = handle('late');
  const shelf = createForkShelf({ fork: () => new Promise<FakeHandle>(resolve => { release = () => resolve(h); }) });
  const making = shelf.make();
  assert.equal(shelf.list()[0].status, 'making');
  await shelf.discard('fork-1');
  release();
  const outcome = await making.then(() => null, (error: Thrown) => error);
  assert.equal(h.discarded, 1, 'a fork discarded while being made leaves no open branch');
  assert.equal(outcome?.code, 'FORK_DISCARDED');
  assert.deepEqual(shelf.list(), []);
});

test('a fork takes its record\'s name, and a known fork opens once however often it is asked for', async () => {
  let opened = 0;
  const shelf = createForkShelf<FakeHandle>({ fork: async () => Object.assign(handle('new'), { id: 'fork-abc' }) });
  const made = await shelf.make({ label: 'Mine' });
  assert.deepEqual([made.id, made.label], ['fork-abc', 'Mine'], 'a new fork is known by its record');
  const open = async (): Promise<FakeHandle> => { opened += 1; await Promise.resolve(); return handle('joined'); };
  const [a, b] = await Promise.all([shelf.make({ id: 'fork-xyz', label: 'Theirs', open }), shelf.make({ id: 'fork-xyz', label: 'Theirs', open })]);
  assert.equal(opened, 1, 'a known fork is joined once');
  assert.deepEqual([a.id, b.id, a.handle?.name], ['fork-xyz', 'fork-xyz', 'joined']);
  assert.equal((await shelf.make({ id: 'fork-xyz', open })).handle?.name, 'joined');
  assert.equal(opened, 1);
  // A known fork's id is never replaced by its handle's
  const named = await shelf.make({ id: 'fork-q', open: async () => Object.assign(handle('q'), { id: 'fork-abc' }) });
  assert.equal(named.id, 'fork-q');
  assert.deepEqual(shelf.list().map(f => f.id), ['fork-abc', 'fork-xyz', 'fork-q']);
});
