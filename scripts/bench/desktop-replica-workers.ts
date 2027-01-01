// Partition independent native readers across event loops. Node's performance.now()
// uses the same process-wide monotonic clock in the writer and its worker threads.
import { Worker, parentPort, workerData } from 'node:worker_threads';
import type { ReplicasOptions } from './desktop-replicas.ts';

type ShardOptions = ReplicasOptions;

interface WorkerMessage {
  id: number;
  method: string;
  args: unknown[];
  start?: number;
}

interface WorkerReply {
  id: number;
  error?: string;
  times?: unknown;
}

if (workerData?.desktopReaders && parentPort) {
  const port = parentPort;
  const { replicas } = await import('./desktop-replicas.ts');
  const group = await replicas(workerData.desktopReaders as ShardOptions);
  port.on('message', async ({ id, method, args, start }: WorkerMessage) => {
    try {
      const target = group as unknown as Record<string, (...params: unknown[]) => Promise<unknown>>;
      const times = method === 'close' ? await group.close() : await target[method](args[0], args[1], args[2], start);
      port.postMessage({ id, times });
    } catch (error) {
      const err = error as Error & { times?: unknown };
      port.postMessage({ id, error: err.message, times: err.times });
    }
  });
  port.postMessage({ id: 0 });
}

interface ShardHandle {
  ready: Promise<unknown>;
  count: number;
  send(method: string, args?: unknown[], start?: number): Promise<unknown>;
  terminate(): Promise<number>;
}

function shard(options: ShardOptions): ShardHandle {
  const worker = new Worker(new URL(import.meta.url), { workerData: { desktopReaders: options } });
  const ready = Promise.withResolvers<unknown>();
  const waiting = new Map<number, PromiseWithResolvers<unknown>>([[0, ready]]);
  let next = 0;
  let failure: Error | undefined;
  function failed(error: Error): void {
    failure ??= error;
    for (const request of waiting.values()) request.reject(failure);
    waiting.clear();
  }
  worker.once('error', failed);
  worker.once('exit', (code) => failed(Error('Reader worker exited with code ' + code)));
  worker.on('message', ({ id, error, times }: WorkerReply) => {
    const request = waiting.get(id);
    if (!request) return;
    if (error !== undefined) request.reject(Object.assign(Error(error), { times }));
    else request.resolve(times);
    waiting.delete(id);
  });
  async function send(method: string, args: unknown[] = [], start?: number): Promise<unknown> {
    if (failure) throw failure;
    const id = ++next;
    const request = Promise.withResolvers<unknown>();
    waiting.set(id, request);
    // Allow time for the reader's own deadline and partial results to arrive.
    const timer = setTimeout(
      () => request.reject(Error('Reader worker stalled during ' + method)),
      (method === 'close' ? 0 : (options.timeoutMs ?? 120_000)) + 5000,
    );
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

export async function replicas({
  root,
  url,
  count,
  timeoutMs = 120_000,
  workers,
  identities,
  topicAffinity,
}: {
  root: string;
  url: string | URL;
  count: number;
  timeoutMs?: number;
  workers: number;
  identities?: ReplicasOptions['identities'];
  topicAffinity?: ReplicasOptions['topicAffinity'];
}) {
  if (!Number.isSafeInteger(workers) || workers < 1 || !Number.isSafeInteger(count) || count < 0) {
    throw Error('Expected positive workers and nonnegative readers');
  }
  const shards: ShardHandle[] = [];
  const size = Math.min(count, workers);
  try {
    let offset = 0;
    for (let i = 0; i < size; i++) {
      const readers = Math.floor(count / size) + Number(i < count % size);
      shards.push(shard({
        root,
        url: String(url),
        count: readers,
        timeoutMs,
        identities: identities?.slice(offset, offset + readers),
        ...(topicAffinity !== undefined ? { topicAffinity } : {}),
      }));
      offset += readers;
    }
    await Promise.all(shards.map((s) => s.ready));
  } catch (error) {
    await Promise.all(shards.map((s) => s.terminate()));
    throw error;
  }

  let closing: Promise<void> | undefined;
  function observe(method: string, args: unknown[]): Promise<Array<number | null>> {
    if (closing) throw Error('Replica group closed');
    const start = performance.now();
    const result = Promise.allSettled(shards.map((s) => s.send(method, args, start))).then((rows) => {
      const errors: string[] = [];
      const times = rows.flatMap((row, i) => {
        if (row.status === 'fulfilled') return row.value as Array<number | null>;
        const reason = row.reason as Error & { times?: Array<number | null> };
        errors.push('Worker ' + i + ': ' + reason.message);
        return reason.times ?? Array<null>(shards[i].count).fill(null);
      });
      if (errors.length) throw Object.assign(Error(errors.join('; ')), { times });
      return times;
    });
    result.catch(() => {});
    return result;
  }
  function close(): Promise<void> {
    return (closing ??= Promise.allSettled(shards.map((s) => s.send('close'))).then(async (results) => {
      await Promise.all(shards.map((s) => s.terminate()));
      const failure = results.find((r) => r.status === 'rejected');
      if (failure && failure.status === 'rejected') throw failure.reason;
    }));
  }
  async function traffic(): Promise<Record<string, number>> {
    const totals: Record<string, number> = {};
    const values = (await Promise.all(shards.map((s) => s.send('traffic', [])))) as Array<Record<string, number>>;
    for (const row of values) {
      for (const [k, v] of Object.entries(row)) totals[k] = (totals[k] ?? 0) + v;
    }
    return totals;
  }
  const collect = (method: string) => async (...args: unknown[]): Promise<unknown[]> =>
    ((await Promise.all(shards.map((s) => s.send(method, args)))) as unknown[][]).flat();
  return {
    traffic,
    traces: collect('traces'),
    links: collect('links'),
    direct: collect('direct'),
    wait: (...args: unknown[]) => observe('wait', args),
    waitProc: (...args: unknown[]) => observe('waitProc', args),
    waitSaved: (...args: unknown[]) => observe('waitSaved', args),
    close,
  };
}
