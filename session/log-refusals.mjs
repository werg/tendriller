// This device's refused writes, as its page owner serves them: `refusals.list`, `refusals.dismiss`,
// and a `refusals` message whenever the list changed, in this tab or another (Chronolog keeps the
// list in the device store, `LogApplicationSession.refusals`, and announces a refusal only in the
// tab that recorded it). The tab's side is session/refused-writes.mjs; agents call the same methods.

import { goneInAnswer } from '../contract/limits.mjs';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */

/** @param {LogApplicationSession} app */
export function refusalExtensions(app) {
  /** @type {Set<(message: { readonly topic: 'refusals' }) => void>} */
  const listeners = new Set();
  const changed = () => { for (const listener of listeners) { try { listener({ topic: 'refusals' }); } catch { /* A listener's failure is its own. */ } } };
  // The profile's other tabs read the same store
  const tabs = typeof BroadcastChannel === 'function' ? new BroadcastChannel(`tendriller-refusals:${app.logId}:${app.publicKeyHex.slice(0, 32)}`) : null;
  if (tabs) {
    tabs.onmessage = changed;
    /** @type {{ unref?(): void }} */ (tabs).unref?.(); // Node: an open channel keeps no process running
  }
  const stop = app.onRefusal(() => { changed(); tabs?.postMessage(null); });
  return {
    methods: {
      /** Every refusal on this device nobody dismissed, oldest first (`LogRefusal`). */
      'refusals.list': () => app.refusals(),
      /** Somebody saw it: it leaves the list in every tab, for good. */
      'refusals.dismiss': async (/** @type {string} */ operationId) => {
        await app.acknowledgeRefusal(String(operationId));
        changed(); tabs?.postMessage(null);
      },
    },
    access: /** @type {const} */ ({ 'refusals.list': 'read', 'refusals.dismiss': 'read' }),
    subscribe(/** @type {(message: { readonly topic: 'refusals' }) => void} */ emit) { listeners.add(emit); return () => { listeners.delete(emit); }; },
    close() { stop(); tabs?.close(); },
  };
}

/** What waiting for a write on a deleted page says: its code stays `LOG_GONE`. @param {unknown} caught */
const waited = caught => {
  const error = /** @type {{ code?: unknown, message?: unknown } | null} */ (caught);
  return error?.code === 'LOG_GONE' || goneInAnswer(error?.message) ? Object.assign(Error('This page no longer exists.', { cause: caught }), { code: 'LOG_GONE' }) : caught;
};

/**
 * `noted(operation)`: a write's handle whose verdict calls `heard(operationId)` once code reads that
 * it was refused (`outcome`, `rejectionCode`), since that code now answers for it. Waiting on a page
 * that was deleted meanwhile says so in words.
 * @param {(operationId: string) => unknown} heard
 * @returns {<O>(operation: O) => O}
 */
export function notedWrites(heard) {
  /** @type {(id: string, verdict: unknown) => unknown} */
  const verdictOf = (id, verdict) => {
    const given = /** @type {Record<string, unknown> | null | undefined} */ (verdict);
    if (!given || typeof given !== 'object') return verdict;
    const copy = { ...given };
    // An inspection holds the verdict, and says itself that a write came too late
    if (given['materialized'] && typeof given['materialized'] === 'object') copy['materialized'] = verdictOf(id, given['materialized']);
    const says = given['outcome'] === 'rejected' ? ['outcome', 'rejectionCode'] : given['excluded'] === true ? ['excluded'] : [];
    let read = false;
    for (const key of says) {
      const value = copy[key];
      Object.defineProperty(copy, key, { enumerable: true, get() {
        if (!read) { read = true; void (async () => heard(id))().catch(() => {}); }
        return value;
      } });
    }
    return copy;
  };
  return operation => {
    const op = /** @type {{ operationId?: string, materialized?: unknown } | null} */ (operation);
    if (!op || typeof op !== 'object' || typeof op.materialized !== 'function' || typeof op.operationId !== 'string') return operation;
    const id = op.operationId;
    return /** @type {typeof operation} */ (new Proxy(op, {
      get(target, key) {
        const value = /** @type {unknown} */ (Reflect.get(target, key, target));
        if (typeof value !== 'function') return value;
        return key === 'materialized' || key === 'finalized' || key === 'inspect'
          ? async (/** @type {unknown[]} */ ...args) => { try { return verdictOf(id, await value.apply(target, args)); } catch (error) { throw waited(error); } } : value.bind(target);
      },
    }));
  };
}
