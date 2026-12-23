import assert from 'node:assert/strict';
import test from 'node:test';
import './helpers/public-sdk.mjs';
import { fake } from './helpers/fake.mjs';
import { backgroundWrite } from '../../contract/refused-writes.mjs';

const {
  MOMENT_LIMIT, createMachineTimeline, guardSession, momentAt, momentText, retainedAt, viewingPastError,
} = await import('../../docs/tutorial/templates/desktop/machine-timeline.mjs');

const moment = (n, extra = {}) => ({ id: String(n).padStart(64, '0'), atMs: 1000 * n, label: 'Change ' + n, final: true, ...extra });
const pages = list => async (/** @type {{ cursor?: string }} */ { cursor } = {}) => {
  const from = cursor ? Number(cursor) : 0;
  return { moments: list.slice(from, from + 2), next: String(Math.min(list.length, from + 2)), more: from + 2 < list.length };
};
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test('the timeline loads every moment in pages and starts in the present', async () => {
  const changes = [];
  const timeline = createMachineTimeline({ listMoments: pages([1, 2, 3, 4, 5].map(n => moment(n))), openPast: async () => ({}), onChange: s => changes.push(s.mode) });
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
  const released = [];
  const opened = [];
  const timeline = createMachineTimeline({
    listMoments: pages([1, 2, 3, 4].map(n => moment(n))),
    openPast: async m => { opened.push(m.label); return { at: m.id, release: () => released.push(m.label) }; },
  });
  await timeline.load();
  const writes = [];
  const submit = timeline.guarded(async what => { writes.push(what); return 'written'; });
  assert.equal(await submit('now'), 'written');
  const past = await timeline.view(1);
  assert.equal(past.at, moment(2).id);
  assert.equal(timeline.state.mode, 'past');
  assert.equal(timeline.state.selected.label, 'Change 2');
  assert.equal(timeline.canWrite(), false);
  await assert.rejects(submit('while in the past'), { code: 'VIEWING_PAST' }, 'a write while viewing the past never reaches the present');
  assert.throws(() => timeline.guard(), { code: 'VIEWING_PAST' }, 'the guard refuses while viewing the past');
  assert.deepEqual(writes, ['now'], 'nothing reached the present');
  // A step later, then the latest moment, which is now
  await timeline.step(+1);
  assert.equal(timeline.state.selected.label, 'Change 3');
  assert.deepEqual(released, ['Change 2']);
  await timeline.step(+1);
  assert.equal(timeline.state.mode, 'present');
  assert.deepEqual(released, ['Change 2', 'Change 3']);
  assert.equal(await submit('back'), 'written');
  // From now, one step back is the moment before the latest
  await timeline.step(-1);
  assert.equal(timeline.state.selected.label, 'Change 3');
  timeline.backToNow();
  assert.equal(timeline.state.past, null);
  assert.deepEqual(opened, ['Change 2', 'Change 3', 'Change 3']);
  assert.equal(viewingPastError().code, 'VIEWING_PAST');
});

test('a later choice wins over one still opening, and the earlier view is let go', async () => {
  const gates = new Map();
  const released = [];
  const timeline = createMachineTimeline({
    listMoments: pages([1, 2, 3].map(n => moment(n))),
    openPast: m => new Promise(resolve => gates.set(m.label, () => resolve({ label: m.label, release: () => released.push(m.label) }))),
  });
  await timeline.load();
  const first = timeline.view(0);
  const second = timeline.view(1);
  gates.get('Change 2')();
  assert.equal((await second).label, 'Change 2');
  gates.get('Change 1')();
  assert.equal(await first, null, 'an earlier choice still opening never shows');
  assert.deepEqual(released, ['Change 1']);
  assert.equal(timeline.state.past.label, 'Change 2');
  // Back to now while a moment opens: it never shows
  const third = timeline.view(0);
  timeline.backToNow();
  gates.get('Change 1')();
  assert.equal(await third, null);
  assert.equal(timeline.state.mode, 'present');
  assert.deepEqual(released, ['Change 1', 'Change 2', 'Change 1']);
});

test('without readViewAt the Desktop stays in the past with the reason, and still refuses writes', async () => {
  const timeline = createMachineTimeline({
    listMoments: pages([1, 2].map(n => moment(n))),
    openPast: async () => { throw Object.assign(Error('This version of Chronolog cannot read the machine at an earlier moment.'), { code: 'TIME_TRAVEL_UNAVAILABLE' }); },
  });
  await timeline.load();
  assert.equal(await timeline.view(moment(1).id), null);
  assert.equal(timeline.state.mode, 'past');
  assert.equal(timeline.state.pastError.code, 'TIME_TRAVEL_UNAVAILABLE');
  assert.throws(() => timeline.guard(), { code: 'VIEWING_PAST' });
  assert.equal(await timeline.view('f'.repeat(64)), null);
  assert.equal(timeline.state.pastError.code, 'TIME_TRAVEL_UNKNOWN_FACT');
});

