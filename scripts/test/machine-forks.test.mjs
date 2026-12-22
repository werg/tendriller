import assert from 'node:assert/strict';
import test from 'node:test';
import { createForkShelf, diffSections, diffSummary } from '../../docs/tutorial/templates/desktop/machine-forks.mjs';

const handle = name => {
  /** @type {{ id?: string, name: string, discarded: number, query(): Promise<null>, discard(): Promise<void> }} */
  const h = { name, discarded: 0, query: async () => null, discard: async () => { h.discarded += 1; } };
  return h;
};

test('the fork shelf makes, lists and discards forks, and keeps a bounded number', async () => {
  const seen = [];
  const made = [];
  const shelf = createForkShelf({ fork: async ({ at }) => { const h = handle(at?.factId ?? 'now'); made.push(h); return h; }, onChange: list => seen.push(list.map(f => f.status)), max: 2, now: () => 7 });
  const a = await shelf.make();
  const b = await shelf.make({ at: { factId: 'f1' }, label: 'Before the cleanup' });
  assert.deepEqual([a.id, a.label, a.at, a.createdAtMs, a.status], ['fork-1', 'Fork 1', null, 7, 'ready']);
  assert.deepEqual([b.label, b.at, b.handle.name], ['Before the cleanup', { factId: 'f1' }, 'f1']);
  assert.deepEqual(seen.slice(0, 2), [['making'], ['ready']]);
  await assert.rejects(shelf.make(), { code: 'FORK_LIMIT' }, 'a fork past the limit is refused');
  assert.equal(shelf.list().length, 2, 'a refused fork leaves no entry');
  assert.equal(await shelf.discard(a.id), true);
  assert.equal(made[0].discarded, 1, 'discarding a fork closes its branch');
  assert.equal(await shelf.discard(a.id), false);
  assert.equal(shelf.get(a.id), null);
  assert.equal(shelf.get(b.id).label, 'Before the cleanup');
  // A fork that fails to open leaves nothing behind
  const failing = createForkShelf({ fork: async () => { throw Object.assign(Error('no'), { code: 'TIME_TRAVEL_UNAVAILABLE' }); } });
  await assert.rejects(failing.make({ at: { factId: 'x' } }), { code: 'TIME_TRAVEL_UNAVAILABLE' });
  assert.deepEqual(failing.list(), []);
  await shelf.destroy();
  assert.equal(made[1].discarded, 1);
  await assert.rejects(shelf.make(), { code: 'FORK_CLOSED' });
});

test('a fork discarded while it is being made closes its branch when it arrives', async () => {
  let release;
  const h = handle('late');
  const shelf = createForkShelf({ fork: () => new Promise(resolve => { release = () => resolve(h); }) });
  const making = shelf.make();
  assert.equal(shelf.list()[0].status, 'making');
  await shelf.discard('fork-1');
  release();
  const outcome = await making.then(() => null, error => error);
  assert.equal(h.discarded, 1, 'a fork discarded while being made leaves no open branch');
  assert.equal(outcome?.code, 'FORK_DISCARDED');
  assert.deepEqual(shelf.list(), []);
});

test('two machines differ in sections a person reads, each item opening on the sides that have it', () => {
  const diff = {
    vfs: { added: ['/home/ada/new.txt'], modified: ['/home/ada/notes.txt', '/shared/a'], deleted: ['/home/ada/project'] },
    procs: [{ pid: 'p1', before: 'waiting', after: 'exited', step: 4 }, { pid: 'p2', before: null, after: 'running', step: 1 }, { pid: 'p3', before: 'waiting', after: null, step: null }],
    windows: { opened: ['win-2'], closed: [], changed: ['win-1'] },
  };
  const sections = diffSections(diff, { left: 'Main', right: 'Fork 2', limit: 1 });
  assert.deepEqual(sections.map(s => [s.key, s.title, s.total, s.more]), [
    ['files-right', 'Files only in Fork 2', 1, 0],
    ['files-changed', 'Files that differ', 2, 1],
    ['files-left', 'Files only in Main', 1, 0],
    ['windows-right', 'Windows only in Fork 2', 1, 0],
    ['windows-changed', 'Windows that differ', 1, 0],
    ['processes', 'Processes that differ', 3, 2],
  ]);
  assert.deepEqual(sections[0].items, [{ kind: 'file', id: '/home/ada/new.txt', sides: ['right'] }]);
  assert.deepEqual(sections[2].items[0].sides, ['left'], 'a path only on the left opens only there');
  const all = diffSections(diff, { left: 'Main', right: 'Fork 2' });
  assert.deepEqual(all.at(-1).items.map(p => [p.id, p.text, p.sides]), [
    ['p1', 'waiting → exited', ['left', 'right']], ['p2', 'not running → running', ['right']], ['p3', 'waiting → gone', ['left']],
  ]);
  assert.equal(diffSummary(all), '4 files, 2 windows and 3 processes differ.');
  assert.equal(diffSummary(diffSections({ vfs: { added: [], modified: ['/a'], deleted: [] }, procs: [], windows: { opened: [], closed: [], changed: [] } })), '1 file differs.');
  assert.deepEqual(diffSections({ vfs: { added: [], modified: [], deleted: [] }, procs: [] }), []);
  assert.equal(diffSummary([]), 'They are the same.');
});

test('a fork takes its record\'s name, and a known fork opens once however often it is asked for', async () => {
  let opened = 0;
  const shelf = createForkShelf({ fork: async () => /** @type {ReturnType<typeof handle>} */ (Object.assign(handle('new'), { id: 'fork-abc' })) });
  const made = await shelf.make({ label: 'Mine' });
  assert.deepEqual([made.id, made.label], ['fork-abc', 'Mine'], 'a new fork is known by its record');
  const open = async () => { opened += 1; await Promise.resolve(); return handle('joined'); };
  const [a, b] = await Promise.all([shelf.make({ id: 'fork-xyz', label: 'Theirs', open }), shelf.make({ id: 'fork-xyz', label: 'Theirs', open })]);
  assert.equal(opened, 1, 'a known fork is joined once');
  assert.deepEqual([a.id, b.id, a.handle.name], ['fork-xyz', 'fork-xyz', 'joined']);
  assert.equal((await shelf.make({ id: 'fork-xyz', open })).handle.name, 'joined');
  assert.equal(opened, 1);
  // A known fork's id is never replaced by its handle's
  const named = await shelf.make({ id: 'fork-q', open: async () => Object.assign(handle('q'), { id: 'fork-abc' }) });
  assert.equal(named.id, 'fork-q');
  assert.deepEqual(shelf.list().map(f => f.id), ['fork-abc', 'fork-xyz', 'fork-q']);
});
