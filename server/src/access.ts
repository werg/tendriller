// Authentication resolves identity. Authorization and activity recording are explicit.
import { browserEndedSql } from './accounts/browsers';
import type { Role } from "../../contract/index.ts";
import type { Link, Tendril } from "./tendril";
import { HttpError } from "./http";
import { AGENT_ID_RE, sha256Hex } from "./ids";
import { readPageSessionCookie } from "./accounts/local-auth";
import { applyPageSessionRevocation, synchronizePageOwner, pageOwnershipFence } from './page-session-revocation';

/**
 * Whether this page is an unowned ephemeral transitory shared room: created unowned and ephemeral
 * (`createTransitory`), never a page its owner released (release stamps `unclaimed_since`).
 */
export function isTransitoryRoom(t: Tendril): boolean {
  return t.db.get<string | null>('owner_account', null) === null
    && t.db.get<string>('lifetime', 'ad_hoc') === 'ephemeral'
    && t.db.get<number | null>('unclaimed_since', null) === null;
}

/**
 * Whether the host explicitly gates this room behind an invite link (`room_visibility === 'closed'`).
 * Overrides `@anyone: reader` mirrored from the log so bare URLs never leak link-gated rooms.
 */
export function isLinkGatedRoom(t: Tendril): boolean {
  return t.db.get<string | null>('room_visibility', null) === 'closed';
}

export const AGENT_SCOPES = ['host:read', 'host:manage', 'participants:connect', 'control:write', 'publication:write', 'notifications:send'] as const;
/**
 * Owner-granted collaborator agent: participates in chat and data writes without page management,
 * publication, or admin rights (`courier` on the log).
 */
export const COLLABORATOR_AGENT_SCOPES = ['host:read', 'participants:connect'] as const;
/**
 * A member's own agent on someone else's page ("bring your own agent"): it joins the conversation
 * and writes like its sponsor, and nothing more (no page management, publication or notifications).
 */
export const SPONSORED_AGENT_SCOPES = ['host:read', 'participants:connect'] as const;
/** Who granted an agent: the page's creator or owner, or a member sponsoring their own agent. */
export type AgentGrantor = 'creator' | 'owner' | `member:${string}`;
export const sponsorOf = (grantedBy: string | null | undefined): string | null =>
  typeof grantedBy === 'string' && grantedBy.startsWith('member:') ? grantedBy.slice('member:'.length) : null;
