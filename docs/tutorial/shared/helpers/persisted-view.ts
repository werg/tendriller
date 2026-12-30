// What a live view may claim: whether a read is current, and what a view with no records shows.
// The first screen itself is `page-view.ts`.
import type { ReactiveChange, ReactiveSession } from '@chronolog/peer-session/browser';

/** What of a session's status says whether a read is current. */
export interface ReadStatus {
  pendingOperations?: number;
  extensions?: { history?: unknown } | null;
}

/** A session, or a page's attachment, a live view reads. */
export interface SnapshotSource<View extends { revision: object }, Status extends ReadStatus = ReadStatus> {
  readonly status?: ReadStatus | null;
  readView(options?: { readonly topics?: readonly string[] }): Promise<View>;
  onChange(listener: (change: ReactiveChange) => void): () => void;
  onStatus(listener: (status: Status) => void): () => void;
  setFirstQueries?: ReactiveSession['setFirstQueries'];
}

export interface Snapshot {
  stale?: boolean;
  revision?: object;
}

/** What of a live view (`createLiveView`) the reads ask. */
export interface LiveSnapshots {
  readonly snapshot: Snapshot | null;
  ready(): Promise<Snapshot>;
  refresh(): Promise<Snapshot>;
}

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
 */
export function currentSnapshotReads<View extends { revision: object }, Status extends ReadStatus>(
  session: SnapshotSource<View, Status>,
) {
  const generations = new WeakMap<object, number>();
  const whileUnsent = new WeakSet<object>();
  let history: unknown = session.status?.extensions?.history ?? null;
  let generation = 0;
  let followed: LiveSnapshots | null = null;
  const unsent = (): boolean => (session.status?.pendingOperations ?? 0) > 0;
  const covers = (snapshot: Snapshot | null | undefined): boolean => snapshot?.stale !== true
    && !(snapshot?.revision !== undefined && whileUnsent.has(snapshot.revision))
    && (snapshot?.revision === undefined ? undefined : generations.get(snapshot.revision)) === generation;
  return Object.freeze({
    // What the page asked first goes to the session, which publishes it with its checkpoints
    setFirstQueries: (questions: Parameters<NonNullable<ReactiveSession['setFirstQueries']>>[0]) => session.setFirstQueries?.(questions),
    async readView(options: { readonly topics?: readonly string[] } = {}): Promise<View> {
      const started = generation, before = unsent();
      const view = await session.readView(options);
      generations.set(view.revision, started);
      // A write waiting when the read began or when it ended may be in what it saw
      if (before || unsent()) whileUnsent.add(view.revision);
      return view;
    },
    onChange: (listener: (change: ReactiveChange) => void) => session.onChange(listener),
    onStatus(listener: (status: Status) => void) {
      let waiting = unsent();
      return session.onStatus(status => {
        listener(status);
        const taken = waiting && !unsent();
        waiting = unsent();
        const revision = followed?.snapshot?.revision;
        if (taken && revision !== undefined && whileUnsent.has(revision)) void followed?.refresh().catch(() => {});
      });
    },
    updateHistory(next: unknown): boolean {
      if (next === history) return false;
      history = next; generation++;
      return true;
    },
    historyFor(snapshot: Snapshot | null | undefined): unknown {
      return history === 'current' && !covers(snapshot) ? 'catching-up' : history;
    },
    async refresh(live: LiveSnapshots): Promise<Snapshot | undefined> {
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
 */
export function syncState(
  status: ReadStatus | null | undefined,
  { stale = false }: { stale?: boolean } = {},
) {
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
 */
export function zeroRecordState(
  history: unknown,
  { empty = 'Nothing here yet.' }: { empty?: string } = {},
) {
  if (history === 'current') return { kind: 'empty', text: empty };
  if (history === 'awaiting-admission') return { kind: 'joining', text: 'Joining — waiting for approval' };
  if (history === 'unknown') return { kind: 'unknown', text: 'Offline — existing records may not be on this device yet. New ones you add are saved here.' };
  return { kind: 'syncing', text: 'Syncing existing records…' };
}
