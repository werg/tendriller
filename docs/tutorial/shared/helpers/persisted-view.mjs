// Stale-while-revalidate first paint for
// `createLiveView(session, derive, { persistKey, storage: liveViewStorage(profileId) })`.
//
// The live view writes every coherent snapshot it derives to this profile's IndexedDB
// database `chronolog-views:<profileId>`. A page reads that copy at startup and paints it,
// marked stale, before its Worker, WASM and local database are open; the live view then
// replaces it with a current snapshot. Staleness window: from page start until the first
// current read. Reloads may also paint this device's own previously derived view while its
// owner opens. `syncState(status)` marks history synchronization. The copy is device-local
// derived data, keyed by publication (a new release never renders an older release's value
// shape). `wipeBrowserProfile` deletes it with the rest of the profile when this device is
// removed or signs out and removes its data; from then on (`tendril.local.closed`)
// `liveViewStorage` neither reads nor writes, so nothing recreates the database. See
// docs/LOCAL_FIRST.md.
import { localDataClosed } from './page-storage.mjs';

const PREFIX = 'tendril-live:';

/**
 * The persist key for view `name`, scoped to the executing publication.
 * @param {string} name
 */
export function liveViewKey(name) {
  const publication = /** @type {{ window?: { tendril?: { identity?: { publication?: string } } } }} */ (/** @type {unknown} */ (globalThis)).window?.tendril?.identity?.publication ?? 'unpublished';
  return `${PREFIX}${name}:${publication}`;
}

/** @typedef {import('./page-storage.mjs').StorageRuntime} StorageRuntime */
/** @typedef {Readonly<{ getItem(key: string): Promise<string | null>, setItem(key: string, value: string): Promise<void> }>} SnapshotStorage */
/** A snapshot kept from an earlier visit. @typedef {{ revision: { digest: string }, value: unknown, stale: true }} PersistedSnapshot */

const snapshotStores = /** @type {Map<string, SnapshotStorage>} */ (new Map());

/**
 * This profile's live-view snapshot storage (one IndexedDB connection per profile), for
 * `createLiveView`'s `storage` option and `persistedSnapshot`. Once this page's local data is
 * closed (`tendril.local.closed`), reads return null and writes do nothing without opening the
 * database.
 *
 * @param {string} profileId
 * @param {{ runtime?: StorageRuntime | null }} [options]
 * @returns {SnapshotStorage}
 */
export function liveViewStorage(profileId, { runtime = /** @type {{ tendril?: StorageRuntime }} */ (/** @type {unknown} */ (globalThis)).tendril } = {}) {
  let store = snapshotStores.get(profileId);
  if (!store) {
    let inner = /** @type {Promise<ReturnType<typeof import('@chronolog/peer-session/browser').createIndexedDbSnapshotStorage>> | undefined} */ (undefined);
    /** Null once local data is closed. Only a page with a log of its own keeps snapshots, and it has this module anyway: others never load it. */
    const database = async () => {
      if (localDataClosed(runtime)) return null;
      const kept = await (inner ??= import('@chronolog/peer-session/browser').then(({ createIndexedDbSnapshotStorage }) => createIndexedDbSnapshotStorage(profileId)));
      return localDataClosed(runtime) ? null : kept;
    };
    store = Object.freeze({
      async getItem(/** @type {string} */ key) { return (await database())?.getItem(key) ?? null; },
      async setItem(/** @type {string} */ key, /** @type {string} */ value) { await (await database())?.setItem(key, value); },
    });
    snapshotStores.set(profileId, store);
  }
  return store;
}

/**
 * The persisted snapshot `{ revision, value, stale: true }` from `liveViewStorage(profileId)`, or null. Never throws.
 * @param {string} key
 * @param {string} profileId
 * @returns {Promise<PersistedSnapshot | null>}
 */
export async function persistedSnapshot(key, profileId) {
  try {
    const raw = await liveViewStorage(profileId).getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.revision?.digest !== 'string') return null;
    return { revision: parsed.revision, value: parsed.value, stale: true };
  } catch { return null; }
}

/** What of a session's status says whether a read is current. @typedef {{ pendingOperations?: number, extensions?: { history?: unknown } | null }} ReadStatus */
/**
 * A session, or a page's attachment, a live view reads.
 * @template {{ revision: object }} View
 * @template {ReadStatus} [Status=ReadStatus]
 * @typedef {{ readonly status?: ReadStatus | null, readView(options?: { signal?: AbortSignal }): Promise<View>, onChange(listener: (change: import('@chronolog/peer-session').ReactiveChange) => void): () => void, onStatus(listener: (status: Status) => void): () => void }} SnapshotSource
 */
/** @typedef {{ stale?: boolean, revision?: object }} Snapshot */
/** What of a live view (`createLiveView`) the reads ask. @typedef {{ readonly snapshot: Snapshot | null, ready(): Promise<Snapshot>, refresh(): Promise<Snapshot> }} LiveSnapshots */

