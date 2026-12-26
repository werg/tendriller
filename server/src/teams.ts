import { manageReleases } from './team-releases';
/**
 * First-class Teams, Team Home Tendrils, Team Directory Routes (`/@<team>/<path>`),
 * and Canonical Official Template Directory (`/templates/<name>`).
 *
 * Security & Architecture Invariants:
 * - Every running Tendril keeps its own isolated browser origin (`<id>.tendriller.site` or
 *   dedicated subdomain) so IndexedDB, Service Workers, and WebCrypto keys stay strictly isolated.
 * - Directory-tree URLs (`/@<team>/<path>`, `/templates/<name>`) provide clean hierarchy:
 *   interactive browser requests 302-redirect to the page's isolated origin, while programmatic
 *   read-only `openRead` release/CAS/Git fetches proxy with `Access-Control-Allow-Origin: *`.
 * - Teams are decoupled from any single personal email: pages transferred to or created under
 *   a team carry `tendrils.owner_team_id`, and any team `owner` or `admin` can manage them.
 */
import type { Env } from './env';
import type { Principal } from './access';
import type { Tendril } from './tendril';
import { HttpError, isPlainObject, json, readJson, toErrorResponse } from './http';
import { newTendrilId, sha256Hex, TENDRIL_ID_RE } from './ids';
import { serviceSession } from './accounts/auth';
import { renderAuthControls } from './accounts/local-auth';
import { servicePage } from './accounts/ui';
import { requireWritesOpen } from './service-state';
import { provisionTeamHomeWithSteward } from './steward';
import { announceTeamRemoval, announceTeamRoster, bumpTeamRoster, retryTeamRosterIfDue, tombstoneTeamRoster } from './team-roster';
import { acknowledgeRevocations } from './page-session-revocation';
import { PUBLIC_CORS_HEADERS } from './upstream-hints';
import { pageOriginForLabel, publicBase } from './urls';

const PAGE_ACCESS_HEADER_NAME = 'x-tendril-page-access';
const clientIp = (req: Request): string => req.headers.get('CF-Connecting-IP') ?? 'unknown';
async function checkRate(limiter: RateLimit | undefined, key: string): Promise<boolean> {
  if (!limiter) return true;
  return (await limiter.limit({ key })).success;
}
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const randomInviteToken = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const TEAM_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,39}$/u;
const ROUTE_PATH_RE = /^[a-z0-9][a-z0-9._/-]{0,119}$/u;
const TEMPLATE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/u;
const HEX64_RE = /^[0-9a-f]{64}$/u;
const RESERVED_TEAM_SLUGS = new Set([
  'admin', 'api', 'auth', 'billing', 'dashboard', 'docs', 'fork', 'health',
  'home', 'invite', 'legal', 'login', 'logout', 'mcp', 'oauth', 'org',
  'orgs', 'page', 'pages', 'public', 'recovery', 'report', 'settings',
  'status', 'system', 'team', 'teams', 'template', 'templates', 'tendril',
  'tendriller', 'user', 'users', 'www',
]);
const HEADERS = { 'Cache-Control': 'private, no-store' };

export type TeamRole = 'owner' | 'admin' | 'member' | 'billing';
const VALID_ROLES = new Set<TeamRole>(['owner', 'admin', 'member', 'billing']);

export interface TeamSummary {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly role: TeamRole;
  readonly member_count: number;
  readonly home_tendril_id: string | null;
  readonly home_log_id: string | null;
  readonly plan: string;
  readonly external_org_scope: string | null;
  readonly directory_url: string;
  readonly home_open_url: string | null;
  readonly home_bare_url: string | null;
  readonly created_at: number;
}

export function validateTeamSlug(raw: unknown): string {
  if (typeof raw !== 'string') throw new HttpError(400, 'invalid_team_slug', 'Team slug is required.');
  const slug = raw.trim().toLowerCase();
  if (!TEAM_SLUG_RE.test(slug)) {
    throw new HttpError(400, 'invalid_team_slug', 'Team slug must be 2–40 lowercase letters, digits, or hyphens.');
  }
  if (RESERVED_TEAM_SLUGS.has(slug)) {
    throw new HttpError(400, 'reserved_team_slug', `The team slug "${slug}" is reserved.`);
  }
  return slug;
}

export function normalizeRoutePath(raw: unknown): string {
  if (typeof raw !== 'string') throw new HttpError(400, 'invalid_route_path', 'Route path is required.');
  const clean = raw.trim().replace(/^\/+|\/+$/gu, '').toLowerCase();
  if (!clean || clean.includes('..') || clean.includes('//') || !ROUTE_PATH_RE.test(clean)) {
    throw new HttpError(400, 'invalid_route_path', 'Path must use lowercase letters, digits, hyphens, dots, or slashes.');
  }
  if (clean.startsWith('_tendril') || clean.startsWith('_publications')) {
    throw new HttpError(400, 'reserved_route_path', 'Path cannot start with a reserved _tendril or _publications segment.');
  }
  return clean;
}

async function teamMembership(env: Env, teamId: string, accountId: string, now = Date.now()): Promise<{ role: TeamRole; expires_at: number | null } | null> {
  const row = await env.ACCOUNTS.prepare(
    'SELECT role, expires_at FROM team_members WHERE team_id = ? AND account_id = ?',
  ).bind(teamId, accountId).first<{ role: TeamRole; expires_at: number | null }>();
  if (!row) return null;
  if (row.expires_at !== null && row.expires_at <= now) return null;
  return row;
}

async function requireTeamRole(
  env: Env,
  slug: string,
  accountId: string,
  allowed: readonly TeamRole[],
): Promise<{ team: { id: string; slug: string; name: string; description: string; home_tendril_id: string | null; home_log_id: string | null; plan: string; external_org_scope: string | null; created_at: number }; role: TeamRole }> {
  const row = await env.ACCOUNTS.prepare(
    'SELECT id, slug, name, description, home_tendril_id, home_log_id, plan, external_org_scope, created_at, roster_retry_at FROM teams WHERE slug = ?',
  ).bind(slug.toLowerCase()).first<{
    id: string; slug: string; name: string; description: string;
    home_tendril_id: string | null; home_log_id: string | null;
    plan: string; external_org_scope: string | null; created_at: number; roster_retry_at: number | null;
  }>();
  if (!row) throw new HttpError(404, 'team_not_found', `Team "${slug}" was not found.`);
  const { roster_retry_at: rosterRetryAt, ...team } = row;
  const mem = await teamMembership(env, team.id, accountId);
  if (!mem || !allowed.includes(mem.role)) {
    throw new HttpError(403, 'team_permission_required', 'You do not have permission to manage this team.');
  }
  // A roster change the team's Home did not take yet is retried by the next request that touches the team
  await retryTeamRosterIfDue(env, { id: team.id, home: team.home_tendril_id, retryAt: rosterRetryAt });
  return { team, role: mem.role };
}

/** Check whether an account is an active owner/admin of the team owning `pageId` (team-scoped ownership!). */
export async function accountCanManageTeamPage(env: Env, accountId: string, pageId: string): Promise<boolean> {
  if (!env.ACCOUNTS) return false;
  const row = await env.ACCOUNTS.prepare(
    `SELECT tm.role, tm.expires_at
     FROM tendrils t
     JOIN team_members tm ON tm.team_id = t.owner_team_id AND tm.account_id = ?
     WHERE t.id = ? AND t.owner_team_id IS NOT NULL`,
  ).bind(accountId, pageId).first<{ role: TeamRole; expires_at: number | null }>().catch(() => null);
  if (!row) return false;
  if (row.expires_at !== null && row.expires_at <= Date.now()) return false;
  return row.role === 'owner' || row.role === 'admin';
}

