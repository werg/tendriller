// Builds a page takes instead of compiling, and claims when it compiled them itself, as Chronolog's
// session states them (`session.programBuilds({ domain, topic })`, keyed by `buildKey(spec)`):
//
//   builds.key(spec)                   the build's key: `{ format, source, profile, limits }`
//   builds.find(key)                   the program it names (hex sha256): this device's own build,
//                                      else one enough trusted signers claimed alike; null if none
//                                      may be taken (none, claims that disagree, or the verify
//                                      policy picked this build to compile again)
//   builds.built(key, ref, format)     this device built `key` as `ref` (`cas:sha256-<hex>`)
//   builds.claims(key)                 who claimed a build of `key`, earliest first: `[{ signerHex,
//                                      outputRoot, atMs }]`; null where the session cannot say
//
// `built` writes: the session keeps the build, reports a claim it contradicts, and claims it with
// this device's next attestations when the device attests on a public domain. A page's Worker
// grants it to the page's own documents only, and only for a key it computed (demand-worker.mjs).
//
// A session in this thread is used as is. A page's session lives in its Worker (`builds.*`). Where
// neither has builds, the stand-in takes and claims nothing: `key` is null, `find` null, `built`
// false, `claims` null, so a caller shows no claim rather than guessing.
import { workerLacks } from './demand-session.mjs';

/** @typedef {typeof import('@chronolog/peer-session/kernel').buildKey} BuildKey */
/** @typedef {ReturnType<BuildKey>} Key */
/** @typedef {Awaited<ReturnType<import('@chronolog/peer-session').LogSession['programBuilds']>>} ProgramBuilds */
/** @typedef {ReturnType<ProgramBuilds['claims']>[number]} BuildClaim */
/**
 * The builds of one `{ domain, topic }`: `native` says whose they are (`false`: there are none).
 * @typedef {object} Builds
 * @property {boolean | 'worker'} native
 * @property {(spec: Parameters<BuildKey>[0]) => Promise<Key | null>} key
 * @property {(key: Key | null | undefined) => Promise<string | null>} find
 * @property {(key: Key | null | undefined, ref: string, format: string) => Promise<boolean>} built
 * @property {(key: Key | null | undefined) => Promise<readonly BuildClaim[] | null>} claims
 */
/** @typedef {{ programBuilds: (at: { domain: string, topic: string }) => ProgramBuilds | Promise<ProgramBuilds> }} BuildsOwner */
/**
 * A session in this thread, or a page's attachment to one in its Worker.
 * @typedef {{ programBuilds?: unknown, session?: { programBuilds?: unknown } | null, extensions?: { call: (method: string, args?: readonly unknown[]) => Promise<unknown> } | null }} BuildsSession
 */

/** @type {Builds} */
const standIn = Object.freeze({ native: false, key: async () => null, find: async () => null, built: async () => false, claims: async () => null });

/**
 * The builds of `at` (`{ domain, topic }`) in `session`: its own (`programBuilds`), else its page
 * Worker's, else the stand-in. `buildKey` stands for Chronolog's (tests); a session in this thread
 * otherwise loads it with the kernel on first use.
 * @param {BuildsSession | null | undefined} session
 * @param {{ domain?: string, topic?: string } | null | undefined} at
 * @param {{ buildKey?: BuildKey | null }} [options]
 * @returns {Builds}
 */
export function sessionBuilds(session, at, { buildKey = null } = {}) {
  const where = { domain: String(at?.domain ?? ''), topic: String(at?.topic ?? '') };
  const own = /** @type {BuildsOwner | null} */ (typeof session?.programBuilds === 'function' ? session
    : typeof session?.session?.programBuilds === 'function' ? session.session : null);
  if (own) {
    /** @type {Promise<ProgramBuilds> | null} */
    let held = null;
    const builds = () => (held ??= Promise.resolve(own.programBuilds(where)).catch(error => { held = null; throw error; }));
    /** @type {Promise<BuildKey | null> | null} */
    let keyOf = buildKey ? Promise.resolve(buildKey) : null;
    return Object.freeze({
      native: true,
      /** @param {Parameters<BuildKey>[0]} spec */
      async key(spec) {
        keyOf ??= /** @type {Promise<BuildKey | null>} */ (import('@chronolog/peer-session/kernel').then(kernel => kernel.buildKey, () => null));
        const fn = await keyOf;
        return typeof fn === 'function' ? fn(spec) : null;
      },
      /** @param {Key | null | undefined} key */
      find: async key => (key ? (await builds()).find(key) ?? null : null),
      /** @param {Key | null | undefined} key @param {string} ref @param {string} format */
      async built(key, ref, format) {
        if (!key) return false;
        (await builds()).built(key, ref, format);
        return true;
      },
      /** @param {Key | null | undefined} key */
      async claims(key) {
        if (!key) return null;
        const held = await builds();
        return typeof held.claims === 'function' ? [...held.claims(key)] : null;
      },
    });
  }
  const extensions = session?.extensions;
  if (typeof extensions?.call !== 'function') return standIn;
  // A method the Worker lacks or refuses this document (`built` on a port without admin access)
  // answers as the stand-in from then on; any other error is the caller's to see
  /** @type {Set<string>} */
  const lacking = new Set();
  /**
   * @template T
   * @param {string} method
   * @param {unknown[]} args
   * @param {() => T} fallback
   * @returns {Promise<T>}
   */
  const ask = (method, args, fallback) => (lacking.has(method) ? Promise.resolve(fallback())
    : Promise.resolve().then(() => extensions.call(method, args)).then(
      value => /** @type {T | null | undefined} */ (value) ?? fallback(),
      error => { if (!workerLacks(error)) throw error; lacking.add(method); return fallback(); }));
  return Object.freeze({
    native: 'worker',
    key: (/** @type {Parameters<BuildKey>[0]} */ spec) => ask('builds.key', [spec], () => /** @type {Key | null} */ (null)),
    find: (/** @type {Key | null | undefined} */ key) => (key ? ask('builds.find', [where, key], () => /** @type {string | null} */ (null)) : Promise.resolve(null)),
    built: (/** @type {Key | null | undefined} */ key, /** @type {string} */ ref, /** @type {string} */ format) => (key ? ask('builds.built', [where, key, ref, format], () => false) : Promise.resolve(false)),
    claims: (/** @type {Key | null | undefined} */ key) => (key ? ask('builds.claims', [where, key], () => /** @type {BuildClaim[] | null} */ (null)) : Promise.resolve(null)),
  });
}
