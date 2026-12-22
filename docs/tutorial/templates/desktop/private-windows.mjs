// Persist and restore a visitor's Private OS open windows across browser reloads.
// Keeps state tiny, validated, and strictly scoped to the current page path.

const RESTORABLE_TOOL_KINDS = new Set(['terminal', 'file-explorer', 'live-preview', 'shared-browser', 'puzzles']);
const MAX_SAVED_WINDOWS = 6;

/** A private window as it is kept across reloads. @typedef {{ id: string, kind: string, title: string, appId?: string }} SavedWindow */
/** @typedef {{ windows: SavedWindow[], focusedId: string | null }} SavedWindows */

export const privateWindowsKey = (pathname = globalThis.location?.pathname ?? '/') =>
  `chronolog.desktop.privateWindows:${pathname || '/'}`;

/**
 * Extract a minimal, safe snapshot of open private windows for localStorage.
 * @param {readonly (import('./desktop-store.mjs').DesktopWindow & { app?: { id?: string } })[] | null | undefined} windows
 * @param {string | null} [focusedId]
 * @returns {SavedWindows}
 */
export function serializePrivateWindows(windows, focusedId = null) {
  if (!Array.isArray(windows)) return { windows: [], focusedId: null };
  /** @type {SavedWindow[]} */
  const list = [];
  const seen = new Set();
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
      });
    }
    if (list.length >= MAX_SAVED_WINDOWS) break;
  }
  const focused = typeof focusedId === 'string' && seen.has(focusedId) ? focusedId : (list.at(-1)?.id ?? null);
  return { windows: list, focusedId: focused };
}

/**
 * Validate raw parsed JSON from localStorage into a clean restore plan.
 * @param {unknown} raw
 * @returns {SavedWindows}
 */
export function parsePrivateWindows(raw) {
  if (!raw || typeof raw !== 'string') return { windows: [], focusedId: null };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.windows)) return { windows: [], focusedId: null };
    /** @type {SavedWindow[]} */
    const windows = [];
    const seen = new Set();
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

/** @param {Pick<Storage, 'getItem'> | null} [storage] @param {string} [pathname] */
export function loadSavedPrivateWindows(storage = globalThis.localStorage, pathname) {
  try {
    return parsePrivateWindows(storage?.getItem?.(privateWindowsKey(pathname)) ?? null);
  } catch {
    return { windows: [], focusedId: null };
  }
}

/**
 * @param {Parameters<typeof serializePrivateWindows>[0]} windows
 * @param {string | null} [focusedId]
 * @param {Pick<Storage, 'setItem' | 'removeItem'> | null} [storage]
 * @param {string} [pathname]
 */
export function savePrivateWindows(windows, focusedId = null, storage = globalThis.localStorage, pathname) {
  try {
    const key = privateWindowsKey(pathname);
    const payload = serializePrivateWindows(windows, focusedId);
    if (!payload.windows.length) storage?.removeItem?.(key);
    else storage?.setItem?.(key, JSON.stringify(payload));
  } catch {}
}

/** @param {Pick<Storage, 'removeItem'> | null} [storage] @param {string} [pathname] */
export function clearSavedPrivateWindows(storage = globalThis.localStorage, pathname) {
  try { storage?.removeItem?.(privateWindowsKey(pathname)); } catch {}
}
