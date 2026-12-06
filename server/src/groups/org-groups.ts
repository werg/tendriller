import { readSocketAttachment } from '../socket-state';
/**
 * GitHub Organization/Team & Google Workspace Domain identity tie-ins, companion
 * host group attestations, and seamless zero-trust org offboarding.
 *
 * Group rules live only on-log, in `$admission` (`setGroupPolicy`), signed by an
 * administrator like any other admission change, and so do branch `read.groups`
 * (`$publications`); the host mirrors the groups they name in `reconcileHostEffects` for
 * webhook lookups. An account's groups reach the log only inside its host attestation
 * (`groups`, see attestation-issuer.ts): at admission, and as `refreshAttestation` when they change.
 */
import { signRecord, type Signed } from '../host-attestation';
import { requireHostAttestationIdentity } from '../host-attestation';
import { groupAttestationRefreshes } from '../attestation-issuer';
import type { Env } from '../env';
import type { Tendril } from '../tendril';
import type { PagePrincipal } from '../access';
import { allows } from '../access';
import { addActivity } from '../activity';
import { activeLogId, isAdministrator, principalKeys, rosterMembers } from '../control/state';
import { readControlState } from '../control/replay';
import { notifyDiscoveryWatchers } from '../discovery';
import { HttpError, json, readBody } from '../http';
import { TENDRIL_ID_RE } from '../ids';
import { serviceSession } from '../accounts/auth';
import { requireTeamOrgEntitlement } from '../oauth-outbound/entitlements';
import { verifyHmacSha256 } from '../oauth-outbound/crypto';

export const ORG_DEPARTURE_DOMAIN = 'tendriller-org-departure-v1';

export const GROUP_ID_RE = /^(?:google-domain:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+|github-org:[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?|github-team:[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9][a-z0-9_-]{0,99})$/;
export const RULE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CONSUMER_GOOGLE_DOMAINS = new Set(['gmail.com', 'googlemail.com']);
const GITHUB_GROUP_TTL_MS = 30 * 60_000;
const GOOGLE_DOMAIN_TTL_MS = 30 * 24 * 60 * 60_000;

export type GroupRole = 'reader' | 'writer' | 'admin';

export interface PageGroupRule {
  readonly ruleId: string;
  readonly group: string;
  readonly role: GroupRole;
  readonly label?: string;
}

export interface OrgDeparturePayload {
  readonly pageId: string;
  readonly applicationId: string;
  readonly accountId: string;
  readonly publicKey: string;
  readonly group: string;
  readonly ruleId: string;
  readonly observedAbsentAt: number;
}

export interface StoredOrgMember {
  accountId: string;
  group: string;
  ruleId: string;
  role: GroupRole;
  joinedAt: number;
}

export function normalizeGroupId(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!GROUP_ID_RE.test(clean)) {
    throw new HttpError(400, 'invalid_group_id', 'Group must be google-domain:<domain>, github-org:<org>, or github-team:<org>/<team>');
  }
  if (clean.startsWith('google-domain:') && CONSUMER_GOOGLE_DOMAINS.has(clean.slice('google-domain:'.length))) {
    throw new HttpError(400, 'invalid_group_id', 'Consumer Google domains (gmail.com) cannot be used as a Workspace org rule');
  }
  return clean;
}

