import type { LogOperationInspection } from '@chronolog/peer-session';
import type { PageSession } from '@tendriller/core/page-session';

// Local copy of the operation status classifier so ordinary pages (`notes`, etc.) using
// `createOperationView` do not statically pull `@chronolog/wasm-os/operation` and its
// ~17 KB br friendly-errors bundle on cold open.
function operationStatus(
  task: { scope: string; id: string; author?: string; opId?: string },
  inspection: null | {
    applicationId: string;
    operationId: string;
    author?: string;
    opId?: string;
    materialized: null | { outcome: 'accepted' | 'rejected'; conflictRecorded?: boolean };
    excluded: boolean;
    finalized: boolean;
  },
) {
  if (!inspection || task.scope !== inspection.applicationId || task.id !== inspection.operationId) return 'unknown' as const;
  if ((task.author !== undefined && task.author !== inspection.author) || (task.opId !== undefined && task.opId !== inspection.opId)) return 'unknown' as const;
  if (inspection.excluded) return 'excluded' as const;
  if (!inspection.materialized) return 'pending' as const;
  if (!inspection.finalized) return 'provisional' as const;
  if (inspection.materialized.conflictRecorded) return 'conflicted' as const;
  return inspection.materialized.outcome;
}

interface ReadQueue {
  active: number;
  pending: (() => void)[];
}

// Share a small read budget across views so a retained outbox cannot exhaust Worker RPCs.
const readQueues = new WeakMap<object, ReadQueue>();

function boundedRead<T>(session: object, read: () => T | Promise<T>): Promise<T> {
  let queue = readQueues.get(session);
  if (!queue) { queue = { active: 0, pending: [] }; readQueues.set(session, queue); }
  const state = queue;
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      state.active++;
      Promise.resolve().then(read).then(resolve, reject).finally(() => {
        state.active--; state.pending.shift()?.();
      });
    };
    if (state.active < 4) run(); else state.pending.push(run);
  });
}

// Observation only: the owned session remains the sole signed journal and replication owner.
export type ObservedSession = Pick<PageSession, 'applicationId' | 'operations' | 'signal' | 'onChange' | 'onStatus'>;
export type OperationInspection = LogOperationInspection;

export interface OperationSnapshot {
  operationId: string;
  status: ReturnType<typeof operationStatus> | 'unknown';
  inspection: OperationInspection | null;
  waitingFor: 'materialized' | 'finalized' | null;
  error: unknown;
}

export interface CreateOperationViewOptions {
  operationId?: string;
  onChange?: (snapshot: Readonly<OperationSnapshot>) => unknown;
  onError?: (error: unknown) => unknown;
  signal?: AbortSignal;
  observeSessionChanges?: boolean;
}

