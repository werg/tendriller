// Stale-while-revalidate first paint for `createLiveView(session, derive, { persistKey, profileId })`.
//
// The live view writes every coherent snapshot it derives to this profile's IndexedDB
// database `chronolog-views:<profileId>`. A page reads that copy at startup and paints it,
// marked stale, before its Worker, WASM and local database are open; the live view then
// replaces it with a current snapshot. Staleness window: from page start until the first
// current read (normally well under a second on a warm device). The copy is device-local
// derived data, keyed by publication (a new release never renders an older release's value
// shape). `wipeBrowserProfile` deletes it with the rest of the profile when this device is
// removed or signs out and removes its data. See docs/LOCAL_FIRST.md.
import { createIndexedDbSnapshotStorage } from '@chronolog/peer-session/browser';

const PREFIX = 'tendril-live:';

/** The persist key for view `name`, scoped to the executing publication. */
export function liveViewKey(name) {
  const publication = globalThis.window?.tendril?.identity?.publication ?? 'unpublished';
  return `${PREFIX}${name}:${publication}`;
}

/** The persisted snapshot `{ revision, value, stale: true }`, or null. Never throws. */
export async function persistedSnapshot(key, profileId) {
  try {
    const raw = await createIndexedDbSnapshotStorage(profileId).getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.revision?.digest !== 'string') return null;
    return { revision: parsed.revision, value: parsed.value, stale: true };
  } catch { return null; }
}

/**
 * What a view with zero records shows, by the session's initial catch-up state
 * (`session.status.extensions.history`). Only `current` (this device held everything the host held at
 * its last converged round) may claim the page is empty; before that a zero-record view says
 * it is joining or syncing. Local authoring is never blocked by any of these.
 * Returns `{ kind: 'empty' | 'joining' | 'syncing' | 'unknown', text }`.
 */
export function zeroRecordState(history, { empty = 'Nothing here yet.' } = {}) {
  if (history === 'current') return { kind: 'empty', text: empty };
  if (history === 'awaiting-admission') return { kind: 'joining', text: 'Joining — waiting for approval' };
  if (history === 'unknown') return { kind: 'unknown', text: 'Offline — existing records may not be on this device yet. New ones you add are saved here.' };
  return { kind: 'syncing', text: 'Syncing existing records…' };
}
