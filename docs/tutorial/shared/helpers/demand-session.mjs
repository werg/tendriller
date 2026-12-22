// The session side of the page's demand: leases, Verify, attestation state and cost counters, as
// Chronolog's session states them (docs/LAZY_REPLICAS.md in Chronolog):
//
//   session.demand.observe(target) -> lease   a view shows the target ({ topic }, { domain }, { factId })
//   lease.act() / lease.observe()             its user acts on it / stops acting
//   lease.release()                           it is hidden or closed
//   session.demand.verify(target)             the user pressed Verify: { verified, overturned, fuel }
//   session.demand.checkProof(target)         the user's "check the proof": { checked, failed }
//   session.attestation(target)               { executed, claimed, proven, pending, verified, overturned, claimers }
//   session.attestation({ factId })           one result's badge: { factId, domain, basis, claimers, proofRef?, steps }
//   session.costs()                           counters since open; `.since(mark)` the difference
//   session.derivationEvidence                overturns and disputes this session saw
//
// A page's session is the page client of its Worker (`connectLogApplication`), which offers these
// as round trips: every answer may be a promise, and `demand.observe` resolves to a lease. A
// session opened in this thread answers at once. Both are used as they are.
//
// Fallbacks, for a client or Worker from before these calls: the Worker's `demand.*` methods
// (demand-worker.mjs, the page's one bridge), else this file's stand-in. Leases kept by the
// stand-in change no work, Verify and checkProof answer `unavailable` (apps still run their own
// check), attestation is unknown (null), evidence is empty, and costs come from the Worker's
// `lazy.counters`. Delete the fallbacks when every pinned client has `demand`.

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

/** Counts a badge reads (`trustBadge` in trust.mjs) from one fact's attestation, or null. */
export function factCounts(fact) {
  if (!fact || typeof fact !== 'object' || !Array.isArray(fact.steps)) return null;
  const counts = { executed: 0, claimed: 0, proven: 0, verified: 0, overturned: 0, pending: 0 };
  for (const step of fact.steps) if (Object.hasOwn(counts, step?.basis)) counts[step.basis]++;
  // A fact behind the step its domain's fold stops at is pending with no pending step of its own
  if (Object.hasOwn(counts, fact.basis) && fact.basis !== 'executed' && counts[fact.basis] === 0) counts[fact.basis] = 1;
  return Object.freeze({
    ...counts, claimers: Object.freeze([...(Array.isArray(fact.claimers) ? fact.claimers : [])]),
    factId: fact.factId, domain: fact.domain, basis: fact.basis, ...(fact.proofRef ? { proofRef: fact.proofRef } : {}),
  });
}

const thenable = value => typeof value?.then === 'function';

/**
 * A lease the page holds while `pending` (a promise of the session's lease, or null) resolves:
 * act, observe and release are passed on in order once it is there.
 */
function deferredLease(target, pending) {
  let acting = false, released = false;
  const send = method => void pending.then(lease => lease?.[method]?.()).catch(() => {});
  return {
    target,
    get acting() { return acting && !released; },
    get released() { return released; },
    act() { if (released || acting) return; acting = true; send('act'); },
    observe() { if (released || !acting) return; acting = false; send('observe'); },
    release() { if (released) return; released = true; send('release'); },
  };
}

/**
 * The demand interface of `session`: its own (`session.demand`: the page client of its Worker, or
 * a session opened in this thread), else its page Worker's (`demand.*` methods, demand-worker.mjs),
 * else the stand-in. A call the client or Worker lacks answers as the next one would.
 */
export function sessionDemand(session) {
  const next = workerDemand(session);
  if (typeof session?.demand?.observe !== 'function') return next;
  // A call the client lacks (a page client from before it served demand) falls to the Worker's
  const via = (run, fallback) => Promise.resolve().then(run).catch(error => (workerLacks(error) ? fallback() : Promise.reject(error)));
  return Object.freeze({
    native: true,
    observe(target) {
      const lease = session.demand.observe(target);
      if (!thenable(lease)) return lease;
      return deferredLease(target, lease.catch(error => {
        if (!workerLacks(error)) return null;
        const instead = next.observe(target);
        return { act: () => instead.act(), observe: () => instead.observe?.(), release: () => instead.release() };
      }));
    },
    verify: target => via(() => session.demand.verify(target), () => next.verify(target)),
    checkProof: target => (typeof session.demand.checkProof === 'function'
      ? via(() => session.demand.checkProof(target), () => next.checkProof(target)) : next.checkProof(target)),
    attestation: target => (typeof session.attestation === 'function'
      ? via(() => session.attestation(target ?? {}), () => next.attestation(target)).then(value => value ?? null) : next.attestation(target)),
    costs: () => (typeof session.costs === 'function' ? via(async () => costsOf(await session.costs()), () => next.costs()) : next.costs()),
    evidence: () => {
      const own = session.derivationEvidence ?? session.session?.derivationEvidence;
      if (own === undefined) return next.evidence();
      return via(async () => [...((typeof own === 'function' ? await own.call(session) : own) ?? [])], () => next.evidence());
    },
  });
}

/** The page Worker's `demand.*` methods (demand-worker.mjs), else the stand-in. */
function workerDemand(session) {
  if (typeof session?.extensions?.call !== 'function') return standIn(session);
  const call = (method, args) => Promise.resolve().then(() => session.extensions.call(method, args));
  const local = standIn(session);
  let workerHas = null; // unknown until the first answer
  const absent = error => {
    if (workerLacks(error)) { workerHas = false; return true; }
    return false;
  };
  const ask = (method, args, fallback) => (workerHas === false ? fallback()
    : call(method, args).then(value => value ?? fallback(), error => (absent(error) ? fallback() : Promise.reject(error))));
  return Object.freeze({
    native: 'worker',
    observe(target) {
      if (workerHas === false) return local.observe(target);
      // Kept here too, for `leases()`; the Worker's lease does the work
      const mirror = local.observe(target);
      // null: the Worker's session has no demand model; an error naming no method: this target only
      const id = call('demand.observe', [target]).then(value => { workerHas = value != null; return value ?? null; }, error => { absent(error); return null; });
      const remote = deferredLease(target, id.then(lease => lease && {
        act: () => call('demand.act', [lease]), observe: () => call('demand.calm', [lease]), release: () => call('demand.release', [lease]),
      }));
      return {
        target,
        get acting() { return remote.acting; },
        get released() { return remote.released; },
        act() { remote.act(); mirror.act(); },
        observe() { remote.observe(); mirror.observe(); },
        release() { remote.release(); mirror.release(); },
      };
    },
    // null from the Worker or a Worker without the method: the stand-in's answer
    verify: target => ask('demand.verify', [target], () => local.verify(target)),
    checkProof: target => ask('demand.checkProof', [target], () => local.checkProof(target)),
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
    verify: async (/** @type {unknown} */ _target) => ({ verified: 0, overturned: 0, unavailable: true }),
    checkProof: async (/** @type {unknown} */ _target) => ({ checked: 0, failed: 0, unavailable: true }),
    attestation: async (/** @type {unknown} */ _target) => null,
    costs: async () => costsOf(await Promise.resolve().then(() => session?.extensions?.call?.('lazy.counters', [])).catch(() => null)),
    evidence: async () => [],
    /** The leases held now (the stand-in only, for diagnostics and tests). */
    leases: () => [...leases].map(l => ({ target: l.target, acting: l.acting })),
  });
}