/** Create a first-class Team with its canonical Team Home Tendril (zero GitHub/Google org required). */
export async function createTeam(
  env: Env,
  accountId: string,
  input: { slug: string; name?: string; description?: string; externalOrgScope?: string | null },
): Promise<TeamSummary> {
  if (!env.ACCOUNTS) throw new HttpError(503, 'unavailable', 'Accounts database is not configured.');
  const slug = validateTeamSlug(input.slug);
  const name = (typeof input.name === 'string' && input.name.trim() ? input.name.trim() : slug).slice(0, 80);
  const description = typeof input.description === 'string' ? input.description.trim().slice(0, 280) : '';
  const externalOrgScope = typeof input.externalOrgScope === 'string' && input.externalOrgScope.trim()
    ? input.externalOrgScope.trim().toLowerCase()
    : null;
  const now = Date.now();

  const existing = await env.ACCOUNTS.prepare('SELECT 1 AS x FROM teams WHERE slug = ?').bind(slug).first();
  if (existing) throw new HttpError(409, 'team_slug_taken', `Team slug "@${slug}" is already taken.`);

  const teamId = newTendrilId();
  const home = await provisionTeamHomeWithSteward(env, {
    accountId,
    teamId,
    teamSlug: slug,
    name: `${name} Home`,
  });

  // Lookup creator's personal Home log_id (optional, for 2-hop delegation bootstrap).
  let creatorHomeLogId: string | null = null;
  try {
    const personal = await env.ACCOUNTS.prepare(
      "SELECT tendril_id FROM home_tendrils WHERE scope_kind = 'account' AND scope_id = ?",
    ).bind(accountId).first<{ tendril_id: string }>();
    if (personal?.tendril_id) {
      const sRes = await env.TENDRIL.get(env.TENDRIL.idFromName(personal.tendril_id)).fetch(new Request('https://tendril.internal/account/summary', {
        headers: { 'x-account-id': accountId },
      }));
      if (sRes.ok) {
        const sJson = await sRes.json() as { log_id?: string | null };
        if (typeof sJson.log_id === 'string' && HEX64_RE.test(sJson.log_id)) creatorHomeLogId = sJson.log_id;
      }
    }
  } catch { /* optional */ }

  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare(
      `INSERT INTO teams (id, slug, name, description, home_tendril_id, home_log_id, created_by_account, plan, external_org_scope, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'free', ?, ?, ?)`,
    ).bind(teamId, slug, name, description, home.id, home.logId, accountId, externalOrgScope, now, now),
    env.ACCOUNTS.prepare(
      `INSERT INTO team_members (team_id, account_id, role, home_log_id, joined_at, invited_by, expires_at)
       VALUES (?, ?, 'owner', ?, ?, ?, NULL)`,
    ).bind(teamId, accountId, creatorHomeLogId, now, accountId),
    env.ACCOUNTS.prepare('UPDATE tendrils SET owner_team_id = ? WHERE id = ?').bind(teamId, home.id),
    bumpTeamRoster(env, teamId, now),
  ]);
  // The team's roster log starts with its creator (team-roster.ts)
  await announceTeamRoster(env, { id: teamId, home: home.id });

  const origin = publicBase(env);
  return {
    id: teamId,
    slug,
    name,
    description,
    role: 'owner',
    member_count: 1,
    home_tendril_id: home.id,
    home_log_id: home.logId,
    plan: 'free',
    external_org_scope: externalOrgScope,
    directory_url: `${origin}/@${slug}`,
    home_open_url: `${origin}/auth/page?tendril=${encodeURIComponent(home.id)}&bare=1`,
    home_bare_url: home.bare_url,
    created_at: now,
  };
}

/** List all active Teams an account belongs to. */
export async function listAccountTeams(env: Env, accountId: string): Promise<TeamSummary[]> {
  if (!env.ACCOUNTS) return [];
  const now = Date.now();
  const origin = publicBase(env);
  const rows = await env.ACCOUNTS.prepare(
    `SELECT t.id, t.slug, t.name, t.description, tm.role, t.home_tendril_id, t.home_log_id,
            t.plan, t.external_org_scope, t.created_at, s.subdomain,
            (SELECT COUNT(*) FROM team_members m2 WHERE m2.team_id = t.id AND (m2.expires_at IS NULL OR m2.expires_at > ?)) AS member_count
     FROM team_members tm
     JOIN teams t ON t.id = tm.team_id
     LEFT JOIN page_subdomains s ON s.tendril_id = t.home_tendril_id
     WHERE tm.account_id = ? AND (tm.expires_at IS NULL OR tm.expires_at > ?)
     ORDER BY t.created_at DESC`,
  ).bind(now, accountId, now).all<{
    id: string; slug: string; name: string; description: string; role: TeamRole;
    home_tendril_id: string | null; home_log_id: string | null; plan: string;
    external_org_scope: string | null; created_at: number; subdomain: string | null; member_count: number;
  }>().catch(() => ({ results: [] }));

  return (rows.results ?? []).map(r => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description,
    role: r.role,
    member_count: Number(r.member_count || 1),
    home_tendril_id: r.home_tendril_id,
    home_log_id: r.home_log_id,
    plan: r.plan,
    external_org_scope: r.external_org_scope,
    directory_url: `${origin}/@${r.slug}`,
    home_open_url: r.home_tendril_id ? `${origin}/auth/page?tendril=${encodeURIComponent(r.home_tendril_id)}&bare=1` : null,
    home_bare_url: r.home_tendril_id ? `${pageOriginForLabel(env, r.subdomain || r.home_tendril_id)}/` : null,
    created_at: r.created_at,
  }));
}

/** Get full details of a Team (members, routes, team-owned pages). */
export async function getTeamDetail(env: Env, accountId: string, slug: string) {
  const { team, role } = await requireTeamRole(env, slug, accountId, ['owner', 'admin', 'member', 'billing']);
  const now = Date.now();
  const origin = publicBase(env);
  const [membersRes, routesRes, pagesRes] = await Promise.all([
    env.ACCOUNTS.prepare(
      `SELECT tm.account_id, tm.role, tm.home_log_id, tm.joined_at, tm.expires_at, a.email, a.display_name AS name
       FROM team_members tm
       JOIN accounts a ON a.id = tm.account_id
       WHERE tm.team_id = ? AND (tm.expires_at IS NULL OR tm.expires_at > ?)
       ORDER BY tm.joined_at ASC`,
    ).bind(team.id, now).all<{ account_id: string; role: TeamRole; home_log_id: string | null; joined_at: number; expires_at: number | null; email: string | null; name: string | null }>(),
    env.ACCOUNTS.prepare(
      `SELECT r.path, r.tendril_id, r.kind, r.updated_at, p.name, s.subdomain
       FROM team_routes r
       JOIN tendrils p ON p.id = r.tendril_id
       LEFT JOIN page_subdomains s ON s.tendril_id = r.tendril_id
       WHERE r.team_id = ?
       ORDER BY r.path ASC`,
    ).bind(team.id).all<{ path: string; tendril_id: string; kind: string; updated_at: number; name: string; subdomain: string | null }>(),
    env.ACCOUNTS.prepare(
      `SELECT p.id, p.name, p.last_active_at, s.subdomain
       FROM tendrils p
       LEFT JOIN page_subdomains s ON s.tendril_id = p.id
       WHERE p.owner_team_id = ? AND p.archived_at IS NULL
       ORDER BY p.last_active_at DESC`,
    ).bind(team.id).all<{ id: string; name: string; last_active_at: number; subdomain: string | null }>(),
  ]);

  return {
    team: {
      ...team,
      my_role: role,
      directory_url: `${origin}/@${team.slug}`,
      home_open_url: team.home_tendril_id ? `${origin}/auth/page?tendril=${encodeURIComponent(team.home_tendril_id)}&bare=1` : null,
    },
    members: membersRes.results ?? [],
    routes: (routesRes.results ?? []).map(r => ({
      ...r,
      directory_url: `${origin}/@${team.slug}/${r.path}`,
      bare_url: `${pageOriginForLabel(env, r.subdomain || r.tendril_id)}/`,
      open_url: `${origin}/auth/page?tendril=${encodeURIComponent(r.tendril_id)}&bare=1`,
    })),
    pages: (pagesRes.results ?? []).map(p => ({
      ...p,
      is_home: p.id === team.home_tendril_id,
      bare_url: `${pageOriginForLabel(env, p.subdomain || p.id)}/`,
      open_url: `${origin}/auth/page?tendril=${encodeURIComponent(p.id)}&bare=1`,
    })),
  };
}

function teamMembershipFailure(error: unknown): never {
  if (String(error).includes('last_team_owner')) {
    throw new HttpError(409, 'last_team_owner', 'Make another teammate an owner before removing, demoting, or setting an expiry for the last owner.');
  }
  throw error;
}