/** Deploy/operator scopes for agent-less or publish-only pages (no participant/chat connection). */
export const OPERATOR_AGENT_SCOPES = ['host:read', 'host:manage', 'control:write', 'publication:write'] as const;
export type AgentScope = typeof AGENT_SCOPES[number];
export type AgentGrantRole = 'participant' | 'collaborator' | 'operator';
export type PageAgentRole = AgentGrantRole | 'sponsored';
export function isParticipantGrant(scopes: readonly string[]): boolean {
  return scopes.includes('participants:connect');
}
export function scopesForAgentRole(role: unknown): AgentScope[] {
  if (role === undefined || role === 'participant') return [...AGENT_SCOPES];
  if (role === 'collaborator') return [...COLLABORATOR_AGENT_SCOPES];
  if (role === 'operator') return [...OPERATOR_AGENT_SCOPES];
  throw new HttpError(400, 'invalid_agent_role', 'role must be "participant", "collaborator", or "operator".');
}
export function roleForAgentGrant(scopes: readonly string[], grantedBy?: string | null): PageAgentRole {
  if (sponsorOf(grantedBy)) return 'sponsored';
  if (!isParticipantGrant(scopes)) return 'operator';
  return scopes.includes('host:manage') ? 'participant' : 'collaborator';
}
/** Internal headers the service router (or an agent hub) sets after its D1 grant check. */
export const AGENT_HEADER = 'x-tendril-agent';
export const AGENT_SCOPES_HEADER = 'x-tendril-agent-scopes';
/** A maintenance agent acting on this page through a mirrored owner or creator grant. */
export interface AgentPrincipal { kind: "agent"; agentId: string; scopes: AgentScope[]; revision: number }
export interface PagePrincipal {
  kind: "page"; name: string; role: Role; accountId: string | null; linkId: string;
  sessionHash: string | null; openPublic?: boolean;
}
export type Principal = AgentPrincipal | PagePrincipal;
export interface PageSession { account_id: string; role: Role; hash: string }
export type AccessAction = 'agent.manage' | 'page.owner' | 'page.write';
export function allows(principal: Principal, action: AccessAction): boolean {
  switch (action) {
    case 'agent.manage': return principal.kind === 'agent' && hasAgentScope(principal, 'host:manage');
    case 'page.owner': return principal.kind === 'page' && principal.role === 'owner';
    case 'page.write': return principal.kind === 'page' && principal.role !== 'display';
  }
}
export function hasAgentScope(principal: AgentPrincipal, scope: AgentScope): boolean {
  return principal.scopes.includes(scope);
}
export function requireAgentScope(principal: AgentPrincipal, scope: AgentScope): void {
  if (!hasAgentScope(principal, scope)) throw new HttpError(403, 'agent_scope_required', `This agent grant requires ${scope}.`);
}
/** Parses a requested scope list into canonical order. Duplicates and unknown scopes are rejected. */
export function agentScopes(value: unknown, fallback: readonly AgentScope[] = AGENT_SCOPES): AgentScope[] {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value) || value.length > AGENT_SCOPES.length || !value.length || new Set(value).size !== value.length ||
      value.some(scope => !AGENT_SCOPES.includes(scope))) throw new HttpError(400, 'invalid_agent_scopes');
  return AGENT_SCOPES.filter(scope => value.includes(scope));
}

/** The page's synchronous mirror of one agent grant. D1 remains the routing index. */
export interface LocalAgentGrant { agent_id: string; handle: string; bio: string; public_key: string; wrap_key: string; scopes: AgentScope[]; revision: number; granted_by: string; granted_at: number }
export function localAgentGrant(t: Tendril, agentId: string): LocalAgentGrant | null {
  return t.db.cached(`access:agent:${agentId}`, () => {
    const row = t.db.one<Omit<LocalAgentGrant, 'scopes'> & { scopes: string }>(
      'SELECT agent_id,handle,bio,public_key,wrap_key,scopes,revision,granted_by,granted_at FROM agent_grants WHERE agent_id=?', agentId);
    return row ? Object.freeze({ ...row, scopes: JSON.parse(row.scopes) as AgentScope[] }) : null;
  }, ['agent_grants']);
}

// Cache immutable row snapshots only within this live object. Db invalidates
// every snapshot on local writes and rollback; time-dependent checks stay below.
const localSession = (t: Tendril, hash: string) => t.db.cached(`access:session:${hash}`, () =>
  t.db.one<{ account_id: string; role: Role; expires_at: number; browser: string | null }>("SELECT account_id,role,expires_at,browser FROM page_sessions WHERE hash=?", hash), ['page_sessions']);

/**
 * Resolves the agent named by the router's internal headers against the local
 * grant mirror. The router already checked the credential and its D1 grant; a
 * missing or changed mirror fails closed.
 */
export function authenticateAgent(t: Tendril, req: Request): AgentPrincipal {
  const agentId = req.headers.get(AGENT_HEADER) ?? '', scopes = (req.headers.get(AGENT_SCOPES_HEADER) ?? '').split(' ').filter(Boolean);
  if (!AGENT_ID_RE.test(agentId)) throw new HttpError(401, 'unauthorized', 'Agent credential required');
  const grant = localAgentGrant(t, agentId);
  if (!grant) throw new HttpError(404, 'not_found', 'No such granted page');
  if (grant.scopes.length !== scopes.length || grant.scopes.some(scope => !scopes.includes(scope)))
    throw new HttpError(409, 'agent_grant_changed', 'This page grant changed; retry the request.');
  return { kind: 'agent', agentId, scopes: [...grant.scopes], revision: grant.revision };
}


