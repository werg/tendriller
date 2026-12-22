import { operationStatus } from './operation.mjs';
// Share a small read budget across views so a retained outbox cannot exhaust Worker RPCs.
/** @type {WeakMap<object, { active: number, pending: (() => void)[] }>} */
const readQueues = new WeakMap();
/**
 * @template T
 * @param {object} session
 * @param {() => T | Promise<T>} read
 * @returns {Promise<T>}
 */
function boundedRead(session, read) {
  let queue = readQueues.get(session);
  if (!queue) { queue = { active: 0, pending: [] }; readQueues.set(session, queue); }
  return new Promise((resolve, reject) => {
    const state = queue;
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
/** @typedef {Pick<import('@tendriller/core/page-session').PageSession, 'applicationId' | 'operations' | 'signal' | 'onChange' | 'onStatus'>} ObservedSession */
/** @typedef {import('@chronolog/peer-session').LogOperationInspection} OperationInspection */
/**
 * @typedef {object} OperationSnapshot
 * @property {string} operationId
 * @property {ReturnType<typeof operationStatus> | 'unknown'} status
 * @property {OperationInspection | null} inspection
 * @property {'materialized' | 'finalized' | null} waitingFor
 * @property {unknown} error
 */
/**
 * @param {ObservedSession} session
 * @param {{ operationId?: string, onChange?: (snapshot: Readonly<OperationSnapshot>) => unknown, onError?: (error: unknown) => unknown, signal?: AbortSignal, observeSessionChanges?: boolean }} [options]
 */
export function createOperationView(session, { operationId, onChange = () => {}, onError = () => {}, signal, observeSessionChanges = false } = {}) {
  if (typeof operationId !== 'string' || !operationId) throw TypeError('A stable original operation ID is required');
  const id = operationId;
  const stop = new AbortController(), lifetime = AbortSignal.any([stop.signal, ...[session.signal, signal].filter(s => s !== undefined)]);
  let closed = false, dirty = false, token = 0;
  /** @type {Promise<void> | undefined} */
  let running;
  /** @type {AsyncIterator<OperationInspection> | undefined} */
  let iterator;
  /** @type {OperationSnapshot['waitingFor']} */
  let waitingFor = null;
  /** @type {(() => void)[]} */
  const subscriptions = [];
  const identity = { scope: session.applicationId, id: operationId };
  /** @type {Readonly<OperationSnapshot>} */
  let snapshot = Object.freeze({ operationId, status: 'unknown', inspection: null, waitingFor: null, error: null });
  /** @type {Set<{ resolve: (snapshot: Readonly<OperationSnapshot>) => void, reject: (reason: unknown) => void }>} */
  const waiters = new Set();
  const emit = (/** @type {Partial<OperationSnapshot>} */ patch) => { if (closed) return; snapshot = Object.freeze({ ...snapshot, ...patch }); try { onChange(snapshot); } catch (error) { try { onError(error); } catch {} } };
  async function refresh() {
    if (closed) throw lifetime.reason ?? Error('Operation view closed');
    dirty = true;
    const result = /** @type {Promise<Readonly<OperationSnapshot>>} */ (new Promise((resolve, reject) => waiters.add({ resolve, reject })));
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
          emit({ inspection, status: operationStatus(identity, inspection), error: null }); for (const waiter of waiters) waiter.resolve(snapshot); waiters.clear();
        } catch (error) { emit({ error }); for (const waiter of waiters) waiter.reject(error); waiters.clear(); if (!closed) try { onError(error); } catch {} }
      }
    })().finally(() => { running = undefined; if (dirty && !closed) void refresh().catch(() => {}); });
    return result;
  }
  /**
   * @param {'materialized' | 'finalized'} fact
   * @param {{ signal?: AbortSignal }} [options]
   */
  async function waitFor(fact, options = {}) {
    if (!['materialized', 'finalized'].includes(fact)) throw TypeError('Choose one independent operation fact');
    if (waitingFor !== null) throw Error('An explicit observation is already pending');
    const operation = await session.operations.get(id); if (!operation) throw Error('Original signed operation is not locally visible');
    waitingFor = fact; emit({ waitingFor });
    try { const value = await operation[fact]({ ...options, signal: AbortSignal.any([lifetime, ...[options.signal].filter(s => s !== undefined)]) }); await refresh(); return value; }
    finally { waitingFor = null; emit({ waitingFor: null }); }
  }
  async function retry() { lifetime.throwIfAborted(); await session.operations.retry(id); return refresh(); }
  function close() {
    if (closed) return; closed = true; lifetime.removeEventListener('abort', close); stop.abort(Error('Operation observation closed'));
    for (const waiter of waiters) waiter.reject(lifetime.reason); waiters.clear();
    for (const unsubscribe of subscriptions) unsubscribe();
    void iterator?.return?.().catch(() => {});
  }
  lifetime.addEventListener('abort', close, { once: true });
  if (lifetime.aborted) close();
  else if (observeSessionChanges) {
    // Worker operation subscriptions perform their own reads. For a collection of
    // views, observe the same status/change notices through this shared read budget.
    const changed = () => { void refresh().catch(() => {}); };
    subscriptions.push(/** @type {() => void} */ (session.onChange(changed)), session.onStatus(changed));
    changed();
  } else {
    iterator = session.operations.subscribe({ operationId, signal: lifetime })[Symbol.asyncIterator]();
    void (async () => {
      try {
        while (!closed) {
          const next = await /** @type {AsyncIterator<OperationInspection>} */ (iterator).next(); if (closed || next.done) break;
          const inspection = next.value;
          if (inspection.applicationId !== session.applicationId || inspection.operationId !== operationId) throw Error('Authenticated operation scope mismatch');
          // A fact notification may arrive while an older explicit read is in
          // flight. Publish this authenticated inspection, never that older read.
          ++token; dirty = false; emit({ inspection, status: operationStatus(identity, inspection), error: null });
          for (const waiter of waiters) waiter.resolve(snapshot); waiters.clear();
        }
      } catch (error) { if (!closed) try { onError(error); } catch {} }
    })();
    void refresh().catch(() => {});
  }
  return Object.freeze({ refresh, retry, waitFor, close, get snapshot() { return snapshot; } });
}