/** Update an existing member's role, expiry, or homeLogId. Adding new people requires a consent-based Team Invite link. */
export async function upsertTeamMember(
  env: Env,
  actorAccountId: string,
  slug: string,
  input: { accountId?: string; role?: string; expiresAt?: number | null; homeLogId?: string | null },
) {
  const { team, role: actorRole } = await requireTeamRole(env, slug, actorAccountId, ['owner', 'admin']);
  const role: TeamRole = VALID_ROLES.has(input.role as TeamRole) ? (input.role as TeamRole) : 'member';
  if (role === 'owner' && actorRole !== 'owner') {
    throw new HttpError(403, 'team_owner_required', 'Only a team owner can assign the owner role.');
  }
  const targetAccountId = typeof input.accountId === 'string' && input.accountId.trim() ? input.accountId.trim() : null;
  if (!targetAccountId) throw new HttpError(400, 'member_required', 'Provide an existing member accountId, or create a Team Invite link to invite someone new.');

  const existing = await env.ACCOUNTS.prepare(
    'SELECT role FROM team_members WHERE team_id = ? AND account_id = ?',
  ).bind(team.id, targetAccountId).first<{ role: TeamRole }>();
  if (!existing) {
    throw new HttpError(404, 'member_not_found', 'That person is not a member of this team. Send a Team Invite link so they can accept and join.');
  }
  if (existing.role === 'owner' && actorRole !== 'owner') {
    throw new HttpError(403, 'team_owner_required', 'Only a team owner can change another owner’s role.');
  }
  const now = Date.now();
  if ((existing.role === 'owner' || existing.role === 'admin') && role !== 'owner' && role !== 'admin') {
    const admins = await env.ACCOUNTS.prepare(
      `SELECT account_id FROM team_members WHERE team_id = ? AND role IN ('owner', 'admin') AND (expires_at IS NULL OR expires_at > ?)`,
    ).bind(team.id, now).all<{ account_id: string }>();
    if ((admins.results ?? []).length <= 1) {
      throw new HttpError(409, 'last_team_admin', 'Cannot demote the last remaining team owner/admin.');
    }
  }
  const expiresAt = typeof input.expiresAt === 'number' && Number.isFinite(input.expiresAt) && input.expiresAt > now
    ? Math.floor(input.expiresAt)
    : null;
  const homeLogId = typeof input.homeLogId === 'string' && HEX64_RE.test(input.homeLogId) ? input.homeLogId : null;

  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare(
      `UPDATE team_members
       SET role = ?, home_log_id = COALESCE(?, home_log_id), expires_at = ?
       WHERE team_id = ? AND account_id = ?`,
    ).bind(role, homeLogId, expiresAt, team.id, targetAccountId),
    bumpTeamRoster(env, team.id, now),
  ]).catch(teamMembershipFailure);
  // Logs that follow the team's roster give the new role (and expiry) at once
  await announceTeamRoster(env, { id: team.id, home: team.home_tendril_id });

  return { updated: true, team_id: team.id, account_id: targetAccountId, role, expires_at: expiresAt, home_log_id: homeLogId };
}

/** Remove a member from a Team (enforces owner/admin boundaries, last-admin protection, and revokes DO page sessions). */
export async function removeTeamMember(env: Env, actorAccountId: string, slug: string, targetAccountId: string) {
  const { team, role } = await requireTeamRole(env, slug, actorAccountId, ['owner', 'admin', 'member', 'billing']);
  const isSelf = actorAccountId === targetAccountId;
  if (!isSelf && role !== 'owner' && role !== 'admin') {
    throw new HttpError(403, 'team_admin_required', 'Only team owners or admins can remove other members.');
  }
  const targetRow = await env.ACCOUNTS.prepare('SELECT role FROM team_members WHERE team_id = ? AND account_id = ?')
    .bind(team.id, targetAccountId).first<{ role: TeamRole }>();
  if (!targetRow) throw new HttpError(404, 'member_not_found', 'Member not found in this team.');
  if (!isSelf && targetRow.role === 'owner' && role !== 'owner') {
    throw new HttpError(403, 'team_owner_required', 'Only a team owner can remove another owner.');
  }
  const now = Date.now();
  const admins = await env.ACCOUNTS.prepare(
    `SELECT account_id FROM team_members
     WHERE team_id = ? AND role IN ('owner', 'admin') AND (expires_at IS NULL OR expires_at > ?)`,
  ).bind(team.id, now).all<{ account_id: string }>();
  const adminIds = (admins.results ?? []).map(r => r.account_id);
  if (adminIds.includes(targetAccountId) && adminIds.length <= 1) {
    throw new HttpError(409, 'last_team_admin', 'Cannot remove the last remaining team owner/admin.');
  }
  const revocationToken = crypto.randomUUID();
  const successor = `SELECT account_id FROM team_members WHERE team_id=? AND account_id!=?
    AND role='owner' AND expires_at IS NULL ORDER BY joined_at,account_id LIMIT 1`;
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare(`INSERT OR REPLACE INTO page_session_revocations(page_id,account_id,token)
      SELECT id,?,? FROM tendrils WHERE owner_team_id=?`).bind(targetAccountId,revocationToken,team.id),
    env.ACCOUNTS.prepare(`UPDATE teams SET created_by_account=(${successor}),updated_at=?
      WHERE id=? AND created_by_account=?`).bind(team.id,targetAccountId,now,team.id,targetAccountId),
    env.ACCOUNTS.prepare(`UPDATE tendrils SET owner_account=(${successor})
      WHERE owner_team_id=? AND owner_account=?`).bind(team.id,targetAccountId,team.id,targetAccountId),
    env.ACCOUNTS.prepare('DELETE FROM team_members WHERE team_id = ? AND account_id = ?').bind(team.id,targetAccountId),
    bumpTeamRoster(env, team.id, now),
  ]).catch(teamMembershipFailure);
  // Logs that follow the team's roster (its Home, its pages) take the member's roles away now, and
  // the same push withdraws the member's host page sessions there
  const revoking = await announceTeamRemoval(env, { id: team.id, home: team.home_tendril_id }, targetAccountId, revocationToken);

  // Immediately revoke ALL host page sessions (owner + guest) for the removed member across the other team pages.
  const teamPages = await env.ACCOUNTS.prepare('SELECT id FROM tendrils WHERE owner_team_id = ?')
    .bind(team.id).all<{ id: string }>().catch(() => ({ results: [] }));
  await revokeTeamSessions(env, revocationToken, new Map((teamPages.results ?? []).filter(p => !revoking.has(p.id)).map(p => [p.id, [targetAccountId]])));

  return { removed: true, team_id: team.id, account_id: targetAccountId };
}

/**
 * Each page applies its pending withdrawals (`/claim/team-revoke`: one request per page, for all of
 * its accounts); the rows of those it applied are acknowledged in one statement. A page that did
 * not answer keeps its rows: it applies them on the withdrawn account's next access (access.ts), as
 * it does a row this acknowledgment missed.
 */
async function revokeTeamSessions(env: Env, token: string, withdrawals: ReadonlyMap<string, readonly string[]>): Promise<void> {
  const outcomes = await Promise.allSettled([...withdrawals].map(async ([pageId, accounts]) => {
    const res = await env.TENDRIL.get(env.TENDRIL.idFromName(pageId)).fetch(new Request('https://tendril.internal/claim/team-revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-tendril-bare': '1' },
      body: JSON.stringify({ account_ids: accounts, token }),
    }));
    const revoked = res.ok ? (await res.json() as { revoked?: unknown }).revoked : null;
    return Array.isArray(revoked) ? revoked.filter((a): a is string => typeof a === 'string').map(a => [pageId, a, token] as const) : [];
  }));
  await acknowledgeRevocations(env, outcomes.flatMap(o => o.status === 'fulfilled' ? o.value : [])).catch(() => undefined);
}

/** Update team display name or description (owner/admin). */
export async function updateTeam(
  env: Env,
  actorAccountId: string,
  slug: string,
  input: { name?: string; description?: string },
) {
  const { team } = await requireTeamRole(env, slug, actorAccountId, ['owner', 'admin']);
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 80) : team.name;
  const description = typeof input.description === 'string' ? input.description.trim().slice(0, 280) : team.description;
  const now = Date.now();
  await env.ACCOUNTS.prepare('UPDATE teams SET name = ?, description = ?, updated_at = ? WHERE id = ?')
    .bind(name, description, now, team.id).run();
  return { updated: true, slug: team.slug, name, description };
}

