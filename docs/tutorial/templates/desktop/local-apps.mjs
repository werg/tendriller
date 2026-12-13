import { prepareAppFrame, preparedBranch } from './app-frame.mjs';
import { builtin, builtinIsReady } from './app-assets.mjs';
import { appSaves } from './app-saves.mjs';
export { mountLocalApp } from './app-timeline.mjs';

import { catalog } from './gui-catalog.mjs';

import { canWarm } from './startup.mjs';

// Drawer category for bundled apps; the rest are games and simulations.
const CREATE = new Set(['vector', 'art', 'cad']);

// Warm a single small document at a time. Hover intent and keyboard focus
// can nominate the next one. Never speculate on multi-part apps or engines.
let warming = false;
export function warmLocalApp(id) {
  const spec = catalog.find(app => app.id === id);
  if (!spec || spec.parts || spec.engine || warming || builtinIsReady(id)) return;
  const manifest = globalThis.__TENDRIL__?.publication?.assets;
  const size = manifest?.find(asset=>asset.path===id+'.json')?.size ?? (!manifest && id==='fifteen' ? 180000 : 0);
  const eligible = () => canWarm({size, visible:!document.hidden,connection:navigator.connection});
  if (!eligible()) return;
  const warm = () => {
    if (warming || !eligible() || builtinIsReady(id)) return;
    warming = true;
    void builtin(id).then(app => { if (eligible()) prepareAppFrame(app); }).catch(() => {}).finally(() => { warming = false; });
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(warm);
  else setTimeout(warm, 50);
}

export function connectLocalApps({page, open, windows, focus, shared, mergeRecovery, progress}) {
  const get = id => document.getElementById(id);
  const status = get('local-app-status');
  const list = get('local-launchers');
  const shelf = get('app-copies');
  const saves = appSaves(page);

  let copy = 0, renderId = 0;
  function showError(error) {
    status.textContent = error.message;
  }
  async function refresh() {
    const id = ++renderId;
    try {
      // A copy of a shared save that has yet to settle is not a recovered edit
      const records = (await saves.list()).filter(record => !record.recovery?.pending);
      if (id !== renderId) return;
      shelf.replaceChildren();
      get('app-copies-group').hidden = !records.length;
      get('app-copy-count').textContent = String(records.length);
      for (const record of records) {
        const row = document.createElement('div');
        row.className = 'saved-app-row';
        const resume = document.createElement('button');
        resume.type = 'button';
        resume.dataset.resume = record.id;
        const label = document.createElement('strong');
        label.textContent = record.title;
        const step = document.createElement('small');
        step.textContent = record.entries.length + (record.entries.length === 1 ? ' point' : ' points') +
          ' · ' + new Date(record.updated).toLocaleTimeString([], { hour:'2-digit', minute:'2-digit' });
        resume.append(label, step);
        resume.title = 'Resume ' + record.title + ' · ' + record.entries.at(-1).label;
        resume.onclick = () => launch(record.app, record).catch(showError);
        const discard = document.createElement('button');
        discard.type = 'button';
        discard.textContent = '×';
        discard.title = 'Delete saved copy of ' + record.title;
        discard.setAttribute('aria-label', discard.title);
        discard.onclick = async () => {
          if (windows().some(w => w.branch?.id === record.id)) return showError(Error('Close this window before deleting its history.'));
          if (!confirm('Delete all saved points for ' + record.title + ' on this device?')) return;
          try { await saves.remove(record); await refresh(); } catch (error) { showError(error); }
        };
        row.append(resume);
        if (record.recovery && record.recovery.format !== null && mergeRecovery) {
          const merge = document.createElement('button');
          merge.type = 'button';
          merge.textContent = 'Merge into shared';
          merge.onclick = async () => {
            merge.disabled = true;
            status.textContent = 'Checking the original shared checkpoint…';
            try {
              const saved = (await saves.list()).find(candidate => candidate.id === record.id);
              if (!saved) throw Error('This recovery is no longer available on this device.');
              await mergeRecovery(saved);
              status.textContent = 'Recovered edit merged into the shared window.';
            } catch (error) { showError(error); }
            finally { merge.disabled = false; }
          };
          row.append(merge);
        }
        row.append(discard);
        shelf.append(row);
      }
    } catch { showError(Error('Browser storage is unavailable. Checkpoints cannot be saved.')); }
  }
  const pending = new Map();
  function launch(id, record, source, tour = false) {
    if (pending.has(id)) return pending.get(id);
    const title = catalog.find(app=>app.id===id)?.title ?? id;
    const start = performance.now();
    const cached = builtinIsReady(id);
    const run = progress(title, report => openApp(id, record, source, tour, report, () => {
      performance.mark('desktop.app-ready', {detail: {id, cached, elapsedMs: performance.now() - start}});
    }));
    pending.set(id,run);
    return run.finally(()=>pending.delete(id));
  }
  async function openApp(id, record, source, tour, report, onReady) {
    const room = !source && !record && shared?.();
    if (!room && catalog.find(s=>s.id===id)?.seats)
      throw Error('Sign in and select Shared to play together.');
    if (room) {
      const current = windows().filter(w=>!w.isLocal && w.kind==='gui' && w.appName===id)
        .sort((a,b)=>(b.points?.length ?? 0)-(a.points?.length ?? 0))[0];
      if (current && !tour) { focus(current); return; }
      const app = await builtin(id,report);
      report('Opening shared window…');
      return room.launch(app,tour);
    }
    const existing = windows().find(w => w.isLocal && w.kind === 'local-app' &&
      (record ? w.branch.id === record.id : !source && w.app.id === id && !w.source));
    if (existing && !tour) { focus(existing); return; }
    const app = await builtin(id,report);
    if (record && app.build !== record.build) throw Error('This copy needs its original build.');
    const branch = record || {
      id: (!source && !tour && preparedBranch(app)) || crypto.randomUUID(), app: id, build: app.build, entries: [],
      title: source ? app.title + ' · fork ' + (++copy) : tour ? 'Fifteen · guided replay' : app.title,
    };
    const fork = (parent, index) => launch(id, null, {branch: parent, index}).catch(showError);
    open('local-app-' + branch.id, branch.title, 'local-app', {app, branch, source, saves, refresh, fork, tour, onReady});
    get('sidebar').classList.remove('dock-open');
    get('dock-toggle').setAttribute('aria-expanded', 'false');
    get('computer-section').scrollIntoView({block:'start', behavior:'smooth'});
  }
  for (const spec of catalog) {
    if (spec.id==='fifteen') continue;
    const button=document.createElement('button');
    button.type='button';
    button.id='open-'+spec.id;
    let hover;
    button.onpointerenter = () => { hover = setTimeout(()=>warmLocalApp(spec.id),180); };
    button.onpointerleave = () => clearTimeout(hover);
    button.onfocus = () => warmLocalApp(spec.id);
    button.textContent=spec.title;
    if (spec.seats) {
      button.className='sim-launch';
      button.title='Open a shared simulation. Page members can join as players.';
    }
    button.onclick=()=>launch(spec.id).catch(showError);
    const shelf = spec.id.startsWith('puzzle-') ? 'puzzle-launchers' : CREATE.has(spec.id) ? 'create-apps' : null;
    (shelf ? get(shelf) : list).append(button);
  }
  for (const card of document.querySelectorAll('[data-studio]')) {
    const id = card.dataset.studio;
    if (!catalog.some(app => app.id === id)) continue;
    card.disabled = false;
    card.onclick = async () => {
      card.disabled = true;
      card.setAttribute('aria-busy','true');
      const detail = card.querySelector('small');
      const caption = detail.textContent;
      detail.textContent = 'Opening…';
      try {
        await launch(id);
        detail.textContent = caption;
      } catch (error) {
        detail.textContent = error.message;
        showError(error);
      } finally {
        card.disabled = false;
        card.removeAttribute('aria-busy');
      }
    };
  }
  const demo = () => launch('fifteen').catch(showError);
  const watch = () => {
    const code = location.hash.slice(1);
    const moves = /^fifteen=(?:[1-9]|1[0-5])(?:\.(?:[1-9]|1[0-5])){0,46}$/.test(code)
      ? code.slice(8).split('.').map(Number) : [9,13,11];
    return launch('fifteen', null, null, moves).catch(showError);
  };
  get('watch-history').onclick = watch;
  get('watch-history').disabled = false;
  get('try-history').onclick = demo;
  get('open-fifteen').onclick = demo;
  get('try-history').disabled = get('open-fifteen').disabled = false;
  get('app-copies-group').ontoggle = () => { if (get('app-copies-group').open) void refresh(); };
  get('sidebar').addEventListener('drawer:open', () => void refresh());
  void refresh();
  return {demo,watch,resume: record => launch(record.app, record),
    setMergeRecovery(merge) { mergeRecovery = merge; void refresh(); },
  };
}
