/** Read the bounded history supplied by proc-tree, rather than counting updates seen by this tab. */
export function mountProcessScrubber(container, { render, forkAt, canFork, onError }) {
  const bar = document.createElement('div');
  bar.className = 'scrubber-bar';
  bar.hidden = true;
  const label = document.createElement('span');
  const range = document.createElement('input');
  range.type = 'range';
  range.min = '0';
  range.setAttribute('aria-label', 'App history');
  const fork = document.createElement('button');
  fork.type = 'button';
  fork.textContent = 'Fork Here';
  fork.dataset.action = 'fork-here';
  fork.title = 'Split this app from the selected step';
  const live = document.createElement('button');
  live.type = 'button';
  live.textContent = 'Back to Live';
  bar.append(label, range, fork, live);
  container.append(bar);

  const keyOf = entry => `${entry.step}:${entry.stepId ?? entry.checkpointRoot ?? ''}`;
  let proc, history = [], pinned = null, selected = null;
  const show = () => {
    if (!proc) return;
    const idx = pinned === null ? -1 : history.findIndex(entry => keyOf(entry) === pinned);
    if (idx === -1) pinned = null;
    selected = idx === -1 ? null : history[idx];
    const count = history.length;
    bar.hidden = count < 2;
    range.max = String(Math.max(0, count - 1));
    range.value = String(idx === -1 ? Math.max(0, count - 1) : idx);
    label.textContent = selected ? `Step ${selected.step} of ${proc.step}` : `Live · Step ${proc.step}`;
    bar.classList.toggle('historical', Boolean(selected));
    live.hidden = !selected;
    fork.hidden = !selected?.checkpointRoot || !canFork();
    render(selected ? { ...proc, ...selected } : proc);
  };
  range.oninput = () => {
    const index = Number(range.value);
    pinned = index < history.length - 1 ? keyOf(history[index]) : null;
    show();
  };
  live.onclick = () => { pinned = null; show(); };
  fork.onclick = async () => {
    if (!selected?.checkpointRoot || !canFork()) return;
    fork.disabled = true;
    try { await forkAt(selected); }
    catch (error) { onError(error); }
    finally { fork.disabled = false; }
  };
  return {
    get historical() { return pinned !== null; },
    update(next) {
      if (!next) return;
      proc = next;
      history = next.stepHistory ?? [];
      show();
    },
  };
}