/** Delete a Team (owner only; detaches subsidiary pages back to personal ownership and revokes former teammates' page sessions). */
export async function deleteTeam(env: Env, actorAccountId: string, slug: string) {
  const { team } = await requireTeamRole(env, slug, actorAccountId, ['owner']);
  const [pagesRes, membersRes] = await Promise.all([
    env.ACCOUNTS.prepare('SELECT id, owner_account FROM tendrils WHERE owner_team_id = ?')
      .bind(team.id).all<{ id: string; owner_account: string | null }>().catch(() => ({ results: [] })),
    env.ACCOUNTS.prepare('SELECT account_id FROM team_members WHERE team_id = ?')
      .bind(team.id).all<{ account_id: string }>().catch(() => ({ results: [] })),
  ]);
  const detachedPages = new Map<string, string | null>();
  for (const p of pagesRes.results ?? []) detachedPages.set(p.id, p.owner_account);
  if (team.home_tendril_id && !detachedPages.has(team.home_tendril_id)) {
    const homeRow = await env.ACCOUNTS.prepare('SELECT owner_account FROM tendrils WHERE id = ? LIMIT 1')
      .bind(team.home_tendril_id).first<{ owner_account: string | null }>().catch(() => null);
    detachedPages.set(team.home_tendril_id, homeRow?.owner_account ?? null);
  }
  const formerMembers = (membersRes.results ?? []).map(r => r.account_id);
  const revocationToken = crypto.randomUUID();

  // Detach any subsidiary pages back to their personal owner_account, delete the parent team first
  // (exempting the team_last_owner_delete trigger), and explicitly clean up child rows in case
  // SQLite FK cascades are disabled.
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare(`INSERT OR REPLACE INTO page_session_revocations(page_id,account_id,token)
      SELECT p.id,m.account_id,? FROM tendrils p JOIN team_members m ON m.team_id=?
      WHERE (p.owner_team_id=? OR p.id=?) AND (p.owner_account IS NULL OR p.owner_account!=m.account_id)`)
      .bind(revocationToken,team.id,team.id,team.home_tendril_id),
    env.ACCOUNTS.prepare('UPDATE tendrils SET owner_team_id = NULL WHERE owner_team_id = ?').bind(team.id),
    env.ACCOUNTS.prepare('DELETE FROM teams WHERE id = ?').bind(team.id),
    env.ACCOUNTS.prepare('DELETE FROM team_routes WHERE team_id = ?').bind(team.id),
    env.ACCOUNTS.prepare('DELETE FROM team_invites WHERE team_id = ?').bind(team.id),
    env.ACCOUNTS.prepare('DELETE FROM team_members WHERE team_id = ?').bind(team.id),
    ...(team.home_tendril_id ? [tombstoneTeamRoster(env, team.id, team.home_tendril_id)] : []),
  ]);
  // The roster log's last cut lists nobody: pages that followed it give no role through it (the
  // tombstone keeps it retried until it is out)
  await announceTeamRoster(env, { id: team.id, home: team.home_tendril_id });

  // Immediately revoke host page sessions for every former teammate who is not the page's personal owner.
  await revokeTeamSessions(env, revocationToken, new Map([...detachedPages].map(([pageId, ownerAccount]) =>
    [pageId, formerMembers.filter(memberId => memberId !== ownerAccount)] as const).filter(([, accounts]) => accounts.length)));

  return { deleted: true, slug: team.slug };
}

