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

/** @typedef {import('@chronolog/peer-session').DemandTarget} DemandTarget */
/** @typedef {NonNullable<ReturnType<import('@chronolog/peer-session').LogSession['factAttestation']>>} FactAttestation */
/** @typedef {{ executed: number, claimed: number, proven: number, verified: number, overturned: number, pending: number, claimers: readonly string[], factId: string, domain: string, basis: FactAttestation['basis'], proofRef?: string }} FactCounts */
/** One value per `COST_COUNTERS` name; null where this session does not count it. @typedef {Readonly<Record<string, number | null>>} Costs */
/** A lease a view holds: the session's, or one the page keeps. @typedef {{ target?: DemandTarget, readonly acting: boolean, readonly released: boolean, act: () => unknown, observe: () => unknown, release: () => unknown }} PageLease */
/**
 * @typedef {object} DemandBackend
 * @property {boolean | 'worker'} native
 * @property {(target: DemandTarget) => PageLease} observe
 * @property {(target?: DemandTarget | null) => unknown} verify May be a promise, as every answer here.
 * @property {(target?: DemandTarget | null) => unknown} checkProof
 * @property {(target?: DemandTarget | null) => unknown} attestation
 * @property {() => Costs | Promise<Costs>} costs
 * @property {() => readonly unknown[] | Promise<readonly unknown[]>} evidence
 * @property {() => { target: DemandTarget, acting: boolean }[]} [leases] The stand-in's.
 */
/**
 * What `sessionDemand` reads of a session: a page client, a session in this thread, or an older one.
 * @typedef {object} DemandSession
 * @property {{ observe?: (target: DemandTarget) => unknown, verify?: (target?: DemandTarget | null) => unknown, checkProof?: (target?: DemandTarget | null) => unknown } | null} [demand]
 * @property {Function} [attestation] The session's `attestation`, whose overloads vary by version.
 * @property {() => unknown} [costs]
 * @property {unknown} [derivationEvidence] A list, or a function giving one.
 * @property {{ derivationEvidence?: unknown } | null} [session]
 * @property {{ call: (method: string, args?: readonly unknown[]) => Promise<unknown> } | null} [extensions]
 */

/** Every counter a cost snapshot has. Null: not counted by this session. */
export const COST_COUNTERS = Object.freeze(['instantiations', 'fetches', 'bytes', 'nodes', 'checkpointBytes', 'executedSteps', 'trustedSteps',
  'provenSteps', 'pendingSteps', 'verifiedSteps', 'overturnedSteps', 'reducerCalls', 'foldedFacts', 'fuel']);

const costsOf = (/** @type {Partial<Record<string, unknown>> | null | undefined} */ raw) => /** @type {Costs} */ (Object.freeze(Object.fromEntries(COST_COUNTERS.map(name => [name, Number.isFinite(raw?.[name]) ? raw?.[name] : null]))));

/**
 * `after - before`, counter by counter; null where either side does not count it.
 * @param {Costs | null | undefined} before
 * @param {Costs | null | undefined} after
 * @returns {Costs}
 */
export function costsSince(before, after) {
  return costsOf(Object.fromEntries(COST_COUNTERS.map(name => [name, before?.[name] == null || after?.[name] == null ? null
    : /** @type {number} */ (after[name]) - /** @type {number} */ (before[name])])));
}

/** Whether `error` says the page Worker has no such method (an older Worker): the owner refuses it by name. */
export const workerLacks = (/** @type {unknown} */ error) => {
  const { code, message } = /** @type {{ code?: unknown, message?: unknown }} */ (error ?? {});
  return /LOG_OWNER_METHOD_REFUSED|ENDPOINT_METHOD_UNKNOWN|DEMAND_UNAVAILABLE|not available here|unknown method/iu.test(`${code ?? ''} ${message ?? ''}`);
};

/**
 * Counts a badge reads (`trustBadge` in trust.mjs) from one fact's attestation, or null.
 * @param {unknown} attestation The session's answer for `{ factId }`.
 * @returns {Readonly<FactCounts> | null}
 */
export function factCounts(attestation) {
  const fact = /** @type {Partial<FactAttestation> | null | undefined} */ (attestation);
  if (!fact || typeof fact !== 'object' || !Array.isArray(fact.steps)) return null;
  const counts = { executed: 0, claimed: 0, proven: 0, verified: 0, overturned: 0, pending: 0 };
  const basis = /** @type {keyof typeof counts} */ (fact.basis);
  for (const step of /** @type {FactAttestation['steps']} */ (fact.steps)) {
    if (Object.hasOwn(counts, step?.basis)) counts[/** @type {keyof typeof counts} */ (step.basis)]++;
  }
  // A fact behind the step its domain's fold stops at is pending with no pending step of its own
  if (Object.hasOwn(counts, basis) && basis !== 'executed' && counts[basis] === 0) counts[basis] = 1;
  return Object.freeze({
    ...counts, claimers: Object.freeze([...(Array.isArray(fact.claimers) ? fact.claimers : [])]),
    factId: /** @type {string} */ (fact.factId), domain: /** @type {string} */ (fact.domain), basis: /** @type {FactAttestation['basis']} */ (fact.basis), ...(fact.proofRef ? { proofRef: fact.proofRef } : {}),
  });
}

