// What this device has run and fetched, for checking that the Desktop stays lazy: a visitor with a
// window closed folds the signed steps of its process and neither runs a guest program nor fetches
// a checkpoint, a memory image or a program. Cheap counters, read by `lazy.counters`.

const counts = { guests: 0, received: { nodes: 0, bytes: 0 } };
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

// Content arrives from peers and the host through these three verified writes.
function countReceived(cas) {
  for (const [name, size] of [
    ['putRaw', args => args[1]?.byteLength ?? 0],
    ['putVerified', args => args[1]?.byteLength ?? 0],
    ['putManyVerified', args => (args[0] ?? []).reduce((n, item) => n + (item?.bytes?.byteLength ?? 0), 0)],
  ]) {
    const put = cas?.[name];
    if (typeof put !== 'function') continue;
    cas[name] = function (...args) {
      counts.received.nodes += name === 'putManyVerified' ? (args[0]?.length ?? 0) : 1;
      counts.received.bytes += size(args);
      return put.apply(this, args);
    };
  }
}

const HASH = /^(?:cas:sha256-)?([a-f0-9]{64})$/u;

export function lazyCounters(app) {
  countGuests();
  countReceived(app.cas);
  return {
    methods: {
      /** `{ guests, received: { nodes, bytes }, held }`: `held` lists which of `refs` this device stores. */
      'lazy.counters': async (refs = []) => {
        const held = [];
        for (const ref of Array.isArray(refs) ? refs.slice(0, 256) : []) {
          const hash = HASH.exec(String(ref))?.[1];
          if (hash && await app.cas.ensureLoaded(hash)) held.push(ref);
        }
        return { guests: counts.guests, received: { ...counts.received }, held };
      },
    },
    access: { 'lazy.counters': 'read' },
  };
}
