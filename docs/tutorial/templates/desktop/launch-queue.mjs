// Launches asked for before the workspace opens wait here (page.mjs queues a click on Terminal,
// Pi, Files, Live Preview, Connect agent or Remix and replays it once the workspace is ready).
// Every control that launches the same app shows that it is waiting: `data-queued`, `aria-busy`
// and a tooltip, on the launcher itself and on each shortcut to it (`[data-launch]`: the taskbar
// pin, the desktop icon), until the launch is replayed or the queue is dropped.
//
// `notify(id, button, cancel)` tells the person once per queued app (the Desktop: a toast with
// Cancel, which matters for an app with no pin, asked for from the Apps drawer); it returns
// `{ dismiss() }`, called when the launch is replayed, cancelled or dropped.
//
//   createLaunchQueue({ doc, notify })  { size, set(id, button), has(id), delete(id), take(), clear() }

const SAFE_ID = /^[A-Za-z0-9_-]+$/u;
const WAITING = 'Opens as soon as the workspace is ready';
const WAITING_AFTER = ' · ' + WAITING.toLowerCase();

/** @typedef {{ dismiss?(): unknown }} LaunchNote */
/**
 * @param {{ doc?: Document, notify?: ((id: string, button: HTMLElement, cancel: () => boolean) => LaunchNote) | null }} [options]
 */
export function createLaunchQueue({ doc = globalThis.document, notify = null } = {}) {
  /** @type {Map<string, HTMLElement>} */
  const queued = new Map();
  /** @type {Map<string, LaunchNote>} */
  const notes = new Map();
  const unnote = (/** @type {string} */ id) => { const note = notes.get(id); notes.delete(id); try { note?.dismiss?.(); } catch { /* Gone already */ } };
  const controls = (/** @type {string} */ id) => {
    if (!doc || !SAFE_ID.test(id)) return [];
    const own = doc.getElementById(id);
    return [...(own ? [own] : []), .../** @type {NodeListOf<HTMLElement>} */ (doc.querySelectorAll(`[data-launch="${id}"]`))];
  };
  const mark = (/** @type {string} */ id, /** @type {boolean} */ on) => {
    for (const node of controls(id)) {
      if (on) {
        if (!('queued' in node.dataset)) node.dataset.queuedTitle = node.title ?? '';
        node.dataset.queued = '';
        node.setAttribute('aria-busy', 'true');
        node.title = node.dataset.queuedTitle ? node.dataset.queuedTitle + WAITING_AFTER : WAITING;
      } else if ('queued' in node.dataset) {
        node.title = node.dataset.queuedTitle ?? '';
        delete node.dataset.queued;
        delete node.dataset.queuedTitle;
        node.removeAttribute('aria-busy');
      }
    }
  };
  const drop = () => {
    for (const id of queued.keys()) { mark(id, false); unnote(id); }
    const launches = [...queued.values()];
    queued.clear();
    return launches;
  };
  /** Cancel one queued launch; true if it was queued. */
  const cancel = (/** @type {string} */ id) => {
    if (!queued.has(id)) return false;
    queued.delete(id);
    mark(id, false);
    unnote(id);
    return true;
  };
  const queue = {
    get size() { return queued.size; },
    has: (/** @type {string} */ id) => queued.has(id),
    /** Queue the launch `button` makes, under the launcher's id; asking again changes nothing. */
    set(/** @type {string} */ id, /** @type {HTMLElement} */ button) {
      const fresh = !queued.has(id);
      queued.set(id, button);
      mark(id, true);
      if (fresh && notify) notes.set(id, notify(id, button, () => cancel(id)));
      return queue;
    },
    delete: cancel,
    /** The queued launchers, in the order asked, for replay; their controls stop waiting. */
    take: () => drop(),
    /** Drop the queue (the workspace did not open); returns how many launches were dropped. */
    clear: () => drop().length,
  };
  return queue;
}
