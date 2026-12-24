/**
 * Canonical Personal and Organization Home Tendril pointers.
 *
 * The host stores ONLY a lightweight pointer (`scope_kind`, `scope_id` -> `tendril_id`).
 * All actual template library files (`chronolog/source`), encrypted page folders/bookmarks,
 * org portals, and receive-bridge descriptors live inside the encrypted page.
 * Native device authorization lives in the page's signed public control partition.
 */
import type { Env } from './env';
import { HttpError } from './http';
import { TENDRIL_ID_RE } from './ids';
import { pageOriginForLabel } from './urls';

import { GROUP_ID_RE } from './groups/org-groups';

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

export interface VerifiedOrgEntry {
  can_manage: number;
  scope: string;
  display_name: string;
}

/** List verified organization scopes (GitHub org/team, Google Workspace hd) held by this account. */
export async function listVerifiedOrgs(env: Env, accountId: string): Promise<VerifiedOrgEntry[]> {
  const rows = await env.ACCOUNTS.prepare(
    `SELECT group_id AS scope, COALESCE(display_name, group_id) AS display_name,
       EXISTS (SELECT 1 FROM org_home_managers m WHERE m.scope_id = g.group_id AND m.account_id = g.account_id) AS can_manage
     FROM identity_groups g
     WHERE account_id = ? AND expires_at > ?
     ORDER BY group_id ASC`,
  ).bind(accountId, Date.now()).all<VerifiedOrgEntry>();
  return rows.results ?? [];
}