/** Check page-owner and optional visitor account policy in one primary read; with the visitor's page sign-in, that its person has not ended its browser. */
export async function pagePolicy(t: Tendril, visitor: string | null = null, sessionHash: string | null = null): Promise<"active" | "page" | "visitor"> {
  if (t.db.get("disabled", false)) return "page";
  const ownershipUnchanged = pageOwnershipFence(t);
  const status = await t.env.ACCOUNTS.prepare(`SELECT t.state,t.owner_account,t.owner_team_id,a.id AS owner_id,a.suspended_at,a.deleting_at,
    (SELECT token FROM page_session_revocations WHERE page_id=t.id AND account_id=?1) AS revocation_token,
    (SELECT id FROM page_session_revocations WHERE page_id=t.id AND account_id=?1) AS revocation_id,
    CASE WHEN ?1 IS NULL THEN 1 ELSE EXISTS(
      SELECT 1 FROM accounts WHERE id=?1 AND suspended_at IS NULL AND deleting_at IS NULL
    ) END AS visitor_active, ${browserEndedSql('?1', '?3')} AS browser_ended
    FROM tendrils t LEFT JOIN accounts a ON a.id=t.owner_account WHERE t.id=?2`).bind(visitor, t.tid, sessionHash === null ? null : localSession(t, sessionHash)?.browser ?? null)
    .first<{ browser_ended: number; state: string; owner_account: string | null; owner_team_id: string | null; owner_id: string | null; suspended_at: number | null; deleting_at: number | null; visitor_active: number; revocation_token: string | null;revocation_id:number|null }>();
  // A directory result issued before a local handoff cannot undo that handoff
  // or renew the previous owner's open connection.
  if (!ownershipUnchanged()) return 'visitor';
  if (status?.browser_ended) {
    t.db.run('DELETE FROM page_sessions WHERE hash=?', sessionHash);
    return 'visitor';
  }
  if (visitor && status?.revocation_token) {
    if (await applyPageSessionRevocation(t, visitor, {id:status.revocation_id!,token:status.revocation_token,owner_account:status.owner_account})) return 'visitor';
    if (!ownershipUnchanged()) return 'visitor';
  }
  // An archived page is dormant, not held: its lifecycle gate (page-archive.ts) decides access.
  // A team-owned page stays active independently of its original creator's personal account.
  const teamOwned = Boolean(status?.owner_team_id);
  const personalOwnerOk = !status?.owner_account || (Boolean(status.owner_id) && status.suspended_at === null && status.deleting_at === null);
  if (status?.owner_account && (teamOwned || personalOwnerOk)) synchronizePageOwner(t,status.owner_account);
  const pageActive = !t.db.get("disabled", false) && !!status && (status.state === "active" || status.state === "archived")
    && (teamOwned || (status.owner_account === t.db.get<string | null>("owner_account", null) && personalOwnerOk));
  return !pageActive ? "page" : status.visitor_active ? "active" : "visitor";
}

export async function pageAccessAllowed(t: Tendril): Promise<boolean> {
  return await pagePolicy(t) === "active";
}
export async function accountActive(t: Tendril, accountId: string, sessionHash: string | null = null): Promise<boolean> {
  return !!await t.env.ACCOUNTS.prepare(`SELECT 1 FROM accounts WHERE id=?1 AND suspended_at IS NULL AND deleting_at IS NULL AND NOT ${browserEndedSql('?1', '?2')}`)
    .bind(accountId, sessionHash === null ? null : localSession(t, sessionHash)?.browser ?? null).first();
}

function sessionByHash(t: Tendril, hash: string): PageSession | null {
  const row = localSession(t, hash);
  return row && row.expires_at > t.now() ? { account_id: row.account_id, role: row.role, hash } : null;
}

async function browserSession(t: Tendril, req: Request): Promise<PageSession | null> {
  const token = readPageSessionCookie(req, t.env);
  return token ? sessionByHash(t, await sha256Hex(token)) : null;
}

