/**
 * Canonical Personal and Organization Home Tendril pointers.
 *
 * The host stores ONLY a lightweight pointer (`scope_kind`, `scope_id` -> `tendril_id`).
 * All actual template library files (`chronolog/source`), encrypted page folders/bookmarks,
 * org portals, and per-page Home Keyring seeds live end-to-end encrypted inside the Home Tendril.
 */
import type { Env } from './env';
import { HttpError } from './http';
import { TENDRIL_ID_RE } from './ids';
import { pageOriginForLabel } from './urls';

const ORG_SCOPE_RE = /^(?:github:org:[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?|github:team:[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}|google:hd:[a-z0-9][a-z0-9.-]{1,120})$/u;

export interface HomeTendrilEntry {
  id: string;
  name: string | null;
  subdomain: string | null;
  bare_url: string;
  updated_at: number;
}

export interface OrgHomeTendrilEntry extends HomeTendrilEntry {
  scope: string;
  display_name: string;
}

export interface AccountHomes {
  account: HomeTendrilEntry | null;
  orgs: OrgHomeTendrilEntry[];
}

function bareUrlFor(env: Env, id: string, subdomain: string | null): string {
  return `${pageOriginForLabel(env, subdomain || id)}/`;
}

/** Normalize an org identifier (`github:org:acme`, `google:hd:acme.com`, or short `acme` matched against verified groups). */
export async function resolveOrgScope(env: Env, accountId: string, rawOrg: string): Promise<{ scope: string; displayName: string }> {
  const trimmed = rawOrg.trim().toLowerCase();
  if (!trimmed) throw new HttpError(400, 'invalid_org_scope', 'Provide a verified organization scope (e.g. github:org:<name> or google:hd:<domain>).');
  const now = Date.now();
  const rows = await env.ACCOUNTS.prepare(
    `SELECT group_id, display_name FROM identity_groups WHERE account_id = ? AND expires_at > ? ORDER BY group_id ASC`,
  ).bind(accountId, now).all<{ group_id: string; display_name: string }>();
  const verified = rows.results ?? [];
  const exact = verified.find(r => r.group_id.toLowerCase() === trimmed);
  if (exact) return { scope: exact.group_id, displayName: exact.display_name || exact.group_id };
  const suffix = verified.find(r => r.group_id.toLowerCase().endsWith(`:${trimmed}`));
  if (suffix) return { scope: suffix.group_id, displayName: suffix.display_name || suffix.group_id };
  if (ORG_SCOPE_RE.test(trimmed)) {
    throw new HttpError(403, 'org_membership_required', `Your account does not hold a verified membership in ${trimmed}. Sync your GitHub organizations or Google Workspace account first.`);
  }
  throw new HttpError(400, 'invalid_org_scope', `Unrecognized organization scope "${rawOrg}". Use github:org:<org>, github:team:<org>/<team>, or google:hd:<domain>.`);
}

/** Look up the account's personal Home Tendril and any Org Home Tendrils for its verified organizations. */
export async function getAccountHomes(env: Env, accountId: string): Promise<AccountHomes> {
  const now = Date.now();
  const [personalRow, orgRows] = await Promise.all([
    env.ACCOUNTS.prepare(
      `SELECT h.tendril_id AS id, h.updated_at, t.name, s.subdomain
       FROM home_tendrils h
       JOIN tendrils t ON t.id = h.tendril_id
       LEFT JOIN page_subdomains s ON s.tendril_id = h.tendril_id
       WHERE h.scope_kind = 'account' AND h.scope_id = ?`,
    ).bind(accountId).first<{ id: string; updated_at: number; name: string | null; subdomain: string | null }>(),
    env.ACCOUNTS.prepare(
      `SELECT DISTINCT h.scope_id AS scope, COALESCE(g.display_name, h.scope_id) AS display_name,
              h.tendril_id AS id, h.updated_at, t.name, s.subdomain
       FROM home_tendrils h
       JOIN tendrils t ON t.id = h.tendril_id
       LEFT JOIN page_subdomains s ON s.tendril_id = h.tendril_id
       LEFT JOIN identity_groups g ON g.group_id = h.scope_id AND g.account_id = ? AND g.expires_at > ?
       WHERE h.scope_kind = 'org' AND (g.account_id IS NOT NULL OR h.set_by_account = ?)
       ORDER BY h.scope_id ASC`,
    ).bind(accountId, now, accountId).all<{ scope: string; display_name: string; id: string; updated_at: number; name: string | null; subdomain: string | null }>(),
  ]);

  return {
    account: personalRow ? {
      id: personalRow.id,
      name: personalRow.name,
      subdomain: personalRow.subdomain,
      bare_url: bareUrlFor(env, personalRow.id, personalRow.subdomain),
      updated_at: personalRow.updated_at,
    } : null,
    orgs: (orgRows.results ?? []).map(row => ({
      scope: row.scope,
      display_name: row.display_name || row.scope,
      id: row.id,
      name: row.name,
      subdomain: row.subdomain,
      bare_url: bareUrlFor(env, row.id, row.subdomain),
      updated_at: row.updated_at,
    })),
  };
}

/** Designate an owned page as the canonical Personal or Org Home Tendril. */
export async function setHomeTendril(
  env: Env,
  { accountId, pageId, org }: { accountId: string; pageId: string; org?: string | null },
): Promise<AccountHomes> {
  if (!TENDRIL_ID_RE.test(pageId)) throw new HttpError(400, 'invalid_page_id', 'Provide a valid page_id.');
  const owned = await env.ACCOUNTS.prepare('SELECT id, owner_account FROM tendrils WHERE id = ?')
    .bind(pageId).first<{ id: string; owner_account: string | null }>();
  if (!owned || owned.owner_account !== accountId) {
    throw new HttpError(404, 'not_found', 'Page not found or not owned by this account.');
  }
  const scopeKind = org ? 'org' : 'account';
  const scopeId = org ? (await resolveOrgScope(env, accountId, org)).scope : accountId;
  await env.ACCOUNTS.prepare(
    `INSERT INTO home_tendrils (scope_kind, scope_id, tendril_id, set_by_account, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(scope_kind, scope_id) DO UPDATE SET
       tendril_id = excluded.tendril_id,
       set_by_account = excluded.set_by_account,
       updated_at = excluded.updated_at`,
  ).bind(scopeKind, scopeId, pageId, accountId, Date.now()).run();
  return getAccountHomes(env, accountId);
}

/** Remove a Personal or Org Home Tendril pointer (does not delete the Tendril itself). */
export async function clearHomeTendril(
  env: Env,
  { accountId, org }: { accountId: string; org?: string | null },
): Promise<AccountHomes> {
  if (!org) {
    await env.ACCOUNTS.prepare("DELETE FROM home_tendrils WHERE scope_kind = 'account' AND scope_id = ?").bind(accountId).run();
    return getAccountHomes(env, accountId);
  }
  const trimmed = org.trim().toLowerCase();
  const resolved = await resolveOrgScope(env, accountId, trimmed).catch(() => ({ scope: trimmed }));
  await env.ACCOUNTS.prepare(
    "DELETE FROM home_tendrils WHERE scope_kind = 'org' AND scope_id = ? AND set_by_account = ?",
  ).bind(resolved.scope, accountId).run();
  return getAccountHomes(env, accountId);
}
