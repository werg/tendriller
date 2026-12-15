// A host's public build identity (`/api/readiness` build: source commit and composition), and
// a check that an operation which replaces the Worker version without new code (a secret
// update) kept it.

/** The host's reported build: `{ sourceCommit, compositionId, runtimeId }` (null where it reports none). */
export async function readBuildIdentity(origin, { fetch: get = fetch, timeoutMs = 15_000 } = {}) {
  const response = await get(new URL('/api/readiness', origin), { signal: AbortSignal.timeout(timeoutMs), headers: { 'cache-control': 'no-cache' } });
  if (!response.ok) throw Error(`${origin}/api/readiness answered ${response.status}`);
  const { build } = await response.json();
  return { sourceCommit: build?.sourceCommit ?? null, compositionId: build?.compositionId ?? null, runtimeId: build?.runtimeId ?? null };
}

const same = (a, b) => a.sourceCommit === b.sourceCommit && a.compositionId === b.compositionId && a.runtimeId === b.runtimeId;

/**
 * Read the host's build `polls` times, `delayMs` apart, after an operation that must not change it
 * (`wrangler secret bulk` deploys a new version of the same code): every reading must equal
 * `before`. A version that dropped the build's identity shows within the polls once it is live.
 */
export async function confirmBuildIdentityKept(origin, before, { fetch: get = fetch, polls = 6, delayMs = 5_000, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  for (let poll = 0; poll < polls; poll++) {
    if (poll > 0) await sleep(delayMs);
    const now = await readBuildIdentity(origin, { fetch: get });
    if (!same(before, now)) throw Object.assign(Error(`${origin} reported build ${JSON.stringify(before)} before the update and ${JSON.stringify(now)} after it: the update replaced the Worker version without its build identity. Redeploy the build (scripts/deploy-config.mjs, then wrangler deploy).`), { code: 'BUILD_IDENTITY_CHANGED', before, after: now });
  }
  return before;
}
