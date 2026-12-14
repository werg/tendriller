// The page Worker's one bridge to Chronolog's demand, trust and previews: `app.demand`,
// `app.attestation()`, `app.costs()`, the session's `derivationEvidence` and `app.previews`, as
// methods the page calls (demand-session.mjs, previews.mjs):
//
//   demand.observe(target) -> id      a view shows the target (a lease, held here by id)
//   demand.act(id)                    its user acts on it; resolves once the steps behind it ran
//   demand.calm(id)                   the user stopped acting; the lease only observes again
//   demand.release(id)                the view was hidden or closed
//   demand.verify(target)             the user's Verify: run the target's steps here again now
//   demand.attestation(target)        how the answers behind the target were obtained
//   demand.costs()                    what this session ran and fetched since it opened (numbers)
//   demand.evidence()                 the overturns and disputes it saw, newest last (at most 64)
//   previews.list(topic, {author})    the signed previews of a topic (fetches nothing)
//   previews.read(preview)            one preview's bytes (one bounded node)
//
// A target is `{ topic }` and/or `{ domain }`, short names. Each method answers null where the
// Worker's session lacks the call, so the page stands in and says "unknown" or "unavailable"
// rather than guessing. All are local reads or local work, granted with read access: Verify
// re-runs steps on this device and folds again if one was wrong; nothing writes to the log.

const EVIDENCE_KEPT = 64;

/** A target the session accepts: `{ topic }` and/or `{ domain }` with short string names, else null. */
function targetOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const key of ['topic', 'domain']) {
    if (raw[key] === undefined || raw[key] === null) continue;
    if (typeof raw[key] !== 'string' || !raw[key] || raw[key].length > 200) return null;
    out[key] = raw[key];
  }
  return out;
}

const targetError = () => Object.assign(new Error('DEMAND_TARGET'), { code: 'DEMAND_TARGET' });
// Numbers only: a snapshot's `since` does not cross the port
const plainCosts = costs => (costs && typeof costs === 'object'
  ? Object.fromEntries(Object.entries(costs).filter(([, v]) => typeof v === 'number' || v === null)) : null);

/** `{ methods, access }` for `serveLogApplication`'s extensions, over the Worker's `app`. */
export function demandExtensions(app) {
  const session = () => app?.session ?? null;
  const demand = () => app?.demand ?? session()?.demand ?? null;
  const leases = new Map();
  let next = 0;
  const lease = id => {
    const held = leases.get(id);
    if (!held) throw Object.assign(new Error('DEMAND_LEASE_UNKNOWN'), { code: 'DEMAND_LEASE_UNKNOWN' });
    return held;
  };
  const methods = {
    'previews.list': (topic, options = {}) =>
      typeof app?.previews?.list === 'function' ? app.previews.list(String(topic), options?.author ? { author: String(options.author) } : {}).map(p => ({ ...p })) : [],
    'previews.read': preview => (typeof app?.previews?.read === 'function' ? app.previews.read(preview) : null),
    'demand.observe': raw => {
      const target = targetOf(raw);
      if (!target || !Object.keys(target).length) throw targetError();
      if (typeof demand()?.observe !== 'function') return null;
      const id = 'lease-' + (++next);
      leases.set(id, demand().observe(target));
      return id;
    },
    'demand.act': async id => { await lease(id).act(); return true; },
    'demand.calm': id => { lease(id).observe(); return true; },
    'demand.release': id => { leases.get(id)?.release(); leases.delete(id); return true; },
    // The user's explicit check; no target: the whole log
    'demand.verify': async (raw = null) => {
      const target = raw === null ? {} : targetOf(raw);
      if (target === null) throw targetError();
      if (typeof demand()?.verify === 'function') return demand().verify(target);
      if (typeof session()?.verify === 'function') return session().verify(target);
      return null;
    },
    'demand.attestation': (raw = null) => {
      const target = raw === null ? {} : targetOf(raw);
      if (target === null) throw targetError();
      // The session takes a target; the application takes a topic name
      if (typeof session()?.attestation === 'function') return session().attestation(target);
      if (typeof app?.attestation === 'function' && target.domain === undefined) return app.attestation(target.topic);
      return null;
    },
    'demand.costs': () => {
      if (typeof app?.costs === 'function') return plainCosts(app.costs());
      if (typeof session()?.costs === 'function') return plainCosts(session().costs());
      return null;
    },
    'demand.evidence': () => {
      const list = session()?.derivationEvidence ?? app?.derivationEvidence;
      return Array.isArray(list) ? list.slice(-EVIDENCE_KEPT) : null;
    },
  };
  return { methods, access: Object.fromEntries(Object.keys(methods).map(name => [name, 'read'])) };
}
