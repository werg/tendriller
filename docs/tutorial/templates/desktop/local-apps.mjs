import { builtin } from './app-frame.mjs';
import { appSaves } from './app-saves.mjs';
export { mountLocalApp } from './app-timeline.mjs';

const catalog = new Map([
  ['nethack', ['NetHack', 18340, 'Turns']],
  ['puzzles', ['Portable Puzzles', 18341, '40 games']],
  ['art', ['Piskel', 18342, 'Draw']],
  ['gedit', ['gedit', 18343, 'GTK']],
  ['qt', ['Qt Robot Arm', 18344, '3D']],
  ['cad', ['OpenSCAD', 18345, 'CAD']],
]);

export function parseLocalApps(manifest) {
  if (manifest.version !== 1 || !Array.isArray(manifest.apps)) throw Error('Unsupported app host');
  const apps = new Map();
  for (const { id, port, key, build } of manifest.apps) {
    const spec = catalog.get(id);
    if (!spec || port !== spec[1] || apps.has(id)) throw Error('Invalid local application');
    if (id === 'gedit' ? !/^[a-f0-9]{48}$/.test(key) :
        key !== undefined || !/^[a-f0-9]{64}$/.test(build)) throw Error('Check the local host version.');
    const origin = 'http://127.0.0.1:' + port;
    if (origin === location.origin) throw Error('The local app needs a separate origin.');
    apps.set(id, { id, build, title: spec[0], src: origin + '/' + (key ? key + '/' : '') });
  }
  return apps;
}

export function connectLocalApps({page, open, windows, focus}) {
  const get = id => document.getElementById(id);
  const connect = get('local-apps');
  const status = get('local-app-status');
  const list = get('local-launchers');
  const shelf = get('app-copies');
  const saves = appSaves(page);
  let apps = new Map();
  let copy = 0, renderId = 0;
  function showError(error) {
    status.textContent = error.message;
    get('local-app-group').open = true;
  }
  async function refresh() {
    const id = ++renderId;
    try {
      const records = await saves.list();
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
        row.append(resume, discard);
        shelf.append(row);
      }
    } catch { showError(Error('Browser storage is unavailable. Checkpoints cannot be saved.')); }
  }
  async function launch(id, record, source) {
    const existing = windows().find(w => w.isLocal && w.kind === 'local-app' &&
      (record ? w.branch.id === record.id : !source && w.app.id === id && !w.source));
    if (existing) { focus(existing); return; }
    const app = id === 'fifteen' ? await builtin() : apps.get(id);
    if (!app) throw Error('Connect the app host to resume this copy.');
    if (record && app.build !== record.build) throw Error('This copy needs its original build.');
    const branch = record || {
      id: crypto.randomUUID(), app: id, build: app.build, entries: [],
      title: source ? app.title + ' · fork ' + (++copy) : app.title,
    };
    const fork = (parent, index) => launch(id, null, {branch: parent, index}).catch(showError);
    open('local-app-' + branch.id, branch.title, 'local-app', {app, branch, source, saves, refresh, fork});
    get('sidebar').classList.remove('dock-open');
    get('dock-toggle').setAttribute('aria-expanded', 'false');
    get('computer-section').scrollIntoView({block:'start', behavior:'smooth'});
  }
  connect.onclick = async () => {
    connect.disabled = true;
    status.textContent = 'Connecting to the local app host…';
    list.replaceChildren();
    try {
      const response = await fetch('http://127.0.0.1:18339/apps', {
        credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw Error('Local app host rejected this origin');
      apps = parseLocalApps(await response.json());
    } catch {
      status.textContent = 'Start the app host for ' + location.origin + ' and allow local network access.';
      return;
    } finally { connect.disabled = false; }
    status.textContent = 'On this device · GTK files are temporary.';
    connect.textContent = 'Reconnect';
    for (const [id, app] of apps) {
      const button = document.createElement('button');
      button.type = 'button';
      button.id = 'open-local-' + id;
      const label = document.createElement('span');
      label.textContent = app.title;
      const tag = document.createElement('span');
      tag.className = 'app-tag';
      tag.textContent = catalog.get(id)[2];
      button.append(label, tag);
      button.onclick = () => launch(id).catch(showError);
      list.append(button);
    }
  };
  const demo = () => launch('fifteen').catch(showError);
  get('try-history').onclick = demo;
  get('open-fifteen').onclick = demo;
  get('try-history').disabled = get('open-fifteen').disabled = false;
  get('app-copies-group').ontoggle = () => { if (get('app-copies-group').open) void refresh(); };
  void refresh();
  return {demo};
}
