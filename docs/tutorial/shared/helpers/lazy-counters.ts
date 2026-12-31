// What this device has run and fetched, so a page can show (and its tests check) that it stays
// lazy: a visitor folds others' signed steps without running a guest program, and fetches only
// what the views it shows render. Every page Worker serves them (`servePageWorker`) as the
// read-only owner method `lazy.counters`; the lazy conformance tests read the same numbers.
import type { ContentAddressedStore } from '@chronolog/peer-session/kernel';

const counts = { guests: 0 };
let installed = false;

// A guest program is a WASI command: it exports `_start`. The runtime's own modules (QuickJS,
// SQLite) do not, so they are not counted.
function countGuests(): void {
  if (installed) return;
  installed = true;
  const W = globalThis.WebAssembly;
  const note = <I extends WebAssembly.Instance>(instance: I): I => {
    if (typeof instance?.exports?._start === 'function') counts.guests++;
    return instance;
  };
  const Instance = W.Instance;
  W.Instance = new Proxy(Instance, {
    construct: (target, args, newTarget) => note(Reflect.construct(target, args, newTarget) as WebAssembly.Instance),
  });
  const instantiate = W.instantiate.bind(W);
  W.instantiate = (async (...args: unknown[]) => {
    const made = await instantiate(...(args as unknown as Parameters<typeof instantiate>));
    const source = made as WebAssembly.Instance | WebAssembly.WebAssemblyInstantiatedSource;
    note(source instanceof Instance ? source : source.instance);
    return made;
  }) as typeof WebAssembly.instantiate;
}

export interface Received {
  nodes: number;
  bytes: number;
}

/** What `countingFetch` counted, by kind of payload. */
export interface FetchTally {
  content: { calls: number; bytes: number; ms: number; cacheHits: number };
  checkpoint: { calls: number; bytes: number; ms: number; cacheHits: number };
}

export type CountedFetch = typeof fetch & { tally: FetchTally; settled: () => Promise<unknown> };

/** Content received per store: what arrived from peers and the log service. */
const received = new WeakMap<ContentAddressedStore, Received>();

// Content arrives from peers and the log service through these three verified writes.
function countReceived(cas: ContentAddressedStore | null | undefined): Received {
  if (!cas) return { nodes: 0, bytes: 0 };
  const known = received.get(cas);
  if (known) return known;
  const tally: Received = { nodes: 0, bytes: 0 };
  received.set(cas, tally);
  type PutArgs = [hash: string, bytes?: Uint8Array];
  type PutManyArgs = [nodes?: readonly { bytes?: Uint8Array }[]];
  // The three writes differ in their arguments; each size reads its own
  const writes = cas as unknown as Record<string, unknown>;
  const hooks: Array<[string, (args: unknown[]) => number]> = [
    ['putRaw', args => (args as PutArgs)[1]?.byteLength ?? 0],
    ['putVerified', args => (args as PutArgs)[1]?.byteLength ?? 0],
    ['putManyVerified', args => ((args as PutManyArgs)[0] ?? []).reduce((n, item) => n + (item?.bytes?.byteLength ?? 0), 0)],
  ];
  for (const [name, size] of hooks) {
    const put = writes[name];
    if (typeof put !== 'function') continue;
    writes[name] = function (this: unknown, ...args: unknown[]) {
      tally.nodes += name === 'putManyVerified' ? ((args as PutManyArgs)[0]?.length ?? 0) : 1;
      tally.bytes += size(args);
      return put.apply(this, args);
    };
  }
  return tally;
}

const HASH = /^(?:cas:sha256-)?([a-f0-9]{64})$/u;

/** Log service answers that carry payloads: content (blobs and CAS nodes) and checkpoint bundles. */
const PAYLOAD_METHODS = new Map<string, keyof FetchTally>([
  ['getContent', 'content'],
  ['getBlob', 'content'],
  ['getLatestCheckpoint', 'checkpoint'],
  ['boot', 'checkpoint'],
]);

/**
 * Wrap the `fetch` a page log uses so `lazyCounters` can tell what it fetched from the log service:
 * `{ content: { calls, bytes, ms, cacheHits }, checkpoint: { calls, bytes, ms, cacheHits } }`.
 * Sizes come from `Content-Length`, else from a copy of the answer read beside it.
 */
