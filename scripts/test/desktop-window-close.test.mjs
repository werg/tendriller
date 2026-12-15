import { test } from 'node:test';
import assert from 'node:assert/strict';
import { windowClosePlan } from '../../docs/tutorial/templates/desktop/window-close.mjs';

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
