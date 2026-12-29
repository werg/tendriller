// Pinned-publication grants: one page-object authorization per visit instead of one per file.
//
// A first visit fetches its publication's immutable files (~80 for a starter page) in parallel,
// and each used to wait for its own page-object check (~50 ms on top of the request). The page
// object now answers one `claim/publication-files` check with the version's whole file map for
// that principal (the same sign-in, policy and asset-lane rules, charged once); this isolate keeps
// it for GRANT_TTL_MS (PUBLIC_GRANT_TTL_MS for open-reader visitor grants), and
// resolves the visit's other files locally (`resolvePinnedFile`).
// Only settled values are shared, never a check in flight: a Worker promise belongs to the request
// whose I/O settles it, and a request that awaited another's load would continue in that request's
// context, so its own R2 and cache reads fail ("Cannot perform I/O on behalf of a different
// request"; see isolate-cache.ts). A visit's concurrent first files each check (in parallel; the
// page object answers them one after another); every later file of the visit uses the kept grant,
// which the data center's other isolates read too (colo-cache.ts). Only granted answers
// are kept: a refusal goes to the request that asked. Keys hash
// everything the page object authenticates (page, link key, bare host, the Cookie header) plus
// the version, so a grant never answers for a different principal.
//
// Trade-off: a revocation (sign-out, removal, page disabled, release withdrawn) reaches the
// immutable files of a version this data center recently granted only when the grant
// expires. Documents, data, sync and every other path are still checked on each request.
import { coloRead, coloWrite } from "./colo-cache";
import type { Env } from "./env";
import type { PinnedGrant } from "./files";
import { sha256Hex } from "./ids";

export const PUBLIC_GRANT_TTL_MS = 60_000;
export const GRANT_TTL_MS = 5_000;
/** The grants' clock (tests move it). */
export const grantClock = { now: () => Date.now() };
const MAX_GRANTS = 512;

type Loaded = { grant: PinnedGrant | null; publicRead?: boolean } | { response: Response };
const kept = new Map<string, { until: number; grant: PinnedGrant | null }>();
/** Forget what this isolate keeps (tests: what another isolate of the data center sees). */
export const forgetIsolateGrants = () => kept.clear();

export function pinnedGrantKey(input: { id: string; key: string; bare?: boolean; cookie: string; version: number }): Promise<string> {
  return sha256Hex([input.id, input.key, input.bare ? "bare" : "", input.version, input.cookie].join("\n"));
}

/**
 * The grant for `key`: kept, or loaded by this request with `load`. `{ grant }` (null: check per
 * file) or `{ response }` (this request's refusal to return).
 */
export async function pinnedGrant(env: Env, key: string, load: () => Promise<Loaded>, now = grantClock.now()): Promise<Loaded> {
  const hit = kept.get(key);
  if (hit && hit.until > now) return { grant: hit.grant };
  if (hit) kept.delete(key);
  const shared = await coloRead<PinnedGrant | null>(env, `grant:${key}`, now);
  if (shared) {
    remember(key, shared.value, now, shared.until - now);
    return { grant: shared.value };
  }
  const result = await load();
  if ("grant" in result) {
    const ttl = result.publicRead ? PUBLIC_GRANT_TTL_MS : GRANT_TTL_MS;
    remember(key, result.grant, now, ttl);
    await coloWrite(env, `grant:${key}`, result.grant, now, now + ttl);
  }
  return result;
}

function remember(key: string, grant: PinnedGrant | null, now: number, ttl: number): void {
  if (kept.size >= MAX_GRANTS) {
    for (const [name, entry] of kept) if (entry.until <= now) kept.delete(name);
    while (kept.size >= MAX_GRANTS) kept.delete(kept.keys().next().value!);
  }
  kept.set(key, { until: now + ttl, grant });
}
