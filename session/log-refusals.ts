// This device's refused writes, as its page owner serves them: `refusals.list`, `refusals.dismiss`,
// and a `refusals` message whenever the list changed, in this tab or another (Chronolog keeps the
// list in the device store, `LogApplicationSession.refusals`, and announces a refusal only in the
// tab that recorded it). The tab's side is session/refused-writes.ts; agents call the same methods.

import { goneInAnswer } from '../contract/limits.ts';
import type { LogApplicationSession } from './log-primitives.ts';

export type { LogApplicationSession };

export interface RefusalNotice {
  readonly topic: 'refusals';
}

export function refusalExtensions(app: LogApplicationSession) {
  const listeners = new Set<(message: RefusalNotice) => void>();
  const changed = (): void => {
    for (const listener of listeners) {
      try {
        listener({ topic: 'refusals' });
      } catch {
        /* A listener's failure is its own. */
      }
    }
  };
  // The profile's other tabs read the same store
  const tabs =
    typeof BroadcastChannel === 'function'
      ? new BroadcastChannel(`tendriller-refusals:${app.logId}:${app.publicKeyHex.slice(0, 32)}`)
      : null;
  if (tabs) {
    tabs.onmessage = changed;
    (tabs as BroadcastChannel & { unref?(): void }).unref?.(); // Node: an open channel keeps no process running
  }
  const stop = app.onRefusal(() => {
    changed();
    tabs?.postMessage(null);
  });
  return {
    methods: {
      /** Every refusal on this device nobody dismissed, oldest first (`LogRefusal`). */
      'refusals.list': () => app.refusals(),
      /** Somebody saw it: it leaves the list in every tab, for good. */
      'refusals.dismiss': async (operationId: string): Promise<void> => {
        await app.acknowledgeRefusal(String(operationId));
        changed();
        tabs?.postMessage(null);
      },
    },
    access: { 'refusals.list': 'read', 'refusals.dismiss': 'read' } as const,
    subscribe(emit: (message: RefusalNotice) => void): () => void {
      listeners.add(emit);
      return () => {
        listeners.delete(emit);
      };
    },
    close(): void {
      stop();
      tabs?.close();
    },
  };
}

/** What waiting for a write on a deleted page says: its code stays `LOG_GONE`. */
const waited = (caught: unknown): unknown => {
  const error = caught as { code?: unknown; message?: unknown } | null;
  return error?.code === 'LOG_GONE' || goneInAnswer(error?.message)
    ? Object.assign(Error('This page no longer exists.', { cause: caught }), { code: 'LOG_GONE' })
    : caught;
};

/**
 * `noted(operation)`: a write's handle whose verdict calls `heard(operationId)` once code reads that
 * it was refused (`outcome`, `rejectionCode`), since that code now answers for it. Waiting on a page
 * that was deleted meanwhile says so in words.
 */
export function notedWrites(heard: (operationId: string) => unknown): <O>(operation: O) => O {
  const verdictOf = (id: string, verdict: unknown): unknown => {
    const given = verdict as Record<string, unknown> | null | undefined;
    if (!given || typeof given !== 'object') return verdict;
    const copy: Record<string, unknown> = { ...given };
    // An inspection holds the verdict, and says itself that a write came too late
    if (given['materialized'] && typeof given['materialized'] === 'object') {
      copy['materialized'] = verdictOf(id, given['materialized']);
    }
    const says =
      given['outcome'] === 'rejected'
        ? ['outcome', 'rejectionCode']
        : given['excluded'] === true
          ? ['excluded']
          : [];
    let read = false;
    for (const key of says) {
      const value = copy[key];
      Object.defineProperty(copy, key, {
        enumerable: true,
        get() {
          if (!read) {
            read = true;
            void (async () => heard(id))().catch(() => {});
          }
          return value;
        },
      });
    }
    return copy;
  };
  return <O>(operation: O): O => {
    const op = operation as { operationId?: string; materialized?: unknown } | null;
    if (!op || typeof op !== 'object' || typeof op.materialized !== 'function' || typeof op.operationId !== 'string') {
      return operation;
    }
    const id = op.operationId;
    return new Proxy(op, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        return key === 'materialized' || key === 'finalized' || key === 'inspect'
          ? async (...args: unknown[]) => {
              try {
                return verdictOf(id, await value.apply(target, args));
              } catch (error) {
                throw waited(error);
              }
            }
          : value.bind(target);
      },
    }) as O;
  };
}
