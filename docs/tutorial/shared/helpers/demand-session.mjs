// The session side of the page's demand: leases, Verify, attestation state and cost counters, as
// Chronolog's session states them (docs/LAZY_REPLICAS.md in Chronolog):
//
//   session.demand.observe(target) -> lease   a view shows the target
//   lease.act()                               its user acts on it
//   lease.release()                           it is hidden or closed
//   session.demand.verify(target)             the user pressed Verify
//   session.attestation(target)               { executed, claimed, proven, pending, verified, overturned, claimers }
//   session.costs()                           counters since open; `.since(mark)` the difference
//   session.derivationEvidence                overturns and disputes this session saw
//
// A session in this thread is used as is. A page's session lives in its Worker, which serves the
// same as `demand.*` methods (demand-worker.mjs, the page's one bridge for demand, Verify,
// attestation, costs, evidence and previews). Where neither has them, this file stands in: leases
// kept here change no work, Verify answers `unavailable` (apps still run their own check),
// attestation is unknown (null), evidence is empty, and costs come from the Worker's
// `lazy.counters`. Every answer may be a promise. Delete the stand-in when every pinned session
// has `demand`; nothing else changes.

/** Every counter a cost snapshot has. Null: not counted by this session. */
export const COST_COUNTERS = Object.freeze(['instantiations', 'fetches', 'bytes', 'nodes', 'checkpointBytes', 'executedSteps', 'trustedSteps',
  'provenSteps', 'pendingSteps', 'verifiedSteps', 'overturnedSteps', 'reducerCalls', 'foldedFacts', 'fuel']);

const costsOf = raw => Object.freeze(Object.fromEntries(COST_COUNTERS.map(name => [name, Number.isFinite(raw?.[name]) ? raw[name] : null])));

/** `after - before`, counter by counter; null where either side does not count it. */
export function costsSince(before, after) {
  return costsOf(Object.fromEntries(COST_COUNTERS.map(name => [name, before?.[name] == null || after?.[name] == null ? null : after[name] - before[name]])));
}

/** Whether `error` says the page Worker has no such method (an older Worker): the owner refuses it by name. */
export const workerLacks = error =>
  /LOG_OWNER_METHOD_REFUSED|ENDPOINT_METHOD_UNKNOWN|DEMAND_UNAVAILABLE|not available here|unknown method/iu.test(`${error?.code ?? ''} ${error?.message ?? ''}`);

/**
 * The demand interface of `session`: its own (`session.demand`, a session opened in this thread),
 * else its page Worker's (`demand.*` methods, demand-worker.mjs), else the stand-in. A Worker
 * whose session lacks a call answers null (or has no such method), and the stand-in answers.
 */
export function sessionDemand(session) {
  if (typeof session?.demand?.observe === 'function') {
    // A LogApplication takes a topic name and holds its session; a LogSession takes the target
    const inner = typeof session.session?.attestation === 'function' ? session.session : null;
    return Object.freeze({
      native: true,
      observe: target => session.demand.observe(target),
      verify: target => session.demand.verify(target),
      attestation: target => (inner ? inner.attestation(target ?? {}) : session.attestation?.(target?.topic)) ?? null,
      costs: async () => costsOf(await session.costs()),
      evidence: async () => [...(session.derivationEvidence ?? inner?.derivationEvidence ?? session.session?.derivationEvidence ?? [])],
    });
  }
  if (typeof session?.extensions?.call !== 'function') return standIn(session);
  const call = (method, args) => Promise.resolve().then(() => session.extensions.call(method, args));
  const local = standIn(session);
  let workerHas = null; // unknown until the first answer
  const absent = error => {
    if (workerLacks(error)) { workerHas = false; return true; }
    return false;
  };
  return Object.freeze({
    native: 'worker',
    observe(target) {
      if (workerHas === false) return local.observe(target);
      const fallback = local.observe(target);
      let acting = false, released = false;
      // null: the Worker's session has no demand model; an error naming no method: this target only
      const id = call('demand.observe', [target]).then(value => { workerHas = value != null; return value ?? null; }, error => { absent(error); return null; });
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
    // null from the Worker or a Worker without the method: the stand-in's answer
    verify: target => (workerHas === false ? local.verify(target)
      : call('demand.verify', [target]).then(value => value ?? local.verify(target), error => (absent(error) ? local.verify(target) : Promise.reject(error)))),
    attestation: target => (workerHas === false ? local.attestation(target) : call('demand.attestation', [target]).then(value => value ?? null, () => null)),
    costs: async () => {
      const own = workerHas === false ? null : await call('demand.costs', []).catch(error => { absent(error); return null; });
      return own ? costsOf(own) : local.costs();
    },
    evidence: () => (workerHas === false ? local.evidence() : call('demand.evidence', []).then(value => (Array.isArray(value) ? value : []), () => [])),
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
    /** Nothing in the session re-runs, and it says so: the app's own Verify does the work. */
    verify: async () => ({ verified: 0, overturned: 0, unavailable: true }),
    attestation: async () => null,
    costs: async () => costsOf(await Promise.resolve().then(() => session?.extensions?.call?.('lazy.counters', [])).catch(() => null)),
    evidence: async () => [],
    /** The leases held now (the stand-in only, for diagnostics and tests). */
    leases: () => [...leases].map(l => ({ target: l.target, acting: l.acting })),
  });
}
