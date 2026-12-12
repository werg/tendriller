import { createAppFrame } from './app-frame.mjs';

export function mountLocalApp(body, win, focus) {
  const { app, saves, refresh, fork, source } = win;
  let branch = win.branch;
  let current = null, candidate = null, selected = branch.entries.length - 1;
  let busy = false, disposed = false, waiting = false, unsaved = false;
  let ready = false, manual = false, warning = '', timeout, version = 0;
  const panel = document.createElement('div');
  panel.className = 'local-surface';
  panel.innerHTML = `
    <div class="local-viewport">
      <div class="local-notice" role="status">Opening…</div>
    </div>
    <div class="local-history">
      <button data-step="save" title="Save a checkpoint in this browser">Save</button>
      <button data-step="back" aria-label="Previous checkpoint">↶</button>
      <input type="range" min="0" max="0" value="0" aria-label="Local history">
      <output></output>
      <button data-step="latest">Latest</button>
      <button data-step="fork" title="Open a separate copy at this checkpoint">Fork here</button>
    </div>
    <div class="local-detail" role="status"></div>`;
  body.replaceChildren(panel);
  const el = selector => panel.querySelector(selector);
  const stage = el('.local-viewport'), notice = el('.local-notice');
  const bar = el('.local-history'), detail = el('.local-detail');
  const range = el('input'), counter = el('output');
  const action = name => el('[data-step="' + name + '"]');
  const native = app.id === 'gedit';
  let mode = '';
  function render() {
    const count = branch.entries.length;
    const entry = branch.entries[selected];
    const locked = busy || !!candidate;
    bar.hidden = native || (!ready && !count);
    action('save').disabled = locked || !ready;
    action('fork').disabled = locked || !entry;
    action('back').disabled = locked || selected <= 0;
    action('latest').disabled = locked || selected === count - 1;
    range.disabled = locked || count < 2;
    range.max = String(Math.max(0,count - 1));
    range.value = String(Math.max(0,selected));
    range.setAttribute('aria-valuetext', entry ? entry.label + ' · ' + (selected+1) + ' of ' + count : 'No saves');
    counter.textContent = count ? (selected+1) + ' / ' + count : '0';
    detail.classList.toggle('is-error', !!warning);
    const label = entry ? entry.label + ' · ' + new Date(entry.time).toLocaleTimeString() : '';
    detail.textContent = warning || (native ? 'Temporary GTK session · files disappear when the host stops' :
      !ready && !candidate ? (app.id === 'puzzles' ? 'Choose a puzzle to start a timeline' : 'Waiting for the app') :
      candidate ? 'Restoring into a fresh window…' :
      busy ? 'Saving on this device…' :
      [mode, label || (manual ? 'Save at an idle turn' : 'Ready'), selected < count-1 ? 'Earlier point' : ''].filter(Boolean).join(' · '));
    detail.title = detail.textContent;
  }
  async function capture(explicit = false) {
    if (disposed || !ready || candidate || (manual && !explicit)) return;
    if (busy) { waiting = true; return; }
    busy = true;
    warning = '';
    const epoch = version;
    const view = current;
    render();
    try {
      const {bytes, label} = await view.request('save');
      if (disposed || epoch !== version || view !== current) return;
      const previous = branch.entries[selected];
      const next = await saves.save(branch, bytes, label, previous?.id, view.path);
      branch = next;
      selected = next.entries.length - 1;
      unsaved = false;
      refresh();
    } catch (error) {
      if (!disposed && epoch === version) {
        warning = error.message;
        unsaved = true;
      }
    } finally {
      busy = false;
      render();
      if (waiting) { waiting = false; void capture(); }
    }
  }
  function failed(view, error) {
    if (disposed || candidate !== view) return;
    clearTimeout(timeout);
    view.destroy();
    candidate = null;
    if (current) current.frame.inert = false;
    notice.hidden = !!current;
    notice.textContent = 'Could not open this checkpoint.';
    warning = error.message;
    render();
  }
  function start(record, entry, bytes) {
    const restoring = !!entry;
    if (current) current.frame.inert = true;
    notice.hidden = false;
    notice.textContent = restoring ? 'Restoring ' + app.title + '…' : 'Opening ' + app.title + '…';
    const view = createAppFrame(stage, app, branch.id, entry?.path, {
      focus: () => { if (!disposed && view === current) focus(); },
      navigate() {
        if (view === current) { version++; ready = false; render(); }
      },
      changed() {
        if (current === view && ready) { unsaved = true; void capture(); }
      },
      async ready(info) {
        if (disposed || (current !== view && candidate !== view)) return;
        try {
          const resuming = candidate === view;
          if (resuming) {
            if (view.path !== entry.path) throw Error('The saved application route is unavailable.');
            const reply = await view.request('restore', bytes);
            if (!reply.restored) throw Error('The app rejected this checkpoint.');
            if (disposed || candidate !== view) return;
            if (record.id !== branch.id) {
              // Give the fork its own independent retained bytes.
              const original = await saves.load(record, entry, app);
              branch = await saves.save(branch, original, entry.label, entry.id, entry.path);
              selected = 0;
              refresh();
            } else selected = branch.entries.findIndex(point => point.id === entry.id);
            if (disposed || candidate !== view) return;
            unsaved = false;
            current?.destroy();
            current = view;
            candidate = null;
            view.frame.style.visibility = '';
            view.frame.inert = false;
            version++;
          }
          clearTimeout(timeout);
          notice.hidden = true;
          warning = '';
          ready = true;
          manual = !!info.manual;
          mode = info.mode === 'replay' ? 'Input replay' : manual ? 'Manual save' :
            info.mode === 'wasm' ? 'Wasm checkpoint' : 'Local history';
          render();
          if (!resuming && !manual) void capture();
        } catch (error) { failed(view, error); }
      },
    });
    if (restoring) {
      candidate = view;
      view.frame.inert = true;
      view.frame.style.visibility = 'hidden';
      timeout = setTimeout(() => failed(view, Error('Restore timed out. The original is unchanged.')), 45000);
    } else {
      current = view;
      view.frame.onload = () => { if (!disposed && !candidate) notice.hidden = true; };
    }
    render();
  }
  async function seek(record, index) {
    if (candidate || busy || disposed) return;
    const entry = record.entries[index];
    if (!entry || (current && index === selected && ready)) return;
    if (unsaved && !confirm('Leave the current unsaved changes and restore the selected checkpoint?')) return render();
    warning = '';
    busy = true;
    render();
    try {
      const bytes = await saves.load(record, entry, app);
      if (!disposed) start(record, entry, bytes);
    } catch (error) {
      warning = error.message;
      if (!current) notice.textContent = 'Could not restore this copy.';
    } finally { busy = false; render(); }
  }
  range.oninput = () => {
    const i = Number(range.value);
    const entry = branch.entries[i];
    if (!entry) return;
    counter.textContent = (i+1) + ' / ' + branch.entries.length;
    detail.textContent = entry.label + ' · ' + new Date(entry.time).toLocaleTimeString();
  };
  range.onchange = () => void seek(branch, Number(range.value));
  action('back').onclick = () => void seek(branch, selected - 1);
  action('latest').onclick = () => void seek(branch, branch.entries.length - 1);
  action('save').onclick = () => void capture(true);
  action('fork').onclick = () => fork(branch, selected);
  if (source) void seek(source.branch, source.index);
  else if (selected >= 0) void seek(branch, selected);
  else start(null, null, null);
  return {
    destroy() {
      disposed = true;
      clearTimeout(timeout);
      candidate?.destroy();
      current?.destroy();
    },
  };
}
