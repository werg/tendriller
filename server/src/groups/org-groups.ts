/**
 * GitHub organizations and teams and Google Workspace domains, as pages admit by them.
 *
 * A page's rules are its log's grants to `org:<kind>:<id>` (set by an administrator, `app.grant`),
 * mirrored into `onlog_group_rules`. An account's verified groups reach the log inside its join
 * attestation (`/log/attest`), so a member of a ruled group joins with the rule's role. Each sign-in
 * confirms a membership for `MEMBERSHIP_DAYS`; it ends when GitHub says so (its webhook, or a plain
 * "not a member" at a sign-in) or when no sign-in confirmed it in time. An error, an empty list, a
 * missing permission or a renamed organization ends nothing. What ends then: org-members.ts.
 */
import type { Env } from '../env';
import type { Tendril } from '../tendril';
import type { PagePrincipal } from '../access';
import { addActivity } from '../activity';
import { closeEndedSignals } from '../log-service';
import { HttpError, json, readBody } from '../http';
import { TENDRIL_ID_RE } from '../ids';
import { serviceSession } from '../accounts/auth';
import { requireTeamOrgEntitlement } from '../oauth-outbound/entitlements';
import { verifyHmacSha256 } from '../oauth-outbound/crypto';
import { endedMemberships, lostThePage, noteOrgVisitor, worthTelling, type EndedMembership } from './org-members';
import { LEVEL, type Level } from '../log-authority';

export const GROUP_ID_RE = /^(?:google-domain:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+|github-org:[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?|github-team:[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9][a-z0-9_-]{0,99})$/;
const CONSUMER_GOOGLE_DOMAINS = new Set(['gmail.com', 'googlemail.com']);
/** How long a sign-in confirms a membership. */
export const MEMBERSHIP_DAYS = 30;
const MEMBERSHIP_TTL_MS = MEMBERSHIP_DAYS * 24 * 60 * 60_000;

export type GroupRole = 'reader' | 'writer' | 'admin';

export interface PageGroupRule {
  readonly ruleId: string;
  readonly group: string;
  readonly role: GroupRole;
  readonly label?: string;
}

/** A group the provider says the person belongs to: its name, and the provider's own id, which a rename keeps. */
interface VerifiedGroup { readonly name: string; readonly providerId: string | null }

/**
 * Write the memberships a sign-in verified, each good for `MEMBERSHIP_TTL_MS`, and move their end on
 * every page that knows the account by them: what the host refused since one ended works again. A
 * group renamed at the provider keeps the name the pages' rules use.
 */
async function renewMemberships(env: Env, provider: 'github' | 'google', subject: string, accountId: string, groups: ReadonlyMap<string, VerifiedGroup>, now: number): Promise<void> {
  if (!groups.size) return;
  const rows = [...groups].map(([group, g]) => [group, g.name, g.providerId]);
  const ids = rows.flatMap(([, , id]) => id === null ? [] : [id]);
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare(`INSERT INTO identity_groups (provider, subject, account_id, group_id, display_name, provider_id, verified_at, expires_at)
      SELECT ?1, ?2, ?3, r.value->>0, r.value->>1, r.value->>2, ?5, ?6 FROM json_each(?4) r WHERE true
      ON CONFLICT(provider, subject, group_id) DO UPDATE SET account_id = excluded.account_id, display_name = excluded.display_name,
        provider_id = excluded.provider_id, verified_at = excluded.verified_at, expires_at = excluded.expires_at, left_at = NULL`)
      .bind(provider, subject, accountId, JSON.stringify(rows), now, now + MEMBERSHIP_TTL_MS),
    env.ACCOUNTS.prepare(`UPDATE identity_groups SET verified_at = ?4, expires_at = ?5, left_at = NULL
      WHERE provider = ?1 AND subject = ?2 AND provider_id IN (SELECT value FROM json_each(?3))`).bind(provider, subject, JSON.stringify(ids), now, now + MEMBERSHIP_TTL_MS),
    movePageEnds(env, accountId),
  ]);
}