/** Record a verified Google Workspace hosted domain (`hd` claim) on sign-in. */
export async function recordGoogleWorkspaceDomain(
  env: Env,
  subject: string,
  accountId: string,
  hostedDomain: string | null | undefined,
  now = Date.now(),
): Promise<void> {
  if (!env.ACCOUNTS) return;
  const previous = await env.ACCOUNTS.prepare("SELECT group_id FROM identity_groups WHERE provider = 'google' AND subject = ?")
    .bind(subject).all<{ group_id: string }>().catch(() => ({ results: [] }));
  const prevSet = new Set(previous.results.map(r => r.group_id));
  const hadBefore = new Set(prevSet);

  const clean = typeof hostedDomain === 'string' ? hostedDomain.trim().toLowerCase() : '';
  const nextGroup = clean && !CONSUMER_GOOGLE_DOMAINS.has(clean) && GROUP_ID_RE.test(`google-domain:${clean}`)
    ? `google-domain:${clean}` : null;

  await env.ACCOUNTS.prepare("DELETE FROM identity_groups WHERE provider = 'google' AND subject = ?").bind(subject).run().catch(() => {});
  if (nextGroup) {
    await env.ACCOUNTS.prepare(`INSERT INTO identity_groups (provider, subject, account_id, group_id, display_name, verified_at, expires_at)
      VALUES ('google', ?, ?, ?, ?, ?, ?)`).bind(subject, accountId, nextGroup, clean, now, now + GOOGLE_DOMAIN_TTL_MS).run().catch(() => {});
    prevSet.delete(nextGroup);
  }
  const joined = nextGroup && !hadBefore.has(nextGroup) ? [nextGroup] : [];
  if (prevSet.size > 0 || joined.length > 0) {
    await propagateOrgDepartures(env, accountId, [...prevSet], now, joined);
  }
}

/** Follow GitHub RFC 5988 Link pagination (`rel="next"`), bounded to `maxPages` and pinned to `api.github.com`. */
async function fetchGitHubPaginated<T>(
  initialUrl: string,
  headers: Record<string, string>,
  { maxPages = 5, required = false }: { maxPages?: number; required?: boolean } = {},
): Promise<T[]> {
  const items: T[] = [];
  let nextUrl: string | null = initialUrl;
  for (let page = 0; page < maxPages && nextUrl; page++) {
    const parsed = new URL(nextUrl);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'api.github.com') break;
    const res = await fetch(nextUrl, { headers, redirect: 'manual' });
    if (!res.ok) {
      if (required && page === 0) {
        throw new HttpError(502, 'github_org_sync_failed', `Could not read GitHub organizations (${res.status})`);
      }
      break;
    }
    const batch = await res.json().catch(() => null);
    if (Array.isArray(batch)) items.push(...(batch as T[]));
    const link = res.headers.get('Link') ?? '';
    const nextMatch = /<([^>]+)>;\s*rel="next"/i.exec(link);
    nextUrl = nextMatch ? nextMatch[1]! : null;
  }
  return items;
}

/** Sync a user's verified GitHub organizations & teams using an OAuth token with `read:org`. */
export async function syncGitHubOrgGroups(
  env: Env,
  subject: string,
  accountId: string,
  accessToken: string,
  now = Date.now(),
): Promise<{ groups: string[]; departed: string[] }> {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'User-Agent': 'Tendriller' };
  const [orgs, teams] = await Promise.all([
    fetchGitHubPaginated<{ login?: string }>('https://api.github.com/user/orgs?per_page=100', headers, { required: true }),
    fetchGitHubPaginated<{ slug?: string; name?: string; organization?: { login?: string } }>('https://api.github.com/user/teams?per_page=100', headers),
  ]);

  const nextGroups = new Map<string, string>();
  for (const org of Array.isArray(orgs) ? orgs : []) {
    if (typeof org?.login !== 'string') continue;
    const id = `github-org:${org.login.toLowerCase()}`;
    if (GROUP_ID_RE.test(id)) nextGroups.set(id, org.login);
  }
  for (const team of Array.isArray(teams) ? teams : []) {
    const orgLogin = team?.organization?.login;
    const slug = team?.slug;
    if (typeof orgLogin !== 'string' || typeof slug !== 'string') continue;
    const id = `github-team:${orgLogin.toLowerCase()}/${slug.toLowerCase()}`;
    if (GROUP_ID_RE.test(id)) nextGroups.set(id, team.name ? `${orgLogin}/${team.name}` : `${orgLogin}/${slug}`);
  }

  const prevRows = await env.ACCOUNTS.prepare("SELECT group_id FROM identity_groups WHERE provider = 'github' AND subject = ?")
    .bind(subject).all<{ group_id: string }>();
  const departed = prevRows.results.map(r => r.group_id).filter(g => !nextGroups.has(g));
  const prevSet = new Set(prevRows.results.map(r => r.group_id));
  const joined = [...nextGroups.keys()].filter(g => !prevSet.has(g));

  const expiresAt = now + GITHUB_GROUP_TTL_MS;
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare("DELETE FROM identity_groups WHERE provider = 'github' AND subject = ?").bind(subject),
    ...[...nextGroups.entries()].map(([groupId, displayName]) =>
      env.ACCOUNTS.prepare(`INSERT INTO identity_groups (provider, subject, account_id, group_id, display_name, verified_at, expires_at)
        VALUES ('github', ?, ?, ?, ?, ?, ?)`).bind(subject, accountId, groupId, displayName, now, expiresAt),
    ),
  ]);

  if (departed.length > 0 || joined.length > 0) {
    await propagateOrgDepartures(env, accountId, departed, now, joined);
  }
  return { groups: [...nextGroups.keys()], departed };
}