/** Create a revocable, consent-based Team Invite link (zero email enumeration). */
export async function createTeamInvite(
  env: Env,
  actorAccountId: string,
  slug: string,
  input: { role?: string; email?: string | null; label?: string; expiresInHours?: number },
) {
  const { team, role: actorRole } = await requireTeamRole(env, slug, actorAccountId, ['owner', 'admin']);
  const role: TeamRole = VALID_ROLES.has(input.role as TeamRole) ? (input.role as TeamRole) : 'member';
  if (role === 'owner' && actorRole !== 'owner') {
    throw new HttpError(403, 'team_owner_required', 'Only a team owner can invite another owner.');
  }
  const expectedEmail = typeof input.email === 'string' && input.email.trim()
    ? input.email.trim().toLowerCase().slice(0, 160)
    : null;
  const label = typeof input.label === 'string' ? input.label.trim().slice(0, 80) : '';
  const hours = typeof input.expiresInHours === 'number' && Number.isFinite(input.expiresInHours)
    ? Math.min(24 * 30, Math.max(1, Math.floor(input.expiresInHours)))
    : 24 * 7;
  const now = Date.now();
  const expiresAt = now + hours * 3_600_000;
  const id = newTendrilId();
  const token = randomInviteToken();
  const tokenHash = await sha256Hex(token);

  await env.ACCOUNTS.prepare(
    `INSERT INTO team_invites (id, team_id, token_hash, role, expected_email, label, created_by, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, team.id, tokenHash, role, expectedEmail, label, actorAccountId, now, expiresAt).run();

  const inviteUrl = `${publicBase(env)}/team/invite/${encodeURIComponent(team.slug)}/${encodeURIComponent(token)}`;
  return {
    id,
    team_slug: team.slug,
    role,
    expected_email: expectedEmail,
    label,
    created_at: now,
    expires_at: expiresAt,
    invite_url: inviteUrl,
  };
}

/** List pending (unredeemed, unrevoked, unexpired) Team Invites. */
export async function listTeamInvites(env: Env, actorAccountId: string, slug: string) {
  const { team } = await requireTeamRole(env, slug, actorAccountId, ['owner', 'admin']);
  const now = Date.now();
  const rows = await env.ACCOUNTS.prepare(
    `SELECT id, role, expected_email, label, created_at, expires_at
     FROM team_invites
     WHERE team_id = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
     ORDER BY created_at DESC LIMIT 50`,
  ).bind(team.id, now).all<{ id: string; role: TeamRole; expected_email: string | null; label: string; created_at: number; expires_at: number }>()
    .catch(() => ({ results: [] }));
  return rows.results ?? [];
}

/** Revoke a pending Team Invite. */
export async function revokeTeamInvite(env: Env, actorAccountId: string, slug: string, inviteId: string) {
  const { team } = await requireTeamRole(env, slug, actorAccountId, ['owner', 'admin']);
  const now = Date.now();
  await env.ACCOUNTS.prepare(
    'UPDATE team_invites SET revoked_at = ? WHERE id = ? AND team_id = ? AND revoked_at IS NULL',
  ).bind(now, inviteId, team.id).run();
  return { revoked: true, id: inviteId };
}

/** Accept a Team Invite token (explicit recipient consent). */
export async function acceptTeamInvite(env: Env, accountId: string, accountEmail: string | null, slug: string, token: string) {
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const row = await env.ACCOUNTS.prepare(
    `SELECT i.id, i.team_id, i.role, i.expected_email, i.expires_at, i.redeemed_at, i.redeemed_by, i.revoked_at, i.created_by,
            t.slug, t.name, t.home_tendril_id
     FROM team_invites i
     JOIN teams t ON t.id = i.team_id
     WHERE i.token_hash = ? AND t.slug = ?`,
  ).bind(tokenHash, slug.toLowerCase()).first<{
    id: string; team_id: string; role: TeamRole; expected_email: string | null;
    expires_at: number; redeemed_at: number | null; redeemed_by: string | null; revoked_at: number | null;
    created_by: string; slug: string; name: string; home_tendril_id: string | null;
  }>();
  // Reopening a completed invitation is safe only while membership still exists.
  // Never recreate membership from a consumed invitation after removal.
  if (row?.redeemed_by === accountId && row.redeemed_at !== null) {
    const member = await teamMembership(env, row.team_id, accountId, now);
    if (member) return { joined: true, team_slug: row.slug, team_name: row.name, role: member.role, directory_url: `${publicBase(env)}/@${row.slug}` };
  }
  if (!row || row.revoked_at !== null || row.redeemed_at !== null || row.expires_at <= now) {
    throw new HttpError(410, 'invite_unavailable', 'This team invitation has expired, was revoked, or has already been used.');
  }
  if (row.expected_email) {
    // Check all verified emails for this account (account email + linked identity emails)
    const emails = new Set<string>();
    if (accountEmail) emails.add(accountEmail.toLowerCase());
    const idEmails = await env.ACCOUNTS.prepare(
      `SELECT lower(e.email) AS email FROM identity_emails e
       JOIN identities i ON i.provider = e.provider AND i.subject = e.subject
       WHERE i.account_id = ?`,
    ).bind(accountId).all<{ email: string }>().catch(() => ({ results: [] }));
    for (const r of idEmails.results ?? []) emails.add(r.email);
    if (!emails.has(row.expected_email.toLowerCase())) {
      throw new HttpError(403, 'wrong_invite_email', `This invitation is restricted to ${row.expected_email}. ${emails.size ? 'Sign in with that email address to join.' : 'Your account has no email address: link a sign-in that has this one.'}`);
    }
  }
  // D1 batches are transactions: membership and consumption either both commit or
  // neither does. Each statement checks the unused invite inside that transaction.
  const [, claimed] = await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare(
      `INSERT INTO team_members (team_id, account_id, role, joined_at, invited_by, expires_at)
       SELECT team_id, ?, role, ?, created_by, NULL FROM team_invites
       WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
       ON CONFLICT(team_id, account_id) DO UPDATE SET
         role = CASE WHEN team_members.role IN ('owner', 'admin') AND (team_members.expires_at IS NULL OR team_members.expires_at > ?) THEN team_members.role ELSE excluded.role END,
         expires_at = NULL`,
    ).bind(accountId, now, row.id, now, now),
    env.ACCOUNTS.prepare(
      'UPDATE team_invites SET redeemed_by = ?, redeemed_at = ? WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?',
    ).bind(accountId, now, row.id, now),
    bumpTeamRoster(env, row.team_id, now),
  ]);
  if (!claimed?.meta.changes) {
    // A concurrent retry by this recipient may have completed the transaction.
    const winner = await env.ACCOUNTS.prepare('SELECT redeemed_by FROM team_invites WHERE id = ?').bind(row.id).first<{redeemed_by: string | null}>();
    const member = winner?.redeemed_by === accountId ? await teamMembership(env, row.team_id, accountId, now) : null;
    if (!member) throw new HttpError(410, 'invite_unavailable', 'This invitation is no longer active. Ask a team manager for a new link.');
  }
  const member = await teamMembership(env, row.team_id, accountId, now);
  if (!member) throw new HttpError(410, 'invite_unavailable', 'Your team access has changed. Ask a team manager for a new invitation.');
  // The new member holds its roster role on the team's Home and pages at first sign-in
  await announceTeamRoster(env, { id: row.team_id, home: row.home_tendril_id });
  const finalRole = member.role;
  return {
    joined: true,
    team_slug: row.slug,
    team_name: row.name,
    role: finalRole,
    directory_url: `${publicBase(env)}/@${row.slug}`,
  };
}

/** Delete a team directory route (`/@<team>/<path>`). */
export async function deleteTeamRoute(env: Env, actorAccountId: string, slug: string, rawPath: string) {
  const { team } = await requireTeamRole(env, slug, actorAccountId, ['owner', 'admin']);
  const path = normalizeRoutePath(rawPath);
  await env.ACCOUNTS.prepare('DELETE FROM team_routes WHERE team_id = ? AND path = ?')
    .bind(team.id, path).run();
  return { removed: true, team: team.slug, path };
}

/** Register or update a hierarchical directory route (`/@<team>/<path>` -> `tendril_id`). */
export async function setTeamRoute(
  env: Env,
  actorAccountId: string,
  slug: string,
  input: { path: string; tendrilId: string; kind?: 'page' | 'template' },
) {
  const { team } = await requireTeamRole(env, slug, actorAccountId, ['owner', 'admin']);
  const path = normalizeRoutePath(input.path);
  if (!TENDRIL_ID_RE.test(input.tendrilId ?? '')) throw new HttpError(400, 'invalid_tendril_id', 'Valid 12-char tendrilId is required.');
  const kind = input.kind === 'template' ? 'template' : 'page';
  const page = await env.ACCOUNTS.prepare('SELECT id, owner_account, owner_team_id FROM tendrils WHERE id = ?')
    .bind(input.tendrilId).first<{ id: string; owner_account: string | null; owner_team_id: string | null }>();
  if (!page || (page.owner_team_id !== team.id && page.owner_account !== actorAccountId)) {
    throw new HttpError(403, 'forbidden', 'Only pages owned by this team or by you can be mounted on a team directory path.');
  }
  const now = Date.now();
  await env.ACCOUNTS.prepare(
    `INSERT INTO team_routes (team_id, path, tendril_id, kind, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(team_id, path) DO UPDATE SET tendril_id = excluded.tendril_id, kind = excluded.kind, updated_at = excluded.updated_at`,
  ).bind(team.id, path, input.tendrilId, kind, now, now).run();
  return {
    team: team.slug,
    path,
    tendril_id: input.tendrilId,
    kind,
    directory_url: `${publicBase(env)}/@${team.slug}/${path}`,
  };
}

/** Transfer a personal page into a Team (moving governance from one email account to the Team). */
export async function transferPageToTeam(
  env: Env,
  actorAccountId: string,
  pageId: string,
  slug: string,
  options: { path?: string; kind?: 'page' | 'template' } = {},
) {
  if (!TENDRIL_ID_RE.test(pageId)) throw new HttpError(400, 'invalid_tendril_id', 'Invalid page id.');
  const { team } = await requireTeamRole(env, slug, actorAccountId, ['owner', 'admin']);
  const page = await env.ACCOUNTS.prepare('SELECT id, owner_account, owner_team_id FROM tendrils WHERE id = ?')
    .bind(pageId).first<{ id: string; owner_account: string | null; owner_team_id: string | null }>();
  if (!page) throw new HttpError(404, 'not_found', 'Page not found.');
  if (page.owner_account !== actorAccountId && page.owner_team_id !== team.id) {
    throw new HttpError(403, 'owner_required', 'Only the page owner can transfer a page to a team.');
  }
  // Never transfer a user's canonical Personal Home or any Team Home into another team.
  const [isPersonalHome, isTeamHome] = await Promise.all([
    env.ACCOUNTS.prepare("SELECT 1 AS x FROM home_tendrils WHERE scope_kind = 'account' AND tendril_id = ?").bind(pageId).first(),
    env.ACCOUNTS.prepare('SELECT 1 AS x FROM teams WHERE home_tendril_id = ?').bind(pageId).first(),
  ]);
  if (isPersonalHome) throw new HttpError(409, 'cannot_transfer_personal_home', 'Your canonical Personal Home cannot be transferred to a team.');
  if (isTeamHome) throw new HttpError(409, 'cannot_transfer_team_home', 'A Team Home cannot be transferred to another team.');

  await env.ACCOUNTS.prepare('UPDATE tendrils SET owner_team_id = ? WHERE id = ?').bind(team.id, pageId).run();
  let route: { directory_url: string; path: string } | null = null;
  if (options.path) {
    const r = await setTeamRoute(env, actorAccountId, team.slug, { path: options.path, tendrilId: pageId, kind: options.kind });
    route = { directory_url: r.directory_url, path: r.path };
  }
  return { transferred: true, page_id: pageId, team_id: team.id, team_slug: team.slug, ...(route ? { route } : {}) };
}

/** Register or update an official template directory entry (`/templates/<name>`). */
export async function registerOfficialTemplate(
  env: Env,
  input: { name: string; tendrilId: string; logId?: string | null; title?: string; description?: string },
) {
  const name = input.name.trim().toLowerCase();
  if (!TEMPLATE_NAME_RE.test(name)) throw new HttpError(400, 'invalid_template_name', 'Invalid template name.');
  if (!TENDRIL_ID_RE.test(input.tendrilId)) throw new HttpError(400, 'invalid_tendril_id', 'Invalid tendrilId.');
  const now = Date.now();
  await env.ACCOUNTS.prepare(
    `INSERT INTO official_templates (name, tendril_id, log_id, title, description, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       tendril_id = excluded.tendril_id,
       log_id = COALESCE(excluded.log_id, official_templates.log_id),
       title = excluded.title,
       description = excluded.description,
       updated_at = excluded.updated_at`,
  ).bind(name, input.tendrilId, input.logId ?? null, (input.title || name).slice(0, 120), (input.description || '').slice(0, 280), now).run();
  return { name, tendril_id: input.tendrilId, log_id: input.logId ?? null, url: `${publicBase(env)}/templates/${name}` };
}

async function resolveTendrilBareOrigin(env: Env, tendrilId: string): Promise<string> {
  const sub = await env.ACCOUNTS.prepare('SELECT subdomain FROM page_subdomains WHERE tendril_id = ? LIMIT 1')
    .bind(tendrilId).first<{ subdomain: string }>().catch(() => null);
  return `${pageOriginForLabel(env, sub?.subdomain || tendrilId)}/`;
}

const DIRECTORY_PROXY_CSP = "sandbox; default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

/**
 * Harden any proxied tenant/upstream response served from a directory route on the main service
 * origin (`/@<team>/<path>/*`, `/templates/<name>/*`) so tenant bytes can NEVER execute scripts,
 * load workers, be framed, or send service cookies (`__Host-tendriller`) same-origin with the host.
 */
function hardenDirectoryProxyResponse(res: Response, { jsonOnly = false }: { jsonOnly?: boolean } = {}): Response {
  const headers = new Headers();
  for (const name of ['Cache-Control', 'ETag', 'Content-Length', 'Last-Modified']) {
    const val = res.headers.get(name);
    if (val) headers.set(name, val);
  }
  for (const [k, v] of Object.entries(PUBLIC_CORS_HEADERS)) headers.set(k, v);
  headers.set('Content-Security-Policy', DIRECTORY_PROXY_CSP);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
  headers.set('Referrer-Policy', 'no-referrer');
  if (jsonOnly) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
  } else {
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('Content-Disposition', 'attachment');
  }
  return new Response(res.body, { status: res.status, headers });
}

/** Proxy a read-only public (`openRead`) sub-request from a directory route to the target DO with inert sandboxed CORS headers. */
async function proxyPublicDirectorySubpath(env: Env, req: Request, url: URL, tendrilId: string, subPath: string): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { ...PUBLIC_CORS_HEADERS, 'Cache-Control': 'public, max-age=600' } });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'method_not_allowed', 'Directory proxy endpoints are read-only.');
  }
  if (!subPath.startsWith('_publications/')) throw new HttpError(404, 'not_found');
  if (!(await checkRate(env.PAGE_RATE, tendrilId))) {
    throw new HttpError(429, 'rate_limited', 'Too many requests for this page.');
  }

  const bareOrigin = await resolveTendrilBareOrigin(env, tendrilId);
  const stub = env.TENDRIL.get(env.TENDRIL.idFromName(tendrilId));
  const res = await stub.fetch(new Request(`https://tendril.internal/page${url.search}`, {
    method: req.method,
    headers: {
      Accept: req.headers.get('Accept') || '*/*',
      'x-tendril-bare': '1',
      'x-tendril-origin': new URL(bareOrigin).origin,
      'x-tendril-base': '/',
      'x-tendril-rest': encodeURIComponent(subPath),
      'x-tendril-id': tendrilId,
      'x-tendril-kind': 'page',
      'x-tendril-raw-asset': '1',
    },
  }));
  if (res.headers.get(PAGE_ACCESS_HEADER_NAME) || res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel();
    return json({ error: { code: 'not_found', message: 'Not found' } }, 404, { 'Cache-Control': 'no-store' });
  }
  return hardenDirectoryProxyResponse(res, { jsonOnly: false });
}