/** Give the account's rows on its pages the ends its verified memberships have now. */
function movePageEnds(env: Env, accountId: string): D1PreparedStatement {
  const latest = `SELECT expires_at, left_at FROM identity_groups g WHERE g.account_id = page_org_members.account_id AND g.group_id = page_org_members.group_id`;
  return env.ACCOUNTS.prepare(`UPDATE page_org_members SET (ends_at, left_at) = (${latest} ORDER BY expires_at DESC LIMIT 1)
    WHERE account_id = ? AND EXISTS (${latest}) AND (ends_at, left_at) IS NOT (${latest} ORDER BY expires_at DESC LIMIT 1) RETURNING page_id, ends_at`).bind(accountId);
}

/**
 * The account left groups, as the provider said in so many words. The host stops serving what they
 * gave it on every page that knows it by them, and those pages (no others) end its sign-in there.
 * Answers how many pages were told.
 */
async function endMemberships(env: Env, subject: string, accountId: string, groups: readonly string[], now: number): Promise<number> {
  if (!groups.length) return 0;
  const [, moved] = await env.ACCOUNTS.batch<{ page_id: string; ends_at: number }>([
    env.ACCOUNTS.prepare(`UPDATE identity_groups SET expires_at = MIN(expires_at, ?1), left_at = COALESCE(left_at, ?1)
      WHERE provider = 'github' AND subject = ?2 AND group_id IN (SELECT value FROM json_each(?3))`).bind(now, subject, JSON.stringify(groups)),
    movePageEnds(env, accountId),
  ]);
  const pages = [...new Set((moved?.results ?? []).filter(r => r.ends_at <= now && TENDRIL_ID_RE.test(r.page_id)).map(r => r.page_id))];
  let told = 0;
  for (let i = 0; i < pages.length; i += 6) {
    await Promise.all(pages.slice(i, i + 6).map(async page => {
      try {
        const res = await env.TENDRIL.get(env.TENDRIL.idFromName(page)).fetch(new Request('https://tendril.internal/org-departure', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'x-tendril-id': page }, body: JSON.stringify({ account_id: accountId }),
        }));
        await res.body?.cancel();
        if (res.ok) told++;
      } catch (error) { console.error('A page did not hear of an ended membership; the log service refuses it all the same', page, error); }
    }));
  }
  return told;
}

/** Record a verified Google Workspace hosted domain (`hd` claim) on sign-in. A sign-in without it ends nothing: the membership runs out. */
export async function recordGoogleWorkspaceDomain(
  env: Env,
  subject: string,
  accountId: string,
  hostedDomain: string | null | undefined,
  now = Date.now(),
): Promise<void> {
  if (!env.ACCOUNTS) return;
  const domain = typeof hostedDomain === 'string' ? hostedDomain.trim().toLowerCase() : '';
  if (!domain || CONSUMER_GOOGLE_DOMAINS.has(domain) || !GROUP_ID_RE.test(`google-domain:${domain}`)) return;
  await renewMemberships(env, 'google', subject, accountId, new Map([[`google-domain:${domain}`, { name: domain, providerId: null }]]), now);
}

/** Follow GitHub RFC 5988 Link pagination (`rel="next"`), bounded to `maxPages` and pinned to `api.github.com`. */
async function fetchGitHubPaginated<T>(initialUrl: string, headers: Record<string, string>, maxPages = 5): Promise<T[]> {
  const items: T[] = [];
  let nextUrl: string | null = initialUrl;
  for (let page = 0; page < maxPages && nextUrl; page++) {
    const parsed = new URL(nextUrl);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'api.github.com') break;
    const res = await fetch(nextUrl, { headers, redirect: 'manual' });
    if (!res.ok) break;
    const batch = await res.json().catch(() => null);
    if (Array.isArray(batch)) items.push(...(batch as T[]));
    const link = res.headers.get('Link') ?? '';
    const nextMatch = /<([^>]+)>;\s*rel="next"/i.exec(link);
    nextUrl = nextMatch ? nextMatch[1]! : null;
  }
  return items;
}