export function createOperationView(
  session: ObservedSession,
  { operationId, onChange = () => {}, onError = () => {}, signal, observeSessionChanges = false }: CreateOperationViewOptions = {},
) {
  if (typeof operationId !== 'string' || !operationId) throw TypeError('A stable original operation ID is required');
  const id = operationId;
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, ...[session.signal, signal].filter((s): s is AbortSignal => s !== undefined)]);
  let closed = false, dirty = false, token = 0;
  let running: Promise<void> | undefined;
  let iterator: AsyncIterator<OperationInspection> | undefined;
  let waitingFor: OperationSnapshot['waitingFor'] = null;
  const subscriptions: (() => void)[] = [];
  const identity = { scope: session.applicationId, id: operationId };
  let snapshot: Readonly<OperationSnapshot> = Object.freeze({ operationId, status: 'unknown', inspection: null, waitingFor: null, error: null });
  const waiters = new Set<{ resolve: (snapshot: Readonly<OperationSnapshot>) => void; reject: (reason: unknown) => void }>();
  const emit = (patch: Partial<OperationSnapshot>) => {
    if (closed) return;
    snapshot = Object.freeze({ ...snapshot, ...patch });
    try { onChange(snapshot); } catch (error) { try { onError(error); } catch {} }
  };
  async function refresh(): Promise<Readonly<OperationSnapshot>> {
    if (closed) throw lifetime.reason ?? Error('Operation view closed');
    dirty = true;
    const result = new Promise<Readonly<OperationSnapshot>>((resolve, reject) => waiters.add({ resolve, reject }));
    if (!running) running = (async () => {
      while (dirty && !closed) {
        dirty = false; const current = ++token;
        try {
          const inspection = await boundedRead(session, async () => {
            lifetime.throwIfAborted();
            const operation = await session.operations.get(id);
            return operation === null ? null : await operation.inspect();
          });
          if (closed || current !== token || dirty) continue;
          if (inspection && (inspection.applicationId !== session.applicationId || inspection.operationId !== operationId)) throw Error('Authenticated operation scope mismatch');
          emit({ inspection, status: operationStatus(identity, inspection), error: null });
          for (const waiter of waiters) waiter.resolve(snapshot);
          waiters.clear();
        } catch (error) {
          emit({ error });
          for (const waiter of waiters) waiter.reject(error);
          waiters.clear();
          if (!closed) try { onError(error); } catch {}
        }
      }
    })().finally(() => { running = undefined; if (dirty && !closed) void refresh().catch(() => {}); });
    return result;
  }
  async function waitFor(fact: 'materialized' | 'finalized', options: { signal?: AbortSignal } = {}) {
    if (!['materialized', 'finalized'].includes(fact)) throw TypeError('Choose one independent operation fact');
    if (waitingFor !== null) throw Error('An explicit observation is already pending');
    const operation = await session.operations.get(id);
    if (!operation) throw Error('Original signed operation is not locally visible');
    waitingFor = fact; emit({ waitingFor });
    try {
      const value = await operation[fact]({ ...options, signal: AbortSignal.any([lifetime, ...[options.signal].filter((s): s is AbortSignal => s !== undefined)]) });
      await refresh();
      return value;
    } finally {
      waitingFor = null;
      emit({ waitingFor: null });
    }
  }
  async function retry(): Promise<Readonly<OperationSnapshot>> {
    lifetime.throwIfAborted();
    await session.operations.retry(id);
    return refresh();
  }
  function close() {
    if (closed) return;
    closed = true;
    lifetime.removeEventListener('abort', close);
    stop.abort(Error('Operation observation closed'));
    for (const waiter of waiters) waiter.reject(lifetime.reason);
    waiters.clear();
    for (const unsubscribe of subscriptions) unsubscribe();
    void iterator?.return?.().catch(() => {});
  }
  lifetime.addEventListener('abort', close, { once: true });
  if (lifetime.aborted) close();
  else if (observeSessionChanges) {
    // Worker operation subscriptions perform their own reads. For a collection of
    // views, observe the same status/change notices through this shared read budget.
    const changed = () => { void refresh().catch(() => {}); };
    subscriptions.push(session.onChange(changed) as () => void, session.onStatus(changed));
    changed();
  } else {
    const activeIterator = session.operations.subscribe({ operationId, signal: lifetime })[Symbol.asyncIterator]();
    iterator = activeIterator;
    void (async () => {
      try {
        while (!closed) {
          const next = await activeIterator.next();
          if (closed || next.done) break;
          const inspection = next.value;
          if (inspection.applicationId !== session.applicationId || inspection.operationId !== operationId) throw Error('Authenticated operation scope mismatch');
          // A fact notification may arrive while an older explicit read is in
          // flight. Publish this authenticated inspection, never that older read.
          ++token; dirty = false; emit({ inspection, status: operationStatus(identity, inspection), error: null });
          for (const waiter of waiters) waiter.resolve(snapshot);
          waiters.clear();
        }
      } catch (error) { if (!closed) try { onError(error); } catch {} }
    })();
    void refresh().catch(() => {});
  }
  return Object.freeze({ refresh, retry, waitFor, close, get snapshot() { return snapshot; } });
}
