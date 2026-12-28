// The page Worker's one bridge to Chronolog's demand, trust and previews: `app.demand`,
// `app.attestation()`, `app.costs()`, the session's `derivationEvidence` and `app.previews`, as
// methods the page calls (demand-session.ts, previews.ts):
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
// demand-session.ts asks the client first and these only when it lacks a call.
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

import type { DemandLease, DemandTarget, LogApplicationSession, LogSession, PreviewAttachment } from '@chronolog/peer-session';
import type { BuildKey, ProgramBuilds } from './builds-session.ts';

export type { BuildKey, DemandTarget, ProgramBuilds };
export type BuildSpec = Parameters<BuildKey>[0];

/**
 * The Worker's `app`; an older one lacks some of these.
 */
export interface WorkerApp {
  session?: Partial<LogSession> | null;
  previews?: LogApplicationSession['previews'];
  demand?: LogApplicationSession['demand'];
  programBuilds?: (at: { domain: string; topic: string }) => ProgramBuilds | Promise<ProgramBuilds>;
  attestation?: (topic?: string) => unknown;
  costs?: () => unknown;
  derivationEvidence?: unknown;
}

export interface BuildAt {
  domain: string;
  topic: string;
}

export interface DemandExtensionsOptions {
  buildKey?: BuildKey | null;
}

const EVIDENCE_KEPT = 64;

/** A target the session accepts: `{ topic }` and/or `{ domain }` with short string names, else null. */
function targetOf(raw: unknown): DemandTarget | null {
  if (!raw || typeof raw !== 'object') return null;
  const given = raw as Record<string, unknown>;
  const out: { topic?: string; domain?: string; factId?: string } = {};
  for (const key of ['topic', 'domain', 'factId'] as const) {
    const value = given[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || !value || value.length > 200) return null;
    out[key] = value;
  }
  return out;
}

const BUILD_FORMAT_PREFIX = 'chronolog-build/';
const HEX64 = /^[0-9a-f]{64}$/u;
const PROGRAM_REF = /^cas:sha256-[0-9a-f]{64}$/u;
const KEYS_KEPT = 4096;
const CLAIMS_KEPT = 64;
const plainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * A build spec Chronolog's `buildKey` takes (`{ format, source, profile, limits }`), else null.
 */
function buildSpecOf(raw: unknown): BuildSpec | null {
  if (!plainObject(raw) || typeof raw.format !== 'string' || !raw.format.startsWith(BUILD_FORMAT_PREFIX) || raw.format.length > 200) return null;
  if (typeof raw.source !== 'string' || !HEX64.test(raw.source) || !plainObject(raw.profile) || !plainObject(raw.limits)) return null;
  if (!Object.values(raw.limits).every(Number.isFinite)) return null;
  return {
    format: raw.format,
    source: raw.source,
    profile: raw.profile as BuildSpec['profile'],
    limits: raw.limits as BuildSpec['limits'],
  };
}

/** Where a build is taken or claimed: both a domain and a topic. */
const buildAtOf = (raw: unknown): BuildAt | null => {
  const at = targetOf(raw);
  return at && at.domain && at.topic ? { domain: at.domain, topic: at.topic } : null;
};

const failure = (code: string) => Object.assign(new Error(code), { code });
// Chronolog's own `buildKey`, loaded with the kernel the first time a page asks for a key
const kernelBuildKey = async () => (await import('@chronolog/peer-session/kernel')).buildKey;

const targetError = () => Object.assign(new Error('DEMAND_TARGET'), { code: 'DEMAND_TARGET' });
// Numbers only: a snapshot's `since` does not cross the port
const plainCosts = (costs: unknown): Record<string, number | null> | null => (costs && typeof costs === 'object'
  ? Object.fromEntries(Object.entries(costs).filter((entry): entry is [string, number | null] => typeof entry[1] === 'number' || entry[1] === null))
  : null);

/**
 * `{ methods, access }` for `serveLogApplication`'s extensions, over the Worker's `app`.
 * `buildKey` (tests) stands for Chronolog's, which is otherwise loaded on first use.
 */
