// What a private fork opens of the shared computer's windows, where an app window in it keeps its
// points, and what the Desktop refuses while one is shown (private-fork.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { encode, type SaveBranch, type SaveEntry } from '../../docs/tutorial/templates/desktop/app-saves.ts';
import type { DesktopWindow } from '../../docs/tutorial/templates/desktop/desktop-store.ts';
import { forkSaves, forkWindows, inForkError } from '../../docs/tutorial/templates/desktop/private-fork.ts';
import { guardSession } from '../../docs/tutorial/templates/desktop/machine-timeline.ts';
import { fake } from './helpers/fake.ts';

const row = { command: { cmd: 'ls', cwd: '/shared' }, user: 'Ada', result: { cwd: '/shared/x', stdout: 'a\n' } };

test('a fork opens terminals with what they had printed, running programs, live games among them, and saved apps', () => {
  const list = fake<DesktopWindow[]>([
    { id: 'sh-1', order: 3, kind: 'terminal', title: 'Terminal', owner: 'ada' },
    { id: 'win-pi', kind: 'tui', title: 'pi', appName: 'pi', pid: 'pi-1', procTopic: 'proc-tree/pi-1' },
    { id: 'win-old', kind: 'canvas', title: 'No process' },
    { id: 'g1', kind: 'gui', appName: 'chess', points: [{ id: 'p1' }] },
    { id: 'g2', kind: 'canvas', title: 'Freedoom', appName: 'freedoom', pid: 'freedoom-1', procTopic: 'proc-tree/freedoom-1' },
    { id: 'g3', kind: 'gui', appName: 'pkg-x', points: [{ id: 'p1' }], pkg: { title: 'x' } },
  ]);
  const { windows, apps, left } = forkWindows(list, [{ id: 'sh:3:sh-1:', rows: [row] }, { id: 'sh:4:sh-1:', rows: [row, row] }], 'fork-a');
  assert.deepEqual(windows, [
    { id: 'fork-a-sh-1', kind: 'terminal', title: 'Terminal', appName: undefined, forkId: 'fork-a', earlier: [row] },
    { id: 'fork-a-win-pi', kind: 'tui', title: 'pi', appName: 'pi', pid: 'pi-1', procTopic: 'proc-tree/pi-1', forkId: 'fork-a' },
    { id: 'fork-a-g2', kind: 'canvas', title: 'Freedoom', appName: 'freedoom', pid: 'freedoom-1', procTopic: 'proc-tree/freedoom-1', forkId: 'fork-a' },
  ]);
  assert.deepEqual(apps.map(w => w.id), ['g1']);
  assert.deepEqual(left.map(w => w.id), ['win-old', 'g3']);
  assert.deepEqual(forkWindows(null, null, 'fork-a'), { windows: [], apps: [], left: [] });
});

test('an app in a fork reads the shared points and keeps its own in memory', async () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const { blob: _blob, ...shared } = { ...await encode(bytes('shared')), id: 'p1', path: '/', label: 'Start' };
  const asked: string[] = [];
  const saves = forkSaves({ readShared: async (_branch, entry) => { asked.push(entry.id); return bytes('shared'); } });
  const branch: SaveBranch = { id: 'b', entries: [fake<SaveEntry>(shared)], head: 'p1' };
  const next = await saves.save(branch, bytes('mine'), 'Move', 'p1', '/', null);
  assert.equal(branch.entries.length, 1, 'the shared window\'s record is not changed');
  assert.deepEqual(next.entries.map(e => e.label), ['Start', 'Move']);
  assert.equal(new TextDecoder().decode(await saves.load(next, next.entries[1]!)), 'mine');
  assert.deepEqual(asked, [], 'a point of the fork is not looked for in shared');
  assert.equal(new TextDecoder().decode(await saves.load(next, next.entries[0]!)), 'shared');
  assert.deepEqual(asked, ['p1']);
  assert.equal((await saves.save(next, bytes('mine'), 'Again', next.head, '/', null)).entries.length, 2, 'the same state is one point');
});

test('while a fork is shown a write to shared is refused in the fork\'s words; reads and background work go on', async () => {
  const sent: string[] = [];
  let inFork = true;
  const session = guardSession(
    {
      submit: async (s: { operationId: string }) => { sent.push(s.operationId); },
      write: async () => { sent.push('write'); },
      command: async () => { sent.push('command'); },
      query: async () => 'read',
    },
    { canWrite: () => !inFork },
    { background: s => (s as { operationId?: string } | undefined)?.operationId === 'wake.1', refusal: inForkError },
  );
  for (const attempt of [() => session.submit({ operationId: 'x' }), () => session.write(), () => session.command()]) await assert.rejects(attempt, { code: 'IN_PRIVATE_FORK' });
  assert.deepEqual(sent, []);
  await session.submit({ operationId: 'wake.1' });
  assert.equal(await session.query(), 'read');
  inFork = false;
  await session.submit({ operationId: 'x' });
  assert.deepEqual(sent, ['wake.1', 'x']);
});