const orgProviderId = (id: unknown) => Number.isSafeInteger(id) ? `org:${id}` : null;
const teamProviderId = (org: unknown, team: unknown) => Number.isSafeInteger(org) && Number.isSafeInteger(team) ? `org:${org}/team:${team}` : null;

/**
 * Whether GitHub says outright that the person is not a member: the organization (or team) this
 * membership was verified in still answers to its name, and has no membership for them. A refused or
 * failed request, a name that is gone or now another organization's, or a pending invitation says
 * nothing: null. `true`: a member the lists left out.
 */
async function askGitHubMembership(group: string, providerId: string | null, login: string, headers: Record<string, string>): Promise<boolean | null> {
  if (providerId === null) return null;
  const ask = async (path: string) => {
    const res = await fetch(`https://api.github.com/${path}`, { headers, redirect: 'manual' });
    const body = await res.json().catch(() => null) as { id?: unknown; state?: unknown; organization?: { id?: unknown } } | null;
    return { status: res.status, body };
  };
  const [kind, name] = [group.slice(0, group.indexOf(':')), group.slice(group.indexOf(':') + 1)];
  const [org, team] = name.split('/').map(encodeURIComponent);
  const membership = await ask(kind === 'github-org' ? `user/memberships/orgs/${org}` : `orgs/${org}/teams/${team}/memberships/${encodeURIComponent(login)}`);
  if (membership.status === 200) return membership.body?.state === 'active' ? true : null;
  if (membership.status !== 404) return null;
  const { status, body } = await ask(kind === 'github-org' ? `orgs/${org}` : `orgs/${org}/teams/${team}`);
  return status === 200 && providerId === (kind === 'github-org' ? orgProviderId(body?.id) : teamProviderId(body?.organization?.id, body?.id)) ? false : null;
}

/** Most memberships asked about one by one in a sign-in; the rest wait for the next one, or run out. */
const ASKED_ONE_BY_ONE = 20;

/**
 * Renew a person's GitHub organizations and teams from an OAuth token with `read:org`, and end those
 * GitHub says they are no longer in. One missing from the lists is asked about by itself: a list
 * that failed or came back empty ends nothing.
 */
export async function syncGitHubOrgGroups(
  env: Env,
  subject: string,
  accountId: string,
  login: string,
  accessToken: string,
  now = Date.now(),
): Promise<{ groups: string[]; departed: string[] }> {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'User-Agent': 'Tendriller' };
  const [orgs, teams] = await Promise.all([
    fetchGitHubPaginated<{ id?: number; login?: string }>('https://api.github.com/user/orgs?per_page=100', headers),
    fetchGitHubPaginated<{ id?: number; slug?: string; name?: string; organization?: { id?: number; login?: string } }>('https://api.github.com/user/teams?per_page=100', headers),
  ]);
  const verified = new Map<string, VerifiedGroup>();
  for (const org of orgs) {
    if (typeof org?.login !== 'string') continue;
    const id = `github-org:${org.login.toLowerCase()}`;
    if (GROUP_ID_RE.test(id)) verified.set(id, { name: org.login, providerId: orgProviderId(org.id) });
  }
  for (const team of teams) {
    const orgLogin = team?.organization?.login, slug = team?.slug;
    if (typeof orgLogin !== 'string' || typeof slug !== 'string') continue;
    const id = `github-team:${orgLogin.toLowerCase()}/${slug.toLowerCase()}`;
    if (GROUP_ID_RE.test(id)) verified.set(id, { name: team.name ? `${orgLogin}/${team.name}` : `${orgLogin}/${slug}`, providerId: teamProviderId(team.organization?.id, team.id) });
  }
  const { results: held } = await env.ACCOUNTS.prepare(`SELECT group_id, display_name, provider_id FROM identity_groups
    WHERE provider = 'github' AND subject = ? AND left_at IS NULL ORDER BY group_id`).bind(subject).all<{ group_id: string; display_name: string; provider_id: string | null }>();
  const listed = new Set([...verified.values()].map(g => g.providerId));
  const missing = held.filter(h => !verified.has(h.group_id) && !(h.provider_id !== null && listed.has(h.provider_id))).slice(0, ASKED_ONE_BY_ONE);
  const answers = await Promise.all(missing.map(h => askGitHubMembership(h.group_id, h.provider_id, login, headers).catch(() => null)));
  const departed = missing.filter((_, i) => answers[i] === false).map(h => h.group_id);
  missing.forEach((h, i) => { if (answers[i] === true) verified.set(h.group_id, { name: h.display_name, providerId: h.provider_id }); });
  await renewMemberships(env, 'github', subject, accountId, verified, now);
  await endMemberships(env, subject, accountId, departed, now);
  return { groups: [...verified.keys()], departed };
}

