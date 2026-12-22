import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

// A sync round, a host retention acknowledgement and an independent read
// are different evidence. Never infer one from the elapsed time of another.
/**
 * @typedef {{ excluded?: boolean, status?: string, finalized?: boolean, retained?: readonly unknown[], pending?: unknown, opId?: string,
 *   materialized?: { outcome?: string, rejectionCode?: string | null } | null }} OperationRow
 * @typedef {{ operationId: string, opId: string, factId: string, result?: unknown }} Receipt
 * @typedef {{ query(topic: string, input: unknown): Promise<unknown>, sync(): Promise<unknown>, onChange?: (notify: (change: unknown) => void) => (() => void) | undefined }} ReceiptReader A query answers its reducer's own shape
 * @typedef {{ materialized(): Promise<{ outcome: string, rejectionCode?: string | null }>, finalized(options: { signal?: AbortSignal }): Promise<{ outcome: string, rejectionCode?: string | null }>,
 *   inspect?: () => Promise<OperationRow> }} DeliveryOperation
 */
export function receiptState(/** @type {OperationRow | null | undefined} */ row) {
  if (!row) return {local:'unknown', publication:'unknown'};
  const publication = row.excluded ? 'excluded' : row.status==='refused' ? 'refused'
    : row.finalized ? 'finalized' : row.status==='accepted' ? 'accepted'
    : row.status==='provisional' ? 'pending'
    : row.pending ? 'pending' : 'unconfirmed';
  return {local:row.materialized?.outcome ?? 'pending', publication, status:row.status, opId:row.opId};
}

/** @param {ReceiptReader} reader @param {Receipt | undefined} expected @param {AbortSignal=} signal */
export async function observeReceipt(reader, expected, signal) {
  if (!expected?.operationId || !expected.opId || !expected.factId) throw Error('Missing writer receipt identity.');
  const wake=topicWake(reader,'os/desktop',signal);
  try {
    for (;;) {
      signal?.throwIfAborted();
      const row = /** @type {Partial<Receipt> | null} */ (await reader.query('os/desktop', {query:'result', operationId:expected.operationId}));
      if (row) {
        if (row.operationId !== expected.operationId || row.opId !== expected.opId || row.factId !== expected.factId ||
            !isDeepStrictEqual(row.result,expected.result)) throw Error('Independent receipt differs from the writer.');
        return;
      }
      if (!await wake.wait(200)) await reader.sync();
    }
  } finally { wake.close(); }
}

export function deliveryTracker(/** @type {{ wait?: string, progress?: ((detail: string, elapsedMs: number) => void) | null, signal?: AbortSignal, reader?: ReceiptReader, attachMs?: number, readerSetupMs?: number }} */ {wait, progress, signal, reader, attachMs, readerSetupMs} = {}) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now()-started);
  /** @type {{ local: string, publication: string, observed: boolean, attachMs?: number, readerSetupMs?: number, localMs?: number, syncMs?: number, observedMs?: number }} */
  const state = {local:'pending', publication:'unconfirmed', observed:false,attachMs,readerSetupMs};
  const notify = (/** @type {string} */ detail) => progress?.(detail,elapsed());
  return {
    async materialized(/** @type {DeliveryOperation} */ op) {
      const row = await op.materialized();
      state.local = row.outcome;
      state.localMs = elapsed();
      notify('local '+row.outcome+' · publication unconfirmed');
      return row;
    },
    synced() {
      state.syncMs = elapsed();
      notify('sync complete');
    },
    async finish(/** @type {DeliveryOperation} */ op, /** @type {Receipt | null=} */ receipt = undefined) {
      if (wait==='finalized') {
        const final=await op.finalized({signal});
        if (final.outcome!=='accepted') throw Error('Final outcome rejected · '+(final.rejectionCode ?? 'unknown'));
      }
      if (typeof op.inspect === 'function') {
        for (let pause=150;;pause=Math.min(1500,pause*2)) {
          signal?.throwIfAborted();
          const row = await op.inspect();
          const publication=receiptState(row).publication;
          if (publication!==state.publication) notify('publication '+publication);
          state.publication=publication;
          if (row.excluded || row.status==='refused' || row.materialized?.outcome==='rejected')
            throw Error('Operation refused during publication · '+(row.materialized?.rejectionCode ?? publication));
          if (wait!=='accepted' || publication==='accepted' || publication==='finalized') break;
          if (!row.status) throw Error('This session does not report signer acceptance.');
          await delay(pause,undefined,{signal});
        }
      } else if (wait==='accepted') throw Error('This session cannot inspect publication.');
      if (wait === 'observed') {
        await observeReceipt(/** @type {ReceiptReader} */ (reader),/** @type {Receipt} observed delivery is given the writer's row */ (receipt),signal);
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
/** @param {Pick<ReceiptReader, 'onChange'>} session @param {string} topic @param {AbortSignal=} signal */
export function topicWake(session,topic,signal) {
  let dirty=false;
  /** @type {((changed: boolean) => void) | null | undefined} */
  let pending;
  function notify(/** @type {unknown} */ event = undefined) {
    const change = /** @type {{ changedTopics?: unknown } | undefined} */ (event);
    if (Array.isArray(change?.changedTopics) && !change.changedTopics.includes(topic)) return;
    if (pending) pending(true);
    else dirty=true;
  }
  const unsubscribe=session.onChange?.(notify);
  signal?.addEventListener('abort',notify);
  return {
    notify,
    /** @returns {Promise<boolean>} */
    wait(/** @type {number} */ ms) {
      if (dirty || signal?.aborted) {dirty=false;return Promise.resolve(true);}
      return new Promise(resolve=>{
        const timer=setTimeout(()=>pending?.(false),ms);
        pending=(/** @type {boolean} */ value)=>{clearTimeout(timer);pending=null;resolve(value);};
      });
    },
    close() {
      signal?.removeEventListener('abort',notify);
      unsubscribe?.();
      pending?.(true);
    },
  };
}
