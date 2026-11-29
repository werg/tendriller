// Pinned-publication grants: one page-object authorization per visit instead of one per file.
//
// A first visit fetches its publication's immutable files (~80 for a starter page) in parallel,
// and each used to wait for its own page-object check (~50 ms on top of the request). The page
// object now answers one `claim/publication-files` check with the version's whole file map for
// that principal (the same sign-in, policy and asset-lane rules, charged once); this isolate keeps
// it for GRANT_TTL_MS, long enough for one visit's burst of file requests (about 1–3 s), and
// resolves the visit's other files locally (`resolvePinnedFile`).
// Concurrent requests share the one check in flight. Only granted answers are kept: a refusal goes
// to the request that asked, and requests that were waiting check on their own. Keys hash
// everything the page object authenticates (page, link key, bare host, the Cookie header) plus
// the version, so a grant never answers for a different principal.
//
// Trade-off: a revocation (sign-out, removal, page disabled, release withdrawn) reaches the
// immutable files of a version this isolate granted in the last GRANT_TTL_MS only when the grant
// expires. Documents, data, sync and every other path are still checked on each request.
import type { PinnedGrant } from "./files";
import { sha256Hex } from "./ids";

export const GRANT_TTL_MS = 5_000;
/** The grants' clock (tests move it). */
export const grantClock = { now: () => Date.now() };
const MAX_GRANTS = 512;

type Loaded = { grant: PinnedGrant | null } | { response: Response };
const kept = new Map<string, { until: number; grant: PinnedGrant | null }>();
const loading = new Map<string, Promise<Loaded>>();

export function pinnedGrantKey(input: { id: string; key: string; bare?: boolean; cookie: string; version: number }): Promise<string> {
  return sha256Hex([input.id, input.key, input.bare ? "bare" : "", input.version, input.cookie].join("\n"));
}

/**
 * The grant for `key`: kept, joined while another request loads it, or loaded with `load`.
 * `{ grant }` (null: check per file), `{ response }` (this request's refusal to return), or
 * `undefined` when a shared load was refused (check this request on its own).
 */
export async function pinnedGrant(key: string, load: () => Promise<Loaded>, now = grantClock.now()):
  Promise<{ grant: PinnedGrant | null } | { response: Response } | undefined> {
  const hit = kept.get(key);
  if (hit && hit.until > now) return { grant: hit.grant };
  if (hit) kept.delete(key);
  const shared = loading.get(key);
  if (shared) {
    const result = await shared.catch(() => null);
    return result && "grant" in result ? result : undefined;
  }
  const started = load();
  loading.set(key, started);
  try {
    const result = await started;
    if ("grant" in result) remember(key, result.grant, now);
    return result;
  } finally { loading.delete(key); }
}

function remember(key: string, grant: PinnedGrant | null, now: number): void {
  if (kept.size >= MAX_GRANTS) {
    for (const [name, entry] of kept) if (entry.until <= now) kept.delete(name);
    while (kept.size >= MAX_GRANTS) kept.delete(kept.keys().next().value!);
  }
  kept.set(key, { until: now + GRANT_TTL_MS, grant });
}

/** Tests: forget every kept grant. */
export function clearPinnedGrants(): void { kept.clear(); loading.clear(); }
