/**
 * One allow-list for the hostnames a page may be served from besides its own
 * `<id>.<PAGE_BASE_DOMAIN>` label: an entitled named subdomain or an entitled
 * active custom domain bound to exactly that page. It reads the same cached
 * rows the router uses (20 s revocation window, see `subdomains.ts` and
 * `custom-domains.ts`); the page Durable Object still authenticates every request.
 */
import type { Env } from './env';
import { cachedAccountEntitlements } from './billing/entitlements';
import { customDomainEntitled, lookupActiveCustomDomain, normalizeCustomHostname } from './custom-domains';
import { isSemanticPageSubdomain, lookupSubdomainLabel, subdomainPlanAllowed } from './subdomains';
import { pageHostForLabel, parsePageHostLabel } from './urls';

/** The canonical allowed hostname for page `tendrilId`, or null. */
export async function isAllowedPageHost(env: Env, rawHost: string | null | undefined, tendrilId: string): Promise<string | null> {
  if (!env.ACCOUNTS || !rawHost) return null;
  const host = rawHost.trim().toLowerCase();
  if (!host || host.includes('/') || host.includes(':')) return null;
  let parsed: URL;
  try { parsed = new URL(`https://${host}/`); } catch { return null; }
  const label = parsePageHostLabel(parsed, env);
  if (label) {
    const row = await lookupSubdomainLabel(env, label);
    if (!row || row.tendril_id !== tendrilId) return null;
    if (isSemanticPageSubdomain(row.subdomain, row.tendril_id)) return pageHostForLabel(env, label);
    const ent = await cachedAccountEntitlements(env, row.account_id).catch(() => null);
    return ent && subdomainPlanAllowed(ent) ? pageHostForLabel(env, label) : null;
  }
  const custom = normalizeCustomHostname(host, env);
  if (!custom) return null;
  const row = await lookupActiveCustomDomain(env, custom);
  if (!row || row.tendril_id !== tendrilId) return null;
  return customDomainEntitled(await cachedAccountEntitlements(env, row.account_id).catch(() => null)) ? custom : null;
}
