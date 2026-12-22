// This page's own browser storage (drafts, retained operation references, small view state),
// scoped to one browser profile and closed for good when this device's local data is removed.
//
// `openPageStorage({ profileId })` returns `{ storage, viewId, persistent }`:
// - `storage` is a Web Storage-shaped object for `createViewStore({ storage, ... })` and
//   helpers such as `mountDevices({ storage })`. Its keys live under one per-profile namespace
//   of `localStorage`, so the removal wipe deletes every one of them.
// - `viewId` is this tab's view id (kept in `sessionStorage` across reloads of the tab).
// - `persistent` is false when browser storage is unavailable and drafts last only while
//   the page stays open.
//
// Once `tendril.local.closed` turns true (a confirmed removal, or "Sign out and remove this
// page's data from this device"), writes through `storage` do nothing and reads return null,
// so a late `pagehide`, `visibilitychange` or input save cannot put data back after the wipe.
// Templates need no checks of their own. See docs/LOCAL_FIRST.md.

const NAMESPACE = 'tendril-page:';

/**
 * What of a page's runtime (`globalThis.tendril`) storage reads.
 * @typedef {{ local?: { closed?: boolean, registerWipe?: (wipe: () => Promise<void>) => unknown } }} StorageRuntime
 */
/** The Web Storage methods a page's storage has. @typedef {Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>} PageStorage */

const pageRuntime = () => /** @type {{ tendril?: StorageRuntime }} */ (/** @type {unknown} */ (globalThis)).tendril;

/**
 * Whether this page's local data was removed from this device (writes must be no-ops).
 * @param {StorageRuntime | null} [runtime]
 */
export function localDataClosed(runtime = pageRuntime()) {
  return runtime?.local?.closed === true;
}

/**
 * Wrap a Web Storage-shaped `storage` so it stops at removal: after `tendril.local.closed`,
 * `setItem` does nothing, `getItem`/`key` return null and `length` is 0, without touching
 * `storage` (so a view store's `readDraft` answers null, never throws).
 *
 * @param {PageStorage} storage
 * @param {{ runtime?: StorageRuntime | null }} [options]
 * @returns {Readonly<PageStorage>}
 */
export function guardStorage(storage, { runtime = pageRuntime() } = {}) {
  const open = () => !localDataClosed(runtime);
  return Object.freeze({
    get length() { return open() ? storage.length : 0; },
    key: (/** @type {number} */ index) => (open() ? storage.key(index) : null),
    getItem: (/** @type {string} */ key) => (open() ? storage.getItem(key) : null),
    setItem(/** @type {string} */ key, /** @type {string} */ value) { if (open()) storage.setItem(key, value); },
    // Removal still works after the close; storage that is already gone has nothing to remove.
    removeItem(/** @type {string} */ key) { try { storage.removeItem(key); } catch (error) { if (open()) throw error; } },
  });
}

function memoryStorage() {
  const map = /** @type {Map<string, string>} */ (new Map());
  return {
    get length() { return map.size; }, key: (/** @type {number} */ index) => [...map.keys()][index] ?? null,
    getItem: (/** @type {string} */ key) => map.get(key) ?? null, setItem: (/** @type {string} */ key, /** @type {string} */ value) => { map.set(key, String(value)); }, removeItem: (/** @type {string} */ key) => { map.delete(key); },
  };
}

// The keys of `prefix` in `base`, presented without the prefix.
function namespaced(/** @type {PageStorage} */ base, /** @type {string} */ prefix) {
  const own = () => {
    const keys = [];
    for (let index = 0; index < base.length; index++) { const key = base.key(index); if (key?.startsWith(prefix)) keys.push(key.slice(prefix.length)); }
    return keys;
  };
  return {
    get length() { return own().length; },
    key: (/** @type {number} */ index) => own()[index] ?? null,
    getItem: (/** @type {string} */ key) => base.getItem(prefix + key),
    setItem: (/** @type {string} */ key, /** @type {string} */ value) => base.setItem(prefix + key, value),
    removeItem: (/** @type {string} */ key) => base.removeItem(prefix + key),
    clear() { for (const key of own()) base.removeItem(prefix + key); },
  };
}

/**
 * Open this page's storage for browser profile `profileId` (see the module comment). With a
 * page runtime (`globalThis.tendril` by default), the removal wipe also deletes these keys
 * and this tab's view id.
 * @param {{ profileId?: string | null, runtime?: StorageRuntime | null }} [options]
 */
export function openPageStorage({ profileId, runtime = pageRuntime() } = {}) {
  if (typeof profileId !== 'string' || !profileId) throw TypeError('openPageStorage needs the browser profileId');
  const viewKey = `${NAMESPACE}${profileId}:view`;
  let base, tab, viewId, persistent = true;
  try {
    base = globalThis.localStorage; tab = globalThis.sessionStorage;
    viewId = tab.getItem(viewKey) || crypto.randomUUID();
    if (!localDataClosed(runtime)) tab.setItem(viewKey, viewId);
  } catch {
    base = memoryStorage(); tab = undefined; viewId = crypto.randomUUID(); persistent = false;
  }
  const scoped = namespaced(base, `${NAMESPACE}${profileId}:`);
  try {
    runtime?.local?.registerWipe?.(async () => {
      try { scoped.clear(); } catch { /* Storage unavailable. */ }
      try { tab?.removeItem(viewKey); } catch { /* Storage unavailable. */ }
    });
  } catch { /* No page runtime. */ }
  return Object.freeze({ storage: guardStorage(scoped, { runtime }), viewId, persistent });
}
