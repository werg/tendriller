// Persist and restore a visitor's Private OS open windows across browser reloads.
// Keeps state tiny, validated, and strictly scoped to the current page path.
import type { DesktopWindow } from './desktop-store.ts';

const RESTORABLE_TOOL_KINDS = new Set(['terminal', 'file-explorer', 'live-preview', 'shared-browser', 'puzzles']);
const MAX_SAVED_WINDOWS = 6;

/** A private window as it is kept across reloads. */
export interface SavedWindow {
  id: string;
  kind: string;
  title: string;
  appId?: string;
  /** the process of a game, which goes on after a reload */
  pid?: string;
}

export interface SavedWindows {
  windows: SavedWindow[];
  focusedId: string | null;
}

export const privateWindowsKey = (pathname: string = globalThis.location?.pathname ?? '/') =>
  `chronolog.desktop.privateWindows:${pathname || '/'}`;

/** Extract a minimal, safe snapshot of open private windows for localStorage. */
export function serializePrivateWindows(
  windows: readonly (DesktopWindow & { app?: { id?: string } })[] | null | undefined,
  focusedId: string | null = null,
): SavedWindows {
  if (!Array.isArray(windows)) return { windows: [], focusedId: null };
  const list: SavedWindow[] = [];
  const seen = new Set<string>();
  for (const w of windows) {
    if (!w || typeof w !== 'object' || !w.isLocal) continue;
    if (typeof w.id !== 'string' || !w.id || seen.has(w.id)) continue;
    if (RESTORABLE_TOOL_KINDS.has(w.kind)) {
      seen.add(w.id);
      list.push({
        id: w.id,
        kind: w.kind,
        title: typeof w.title === 'string' && w.title.trim() ? w.title.trim().slice(0, 60) : w.kind,
      });
    } else if (w.kind === 'local-app' && typeof w.app?.id === 'string' && w.app.id) {
      seen.add(w.id);
      list.push({
        id: w.id,
        kind: 'local-app',
        appId: w.app.id,
        title: typeof w.title === 'string' && w.title.trim() ? w.title.trim().slice(0, 60) : w.app.id,
        ...(w.pid ? { pid: w.pid } : {}),
      });
    }
    if (list.length >= MAX_SAVED_WINDOWS) break;
  }
  const focused = typeof focusedId === 'string' && seen.has(focusedId) ? focusedId : (list.at(-1)?.id ?? null);
  return { windows: list, focusedId: focused };
}

/** Validate raw parsed JSON from localStorage into a clean restore plan. */
export function parsePrivateWindows(raw: unknown): SavedWindows {
  if (!raw || typeof raw !== 'string') return { windows: [], focusedId: null };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.windows)) return { windows: [], focusedId: null };
    const windows: SavedWindow[] = [];
    const seen = new Set<string>();
    for (const item of parsed.windows) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' && item.id.length <= 64 ? item.id : null;
      const kind = typeof item.kind === 'string' ? item.kind : null;
      if (!id || !kind || seen.has(id)) continue;
      if (RESTORABLE_TOOL_KINDS.has(kind)) {
        seen.add(id);
        windows.push({
          id,
          kind,
          title: typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 60) : kind,
        });
      } else if (kind === 'local-app' && typeof item.appId === 'string' && /^[a-z0-9-]+$/u.test(item.appId)) {
        seen.add(id);
        windows.push({
          id,
          kind: 'local-app',
          appId: item.appId,
          title: typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 60) : item.appId,
          ...(typeof item.pid === 'string' && /^[A-Za-z0-9._-]{1,64}$/u.test(item.pid) ? { pid: item.pid } : {}),
        });
      }
      if (windows.length >= MAX_SAVED_WINDOWS) break;
    }
    const focusedId = typeof parsed.focusedId === 'string' && seen.has(parsed.focusedId)
      ? parsed.focusedId
      : (windows.at(-1)?.id ?? null);
    return { windows, focusedId };
  } catch {
    return { windows: [], focusedId: null };
  }
}

export function loadSavedPrivateWindows(storage: Pick<Storage, 'getItem'> | null = globalThis.localStorage, pathname?: string) {
  try {
    return parsePrivateWindows(storage?.getItem?.(privateWindowsKey(pathname)) ?? null);
  } catch {
    return { windows: [], focusedId: null };
  }
}

const lastSavedByStorage = new WeakMap<object, Map<string, string>>();

export function savePrivateWindows(
  windows: readonly (DesktopWindow & { app?: { id?: string } })[] | null | undefined,
  focusedId: string | null = null,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null = globalThis.localStorage,
  pathname?: string,
) {
  try {
    if (!storage) return;
    const key = privateWindowsKey(pathname);
    const payload = serializePrivateWindows(windows, focusedId);
    const encoded = payload.windows.length ? JSON.stringify(payload) : '';
    let seen = lastSavedByStorage.get(storage);
    if (!seen) { seen = new Map(); lastSavedByStorage.set(storage, seen); }
    if (seen.get(key) === encoded) return;
    if (!encoded) storage.removeItem?.(key);
    else storage.setItem?.(key, encoded);
    seen.set(key, encoded);
  } catch {}
}

export function clearSavedPrivateWindows(storage: Pick<Storage, 'removeItem'> | null = globalThis.localStorage, pathname?: string) {
  try {
    const key = privateWindowsKey(pathname);
    if (storage) lastSavedByStorage.get(storage)?.delete(key);
    storage?.removeItem?.(key);
  } catch {}
}