/** Whether this GitHub identity has memberships a sign-in should renew: ordinary sign-ins do not ask GitHub for them. */
export async function hasGitHubMemberships(env: Env, subject: string): Promise<boolean> {
  return Boolean(await env.ACCOUNTS.prepare("SELECT 1 FROM identity_groups WHERE provider = 'github' AND subject = ? LIMIT 1").bind(subject).first());
}

/** Active, non-expired verified group IDs for an account. */
export async function accountVerifiedGroups(env: Env, accountId: string, now = Date.now()): Promise<string[]> {
  if (!env.ACCOUNTS) return [];
  const rows = await env.ACCOUNTS.prepare('SELECT DISTINCT group_id FROM identity_groups WHERE account_id = ? AND expires_at > ?')
    .bind(accountId, now).all<{ group_id: string }>().catch(() => ({ results: [] }));
  return rows.results.map(r => r.group_id);
}

/** The page's org-group rules, as the page log settled them (`onlog_group_rules`). */
export function readPageGroupRules(t: Tendril): readonly PageGroupRule[] {
  return t.db.get<PageGroupRule[] | null>('onlog_group_rules', null) ?? [];
}

/**
 * Find the highest-privilege active group rule matched by `accountId` on page `t`.
 * Group admission is a Team feature of the page owner's plan; without it no rule matches.
 */
export async function matchingPageGroupRule(t: Tendril, accountId: string): Promise<PageGroupRule | null> {
  const rules = readPageGroupRules(t);
  if (!rules.length) return null;
  const owner = t.db.get<string | null>('owner_account', null);
  if (!owner || !await requireTeamOrgEntitlement(t.env, owner).then(() => true, () => false)) return null;
  const groups = new Set(await accountVerifiedGroups(t.env, accountId, t.now()));
  const rank: Record<GroupRole, number> = { reader: 1, writer: 2, admin: 3 };
  let best: PageGroupRule | null = null;
  for (const rule of rules) {
    if (groups.has(rule.group.toLowerCase())) {
      if (!best || rank[rule.role] > rank[best.role]) best = rule;
    }
  }
  return best;
}

/** The organization groups the page's log names anywhere, as the host last read it. */
export const namedOrgGroups = (t: Tendril): readonly string[] => t.db.get<string[] | null>('onlog_org_groups', null) ?? [];

/** The accounts the page let in in person: by a guest link or an invite, not by a rule or a team. */
export function invitedAccounts(t: Tendril, account: string | null = null): string[] {
  return t.db.all<{ account_id: string }>("SELECT DISTINCT account_id FROM guest_accounts WHERE approved = 1 AND link_id != '__org__' AND (? IS NULL OR account_id = ?)", account, account)
    .map(r => r.account_id);
}

