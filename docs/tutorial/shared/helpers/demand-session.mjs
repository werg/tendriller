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
// A session that has them is used as is. Until Chronolog ships them, this file stands in: leases
// are kept here (they change no work yet), Verify re-runs nothing in the session (apps still run
// their own check), attestation is unknown, and costs come from the page Worker's `lazy.counters`.
// Delete the stand-in when every pinned session has `demand`; nothing else changes.

/** Every counter a cost snapshot has. Null: not counted by this session. */
export const COST_COUNTERS = Object.freeze(['instantiations', 'fetches', 'bytes', 'nodes', 'checkpointBytes', 'executedSteps', 'trustedSteps',
  'provenSteps', 'pendingSteps', 'verifiedSteps', 'overturnedSteps', 'reducerCalls', 'foldedFacts']);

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
    });
  }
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
    /** Nothing in the session re-runs yet: the app's own Verify does the work. */
    verify: async () => ({ verified: 0, overturned: 0 }),
    attestation: () => null,
    costs: async () => costsOf(await session?.extensions?.call?.('lazy.counters', []).catch?.(() => null)),
    /** The leases held now (the stand-in only, for diagnostics and tests). */
    leases: () => [...leases].map(l => ({ target: l.target, acting: l.acting })),
  });
}
