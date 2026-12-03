// Stale-while-revalidate first paint for
// `createLiveView(session, derive, { persistKey, storage: liveViewStorage(profileId) })`.
//
// The live view writes every coherent snapshot it derives to this profile's IndexedDB
// database `chronolog-views:<profileId>`. A page reads that copy at startup and paints it,
// marked stale, before its Worker, WASM and local database are open; the live view then
// replaces it with a current snapshot. Staleness window: from page start until the first
// current read (normally well under a second on a warm device). On a first visit the first
// snapshot worth saving is the one adopted from the host's snapshot bundle as soon as the page
// keys arrive (read unsettled through `adoptedSnapshotReads`, so it never waits for the newer
// envelopes to fold); it is saved like any other, so a reload during the first visit paints at
// once, and Chronolog re-adopts the provisional bundle itself when the session opens again.
// It may still be provisional or catching up: `syncState(status)` says so. The copy is device-local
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
    if (!parsed || typeof parsed !== 'object' || typeof parsed.revision?.digest !== 'string') return null;
    return { revision: parsed.revision, value: parsed.value, stale: true };
  } catch { return null; }
}

/**
 * The session as `createLiveView`'s source. While the application state rests on an adopted
 * snapshot bundle (Chronolog's `status.snapshot` is `'provisional'` or `'trusted'`), each read
 * captures the last committed revision at once (`readView({ settled: false })`): the adopted
 * state, instead of waiting for the pass that folds the newer envelopes. The view re-derives on
 * the change that pass commits. Otherwise reads wait for a running materialization as usual, so
 * a warm boot never derives the empty replica before its local cache is restored.
 */
export function adoptedSnapshotReads(session) {
  return Object.freeze({
    readView: (options = {}) => session.readView(session.status?.snapshot ? { settled: false, ...options } : options),
    onChange: listener => session.onChange(listener),
    onStatus: listener => session.onStatus(listener),
  });
}

/**
 * A live-view source with a read barrier for zero-record states. A read that started before
 * history became current can finish afterwards; its coherent value may still be painted, but
 * it cannot establish that the page is empty. Pass this object to `createLiveView`, call
 * `updateHistory` on status changes, and use `historyFor(snapshot)` with `zeroRecordState`.
 * On a transition to current, `refresh(live)` obtains a read begun after the transition. Its
 * completion only changes readiness: callers keep rendering the live view's latest snapshot.
 */
export function currentSnapshotReads(session) {
  const source = adoptedSnapshotReads(session), generations = new WeakMap();
  let history = session.status?.extensions?.history ?? null, generation = 0;
  const covers = snapshot => snapshot?.stale !== true && generations.get(snapshot?.revision) === generation;
  return Object.freeze({
    async readView(options = {}) {
      const started = generation;
      // Adopted snapshots still paint immediately while catching up. Once the host reports
      // current, wait for the local fold too before allowing a zero-record claim.
      const view = await source.readView(history === 'current' ? { ...options, settled: true } : options);
      generations.set(view.revision, started);
      return view;
    },
    onChange: listener => source.onChange(listener),
    onStatus: listener => source.onStatus(listener),
    updateHistory(next) {
      if (next === history) return false;
      history = next; generation++;
      return true;
    },
    historyFor(snapshot) { return history === 'current' && !covers(snapshot) ? 'catching-up' : history; },
    async refresh(live) {
      const requested = generation;
      let snapshot = await live.refresh();
      if (requested !== generation) return;
      // refresh() can first join a pre-transition in-flight derive. A second refresh starts
      // after that read and also clears revision dedup, so a genuinely unchanged empty page
      // becomes ready without waiting for another operation or notification.
      if (!covers(snapshot)) snapshot = await live.refresh();
      if (requested !== generation || !covers(snapshot)) return;
      return snapshot;
    },
  });
}

/**
 * The subtle freshness line for a view that is showing records, from the session status
 * (`status.extensions.history`, and Chronolog's `status.snapshot`: `'provisional'` while the
 * state rests on another member's snapshot a background replay is still verifying, which reads
 * as syncing; `'trusted'`, an administrator's bundle used without replay, does not) and the
 * live-view snapshot's `stale` flag (the copy saved on this device, painted before the session
 * opened). A first visit renders the adopted snapshot at once; this line says it is still
 * syncing until a host round proved the device current and the snapshot was verified.
 * Returns `{ kind: 'saved' | 'joining' | 'syncing' | 'offline' | 'current', syncing, text }`
 * (`text` is empty when current). Pair it with `zeroRecordState` for a view with zero records.
 */
export function syncState(status, { stale = false } = {}) {
  const history = typeof status?.extensions?.history === 'string' ? status.extensions.history : null;
  if (stale) return { kind: 'saved', syncing: true, text: 'Saved on this device · refreshing…' };
  if (history === 'awaiting-admission') return { kind: 'joining', syncing: true, text: 'Joining — waiting for approval' };
  if (history === 'unknown') return { kind: 'offline', syncing: false, text: 'Offline · showing what this device holds' };
  if (history !== 'current' || status?.snapshot === 'provisional') return { kind: 'syncing', syncing: true, text: 'Syncing…' };
  return { kind: 'current', syncing: false, text: '' };
}

/**
 * What a view with zero records shows. Pass `currentSnapshotReads(session).historyFor(snapshot)`:
 * the raw transport history alone does not establish that the displayed read began after its
 * last converged round. Only the validated `current` state may claim the page is empty; before
 * that a zero-record view says it is joining or syncing. Local authoring is never blocked.
 * Returns `{ kind: 'empty' | 'joining' | 'syncing' | 'unknown', text }`.
 */
export function zeroRecordState(history, { empty = 'Nothing here yet.' } = {}) {
  if (history === 'current') return { kind: 'empty', text: empty };
  if (history === 'awaiting-admission') return { kind: 'joining', text: 'Joining — waiting for approval' };
  if (history === 'unknown') return { kind: 'unknown', text: 'Offline — existing records may not be on this device yet. New ones you add are saved here.' };
  return { kind: 'syncing', text: 'Syncing existing records…' };
}
