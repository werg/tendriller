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
        return project(JSON.parse(storage?.getItem(key) ?? '[]')).map(({id,kind,appName}) =>
          ({id,label:titles.get(appName) ?? labels.get(kind)}));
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
