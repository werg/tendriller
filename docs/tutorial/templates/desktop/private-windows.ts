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

/** Extract a minimal, safe snapshot of open private windows, for storage. */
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

/** Validate stored JSON into a clean restore plan. */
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

/** Where the windows are kept: a tab's own, and the last change of any tab, which a new tab starts from. */
export interface WindowStores {
  readonly tab: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  readonly shared: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
}
// Read inside each try: a browser that blocks site data throws at the property itself
const browserStores = (): WindowStores => ({ tab: globalThis.sessionStorage, shared: globalThis.localStorage });

/** The windows to open again: this tab's, also when it had closed them all, else those of the tab that changed last. */
export function loadSavedPrivateWindows(stores?: WindowStores, pathname?: string): SavedWindows {
  try {
    const { tab, shared } = stores ?? browserStores(), key = privateWindowsKey(pathname);
    return parsePrivateWindows(tab.getItem(key) ?? shared.getItem(key));
  } catch {
    return { windows: [], focusedId: null };
  }
}

/** Keep this tab's windows. Called at every redraw: nothing is written while they stay the same. */
export function savePrivateWindows(
  windows: readonly (DesktopWindow & { app?: { id?: string } })[] | null | undefined,
  focusedId: string | null = null,
  stores?: WindowStores,
  pathname?: string,
): void {
  try {
    const { tab, shared } = stores ?? browserStores(), key = privateWindowsKey(pathname);
    const payload = serializePrivateWindows(windows, focusedId), encoded = JSON.stringify(payload);
    if (tab.getItem(key) === encoded) return;
    tab.setItem(key, encoded);
    if (payload.windows.length) shared.setItem(key, encoded);
    else shared.removeItem(key);
  } catch { /* Storage is blocked or full: the windows open empty next time */ }
}

export function clearSavedPrivateWindows(stores?: WindowStores, pathname?: string): void {
  try {
    const { tab, shared } = stores ?? browserStores(), key = privateWindowsKey(pathname);
    tab.removeItem(key);
    shared.removeItem(key);
  } catch { /* Storage is blocked: nothing was kept */ }
}