test('loading again reads only from the first page that held a provisional moment, and keeps the latest moments', async () => {
  const list = [moment(1), moment(2), moment(3, { final: false }), moment(4, { final: false })];
  const cursors = [];
  const listMoments = async (args = {}) => { cursors.push(args.cursor ?? null); return pages(list)(args); };
  const timeline = createMachineTimeline({ listMoments, openPast: async () => ({}) });
  await timeline.load();
  assert.deepEqual(cursors, [null, '2']);
  // Moment 3 went away (a late earlier write refused it) and 5 arrived
  list.splice(2, 2, moment(4), moment(5));
  await timeline.load();
  assert.deepEqual(cursors.slice(2), ['2'], 'from the page that held moment 3, not from the start');
  assert.deepEqual(timeline.state.moments.map(m => m.label), ['Change 1', 'Change 2', 'Change 4', 'Change 5']);
  const many = Array.from({ length: 7 }, (_, i) => moment(i + 1));
  const bounded = createMachineTimeline({ listMoments: pages(many), openPast: async () => ({}), limit: 3 });
  await bounded.load();
  assert.deepEqual(bounded.state.moments.map(m => m.label), ['Change 5', 'Change 6', 'Change 7']);
  assert.ok(MOMENT_LIMIT >= 1000);
  const failing = createMachineTimeline({ listMoments: async () => { throw Error('offline'); }, openPast: async () => ({}) });
  await failing.load();
  assert.equal(failing.state.error, 'offline');
  await flush();
});

test('each window says what it kept of a moment without the machine\'s past', () => {
  const windows = [
    { id: 'gui-a', points: [{ id: 'p1', time: 100 }, { id: 'p2', parent: 'p1', time: 200 }, { id: 'p3', parent: 'p2', time: 300 }] },
    { id: 'gui-late', points: [{ id: 'q1', time: 500 }] },
    { id: 'gui-trimmed', points: [{ id: 'r9', parent: 'r8', time: 500 }] },
    { id: 'sh', pid: 'sh-1' },
    { id: 'sh-new', pid: 'sh-2' },
    { id: 'sh-old', pid: 'sh-3' },
    { id: 'welcome' },
  ];
  const procs = {
    'sh-1': { stepHistory: [{ step: 1, timeMs: 50 }, { step: 2, timeMs: 240 }, { step: 3, timeMs: 400 }] },
    'sh-2': { stepHistory: [{ step: 1, timeMs: 600 }] },
    'sh-3': { stepHistory: [{ step: 40, timeMs: 600 }] },
  };
  // Points carry only what retention reads: id, parent and time
  const kept = /** @type {import('../../docs/tutorial/templates/desktop/machine-timeline.mjs').KeptWindow[]} */ (fake(windows));
  assert.deepEqual(retainedAt(kept, 250, { proc: w => procs[String(w.pid)] }), [
    { id: 'gui-a', status: 'point', point: { id: 'p2', parent: 'p1', time: 200 } },
    { id: 'gui-late', status: 'later' },
    { id: 'gui-trimmed', status: 'not-kept' },
    { id: 'sh', status: 'step', step: { step: 2, timeMs: 240 } },
    { id: 'sh-new', status: 'later' },
    { id: 'sh-old', status: 'not-kept' },
    { id: 'welcome', status: 'none' },
  ]);
  assert.equal(momentAt([moment(1), moment(2), moment(3)], 2500), 1);
  assert.equal(momentAt([moment(1)], 10), -1);
  assert.equal(momentText(moment(2), { who: () => 'Ada', time: ms => 't' + ms }), 't2000 · Ada · Change 2');
  assert.equal(momentText(null), 'Now');
});

test('the guarded session refuses every shared write while the past is shown, except due process wake-ups', async () => {
  const calls = [];
  let present = true;
  const session = {
    name: 'page',
    submit(submission) { calls.push(['submit', submission.operationId ?? null]); return Promise.resolve('op'); },
    write(topic, _command, _input) { calls.push(['write', topic]); return Promise.resolve('op'); },
    command(name, _input) { calls.push(['command', name]); return Promise.resolve('op'); },
    query(topic) { calls.push(['query', topic]); return Promise.resolve({ topic }); },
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
