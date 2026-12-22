import { test } from 'node:test';
import assert from 'node:assert/strict';
import { procWindowKind, reopenWindowArgs, unlistedNote, unlistedRunning, windowClosePlan, windowlessRow, windowlessRunning } from '../../docs/tutorial/templates/desktop/window-close.mjs';

const procs = { 'python-1': { status: 'waiting' }, 'done-1': { status: 'exited' }, 'shared-1': { status: 'running' } };
const procOf = win => procs[win.pid];

test('closing a terminal ends the job it started after it opened: the plan reads the window as it is now', () => {
  // The terminal opened with no process; its record names the job it started later
  const opened = { id: 'local-sh-1', kind: 'terminal', isLocal: true, pid: null };
  const now = [{ ...opened, pid: 'python-1' }, { id: 'local-app-1', kind: 'local-app', isLocal: true, pid: null }];
  assert.deepEqual(windowClosePlan(now, opened.id, procOf), { win: now[0], ends: true }, 'the job a terminal started ends with it');
  // The nearest case that ends nothing: a window without a process, or one already closed
  assert.deepEqual(windowClosePlan(now, 'local-app-1', procOf), { win: now[1], ends: false });
  assert.equal(windowClosePlan(now, 'local-gone', procOf), null);
});

test('a process another window still shows, or one that no longer runs, does not end with the window', () => {
  const windows = [
    { id: 'a', isLocal: true, pid: 'python-1' },
    { id: 'b', isLocal: true, pid: 'python-1' },
    { id: 'c', isLocal: true, pid: 'done-1' },
    // A shared window showing a private pid of the same name is another process
    { id: 'd', isLocal: false, pid: 'shared-1' },
    { id: 'e', isLocal: true, pid: 'shared-1' },
  ];
  assert.equal(windowClosePlan(windows, 'a', procOf).ends, false);
  assert.equal(windowClosePlan(windows.filter(w => w.id !== 'b'), 'a', procOf).ends, true);
  assert.equal(windowClosePlan(windows, 'c', procOf).ends, false, 'a process that ended is not signalled');
  assert.equal(windowClosePlan(windows, 'd', procOf).ends, true, 'a private window never keeps a shared process alive');
});

test('Process Manager lists a running process no window shows from the index alone, and Open window shows it again', () => {
  const pi = { pid: 'pi-7', procTopic: 'proc-tree/pi-7', program: 'pi', appName: 'pi', kind: 'tui', title: 'Pi', startedAt: 1, owner: 'bob' };
  const shown = { ...pi, pid: 'sh-1', procTopic: 'proc-tree/sh-1', program: 'python3', kind: 'terminal', title: 'Terminal' };
  const forked = { ...pi, pid: 'kid', procTopic: 'proc-tree/pi-7' };
  const running = [pi, shown, forked];
  const windows = [
    { id: 'term', kind: 'terminal', isLocal: false, pid: 'sh-1', procTopic: 'proc-tree/sh-1' },
    // A private process of the same name is another process
    { id: 'local', kind: 'terminal', isLocal: true, pid: 'pi-7', procTopic: 'proc-tree/pi-7' },
  ];
  // `kid` is in a tree another window has the snapshot read: its record (and its own status) lists it
  const listed = [{ pid: 'kid', procTopic: 'proc-tree/pi-7', status: 'killed' }];
  assert.deepEqual(windowlessRunning(running, windows, listed), [pi], 'only the process neither a window nor a read tree shows');
  assert.deepEqual(windowlessRunning(running, [], []), running, 'with no window every indexed process is listed');
  assert.deepEqual(windowlessRunning(undefined, windows, listed), [], 'a snapshot without the window manager yet lists none');

  assert.deepEqual(windowlessRow(pi), {
    cells: ['pi · pi-7', 'Shared', 'running · no window', '—', '—', 'None'],
    actions: ['Open window', 'End'],
  });
  assert.equal(windowlessRow({ ...pi, program: '' }).cells[0], 'Pi · pi-7', 'the title names a program without an app name');

  const args = reopenWindowArgs(pi, 'ab/12');
  assert.deepEqual(args, { id: 'win-pi-7-ab12', kind: 'tui', pid: 'pi-7', procTopic: 'proc-tree/pi-7', title: 'Pi', appName: 'pi' });
  assert.match(reopenWindowArgs({ ...pi, pid: 'a b'.repeat(30) }, 'x').id, /^[A-Za-z0-9._-]{1,64}$/u, 'a window id the reducer accepts');
  assert.equal(reopenWindowArgs({ ...pi, kind: 'gui' }, 'x').kind, 'tui', 'a process window, never an app surface');
});

test('Process Manager says how many processes the full index dropped, and Show all counts what runs', () => {
  assert.equal(unlistedNote(0), '');
  assert.equal(unlistedNote(1), '1 older process without a window isn\u2019t listed');
  assert.equal(unlistedNote(3), '3 older processes without a window aren\u2019t listed');
  const running = p => !['exited', 'killed'].includes(p.status);
  const listed = [
    { pid: 'dropped', procTopic: 'proc-tree/dropped', status: 'waiting' },
    { pid: 'indexed', procTopic: 'proc-tree/indexed', status: 'waiting' },
    { pid: 'shown', procTopic: 'proc-tree/shown', status: 'running' },
    { pid: 'ended', procTopic: 'proc-tree/ended', status: 'killed' },
    { pid: 'tpl-python-repl', procTopic: 'proc-tree/tpl-python-repl', status: 'waiting' },
    { pid: 'kernel', procTopic: 'proc-tree/nb-1', status: 'waiting' },
    { pid: 'mine', procTopic: 'proc-tree/mine', status: 'waiting', isLocal: true },
  ];
  const windows = [{ id: 'w', kind: 'terminal', isLocal: false, pid: 'shown', procTopic: 'proc-tree/shown' }];
  const index = [{ pid: 'indexed', procTopic: 'proc-tree/indexed' }];
  assert.equal(unlistedRunning(listed, windows, index, running), 1, 'only the running shared process neither a window nor the index holds');
  assert.equal(unlistedRunning(listed.filter(p => p.pid !== 'dropped'), windows, index, running), 0, 'it ended: the count goes back to 0');
  assert.equal(procWindowKind({ frame: { format: 'chronolog-view/v1' } }), 'view');
  assert.equal(procWindowKind({ frame: {} }), 'canvas');
  assert.equal(procWindowKind({}), 'tui');
});
