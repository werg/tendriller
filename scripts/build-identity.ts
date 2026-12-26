// A host's public build identity (`/api/readiness` build: source commit and composition), and
// a check that an operation which replaces the Worker version without new code (a secret
// update) kept it.

export interface BuildIdentity {
  sourceCommit: string | null;
  compositionId: string | null;
  runtimeId: string | null;
}

interface ReadinessBuildResponse {
  build?: Partial<BuildIdentity> | null;
}

export interface ReadBuildIdentityOptions {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export interface ConfirmBuildIdentityOptions {
  fetch?: typeof globalThis.fetch;
  polls?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** The host's reported build: `{ sourceCommit, compositionId, runtimeId }` (null where it reports none). */
export async function readBuildIdentity(origin: string, { fetch: get = fetch, timeoutMs = 15_000 }: ReadBuildIdentityOptions = {}): Promise<BuildIdentity> {
  const response = await get(new URL('/api/readiness', origin), { signal: AbortSignal.timeout(timeoutMs), headers: { 'cache-control': 'no-cache' } });
  if (!response.ok) throw Error(`${origin}/api/readiness answered ${response.status}`);
  const { build } = (await response.json()) as ReadinessBuildResponse;
  return {
    sourceCommit: build?.sourceCommit ?? null,
    compositionId: build?.compositionId ?? null,
    runtimeId: build?.runtimeId ?? null,
  };
}

const same = (a: BuildIdentity, b: BuildIdentity): boolean =>
  a.sourceCommit === b.sourceCommit && a.compositionId === b.compositionId && a.runtimeId === b.runtimeId;

/**
 * Read the host's build `polls` times, `delayMs` apart, after an operation that must not change it
 * (`wrangler secret bulk` deploys a new version of the same code): every reading must equal
 * `before`. A version that dropped the build's identity shows within the polls once it is live.
 */
export async function confirmBuildIdentityKept(
  origin: string,
  before: BuildIdentity,
  { fetch: get = fetch, polls = 6, delayMs = 5_000, sleep = ms => new Promise(r => setTimeout(r, ms)) }: ConfirmBuildIdentityOptions = {},
): Promise<BuildIdentity> {
  for (let poll = 0; poll < polls; poll++) {
    if (poll > 0) await sleep(delayMs);
    const now = await readBuildIdentity(origin, { fetch: get });
    if (!same(before, now)) {
      throw Object.assign(
        Error(`${origin} reported build ${JSON.stringify(before)} before the update and ${JSON.stringify(now)} after it: the update replaced the Worker version without its build identity. Redeploy the build (scripts/deploy-config.ts, then wrangler deploy).`),
        { code: 'BUILD_IDENTITY_CHANGED', before, after: now },
      );
    }
  }
  return before;
}
