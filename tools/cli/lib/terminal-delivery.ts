import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

// A sync round, a host retention acknowledgement and an independent read
// are different evidence. Never infer one from the elapsed time of another.
export interface OperationRow {
  excluded?: boolean;
  status?: string;
  finalized?: boolean;
  retained?: readonly unknown[];
  pending?: unknown;
  opId?: string;
  materialized?: { outcome?: string; rejectionCode?: string | null } | null;
}

export interface Receipt {
  operationId: string;
  opId: string;
  factId: string;
  result?: unknown;
}

/** A query answers its reducer's own shape. */
export interface ReceiptReader {
  query(topic: string, input: unknown): Promise<unknown>;
  sync(): Promise<unknown>;
  onChange?: (notify: (change: unknown) => void) => (() => void) | undefined;
}

export interface DeliveryOperation {
  finalized(options: { signal?: AbortSignal }): Promise<{ outcome: string; rejectionCode?: string | null }>;
  inspect?: () => Promise<OperationRow>;
}

export interface DeliveryTrackerOptions {
  wait?: string;
  progress?: ((detail: string, elapsedMs: number) => void) | null;
  signal?: AbortSignal;
  reader?: ReceiptReader;
  attachMs?: number;
  readerSetupMs?: number;
}

export interface DeliveryState {
  local: string;
  publication: string;
  observed: boolean;
  attachMs?: number;
  readerSetupMs?: number;
  localMs?: number;
  syncMs?: number;
  observedMs?: number;
}

export function receiptState(row: OperationRow | null | undefined) {
  if (!row) return { local: 'unknown', publication: 'unknown' };
  const publication = row.excluded ? 'excluded' : row.status === 'refused' ? 'refused'
    : row.finalized ? 'finalized' : row.status === 'accepted' ? 'accepted'
    : row.status === 'provisional' ? 'pending'
    : row.pending ? 'pending' : 'unconfirmed';
  return { local: row.materialized?.outcome ?? 'pending', publication, status: row.status, opId: row.opId };
}

export async function observeReceipt(reader: ReceiptReader, expected: Receipt | undefined, signal?: AbortSignal): Promise<void> {
  if (!expected?.operationId || !expected.opId || !expected.factId) throw Error('Missing writer receipt identity.');
  const wake = topicWake(reader, 'os/desktop', signal);
  try {
    for (;;) {
      signal?.throwIfAborted();
      const row = await reader.query('os/desktop', { query: 'result', operationId: expected.operationId }) as Partial<Receipt> | null;
      if (row) {
        if (row.operationId !== expected.operationId || row.opId !== expected.opId || row.factId !== expected.factId ||
            !isDeepStrictEqual(row.result, expected.result)) throw Error('Independent receipt differs from the writer.');
        return;
      }
      if (!await wake.wait(200)) await reader.sync();
    }
  } finally { wake.close(); }
}

export function deliveryTracker({ wait, progress, signal, reader, attachMs, readerSetupMs }: DeliveryTrackerOptions = {}) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const state: DeliveryState = { local: 'pending', publication: 'unconfirmed', observed: false, attachMs, readerSetupMs };
  const notify = (detail: string) => progress?.(detail, elapsed());
  return {
    settled(outcome: string) {
      state.local = outcome;
      state.localMs = elapsed();
      notify('local ' + outcome + ' · publication unconfirmed');
    },
    /** A command that changed nothing was answered on this device: there is nothing to deliver. */
    unstored() {
      state.publication = 'not stored';
      notify('changed nothing · not stored');
      return state;
    },
    synced() {
      state.syncMs = elapsed();
      notify('sync complete');
    },
    async finish(op: DeliveryOperation, receipt: Receipt | null | undefined = undefined) {
      if (wait === 'finalized') {
        const final = await op.finalized({ signal });
        if (final.outcome !== 'accepted') throw Error('Final outcome rejected · ' + (final.rejectionCode ?? 'unknown'));
      }
      if (typeof op.inspect === 'function') {
        for (let pause = 150; ; pause = Math.min(1500, pause * 2)) {
          signal?.throwIfAborted();
          const row = await op.inspect();
          const publication = receiptState(row).publication;
          if (publication !== state.publication) notify('publication ' + publication);
          state.publication = publication;
          if (row.excluded || row.status === 'refused' || row.materialized?.outcome === 'rejected')
            throw Error('Operation refused during publication · ' + (row.materialized?.rejectionCode ?? publication));
          if (wait !== 'accepted' || publication === 'accepted' || publication === 'finalized') break;
          if (!row.status) throw Error('This session does not report signer acceptance.');
          await delay(pause, undefined, { signal });
        }
      } else if (wait === 'accepted') throw Error('This session cannot inspect publication.');
      if (wait === 'observed') {
        await observeReceipt(reader as ReceiptReader, receipt as Receipt, signal);
        state.observed = true;
        state.observedMs = elapsed();
        notify('independent reader matched');
      }
      return state;
    },
  };
}

// Subscribe before reading. An update between the read and wait stays latched.
// A timeout still covers older clients, missed notifications and clock wakes.
export function topicWake(session: Pick<ReceiptReader, 'onChange'>, topic: string, signal?: AbortSignal) {
  let dirty = false;
  let pending: ((changed: boolean) => void) | null | undefined;
  function notify(event: unknown = undefined): void {
    const change = event as { changedTopics?: unknown } | undefined;
    if (Array.isArray(change?.changedTopics) && !change.changedTopics.includes(topic)) return;
    if (pending) pending(true);
    else dirty = true;
  }
  const unsubscribe = session.onChange?.(notify);
  signal?.addEventListener('abort', notify);
  return {
    notify,
    wait(ms: number): Promise<boolean> {
      if (dirty || signal?.aborted) { dirty = false; return Promise.resolve(true); }
      return new Promise<boolean>(resolve => {
        const timer = setTimeout(() => pending?.(false), ms);
        pending = (value: boolean) => { clearTimeout(timer); pending = null; resolve(value); };
      });
    },
    close(): void {
      signal?.removeEventListener('abort', notify);
      unsubscribe?.();
      pending?.(true);
    },
  };
}
