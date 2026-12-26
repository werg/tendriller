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

import type { DemandTarget as ChronologDemandTarget, LogSession } from '@chronolog/peer-session';

export type DemandTarget = ChronologDemandTarget;
export type FactAttestation = NonNullable<ReturnType<LogSession['factAttestation']>>;

export interface FactCounts {
  executed: number;
  claimed: number;
  proven: number;
  verified: number;
  overturned: number;
  pending: number;
  claimers: readonly string[];
  factId: string;
  domain: string;
  basis: FactAttestation['basis'];
  proofRef?: string;
}

/** One value per `COST_COUNTERS` name; null where this session does not count it. */
export type Costs = Readonly<Record<string, number | null>>;

/** A lease a view holds: the session's, or one the page keeps. */
export interface PageLease {
  target?: DemandTarget;
  readonly acting: boolean;
  readonly released: boolean;
  act: () => unknown;
  observe: () => unknown;
  release: () => unknown;
}

export interface DemandBackend {
  native: boolean | 'worker';
  observe: (target: DemandTarget) => PageLease;
  /** May be a promise, as every answer here. */
  verify: (target?: DemandTarget | null) => unknown;
  checkProof: (target?: DemandTarget | null) => unknown;
  attestation: (target?: DemandTarget | null) => unknown;
  costs: () => Costs | Promise<Costs>;
  evidence: () => readonly unknown[] | Promise<readonly unknown[]>;
  /** The stand-in's. */
  leases?: () => { target: DemandTarget; acting: boolean }[];
}

/** What `sessionDemand` reads of a session: a page client, a session in this thread, or an older one. */
export interface DemandSession {
  demand?: {
    observe?: (target: DemandTarget) => unknown;
    verify?: (target?: DemandTarget | null) => unknown;
    checkProof?: (target?: DemandTarget | null) => unknown;
  } | null;
  /** The session's `attestation`, whose overloads vary by version. */
  attestation?: Function;
  costs?: () => unknown;
  /** A list, or a function giving one. */
  derivationEvidence?: unknown;
  session?: { derivationEvidence?: unknown } | null;
  extensions?: { call: (method: string, args?: readonly unknown[]) => Promise<unknown> } | null;
}

/** Every counter a cost snapshot has. Null: not counted by this session. */
export const COST_COUNTERS = Object.freeze([
  'instantiations', 'fetches', 'bytes', 'nodes', 'checkpointBytes', 'executedSteps', 'trustedSteps',
  'provenSteps', 'pendingSteps', 'verifiedSteps', 'overturnedSteps', 'reducerCalls', 'foldedFacts', 'fuel',
] as const);

const costsOf = (raw: Partial<Record<string, unknown>> | null | undefined): Costs =>
  Object.freeze(Object.fromEntries(COST_COUNTERS.map(name => {
    const value = raw?.[name];
    return [name, typeof value === 'number' && Number.isFinite(value) ? value : null];
  })));

/**
 * `after - before`, counter by counter; null where either side does not count it.
 */
export function costsSince(before: Costs | null | undefined, after: Costs | null | undefined): Costs {
  return costsOf(Object.fromEntries(COST_COUNTERS.map(name => [
    name,
    before?.[name] == null || after?.[name] == null ? null : (after[name] as number) - (before[name] as number),
  ])));
}

/** Whether `error` says the page Worker has no such method (an older Worker): the owner refuses it by name. */
export const workerLacks = (error: unknown): boolean => {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return /LOG_OWNER_METHOD_REFUSED|ENDPOINT_METHOD_UNKNOWN|DEMAND_UNAVAILABLE|not available here|unknown method/iu.test(`${code ?? ''} ${message ?? ''}`);
};

/**
 * Counts a badge reads (`trustBadge` in trust.mjs) from one fact's attestation, or null.
 * `attestation` is the session's answer for `{ factId }`.
 */
export function factCounts(attestation: unknown): Readonly<FactCounts> | null {
  const fact = attestation as Partial<FactAttestation> | null | undefined;
  if (!fact || typeof fact !== 'object' || !Array.isArray(fact.steps)) return null;
  const counts = { executed: 0, claimed: 0, proven: 0, verified: 0, overturned: 0, pending: 0 };
  const basis = fact.basis as keyof typeof counts;
  for (const step of fact.steps) {
    if (step?.basis && Object.hasOwn(counts, step.basis)) counts[step.basis as keyof typeof counts]++;
  }
  // A fact behind the step its domain's fold stops at is pending with no pending step of its own
  if (basis && Object.hasOwn(counts, basis) && basis !== 'executed' && counts[basis] === 0) counts[basis] = 1;
  return Object.freeze({
    ...counts,
    claimers: Object.freeze([...(Array.isArray(fact.claimers) ? fact.claimers : [])]),
    factId: fact.factId as string,
    domain: fact.domain as string,
    basis: fact.basis as FactAttestation['basis'],
    ...(fact.proofRef ? { proofRef: fact.proofRef } : {}),
  });
}

const thenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as { then?: unknown } | null | undefined)?.then === 'function';

/**
 * A lease the page holds while `pending` (a promise of the session's lease, or null) resolves:
 * act, observe and release are passed on in order once it is there.
 */
