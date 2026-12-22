// What this device has run and fetched, so a page can show (and its tests check) that it stays
// lazy: a visitor folds others' signed steps without running a guest program, and fetches only
// what the views it shows render. Every page Worker serves them (`servePageWorker`) as the
// read-only owner method `lazy.counters`; the lazy conformance tests read the same numbers.

const counts = { guests: 0 };
let installed = false;

// A guest program is a WASI command: it exports `_start`. The runtime's own modules (QuickJS,
// SQLite) do not, so they are not counted.
function countGuests() {
  if (installed) return;
  installed = true;
  const W = globalThis.WebAssembly;
  const note = instance => { if (typeof instance?.exports?._start === 'function') counts.guests++; return instance; };
  const Instance = W.Instance;
  W.Instance = new Proxy(Instance, { construct: (target, args, newTarget) => note(Reflect.construct(target, args, newTarget)) });
  const instantiate = W.instantiate.bind(W);
  W.instantiate = async (...args) => {
    const made = await instantiate(...args);
    note(made instanceof Instance ? made : made.instance);
    return made;
  };
}

/** Content received per store: what arrived from peers and the log service. */
const received = new WeakMap();
// Content arrives from peers and the log service through these three verified writes.
function countReceived(cas) {
  if (!cas) return { nodes: 0, bytes: 0 };
  if (received.has(cas)) return received.get(cas);
  const tally = { nodes: 0, bytes: 0 };
  received.set(cas, tally);
  for (const [name, size] of /** @type {Array<[string, (args: any[]) => number]>} */ ([
    ['putRaw', args => args[1]?.byteLength ?? 0],
    ['putVerified', args => args[1]?.byteLength ?? 0],
    ['putManyVerified', args => (args[0] ?? []).reduce((n, item) => n + (item?.bytes?.byteLength ?? 0), 0)],
  ])) {
    const put = cas[name];
    if (typeof put !== 'function') continue;
    cas[name] = function (...args) {
      tally.nodes += name === 'putManyVerified' ? (args[0]?.length ?? 0) : 1;
      tally.bytes += size(args);
      return put.apply(this, args);
    };
  }
  return tally;
}

const HASH = /^(?:cas:sha256-)?([a-f0-9]{64})$/u;

/** Log service answers that carry payloads: content (blobs and CAS nodes) and checkpoint bundles. */
const PAYLOAD_METHODS = new Map([['getContent', 'content'], ['getLatestCheckpoint', 'checkpoint'], ['boot', 'checkpoint']]);

/**
 * Wrap the `fetch` a page log uses so `lazyCounters` can tell what it fetched from the log service:
 * `{ content: { calls, bytes }, checkpoint: { calls, bytes } }`. Sizes come from `Content-Length`,
 * else from a copy of the answer read beside it.
 */
export function countingFetch(fetch) {
  const tally = { content: { calls: 0, bytes: 0 }, checkpoint: { calls: 0, bytes: 0 } };
  const pending = new Set();
  const counted = async (input, init) => {
    const response = await fetch(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    const kind = PAYLOAD_METHODS.get(String(url ?? '').split(/[?#]/u)[0].split('/').at(-1));
    if (kind && response?.ok) {
      const entry = tally[kind];
      entry.calls++;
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
async function holds(cas, hash) {
  if (cas.hasSync?.(hash)) return true;
  return (await cas.get(hash).catch(() => null)) !== null;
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
export function lazyCounters(app, { fetch = null } = {}) {
  countGuests();
  const tally = countReceived(app.cas);
  const fetched = fetch?.tally ?? null;
  const count = () => ({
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
    measure: async () => { await fetch?.settled?.(); return count(); },
    methods: {
      /** `count()` and `held`: which of `refs` this device stores (a probe that fetches nothing). */
      'lazy.counters': async (refs = []) => {
        await fetch?.settled?.();
        const held = [];
        for (const ref of Array.isArray(refs) ? refs.slice(0, 256) : []) {
          const hash = HASH.exec(String(ref))?.[1];
          if (hash && await holds(app.cas, hash)) held.push(ref);
        }
        return { ...count(), held };
      },
    },
    access: { 'lazy.counters': 'read' },
  };
}
