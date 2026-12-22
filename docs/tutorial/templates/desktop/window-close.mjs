// What closing a window does, decided from the windows as they are when it closes: a window's
// record changes after it opens (a terminal gets the pid of the job it starts), so the record a
// window's close button was made with must never decide which process ends.

/** @typedef {import('./desktop-store.mjs').DesktopWindow} DesktopWindow */
/** @typedef {{ pid?: string, procTopic?: string, status?: string, isLocal?: boolean, frame?: { format?: string } | null }} ProcSummary */
/** @typedef {import('@chronolog/wasm-os/shapes').ProcRecord['status']} ProcStatus */

const RUNNING = (/** @type {ProcSummary | null | undefined} */ proc) => Boolean(proc) && !['exited', 'killed'].includes(proc?.status ?? '');

/**
 * The window `id` among `windows` (its current record) and whether its process ends with it: it
 * has one, it still runs (`procOf`), and no other window of the same kind (private or shared)
 * shows it. Null when no window `id` is open.
 */
/**
 * @template {DesktopWindow} W
 * @template {ProcSummary | null | undefined} P
 * @param {W[]} windows
 * @param {string} id
 * @param {(win: W) => P} procOf
 * @param {(proc: P) => boolean} [running]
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
// from the index alone: its tree is read only when someone opens a window on it again. The index
// is bounded: full, it drops its oldest entry no window shows and counts it (`unlisted`). Show all
// reads every tree, at the person's request, and lists those too.
const procKey = (/** @type {string | undefined} */ procTopic, /** @type {string | undefined} */ pid) => procTopic + '/' + pid;
const REOPEN_KINDS = new Set(['terminal', 'tui', 'canvas', 'view']);

/** A running process as the window manager's index keeps it. @typedef {{ pid: string, procTopic: string, program?: string, title?: string, kind?: string, appName?: string | null }} RunningEntry */

/**
 * The index's running processes (`running`: the wm query's `running`) that no open shared window
 * shows and the snapshot does not list (`listed`: process records read from hydrated trees, which
 * carry their own status), oldest first.
 * @param {unknown} running
 * @param {DesktopWindow[]} windows
 * @param {ProcSummary[]} [listed]
 * @returns {RunningEntry[]}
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
export function windowlessRow(/** @type {RunningEntry} */ entry) {
  return {
    cells: [`${entry.program || entry.title || 'Program'} · ${entry.pid}`, 'Shared', 'running · no window', '—', '—', 'None'],
    actions: ['Open window', 'End'],
  };
}

/** The openWindow arguments that show an indexed process again (the reducer finds its tree in the index). */
export function reopenWindowArgs(/** @type {RunningEntry} */ entry, /** @type {unknown} */ suffix) {
  const kind = REOPEN_KINDS.has(entry.kind ?? '') ? /** @type {string} */ (entry.kind) : 'tui';
  const id = `win-${String(entry.pid).replace(/[^A-Za-z0-9._-]/gu, '-').slice(0, 40)}-${String(suffix).replace(/[^A-Za-z0-9]/gu, '').slice(0, 8)}`;
  return {
    id, kind, pid: entry.pid, procTopic: entry.procTopic,
    title: entry.title || entry.program || kind,
    ...(entry.appName ? { appName: entry.appName } : {}),
  };
}

/** Process Manager's note on the processes the full index dropped (`unlisted`), or '' for none. */
export function unlistedNote(/** @type {number} */ count) {
  if (!Number.isSafeInteger(count) || count < 1) return '';
  return count === 1 ? '1 older process without a window isn\u2019t listed' : `${count} older processes without a window aren\u2019t listed`;
}

const MACHINERY_TOPIC_RE = /^proc-tree\/(?:tpl-|nb-)/u;
/**
 * After Show all read every tree (`listed`: their records): how many shared processes run that no
 * shared window shows and the index (`running`) does not hold. The page lowers `unlisted` to it.
 * @template {ProcSummary} P
 * @param {P[]} listed
 * @param {DesktopWindow[]} windows
 * @param {unknown} running
 * @param {(proc: P) => unknown} isRunning
 */
export function unlistedRunning(listed, windows, running, isRunning) {
  const known = new Set([
    ...windows.filter(w => !w.isLocal && w.pid && w.procTopic).map(w => procKey(w.procTopic, w.pid)),
    ...(/** @type {RunningEntry[]} */ (Array.isArray(running) ? running : [])).map(e => procKey(e.procTopic, e.pid)),
  ]);
  return listed.filter(p => !p.isLocal && p.pid && typeof p.procTopic === 'string' && !MACHINERY_TOPIC_RE.test(p.procTopic) &&
    isRunning(p) && !known.has(procKey(p.procTopic, p.pid))).length;
}

/** The window kind that shows a process record: its frame decides, as a fork's window does. */
export const procWindowKind = (/** @type {ProcSummary | null | undefined} */ p) => (p?.frame?.format === 'chronolog-view/v1' ? 'view' : p?.frame ? 'canvas' : 'tui');