const ROLE_LEVEL: Readonly<Record<GroupRole, Level>> = { reader: LEVEL.read, writer: LEVEL.write, admin: LEVEL.administer };
/** The page lets `accountId` in, a verified member of `groups`: keep those its log names, so their end reaches this page. */
export async function noteLetIn(t: Tendril, accountId: string, groups: readonly string[]): Promise<void> {
  const named = new Set(namedOrgGroups(t));
  if (!named.size) return;
  const rules = new Map(readPageGroupRules(t).map(rule => [rule.group, ROLE_LEVEL[rule.role]]));
  await noteOrgVisitor(t.env.ACCOUNTS, t.tid, accountId, new Map(groups.filter(g => named.has(g)).map(g => [g, rules.get(g) ?? LEVEL.none])),
    invitedAccounts(t, accountId).length > 0, t.now());
}

/** The membership `accountId` was let in by, if it ended and nothing else lets it in. */
export async function endedVisit(t: Tendril, accountId: string): Promise<EndedMembership | null> {
  if (!namedOrgGroups(t).length) return null;
  const ended = (await endedMemberships(t.env.ACCOUNTS, t.tid, t.now(), accountId))[0];
  return lostThePage(ended) ? ended : null;
}

/** What a person whose membership ended is told: `ran-out` asks for a sign-in, which renews it. */
export function endedVisitError(m: EndedMembership): HttpError {
  return new HttpError(403, 'org_membership_ended', m.reason === 'left'
    ? `You are no longer a member of ${m.groupName}, which gave you access to this page.`
    : `Your membership of ${m.groupName} was last confirmed at a sign-in more than ${MEMBERSHIP_DAYS} days ago. Sign in again to confirm it.`,
  { reason: m.reason, group: m.group, group_name: m.groupName });
}

/**
 * An account left a group this page knows it by. Unless something else lets it in here, its sign-in on
 * the page ends at once and its open connections close; what the log service refuses it decides by
 * itself (org-members.ts), and removing it from the log is an administrator's decision.
 */
export async function endOrgVisit(t: Tendril, accountId: string): Promise<boolean> {
  if (accountId === t.db.get<string | null>('owner_account', null)) return false;
  const ended = await endedVisit(t, accountId);
  if (!ended) return false;
  t.transaction(() => {
    t.db.run('DELETE FROM page_sessions WHERE account_id = ?', accountId);
    t.db.run("DELETE FROM guest_accounts WHERE account_id = ? AND link_id = '__org__'", accountId);
  });
  for (const ws of t.ctx.getWebSockets()) {
    const att = ws.deserializeAttachment() as { principal?: { accountId?: string } } | null;
    if (att?.principal?.accountId === accountId) try { ws.close(4001, 'Organization membership ended'); } catch { /* gone */ }
  }
  await closeEndedSignals(t);
  addActivity(t, { kind: 'org_departure', summary: `The host stopped serving a member who left ${ended.groupName}`, by: 'host:org-sync' });
  return true;
}

