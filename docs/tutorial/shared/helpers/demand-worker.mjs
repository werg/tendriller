// The page Worker's side of demand and previews: Chronolog's `app.demand`, `app.previews`,
// `app.costs()` and `app.attestation()` as methods the page calls (demand-session.mjs,
// previews.mjs). Leases are held here, by id, for as long as the page holds them. A session
// without these APIs answers `DEMAND_UNAVAILABLE`, and the page keeps its own stand-in.
//
// All methods are local reads or local scheduling: none writes to the log.

const unavailable = () => Object.assign(new Error('DEMAND_UNAVAILABLE'), { code: 'DEMAND_UNAVAILABLE' });
const plainCosts = costs => (costs ? Object.fromEntries(Object.entries(costs).filter(([, v]) => typeof v === 'number')) : null);

export function demandExtensions(app) {
  const leases = new Map();
  let next = 0;
  const lease = id => {
    const held = leases.get(id);
    if (!held) throw Object.assign(new Error('DEMAND_LEASE_UNKNOWN'), { code: 'DEMAND_LEASE_UNKNOWN' });
    return held;
  };
  const methods = {
    'previews.list': (topic, options = {}) =>
      typeof app.previews?.list === 'function' ? app.previews.list(String(topic), options?.author ? { author: String(options.author) } : {}).map(p => ({ ...p })) : [],
    'previews.read': preview => (typeof app.previews?.read === 'function' ? app.previews.read(preview) : null),
    'demand.observe': target => {
      if (typeof app.demand?.observe !== 'function') throw unavailable();
      const id = 'lease-' + (++next);
      leases.set(id, app.demand.observe({ ...(target?.domain ? { domain: String(target.domain) } : {}), ...(target?.topic ? { topic: String(target.topic) } : {}) }));
      return id;
    },
    // Resolves once the steps pending behind the target are answered; the page need not wait
    'demand.act': async id => { await lease(id).act(); return true; },
    'demand.calm': id => { lease(id).observe(); return true; },
    'demand.release': id => { leases.get(id)?.release(); leases.delete(id); return true; },
    'demand.verify': target => {
      if (typeof app.demand?.verify !== 'function') throw unavailable();
      return app.demand.verify(target ?? {});
    },
    'demand.attestation': target => (typeof app.attestation === 'function' ? app.attestation(target?.topic) : null),
    'demand.costs': () => (typeof app.costs === 'function' ? plainCosts(app.costs()) : null),
  };
  return { methods, access: Object.fromEntries(Object.keys(methods).map(name => [name, 'read'])) };
}
