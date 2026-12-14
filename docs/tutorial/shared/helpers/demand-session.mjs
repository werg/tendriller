// The session side of the page's demand: leases, Verify, attestation state and cost counters, as
// Chronolog's session states them (docs/LAZY_REPLICAS.md in Chronolog):
//
//   session.demand.observe(target) -> lease   a view shows the target
//   lease.act()                               its user acts on it
//   lease.release()                           it is hidden or closed
//   session.demand.verify(target)             the user pressed Verify
//   session.attestation(target)               { executed, claimed, proven, pending, verified, overturned, claimers }
//   session.costs()                           counters since open; `.since(mark)` the difference
//
// A session in this thread is used as is. A page's session lives in its Worker, which serves the
// same as `demand.*` methods (demand-worker.mjs). Where neither has them, this file stands in:
// leases kept here change no work, Verify re-runs nothing in the session (apps still run their own
// check), attestation is unknown, and costs come from the page Worker's `lazy.counters`. Delete
// the stand-in when every pinned session has `demand`; nothing else changes.

/** Every counter a cost snapshot has. Null: not counted by this session. */
export const COST_COUNTERS = Object.freeze(['instantiations', 'fetches', 'bytes', 'nodes', 'checkpointBytes', 'executedSteps', 'trustedSteps',
  'provenSteps', 'pendingSteps', 'verifiedSteps', 'overturnedSteps', 'reducerCalls', 'foldedFacts']);

const costsOf = raw => Object.freeze(Object.fromEntries(COST_COUNTERS.map(name => [name, Number.isFinite(raw?.[name]) ? raw[name] : null])));

/** `after - before`, counter by counter; null where either side does not count it. */
export function costsSince(before, after) {
  return costsOf(Object.fromEntries(COST_COUNTERS.map(name => [name, before?.[name] == null || after?.[name] == null ? null : after[name] - before[name]])));
}

/**
 * The demand interface of `session`: its own (`session.demand`, a session opened in this thread),
 * else its page Worker's (`demand.*` methods, demand-worker.mjs), else the stand-in. A Worker
 * whose Chronolog has no demand model answers `DEMAND_UNAVAILABLE`, and the stand-in takes over.
 */
export function sessionDemand(session) {
  if (typeof session?.demand?.observe === 'function') {
    return Object.freeze({
      native: true,
      observe: target => session.demand.observe(target),
      verify: target => session.demand.verify(target),
      attestation: target => session.attestation?.(target?.topic) ?? null,
      costs: async () => costsOf(await session.costs()),
    });
  }
  const call = session?.extensions?.call?.bind(session.extensions);
  const local = standIn(session);
  if (!call) return local;
  let workerHas = null; // unknown until the first answer
  const absent = error => {
    if (error?.code === 'DEMAND_UNAVAILABLE' || /DEMAND_UNAVAILABLE|unknown method|not found/iu.test(String(error?.message ?? ''))) { workerHas = false; return true; }
    return false;
  };
  return Object.freeze({
    native: 'worker',
    observe(target) {
      if (workerHas === false) return local.observe(target);
      const fallback = local.observe(target);
      let acting = false, released = false;
      const id = call('demand.observe', [target]).then(value => { workerHas = true; return value; }, error => { absent(error); return null; });
      const send = (method) => void id.then(lease => lease && call(method, [lease])).catch(() => {});
      return {
        target,
        get acting() { return acting; },
        get released() { return released; },
        act() { if (released || acting) return; acting = true; fallback.act(); send('demand.act'); },
        observe() { if (!acting) return; acting = false; fallback.observe(); send('demand.calm'); },
        release() { if (released) return; released = true; fallback.release(); send('demand.release'); },
      };
    },
    verify: target => call('demand.verify', [target]).catch(error => (absent(error) ? local.verify(target) : Promise.reject(error))),
    attestation: target => call('demand.attestation', [target]).catch(() => null),
    costs: async () => {
      const own = workerHas === false ? null : await call('demand.costs', []).catch(error => { absent(error); return null; });
      return own ? costsOf(own) : local.costs();
    },
    leases: local.leases,
  });
}

/** Leases kept on the page, which change no work; costs from the page Worker's `lazy.counters`. */
function standIn(session) {
  const leases = new Set();
  return Object.freeze({
    native: false,
    observe(target) {
      const lease = {
        target, acting: false, released: false,
        act() { if (!lease.released) lease.acting = true; },
        observe() { lease.acting = false; },
        release() { lease.released = true; leases.delete(lease); },
      };
      leases.add(lease);
      return lease;
    },
    /** Nothing in the session re-runs: the app's own Verify does the work. */
    verify: async () => ({ verified: 0, overturned: 0 }),
    attestation: () => null,
    costs: async () => costsOf(await session?.extensions?.call?.('lazy.counters', []).catch?.(() => null)),
    /** The leases held now (the stand-in only, for diagnostics and tests). */
    leases: () => [...leases].map(l => ({ target: l.target, acting: l.acting })),
  });
}
