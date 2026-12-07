// Stale-while-revalidate first paint for
// `createLiveView(session, derive, { persistKey, storage: liveViewStorage(profileId) })`.
//
// The live view writes every coherent snapshot it derives to this profile's IndexedDB
// database `chronolog-views:<profileId>`. A page reads that copy at startup and paints it,
// marked stale, before its Worker, WASM and local database are open; the live view then
// replaces it with a current snapshot. Staleness window: from page start until the first
// current read. Non-paranoid sessions may render received snapshot data immediately, then
// verify original history in the background. Controls and executable code remain verified.
// Reloads may also paint this device's own previously derived view while its owner opens. `syncState(status)` marks pending verification or history
// synchronization. The copy is device-local
// derived data, keyed by publication (a new release never renders an older release's value
// shape). `wipeBrowserProfile` deletes it with the rest of the profile when this device is
// removed or signs out and removes its data; from then on (`tendril.local.closed`)
// `liveViewStorage` neither reads nor writes, so nothing recreates the database. See
// docs/LOCAL_FIRST.md.
import { createIndexedDbSnapshotStorage } from '@chronolog/peer-session/browser';
import { localDataClosed } from './page-storage.mjs';

const PREFIX = 'tendril-live:';

/** The persist key for view `name`, scoped to the executing publication. */
export function liveViewKey(name) {
  const publication = globalThis.window?.tendril?.identity?.publication ?? 'unpublished';
  return `${PREFIX}${name}:${publication}`;
}

const snapshotStores = new Map();

/**
 * This profile's live-view snapshot storage (one IndexedDB connection per profile), for
 * `createLiveView`'s `storage` option and `persistedSnapshot`. Once this page's local data is
 * closed (`tendril.local.closed`), reads return null and writes do nothing without opening the
 * database.
 */
export function liveViewStorage(profileId, { runtime = globalThis.tendril } = {}) {
  let store = snapshotStores.get(profileId);
  if (!store) {
    let inner;
    const database = () => (inner ??= createIndexedDbSnapshotStorage(profileId));
    store = Object.freeze({
      async getItem(key) { return localDataClosed(runtime) ? null : database().getItem(key); },
      async setItem(key, value) { if (!localDataClosed(runtime)) await database().setItem(key, value); },
    });
    snapshotStores.set(profileId, store);
  }
  return store;
}

/** The persisted snapshot `{ revision, value, stale: true }` from `liveViewStorage(profileId)`, or null. Never throws. */
export async function persistedSnapshot(key, profileId) {
  try {
    const raw = await liveViewStorage(profileId).getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.revision?.digest !== 'string' || parsed.revision?.basis?.state === 'provisional') return null;
    return { revision: parsed.revision, value: parsed.value, stale: true };
  } catch { return null; }
}

/** Freshness of a locally derived view while history and snapshot candidates are verified. */
export function syncState(status, { stale = false } = {}) {
  const history = typeof status?.extensions?.history === 'string' ? status.extensions.history : null;
  if (stale) return { kind: 'saved', syncing: true, text: 'Saved on this device · refreshing…' };
  if (history === 'awaiting-admission') return { kind: 'joining', syncing: true, text: 'Joining — waiting for approval' };
  if (status?.presentation === 'provisional') return { kind: 'checking', syncing: true, text: 'Checking in background…' };
  if (history === 'unknown') return { kind: 'offline', syncing: false, text: 'Offline · showing what this device holds' };
  if (history !== 'current' || status?.snapshot === 'pending-verification') return { kind: 'syncing', syncing: true, text: 'Syncing…' };
  return { kind: 'current', syncing: false, text: '' };
}

/**
 * What a view with zero records shows, by the session's initial catch-up state
 * (`session.status.extensions.history`). Only `current` (this device held everything the host held at
 * its last converged round) may claim the page is empty; before that a zero-record view says
 * it is joining or syncing. Local authoring is never blocked by any of these.
 * Returns `{ kind: 'empty' | 'joining' | 'syncing' | 'unknown', text }`.
 */
export function zeroRecordState(history, { empty = 'Nothing here yet.', status = null } = {}) {
  if (history === 'current') return { kind: 'empty', text: empty };
  if (history === 'awaiting-admission') return { kind: 'joining', text: 'Joining — waiting for approval' };
  if (status?.presentation === 'provisional') return { kind: 'checking', syncing: true, text: 'Checking in background…' };
  if (history === 'unknown') return { kind: 'unknown', text: 'Offline — existing records may not be on this device yet. New ones you add are saved here.' };
  return { kind: 'syncing', text: 'Syncing existing records…' };
}