/**
 * Directory-Tree URL Router (`/templates`, `/templates/<name>[/...]`, `/@<team>`, `/@<team>/<path>[/...]`).
 * Returns `null` if the path is not a directory route.
 */
export async function routeDirectoryUrl(req: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  const isDirectoryPath = path === '/templates' || path.startsWith('/templates/') || path.startsWith('/@');
  if (!isDirectoryPath) return null;
  if (req.method !== 'OPTIONS' && !(await checkRate(env.PAGE_RATE, `dir:${clientIp(req)}`))) {
    return json({ error: { code: 'rate_limited', message: 'Too many directory requests.' } }, 429, HEADERS);
  }

  // 1. Canonical Official Template Directory (`/templates` and `/templates/<name>[/...]`)
  if (path === '/templates' || path === '/templates/') {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: PUBLIC_CORS_HEADERS });
    if (req.method !== 'GET' && req.method !== 'HEAD') return null;
    const rows = env.ACCOUNTS
      ? (await env.ACCOUNTS.prepare('SELECT name, tendril_id, log_id, title, description, updated_at FROM official_templates ORDER BY name ASC')
          .all<{ name: string; tendril_id: string; log_id: string | null; title: string; description: string; updated_at: number }>()
          .catch(() => ({ results: [] }))).results ?? []
      : [];
    const origin = publicBase(env);
    const items = await Promise.all(rows.map(async r => ({
      name: r.name,
      title: r.title,
      description: r.description,
      tendril_id: r.tendril_id,
      log_id: r.log_id,
      directory_url: `${origin}/templates/${r.name}`,
      origin_url: await resolveTendrilBareOrigin(env, r.tendril_id),
      updated_at: r.updated_at,
    })));
    return json({ format: 'tendriller-template-directory/v1', templates: items }, 200, {
      ...PUBLIC_CORS_HEADERS,
      'Cache-Control': 'public, max-age=30',
    });
  }

  const tplMatch = /^\/templates\/([a-z0-9][a-z0-9-]{0,47})(?:\/(.*))?$/u.exec(path);
  if (tplMatch) {
    const name = tplMatch[1]!;
    const rest = (tplMatch[2] || '').replace(/^\/+/u, '');
    const row = env.ACCOUNTS
      ? await env.ACCOUNTS.prepare('SELECT tendril_id, log_id FROM official_templates WHERE name = ? LIMIT 1')
          .bind(name).first<{ tendril_id: string; log_id: string | null }>().catch(() => null)
      : null;
    if (!row) {
      // Built-in fallback for `/templates/home`: serve the host's versioned home-bundle manifest cleanly!
      if (name === 'home' && (!rest || rest === '_tendril/upstream/release')) {
        const origin = publicBase(env);
        if (!rest) {
          return new Response(null, { status: 302, headers: { Location: `${origin}/_tendril/home-bundle/manifest.json`, ...PUBLIC_CORS_HEADERS } });
        }
        if (env.ASSETS) {
          const res = await env.ASSETS.fetch(new Request(`${origin}/_tendril/home-bundle/manifest.json`));
          return hardenDirectoryProxyResponse(res, { jsonOnly: true });
        }
      }
      return json({ error: { code: 'template_not_found', message: `Official template "${name}" is not registered.` } }, 404, PUBLIC_CORS_HEADERS);
    }
    if (rest) {
      try { return await proxyPublicDirectorySubpath(env, req, url, row.tendril_id, rest); }
      catch (err) { return toErrorResponse(err); }
    }
    const bareOrigin = await resolveTendrilBareOrigin(env, row.tendril_id);
    return new Response(null, {
      status: 302,
      headers: { Location: bareOrigin, 'Cache-Control': 'public, max-age=30', ...PUBLIC_CORS_HEADERS },
    });
  }

  // 2. Team Directory Tree (`/@<team>` and `/@<team>/<path>[/...]`)
  const teamMatch = /^\/@([a-z0-9][a-z0-9-]{1,39})(?:\/(.*))?$/u.exec(path);
  if (!teamMatch) return null;
  if (!env.ACCOUNTS) return json({ error: { code: 'unavailable' } }, 503);

  const slug = teamMatch[1]!;
  const rest = (teamMatch[2] || '').replace(/^\/+|\/+$/gu, '');
  const team = await env.ACCOUNTS.prepare('SELECT id, slug, home_tendril_id FROM teams WHERE slug = ? LIMIT 1')
    .bind(slug).first<{ id: string; slug: string; home_tendril_id: string | null }>().catch(() => null);
  if (!team) {
    return json({ error: { code: 'team_not_found', message: `Team "@${slug}" was not found.` } }, 404, { 'Cache-Control': 'no-store' });
  }

  // `/@<team>` -> redirect to Team Home's isolated origin (preserving per-origin E2EE isolation!)
  if (!rest) {
    if (!team.home_tendril_id) return json({ error: { code: 'team_home_missing' } }, 404);
    const origin = publicBase(env);
    return new Response(null, {
      status: 302,
      headers: { Location: `${origin}/auth/page?tendril=${encodeURIComponent(team.home_tendril_id)}&bare=1`, 'Cache-Control': 'private, no-store' },
    });
  }

  // Check if rest ends with a public proxy subpath (`<routePath>/_publications/...`)
  const proxyIdx = rest.search(/(?:^|\/)(?:_tendril\/|_publications\/)/u);
  const routeKey = (proxyIdx >= 0 ? rest.slice(0, proxyIdx) : rest).replace(/^\/+|\/+$/gu, '').toLowerCase();
  const subPath = proxyIdx >= 0 ? rest.slice(proxyIdx).replace(/^\/+/u, '') : '';

  const routeRow = routeKey
    ? await env.ACCOUNTS.prepare('SELECT tendril_id, kind FROM team_routes WHERE team_id = ? AND path = ? LIMIT 1')
        .bind(team.id, routeKey).first<{ tendril_id: string; kind: string }>().catch(() => null)
    : null;
  const targetTid = routeRow?.tendril_id ?? (!routeKey ? team.home_tendril_id : null);
  if (!targetTid) {
    return json({ error: { code: 'team_route_not_found', message: `No page mounted at /@${slug}/${routeKey}.` } }, 404, { 'Cache-Control': 'no-store' });
  }
  if (subPath) {
    try { return await proxyPublicDirectorySubpath(env, req, url, targetTid, subPath); }
    catch (err) { return toErrorResponse(err); }
  }
  const origin = publicBase(env);
  const destination = routeRow?.kind === 'template'
    ? await resolveTendrilBareOrigin(env, targetTid)
    : `${origin}/auth/page?tendril=${encodeURIComponent(targetTid)}&bare=1`;
  return new Response(null, { status: 302, headers: { Location: destination, 'Cache-Control': 'private, no-store' } });
}

