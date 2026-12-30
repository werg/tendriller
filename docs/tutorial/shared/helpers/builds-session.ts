// Builds a page takes instead of compiling, and claims when it compiled them itself, as Chronolog's
// session states them (`session.programBuilds(topic)`, keyed by `buildKey(spec)`):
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
// this device's next attestations when the device attests in public. A page's Worker
// grants it to the page's own documents only, and only for a key it computed (demand-worker.mjs).
//
// A session in this thread is used as is. A page's session lives in its Worker (`builds.*`). Where
// neither has builds, the stand-in takes and claims nothing: `key` is null, `find` null, `built`
// false, `claims` null, so a caller shows no claim rather than guessing.
import type { LogSession } from '@chronolog/peer-session';
import type { buildKey as BuildKeyFn } from '@chronolog/peer-session/kernel';

const workerRefused = (error: unknown): boolean => {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return /LOG_OWNER_METHOD_REFUSED|ENDPOINT_METHOD_UNKNOWN|not available here|unknown method/iu.test(`${code ?? ''} ${message ?? ''}`);
};

export type BuildKey = typeof BuildKeyFn;
export type Key = ReturnType<BuildKey>;
export type ProgramBuilds = Awaited<ReturnType<LogSession['programBuilds']>>;
export type BuildClaim = ReturnType<ProgramBuilds['claims']>[number];

/**
 * The builds of one `{ topic }`: `native` says whose they are (`false`: there are none).
 */
export interface Builds {
  readonly native: boolean | 'worker';
  key(spec: Parameters<BuildKey>[0]): Promise<Key | null>;
  find(key: Key | null | undefined): Promise<string | null>;
  built(key: Key | null | undefined, ref: string, format: string): Promise<boolean>;
  claims(key: Key | null | undefined): Promise<readonly BuildClaim[] | null>;
}

export interface BuildsOwner {
  programBuilds(topic: string): ProgramBuilds | Promise<ProgramBuilds>;
}

/**
 * A session in this thread, or a page's attachment to one in its Worker.
 */
export interface BuildsSession {
  programBuilds?: unknown;
  session?: { programBuilds?: unknown } | null;
  extensions?: { call(method: string, args?: readonly unknown[]): Promise<unknown> } | null;
}

const standIn: Builds = Object.freeze({
  native: false,
  key: async () => null,
  find: async () => null,
  built: async () => false,
  claims: async () => null,
});

/**
 * The builds of `at` (`{ topic }`) in `session`: its own (`programBuilds`), else its page
 * Worker's, else the stand-in. `buildKey` stands for Chronolog's (tests); a session in this thread
 * otherwise loads it with the kernel on first use.
 */
export function sessionBuilds(
  session: BuildsSession | null | undefined,
  at: { topic?: string } | null | undefined,
  { buildKey = null }: { buildKey?: BuildKey | null } = {},
): Builds {
  const where = { topic: String(at?.topic ?? '') };
  const own = (typeof session?.programBuilds === 'function' ? session
    : typeof session?.session?.programBuilds === 'function' ? session.session : null) as BuildsOwner | null;
  if (own) {
    let held: Promise<ProgramBuilds> | null = null;
    const builds = (): Promise<ProgramBuilds> => (held ??= Promise.resolve(own.programBuilds(where.topic)).catch((error: unknown) => { held = null; throw error; }));
    let keyOf: Promise<BuildKey | null> | null = buildKey ? Promise.resolve(buildKey) : null;
    return Object.freeze({
      native: true,
      async key(spec: Parameters<BuildKey>[0]): Promise<Key | null> {
        keyOf ??= import('@chronolog/peer-session/kernel').then((kernel) => kernel.buildKey, () => null);
        const fn = await keyOf;
        return typeof fn === 'function' ? fn(spec) : null;
      },
      find: async (key: Key | null | undefined): Promise<string | null> => (key ? (await builds()).find(key) ?? null : null),
      async built(key: Key | null | undefined, ref: string, format: string): Promise<boolean> {
        if (!key) return false;
        (await builds()).built(key, ref, format);
        return true;
      },
      async claims(key: Key | null | undefined): Promise<readonly BuildClaim[] | null> {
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
  const lacking = new Set<string>();
  const ask = <T>(method: string, args: unknown[], fallback: () => T): Promise<T> => (
    lacking.has(method)
      ? Promise.resolve(fallback())
      : Promise.resolve().then(() => extensions.call(method, args)).then(
        (value) => (value as T | null | undefined) ?? fallback(),
        (error: unknown) => {
          if (!workerRefused(error)) throw error;
          lacking.add(method);
          return fallback();
        },
      )
  );
  return Object.freeze({
    native: 'worker' as const,
    key: (spec: Parameters<BuildKey>[0]): Promise<Key | null> => ask<Key | null>('builds.key', [spec], () => null),
    find: (key: Key | null | undefined): Promise<string | null> => (key ? ask<string | null>('builds.find', [where, key], () => null) : Promise.resolve(null)),
    built: (key: Key | null | undefined, ref: string, format: string): Promise<boolean> => (key ? ask<boolean>('builds.built', [where, key, ref, format], () => false) : Promise.resolve(false)),
    claims: (key: Key | null | undefined): Promise<readonly BuildClaim[] | null> => (key ? ask<BuildClaim[] | null>('builds.claims', [where, key], () => null) : Promise.resolve(null)),
  });
}