/** Active, non-expired verified group IDs for an account. */
export async function accountVerifiedGroups(env: Env, accountId: string, now = Date.now()): Promise<string[]> {
  if (!env.ACCOUNTS) return [];
  const rows = await env.ACCOUNTS.prepare('SELECT DISTINCT group_id FROM identity_groups WHERE account_id = ? AND expires_at > ?')
    .bind(accountId, now).all<{ group_id: string }>().catch(() => ({ results: [] }));
  return rows.results.map(r => r.group_id);
}

/** On-log `$admission` group rules, as mirrored by `reconcileHostEffects`. */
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

/**
 * An account's verified groups changed (`departedGroups` left, `joinedGroups` joined) on page `t`.
 *
 * 1. Freshness: every member key whose recorded attested `groups` no longer match gets a newer
 *    host attestation (`groupAttestationRefreshes`), and online administrators are woken to
 *    submit it as `refreshAttestation`: a group branch read follows on its next control op.
 * 2. Seamless zero-trust offboarding, only when a departed group is one this page admits by
 *    (`$admission` group rules) and nothing else keeps the account here: host access is gated and
 *    signed departures ask administrators to remove its member keys.
 */
export async function enforceOrgDepartureOnPage(
  t: Tendril,
  input: { accountId: string; departedGroups: string[]; joinedGroups?: string[]; observedAbsentAt?: number },
): Promise<{ gated: boolean; departures: Signed<OrgDeparturePayload>[]; refreshes: number }> {
  const owner = t.db.get<string | null>('owner_account', null);
  if (!input.accountId) return { gated: false, departures: [], refreshes: 0 };
  const refreshes = (await groupAttestationRefreshes(t, await readControlState(t)).catch(() => [])).length;
  if (refreshes > 0) notifyDiscoveryWatchers(t, 'a');
  const kept = { gated: false, departures: [], refreshes };
  // Guardrail: org departure NEVER revokes the page owner.
  if (input.accountId === owner) return kept;

  const orgMember = t.db.get<StoredOrgMember | null>(`org_member:${input.accountId}`, null);
  const rules = readPageGroupRules(t);
  const departedSet = new Set(input.departedGroups.map(g => g.toLowerCase()));
  // A group only a branch read policy names never gates host access: the refresh above revokes it.
  const affectedGroup = orgMember && departedSet.has(orgMember.group)
    ? orgMember.group
    : rules.find(r => departedSet.has(r.group.toLowerCase()))?.group.toLowerCase();
  if (!affectedGroup) return kept;

  // Check if the user still matches ANY remaining active group rule on this page.
  const stillMatched = await matchingPageGroupRule(t, input.accountId);
  if (stillMatched) return kept;

  // Also check if the user has a separate explicit individual guest invite (non-org link).
  const individualGuest = t.db.one<{ x: number }>(
    "SELECT 1 AS x FROM guest_accounts WHERE account_id = ? AND approved = 1 AND link_id != '__org__'",
    input.accountId,
  );
  if (individualGuest) return kept;

  const affectedRuleId = orgMember?.ruleId
    ?? rules.find(r => r.group.toLowerCase() === affectedGroup)?.ruleId
    ?? 'org';

  // Layer 1: Immediate host access gate (revoke page sessions, org guest access, and close live WebSockets).
  t.transaction(() => {
    t.db.del(`org_member:${input.accountId}`);
    t.db.run('DELETE FROM page_sessions WHERE account_id = ?', input.accountId);
    t.db.run("DELETE FROM guest_accounts WHERE account_id = ? AND link_id = '__org__'", input.accountId);
  });
  for (const ws of t.ctx.getWebSockets()) {
    const att = readSocketAttachment<{ principal?: { accountId?: string } }>(t, ws);
    if (att?.principal?.accountId === input.accountId) {
      try { ws.close(4001, 'Organization membership ended'); } catch { /* gone */ }
    }
  }

  // Layer 2: Sign host departure attestations for every Chronolog member device key associated with this account
  // (excluding genesis administrators and individually invited members).
  const state = await readControlState(t);
  const signedDepartures: Signed<OrgDeparturePayload>[] = [];
  if (state) {
    const genesisAdmins = new Set(
      Object.values((state.genesis.initialTopics.$admission as { members?: Record<string, { publicKey: string; administrator?: boolean }> } | undefined)?.members ?? {})
        .filter(m => m.administrator)
        .map(m => m.publicKey),
    );
    const accountKeys = new Set(t.db.all<{ public_key: string }>('SELECT public_key FROM member_accounts WHERE account_id = ?', input.accountId)
      .map(r => r.public_key));
    const targetKeys = rosterMembers(state)
      .map(m => m.publicKey)
      .filter(pk => !genesisAdmins.has(pk) && accountKeys.has(pk));

    if (targetKeys.length > 0) {
      const host = await requireHostAttestationIdentity(t.env);
      const observedAbsentAt = input.observedAbsentAt ?? t.now();
      const existing = t.db.get<Record<string, Signed<OrgDeparturePayload>>>('org_departures', {});
      const nextMap = { ...existing };
      const appId = activeLogId(t);
      for (const publicKey of targetKeys) {
        const dep = await signRecord(ORG_DEPARTURE_DOMAIN, {
          pageId: t.tid,
          applicationId: appId,
          accountId: input.accountId,
          publicKey,
          group: affectedGroup,
          ruleId: affectedRuleId,
          observedAbsentAt,
        } satisfies OrgDeparturePayload, host);
        nextMap[publicKey] = dep;
        signedDepartures.push(dep);
      }
      t.db.set('org_departures', nextMap);
    }
  }

  addActivity(t, {
    kind: 'org_departure',
    summary: `Gated access & queued key rotation after member left ${affectedGroup}`,
    by: 'host:org-sync',
  });
  notifyDiscoveryWatchers(t, 'a');
  return { gated: true, departures: signedDepartures, refreshes };
}