export async function readPageSession(t: Tendril, req: Request): Promise<PageSession | null> {
  const session = await browserSession(t, req);
  if (!session || !await accountActive(t, session.account_id, session.hash)) return null;
  const current = sessionByHash(t, session.hash);
  return current && current.account_id === session.account_id && current.role === session.role ? current : null;
}

/**
 * The account holds a current device on the page log (`member_account_ids` meta, kept by the page log's
 * authority listener in `log-service.ts`). That membership is the account's host access by the
 * page's plain URL: one mechanism with on-log admission, no separate host-side list.
 */
export function accountIsPageMember(t: Tendril, accountId: string | null | undefined): boolean {
  return typeof accountId === "string" && accountId.length > 0 && t.db.get<string[]>("member_account_ids", []).includes(accountId);
}

/** An administrator removed this account from the page (`removed_account_ids`: the accounts the log bans, kept with `member_account_ids`): nothing but an open page lets it in. */
export function accountIsRemoved(t: Tendril, accountId: string): boolean {
  return t.db.get<string[]>("removed_account_ids", []).includes(accountId) && accountId !== t.db.get<string | null>("owner_account", null);
}
/** Refuse a sign-in to an account an administrator removed. */
export function requireNotRemoved(t: Tendril, accountId: string): void {
  if (accountIsRemoved(t, accountId)) throw new HttpError(403, "account_removed", "An administrator removed you from this page. Ask them to let you back in.");
}

function localPagePrincipal(t: Tendril, identity: Omit<PagePrincipal, "kind" | "name">, key?: string): PagePrincipal | null {
  if (t.db.get("disabled", false)) return null;
  const link = t.db.cached(`access:link:${identity.linkId}`, () =>
    t.db.one<{ key: string; role: Role; expires_at: number | null; created_by_agent: number }>("SELECT key,role,expires_at,created_by_agent FROM links WHERE id=?", identity.linkId), ['links']);
  if (!link || (key !== undefined && link.key !== key) || (link.role !== identity.role && !(link.role === "owner" && identity.role === "guest")) || link.expires_at !== null && link.expires_at <= t.now()) return null;
  if (identity.role === "display") {
    if (link.created_by_agent || !t.db.get("owner_account", null)) return null;
  } else if (identity.openPublic === true) {
    const isTransitoryClosedInvite = isTransitoryRoom(t) && (key === undefined || link.key === key);
    if (identity.role !== "guest" || (!t.db.get<boolean>("open_readers", false) && !isTransitoryClosedInvite)) return null;
    if (identity.accountId !== null) {
      const session = identity.sessionHash && localSession(t, identity.sessionHash);
      if (!session || session.role !== "guest" || session.account_id !== identity.accountId || session.expires_at <= t.now()) return null;
    }
  } else {
    const session = identity.sessionHash && localSession(t, identity.sessionHash);
    if (!session || session.account_id !== identity.accountId || session.role !== identity.role || session.expires_at <= t.now()) return null;
    if (identity.role === "owner" && identity.accountId !== t.db.get("owner_account", null)) return null;
    if (identity.role === "guest") {
      if (identity.accountId !== null && accountIsRemoved(t, identity.accountId)) return null;
      const targetLink = link.role === "owner" ? "__org__" : identity.linkId;
      if (!(link.role === "owner" && accountIsPageMember(t, identity.accountId)) && !t.db.cached(`access:guest:${JSON.stringify([identity.accountId, targetLink])}`, () =>
        t.db.one("SELECT 1 FROM guest_accounts WHERE account_id=? AND link_id=? AND approved=1", identity.accountId, targetLink), ['guest_accounts'])) return null;
    }
  }
  return { kind: "page", name: identity.accountId ?? (identity.openPublic ? `public:${identity.linkId}` : identity.linkId), ...identity };
}

