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
import { HttpError, isPlainObject, json, readJson, toErrorResponse } from './http';
import { newTendrilId, TENDRIL_ID_RE } from './ids';
import { serviceSession } from './accounts/auth';
import { requireWritesOpen } from './service-state';
import { provisionTeamHomeWithSteward, type StewardMode } from './steward';
import { PUBLIC_CORS_HEADERS, withPublicCors } from './upstream-hints';
import { pageOriginForLabel, publicBase } from './urls';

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
  const team = await env.ACCOUNTS.prepare(
    'SELECT id, slug, name, description, home_tendril_id, home_log_id, plan, external_org_scope, created_at FROM teams WHERE slug = ?',
  ).bind(slug.toLowerCase()).first<{
    id: string; slug: string; name: string; description: string;
    home_tendril_id: string | null; home_log_id: string | null;
    plan: string; external_org_scope: string | null; created_at: number;
  }>();
  if (!team) throw new HttpError(404, 'team_not_found', `Team "${slug}" was not found.`);
  const mem = await teamMembership(env, team.id, accountId);
  if (!mem || !allowed.includes(mem.role)) {
    throw new HttpError(403, 'team_permission_required', 'You do not have permission to manage this team.');
  }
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
  input: { slug: string; name?: string; description?: string; mode?: StewardMode; externalOrgScope?: string | null },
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
    mode: input.mode === 'exit-after-first' ? 'exit-after-first' : 'stay',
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
  ]);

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
    home_open_url: home.open_url,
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
      `SELECT tm.account_id, tm.role, tm.home_log_id, tm.joined_at, tm.expires_at, a.email
       FROM team_members tm
       JOIN accounts a ON a.id = tm.account_id
       WHERE tm.team_id = ? AND (tm.expires_at IS NULL OR tm.expires_at > ?)
       ORDER BY tm.joined_at ASC`,
    ).bind(team.id, now).all<{ account_id: string; role: TeamRole; home_log_id: string | null; joined_at: number; expires_at: number | null; email: string | null }>(),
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

/** Add or update a member on a Team (by email or accountId, with optional expires_at & home_log_id). */
export async function upsertTeamMember(
  env: Env,
  actorAccountId: string,
  slug: string,
  input: { accountId?: string; email?: string; role?: string; expiresAt?: number | null; homeLogId?: string | null },
) {
  const { team } = await requireTeamRole(env, slug, actorAccountId, ['owner', 'admin']);
  const role: TeamRole = VALID_ROLES.has(input.role as TeamRole) ? (input.role as TeamRole) : 'member';
  let targetAccountId = typeof input.accountId === 'string' && input.accountId.trim() ? input.accountId.trim() : null;
  if (!targetAccountId && typeof input.email === 'string' && input.email.trim()) {
    const email = input.email.trim().toLowerCase();
    const row = await env.ACCOUNTS.prepare('SELECT id FROM accounts WHERE lower(email) = ? LIMIT 1')
      .bind(email).first<{ id: string }>();
    if (!row) throw new HttpError(404, 'account_not_found', `No Tendriller account found for ${email}.`);
    targetAccountId = row.id;
  }
  if (!targetAccountId) throw new HttpError(400, 'member_required', 'Provide an accountId or email address.');

  const now = Date.now();
  const expiresAt = typeof input.expiresAt === 'number' && Number.isFinite(input.expiresAt) && input.expiresAt > now
    ? Math.floor(input.expiresAt)
    : null;
  const homeLogId = typeof input.homeLogId === 'string' && HEX64_RE.test(input.homeLogId) ? input.homeLogId : null;

  await env.ACCOUNTS.prepare(
    `INSERT INTO team_members (team_id, account_id, role, home_log_id, joined_at, invited_by, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(team_id, account_id) DO UPDATE SET
       role = excluded.role,
       home_log_id = COALESCE(excluded.home_log_id, team_members.home_log_id),
       expires_at = excluded.expires_at`,
  ).bind(team.id, targetAccountId, role, homeLogId, now, actorAccountId, expiresAt).run();

  return { added: true, team_id: team.id, account_id: targetAccountId, role, expires_at: expiresAt, home_log_id: homeLogId };
}