function deferredLease(
  target: DemandTarget,
  pending: Promise<Partial<Pick<PageLease, 'act' | 'observe' | 'release'>> | null | undefined>,
): PageLease {
  let acting = false, released = false;
  const send = (method: 'act' | 'observe' | 'release') => void pending.then(lease => lease?.[method]?.()).catch(() => {});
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
export function sessionDemand(session: DemandSession | null | undefined): Readonly<DemandBackend> {
  const next = workerDemand(session);
  if (typeof session?.demand?.observe !== 'function') return next;
  const demand = session.demand as NonNullable<DemandSession['demand']> & { observe: Function };
  // A call the client lacks (a page client from before it served demand) falls to the Worker's
  const via = (run: () => unknown, fallback: () => unknown) =>
    Promise.resolve().then(run).catch(error => (workerLacks(error) ? fallback() : Promise.reject(error)));
  return Object.freeze({
    native: true as const,
    observe(target: DemandTarget): PageLease {
      const lease = demand.observe(target) as PageLease | Promise<PageLease>;
      if (!thenable(lease)) return lease;
      return deferredLease(target, (lease as Promise<PageLease>).catch(error => {
        if (!workerLacks(error)) return null;
        const instead = next.observe(target);
        return { act: () => instead.act(), observe: () => instead.observe?.(), release: () => instead.release() };
      }));
    },
    verify: (target?: DemandTarget | null) => via(() => demand.verify?.(target), () => next.verify(target)),
    checkProof: (target?: DemandTarget | null) => (typeof demand.checkProof === 'function'
      ? via(() => demand.checkProof?.(target), () => next.checkProof(target))
      : next.checkProof(target)),
    attestation: (target?: DemandTarget | null) => (typeof session.attestation === 'function'
      ? via(() => session.attestation?.(target ?? {}), () => next.attestation(target)).then(value => value ?? null)
      : next.attestation(target)),
    costs: () => (typeof session.costs === 'function'
      ? via(async () => costsOf((await session.costs?.()) as Record<string, unknown> | null | undefined), () => next.costs()) as Promise<Costs>
      : next.costs()),
    evidence: () => {
      const own = session.derivationEvidence ?? session.session?.derivationEvidence;
      if (own === undefined) return next.evidence();
      return via(
        async () => [...(((typeof own === 'function' ? await own.call(session) : own) ?? []) as Iterable<unknown>)],
        () => next.evidence(),
      ) as Promise<unknown[]>;
    },
  });
}

/**
 * The page Worker's `demand.*` methods (demand-worker.mjs), else the stand-in.
 */
function workerDemand(session: DemandSession | null | undefined): Readonly<DemandBackend> {
  const extensions = session?.extensions;
  if (typeof extensions?.call !== 'function') return standIn(session);
  const call = (method: string, args: unknown[]) => Promise.resolve().then(() => extensions.call(method, args));
  const local = standIn(session);
  let workerHas: boolean | null = null; // unknown until the first answer
  const absent = (error: unknown): boolean => {
    if (workerLacks(error)) { workerHas = false; return true; }
    return false;
  };
  const ask = (method: string, args: unknown[], fallback: () => unknown) => (workerHas === false
    ? fallback()
    : call(method, args).then(value => value ?? fallback(), error => (absent(error) ? fallback() : Promise.reject(error))));
  return Object.freeze({
    native: 'worker' as const,
    observe(target: DemandTarget): PageLease {
      if (workerHas === false) return local.observe(target);
      // Kept here too, for `leases()`; the Worker's lease does the work
      const mirror = local.observe(target);
      // null: the Worker's session has no demand model; an error naming no method: this target only
      const id = call('demand.observe', [target]).then(
        value => { workerHas = value != null; return value ?? null; },
        error => { absent(error); return null; },
      );
      const remote = deferredLease(target, id.then(lease => lease != null ? {
        act: () => call('demand.act', [lease]),
        observe: () => call('demand.calm', [lease]),
        release: () => call('demand.release', [lease]),
      } : null));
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
    verify: (target?: DemandTarget | null) => ask('demand.verify', [target], () => local.verify(target)),
    checkProof: (target?: DemandTarget | null) => ask('demand.checkProof', [target], () => local.checkProof(target)),
    attestation: (target?: DemandTarget | null) => (workerHas === false
      ? local.attestation(target)
      : call('demand.attestation', [target]).then(value => value ?? null, () => null)),
    costs: async (): Promise<Costs> => {
      const own = workerHas === false ? null : await call('demand.costs', []).catch(error => { absent(error); return null; });
      return own ? costsOf(own as Record<string, unknown>) : local.costs();
    },
    evidence: () => (workerHas === false
      ? local.evidence()
      : call('demand.evidence', []).then(value => (Array.isArray(value) ? value : []), () => [])),
    leases: local.leases,
  });
}

/**
 * Leases kept on the page, which change no work; costs from the page Worker's `lazy.counters`.
 */
function standIn(session: DemandSession | null | undefined): Readonly<DemandBackend> {
  const leases = new Set<PageLease & { target: DemandTarget }>();
  return Object.freeze({
    native: false as const,
    observe(target: DemandTarget): PageLease {
      const lease: PageLease & { target: DemandTarget; acting: boolean; released: boolean } = {
        target,
        acting: false,
        released: false,
        act() { if (!lease.released) lease.acting = true; },
        observe() { lease.acting = false; },
        release() { lease.released = true; leases.delete(lease); },
      };
      leases.add(lease);
      return lease;
    },
    /** Nothing in the session re-runs, and it says so: the app's own Verify does the work. */
    verify: async (_target?: DemandTarget | null) => ({ verified: 0, overturned: 0, unavailable: true }),
    checkProof: async (_target?: DemandTarget | null) => ({ checked: 0, failed: 0, unavailable: true }),
    attestation: async (_target?: DemandTarget | null) => null,
    costs: async (): Promise<Costs> => costsOf(
      (await Promise.resolve().then(() => session?.extensions?.call?.('lazy.counters', [])).catch(() => null)) as Record<string, unknown> | null | undefined,
    ),
    evidence: async () => [],
    /** The leases held now (the stand-in only, for diagnostics and tests). */
    leases: () => [...leases].map(l => ({ target: l.target, acting: l.acting })),
  });
}