export function countingFetch(
  fetch: (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => Promise<Response>,
): CountedFetch {
  const tally: FetchTally = {
    content: { calls: 0, bytes: 0, ms: 0, cacheHits: 0 },
    checkpoint: { calls: 0, bytes: 0, ms: 0, cacheHits: 0 },
  };
  const pending = new Set<Promise<void>>();
  const counted = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> => {
    const started = performance.now();
    const response = await fetch(input, init);
    const elapsed = Math.max(0, Math.round(performance.now() - started));
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    const kind = PAYLOAD_METHODS.get((String(url ?? '').split(/[?#]/u)[0] ?? '').split('/').at(-1) ?? '');
    if (kind && response?.ok) {
      const entry = tally[kind];
      entry.calls++;
      entry.ms += elapsed;
      if (response.headers?.get?.('cf-cache-status')?.toUpperCase() === 'HIT') entry.cacheHits++;
      const length = Number(response.headers?.get?.('content-length'));
      if (Number.isSafeInteger(length) && length > 0) entry.bytes += length;
      else {
        const read = response.clone().arrayBuffer().then(body => { entry.bytes += body.byteLength; }, () => {});
        pending.add(read);
        void read.finally(() => pending.delete(read));
      }
    }
    return response;
  };
  counted.tally = tally;
  /** Resolves once every answer seen so far is counted. */
  counted.settled = () => Promise.all([...pending]);
  return counted;
}

/** Whether this device stores `hash`, read from its own store only: no retention, no read-ahead. */
async function holds(cas: ContentAddressedStore, hash: string): Promise<boolean> {
  if (cas.hasSync?.(hash)) return true;
  return (await cas.get(hash).catch(() => null)) !== null;
}

export interface LazyCountSnapshot {
  instantiations: number;
  fetches: number;
  bytes: number;
  nodes: number;
  nodeBytes: number;
  checkpointBytes: number;
  executedSteps: null;
  trustedSteps: null;
}

/**
 * Count guest instantiations (in this Worker), the content `app.cas` receives and, given the
 * page log's `countingFetch`, the payloads it fetched from the log service; serve them as
 * `lazy.counters`. `count()` answers, with names a Chronolog session can later supply itself:
 *
 *   instantiations   Wasm guest programs instantiated (WASI commands)
 *   fetches, bytes   content fetched from the log service (blobs and CAS nodes)
 *   nodes            CAS nodes received and stored, from the log service or from peers
 *   checkpointBytes  checkpoint bundles fetched (a cold open's start)
 *   executedSteps    derivations this device ran itself; null until Chronolog counts them
 *   trustedSteps     derivations it took from a signed claim; null until Chronolog counts them
 */
export function lazyCounters(
  app: { cas: ContentAddressedStore },
  { fetch = null }: { fetch?: Partial<CountedFetch> | null } = {},
) {
  countGuests();
  const tally = countReceived(app.cas);
  const fetched = fetch?.tally ?? null;
  const count = (): LazyCountSnapshot => ({
    instantiations: counts.guests,
    fetches: fetched?.content.calls ?? 0,
    bytes: fetched?.content.bytes ?? 0,
    nodes: tally.nodes,
    nodeBytes: tally.bytes,
    checkpointBytes: fetched?.checkpoint.bytes ?? 0,
    executedSteps: null,
    trustedSteps: null,
  });
  return {
    count,
    /** `count()` once every fetched answer is counted. */
    measure: async (): Promise<LazyCountSnapshot> => { await fetch?.settled?.(); return count(); },
    methods: {
      /** `count()` and `held`: which of `refs` this device stores (a probe that fetches nothing). */
      'lazy.counters': async (refs: unknown = []): Promise<LazyCountSnapshot & { held: unknown[] }> => {
        await fetch?.settled?.();
        const held: unknown[] = [];
        for (const ref of Array.isArray(refs) ? refs.slice(0, 256) : []) {
          const hash = HASH.exec(String(ref))?.[1];
          if (hash && await holds(app.cas, hash)) held.push(ref);
        }
        return { ...count(), held };
      },
    },
    access: { 'lazy.counters': 'read' as const },
  };
}
