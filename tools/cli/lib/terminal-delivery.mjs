import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

// A sync round, a host retention acknowledgement and an independent read
// are different evidence. Never infer one from the elapsed time of another.
export function receiptState(row) {
  if (!row) return {local:'unknown', publication:'unknown'};
  const publication = row.excluded ? 'excluded' : row.status==='refused' ? 'refused'
    : row.finalized ? 'finalized' : row.status==='accepted' ? 'accepted'
    : row.status==='provisional' ? 'pending'
    : row.retained?.length ? 'retained' : row.pending ? 'pending' : 'unconfirmed';
  return {local:row.materialized?.outcome ?? 'pending', publication, status:row.status, opId:row.opId};
}

export async function observeReceipt(reader, expected, signal) {
  if (!expected?.operationId || !expected.opId || !expected.factId) throw Error('Missing writer receipt identity.');
  const wake=topicWake(reader,'os/desktop',signal);
  try {
    for (;;) {
      signal?.throwIfAborted();
      const row = await reader.query('os/desktop', {query:'result', operationId:expected.operationId});
      if (row) {
        if (row.operationId !== expected.operationId || row.opId !== expected.opId || row.factId !== expected.factId ||
            !isDeepStrictEqual(row.result,expected.result)) throw Error('Independent receipt differs from the writer.');
        return;
      }
      if (!await wake.wait(200)) await reader.sync();
    }
  } finally { wake.close(); }
}

export function deliveryTracker(/** @type {{ wait?: string, progress?: any, signal?: AbortSignal, reader?: any, attachMs?: number, readerSetupMs?: number }} */ {wait, progress, signal, reader, attachMs, readerSetupMs} = {}) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now()-started);
  const state = {local:'pending', publication:'unconfirmed', observed:false,attachMs,readerSetupMs};
  const notify = detail => progress?.(detail,elapsed());
  return {
    async materialized(op) {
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
    async finish(op,receipt) {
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
        await observeReceipt(reader,receipt,signal);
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
export function topicWake(session,topic,signal) {
  let dirty=false, pending;
  function notify(change) {
    if (Array.isArray(change?.changedTopics) && !change.changedTopics.includes(topic)) return;
    if (pending) pending(true);
    else dirty=true;
  }
  const unsubscribe=session.onChange?.(notify);
  signal?.addEventListener('abort',notify);
  return {
    notify,
    wait(ms) {
      if (dirty || signal?.aborted) {dirty=false;return Promise.resolve(true);}
      return new Promise(resolve=>{
        const timer=setTimeout(()=>pending(false),ms);
        pending=value=>{clearTimeout(timer);pending=null;resolve(value);};
      });
    },
    close() {
      signal?.removeEventListener('abort',notify);
      unsubscribe?.();
      pending?.(true);
    },
  };
}