/** Normalize an org identifier (`github-org:acme`, `google-domain:acme.com`, or short `acme` matched against verified groups). */
export async function resolveOrgScope(env: Env, accountId: string, rawOrg: string): Promise<{ scope: string; displayName: string }> {
  const trimmed = rawOrg.trim().toLowerCase();
  if (!trimmed) throw new HttpError(400, 'invalid_org_scope', 'Provide a verified organization scope (e.g. github-org:<name> or google-domain:<domain>).');
  const now = Date.now();
  const rows = await env.ACCOUNTS.prepare(
    `SELECT group_id, display_name FROM identity_groups WHERE account_id = ? AND expires_at > ? ORDER BY group_id ASC`,
  ).bind(accountId, now).all<{ group_id: string; display_name: string }>();
  const verified = rows.results ?? [];
  const exact = verified.find(r => r.group_id.toLowerCase() === trimmed);
  if (exact) return { scope: exact.group_id, displayName: exact.display_name || exact.group_id };
  const matches = verified.filter(r => r.group_id.toLowerCase().endsWith(`:${trimmed}`));
  if (matches.length > 1) throw new HttpError(400, 'ambiguous_org_scope', 'Use the full verified organization scope.');
  const [suffix] = matches;
  if (suffix) return { scope: suffix.group_id, displayName: suffix.display_name || suffix.group_id };
  if (GROUP_ID_RE.test(trimmed)) {
    throw new HttpError(403, 'org_membership_required', `Your account does not hold a verified membership in ${trimmed}. Sync your GitHub organizations or Google Workspace account first.`);
  }
  throw new HttpError(400, 'invalid_org_scope', `Unrecognized organization scope "${rawOrg}". Use github-org:<org>, github-team:<org>/<team>, or google-domain:<domain>.`);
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
       WHERE h.scope_kind = 'org' AND g.account_id IS NOT NULL
       ORDER BY h.scope_id ASC`,
    ).bind(accountId, now).all<{ scope: string; display_name: string; id: string; updated_at: number; name: string | null; subdomain: string | null }>(),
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

/** Membership grants discovery. A separately delegated manager can change the organization pointer. */
async function homeScope(env: Env, accountId: string, org?: string | null) {
  if (!org) return { kind: 'account', id: accountId };
  const { scope } = await resolveOrgScope(env, accountId, org);
  const manager = await env.ACCOUNTS.prepare('SELECT 1 FROM org_home_managers WHERE scope_id = ? AND account_id = ?')
    .bind(scope, accountId).first();
  if (!manager) throw new HttpError(403, 'org_home_manager_required');
  return { kind: 'org', id: scope };
}

interface HomeChange {
  accountId: string;
  agentId: string | null;
  org?: string | null;
}

// Recheck the delegation and live membership at the instant a pointer is changed.
const managesScope = `(? = 'account' OR EXISTS (
  SELECT 1 FROM org_home_managers m JOIN identity_groups g ON g.group_id = m.scope_id AND g.account_id = m.account_id
  WHERE m.scope_id = ? AND m.account_id = ? AND g.expires_at > ?
))`;

const managesPage = `(? IS NULL OR EXISTS (
  SELECT 1 FROM agent_grants g, json_each(g.scopes) s
  WHERE g.agent_id = ? AND g.page_id = home_tendrils.tendril_id AND s.value = 'host:manage'
))`;

function currentHome(env: Env, scope: { kind: string; id: string }) {
  return env.ACCOUNTS.prepare('SELECT tendril_id FROM home_tendrils WHERE scope_kind = ? AND scope_id = ?')
    .bind(scope.kind, scope.id).first<string>('tendril_id');
}

async function refusedHomeChange(env: Env, scope: { kind: string; id: string }, expected: string | null): Promise<never> {
  if (await currentHome(env, scope) !== expected) throw new HttpError(409, 'home_changed', 'The Home changed during this request. Refresh and retry.');
  throw new HttpError(403, 'scope_required', 'Home management requires permission on the current and proposed Home.');
}

export async function setHomeTendril(env: Env, { accountId, agentId, pageId, org }: HomeChange & { pageId: string }) {
  if (!TENDRIL_ID_RE.test(pageId)) throw new HttpError(400, 'invalid_page_id');
  const scope = await homeScope(env, accountId, org);
  const expected = await currentHome(env, scope);
  const result = await env.ACCOUNTS.prepare(
    `INSERT INTO home_tendrils (scope_kind, scope_id, tendril_id, set_by_account, updated_at)
     SELECT ?, ?, t.id, ?, ? FROM tendrils t WHERE t.id = ? AND t.owner_account = ?
       AND (SELECT tendril_id FROM home_tendrils WHERE scope_kind = ? AND scope_id = ?) IS ?
       AND ${managesScope} AND (? IS NULL OR EXISTS (SELECT 1 FROM agent_grants g, json_each(g.scopes) s
         WHERE g.agent_id = ? AND g.page_id = t.id AND s.value = 'host:manage'))
     ON CONFLICT(scope_kind, scope_id) DO UPDATE SET tendril_id = excluded.tendril_id,
       set_by_account = excluded.set_by_account, updated_at = excluded.updated_at,
       inbox_key = CASE WHEN home_tendrils.tendril_id = excluded.tendril_id THEN home_tendrils.inbox_key END
     WHERE ${managesPage} RETURNING tendril_id`,
  ).bind(scope.kind, scope.id, accountId, Date.now(), pageId, accountId, scope.kind, scope.id, expected, scope.kind, scope.id, accountId, Date.now(), agentId, agentId, agentId, agentId).first();
  if (!result) await refusedHomeChange(env, scope, expected);
  // An account that names its Home without choosing an access mode has chosen Home access
  if (scope.kind === 'account') {
    await env.ACCOUNTS.prepare("UPDATE accounts SET access_mode = 'unified' WHERE id = ? AND access_mode IS NULL").bind(accountId).run();
  }
  return getAccountHomes(env, accountId);
}

export async function clearHomeTendril(env: Env, { accountId, agentId, org }: HomeChange) {
  const scope = await homeScope(env, accountId, org);
  const expected = await currentHome(env, scope);
  if (expected !== null) {
    const deleted = await env.ACCOUNTS.prepare(
      `DELETE FROM home_tendrils WHERE scope_kind = ? AND scope_id = ? AND tendril_id = ? AND ${managesScope} AND ${managesPage} RETURNING tendril_id`,
    ).bind(scope.kind, scope.id, expected, scope.kind, scope.id, accountId, Date.now(), agentId, agentId).first();
    if (!deleted) await refusedHomeChange(env, scope, expected);
  }
  return getAccountHomes(env, accountId);
}

/** An account's existing Personal Home (joining tendrils so dangling rows never trigger redirect loops). */
export function personalHomeId(env: Env, accountId: string): Promise<string | null> {
  return env.ACCOUNTS.prepare(
    `SELECT h.tendril_id FROM home_tendrils h JOIN tendrils t ON t.id = h.tendril_id WHERE h.scope_kind = 'account' AND h.scope_id = ?`,
  ).bind(accountId).first<string>('tendril_id');
}

const WRAP_KEY_RE = /^[0-9a-f]{2368}$/u;

/**
 * Home's inbox key (an ML-KEM-768 public key; Home keeps its private key in its owner-only access
 * group): set by the account's canonical Personal Home, read by the creators of the account's private pages.
 */
export async function setHomeInboxKey(env: Env, accountId: string, pageId: string, wrapKeyHex: unknown): Promise<void> {
  if (typeof wrapKeyHex !== 'string' || !WRAP_KEY_RE.test(wrapKeyHex)) throw new HttpError(400, 'invalid_inbox_key', 'wrapKeyHex must be an ML-KEM-768 public key in hex');
  const row = await env.ACCOUNTS.prepare(
    `UPDATE home_tendrils SET inbox_key = ? WHERE scope_kind = 'account' AND scope_id = ? AND tendril_id = ? RETURNING tendril_id`,
  ).bind(wrapKeyHex, accountId, pageId).first();
  if (!row) throw new HttpError(403, 'personal_home_required', 'Only your canonical Personal Home sets its inbox key.');
}

/** An inbox key as stored, or null where Home has published none. */
export const publishedInboxKey = (key: unknown): string | null => typeof key === 'string' && WRAP_KEY_RE.test(key) ? key : null;

/** The inbox key of an account's Personal Home, if Home has published one. */
export async function homeInboxKey(env: Env, accountId: string): Promise<string | null> {
  const key = await env.ACCOUNTS.prepare(
    `SELECT h.inbox_key FROM home_tendrils h JOIN tendrils t ON t.id = h.tendril_id WHERE h.scope_kind = 'account' AND h.scope_id = ?`,
  ).bind(accountId).first<string | null>('inbox_key').catch(() => null);
  return publishedInboxKey(key);
}

/** True when `pageId` is registered as `accountId`'s canonical Personal Home Tendril. */
export async function isCanonicalPersonalHome(env: Env, accountId: string, pageId: string): Promise<boolean> {
  if (!TENDRIL_ID_RE.test(pageId)) return false;
  const row = await env.ACCOUNTS.prepare(
    `SELECT 1 FROM home_tendrils WHERE scope_kind = 'account' AND scope_id = ? AND tendril_id = ?`,
  ).bind(accountId, pageId).first();
  return Boolean(row);
}

/**
 * A Team Home's page log, recorded on its team (`teams.home_log_id`) when the page opens, adopts
 * or deletes its log. Only organization Home setups look their team up; the log stands whether or
 * not the write lands.
 */
export async function noteTeamHomeLog(env: Env, pageId: string, setup: { kind?: unknown } | null, logId: string | null): Promise<void> {
  if (!env.ACCOUNTS || setup?.kind !== 'organization') return;
  await env.ACCOUNTS.prepare('UPDATE teams SET home_log_id = ?, updated_at = ? WHERE home_tendril_id = ?')
    .bind(logId, Date.now(), pageId).run().catch(() => {});
}
