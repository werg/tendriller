// The page Worker's answers about trust, for pages whose session is a client of the Worker
// (`demand-session.mjs` asks for them until Chronolog's client serves them itself):
//
//   trust.attestation(target)   how the answers behind `{ topic }` or `{ domain }` were obtained
//   trust.verify(target)        run them here again now (the user's Verify): { verified, overturned }
//   trust.costs()               what this session paid since it opened (`session.costs()`)
//   trust.evidence()            the overturns and disputes it saw, newest last (at most 64)
//
// Each answers null when the Worker's session lacks the call, so the page says "unknown" or
// "unavailable" rather than guessing. All are local reads or local work: Verify re-runs steps on
// this device and folds again if one was wrong; it writes nothing to the log.

const EVIDENCE_KEPT = 64;

/** A target the session accepts: `{ topic }` and/or `{ domain }` with short string names, else null. */
function targetOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const key of ['topic', 'domain']) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== 'string' || !raw[key] || raw[key].length > 200) return null;
    out[key] = raw[key];
  }
  return Object.keys(out).length ? out : null;
}

/** `{ methods, access }` for `serveLogApplication`'s extensions, over the Worker's `app`. */
export function trustMethods(app) {
  const session = () => app?.session ?? null;
  return {
    methods: {
      'trust.attestation': (raw = null) => {
        const target = raw === null ? {} : targetOf(raw);
        if (target === null) return null;
        // The application takes a topic name; the session takes a target.
        if (typeof session()?.attestation === 'function') return session().attestation(target);
        if (typeof app?.attestation === 'function' && target.domain === undefined) return app.attestation(target.topic);
        return null;
      },
      'trust.verify': async (raw = null) => {
        const target = raw === null ? {} : targetOf(raw);
        if (target === null) return null;
        const demand = app?.demand ?? session()?.demand;
        if (typeof demand?.verify === 'function') return demand.verify(target);
        if (typeof session()?.verify === 'function') return session().verify(target);
        return null;
      },
      'trust.costs': () => {
        const costs = app?.costs ?? session()?.costs;
        if (typeof costs !== 'function') return null;
        const snapshot = costs.call(app?.costs ? app : session());
        // Numbers only: a snapshot's `since` does not cross the port.
        return snapshot && typeof snapshot === 'object'
          ? Object.fromEntries(Object.entries(snapshot).filter(([, v]) => typeof v === 'number' || v === null)) : null;
      },
      'trust.evidence': () => {
        const list = session()?.derivationEvidence;
        return Array.isArray(list) ? list.slice(-EVIDENCE_KEPT) : null;
      },
    },
    access: { 'trust.attestation': 'read', 'trust.verify': 'read', 'trust.costs': 'read', 'trust.evidence': 'read' },
  };
}