/**
 * Fan out an account's group changes to every page DO whose signed policies name a changed group
 * (D1 `page_group_rules`: `$admission` rules and `$publications` `read.groups`, mirrored by
 * `reconcileHostEffects`).
 */
export async function propagateOrgDepartures(env: Env, accountId: string, departedGroups: string[], now = Date.now(), joinedGroups: string[] = []): Promise<number> {
  const changed = [...new Set([...departedGroups, ...joinedGroups].map(g => g.toLowerCase()))];
  if (!env.ACCOUNTS || !changed.length) return 0;
  const placeholders = changed.map(() => '?').join(',');
  const rows = await env.ACCOUNTS.prepare(`SELECT DISTINCT page_id FROM page_group_rules WHERE group_id IN (${placeholders})`)
    .bind(...changed).all<{ page_id: string }>().catch(() => ({ results: [] }));
  let notified = 0;
  for (const row of rows.results) {
    if (!TENDRIL_ID_RE.test(row.page_id)) continue;
    try {
      const res = await env.TENDRIL.get(env.TENDRIL.idFromName(row.page_id)).fetch(new Request('https://tendril.internal/org-departure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-tendril-id': row.page_id },
        body: JSON.stringify({ account_id: accountId, departed_groups: departedGroups, joined_groups: joinedGroups, observed_absent_at: now }),
      }));
      await res.body?.cancel();
      if (res.ok) notified++;
    } catch { /* best-effort per page */ }
  }
  return notified;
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
      organization?: { login?: string };
      team?: { slug?: string };
      membership?: { user?: { id?: number } };
      member?: { id?: number };
    };
    const orgLogin = payload.organization?.login?.toLowerCase();
    const ghUserId = payload.membership?.user?.id ?? payload.member?.id;
    if (!orgLogin || !Number.isSafeInteger(ghUserId)) {
      return json({ ignored: true, event });
    }
    const departed: string[] = [];
    if (event === 'organization' && payload.action === 'member_removed') {
      departed.push(`github-org:${orgLogin}`);
    } else if (event === 'membership' && payload.action === 'removed' && payload.team?.slug) {
      departed.push(`github-team:${orgLogin}/${payload.team.slug.toLowerCase()}`);
    } else {
      return json({ ignored: true, event, action: payload.action ?? null });
    }

    const identity = await env.ACCOUNTS.prepare("SELECT account_id FROM identities WHERE provider = 'github' AND subject = ?")
      .bind(String(ghUserId)).first<{ account_id: string }>();
    if (!identity) return json({ handled: false, reason: 'unknown_identity' });

    if (event === 'organization' && payload.action === 'member_removed') {
      // Leaving an org also removes all teams under that org.
      const teamRows = await env.ACCOUNTS.prepare("SELECT group_id FROM identity_groups WHERE provider = 'github' AND subject = ? AND group_id LIKE ?")
        .bind(String(ghUserId), `github-team:${orgLogin}/%`).all<{ group_id: string }>();
      for (const r of teamRows.results) departed.push(r.group_id);
      await env.ACCOUNTS.prepare("DELETE FROM identity_groups WHERE provider = 'github' AND subject = ? AND (group_id = ? OR group_id LIKE ?)")
        .bind(String(ghUserId), `github-org:${orgLogin}`, `github-team:${orgLogin}/%`).run();
    } else {
      await env.ACCOUNTS.prepare("DELETE FROM identity_groups WHERE provider = 'github' AND subject = ? AND group_id = ?")
        .bind(String(ghUserId), departed[0]).run();
    }

    const pages = await propagateOrgDepartures(env, identity.account_id, departed);
    return json({ handled: true, departed, pages_notified: pages });
  }

  return null;
}