/**
 * A live-view source with a read barrier for zero-record states. A read that started before
 * history became current can finish afterwards; its coherent value may still be painted, but it
 * cannot establish that the page is empty, and neither can a read taken while this device's own
 * writes wait for the service (`status.pendingOperations`). Taking the last of them changes no
 * revision, so once `refresh(live)` has named the live view, the source reads it again then if it
 * shows a read taken while they waited.
 * Pass this object to `createLiveView`, call `updateHistory` on status changes, and use
 * `historyFor(snapshot)` with `zeroRecordState`. On a transition to current, `refresh(live)`
 * obtains a read begun after the transition. Its completion only changes readiness: callers keep
 * rendering the live view's latest snapshot.
 *
 * @template {{ revision: object }} View
 * @template {ReadStatus} Status
 * @param {SnapshotSource<View, Status>} session
 */
export function currentSnapshotReads(session) {
  const generations = /** @type {WeakMap<object, number>} */ (new WeakMap()), whileUnsent = /** @type {WeakSet<object>} */ (new WeakSet());
  let history = /** @type {unknown} */ (session.status?.extensions?.history ?? null), generation = 0, followed = /** @type {LiveSnapshots | null} */ (null);
  const unsent = () => (session.status?.pendingOperations ?? 0) > 0;
  const covers = (/** @type {Snapshot | null | undefined} */ snapshot) => snapshot?.stale !== true
    && !(snapshot?.revision !== undefined && whileUnsent.has(snapshot.revision))
    && (snapshot?.revision === undefined ? undefined : generations.get(snapshot.revision)) === generation;
  return Object.freeze({
    async readView(options = {}) {
      const started = generation, before = unsent();
      const view = await session.readView(options);
      generations.set(view.revision, started);
      // A write waiting when the read began or when it ended may be in what it saw
      if (before || unsent()) whileUnsent.add(view.revision);
      return view;
    },
    onChange: (/** @type {(change?: import('@chronolog/peer-session').ReactiveChange) => void} */ listener) => session.onChange(listener),
    onStatus(/** @type {(status: Status) => void} */ listener) {
      let waiting = unsent();
      return session.onStatus(status => {
        listener(status);
        const taken = waiting && !unsent();
        waiting = unsent();
        const revision = followed?.snapshot?.revision;
        if (taken && revision !== undefined && whileUnsent.has(revision)) void followed?.refresh().catch(() => {});
      });
    },
    updateHistory(/** @type {unknown} */ next) {
      if (next === history) return false;
      history = next; generation++;
      return true;
    },
    historyFor(/** @type {Snapshot | null | undefined} */ snapshot) { return history === 'current' && !covers(snapshot) ? 'catching-up' : history; },
    async refresh(/** @type {LiveSnapshots} */ live) {
      const requested = generation;
      followed = live;
      // Let the first coherent read paint while catching up. Explicit refresh
      // supersedes any read in progress, even at the same log revision.
      let snapshot = live.snapshot === null ? await live.ready() : await live.refresh();
      if (requested !== generation) return;
      // A pre-transition read, or one taken while writes waited, cannot certify emptiness.
      // Start a fresh read even if the underlying revision has not changed.
      if (!covers(snapshot)) snapshot = await live.refresh();
      if (requested !== generation || !covers(snapshot)) return;
      return snapshot;
    },
  });
}

/**
 * Freshness of a locally derived view while history synchronizes.
 * @param {ReadStatus | null | undefined} status
 * @param {{ stale?: boolean }} [options]
 */
export function syncState(status, { stale = false } = {}) {
  const history = typeof status?.extensions?.history === 'string' ? status.extensions.history : null;
  if (stale) return { kind: 'saved', syncing: true, text: 'Saved on this device · refreshing…' };
  if (history === 'awaiting-admission') return { kind: 'joining', syncing: true, text: 'Joining — waiting for approval' };
  if (history === 'unknown') return { kind: 'offline', syncing: false, text: 'Offline · showing what this device holds' };
  if (history !== 'current') return { kind: 'syncing', syncing: true, text: 'Syncing…' };
  return { kind: 'current', syncing: false, text: '' };
}

/**
 * What a view with zero records shows. Pass `currentSnapshotReads(session).historyFor(snapshot)`:
 * the raw transport history alone does not establish that the displayed read began after its
 * last converged round. Only the validated `current` state (this device held everything the host
 * held at that round) may claim the page is empty; before that a zero-record view says it is
 * joining or syncing. Local authoring is never blocked by any of these.
 * Returns `{ kind: 'empty' | 'joining' | 'syncing' | 'unknown', text }`.
 *
 * @param {unknown} history
 * @param {{ empty?: string }} [options]
 */
export function zeroRecordState(history, { empty = 'Nothing here yet.' } = {}) {
  if (history === 'current') return { kind: 'empty', text: empty };
  if (history === 'awaiting-admission') return { kind: 'joining', text: 'Joining — waiting for approval' };
  if (history === 'unknown') return { kind: 'unknown', text: 'Offline — existing records may not be on this device yet. New ones you add are saved here.' };
  return { kind: 'syncing', text: 'Syncing existing records…' };
}
