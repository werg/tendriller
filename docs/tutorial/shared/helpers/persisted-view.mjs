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

/**
 * A live-view source with a read barrier for zero-record states. A read that started before
 * history became current can finish afterwards; its coherent value may still be painted, but it
 * cannot establish that the page is empty, and neither can a provisional presentation of an
 * unverified snapshot candidate. Pass this object to `createLiveView`, call `updateHistory` on
 * status changes, and use `historyFor(snapshot)` with `zeroRecordState`. On a transition to
 * current, `refresh(live)` obtains a read begun after the transition. Its completion only
 * changes readiness: callers keep rendering the live view's latest snapshot.
 */
export function currentSnapshotReads(session) {
  const generations = new WeakMap();
  let history = session.status?.extensions?.history ?? null, generation = 0;
  const covers = snapshot => snapshot?.stale !== true && snapshot?.revision?.basis?.state !== 'provisional'
    && generations.get(snapshot?.revision) === generation;
  return Object.freeze({
    async readView(options = {}) {
      const started = generation;
      const view = await session.readView(options);
      generations.set(view.revision, started);
      return view;
    },
    onChange: listener => session.onChange(listener),
    onStatus: listener => session.onStatus(listener),
    updateHistory(next) {
      if (next === history) return false;
      history = next; generation++;
      return true;
    },
    historyFor(snapshot) { return history === 'current' && !covers(snapshot) ? 'catching-up' : history; },
    async refresh(live) {
      const requested = generation;
      // Let the first coherent read paint while catching up. Explicit refresh
      // supersedes any read in progress, even at the same log revision.
      let snapshot = live.snapshot === null ? await live.ready() : await live.refresh();
      if (requested !== generation) return;
      // A pre-transition or provisional read cannot certify emptiness. Start
      // a fresh read even if the underlying revision has not changed.
      if (!covers(snapshot)) snapshot = await live.refresh();
      if (requested !== generation || !covers(snapshot)) return;
      return snapshot;
    },
  });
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
 * What a view with zero records shows. Pass `currentSnapshotReads(session).historyFor(snapshot)`:
 * the raw transport history alone does not establish that the displayed read began after its
 * last converged round. Only the validated `current` state (this device held everything the host
 * held at that round) may claim the page is empty; before that a zero-record view says it is
 * joining or syncing. Local authoring is never blocked by any of these.
 * Returns `{ kind: 'empty' | 'joining' | 'syncing' | 'unknown', text }`.
 */
export function zeroRecordState(history, { empty = 'Nothing here yet.', status = null } = {}) {
  if (history === 'current') return { kind: 'empty', text: empty };
  if (history === 'awaiting-admission') return { kind: 'joining', text: 'Joining — waiting for approval' };
  if (status?.presentation === 'provisional') return { kind: 'checking', syncing: true, text: 'Checking in background…' };
  if (history === 'unknown') return { kind: 'unknown', text: 'Offline — existing records may not be on this device yet. New ones you add are saved here.' };
  return { kind: 'syncing', text: 'Syncing existing records…' };
}
