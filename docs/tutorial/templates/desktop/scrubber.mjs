import { stepHasContent } from '@chronolog/wasm-os/proc-interactions';

/** @typedef {import('@chronolog/wasm-os/shapes').ProcStep} ProcStep */
/** @typedef {import('@chronolog/wasm-os/shapes').ProcView} ProcView */

/**
 * Read the bounded history supplied by proc-tree, rather than counting updates seen by this tab.
 *
 * Like an app window's history (app-timeline.mjs), the bar stays out of the way until the person
 * opens it (the window's ⋯ menu "History": setOpen) and shows by itself while an earlier step is on
 * screen. Hiding it while an earlier step shows returns to Live first.
 * @param {HTMLElement} container
 * @param {{ render: (proc: ProcView) => unknown, onSelect?: (step: ProcStep | null) => unknown, loadFullHistory?: (() => { stepHistory?: ProcStep[] } | null | undefined | Promise<{ stepHistory?: ProcStep[] } | null | undefined>) | null, open?: boolean }} options
 */
export function mountProcessScrubber(container, { render, onSelect = () => {}, loadFullHistory = null, open = false }) {
  const bar = document.createElement('div');
  bar.className = 'scrubber-bar';
  bar.hidden = true;
  const label = document.createElement('span');
  const range = document.createElement('input');
  range.type = 'range';
  range.min = '0';
  range.setAttribute('aria-label', 'App history');
  const live = document.createElement('button');
  live.type = 'button';
  live.textContent = 'Back to Live';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'scrubber-close';
  close.textContent = '×';
  close.title = 'Hide history';
  close.setAttribute('aria-label', 'Hide history');
  bar.append(label, range, live, close);
  container.append(bar);

  const keyOf = (/** @type {ProcStep} */ entry) => `${entry.step}:${entry.stepId ?? entry.checkpointRoot ?? ''}`;
  /** @type {ProcView | undefined} */
  let proc;
  /** @type {ProcStep[]} */
  let history = [];
  /** @type {string | null} */
  let pinned = null;
  /** @type {ProcStep | null} */
  let selected = null;
  let historyOpen = Boolean(open);
  // The bounded history strips older screens; the full history (loadFullHistory) holds them
  /** @type {ProcStep[] | null} */
  let fullHistory = null;
  let loading = false;
  // Steps whose screen a full load did not bring back (or could not): not kept on this device
  const unavailable = new Set();

  const withFullHistory = (/** @type {ProcStep[]} */ list) => {
    if (!fullHistory?.length || !Array.isArray(list)) return list;
    const byKey = new Map(fullHistory.map(e => [keyOf(e), e]));
    return list.map(entry => (stepHasContent(entry) ? entry : (byKey.get(keyOf(entry)) ?? entry)));
  };

  // Load the full history once for `entry`, a step without its screen; then show it, or say why not
  const load = (/** @type {ProcStep} */ entry) => {
    if (loading) return;
    loading = true;
    const key = keyOf(entry);
    void Promise.resolve().then(/** @type {NonNullable<typeof loadFullHistory>} the caller saw it */ (loadFullHistory)).then(full => {
      if (!Array.isArray(full?.stepHistory)) return;
      fullHistory = full.stepHistory;
      history = withFullHistory(history);
    }).catch(() => {}).finally(() => {
      loading = false;
      if (!stepHasContent(history.find(e => keyOf(e) === key))) unavailable.add(key);
      if (pinned !== null) show();
    });
  };

  const show = () => {
    if (!proc) return;
    const idx = pinned === null ? -1 : history.findIndex(entry => keyOf(entry) === pinned);
    if (idx === -1) pinned = null;
    selected = idx === -1 ? null : history[idx];
    const count = history.length;
    bar.hidden = count < 2 || !(historyOpen || selected);
    range.max = String(Math.max(0, count - 1));
    range.value = String(idx === -1 ? Math.max(0, count - 1) : idx);
    // A step whose screen this device lacks: the window shows Live, and the label says so and why
    const missing = Boolean(selected) && !stepHasContent(selected);
    const waiting = missing && typeof loadFullHistory === 'function' && !unavailable.has(keyOf(/** @type {ProcStep} missing */ (selected)));
    if (waiting) load(/** @type {ProcStep} */ (selected));
    label.textContent = !selected ? `Live · Step ${proc.step}`
      : `Step ${selected.step} of ${proc.step}` + (waiting ? ' · loading, showing Live' : missing ? ' · not kept on this device, showing Live' : '');
    // The slider says the step, not its index in the bounded history
    range.setAttribute('aria-valuetext', label.textContent);
    bar.classList.toggle('historical', Boolean(selected));
    live.hidden = !selected;
    render(selected && !missing ? { ...proc, ...selected } : proc);
    onSelect(selected);
  };
  range.oninput = () => {
    const index = Number(range.value);
    pinned = index < history.length - 1 ? keyOf(history[index]) : null;
    show();
  };
  live.onclick = () => { pinned = null; show(); };
  const setOpen = (/** @type {boolean} */ next) => {
    historyOpen = Boolean(next);
    if (!historyOpen) pinned = null;
    if (proc) show();
    if (historyOpen && !bar.hidden) range.focus({ preventScroll: true });
  };
  close.onclick = () => {
    setOpen(false);
    /** @type {HTMLElement | null | undefined} */ (container.closest?.('.wm-window')?.querySelector('[data-action="window-menu"]'))?.focus({ preventScroll: true });
  };
  return {
    get historical() { return pinned !== null; },
    /** Whether there is history to show (two steps or more) in a mounted window */
    get available() { return bar.isConnected && history.length >= 2; },
    /** Whether the bar shows: opened by the person or an earlier step on screen */
    get open() { return !bar.hidden; },
    setOpen,
    update(/** @type {ProcView | null | undefined} */ next) {
      if (!next) return;
      proc = next;
      history = withFullHistory(next.stepHistory ?? []);
      show();
    },
  };
}