/** Remove a member from a Team (enforces last-owner/admin protection). */
export async function removeTeamMember(env: Env, actorAccountId: string, slug: string, targetAccountId: string) {
  const { team, role } = await requireTeamRole(env, slug, actorAccountId, ['owner', 'admin', 'member', 'billing']);
  const isSelf = actorAccountId === targetAccountId;
  if (!isSelf && role !== 'owner' && role !== 'admin') {
    throw new HttpError(403, 'team_admin_required', 'Only team owners or admins can remove other members.');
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
  await env.ACCOUNTS.prepare('DELETE FROM team_members WHERE team_id = ? AND account_id = ?')
    .bind(team.id, targetAccountId).run();
  return { removed: true, team_id: team.id, account_id: targetAccountId };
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
  // Never transfer a user's canonical Personal Home into a team.
  const isPersonalHome = await env.ACCOUNTS.prepare(
    "SELECT 1 AS x FROM home_tendrils WHERE scope_kind = 'account' AND tendril_id = ?",
  ).bind(pageId).first();
  if (isPersonalHome) throw new HttpError(409, 'cannot_transfer_personal_home', 'Your canonical Personal Home cannot be transferred to a team.');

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

/** Proxy a read-only public (`openRead`) sub-request from a directory route to the target DO with CORS. */
async function proxyPublicDirectorySubpath(env: Env, req: Request, url: URL, tendrilId: string, subPath: string): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { ...PUBLIC_CORS_HEADERS, 'Cache-Control': 'public, max-age=600' } });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'method_not_allowed', 'Directory proxy endpoints are read-only.');
  }
  const allowedSub = subPath === '_tendril/upstream/release'
    || subPath === '_tendril/application'
    || subPath.startsWith('_publications/')
    || subPath.startsWith('_tendril/cas/');
  if (!allowedSub) throw new HttpError(404, 'not_found');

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
    },
  }));
  if (res.headers.get('X-Tendril-Access')) {
    await res.body?.cancel();
    return json({ error: { code: 'not_found', message: 'Not found' } }, 404, { 'Cache-Control': 'no-store' });
  }
  return withPublicCors(res);
}

/**
 * Directory-Tree URL Router (`/templates`, `/templates/<name>[/...]`, `/@<team>`, `/@<team>/<path>[/...]`).
 * Returns `null` if the path is not a directory route.
 */
export async function routeDirectoryUrl(req: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;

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
      release_url: `${origin}/templates/${r.name}/_tendril/upstream/release`,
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
          return withPublicCors(res);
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

  // Check if rest ends with a public proxy subpath (`<routePath>/_tendril/upstream/release`, etc.)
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
    const body = await readJson(req, 4096);
    if (!isPlainObject(body)) throw new HttpError(400, 'bad_request', 'Expected JSON object.');
    const created = await createTeam(env, accountId, {
      slug: String(body.slug ?? ''),
      name: typeof body.name === 'string' ? body.name : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      mode: body.mode === 'exit-after-first' ? 'exit-after-first' : 'stay',
      externalOrgScope: typeof body.externalOrgScope === 'string' ? body.externalOrgScope : null,
    });
    return json({ team: created }, 201, HEADERS);
  }

  const detailMatch = /^teams\/([a-z0-9][a-z0-9-]{1,39})$/u.exec(sub);
  if (detailMatch && m === 'GET') {
    return json(await getTeamDetail(env, accountId, detailMatch[1]!), 200, HEADERS);
  }

  const membersMatch = /^teams\/([a-z0-9][a-z0-9-]{1,39})\/members$/u.exec(sub);
  if (membersMatch && m === 'POST') {
    const body = await readJson(req, 4096);
    if (!isPlainObject(body)) throw new HttpError(400, 'bad_request', 'Expected JSON object.');
    return json(await upsertTeamMember(env, accountId, membersMatch[1]!, {
      accountId: typeof body.accountId === 'string' ? body.accountId : undefined,
      email: typeof body.email === 'string' ? body.email : undefined,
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
