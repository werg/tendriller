// The page Worker's one bridge to Chronolog's demand, trust and previews: `app.demand`,
// `app.attestation()`, `app.costs()`, the session's `derivationEvidence` and `app.previews`, as
// methods the page calls (demand-session.mjs, previews.mjs):
//
//   demand.observe(target) -> id      a view shows the target (a lease, held here by id)
//   demand.act(id)                    its user acts on it; resolves once the steps behind it ran
//   demand.calm(id)                   the user stopped acting; the lease only observes again
//   demand.release(id)                the view was hidden or closed
//   demand.verify(target)             the user's Verify: run the target's steps here again now
//   demand.checkProof(target)         the user's "check the proof": adopt its proofs again here
//   demand.attestation(target)        how the answers behind the target were obtained; for
//                                     `{ factId }`, that one result's badge
//   demand.costs()                    what this session ran and fetched since it opened (numbers)
//   demand.evidence()                 the overturns and disputes it saw, newest last (at most 64)
//   previews.list(topic, {author})    the signed previews of a topic (fetches nothing)
//   previews.read(preview)            one preview's bytes (one bounded node)
//   builds.key(spec)                  a build's key (Chronolog's `buildKey`)
//   builds.find(at, key)              the program a build key names here: this device's own build,
//                                     else one enough trusted signers claimed alike (hex sha256)
//   builds.built(at, key, ref, fmt)   this device built `key` as `ref`: kept, and CLAIMED
//   builds.claims(at, key)            who claimed a build of `key`, trusted or not, earliest first:
//                                     `[{ signerHex, outputRoot, atMs }]` (at most 64)
//
// Chronolog's page client serves the same itself (`session.demand`, `session.attestation`, ...);
// demand-session.mjs asks the client first and these only when it lacks a call.
//
// A target is `{ topic }` and/or `{ domain }`, or `{ factId }`, short names; a build's `at` names
// a domain and a topic. Each method
// answers null where the Worker's session lacks the call, so the page stands in and says "unknown"
// or "unavailable" rather than guessing. All but one are local reads or local work, granted with
// read access: Verify re-runs steps on this device and folds again if one was wrong.
//
// `builds.built` is the one that writes: the session claims the build with this device's next
// attestations (when it attests on a public domain) and reports a claim it contradicts. So it is
// granted to the page's own documents only (admin access: the owner's own device, never an app
// frame or a peer), and only for a key this Worker computed from its spec, in that spec's format.

const EVIDENCE_KEPT = 64;

/** A target the session accepts: `{ topic }` and/or `{ domain }` with short string names, else null. */
function targetOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const key of ['topic', 'domain', 'factId']) {
    if (raw[key] === undefined || raw[key] === null) continue;
    if (typeof raw[key] !== 'string' || !raw[key] || raw[key].length > 200) return null;
    out[key] = raw[key];
  }
  return out;
}

const BUILD_FORMAT_PREFIX = 'chronolog-build/';
const HEX64 = /^[0-9a-f]{64}$/u;
const PROGRAM_REF = /^cas:sha256-[0-9a-f]{64}$/u;
const KEYS_KEPT = 4096;
const CLAIMS_KEPT = 64;
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A build spec Chronolog's `buildKey` takes (`{ format, source, profile, limits }`), else null. */
function buildSpecOf(raw) {
  if (!plainObject(raw) || typeof raw.format !== 'string' || !raw.format.startsWith(BUILD_FORMAT_PREFIX) || raw.format.length > 200) return null;
  if (typeof raw.source !== 'string' || !HEX64.test(raw.source) || !plainObject(raw.profile) || !plainObject(raw.limits)) return null;
  if (!Object.values(raw.limits).every(Number.isFinite)) return null;
  return { format: raw.format, source: raw.source, profile: raw.profile, limits: raw.limits };
}

/** Where a build is taken or claimed: both a domain and a topic. */
const buildAtOf = raw => {
  const at = targetOf(raw);
  return at && at.domain && at.topic ? { domain: at.domain, topic: at.topic } : null;
};

const failure = code => Object.assign(new Error(code), { code });
// Chronolog's own `buildKey`, loaded with the kernel the first time a page asks for a key
const kernelBuildKey = async () => (await import('@chronolog/peer-session/kernel')).buildKey;

