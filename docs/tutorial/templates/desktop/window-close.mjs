// What closing a window does, decided from the windows as they are when it closes: a window's
// record changes after it opens (a terminal gets the pid of the job it starts), so the record a
// window's close button was made with must never decide which process ends.

const RUNNING = proc => Boolean(proc) && !['exited', 'killed'].includes(proc.status);

/**
 * The window `id` among `windows` (its current record) and whether its process ends with it: it
 * has one, it still runs (`procOf`), and no other window of the same kind (private or shared)
 * shows it. Null when no window `id` is open.
 */
export function windowClosePlan(windows, id, procOf, running = RUNNING) {
  const win = windows.find(w => w.id === id);
  if (win === undefined) return null;
  const ends = Boolean(win.pid) && running(procOf(win)) &&
    !windows.some(w => w.id !== win.id && w.pid === win.pid && w.isLocal === win.isLocal);
  return { win, ends };
}

// A shared process can outlive its window (closing someone else's window leaves its process
// running). The window manager keeps a running index of the processes windows started, from
// spawn until it sees them end (domain.mjs `running`), so Process Manager lists such a process
// from the index alone: its tree is read only when someone opens a window on it again.
const procKey = (procTopic, pid) => procTopic + '/' + pid;
const REOPEN_KINDS = new Set(['terminal', 'tui', 'canvas', 'view']);

/**
 * The index's running processes (`running`: the wm query's `running`) that no open shared window
 * shows and the snapshot does not list (`listed`: process records read from hydrated trees, which
 * carry their own status), oldest first.
 */
export function windowlessRunning(running, windows, listed = []) {
  const known = new Set([
    ...windows.filter(w => !w.isLocal && w.pid && w.procTopic).map(w => procKey(w.procTopic, w.pid)),
    ...listed.filter(p => !p.isLocal && p.pid && p.procTopic).map(p => procKey(p.procTopic, p.pid)),
  ]);
  return (Array.isArray(running) ? running : [])
    .filter(e => typeof e?.pid === 'string' && typeof e.procTopic === 'string' && !known.has(procKey(e.procTopic, e.pid)));
}

/** Process Manager's cells for a windowless running process: what the index says, nothing more. */
export function windowlessRow(entry) {
  return {
    cells: [`${entry.program || entry.title || 'Program'} · ${entry.pid}`, 'Shared', 'running · no window', '—', '—', 'None'],
    actions: ['Open window', 'End'],
  };
}

/** The openWindow arguments that show an indexed process again (the reducer finds its tree in the index). */
export function reopenWindowArgs(entry, suffix) {
  const kind = REOPEN_KINDS.has(entry.kind) ? entry.kind : 'tui';
  const id = `win-${String(entry.pid).replace(/[^A-Za-z0-9._-]/gu, '-').slice(0, 40)}-${String(suffix).replace(/[^A-Za-z0-9]/gu, '').slice(0, 8)}`;
  return {
    id, kind, pid: entry.pid, procTopic: entry.procTopic,
    title: entry.title || entry.program || kind,
    ...(entry.appName ? { appName: entry.appName } : {}),
  };
}
