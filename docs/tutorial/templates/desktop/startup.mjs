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
export async function desktopSnapshot(view, osTopic, procsTopic, inspect, draftCache = null, session) {
  const [wmRaw, osState, procState, db, journals, jobs] = await Promise.all([
    view.query('wm', { query: 'wm', arguments: {} }),
    view.query(osTopic, { query: 'environment' }),
    view.query(procsTopic, { query: 'list', arguments: {} }),
    inspect ? view.query('db', null).catch(() => null) : null,
    view.query('os/journals',null),
    view.query(osTopic, { query: 'jobs' }).catch(() => []),
  ]);
  const wm = wmRaw ?? { windows: {}, list: [], apps: {} };
  const processReads = draftCache ? await fileVersions(view, draftCache, session) : null;
  return { wm, journals, processReads, os: osState, jobs: Array.isArray(jobs) ? jobs : [], procs: procState?.procs ?? {}, dbRoot: db?.dbRoot ?? null };
}

// Opening a remote readView copies every topic's state to the tab. A single PID
// needs one worker query, on the reader the caller selected.
export function readDesktopProcess(reader, pid) {
  return reader.query('procs', { query: 'get', arguments: { pid } });
}

export function shouldFocusJob(initiatedPid, mountedPid, shellFocused) {
  return shellFocused && initiatedPid !== null && initiatedPid === mountedPid;
}

// Keep metadata only. The tree root is a cache key, never a draft guard.
async function fileVersions(view, cache, session) {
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

export async function readDesktopProcessBasis(session, pid, cache = {}) {
  const view = await session.readView();
  try {
    const proc = await readDesktopProcess(view, pid);
    const reads = await fileVersions(view,cache,session);
    return { proc, reads };
  } finally { await view.release(); }
}

// A cold owner can attach before the first pull has delivered the room's
// window manager. Reuse an existing snapshot and retry only that missing binding.
export async function initialDesktopSnapshot(live, session) {
  try {
    return await live.ready();
  } catch (error) {
    if (error?.message !== 'UNKNOWN_TOPIC:wm') throw error;
    await session.sync();
    return live.refresh();
  }
}
