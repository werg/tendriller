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