/** Handle `/api/teams*` authenticated service API routes. */
export async function handleTeamsApiRoute(req: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path !== '/api/teams' && !path.startsWith('/api/teams/')) return null;
  if (!env.ACCOUNTS) return json({ error: { code: 'unavailable' } }, 503);
  const session = await serviceSession(req, env).catch(() => null);
  if (!session) return json({ error: { code: 'auth_required', message: 'Sign in to manage teams.' } }, 401, HEADERS);
  if (session.suspendedAt) return json({ error: { code: 'suspended' } }, 403, HEADERS);
  if (!(await checkRate(env.ACCOUNT_RATE, `teams:${session.accountId}`))) {
    return json({ error: { code: 'rate_limited', message: 'Too many team API requests.' } }, 429, HEADERS);
  }
  const m = req.method;
  if (m !== 'GET' && m !== 'HEAD') {
    if (req.headers.get('Origin') && req.headers.get('Origin') !== url.origin) {
      return json({ error: { code: 'bad_origin' } }, 403, HEADERS);
    }
    await requireWritesOpen(env);
  }
  try {
    return await dispatchTeamsAction(env, req, path.slice('/api/'.length), session.accountId);
  } catch (err) {
    return toErrorResponse(err);
  }
}

/** Shared dispatcher for both `/api/teams*` and Home's `_tendril/account/teams*`. */
export async function dispatchTeamsAction(env: Env, req: Request, sub: string, accountId: string): Promise<Response> {
  const m = req.method;
  if (sub === 'teams' && m === 'GET') {
    return json({ teams: await listAccountTeams(env, accountId) }, 200, HEADERS);
  }
  if (sub === 'teams' && m === 'POST') {
    if (!(await checkRate(env.CREATE_RATE, `team-create:${accountId}`))) {
      throw new HttpError(429, 'rate_limited', 'Too many teams created recently. Try again shortly.');
    }
    const body = await readJson(req, 4096);
    if (!isPlainObject(body)) throw new HttpError(400, 'bad_request', 'Expected JSON object.');
    const created = await createTeam(env, accountId, {
      slug: String(body.slug ?? ''),
      name: typeof body.name === 'string' ? body.name : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      externalOrgScope: typeof body.externalOrgScope === 'string' ? body.externalOrgScope : null,
    });
    return json({ team: created }, 201, HEADERS);
  }

  const releases = /^teams\/([a-z0-9][a-z0-9-]{1,39})\/releases$/.exec(sub);
  if (releases) {
    const { team } = await requireTeamRole(env, releases[1]!, accountId, ['owner']);
    if (m === 'POST' && req.headers.get('origin') !== new URL(req.url).origin && !req.url.startsWith('https://tendril.internal/'))
      throw new HttpError(403,'bad_origin');
    return manageReleases(env, team.id, accountId, req);
  }
  const detailMatch = /^teams\/([a-z0-9][a-z0-9-]{1,39})$/u.exec(sub);
  if (detailMatch && m === 'GET') {
    const detail = await getTeamDetail(env, accountId, detailMatch[1]!);
    const canAdmin = detail.team.my_role === 'owner' || detail.team.my_role === 'admin';
    const invites = canAdmin ? await listTeamInvites(env, accountId, detailMatch[1]!) : [];
    return json({ ...detail, invites, serviceOrigin: publicBase(env) }, 200, HEADERS);
  }
  if (detailMatch && m === 'PATCH') {
    const body = await readJson(req, 4096);
    if (!isPlainObject(body)) throw new HttpError(400, 'bad_request', 'Expected JSON object.');
    return json(await updateTeam(env, accountId, detailMatch[1]!, {
      name: typeof body.name === 'string' ? body.name : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
    }), 200, HEADERS);
  }
  if (detailMatch && m === 'DELETE') {
    return json(await deleteTeam(env, accountId, detailMatch[1]!), 200, HEADERS);
  }

  const invitesMatch = /^teams\/([a-z0-9][a-z0-9-]{1,39})\/invites$/u.exec(sub);
  if (invitesMatch && m === 'GET') {
    return json({ invites: await listTeamInvites(env, accountId, invitesMatch[1]!) }, 200, HEADERS);
  }
  if (invitesMatch && m === 'POST') {
    const body = await readJson(req, 4096);
    if (!isPlainObject(body)) throw new HttpError(400, 'bad_request', 'Expected JSON object.');
    return json({
      invite: await createTeamInvite(env, accountId, invitesMatch[1]!, {
        role: typeof body.role === 'string' ? body.role : undefined,
        email: typeof body.email === 'string' ? body.email : null,
        label: typeof body.label === 'string' ? body.label : '',
        expiresInHours: typeof body.expiresInHours === 'number' ? body.expiresInHours : undefined,
      }),
    }, 201, HEADERS);
  }

  const revokeInviteMatch = /^teams\/([a-z0-9][a-z0-9-]{1,39})\/invites\/([^/]+)$/u.exec(sub);
  if (revokeInviteMatch && m === 'DELETE') {
    return json(await revokeTeamInvite(env, accountId, revokeInviteMatch[1]!, decodeURIComponent(revokeInviteMatch[2]!)), 200, HEADERS);
  }

  const membersMatch = /^teams\/([a-z0-9][a-z0-9-]{1,39})\/members$/u.exec(sub);
  if (membersMatch && m === 'POST') {
    const body = await readJson(req, 4096);
    if (!isPlainObject(body)) throw new HttpError(400, 'bad_request', 'Expected JSON object.');
    return json(await upsertTeamMember(env, accountId, membersMatch[1]!, {
      accountId: typeof body.accountId === 'string' ? body.accountId : undefined,
      role: typeof body.role === 'string' ? body.role : undefined,
      expiresAt: typeof body.expiresAt === 'number' ? body.expiresAt : null,
      homeLogId: typeof body.homeLogId === 'string' ? body.homeLogId : null,
    }), 200, HEADERS);
  }

  const removeMemberMatch = /^teams\/([a-z0-9][a-z0-9-]{1,39})\/members\/([^/]+)$/u.exec(sub);
  if (removeMemberMatch && m === 'DELETE') {
    return json(await removeTeamMember(env, accountId, removeMemberMatch[1]!, decodeURIComponent(removeMemberMatch[2]!)), 200, HEADERS);
  }

  const routesMatch = /^teams\/([a-z0-9][a-z0-9-]{1,39})\/routes$/u.exec(sub);
  if (routesMatch && m === 'POST') {
    const body = await readJson(req, 4096);
    if (!isPlainObject(body)) throw new HttpError(400, 'bad_request', 'Expected JSON object.');
    return json(await setTeamRoute(env, accountId, routesMatch[1]!, {
      path: String(body.path ?? ''),
      tendrilId: String(body.tendrilId ?? body.tendril_id ?? ''),
      kind: body.kind === 'template' ? 'template' : 'page',
    }), 200, HEADERS);
  }

  const deleteRouteMatch = /^teams\/([a-z0-9][a-z0-9-]{1,39})\/routes\/(.+)$/u.exec(sub);
  if (deleteRouteMatch && m === 'DELETE') {
    return json(await deleteTeamRoute(env, accountId, deleteRouteMatch[1]!, decodeURIComponent(deleteRouteMatch[2]!)), 200, HEADERS);
  }

  const transferMatch = /^teams\/([a-z0-9][a-z0-9-]{1,39})\/transfer$/u.exec(sub);
  if (transferMatch && m === 'POST') {
    const body = await readJson(req, 4096);
    if (!isPlainObject(body)) throw new HttpError(400, 'bad_request', 'Expected JSON object.');
    return json(await transferPageToTeam(env, accountId, String(body.pageId ?? body.page_id ?? ''), transferMatch[1]!, {
      path: typeof body.path === 'string' && body.path.trim() ? body.path.trim() : undefined,
      kind: body.kind === 'template' ? 'template' : 'page',
    }), 200, HEADERS);
  }

  throw new HttpError(404, 'not_found');
}

