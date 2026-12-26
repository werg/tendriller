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

/** What of a page's runtime (`globalThis.tendril`) storage reads. */
export interface StorageRuntime {
  local?: {
    closed?: boolean;
    registerWipe?: (wipe: () => Promise<void>) => unknown;
  };
}

/** The Web Storage methods a page's storage has. */
export type PageStorage = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>;

export interface GuardStorageOptions {
  runtime?: StorageRuntime | null;
}

export interface OpenPageStorageOptions {
  profileId?: string | null;
  runtime?: StorageRuntime | null;
}

export interface OpenedPageStorage {
  readonly storage: Readonly<PageStorage>;
  readonly viewId: string;
  readonly persistent: boolean;
}

const pageRuntime = (): StorageRuntime | undefined =>
  (globalThis as unknown as { tendril?: StorageRuntime }).tendril;

/** Whether this page's local data was removed from this device (writes must be no-ops). */
export function localDataClosed(runtime: StorageRuntime | null | undefined = pageRuntime()): boolean {
  return runtime?.local?.closed === true;
}

/**
 * Wrap a Web Storage-shaped `storage` so it stops at removal: after `tendril.local.closed`,
 * `setItem` does nothing, `getItem`/`key` return null and `length` is 0, without touching
 * `storage` (so a view store's `readDraft` answers null, never throws).
 */
export function guardStorage(
  storage: PageStorage,
  { runtime = pageRuntime() }: GuardStorageOptions = {},
): Readonly<PageStorage> {
  const open = (): boolean => !localDataClosed(runtime);
  return Object.freeze({
    get length(): number { return open() ? storage.length : 0; },
    key: (index: number): string | null => (open() ? storage.key(index) : null),
    getItem: (key: string): string | null => (open() ? storage.getItem(key) : null),
    setItem(key: string, value: string): void { if (open()) storage.setItem(key, value); },
    // Removal still works after the close; storage that is already gone has nothing to remove.
    removeItem(key: string): void { try { storage.removeItem(key); } catch (error) { if (open()) throw error; } },
  });
}

function memoryStorage(): PageStorage {
  const map = new Map<string, string>();
  return {
    get length(): number { return map.size; },
    key: (index: number): string | null => [...map.keys()][index] ?? null,
    getItem: (key: string): string | null => map.get(key) ?? null,
    setItem: (key: string, value: string): void => { map.set(key, String(value)); },
    removeItem: (key: string): void => { map.delete(key); },
  };
}

// The keys of `prefix` in `base`, presented without the prefix.
function namespaced(base: PageStorage, prefix: string): PageStorage & { clear(): void } {
  const own = (): string[] => {
    const keys: string[] = [];
    for (let index = 0; index < base.length; index++) {
      const key = base.key(index);
      if (key?.startsWith(prefix)) keys.push(key.slice(prefix.length));
    }
    return keys;
  };
  return {
    get length(): number { return own().length; },
    key: (index: number): string | null => own()[index] ?? null,
    getItem: (key: string): string | null => base.getItem(prefix + key),
    setItem: (key: string, value: string): void => base.setItem(prefix + key, value),
    removeItem: (key: string): void => base.removeItem(prefix + key),
    clear(): void { for (const key of own()) base.removeItem(prefix + key); },
  };
}

/**
 * Open this page's storage for browser profile `profileId` (see the module comment). With a
 * page runtime (`globalThis.tendril` by default), the removal wipe also deletes these keys
 * and this tab's view id.
 */
export function openPageStorage(
  { profileId, runtime = pageRuntime() }: OpenPageStorageOptions = {},
): OpenedPageStorage {
  if (typeof profileId !== 'string' || !profileId) throw TypeError('openPageStorage needs the browser profileId');
  const viewKey = `${NAMESPACE}${profileId}:view`;
  let base: PageStorage;
  let tab: Storage | undefined;
  let viewId: string;
  let persistent = true;
  try {
    base = globalThis.localStorage;
    tab = globalThis.sessionStorage;
    viewId = tab.getItem(viewKey) || crypto.randomUUID();
    if (!localDataClosed(runtime)) tab.setItem(viewKey, viewId);
  } catch {
    base = memoryStorage();
    tab = undefined;
    viewId = crypto.randomUUID();
    persistent = false;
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
