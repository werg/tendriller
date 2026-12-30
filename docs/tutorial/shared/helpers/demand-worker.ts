// The page Worker's bridge for program builds (`builds.*`), which `LogApplicationClient` does
// not yet expose over the port (builds-session.ts):
//
//   builds.key(spec)                  a build's key (Chronolog's `buildKey`)
//   builds.find(at, key)              the program a build key names here: this device's own build,
//                                     else one enough trusted signers claimed alike (hex sha256)
//   builds.built(at, key, ref, fmt)   this device built `key` as `ref`: kept, and CLAIMED
//   builds.claims(at, key)            who claimed a build of `key`, trusted or not, earliest first:
//                                     `[{ signerHex, outputRoot, atMs }]` (at most 64)
//
// `builds.built` is the one that writes: the session claims the build with this device's next
// attestations (when it attests in public) and reports a claim it contradicts. So it is
// granted to the page's own documents only (admin access: the owner's own device, never an app
// frame or a peer), and only for a key this Worker computed from its spec, in that spec's format.

import type { DemandTarget, LogSession } from '@chronolog/peer-session';
import type { BuildKey, ProgramBuilds } from './builds-session.ts';

export type { BuildKey, DemandTarget, ProgramBuilds };
export type BuildSpec = Parameters<BuildKey>[0];

export interface WorkerApp {
  session?: Partial<LogSession> | null;
  programBuilds?: (topic: string) => ProgramBuilds | Promise<ProgramBuilds>;
}

export interface DemandExtensionsOptions {
  buildKey?: BuildKey | null;
}

const BUILD_FORMAT_PREFIX = 'chronolog-build/';
const HEX64 = /^[0-9a-f]{64}$/u;
const PROGRAM_REF = /^cas:sha256-[0-9a-f]{64}$/u;
const KEYS_KEPT = 4096;
const CLAIMS_KEPT = 64;
const plainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A build spec Chronolog's `buildKey` takes (`{ format, source, profile, limits }`), else null. */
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

/** The topic that a build is taken or claimed for. */
function buildTopicOf(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const topic = (raw as { topic?: unknown }).topic;
  return typeof topic === 'string' && topic.length > 0 && topic.length <= 200 ? topic : null;
}

const failure = (code: string) => Object.assign(new Error(code), { code });
const targetError = () => failure('DEMAND_TARGET');
// Chronolog's own `buildKey`, loaded with the kernel the first time a page asks for a key
const kernelBuildKey = async () => (await import('@chronolog/peer-session/kernel')).buildKey;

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
  const buildsFor = (topic: string): Promise<ProgramBuilds> | null => {
    const existing = builds.get(topic);
    if (existing) return existing;
    const current = session();
    const open = typeof app?.programBuilds === 'function' ? app.programBuilds(topic)
      : typeof current?.programBuilds === 'function' ? current.programBuilds(topic) : null;
    if (open === null) return null;
    const next = Promise.resolve(open).catch(error => { builds.delete(topic); throw error; });
    builds.set(topic, next);
    return next;
  };
  const methods = {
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
      const topic = buildTopicOf(raw);
      if (topic === null) throw targetError();
      if (typeof key !== 'string' || !HEX64.test(key)) throw failure('BUILD_KEY_INVALID');
      const held = await buildsFor(topic);
      return held ? held.find(key) ?? null : null;
    },
    'builds.claims': async (raw: unknown, key: unknown) => {
      const topic = buildTopicOf(raw);
      if (topic === null) throw targetError();
      if (typeof key !== 'string' || !HEX64.test(key)) throw failure('BUILD_KEY_INVALID');
      const held = await buildsFor(topic);
      if (typeof held?.claims !== 'function') return null;
      const list = held.claims(key);
      return (Array.isArray(list) ? list : []).slice(0, CLAIMS_KEPT).filter(c => typeof c?.signerHex === 'string' && typeof c.outputRoot === 'string')
        .map(c => ({ signerHex: c.signerHex, outputRoot: c.outputRoot, atMs: Number.isFinite(c.atMs) ? c.atMs : null }));
    },
    // Writes a claim: the page's own documents only (access below), for a key computed here
    'builds.built': async (raw: unknown, key: unknown, programRef: unknown, format: unknown) => {
      const topic = buildTopicOf(raw);
      if (topic === null) throw targetError();
      if (typeof key !== 'string' || !keyed.has(key)) throw failure('BUILD_KEY_UNKNOWN');
      if (format !== keyed.get(key)) throw failure('BUILD_FORMAT_MISMATCH');
      if (typeof programRef !== 'string' || !PROGRAM_REF.test(programRef)) throw failure('BUILD_REF_INVALID');
      const held = await buildsFor(topic);
      if (!held) return false;
      held.built(key, programRef, format as string);
      return true;
    },
  };
  const access: Record<string, 'read' | 'admin'> = Object.fromEntries(Object.keys(methods).map(name => [name, 'read' as const]));
  access['builds.built'] = 'admin';
  return { methods, access };
}
