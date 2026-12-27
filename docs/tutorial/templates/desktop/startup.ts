import { processTreeTopic } from '@chronolog/wasm-os/jobs';
import type { ProcMap, ProcRecord, TopicReader } from '@chronolog/wasm-os/shapes';
import { catalog } from './gui-catalog.ts';
import type { WmState } from './desktop-store.ts';

// A hint for navigation while the worker opens its durable replica. Never
// restore contents, titles, permissions or operations from this index.
const key = 'desktop.last-windows.v1';
/** A shared window as the last-windows index keeps it. */
export type IndexedWindow = { id: string; kind: string; appName?: string; title?: string };

const labels = new Map([['terminal', 'Terminal'], ['tui', 'Terminal app'], ['canvas', 'Canvas'], ['gui', 'App']]);
const titles = new Map(catalog.map(app => [app.id, app.title]));
function project(items: unknown): IndexedWindow[] {
  const result = new Map<string, IndexedWindow>();
  if (Array.isArray(items)) for (const w of items) {
    if (result.size >= 24) break;
    if (typeof w?.id !== 'string' || w.id.length > 160 || !w.id || !labels.has(w.kind)) continue;
    const { id, kind } = w;
    result.set(id, { id, kind, ...(kind === 'gui' && titles.has(w.appName) ? { appName: w.appName } : {}) });
  }
  return [...result.values()];
}
export function desktopIndex(storage: Pick<Storage, 'getItem' | 'setItem'> | null | undefined) {
  let previous: string | undefined;
  return {
    read() {
      try {
        return project(JSON.parse(storage?.getItem(key) ?? '[]')).map(win =>
          ({ ...win, title: titles.get(win.appName ?? '') ?? labels.get(win.kind) }));
      } catch { return []; }
    },
    record(items: unknown) {
      try {
        const next = JSON.stringify(project(items));
        if (previous === next) return;
        storage?.setItem(key, next);
        previous = next;
      } catch { /* No persistent storage or quota. The replica still works. */ }
    },
  };
}

export function canWarm({ size, visible, connection }: {
  size: unknown;
  visible: boolean;
  connection?: { saveData?: boolean; effectiveType?: string };
}): boolean {
  return visible && !connection?.saveData && !['slow-2g', '2g'].includes(connection?.effectiveType ?? '') &&
    Number.isSafeInteger(size) && (size as number) > 0 && (size as number) <= 512 * 1024;
}

/** a read view, or anything that answers topic queries */
export type QueryView = TopicReader & { topics?: readonly string[] };
export type { WmState };

// The shell needs packages and job names, never the OS command/result history.
// Reading the database for a closed inspector can load SQLite on the first frame.
export async function desktopSnapshot(
  view: QueryView,
  osTopic: string,
  inspect: boolean,
) {
  const [wmRaw, osState, db, journals, jobs] = await Promise.all([
    view.query('wm', { query: 'wm', arguments: {} }),
    view.query(osTopic, { query: 'environment' }),
    inspect ? view.query('db', null).catch(() => null) : null,
    view.query('os/journals', null),
    view.query(osTopic, { query: 'jobs' }).catch(() => []),
  ]);
  const wm = (wmRaw ?? { windows: {}, list: [], apps: {} }) as WmState;
  // Read each visible binding once from the same immutable view as the WM.
  // PIDs are unique within a tree only.
  const topics = new Set(((wm.list ?? []).map(win => win.procTopic).filter(Boolean)) as string[]);
  if ((wm.list ?? []).some(win => win.appName === 'notebook')) {
    for (const topic of view.topics ?? []) {
      if (/^proc-tree\/nb-/u.test(topic)) topics.add(topic);
    }
  }
  const trees = Object.fromEntries(await Promise.all([...topics].map(async topic =>
    [topic, (await view.query(topic, { query: 'list', arguments: {} }) as { procs?: ProcMap } | null)?.procs ?? {}])));
  return { wm, trees, journals, os: osState, jobs: Array.isArray(jobs) ? jobs : [], dbRoot: (db as { dbRoot?: string } | null)?.dbRoot ?? null };
}

// A single PID needs one worker query on the reader the caller selected.
export function readDesktopProcess(
  reader: TopicReader,
  pid: string,
  topic = processTreeTopic(pid),
  { history }: { history?: string } = {},
): Promise<ProcRecord | null | undefined> {
  const args = history ? { pid, history } : { pid };
  return reader.query(topic, { query: 'get', arguments: args }) as Promise<ProcRecord | null | undefined>;
}

export function shouldFocusJob(initiatedPid: string | null, mountedPid: string | null, shellFocused: boolean): boolean {
  return shellFocused && initiatedPid !== null && initiatedPid === mountedPid;
}

// A cold owner can attach before the first pull has delivered the room's
// window manager. Reuse an existing snapshot and retry only that missing binding.
export async function initialDesktopSnapshot<T>(
  live: { ready(): Promise<T>; refresh(): Promise<T>; subscribe(listener: (value: T) => unknown): () => unknown },
  session: { sync(): Promise<unknown> },
): Promise<T> {
  const unbound = (error: unknown) => (error as Error | undefined)?.message === 'UNKNOWN_TOPIC:wm';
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
    let stop: (() => unknown) | null = null;
    let done = false;
    stop = live.subscribe(snap => {
      if (done || !snap) return;
      done = true;
      stop?.();
      resolve(snap);
    });
    if (done) stop?.();
  });
}