/** Service-origin routes for verified groups & GitHub org departure webhooks. */
export async function routeGroupsApi(req: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  const m = req.method;

  if (path === '/api/account/groups' && (m === 'GET' || m === 'HEAD')) {
    const session = await serviceSession(req, env);
    if (!session) throw new HttpError(401, 'unauthorized', 'Sign in first');
    const rows = await env.ACCOUNTS.prepare('SELECT provider, group_id, display_name, verified_at, expires_at FROM identity_groups WHERE account_id = ? AND expires_at > ? ORDER BY group_id ASC')
      .bind(session.accountId, Date.now()).all();
    return json({ groups: rows.results });
  }

  // Inbound GitHub organization/team webhook for instant zero-click offboarding.
  if (path === '/api/webhooks/github-org' && m === 'POST') {
    const secret = env.GITHUB_ORG_WEBHOOK_SECRET;
    if (!secret) throw new HttpError(503, 'webhook_unconfigured', 'GITHUB_ORG_WEBHOOK_SECRET is not configured');
    const sig = req.headers.get('X-Hub-Signature-256') ?? '';
    const raw = await readBody(req, 256 * 1024);
    if (!(await verifyHmacSha256(secret, raw, sig))) {
      throw new HttpError(401, 'invalid_signature', 'Invalid GitHub webhook signature');
    }
    const event = req.headers.get('X-GitHub-Event') ?? '';
    const payload = JSON.parse(new TextDecoder().decode(raw)) as {
      action?: string;
      organization?: { id?: number; login?: string };
      team?: { id?: number; slug?: string };
      membership?: { user?: { id?: number } };
      member?: { id?: number };
    };
    const orgLogin = payload.organization?.login?.toLowerCase();
    const ghUserId = payload.membership?.user?.id ?? payload.member?.id;
    if (!orgLogin || !Number.isSafeInteger(ghUserId)) {
      return json({ ignored: true, event });
    }
    const team = payload.team?.slug ? { group: `github-team:${orgLogin}/${payload.team.slug.toLowerCase()}`, id: teamProviderId(payload.organization?.id, payload.team.id) } : null;
    const org = event === 'organization' ? { group: `github-org:${orgLogin}`, id: orgProviderId(payload.organization?.id) } : null;
    const about = org ?? (event === 'membership' ? team : null);
    const change = { member_removed: 'left', removed: 'left', member_added: 'joined', added: 'joined' }[payload.action ?? ''];
    if (!about || !change) return json({ ignored: true, event, action: payload.action ?? null });

    const identity = await env.ACCOUNTS.prepare("SELECT account_id FROM identities WHERE provider = 'github' AND subject = ?")
      .bind(String(ghUserId)).first<{ account_id: string }>();
    if (!identity) return json({ handled: false, reason: 'unknown_identity' });
    // The memberships it speaks of, by name or by the provider's id (a renamed organization); leaving an
    // organization leaves its teams too
    const { results } = await env.ACCOUNTS.prepare(`SELECT group_id, display_name, provider_id FROM identity_groups WHERE provider = 'github' AND subject = ?1
      AND (group_id = ?2 OR provider_id = ?3 OR ?4 AND (group_id LIKE ?5 OR provider_id LIKE ?3 || '/%'))`)
      .bind(String(ghUserId), about.group, about.id, +Boolean(org && change === 'left'), `github-team:${orgLogin}/%`)
      .all<{ group_id: string; display_name: string; provider_id: string | null }>();
    const groups = results.map(r => r.group_id).sort();
    if (change === 'joined') {
      await renewMemberships(env, 'github', String(ghUserId), identity.account_id, new Map(results.map(r => [r.group_id, { name: r.display_name, providerId: r.provider_id }])), Date.now());
      return json({ handled: true, renewed: groups });
    }
    return json({ handled: true, departed: groups, pages_notified: await endMemberships(env, String(ghUserId), identity.account_id, groups, Date.now()) });
  }

  return null;
}

/** The page's organization rules (`GET _tendril/groups`), as its log has them. */
export async function handlePageGroups(t: Tendril, req: Request, sub: string, principal: PagePrincipal): Promise<Response> {
  if (sub !== 'groups' || (req.method !== 'GET' && req.method !== 'HEAD')) throw new HttpError(404, 'not_found');
  if (!principal.accountId && principal.role !== 'owner') throw new HttpError(403, 'forbidden');
  return json({ rules: readPageGroupRules(t) }, 200, { 'Cache-Control': 'no-store' });
}

/**
 * The memberships that ended (`GET _tendril/log/departures`), for the page's administrators: who, of
 * which organization, since when, and what the host still serves them. An administrator's device
 * reads it when it opens the page, and again right before it removes someone.
 */
export async function handleDepartures(t: Tendril): Promise<Response> {
  const departures = namedOrgGroups(t).length ? (await endedMemberships(t.env.ACCOUNTS, t.tid, t.now())).filter(worthTelling) : [];
  return json({ departures }, 200, { 'Cache-Control': 'no-store' });
}
