// The session side of the page's demand: leases, Verify, attestation state and cost counters, as
// Chronolog's session states them (docs/LAZY_REPLICAS.md in Chronolog):
//
//   session.demand.observe(target) -> lease   a view shows the target ({ topic }, { factId })
//   lease.act() / lease.observe()             its user acts on it / stops acting
//   lease.release()                           it is hidden or closed
//   session.demand.verify(target)             the user pressed Verify: { verified, overturned, fuel }
//   session.demand.checkProof(target)         the user's "check the proof": { checked, failed }
//   session.attestation(target)               { executed, claimed, proven, pending, verified, overturned, claimers }
//   session.attestation({ factId })           one result's badge: { factId, basis, claimers, proofRef?, steps }
//   session.costs()                           counters since open; `.since(mark)` the difference
//   session.derivationEvidence                overturns and disputes this session saw
//
// A page's session is the page client of its Worker (`connectLogApplication`), which offers these
// as round trips: every answer may be a promise, and `demand.observe` resolves to a lease. A
// session opened in this thread answers at once. Both are used as they are.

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
  basis: FactAttestation['basis'];
  proofRef?: string;
}

/** One value per `COST_COUNTERS` name; null where this session does not count it. */
export type Costs = Readonly<Record<string, number | null>>;

/** A lease a view holds: the session's, or a no-op before a session connects. */
export interface PageLease {
  target?: DemandTarget;
  readonly acting: boolean;
  readonly released: boolean;
  act: () => unknown;
  observe: () => unknown;
  release: () => unknown;
}

export interface DemandBackend {
  native: boolean;
  observe: (target: DemandTarget) => PageLease;
  /** May be a promise, as every answer here. */
  verify: (target?: DemandTarget | null) => unknown;
  checkProof: (target?: DemandTarget | null) => unknown;
  attestation: (target?: DemandTarget | null) => unknown;
  costs: () => Costs | Promise<Costs>;
  evidence: () => readonly unknown[] | Promise<readonly unknown[]>;
  /** Local leases held when no session is attached yet (for diagnostics and tests). */
  leases?: () => { target: DemandTarget; acting: boolean }[];
}

/** What `sessionDemand` reads of a session: a page client or a session in this thread. */
export interface DemandSession {
  demand?: {
    observe?: (target: DemandTarget) => unknown;
    verify?: (target?: DemandTarget | null) => unknown;
    checkProof?: (target?: DemandTarget | null) => unknown;
  } | null;
  /** The session's `attestation`, whose overloads vary by target shape. */
  attestation?: Function;
  costs?: () => unknown;
  /** A list, or a function giving one. */
  derivationEvidence?: unknown;
  session?: { derivationEvidence?: unknown } | null;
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
  // A fact behind the step that the fold stops at is pending with no pending step of its own
  if (basis && Object.hasOwn(counts, basis) && basis !== 'executed' && counts[basis] === 0) counts[basis] = 1;
  return Object.freeze({
    ...counts,
    claimers: Object.freeze([...(Array.isArray(fact.claimers) ? fact.claimers : [])]),
    factId: fact.factId as string,
    basis: fact.basis as FactAttestation['basis'],
    ...(fact.proofRef ? { proofRef: fact.proofRef } : {}),
  });
}

const thenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as { then?: unknown } | null | undefined)?.then === 'function';

/**
 * A lease the page holds while `pending` (a promise of the session's lease) resolves:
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
 * The demand interface of `session` (`session.demand`: the page client of its Worker, or a session
 * opened in this thread), or a no-op backend when no session is attached yet.
 */
export function sessionDemand(session: DemandSession | null | undefined): Readonly<DemandBackend> {
  if (typeof session?.demand?.observe !== 'function') return noSession();
  const demand = session.demand as NonNullable<DemandSession['demand']> & { observe: Function };
  return Object.freeze({
    native: true as const,
    observe(target: DemandTarget): PageLease {
      const lease = demand.observe(target) as PageLease | Promise<PageLease>;
      return thenable(lease) ? deferredLease(target, lease as Promise<PageLease>) : lease;
    },
    verify: (target?: DemandTarget | null) => Promise.resolve().then(() => demand.verify?.(target)),
    checkProof: (target?: DemandTarget | null) => (typeof demand.checkProof === 'function'
      ? Promise.resolve().then(() => demand.checkProof?.(target))
      : Promise.resolve({ checked: 0, failed: 0, unavailable: true })),
    attestation: (target?: DemandTarget | null) => (typeof session.attestation === 'function'
      ? Promise.resolve().then(() => session.attestation?.(target ?? {})).then(value => value ?? null)
      : Promise.resolve(null)),
    costs: async (): Promise<Costs> => (typeof session.costs === 'function'
      ? costsOf((await session.costs()) as Record<string, unknown> | null | undefined)
      : costsOf(null)),
    evidence: async (): Promise<unknown[]> => {
      const own = session.derivationEvidence ?? session.session?.derivationEvidence;
      if (own === undefined) return [];
      return [...(((typeof own === 'function' ? await own.call(session) : own) ?? []) as Iterable<unknown>)];
    },
  });
}

/** Local placeholder backend used before a session connects. */
function noSession(): Readonly<DemandBackend> {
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
    verify: async () => ({ verified: 0, overturned: 0, unavailable: true }),
    checkProof: async () => ({ checked: 0, failed: 0, unavailable: true }),
    attestation: async () => null,
    costs: async (): Promise<Costs> => costsOf(null),
    evidence: async () => [],
    leases: () => [...leases].map(l => ({ target: l.target, acting: l.acting })),
  });
}