export function demandExtensions(app: WorkerApp | null | undefined, { buildKey = null }: DemandExtensionsOptions = {}) {
  const session = () => app?.session ?? null;
  let keyOf: Promise<BuildKey | null> | null = buildKey ? Promise.resolve(buildKey) : null;
  // Keys this Worker computed, with their spec's format: the only builds a page may claim
  const keyed = new Map<string, string>();
  const builds = new Map<string, Promise<ProgramBuilds>>();
  const buildsAt = (at: BuildAt): Promise<ProgramBuilds> | null => {
    const name = `${at.domain}\u0000${at.topic}`;
    const existing = builds.get(name);
    if (existing) return existing;
    const current = session();
    const open = typeof app?.programBuilds === 'function' ? app.programBuilds(at)
      : typeof current?.programBuilds === 'function' ? current.programBuilds(at.topic) : null;
    if (open === null) return null;
    const next = Promise.resolve(open).catch(error => { builds.delete(name); throw error; });
    builds.set(name, next);
    return next;
  };
  const demand = () => app?.demand ?? session()?.demand ?? null;
  const leases = new Map<string, DemandLease>();
  let next = 0;
  const lease = (id: string): DemandLease => {
    const held = leases.get(id);
    if (!held) throw Object.assign(new Error('DEMAND_LEASE_UNKNOWN'), { code: 'DEMAND_LEASE_UNKNOWN' });
    return held;
  };
  const methods = {
    'previews.list': (topic: unknown, options: { author?: unknown } | null = {}) =>
      typeof app?.previews?.list === 'function' ? app.previews.list(String(topic), options?.author ? { author: String(options.author) } : {}).map(p => ({ ...p })) : [],
    'previews.read': (preview: PreviewAttachment) => (typeof app?.previews?.read === 'function' ? app.previews.read(preview) : null),
    'demand.observe': (raw: unknown) => {
      const target = targetOf(raw);
      if (!target || !Object.keys(target).length) throw targetError();
      const held = demand();
      if (typeof held?.observe !== 'function') return null;
      const id = 'lease-' + (++next);
      leases.set(id, held.observe(target));
      return id;
    },
    'demand.act': async (id: string) => { await lease(id).act(); return true; },
    'demand.calm': (id: string) => { lease(id).observe(); return true; },
    'demand.release': (id: string) => { leases.get(id)?.release(); leases.delete(id); return true; },
    // The user's explicit check; no target: the whole log
    'demand.verify': async (raw: unknown = null) => {
      const target = raw === null ? {} : targetOf(raw);
      if (target === null) throw targetError();
      const held = demand();
      if (typeof held?.verify === 'function') return held.verify(target);
      const current = session();
      if (typeof current?.verify === 'function') return current.verify(target);
      return null;
    },
    'demand.attestation': (raw: unknown = null) => {
      const target = raw === null ? {} : targetOf(raw);
      if (target === null) throw targetError();
      const current = session();
      if (target.factId !== undefined) {
        if (typeof current?.factAttestation === 'function') return current.factAttestation(target.factId) ?? null;
        return null;
      }
      // The session takes a target; an older application takes a topic name
      if (typeof current?.attestation === 'function') return current.attestation(target);
      if (typeof app?.attestation === 'function' && target.domain === undefined) return app.attestation(target.topic);
      return null;
    },
    'demand.checkProof': async (raw: unknown = null) => {
      const target = raw === null ? {} : targetOf(raw);
      if (target === null) throw targetError();
      const held = demand();
      if (typeof held?.checkProof === 'function') return held.checkProof(target);
      const current = session();
      if (typeof current?.checkProofs === 'function') return current.checkProofs(target);
      return null;
    },
    'demand.costs': () => {
      if (typeof app?.costs === 'function') return plainCosts(app.costs());
      const current = session();
      if (typeof current?.costs === 'function') return plainCosts(current.costs());
      return null;
    },
    'demand.evidence': () => {
      const list = session()?.derivationEvidence ?? app?.derivationEvidence;
      return Array.isArray(list) ? list.slice(-EVIDENCE_KEPT) : null;
    },
    'builds.key': async (raw: unknown) => {
      const spec = buildSpecOf(raw);
      if (!spec) throw failure('BUILD_SPEC_INVALID');
      keyOf ??= kernelBuildKey().catch(() => null);
      const fn = await keyOf;
      if (typeof fn !== 'function') return null;
      const key = fn(spec);
      keyed.delete(key);
      keyed.set(key, spec.format);
      if (keyed.size > KEYS_KEPT) {
        const oldest = keyed.keys().next().value;
        if (oldest !== undefined) keyed.delete(oldest);
      }
      return key;
    },
    'builds.find': async (raw: unknown, key: unknown) => {
      const at = buildAtOf(raw);
      if (!at) throw targetError();
      if (typeof key !== 'string' || !HEX64.test(key)) throw failure('BUILD_KEY_INVALID');
      const held = await buildsAt(at);
      return held ? held.find(key) ?? null : null;
    },
    'builds.claims': async (raw: unknown, key: unknown) => {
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
    'builds.built': async (raw: unknown, key: unknown, programRef: unknown, format: unknown) => {
      const at = buildAtOf(raw);
      if (!at) throw targetError();
      if (typeof key !== 'string' || !keyed.has(key)) throw failure('BUILD_KEY_UNKNOWN');
      if (format !== keyed.get(key)) throw failure('BUILD_FORMAT_MISMATCH');
      if (typeof programRef !== 'string' || !PROGRAM_REF.test(programRef)) throw failure('BUILD_REF_INVALID');
      const held = await buildsAt(at);
      if (!held) return false;
      held.built(key, programRef, format as string);
      return true;
    },
  };
  const access: Record<string, 'read' | 'admin'> = Object.fromEntries(Object.keys(methods).map(name => [name, 'read' as const]));
  access['builds.built'] = 'admin';
  return { methods, access };
}
