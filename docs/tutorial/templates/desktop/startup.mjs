import { processTreeTopic } from '@chronolog/wasm-os/jobs';
import { catalog } from './gui-catalog.mjs';

// A hint for navigation while the worker opens its durable replica. Never
// restore contents, titles, permissions or operations from this index.
const key = 'desktop.last-windows.v1';
const labels = new Map([['terminal','Terminal'],['tui','Terminal app'],['canvas','Canvas'],['gui','App']]);
const titles = new Map(catalog.map(app => [app.id, app.title]));
function project(items) {
  const result = new Map();
  if (Array.isArray(items)) for (const w of items) {
    if (result.size >= 24) break;
    if (typeof w?.id !== 'string' || w.id.length > 160 || !w.id || !labels.has(w.kind)) continue;
    const {id,kind} = w;
    result.set(id, {id,kind,...(kind==='gui' && titles.has(w.appName) ? {appName:w.appName} : {})});
  }
  return [...result.values()];
}
export function desktopIndex(storage) {
  let previous;
  return {
    read() {
      try {
        return project(JSON.parse(storage?.getItem(key) ?? '[]')).map(win =>
          ({...win, title:titles.get(win.appName) ?? labels.get(win.kind)}));
      } catch { return []; }
    },
    record(items) {
      try {
        const next = JSON.stringify(project(items));
        if (previous === next) return;
        storage?.setItem(key,next);
        previous = next;
      } catch { /* No persistent storage or quota. The replica still works. */ }
    },
  };
}

export function canWarm({size,visible,connection}) {
  return visible && !connection?.saveData && !['slow-2g','2g'].includes(connection?.effectiveType) &&
    Number.isSafeInteger(size) && size > 0 && size <= 512 * 1024;
}

// The shell needs packages and job names, never the OS command/result history.
// Reading the database for a closed inspector can load SQLite on the first frame.
export async function desktopSnapshot(view, osTopic, inspect, draftCache = null, session) {
  const [wmRaw, osState, db, journals, jobs] = await Promise.all([
    view.query('wm', { query: 'wm', arguments: {} }),
    view.query(osTopic, { query: 'environment' }),
    inspect ? view.query('db', null).catch(() => null) : null,
    view.query('os/journals',null),
    view.query(osTopic, { query: 'jobs' }).catch(() => []),
  ]);
  const wm = wmRaw ?? { windows: {}, list: [], apps: {} };
  // Read each visible binding once from the same immutable view as the WM.
  // PIDs are unique within a tree only.
  const topics = new Set((wm.list ?? []).map(win => win.procTopic).filter(Boolean));
  if ((wm.list ?? []).some(win => win.appName === 'notebook')) {
    for (const topic of view.topics ?? []) {
      if (/^proc-tree\/(?:nb-|tpl-python-kernel-)/u.test(topic)) topics.add(topic);
    }
  }
  const trees = Object.fromEntries(await Promise.all([...topics].map(async topic =>
    [topic, (await view.query(topic, { query: 'list', arguments: {} }))?.procs ?? {}])));
  const processReads = draftCache ? await fileVersions(view, draftCache, session) : null;
  return { wm, trees, journals, processReads, os: osState, jobs: Array.isArray(jobs) ? jobs : [], dbRoot: db?.dbRoot ?? null };
}

// A single PID needs one worker query on the reader the caller selected.
/**
 * @param {any} reader
 * @param {any} pid
 * @param {any} [topic]
 * @param {{ history?: any }} [options]
 */
export function readDesktopProcess(reader, pid, topic = processTreeTopic(pid), { history } = {}) {
  const args = history ? { pid, history } : { pid };
  return reader.query(topic, { query: 'get', arguments: args });
}

export function shouldFocusJob(initiatedPid, mountedPid, shellFocused) {
  return shellFocused && initiatedPid !== null && initiatedPid === mountedPid;
}

// Keep metadata only. The tree root is a cache key, never a draft guard.
export async function fileVersions(view, cache, session) {
  const root = await view.query('vfs', {query:'treeRoot', arguments:{}});
  if (cache.reads && root === cache.root) return cache.reads;
  // A direct worker query can hydrate cold content without copying the
  // captured domain. Only reuse its answer for this exact filesystem root.
  const request = {query:'tree', arguments:{}};
  const current = await session.query('vfs', request);
  const tree = (current?.treeRoot ?? null) === root ? current : await view.query('vfs', request);
  if (!Array.isArray(tree?.entries) || (tree.treeRoot ?? null) !== root) throw Error('File versions unavailable');
  const reads = Object.fromEntries(tree.entries.map(({path,kind,version,opId,pageRoot}) => [
    path, {kind,version,...(opId != null && {opId}),...(pageRoot != null && {pageRoot})},
  ]));
  Object.assign(cache,{root,reads});
  return reads;
}

export async function readDesktopProcessBasis(session, pid, cache = {}, topic = processTreeTopic(pid)) {
  const view = await session.readView();
  try {
    const proc = await readDesktopProcess(view, pid, topic);
    const reads = await fileVersions(view,cache,session);
    return { proc, reads };
  } finally { await view.release(); }
}

// A cold owner can attach before the first pull has delivered the room's
// window manager. Reuse an existing snapshot and retry only that missing binding.
export async function initialDesktopSnapshot(live, session) {
  const unbound = error => error?.message === 'UNKNOWN_TOPIC:wm';
  try {
    return await live.ready();
  } catch (error) {
    if (!unbound(error)) throw error;
  }
  await session.sync();
  try {
    return await live.refresh();
  } catch (error) {
    if (!unbound(error)) throw error;
  }
  // One sync did not bring the page's window manager yet (a cold visitor's replica is still
  // catching up). The live view reads again on every change, so its first snapshot is the
  // Desktop's first: wait for it rather than failing the boot (that would cancel queued launches).
  return new Promise(resolve => {
    let stop = null, done = false;
    stop = live.subscribe(snap => {
      if (done || !snap) return;
      done = true;
      stop?.();
      resolve(snap);
    });
    if (done) stop();
  });
}
