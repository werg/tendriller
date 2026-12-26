import assert from 'node:assert/strict';
import test from 'node:test';
import './helpers/public-sdk.ts';
import { backgroundWrite } from '../../contract/refused-writes.ts';
import type { Moment, MomentPage, Past } from '../../docs/tutorial/templates/desktop/machine-timeline.ts';

const {
  createMachineTimeline, guardSession, viewingPastError,
} = await import('../../docs/tutorial/templates/desktop/machine-timeline.ts');

const moment = (n: number, extra: Partial<Moment> = {}): Moment => ({ id: String(n).padStart(64, '0'), atMs: 1000 * n, label: 'Change ' + n, final: true, ...extra });
const pages = (list: Moment[]) => async ({ cursor }: { cursor?: string | null } = {}): Promise<MomentPage> => {
  const from = cursor ? Number(cursor) : 0;
  return { moments: list.slice(from, from + 2), next: String(Math.min(list.length, from + 2)), more: from + 2 < list.length };
};
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

test('the timeline loads every moment in pages and starts in the present', async () => {
  const changes: string[] = [];
  const timeline = createMachineTimeline({ listMoments: pages([1, 2, 3, 4, 5].map(n => moment(n))), openPast: async (): Promise<Past> => ({}), onChange: s => changes.push(s.mode) });
  assert.equal(timeline.state.mode, 'present');
  await timeline.load();
  assert.deepEqual(timeline.state.moments.map(m => m.label), ['Change 1', 'Change 2', 'Change 3', 'Change 4', 'Change 5']);
  assert.equal(timeline.state.loaded, true);
  assert.equal(timeline.state.loading, false);
  assert.ok(changes.every(mode => mode === 'present'));
  assert.equal(timeline.canWrite(), true);
  timeline.guard();
});

test('viewing a moment puts the whole Desktop in the past, where every shared write is refused, until Back to now', async () => {
  const released: (string | undefined)[] = [];
  const opened: (string | undefined)[] = [];
  const timeline = createMachineTimeline({
    listMoments: pages([1, 2, 3, 4].map(n => moment(n))),
    openPast: async m => { opened.push(m.label); return { at: m.id, release: () => released.push(m.label) }; },
  });
  await timeline.load();
  const writes: string[] = [];
  const submit = timeline.guarded(async (what: string) => { writes.push(what); return 'written'; });
  assert.equal(await submit('now'), 'written');
  const past = await timeline.view(1);
  assert.equal(past?.at, moment(2).id);
  assert.equal(timeline.state.mode, 'past');
  assert.equal(timeline.state.selected?.label, 'Change 2');
  assert.equal(timeline.canWrite(), false);
  await assert.rejects(submit('while in the past'), { code: 'VIEWING_PAST' }, 'a write while viewing the past never reaches the present');
  assert.throws(() => timeline.guard(), { code: 'VIEWING_PAST' }, 'the guard refuses while viewing the past');
  assert.deepEqual(writes, ['now'], 'nothing reached the present');
  // A step later, then the latest moment, which is now
  await timeline.step(+1);
  assert.equal(timeline.state.selected?.label, 'Change 3');
  assert.deepEqual(released, ['Change 2']);
  await timeline.step(+1);
  assert.equal(timeline.state.mode, 'present');
  assert.deepEqual(released, ['Change 2', 'Change 3']);
  assert.equal(await submit('back'), 'written');
  // From now, one step back is the moment before the latest
  await timeline.step(-1);
  assert.equal(timeline.state.selected?.label, 'Change 3');
  timeline.backToNow();
  assert.equal(timeline.state.past, null);
  assert.deepEqual(opened, ['Change 2', 'Change 3', 'Change 3']);
  assert.equal(viewingPastError().code, 'VIEWING_PAST');
});

test('a later choice wins over one still opening, and the earlier view is let go', async () => {
  const gates = new Map<string | undefined, () => void>();
  const released: (string | undefined)[] = [];
  const timeline = createMachineTimeline({
    listMoments: pages([1, 2, 3].map(n => moment(n))),
    openPast: m => new Promise(resolve => gates.set(m.label, () => resolve({ label: m.label, release: () => released.push(m.label) }))),
  });
  await timeline.load();
  const first = timeline.view(0);
  const second = timeline.view(1);
  gates.get('Change 2')?.();
  assert.equal((await second)?.label, 'Change 2');
  gates.get('Change 1')?.();
  assert.equal(await first, null, 'an earlier choice still opening never shows');
  assert.deepEqual(released, ['Change 1']);
  assert.equal(timeline.state.past?.label, 'Change 2');
  // Back to now while a moment opens: it never shows
  const third = timeline.view(0);
  timeline.backToNow();
  gates.get('Change 1')?.();
  assert.equal(await third, null);
  assert.equal(timeline.state.mode, 'present');
  assert.deepEqual(released, ['Change 1', 'Change 2', 'Change 1']);
});