const targetError = () => Object.assign(new Error('DEMAND_TARGET'), { code: 'DEMAND_TARGET' });
// Numbers only: a snapshot's `since` does not cross the port
const plainCosts = costs => (costs && typeof costs === 'object'
  ? Object.fromEntries(Object.entries(costs).filter(([, v]) => typeof v === 'number' || v === null)) : null);

/**
 * `{ methods, access }` for `serveLogApplication`'s extensions, over the Worker's `app`.
 * `buildKey` (tests) stands for Chronolog's, which is otherwise loaded on first use.
 */
export function demandExtensions(app, { buildKey = null } = {}) {
  const session = () => app?.session ?? null;
  let keyOf = buildKey ? Promise.resolve(buildKey) : null;
  // Keys this Worker computed, with their spec's format: the only builds a page may claim
  const keyed = new Map();
  const builds = new Map();
  const buildsAt = at => {
    const name = `${at.domain}\u0000${at.topic}`;
    if (!builds.has(name)) {
      const open = typeof app?.programBuilds === 'function' ? app.programBuilds(at)
        : typeof session()?.programBuilds === 'function' ? session().programBuilds(at) : null;
      if (open === null) return null;
      builds.set(name, Promise.resolve(open).catch(error => { builds.delete(name); throw error; }));
    }
    return builds.get(name);
  };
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
      if (target.factId !== undefined) {
        if (typeof session()?.factAttestation === 'function') return session().factAttestation(target.factId) ?? null;
        return null;
      }
      // The session takes a target; an older application takes a topic name
      if (typeof session()?.attestation === 'function') return session().attestation(target);
      if (typeof app?.attestation === 'function' && target.domain === undefined) return app.attestation(target.topic);
      return null;
    },
    'demand.checkProof': async (raw = null) => {
      const target = raw === null ? {} : targetOf(raw);
      if (target === null) throw targetError();
      if (typeof demand()?.checkProof === 'function') return demand().checkProof(target);
      if (typeof session()?.checkProofs === 'function') return session().checkProofs(target);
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
    'builds.key': async raw => {
      const spec = buildSpecOf(raw);
      if (!spec) throw failure('BUILD_SPEC_INVALID');
      keyOf ??= kernelBuildKey().catch(() => null);
      const fn = await keyOf;
      if (typeof fn !== 'function') return null;
      const key = fn(spec);
      keyed.delete(key);
      keyed.set(key, spec.format);
      if (keyed.size > KEYS_KEPT) keyed.delete(keyed.keys().next().value);
      return key;
    },
    'builds.find': async (raw, key) => {
      const at = buildAtOf(raw);
      if (!at) throw targetError();
      if (typeof key !== 'string' || !HEX64.test(key)) throw failure('BUILD_KEY_INVALID');
      const held = await buildsAt(at);
      return held ? held.find(key) ?? null : null;
    },
    'builds.claims': async (raw, key) => {
      const at = buildAtOf(raw);
      if (!at) throw targetError();
      if (typeof key !== 'string' || !HEX64.test(key)) throw failure('BUILD_KEY_INVALID');
      const held = await buildsAt(at);
      if (typeof held?.claims !== 'function') return null;
      const list = held.claims(key);
      return (Array.isArray(list) ? list : []).slice(0, CLAIMS_KEPT).filter(c => typeof c?.signerHex === 'string' && typeof c.outputRoot === 'string')
        .map(c => ({ signerHex: c.signerHex, outputRoot: c.outputRoot, atMs: Number.isFinite(c.atMs) ? c.atMs : null }));
    },
    // Writes a claim: the page's own documents only (access below), for a key computed here
    'builds.built': async (raw, key, programRef, format) => {
      const at = buildAtOf(raw);
      if (!at) throw targetError();
      if (typeof key !== 'string' || !keyed.has(key)) throw failure('BUILD_KEY_UNKNOWN');
      if (format !== keyed.get(key)) throw failure('BUILD_FORMAT_MISMATCH');
      if (typeof programRef !== 'string' || !PROGRAM_REF.test(programRef)) throw failure('BUILD_REF_INVALID');
      const held = await buildsAt(at);
      if (!held) return false;
      held.built(key, programRef, format);
      return true;
    },
  };
  const access = Object.fromEntries(Object.keys(methods).map(name => [name, 'read']));
  access['builds.built'] = 'admin';
  return { methods, access };
}
