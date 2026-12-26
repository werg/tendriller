import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reopenWindowArgs, windowClosePlan, windowlessRunning } from '../../docs/tutorial/templates/desktop/window-close.ts';

const procs: Record<string, { status: string }> = {
  'python-1': { status: 'waiting' },
  'done-1': { status: 'exited' },
  'shared-1': { status: 'running' },
};
const procOf = (win: { id: string; kind: string; isLocal: boolean; pid?: string | null }) => (win.pid ? procs[win.pid] : undefined);

test('closing a terminal ends the job it started after it opened: the plan reads the window as it is now', () => {
  // The terminal opened with no process; its record names the job it started later
  const opened = { id: 'local-sh-1', kind: 'terminal', isLocal: true };
  const now = [{ ...opened, pid: 'python-1' }, { id: 'local-app-1', kind: 'local-app', isLocal: true }];
  assert.deepEqual(windowClosePlan(now, opened.id, procOf), { win: now[0], ends: true }, 'the job a terminal started ends with it');
  // The nearest case that ends nothing: a window without a process, or one already closed
  assert.deepEqual(windowClosePlan(now, 'local-app-1', procOf), { win: now[1], ends: false });
  assert.equal(windowClosePlan(now, 'local-gone', procOf), null);
});

test('a process another window still shows, or one that no longer runs, does not end with the window', () => {
  const windows = [
    { id: 'a', kind: 'terminal', isLocal: true, pid: 'python-1' },
    { id: 'b', kind: 'terminal', isLocal: true, pid: 'python-1' },
    { id: 'c', kind: 'terminal', isLocal: true, pid: 'done-1' },
    // A shared window showing a private pid of the same name is another process
    { id: 'd', kind: 'terminal', isLocal: false, pid: 'shared-1' },
    { id: 'e', kind: 'terminal', isLocal: true, pid: 'shared-1' },
  ];
  assert.equal(windowClosePlan(windows, 'a', procOf)?.ends, false);
  assert.equal(windowClosePlan(windows.filter(w => w.id !== 'b'), 'a', procOf)?.ends, true);
  assert.equal(windowClosePlan(windows, 'c', procOf)?.ends, false, 'a process that ended is not signalled');
  assert.equal(windowClosePlan(windows, 'd', procOf)?.ends, true, 'a private window never keeps a shared process alive');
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

  const args = reopenWindowArgs(pi, 'ab/12');
  assert.deepEqual(args, { id: 'win-pi-7-ab12', kind: 'tui', pid: 'pi-7', procTopic: 'proc-tree/pi-7', title: 'Pi', appName: 'pi' });
  assert.match(reopenWindowArgs({ ...pi, pid: 'a b'.repeat(30) }, 'x').id, /^[A-Za-z0-9._-]{1,64}$/u, 'a window id the reducer accepts');
});