/** Recheck local revocation at a synchronous commit after asynchronous preparation. */
export function currentPrincipal(t: Tendril, principal: Principal, pageKey?: string): Principal | null {
  if (t.db.get("disabled", false)) return null;
  if (principal.kind === "page") return localPagePrincipal(t, principal, pageKey);
  return localAgentGrant(t, principal.agentId)?.revision === principal.revision ? principal : null;
}

/** Grants are mirrored locally and revoked by the page object itself, so freshness is local. */
export async function freshPrincipal(t: Tendril, principal: Principal, pageKey?: string): Promise<Principal | null> {
  return currentPrincipal(t, principal, pageKey);
}

/** Route ownership retains the agent identity for narrow revocation. Capacity
 * belongs to the human account (or, before claim, the creating agent), so adding
 * agents never multiplies an account's budget. */
export function participantIdentity(t: Tendril, principal: Principal): { route: string; budget: string; openPublic?: boolean } {
  const current = currentPrincipal(t, principal);
  if (!current) throw new HttpError(403, 'forbidden', 'Peer participation requires an authenticated participant');
  if (current.kind === 'page' && current.openPublic === true && (t.db.get<boolean>('open_readers', false) || isTransitoryRoom(t))) {
    // Anonymous visitors share one budget of their own: never the owner account's, whose
    // allowance grows with its admitted devices (`capacity.ts`).
    return { route: `public:${current.linkId}`, budget: `public:${t.tid}`, openPublic: true };
  }
  if (current.kind === 'page' && (current.role === 'display' || !current.accountId))
    throw new HttpError(403, 'forbidden', 'Peer participation requires an authenticated participant');
  if (current.kind === 'agent') {
    requireAgentScope(current, 'participants:connect');
    const owner = t.db.get<string | null>('owner_account', null);
    return { route: `agent:${current.agentId}`, budget: owner ? `account:${owner}` : `agent:${current.agentId}` };
  }
  return { route: `account:${current.accountId}`, budget: `account:${current.accountId}` };
}

export async function authenticateLocalPage(t: Tendril, req: Request, link: Link,
  options?: { bare?: boolean; keepPublicSession?: boolean }): Promise<{ principal: PagePrincipal; session: PageSession | null }> {
  const session = link.role === "display" ? null : await browserSession(t, req);
  if (options?.bare) {
    if (session?.role === "owner") {
      const principal = localPagePrincipal(t, { role: "owner", accountId: session.account_id,
        linkId: link.id, sessionHash: session.hash });
      if (principal) return { principal, session };
    }
    if (session?.role === "guest") {
      const memberPrincipal = localPagePrincipal(t, { role: "guest", accountId: session.account_id,
        linkId: link.id, sessionHash: session.hash });
      if (memberPrincipal) return { principal: memberPrincipal, session };
    }
    if (t.db.get<boolean>("open_readers", false)) {
      const guest = session?.role === "guest" ? session : null;
      const openPrincipal = localPagePrincipal(t, { role: "guest", accountId: guest?.account_id ?? null,
        linkId: link.id, sessionHash: guest?.hash ?? null, openPublic: true });
      if (openPrincipal) return { principal: openPrincipal, session: guest };
    }
    throw new HttpError(401, "unauthorized", "Page sign-in required");
  }
  const role: Role = link.role === "owner" && session?.role === "guest" ? "guest" : link.role;
  const principal = localPagePrincipal(t, { role, accountId: session?.account_id ?? null,
    linkId: link.id, sessionHash: session?.hash ?? null });
  if (principal) return { principal, session };
  const isTransitoryInvite = link.role !== "display" && isTransitoryRoom(t);
  if (link.role !== "display" && (t.db.get<boolean>("open_readers", false) || isTransitoryInvite)) {
    const guest = options?.keepPublicSession && session?.role === "guest" ? session : null;
    const openPrincipal = localPagePrincipal(t, { role: "guest", accountId: guest?.account_id ?? null,
      linkId: link.id, sessionHash: guest?.hash ?? null, openPublic: true }, link.key);
    if (openPrincipal) return { principal: openPrincipal, session: guest };
  }
  throw new HttpError(401, "unauthorized", "Page sign-in required");
}