/** @returns {value is PromiseLike<unknown>} */
const thenable = (/** @type {unknown} */ value) => typeof /** @type {{ then?: unknown } | null | undefined} */ (value)?.then === 'function';

/**
 * A lease the page holds while `pending` (a promise of the session's lease, or null) resolves:
 * act, observe and release are passed on in order once it is there.
 * @param {DemandTarget} target
 * @param {Promise<Partial<Pick<PageLease, 'act' | 'observe' | 'release'>> | null | undefined>} pending
 * @returns {PageLease}
 */
function deferredLease(target, pending) {
  let acting = false, released = false;
  const send = (/** @type {'act' | 'observe' | 'release'} */ method) => void pending.then(lease => lease?.[method]?.()).catch(() => {});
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
 * @param {DemandSession | null | undefined} session
 * @returns {Readonly<DemandBackend>}
 */
export function sessionDemand(session) {
  const next = workerDemand(session);
  if (typeof session?.demand?.observe !== 'function') return next;
  const demand = /** @type {NonNullable<DemandSession['demand']> & { observe: Function }} */ (session.demand);
  // A call the client lacks (a page client from before it served demand) falls to the Worker's
  const via = (/** @type {() => unknown} */ run, /** @type {() => unknown} */ fallback) => Promise.resolve().then(run).catch(error => (workerLacks(error) ? fallback() : Promise.reject(error)));
  return Object.freeze({
    native: true,
    observe(target) {
      const lease = /** @type {PageLease | Promise<PageLease>} */ (demand.observe?.(target));
      if (!thenable(lease)) return lease;
      return deferredLease(target, /** @type {Promise<PageLease>} */ (lease).catch(error => {
        if (!workerLacks(error)) return null;
        const instead = next.observe(target);
        return { act: () => instead.act(), observe: () => instead.observe?.(), release: () => instead.release() };
      }));
    },
    verify: target => via(() => demand.verify?.(target), () => next.verify(target)),
    checkProof: target => (typeof demand.checkProof === 'function'
      ? via(() => demand.checkProof?.(target), () => next.checkProof(target)) : next.checkProof(target)),
    attestation: target => (typeof session.attestation === 'function'
      ? via(() => session.attestation?.(target ?? {}), () => next.attestation(target)).then(value => value ?? null) : next.attestation(target)),
    costs: () => (typeof session.costs === 'function'
      ? /** @type {Promise<Costs>} */ (via(async () => costsOf(/** @type {Record<string, unknown> | null | undefined} */ (await session.costs?.())), () => next.costs()))
      : next.costs()),
    evidence: () => {
      const own = session.derivationEvidence ?? session.session?.derivationEvidence;
      if (own === undefined) return next.evidence();
      return /** @type {Promise<unknown[]>} */ (via(async () => [.../** @type {Iterable<unknown>} */ ((typeof own === 'function' ? await own.call(session) : own) ?? [])], () => next.evidence()));
    },
  });
}

/**
 * The page Worker's `demand.*` methods (demand-worker.mjs), else the stand-in.
 * @param {DemandSession | null | undefined} session
 * @returns {Readonly<DemandBackend>}
 */
function workerDemand(session) {
  const extensions = session?.extensions;
  if (typeof extensions?.call !== 'function') return standIn(session);
  const call = (/** @type {string} */ method, /** @type {unknown[]} */ args) => Promise.resolve().then(() => extensions.call(method, args));
  const local = standIn(session);
  /** @type {boolean | null} */
  let workerHas = null; // unknown until the first answer
  const absent = (/** @type {unknown} */ error) => {
    if (workerLacks(error)) { workerHas = false; return true; }
    return false;
  };
  const ask = (/** @type {string} */ method, /** @type {unknown[]} */ args, /** @type {() => unknown} */ fallback) => (workerHas === false ? fallback()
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
      return own ? costsOf(/** @type {Record<string, unknown>} */ (own)) : local.costs();
    },
    evidence: () => (workerHas === false ? local.evidence() : call('demand.evidence', []).then(value => (Array.isArray(value) ? value : []), () => [])),
    leases: local.leases,
  });
}

/**
 * Leases kept on the page, which change no work; costs from the page Worker's `lazy.counters`.
 * @param {DemandSession | null | undefined} session
 * @returns {Readonly<DemandBackend>}
 */
function standIn(session) {
  /** @type {Set<PageLease & { target: DemandTarget }>} */
  const leases = new Set();
  return Object.freeze({
    native: false,
    observe(target) {
      /** @type {PageLease & { target: DemandTarget, acting: boolean, released: boolean }} */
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
    costs: async () => costsOf(/** @type {Record<string, unknown> | null | undefined} */ (await Promise.resolve().then(() => session?.extensions?.call?.('lazy.counters', [])).catch(() => null))),
    evidence: async () => [],
    /** The leases held now (the stand-in only, for diagnostics and tests). */
    leases: () => [...leases].map(l => ({ target: l.target, acting: l.acting })),
  });
}