test('loading again reads only from the first page that held a provisional moment, and keeps the latest moments', async () => {
  const list = [moment(1), moment(2), moment(3, { final: false }), moment(4, { final: false })];
  const cursors: (string | null)[] = [];
  const listMoments = async (args: { cursor?: string | null } = {}): Promise<MomentPage> => { cursors.push(args.cursor ?? null); return pages(list)(args); };
  const timeline = createMachineTimeline({ listMoments, openPast: async (): Promise<Past> => ({}) });
  await timeline.load();
  assert.deepEqual(cursors, [null, '2']);
  // Moment 3 went away (a late earlier write refused it) and 5 arrived
  list.splice(2, 2, moment(4), moment(5));
  await timeline.load();
  assert.deepEqual(cursors.slice(2), ['2'], 'from the page that held moment 3, not from the start');
  assert.deepEqual(timeline.state.moments.map(m => m.label), ['Change 1', 'Change 2', 'Change 4', 'Change 5']);
  const many = Array.from({ length: 7 }, (_, i) => moment(i + 1));
  const bounded = createMachineTimeline({ listMoments: pages(many), openPast: async (): Promise<Past> => ({}), limit: 3 });
  await bounded.load();
  assert.deepEqual(bounded.state.moments.map(m => m.label), ['Change 5', 'Change 6', 'Change 7']);
  const failing = createMachineTimeline({ listMoments: async () => { throw Error('offline'); }, openPast: async (): Promise<Past> => ({}) });
  await failing.load();
  assert.equal(failing.state.error, 'offline');
  await flush();
});

test('the guarded session refuses every shared write while the past is shown, except due process wake-ups', async () => {
  const calls: [string, string | null][] = [];
  let present = true;
  const session = {
    name: 'page',
    submit(submission: { operationId?: string; updates?: unknown[] }) { calls.push(['submit', submission.operationId ?? null]); return Promise.resolve('op'); },
    write(topic: string, _command: string, _input: unknown) { calls.push(['write', topic]); return Promise.resolve('op'); },
    command(name: string, _input: unknown) { calls.push(['command', name]); return Promise.resolve('op'); },
    query(topic: string) { calls.push(['query', topic]); return Promise.resolve({ topic }); },
    history() { return { commands: [] }; },
  };
  const guarded = guardSession(session, { canWrite: () => present });
  assert.equal(await guarded.submit({ updates: [] }), 'op');
  present = false;
  await assert.rejects(guarded.submit({ operationId: 'wm.openWindow.1', updates: [] }), { code: 'VIEWING_PAST' }, 'a shared write from the past is refused');
  await assert.rejects(guarded.write('vfs', 'writeFile', {}), { code: 'VIEWING_PAST' }, 'a topic write from the past is refused');
  await assert.rejects(guarded.command('closeWindow', {}), { code: 'VIEWING_PAST' }, 'a page command from the past is refused');
  assert.equal(await guarded.submit({ operationId: 'wake.abc', updates: [] }), 'op', 'due wake-ups keep processes running');
  assert.deepEqual(await guarded.query('vfs'), { topic: 'vfs' });
  assert.equal(guarded.name, 'page');
  assert.deepEqual(guarded.history(), { commands: [] });
  // Restore writes on purpose, through the session itself
  assert.equal(await session.submit({ operationId: 'restore.1' }), 'op');
  assert.deepEqual(calls, [['submit', null], ['submit', 'wake.abc'], ['query', 'vfs'], ['submit', 'restore.1']]);
  assert.equal(backgroundWrite({ operationId: 'wm.wake.1' }), false);
  assert.equal(backgroundWrite({ operationId: 'sim.win-1.0.12.abcdef' }), true, 'a shared game keeps its clock');
  assert.equal(backgroundWrite({ operationId: 'gui.abc' }), false);
});