/** Handle `/_tendril/team/*` requests made by a Team Home browser session. */
export async function handleTeamHomeRequest(
  t: Tendril,
  req: Request,
  _url: URL,
  sub: string,
  principal: Principal,
): Promise<Response> {
  if (principal.kind !== 'page' || !principal.accountId || principal.openPublic) {
    throw new HttpError(403, 'team_signin_required', 'Sign in as a team member to manage this Team Home.');
  }
  if (!t.env.ACCOUNTS) throw new HttpError(503, 'unavailable', 'Accounts database is not configured.');
  const team = await t.env.ACCOUNTS.prepare('SELECT id, slug FROM teams WHERE home_tendril_id = ? LIMIT 1')
    .bind(t.tid).first<{ id: string; slug: string }>();
  if (!team) throw new HttpError(403, 'team_home_required', 'This endpoint is only available on a Team Home.');
  const rest = sub.slice('team/'.length);
  if (rest === 'overview' && req.method === 'GET') {
    return dispatchTeamsAction(t.env, req, `teams/${team.slug}`, principal.accountId);
  }
  if (rest === 'settings' && req.method === 'PATCH') {
    return dispatchTeamsAction(t.env, req, `teams/${team.slug}`, principal.accountId);
  }
  if (rest === '' && req.method === 'DELETE') {
    return dispatchTeamsAction(t.env, req, `teams/${team.slug}`, principal.accountId);
  }
  return dispatchTeamsAction(t.env, req, `teams/${team.slug}/${rest}`, principal.accountId);
}

/** Friendly HTML + POST handler for `/team/invite/<slug>/<token>` (consent-based team join). */
export async function routeTeamInvite(req: Request, env: Env, url: URL): Promise<Response | null> {
  const m = /^\/team\/invite\/([a-z0-9][a-z0-9-]{1,39})\/([A-Za-z0-9_-]{16,96})$/u.exec(url.pathname);
  if (!m) return null;
  if (!env.ACCOUNTS) return json({ error: { code: 'unavailable' } }, 503);
  const ip = clientIp(req);
  if (!(await checkRate(env.AUTH_RATE, `team-invite:${ip}`))) {
    if (req.headers.get('Accept')?.includes('application/json')) {
      return json({ error: { code: 'rate_limited', message: 'Too many invitation requests. Try again shortly.' } }, 429, HEADERS);
    }
    return servicePage('Too many requests', '<section class="card"><h1>Too many requests</h1><p class="lead">Please wait a moment and try this invitation link again.</p></section>', '', 429);
  }
  const slug = m[1]!;
  const token = m[2]!;
  const session = await serviceSession(req, env).catch(() => null);

  if (req.method === 'POST') {
    if (req.headers.get('Origin') && req.headers.get('Origin') !== url.origin) {
      return json({ error: { code: 'bad_origin' } }, 403, HEADERS);
    }
    if (!session) {
      return new Response(null, { status: 303, headers: { Location: `/auth?return_to=${encodeURIComponent(url.pathname)}`, 'Cache-Control': 'no-store' } });
    }
    await requireWritesOpen(env);
    try {
      const joined = await acceptTeamInvite(env, session.accountId, session.email ?? null, slug, token);
      if (req.headers.get('Accept')?.includes('application/json')) return json(joined, 200, HEADERS);
      return new Response(null, { status: 303, headers: { Location: `/@${encodeURIComponent(joined.team_slug)}`, 'Cache-Control': 'no-store' } });
    } catch (err) {
      if (err instanceof HttpError && (err.status === 404 || err.status === 403 || err.status === 410)) {
        await checkRate(env.FAILED_AUTH_RATE, `team-invite:${ip}`);
      }
      if (req.headers.get('Accept')?.includes('application/json')) return toErrorResponse(err);
      const msg = err instanceof HttpError ? err.message : 'Could not accept this team invitation.';
      const status = err instanceof HttpError ? err.status : 500;
      const recovery = err instanceof HttpError && err.code === 'wrong_invite_email'
        ? `<h2>Use the invited account</h2>${renderAuthControls(env, url.pathname, { compact: true })}`
        : status >= 500 ? `<form method="post" action="${escapeHtml(url.pathname)}"><button class="button" type="submit">Try joining again</button></form>` : '';
      return servicePage('Team invitation', `<section class="card"><span class="eyebrow">Team invitation</span><h1>${status >= 500 ? 'We could not finish joining' : 'Invitation needs attention'}</h1><p class="lead">${escapeHtml(msg)}</p>${recovery}<div class="actions"><a class="button" href="/home">Go to My Home</a></div></section>`, '', status);
    }
  }

  if (req.method !== 'GET') return json({ error: { code: 'method_not_allowed' } }, 405);
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const invite = await env.ACCOUNTS.prepare(
    `SELECT i.team_id, i.role, i.expected_email, i.label, i.expires_at, i.redeemed_at, i.redeemed_by, i.revoked_at, t.name, t.slug
     FROM team_invites i
     JOIN teams t ON t.id = i.team_id
     WHERE i.token_hash = ? AND t.slug = ?`,
  ).bind(tokenHash, slug.toLowerCase()).first<{
    team_id: string; role: TeamRole; expected_email: string | null; label: string;
    expires_at: number; redeemed_at: number | null; redeemed_by: string | null; revoked_at: number | null;
    name: string; slug: string;
  }>();
  if (session && invite?.redeemed_by === session.accountId && invite.redeemed_at !== null && await teamMembership(env, invite.team_id, session.accountId, now)) {
    return servicePage(`Open ${invite.name}`, `<section class="card"><h1>You’ve joined ${escapeHtml(invite.name)}</h1><p class="lead">Your invitation has already been accepted.</p><div class="actions"><a class="button" href="/@${encodeURIComponent(invite.slug)}">Open Team Home</a><a class="button ghost" href="/home">My Home</a></div></section>`);
  }
  if (!invite || invite.revoked_at !== null || invite.redeemed_at !== null || invite.expires_at <= now) {
    await checkRate(env.FAILED_AUTH_RATE, `team-invite:${ip}`);
    return servicePage('Team invitation', `<section class="card"><span class="eyebrow">Team invitation</span><h1>This invitation is no longer active</h1><p class="lead">Ask a team admin for a fresh invite link.</p><div class="actions"><a class="button" href="/home">Go to My Home</a></div></section>`, '', 410);
  }
  const emailHint = invite.expected_email
    ? `<p class="muted">Restricted to <code>${escapeHtml(invite.expected_email)}</code>.</p>`
    : '';
  if (!session) {
    const controls = renderAuthControls(env, url.pathname, { expectedEmail: invite.expected_email, compact: true });
    return servicePage(`Join ${invite.name}`, `<section class="card"><span class="eyebrow">Team invitation</span><h1>Join ${escapeHtml(invite.name)}</h1><p class="lead">You’ve been invited to join <strong>@${escapeHtml(invite.slug)}</strong> as a <strong>${escapeHtml(invite.role)}</strong>.</p>${emailHint}${controls}</section>`);
  }
  const signedInAs = session.email ? `<p class="fine">Signed in as <code>${escapeHtml(session.email)}</code>.</p>` : '';
  return servicePage(`Join ${invite.name}`, `<section class="card"><span class="eyebrow">Team invitation</span><h1>Join ${escapeHtml(invite.name)}</h1><p class="lead">You’ve been invited to join <strong>@${escapeHtml(invite.slug)}</strong> as a <strong>${escapeHtml(invite.role)}</strong>.</p>${emailHint}${signedInAs}<div class="actions"><form class="inline-form" method="post" action="${escapeHtml(url.pathname)}"><button class="button" type="submit">Accept &amp; open Team Home</button></form><a class="button ghost" href="/home">Not now</a></div></section>`);
}