/** On-log group rules, refreshed group attestations for members, and pending org departures (`_tendril/groups*`). */
export async function handlePageGroups(t: Tendril, req: Request, sub: string, principal: PagePrincipal): Promise<Response> {
  const m = req.method;

  if (sub === 'groups' && (m === 'GET' || m === 'HEAD')) {
    if (!principal.accountId && principal.role !== 'owner') throw new HttpError(403, 'forbidden');
    const state = await readControlState(t);
    // Only administrators act on refreshes and departures; others see the rules.
    const admin = (principal.role === 'owner' && principal.accountId === t.db.get<string | null>('owner_account', null))
      || (state !== null && principalKeys(t, principal).some(k => isAdministrator(state, k, t.now())));
    const departures = admin ? Object.values(t.db.get<Record<string, Signed<OrgDeparturePayload>>>('org_departures', {})) : [];
    return json({
      rules: readPageGroupRules(t),
      refreshes: admin ? await groupAttestationRefreshes(t, state) : [],
      departures,
    }, 200, { 'Cache-Control': 'no-store' });
  }

  const ackMatch = /^groups\/departures\/([a-f0-9]{3904})\/ack$/.exec(sub);
  if (ackMatch && m === 'POST') {
    const pk = ackMatch[1]!;
    const state = await readControlState(t);
    const isOwner = principal.role === 'owner' && principal.accountId === t.db.get<string | null>('owner_account', null);
    const isAdmin = state !== null && principalKeys(t, principal).some(k => isAdministrator(state, k, t.now()));
    if (!isOwner && !isAdmin) {
      throw new HttpError(403, 'forbidden', 'Only the page owner or an administrator can clear org departures');
    }
    const stillMember = state ? rosterMembers(state).some(mem => mem.publicKey === pk) : false;
    if (stillMember) {
      throw new HttpError(409, 'member_still_present', 'Cannot clear departure until Chronolog membership removes this device key');
    }
    const existing = t.db.get<Record<string, Signed<OrgDeparturePayload>>>('org_departures', {});
    if (existing[pk]) {
      const next = { ...existing };
      delete next[pk];
      t.db.set('org_departures', next);
    }
    return json({ cleared: true, publicKey: pk });
  }

  throw new HttpError(404, 'not_found');
}
