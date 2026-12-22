// Partition independent native readers across event loops. Node's performance.now()
// uses the same process-wide monotonic clock in the writer and its worker threads.
import { Worker, parentPort, workerData } from 'node:worker_threads';

if (workerData?.desktopReaders) {
  const { replicas } = await import('./desktop-replicas.mjs');
  const group = await replicas(workerData.desktopReaders);
  parentPort.on('message', async ({ id, method, args, start }) => {
    try {
      const times = method === 'close' ? await group.close()
        : await group[method](args[0], args[1], args[2], start);
      parentPort.postMessage({ id, times });
    } catch (error) {
      parentPort.postMessage({ id, error: /** @type {Error} */ (error).message, times: /** @type {Error & { times?: number[] }} */ (error).times });
    }
  });
  parentPort.postMessage({ id: 0 });
}

function shard(options) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { desktopReaders: options } });
  const ready = Promise.withResolvers();
  const waiting = new Map([[0, ready]]);
  let next = 0, failure;
  function failed(error) {
    failure ??= error;
    for (const request of waiting.values()) request.reject(failure);
    waiting.clear();
  }
  worker.once('error', failed);
  worker.once('exit', code => failed(Error('Reader worker exited with code ' + code)));
  worker.on('message', ({ id, error, times }) => {
    const request = waiting.get(id);
    if (!request) return;
    if (error !== undefined) request.reject(Object.assign(Error(error), { times }));
    else request.resolve(times);
    waiting.delete(id);
  });
  async function send(method, args, start) {
    if (failure) throw failure;
    const id = ++next;
    const request = Promise.withResolvers();
    waiting.set(id, request);
    // Allow time for the reader's own deadline and partial results to arrive.
    const timer = setTimeout(() => request.reject(Error('Reader worker stalled during ' + method)),
      (method === 'close' ? 0 : options.timeoutMs) + 5000);
    try {
      worker.postMessage({ id, method, args, start });
      return await request.promise;
    } finally {
      clearTimeout(timer);
      waiting.delete(id);
    }
  }
  return { ready: ready.promise, count: options.count, send, terminate: () => worker.terminate() };
}

export async function replicas({ root, url, count, timeoutMs = 120_000, workers, identities }) {
  if (!Number.isSafeInteger(workers) || workers < 1 || !Number.isSafeInteger(count) || count < 0)
    throw Error('Expected positive workers and nonnegative readers');
  const shards = [];
  const size = Math.min(count, workers);
  try {
    let offset = 0;
    for (let i = 0; i < size; i++) {
      const readers = Math.floor(count / size) + Number(i < count % size);
      shards.push(shard({ root, url: String(url), count: readers, timeoutMs, identities: identities?.slice(offset,offset+readers) }));
      offset += readers;
    }
    await Promise.all(shards.map(s => s.ready));
  } catch (error) {
    await Promise.all(shards.map(s => s.terminate()));
    throw error;
  }

  let closing;
  function observe(method, args) {
    if (closing) throw Error('Replica group closed');
    const start = performance.now();
    const result = Promise.allSettled(shards.map(s => s.send(method, args, start))).then(rows => {
      const errors = [];
      const times = rows.flatMap((row, i) => {
        if (row.status === 'fulfilled') return row.value;
        errors.push('Worker ' + i + ': ' + row.reason.message);
        return row.reason.times ?? Array(shards[i].count).fill(null);
      });
      if (errors.length) throw Object.assign(Error(errors.join('; ')), { times });
      return times;
    });
    result.catch(() => {});
    return result;
  }
  function close() {
    return closing ??= Promise.allSettled(shards.map(s => s.send('close'))).then(async results => {
      await Promise.all(shards.map(s => s.terminate()));
      const failure = results.find(r => r.status === 'rejected');
      if (failure) throw failure.reason;
    });
  }
  async function traffic() {
    const totals={};
    const values=await Promise.all(shards.map(s=>s.send('traffic',[])));
    for (const row of values) for (const [k,v] of Object.entries(row)) totals[k]=(totals[k]??0)+v;
    return totals;
  }
  const collect = method => async (...args) => (await Promise.all(shards.map(s=>s.send(method,args)))).flat();
  const traces = collect('traces'), links = collect('links'), direct = collect('direct');
  return { traffic, traces, links, direct, wait: (...args) => observe('wait', args), waitProc: (...args) => observe('waitProc', args),
    waitSaved: (...args) => observe('waitSaved', args), close };
}
