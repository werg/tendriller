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
// A session that has them is used as is. A page's session is a client of its Worker, which holds
// the real one: until Chronolog's client serves these, the page asks the Worker for them
// (`trust-worker.mjs`: `trust.attestation`, `trust.verify`, `trust.costs`, `trust.evidence`).
// Where the Worker's session lacks one too, this file stands in: leases are kept here (they change
// no work yet), Verify answers `unavailable` (apps still run their own check), attestation is
// unknown (null), and costs come from the Worker's `lazy.counters`. Every answer may be a promise.
// Delete the stand-in when every pinned client has `demand`; nothing else changes.

/** Every counter a cost snapshot has. Null: not counted by this session. */
export const COST_COUNTERS = Object.freeze(['instantiations', 'fetches', 'bytes', 'nodes', 'checkpointBytes', 'executedSteps', 'trustedSteps',
  'provenSteps', 'pendingSteps', 'verifiedSteps', 'overturnedSteps', 'reducerCalls', 'foldedFacts', 'fuel']);

const costsOf = raw => Object.freeze(Object.fromEntries(COST_COUNTERS.map(name => [name, Number.isFinite(raw?.[name]) ? raw[name] : null])));

/** `after - before`, counter by counter; null where either side does not count it. */
export function costsSince(before, after) {
  return costsOf(Object.fromEntries(COST_COUNTERS.map(name => [name, before?.[name] == null || after?.[name] == null ? null : after[name] - before[name]])));
}

/** The demand interface of `session`: its own when it has one, else the stand-in. */
export function sessionDemand(session) {
  if (typeof session?.demand?.observe === 'function') {
    return Object.freeze({
      native: true,
      observe: target => session.demand.observe(target),
      verify: target => session.demand.verify(target),
      attestation: target => session.attestation?.(target) ?? null,
      costs: async () => costsOf(await session.costs()),
      evidence: async () => [...(session.derivationEvidence ?? [])],
    });
  }
  const call = (method, args) => Promise.resolve().then(() => session?.extensions?.call?.(method, args)).catch(() => undefined);
  const leases = new Set();
  return Object.freeze({
    native: false,
    observe(target) {
      const lease = {
        target, acting: false, released: false,
        act() { if (!lease.released) lease.acting = true; },
        release() { lease.released = true; leases.delete(lease); },
      };
      leases.add(lease);
      return lease;
    },
    /** The Worker's Verify, else `unavailable`: nothing in the session re-runs, the app's own Verify does the work. */
    verify: async target => (await call('trust.verify', [target])) ?? { verified: 0, overturned: 0, unavailable: true },
    /** The Worker's attestation state for the target, else null (unknown). */
    attestation: async target => (await call('trust.attestation', [target])) ?? null,
    costs: async () => costsOf((await call('trust.costs', [])) ?? (await call('lazy.counters', [])) ?? null),
    /** Overturns and disputes the Worker's session saw (`{ kind, topic, claimedOutputRoot, executedOutputRoot, claimers }`). */
    evidence: async () => (await call('trust.evidence', [])) ?? [],
    /** The leases held now (the stand-in only, for diagnostics and tests). */
    leases: () => [...leases].map(l => ({ target: l.target, acting: l.acting })),
  });
}
