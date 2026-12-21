import { stepHasContent } from '@chronolog/wasm-os/proc-interactions';

/**
 * Read the bounded history supplied by proc-tree, rather than counting updates seen by this tab.
 *
 * Like an app window's history (app-timeline.mjs), the bar stays out of the way until the person
 * opens it (the window's ⋯ menu "History": setOpen) and shows by itself while an earlier step is on
 * screen. Hiding it while an earlier step shows returns to Live first.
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

  const keyOf = entry => `${entry.step}:${entry.stepId ?? entry.checkpointRoot ?? ''}`;
  let proc, history = [], pinned = null, selected = null, historyOpen = Boolean(open);
  let hydratedStep = -1, hydratedHistory = null, hydrating = false;

  const mergeHydrated = list => {
    if (!hydratedHistory?.length || !Array.isArray(list)) return list;
    const byKey = new Map(hydratedHistory.map(e => [keyOf(e), e]));
    return list.map(entry => (stepHasContent(entry) ? entry : (byKey.get(keyOf(entry)) ?? entry)));
  };

  const hydrateIfNeeded = entry => {
    if (!entry || stepHasContent(entry) || typeof loadFullHistory !== 'function' || hydrating) return;
    if (hydratedStep === (proc?.step ?? -1)) return;
    hydrating = true;
    const targetStep = proc?.step ?? -1;
    void Promise.resolve(loadFullHistory()).then(fullProc => {
      if (Array.isArray(fullProc?.stepHistory)) {
        hydratedStep = fullProc.step ?? targetStep;
        hydratedHistory = fullProc.stepHistory;
        history = mergeHydrated(history);
        if (pinned !== null) show();
      }
    }).catch(() => {}).finally(() => { hydrating = false; });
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
    label.textContent = selected ? `Step ${selected.step} of ${proc.step}` : `Live · Step ${proc.step}`;
    // The slider says the step, not its index in the bounded history
    range.setAttribute('aria-valuetext', label.textContent);
    bar.classList.toggle('historical', Boolean(selected));
    live.hidden = !selected;
    if (selected && !stepHasContent(selected)) {
      hydrateIfNeeded(selected);
    } else {
      render(selected ? { ...proc, ...selected } : proc);
    }
    onSelect(selected);
  };
  range.oninput = () => {
    const index = Number(range.value);
    pinned = index < history.length - 1 ? keyOf(history[index]) : null;
    show();
  };
  live.onclick = () => { pinned = null; show(); };
  const setOpen = next => {
    historyOpen = Boolean(next);
    if (!historyOpen) pinned = null;
    if (proc) show();
    if (historyOpen && !bar.hidden) range.focus({ preventScroll: true });
  };
  close.onclick = () => {
    setOpen(false);
    container.closest?.('.wm-window')?.querySelector('[data-action="window-menu"]')?.focus({ preventScroll: true });
  };
  return {
    get historical() { return pinned !== null; },
    /** Whether there is history to show (two steps or more) in a mounted window */
    get available() { return bar.isConnected && history.length >= 2; },
    /** Whether the bar shows: opened by the person or an earlier step on screen */
    get open() { return !bar.hidden; },
    setOpen,
    update(next) {
      if (!next) return;
      proc = next;
      history = mergeHydrated(next.stepHistory ?? []);
      show();
    },
  };
}
