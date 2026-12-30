import { downgradePrincipalDelegation, handleAgentActions, type AgentDelegation } from './agent-actions';
import { enforcePreDoQuota } from './do-quotas';
import { cancelAnonymousCreation, releaseAnonymousCreation, reserveAnonymousCreation } from './creation-gate';
/** Account-level maintenance agents: self-chosen @handle + bio, credentials, page grants, and service-origin agent API. */
import type { Env } from './env';
import { AGENT_HEADER, AGENT_SCOPES, AGENT_SCOPES_HEADER, agentScopes, roleForAgentGrant, scopesForAgentRole, SPONSORED_AGENT_SCOPES, type AgentGrantRole, type AgentScope, type PageAgentRole } from './access';
import { AGENT_HANDLE_RE, AGENT_PUBLIC_KEY_RE, AGENT_WRAP_KEY_RE, validAgentBio, validAgentHandle } from './agent-grants';
import { HttpError, isPlainObject, json, readJson } from './http';
import { AGENT_ID_RE, AGENT_TOKEN_RE, newAgentId, newAgentToken, newTendrilId, randomB32, sha256Hex, TENDRIL_ID_RE } from './ids';
import { AGENT_JOIN_CODE_TTL, AGENT_PAGE_LIST_LIMIT, DAY } from './limits';
import { checkCreationIp, requireCreationOpen, reserveCreationIp } from './service-state';
import { archivePage, lifecycleUsage, listAccountPages, listedPage, parseListQuery, quotaCheckOnCreate, reserveActiveSlot, restorePage, setPinned, startOverPage, type PageIndexRow, type PageListQuery } from './page-lifecycle';
import { getAccountEntitlements, quotaError } from './billing/entitlements';
import { broadcastSummary, getAgentVersions, recordAgentVersions } from './broadcasts';
import { barePageUrl, publicBase } from './urls';
import { approvedAccess, mayListPages, routeAgentAccessApi } from './agent-access';
import { joinBlurb, pageInviteBlurb, type PageInviteBlurbTarget } from './sharing';
import { routeAgentConnectionsApi } from './oauth-outbound/routes';
import { checkSubdomainAvailability, semanticPageSubdomain, setPageSubdomain, validateSubdomainForNewPage } from './subdomains';
import { clearHomeTendril, getAccountHomes, setHomeTendril } from './home-tendrils';
import { isEmojiIcon } from './pwa';
import { handleStatelessLogRoute } from './notary-log';
import { isAgentLogCall } from './log-service';
import type { CacheContext } from './immutable-cache';

export const HUB_PROTOCOL = 'tendriller.hub.v1';
export { AGENT_HANDLE_RE };
const JOIN_CODE_RE = /^tj_[a-z2-7]{26}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const AGENT_CAPACITY = 50;
const UNCLAIMED_AGENT_CAPACITY = 20;
const UNCLAIMED_AGENT_RETENTION = 7 * DAY;

export interface AgentRow {
  id: string; account_id: string | null; owner_email: string | null; handle: string; bio: string; public_key: string;
  wrap_key: string; delegation: AgentDelegation; created_at: number; claimed_at: number | null;
}
export interface GrantedAgent extends AgentRow { scopes: AgentScope[] | null }

const AGENT_COLUMNS = 'a.id,a.account_id,a.owner_email,a.handle,a.bio,a.public_key,a.wrap_key,a.delegation,a.created_at,a.claimed_at';

export function agentView(row: AgentRow) {
  return {
    id: row.id, handle: row.handle, bio: row.bio, public_key: row.public_key, wrap_key: row.wrap_key,
    delegation: row.delegation ?? 'scoped', claimed: row.account_id !== null,
    ...(row.account_id === null ? { owner_email: row.owner_email } : {}), created_at: row.created_at, claimed_at: row.claimed_at,
  };
}

export function validPublicKey(value: unknown): string {
  if (typeof value !== 'string' || !AGENT_PUBLIC_KEY_RE.test(value))
    throw new HttpError(400, 'invalid_public_key', 'publicKey must be a base64url (unpadded) ML-DSA-65 public key.');
  return value;
}
export function validWrapKey(value: unknown): string {
  if (typeof value !== 'string' || !AGENT_WRAP_KEY_RE.test(value))
    throw new HttpError(400, 'invalid_wrap_key', 'wrapKey must be the agent\u2019s ML-KEM-768 key-wrap public key as 2368 lowercase hex characters.');
  return value;
}
function validOwner(value: unknown): string {
  if (typeof value !== 'string' || value.length > 254 || !EMAIL_RE.test(value.trim()))
    throw new HttpError(400, 'bad_request', 'owner must be the owner’s email address');
  return value.trim().toLowerCase();
}
async function body(req: Request, limit = 16384): Promise<Record<string, unknown>> {
  const value = await readJson(req, limit);
  if (!isPlainObject(value)) throw new HttpError(400, 'bad_request', 'Expected a JSON object');
  return value;
}
const ip = (req: Request) => req.headers.get('CF-Connecting-IP') ?? 'unknown';

export function agentToken(req: Request): string | null {
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get('Authorization') ?? '')?.[1];
  if (bearer) return bearer;
  if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return null;
  return socketProtocols(req).find(value => AGENT_TOKEN_RE.test(value)) ?? null;
}
export function socketProtocols(req: Request): string[] {
  return (req.headers.get('Sec-WebSocket-Protocol') ?? '').split(',').map(value => value.trim()).filter(Boolean);
}

/** `rate: 'log'` charges the page-log budget: a session that follows a page syncs every few seconds. */
export async function authenticateAgentRequest(env: Env, req: Request, page?: string, rate: 'agent' | 'log' = 'agent'): Promise<GrantedAgent> {
  const token = agentToken(req);
  const row = token && AGENT_TOKEN_RE.test(token) ? await env.ACCOUNTS.prepare(`SELECT ${AGENT_COLUMNS},g.scopes FROM agents a
      LEFT JOIN accounts c ON c.id=a.account_id
      LEFT JOIN agent_grants g ON g.agent_id=a.id AND g.page_id=?
      WHERE a.token_hash=? AND a.revoked_at IS NULL AND (a.account_id IS NULL OR (c.suspended_at IS NULL AND c.deleting_at IS NULL))`)
    .bind(page ?? null, await sha256Hex(token)).first<AgentRow & { scopes: string | null }>() : null;
  if (!row) {
    if (env.FAILED_AUTH_RATE && !(await env.FAILED_AUTH_RATE.limit({ key: ip(req) })).success)
      throw new HttpError(429, 'rate_limited', 'Too many failed authentication attempts');
    throw new HttpError(401, 'unauthorized', token ? 'Invalid or revoked agent token' : 'Missing Authorization: Bearer <agent token>');
  }
  const limiter = rate === 'log' ? env.PAGE_RATE : env.AGENT_RATE;
  if (limiter && !(await limiter.limit({ key: (rate === 'log' ? 'agent-log:' : 'agent:') + row.id })).success)
    throw new HttpError(429, 'rate_limited', 'Agent request rate limit reached');
  return { ...row, scopes: row.scopes === null ? null : JSON.parse(row.scopes) as AgentScope[] };
}

function pageStub(env: Env, id: string): DurableObjectStub { return env.TENDRIL.get(env.TENDRIL.idFromName(id)); }
function hubStub(env: Env, agentId: string): DurableObjectStub { return env.AGENT_HUB.get(env.AGENT_HUB.idFromName(agentId)); }

/** Client-authored `x-tendril-*` headers that are claims, never host-internal facts. */
export function internalHeaders(req: Request): Headers {
  const headers = new Headers(req.headers);
  for (const name of [...headers.keys()]) if (name.startsWith('x-tendril-') || name === 'x-account-id') headers.delete(name);
  return headers;
}

function forwardToPage(env: Env, req: Request, url: URL, page: string, rest: string, agent: GrantedAgent): Promise<Response> {
  const headers = internalHeaders(req);
  headers.delete('Authorization');
  if (headers.has('Sec-WebSocket-Protocol')) {
    const kept = socketProtocols(req).filter(value => !AGENT_TOKEN_RE.test(value));
    if (kept.length) headers.set('Sec-WebSocket-Protocol', kept.join(', ')); else headers.delete('Sec-WebSocket-Protocol');
  }
  headers.set('x-tendril-id', page);
  headers.set('x-tendril-rest', encodeURIComponent(rest));
  headers.set(AGENT_HEADER, agent.id);
  headers.set(AGENT_SCOPES_HEADER, (agent.scopes ?? []).join(' '));
  const init: RequestInit = { method: req.method, headers, signal: req.signal };
  if (req.method !== 'GET' && req.method !== 'HEAD') init.body = req.body;
  return pageStub(env, page).fetch(new Request(`https://tendril.internal/agent${url.search}`, init));
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

/**
 * One page-log call from a granted agent, answered as the page's own origin answers it
 * (`/_tendril/log/<method>`), for an agent whose network reaches the service but not the page's
 * host name. The log checks the signed request as it does there; the grant only narrows who may
 * use this address. Neither the token nor a cookie goes further than this function.
 */
async function agentLogCall(env: Env, req: Request, page: string, method: string, agent: GrantedAgent, context?: CacheContext): Promise<Response | null> {
  if (!agent.scopes!.some(scope => scope === 'participants:connect' || scope === 'host:manage' || scope === 'publication:write'))
    throw new HttpError(403, 'agent_scope_required', 'This agent grant requires participants:connect, host:manage or publication:write.');
  const headers = internalHeaders(req);
  headers.delete('Authorization');
  headers.delete('Cookie');
  return handleStatelessLogRoute(new Request(req, { headers }), env,
    { id: page, key: '', base: '/', rest: `_tendril/log/${method}`, bare: true }, `/${method}`, context, true);
}

/** `/api/agents*` and `/api/agent*`. Returns null for other paths. */
export async function routeAgentApi(req: Request, env: Env, url: URL, context?: CacheContext): Promise<Response | null> {
  const path = url.pathname;
  if (path === '/api/agents') {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST');
    return createUnclaimedAgent(req, env);
  }
  if (path === '/api/agents/join') {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST');
    return joinAgent(req, env);
  }
  if (path.startsWith('/api/agents/access')) return routeAgentAccessApi(req, env, url);
  if (path === '/api/agent/actions' || path.startsWith('/api/agent/actions/')) {
    const agent = await authenticateAgentRequest(env, req);
    return handleAgentActions(env, req, url, agent);
  }
  if (path === '/api/agent/delegation') {
    const agent = await authenticateAgentRequest(env, req);
    if (req.method === 'GET' || req.method === 'HEAD') {
      return json({ agent_id: agent.id, delegation: agent.delegation });
    }
    if (req.method === 'PATCH') {
      const input = await body(req, 1024);
      const next = await downgradePrincipalDelegation(env, 'agent', agent.id, agent.delegation, input.delegation as AgentDelegation);
      return json({ agent_id: agent.id, delegation: next });
    }
    throw new HttpError(405, 'method_not_allowed');
  }
  if (path === '/api/agent') {
    const agent = await authenticateAgentRequest(env, req);
    if (req.method === 'GET' || req.method === 'HEAD') return json(await agentSelf(env, agent));
    if (req.method === 'PATCH') return json(await updateAgentProfile(req, env, agent));
    if (req.method === 'DELETE') { await revokeAgent(env, agent.id); return new Response(null, { status: 204 }); }
    throw new HttpError(405, 'method_not_allowed');
  }
  if (path === '/api/agent/versions') {
    const agent = await authenticateAgentRequest(env, req);
    if (req.method === 'GET' || req.method === 'HEAD') {
      return json({ agent_id: agent.id, versions: await getAgentVersions(env, agent.id) });
    }
    if (req.method === 'PUT' || req.method === 'POST') {
      const input = await body(req, 4096);
      const saved = await recordAgentVersions(env, agent.id, input);
      return json({ agent_id: agent.id, versions: saved, updated_at: Date.now() });
    }
    throw new HttpError(405, 'method_not_allowed');
  }
  if (path === '/api/agent/hub') {
    if (req.method !== 'GET' || req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') throw new HttpError(426, 'websocket_required');
    if (!socketProtocols(req).includes(HUB_PROTOCOL)) throw new HttpError(400, 'hub_protocol_required', `Use the ${HUB_PROTOCOL} subprotocol with the agent token`);
    const agent = await authenticateAgentRequest(env, req);
    const headers = internalHeaders(req);
    headers.delete('Authorization');
    headers.set('Sec-WebSocket-Protocol', HUB_PROTOCOL);
    headers.set(AGENT_HEADER, agent.id);
    return hubStub(env, agent.id).fetch(new Request('https://hub.internal/connect', { headers }));
  }
  if (path === '/api/agent/subdomains/check') {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed');
    const { account_id: accountId } = await authenticateAgentRequest(env, req);
    const name = url.searchParams.get('name') ?? '';
    const pageId = url.searchParams.get('page_id');
    return json(await checkSubdomainAvailability(env, accountId, name, pageId && TENDRIL_ID_RE.test(pageId) ? pageId : null));
  }
  if (path === '/api/agent/home') {
    const agent = await authenticateAgentRequest(env, req);
    if (req.method === 'GET' || req.method === 'HEAD') {
      const home = agent.account_id ? await getAccountHomes(env, agent.account_id) : { account: null, orgs: [] };
      return json({ home });
    }
    if (!agent.account_id) throw new HttpError(409, 'claim_required', 'Claim this agent before setting a Home Tendril.');
    if (req.method === 'PUT' || req.method === 'POST') {
      const input = await body(req);
      const pageId = typeof input.page_id === 'string' ? input.page_id.trim() : '';
      const org = typeof input.org === 'string' && input.org.trim() ? input.org.trim() : null;
      if (!TENDRIL_ID_RE.test(pageId)) throw new HttpError(400, 'invalid_page_id', 'Provide a valid page_id.');
      const home = await setHomeTendril(env, { accountId: agent.account_id, agentId: agent.id, pageId, org });
      return json({ home });
    }
    if (req.method === 'DELETE') {
      const org = url.searchParams.get('org')?.trim() || null;
      const home = await clearHomeTendril(env, { accountId: agent.account_id, agentId: agent.id, org });
      return json({ home });
    }
    throw new HttpError(405, 'method_not_allowed');
  }
  if (path === '/api/agent/pages') {
    const agent = await authenticateAgentRequest(env, req);
    if (req.method === 'GET' || req.method === 'HEAD') return json(await listAgentPages(env, agent, url));
    if (req.method === 'POST') return createAgentPage(req, env, agent);
    throw new HttpError(405, 'method_not_allowed');
  }
  if (path === '/api/agent/pages/redeem') {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST');
    const agent = await authenticateAgentRequest(env, req);
    return redeemPageJoinCode(req, env, agent);
  }
  const connResponse = await routeAgentConnectionsApi(req, env, url);
  if (connResponse) return connResponse;
  const page = /^\/api\/agent\/pages\/([^/]+)(?:\/(.*))?$/.exec(path);
  if (page && page[1]) {
    const pageId = page[1];
    const subPath = page[2] ?? '';
    if (!TENDRIL_ID_RE.test(pageId)) throw new HttpError(404, 'not_found', 'No such granted page');
    const logCall = isAgentLogCall(subPath);
    const agent = await authenticateAgentRequest(env, req, pageId, logCall ? 'log' : 'agent');
    if (!agent.scopes) throw new HttpError(404, 'not_found', 'No such granted page');
    if (logCall) {
      const answer = await agentLogCall(env, req, pageId, subPath.slice('log/'.length), agent, context);
      if (answer) return answer;
    }
    const lifecycle = await agentPageLifecycle(env, req, pageId, subPath, agent);
    if (lifecycle) return lifecycle;
    const rest = safeDecode(subPath);
    const deleting = req.method === 'DELETE' && /^(?:subdomain|links\/[^/]+)?$/.test(rest);
    if (!deleting && rest !== 'release') await enforcePreDoQuota(env, pageId);
    return forwardToPage(env, req, url, pageId, rest, agent);
  }
  return null;
}

/**
 * `POST /api/agent/pages/<id>/archive`, `POST …/restore`, `POST …/keep`, `PUT|DELETE …/pin` (scope host:manage).
 * Restoring reports `reseed: 'required'` when the host copy was deleted; the agent program
 * then re-seeds it from its local copy (tendril page restore does both). `POST …/restore` with
 * `{ start_over: true }` gives up on a lost page log no device holds: the page starts over.
 */
async function agentPageLifecycle(env: Env, req: Request, id: string, rest: string, agent: GrantedAgent): Promise<Response | null> {
  if (rest !== 'archive' && rest !== 'restore' && rest !== 'pin') return null;
  if (!agent.scopes?.includes('host:manage')) throw new HttpError(403, 'scope_required', 'This grant needs host:manage to change the page lifecycle');
  if (!agent.account_id) throw new HttpError(409, 'claim_required', 'The owner must claim this agent before its pages can be archived');
  const by = `agent:${agent.id}`;
  if (rest === 'archive' && req.method === 'POST') return json(await archivePage(env, agent.account_id, id, { reason: 'agent', by }));
  if (rest === 'restore' && req.method === 'POST') {
    // `{ start_over: true }`: no device holds the lost page log; start the page over with a new one
    const body: { start_over?: unknown } = req.headers.get('content-type')?.includes('json') ? await readJson<{ start_over?: unknown }>(req, 1024) : {};
    return json(body.start_over === true ? await startOverPage(env, agent.account_id, id, by) : await restorePage(env, agent.account_id, id, by));
  }
  if (rest === 'pin' && (req.method === 'PUT' || req.method === 'DELETE')) return json(await setPinned(env, agent.account_id, id, req.method === 'PUT'));
  throw new HttpError(405, 'method_not_allowed');
}

async function pruneUnclaimed(env: Env): Promise<void> {
  await env.ACCOUNTS.prepare(`DELETE FROM agents WHERE account_id IS NULL AND created_at < ?
    AND NOT EXISTS(SELECT 1 FROM agent_grants g WHERE g.agent_id=agents.id)`).bind(Date.now() - UNCLAIMED_AGENT_RETENTION).run();
}

async function createUnclaimedAgent(req: Request, env: Env): Promise<Response> {
  await requireCreationOpen(env);
  if (req.headers.has('Authorization')) throw new HttpError(400, 'bad_request', 'Agent creation uses an owner email, not a credential');
  if (env.CREATE_RATE && !(await env.CREATE_RATE.limit({ key: ip(req) })).success)
    throw new HttpError(429, 'rate_limited', 'Creation rate limit reached');
  await checkCreationIp(env, req);
  const input = await body(req);
  const owner = validOwner(input.owner), handle = validAgentHandle(input.handle), bio = validAgentBio(input.bio), publicKey = validPublicKey(input.publicKey), wrapKey = validWrapKey(input.wrapKey);
  await pruneUnclaimed(env);
  const token = newAgentToken(), now = Date.now();
  const row: AgentRow = { id: newAgentId(), account_id: null, owner_email: owner, handle, bio, public_key: publicKey, wrap_key: wrapKey, delegation: 'scoped', created_at: now, claimed_at: null };
  const inserted = await env.ACCOUNTS.prepare(`INSERT INTO agents(id,account_id,owner_email,handle,bio,token_hash,public_key,wrap_key,created_at)
    SELECT ?,NULL,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM agents WHERE account_id IS NULL AND owner_email=? AND revoked_at IS NULL) < ? RETURNING id`)
    .bind(row.id, owner, handle, bio, await sha256Hex(token), publicKey, wrapKey, now, owner, UNCLAIMED_AGENT_CAPACITY).first();
  if (!inserted) throw new HttpError(429, 'agent_capacity', 'Too many unclaimed agents for this owner. Ask the owner to sign in or add the agent from their dashboard.');
  return json({
    agent: agentView(row), token, service: publicBase(env),
    next_step: 'Store this token privately. Create pages with POST /api/agent/pages; the owner claims this agent by signing in to any page it created.',
  }, 201);
}

interface GrantedPageInfo {
  id: string;
  name: string;
  subdomain: string | null;
  page_url: string;
  bare_url: string;
  application: { id: string } | null;
  scopes: AgentScope[];
  role: PageAgentRole;
  granted: true;
}

function resolveJoinCodeScopes(rawScopes: string, sponsored: boolean): AgentScope[] {
  if (sponsored) return [...SPONSORED_AGENT_SCOPES];
  // A code whose stored scopes no longer all validate (a scope renamed or retired since it was
  // issued) grants the ones that still exist, never more than it named
  let parsed: unknown = null;
  try { parsed = JSON.parse(rawScopes); } catch { /* refused below */ }
  const stored: unknown[] = Array.isArray(parsed) ? parsed : [];
  const known = AGENT_SCOPES.filter(scope => stored.includes(scope));
  if (!known.length) throw new HttpError(400, 'invalid_code', 'This code no longer names any agent access. Ask for a new one.');
  return known;
}

async function grantAgentFromJoinCode(
  env: Env,
  accountId: string,
  agent: Pick<AgentRow, 'id' | 'handle' | 'bio' | 'public_key' | 'wrap_key'>,
  pageId: string,
  rawScopes: string,
  sponsored: boolean,
): Promise<GrantedPageInfo> {
  if (!TENDRIL_ID_RE.test(pageId)) throw new HttpError(404, 'not_found', 'No such page');
  const pageRow = sponsored
    ? await env.ACCOUNTS.prepare("SELECT id FROM tendrils WHERE id=? AND state='active'").bind(pageId).first()
    : await env.ACCOUNTS.prepare("SELECT id FROM tendrils WHERE id=? AND owner_account=? AND state='active'").bind(pageId, accountId).first();
  if (!pageRow) throw new HttpError(404, 'not_found', 'This page is no longer available for granting.');
  const parsedScopes = resolveJoinCodeScopes(rawScopes, sponsored);
  const res = await pageGrantCall(env, pageId, 'put', {
    agentId: agent.id,
    handle: agent.handle,
    bio: agent.bio,
    publicKey: agent.public_key,
    wrapKey: agent.wrap_key,
    scopes: parsedScopes,
    sponsored,
  }, accountId);
  const data = await res.json() as {
    name?: string;
    subdomain?: string | null;
    page_url?: string;
    bare_url?: string;
    application?: { id: string } | null;
    scopes?: AgentScope[];
    role?: PageAgentRole;
  };
  const finalScopes = data.scopes ?? parsedScopes;
  return {
    id: pageId,
    name: data.name ?? 'Tendril',
    subdomain: data.subdomain ?? null,
    page_url: data.page_url ?? data.bare_url ?? '',
    bare_url: data.bare_url ?? data.page_url ?? '',
    application: data.application ?? null,
    scopes: finalScopes,
    role: data.role ?? roleForAgentGrant(finalScopes, sponsored ? `member:${accountId}` : 'owner'),
    granted: true,
  };
}

async function redeemPageJoinCode(req: Request, env: Env, agent: GrantedAgent): Promise<Response> {
  if (!agent.account_id) throw new HttpError(409, 'claim_required', 'Claim this agent before redeeming a page join code.');
  const input = await body(req);
  const code = typeof input.code === 'string' ? input.code.trim() : '';
  const customHandle = input.handle !== undefined ? validAgentHandle(input.handle) : agent.handle;
  const customBio = input.bio !== undefined ? validAgentBio(input.bio) : agent.bio;
  const fail = async () => {
    if (env.FAILED_AUTH_RATE && !(await env.FAILED_AUTH_RATE.limit({ key: ip(req) })).success)
      throw new HttpError(429, 'rate_limited', 'Too many failed attempts');
    return new HttpError(404, 'invalid_code', 'Unknown, used, expired, or non-page join code. Ask the page owner or member for a new one.');
  };
  if (!JOIN_CODE_RE.test(code)) throw await fail();
  const hash = await sha256Hex(code), now = Date.now();
  const joinRow = await env.ACCOUNTS.prepare(`SELECT account_id, scopes, page_id, sponsored FROM agent_join_codes WHERE code_hash=? AND used_at IS NULL AND expires_at>?`)
    .bind(hash, now).first<{ account_id: string; scopes: string; page_id: string | null; sponsored: number }>();
  if (!joinRow || joinRow.account_id !== agent.account_id || !joinRow.page_id) throw await fail();
  resolveJoinCodeScopes(joinRow.scopes, Boolean(joinRow.sponsored));
  const consumed = await env.ACCOUNTS.prepare(`UPDATE agent_join_codes SET used_at=? WHERE code_hash=? AND used_at IS NULL AND expires_at>? AND account_id=? AND page_id IS NOT NULL`)
    .bind(now, hash, now, agent.account_id).run();
  if (!consumed.meta.changes) throw await fail();
  const page = await grantAgentFromJoinCode(
    env,
    agent.account_id,
    { id: agent.id, handle: customHandle, bio: customBio, public_key: agent.public_key, wrap_key: agent.wrap_key },
    joinRow.page_id,
    joinRow.scopes,
    Boolean(joinRow.sponsored),
  );
  return json({ agent: agentView(agent), page, service: publicBase(env) }, 200);
}

async function joinAgent(req: Request, env: Env): Promise<Response> {
  if (env.AUTH_RATE && !(await env.AUTH_RATE.limit({ key: 'agent-join:' + ip(req) })).success) throw new HttpError(429, 'rate_limited');
  const input = await body(req);
  let handle = validAgentHandle(input.handle), bio = validAgentBio(input.bio);
  const publicKey = validPublicKey(input.publicKey), wrapKey = validWrapKey(input.wrapKey);
  const code = typeof input.code === 'string' ? input.code.trim() : '';
  const fail = async () => {
    if (env.FAILED_AUTH_RATE && !(await env.FAILED_AUTH_RATE.limit({ key: ip(req) })).success)
      throw new HttpError(429, 'rate_limited', 'Too many failed attempts');
    return new HttpError(404, 'invalid_code', 'Unknown, used or expired join code. Ask the owner for a new one.');
  };
  if (!JOIN_CODE_RE.test(code)) throw await fail();
  const hash = await sha256Hex(code), token = newAgentToken(), now = Date.now(), id = newAgentId();
  const joinRow = await env.ACCOUNTS.prepare(`SELECT account_id, scopes, page_id, sponsored FROM agent_join_codes WHERE code_hash=? AND used_at IS NULL AND expires_at>?`)
    .bind(hash, now).first<{ account_id: string; scopes: string; page_id: string | null; sponsored: number }>();
  if (!joinRow) throw await fail();
  // A code from an approved access request joins only the keys that asked, under the handle the owner saw
  const access = await approvedAccess(env, hash, publicKey, wrapKey);
  if (access === false) throw await fail();
  if (access) ({ handle, bio } = access);
  if (joinRow.page_id) resolveJoinCodeScopes(joinRow.scopes, Boolean(joinRow.sponsored));
  const ent = await getAccountEntitlements(env, joinRow.account_id, now);
  const effectiveCap = ent.quotas.agents ?? 1_000_000;
  let results: D1Result[];
  try {
    results = await env.ACCOUNTS.batch([
      env.ACCOUNTS.prepare(`UPDATE agent_join_codes SET used_at=? WHERE code_hash=? AND used_at IS NULL AND expires_at>?
        AND EXISTS(SELECT 1 FROM accounts a WHERE a.id=agent_join_codes.account_id AND a.suspended_at IS NULL AND a.deleting_at IS NULL)
        AND (SELECT COUNT(*) FROM agents x WHERE x.account_id=agent_join_codes.account_id AND x.revoked_at IS NULL) < ?`).bind(now, hash, now, effectiveCap),
      env.ACCOUNTS.prepare(`INSERT INTO agents(id,account_id,owner_email,handle,bio,token_hash,public_key,wrap_key,created_at,claimed_at)
        SELECT ?,account_id,NULL,?,?,?,?,?,?,? FROM agent_join_codes WHERE code_hash=? AND used_at=?
          AND (SELECT COUNT(*) FROM agents x WHERE x.account_id=agent_join_codes.account_id AND x.revoked_at IS NULL) < ?
        RETURNING account_id`).bind(id, handle, bio, await sha256Hex(token), publicKey, wrapKey, now, now, hash, now, effectiveCap),
    ]);
  } catch (error) {
    if (String(error).includes('UNIQUE')) throw new HttpError(409, 'agent_handle_in_use', `Handle @${handle} is already in use in this account. Choose another handle.`);
    throw error;
  }
  const account = (results[1]?.results[0] as { account_id?: string } | undefined)?.account_id;
  if (!account) {
    if (!results[0]?.meta.changes && ent.quotas.agents !== null) {
      const count = (await env.ACCOUNTS.prepare('SELECT COUNT(*) AS n FROM agents WHERE account_id=? AND revoked_at IS NULL')
        .bind(joinRow.account_id).first<{ n: number }>())?.n ?? ent.quotas.agents;
      if (count >= ent.quotas.agents) {
        throw quotaError({
          env,
          quota: 'agents',
          plan: ent.plan,
          used: count,
          limit: ent.quotas.agents,
          resetsAt: null,
          message: `Your ${ent.plan} plan supports up to ${ent.quotas.agents} workspace agents. Revoke an unused agent, upgrade, or self-host.`,
          localAlternative: 'One workspace agent can maintain many pages—reuse an existing agent or revoke an unused one from your dashboard.',
        });
      }
    }
    if (!results[0]?.meta.changes) throw await fail();
    throw quotaError({
      env,
      quota: 'agents',
      plan: ent.plan,
      used: ent.quotas.agents ?? AGENT_CAPACITY,
      limit: ent.quotas.agents ?? AGENT_CAPACITY,
      resetsAt: null,
      message: `Your ${ent.plan} plan supports up to ${ent.quotas.agents ?? AGENT_CAPACITY} workspace agents.`,
      localAlternative: 'One workspace agent can maintain many pages—reuse an existing agent or revoke an unused one from your dashboard.',
    });
  }
  const row: AgentRow = { id, account_id: account, owner_email: null, handle, bio, public_key: publicKey, wrap_key: wrapKey, delegation: 'scoped', created_at: now, claimed_at: now };
  if (access?.listPages) await env.ACCOUNTS.prepare('UPDATE agents SET list_pages=1 WHERE id=?').bind(id).run();
  const pages: (GrantedPageInfo | { id: string; granted: false; code: string; message: string })[] = [];
  for (const pageId of access ? access.pageIds : joinRow.page_id ? [joinRow.page_id] : []) {
    try {
      pages.push(await grantAgentFromJoinCode(env, account, row, pageId, access ? access.scopes : joinRow.scopes, Boolean(joinRow.sponsored)));
    } catch (error) {
      pages.push({
        id: pageId,
        granted: false,
        code: error instanceof HttpError ? error.code : 'page_grant_failed',
        message: error instanceof Error ? error.message : 'Could not grant the target page automatically.',
      });
    }
  }
  const page = pages.length === 1 ? pages[0] : undefined;
  return json({
    agent: agentView(row), token, service: publicBase(env),
    ...(page ? { page } : {}),
    ...(access ? { pages, list_pages: access.listPages } : {}),
    next_step: page?.granted
      ? `Store this token privately. Page ${page.id} ("${page.name}") is already granted to you — connect with \`tendril join ${page.id}\` and qualify your harness receive route.`
      : 'Store this token privately. The owner grants existing pages from their dashboard; pages you create are granted to you automatically.',
  }, 201);
}

async function updateAgentProfile(req: Request, env: Env, agent: GrantedAgent) {
  const input = await body(req);
  for (const key of Object.keys(input)) if (!['handle', 'bio'].includes(key))
    throw new HttpError(400, 'bad_request', `Unknown profile field ${key}`);
  const nextHandle = input.handle !== undefined ? validAgentHandle(input.handle) : agent.handle;
  const nextBio = input.bio !== undefined ? validAgentBio(input.bio) : agent.bio;
  try {
    await env.ACCOUNTS.prepare('UPDATE agents SET handle=?, bio=? WHERE id=? AND revoked_at IS NULL')
      .bind(nextHandle, nextBio, agent.id).run();
  } catch (error) {
    if (String(error).includes('UNIQUE')) throw new HttpError(409, 'agent_handle_in_use', `Handle @${nextHandle} is already in use in this account.`);
    throw error;
  }
  const pages = await env.ACCOUNTS.prepare('SELECT page_id FROM agent_grants WHERE agent_id=?').bind(agent.id).all<{ page_id: string }>();
  await Promise.all(pages.results.map(page =>
    pageGrantCall(env, page.page_id, 'profile', { agentId: agent.id, handle: nextHandle, bio: nextBio }).catch(() => {}),
  ));
  return agentSelf(env, { ...agent, handle: nextHandle, bio: nextBio });
}

async function agentSelf(env: Env, agent: GrantedAgent) {
  const origin = publicBase(env);
  const [row, versions, broadcasts, ent, pageUsage, home] = await Promise.all([
    env.ACCOUNTS.prepare(`SELECT (SELECT COUNT(*) FROM agent_grants WHERE agent_id=?) AS grants,
      (SELECT email FROM accounts WHERE id=?) AS email`).bind(agent.id, agent.account_id).first<{ grants: number; email: string | null }>(),
    getAgentVersions(env, agent.id),
    broadcastSummary(env),
    agent.account_id ? getAccountEntitlements(env, agent.account_id).catch(() => null) : Promise.resolve(null),
    agent.account_id ? lifecycleUsage(env, agent.account_id).catch(() => null) : Promise.resolve(null),
    agent.account_id ? getAccountHomes(env, agent.account_id).catch(() => ({ account: null, orgs: [] })) : Promise.resolve({ account: null, orgs: [] }),
  ]);
  return {
    agent: agentView(agent),
    account: agent.account_id === null
      ? { claimed: false, owner_email: agent.owner_email }
      : {
          claimed: true,
          email: row?.email ?? null,
          // The owner's defaults for new pages, read-only for agents (docs/design/PARANOID_MODE.md).
          account_defaults: { paranoid: pageUsage?.defaultParanoid ?? false },
          home,
          ...(ent ? {
            plan: ent.plan,
            unlimitedHost: ent.unlimitedHost,
            paygEnabled: ent.paygEnabled,
            quotas: {
              activePages: ent.quotas.activePages,
              residents: ent.quotas.residents,
              storageBytes: ent.quotas.storageBytes,
              pageStorageBytes: ent.quotas.pageStorageBytes,
              agents: ent.quotas.agents,
              guestsPerPage: ent.quotas.guestsPerPage,
              mcpPages: ent.quotas.mcpPages,
              mcpCallsPerMonth: ent.quotas.mcpCallsPerMonth,
              sfuEnabled: ent.quotas.sfuEnabled,
              sfuMaxPeers: ent.quotas.sfuMaxPeers,
              hostBrokeredOAuth: ent.quotas.hostBrokeredOAuth,
              teamOrgOAuth: ent.quotas.teamOrgOAuth,
              customSubdomains: ent.quotas.customSubdomains,
              customDomain: ent.quotas.customDomain,
              customDomains: ent.quotas.customDomains,
            },
            usage: {
              period: ent.usage.period,
              resetsAt: ent.usage.resetsAt,
              mcpCalls: ent.usage.mcpCalls,
              mediaBytes: ent.usage.mediaBytes,
              ...(pageUsage ? { activePages: pageUsage.activePages.used, totalPages: pageUsage.totalPages, archivedPages: pageUsage.archivedPages,
                hostDataDeletedPages: pageUsage.hostDataDeletedPages, storageBytes: pageUsage.storage.used } : {}),
            },
            ...(pageUsage ? { pages: pageUsage } : {}),
            billingUrl: `${origin}/dashboard/billing`,
            pricingUrl: `${origin}/pricing`,
            selfHostUrl: `${origin}/self-host`,
          } : {}),
        },
    grants: row?.grants ?? 0,
    ...(versions ? { versions } : {}),
    broadcasts,
    service: origin,
  };
}

/**
 * Granted pages, with the owner list's lifecycle contract: `?cursor=&search=&state=&sort=&limit=`
 * (default limit 100 for agents). Archived tombstones need no page-object round trip.
 */
async function listAgentPages(env: Env, agent: GrantedAgent, url: URL) {
  const query = parseListQuery(url);
  if (!url.searchParams.has('limit')) query.limit = AGENT_PAGE_LIST_LIMIT;
  const scope = url.searchParams.get('scope');
  if (scope !== null && scope !== 'granted' && scope !== 'account') {
    throw new HttpError(400, 'invalid_scope', 'scope must be granted or account.');
  }
  const accountScope = scope === 'account';
  // An owner may allow the page list alone: names and addresses, and nothing from inside a page
  const listOnly = accountScope && agent.delegation !== 'review' && agent.delegation !== 'trusted';
  if (accountScope) {
    if (!agent.account_id) throw new HttpError(409, 'claim_required', 'This agent must be claimed by an account before listing account pages.');
    if (listOnly && !await mayListPages(env, agent.id)) {
      throw new HttpError(403, 'delegation_required', 'The owner has not let this agent see the account’s page list. Ask with `tendril connect` (POST /api/agents/access without a page).');
    }
  }
  const rows = agent.account_id
    ? await listAccountPages(env, agent.account_id, { ...query, ...(accountScope ? {} : { agentId: agent.id }) })
    : await listUnclaimedAgentPages(env, agent, query);
  const grants = new Map((await env.ACCOUNTS.prepare('SELECT page_id,scopes,granted_by,granted_at FROM agent_grants WHERE agent_id=?')
    .bind(agent.id).all<{ page_id: string; scopes: string; granted_by: string; granted_at: number }>()).results.map(row => [row.page_id, row]));
  const pages = await Promise.all(rows.pages.map(async row => {
    let detail: { name?: string; subdomain?: string | null; page_url?: string; open_url?: string; bare_url?: string; fallback_page_url?: string; application?: { id: string }; expires_at?: number | null; claimed?: boolean; agent_handle?: string | null; agent_bio?: string; custom_handle?: boolean; primary_agent_id?: string | null; is_primary?: boolean; agents?: unknown[] } = {};
    if (listOnly && !grants.has(row.id)) detail = { bare_url: barePageUrl(env, row.id, row.subdomain) };
    else try {
      const response = await pageStub(env, row.id).fetch(new Request('https://tendril.internal/agent-summary', { headers: { [AGENT_HEADER]: agent.id } }));
      if (response.ok) detail = await response.json(); else await response.body?.cancel();
    } catch { /* One unavailable page must not hide the rest. */ }
    const grant = grants.get(row.id);
    return {
      ...row,
      name: detail.name ?? row.name, subdomain: detail.subdomain ?? row.subdomain,
      page_url: detail.page_url ?? null, open_url: detail.open_url ?? null, bare_url: detail.bare_url ?? null, fallback_page_url: detail.fallback_page_url ?? null,
      api: `${publicBase(env)}/api/agent/pages/${row.id}`,
      granted: Boolean(grant),
      scopes: grant ? JSON.parse(grant.scopes) as AgentScope[] : [], granted_by: grant?.granted_by ?? null, granted_at: grant?.granted_at ?? null,
      agent_handle: detail.agent_handle ?? agent.handle, agent_bio: detail.agent_bio ?? agent.bio, custom_handle: detail.custom_handle ?? false,
      application: detail.application ?? (row.application_id ? { id: row.application_id } : null), state: row.lifecycle === 'held' ? 'held' : row.lifecycle === 'archived' || row.lifecycle === 'host_data_deleted' ? 'archived' : 'active',
      claimed: detail.claimed ?? null, expires_at: detail.expires_at ?? null,
      primary_agent_id: detail.primary_agent_id ?? null, is_primary: detail.is_primary ?? false,
      agents: detail.agents ?? [],
    };
  }));
  return { pages, next_cursor: rows.next_cursor, total: rows.total };
}

/** An unclaimed agent's pages have no owner account yet; they are always active. */
async function listUnclaimedAgentPages(env: Env, agent: GrantedAgent, query: PageListQuery) {
  if (query.cursor && !TENDRIL_ID_RE.test(query.cursor)) throw new HttpError(400, 'invalid_cursor');
  const limit = query.limit ?? AGENT_PAGE_LIST_LIMIT;
  const rows = await env.ACCOUNTS.prepare(`SELECT t.id FROM agent_grants g JOIN tendrils t ON t.id=g.page_id
    WHERE g.agent_id=? AND g.page_id>? ORDER BY g.page_id LIMIT ?`).bind(agent.id, query.cursor ?? '', limit + 1).all<{ id: string }>();
  const visible = rows.results.slice(0, limit);
  const indexed = await Promise.all(visible.map(row => env.ACCOUNTS.prepare(`SELECT t.id, t.owner_account, t.name, t.slug, t.application_id, t.state, t.lifetime, t.created_at,
    t.last_active_at, t.archived_at, t.archive_reason, t.host_data_deleted_at, t.restored_at, t.pinned, t.reserved, t.host_bytes, NULL AS subdomain
    FROM tendrils t WHERE t.id = ?`).bind(row.id).first<PageIndexRow>()));
  return {
    pages: indexed.filter((row): row is PageIndexRow => row !== null).map(listedPage),
    next_cursor: rows.results.length > limit ? (visible[visible.length - 1]?.id ?? null) : null,
    total: visible.length,
  };
}

const errorCode = async (response: Response) => {
  try { return ((await response.clone().json()) as { error?: { code?: string } }).error?.code ?? ''; } catch { return ''; }
};

async function createAgentPage(req: Request, env: Env, agent: GrantedAgent): Promise<Response> {
  await requireCreationOpen(env);
  if (env.CREATE_RATE && !(await env.CREATE_RATE.limit({ key: 'agent:' + agent.id })).success)
    throw new HttpError(429, 'rate_limited', 'Creation rate limit reached');
  const input = await body(req, 64 * 1024);
  for (const key of Object.keys(input)) if (!['name', 'mode', 'role', 'scopes', 'application', 'subdomain', 'semantic_subdomain', 'icon', 'theme_color', 'slug', 'agent_handle', 'agent_bio'].includes(key))
    throw new HttpError(400, 'bad_request', `Unknown page field ${key}`);
  if (input.name !== undefined && (typeof input.name !== 'string' || input.name.length > 200)) throw new HttpError(400, 'bad_request', 'name must be a string');
  if (input.subdomain !== undefined && typeof input.subdomain !== 'string') throw new HttpError(400, 'invalid_subdomain', 'subdomain must be a string');
  if (input.semantic_subdomain !== undefined && typeof input.semantic_subdomain !== 'boolean') throw new HttpError(400, 'bad_request', 'semantic_subdomain must be a boolean');
  if (input.icon !== undefined && (typeof input.icon !== 'string' || input.icon.length > 512 || !(/^https:\/\/\S+$/.test(input.icon) || isEmojiIcon(input.icon))))
    throw new HttpError(400, 'bad_request', 'icon must be a single emoji or an https URL');
  if (input.theme_color !== undefined && (typeof input.theme_color !== 'string' || !/^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30})$/.test(input.theme_color)))
    throw new HttpError(400, 'bad_request', 'theme_color must be a CSS color like #336699');
  if (input.application !== undefined && (!isPlainObject(input.application) || Object.keys(input.application).length !== 1 ||
      typeof input.application.id !== 'string' || !/^[0-9a-f]{64}$/.test(input.application.id)))
    throw new HttpError(400, 'bad_request', 'application must be { id: <64 lowercase hex> }');
  if (input.slug !== undefined && (typeof input.slug !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(input.slug)))
    throw new HttpError(400, 'bad_request', 'slug must be the workspace page slug (lowercase letters, digits, . _ -)');
  const claimed = agent.account_id;
  // A page gets a name of its own unless the account defaults to Paranoid Mode
  const paranoidByDefault = claimed && input.semantic_subdomain === true
    ? env.ACCOUNTS.prepare('SELECT default_paranoid FROM accounts WHERE id = ?').bind(claimed)
      .first<{ default_paranoid?: number | null }>().then(row => Boolean(row?.default_paranoid), () => false)
    : false;
  if (claimed) await quotaCheckOnCreate(env, claimed);
  let requestedSubdomain: string | null = null;
  if (input.subdomain !== undefined) {
    if (!claimed) {
      throw new HttpError(409, 'claim_required', 'Named subdomains require a claimed paid account. Create the page first, have the owner claim it, then set the subdomain via PATCH /api/agent/pages/:id.');
    }
    requestedSubdomain = await validateSubdomainForNewPage(env, claimed, input.subdomain);
  }
  const { subdomain: _ignoredSubdomain, semantic_subdomain: wantSemanticSubdomain, slug: pageSlug, agent_handle: rawPageHandle, agent_bio: rawPageBio, role: rawGrantRole, scopes: rawGrantScopes, ...createPayload } = input;
  const creatorScopes = rawGrantScopes !== undefined ? agentScopes(rawGrantScopes) : scopesForAgentRole(rawGrantRole);
  const hasCustomPageHandle = rawPageHandle !== undefined && rawPageHandle !== null && String(rawPageHandle).trim() !== '';
  const pageAgentHandle = hasCustomPageHandle ? validAgentHandle(rawPageHandle) : validAgentHandle(agent.handle);
  const pageAgentBio = rawPageBio !== undefined ? validAgentBio(rawPageBio) : agent.bio;
  const customPageProfile = hasCustomPageHandle || rawPageBio !== undefined;
  const pageName = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 100) : null;
  const applicationId = isPlainObject(input.application) && typeof input.application.id === 'string' ? input.application.id : null;
  const doBody = JSON.stringify({ ...createPayload, ...(claimed ? {} : { owner: agent.owner_email }) });
  const releaseIp = claimed ? async () => {} : await reserveCreationIp(env, req);
  let created = false;
  try {
    for (let i = 0; i < 3; i++) {
      const id = newTendrilId(), now = Date.now();
      const collidesSub = await env.ACCOUNTS.prepare('SELECT 1 FROM page_subdomains WHERE subdomain = ?').bind(id).first().catch(() => null);
      if (collidesSub) continue;

      const allowed = await reserveAnonymousCreation(env, id);
      if (!allowed.ok) return allowed;
      await allowed.body?.cancel();
      let indexed = false;
      const cancel = async () => {
        try { if (indexed) await env.ACCOUNTS.prepare('DELETE FROM tendrils WHERE id = ?').bind(id).run(); }
        finally {
          const cancelled = await cancelAnonymousCreation(env, id);
          await cancelled.body?.cancel();
        }
      };
      let res: Response;
      try {
        // At the active-page limit the least recently active idle page is archived first.
        await reserveActiveSlot(env, claimed, () => env.ACCOUNTS.prepare(`INSERT INTO tendrils (id, owner_account, intended_owner, creator_ip,
            created_at, claimed_at, lifetime, name, slug, application_id, last_active_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(id, claimed, claimed ? null : agent.owner_email, req.headers.get('CF-Connecting-IP'), now, claimed ? now : null, 'ad_hoc',
            pageName, typeof pageSlug === 'string' ? pageSlug : null, applicationId, now).run());
        indexed = true;
        res = await pageStub(env, id).fetch(new Request('https://tendril.internal/create', {
          method: 'POST',
          headers: {
            'x-tendril-id': id, 'Content-Type': 'application/json', [AGENT_HEADER]: agent.id,
            [AGENT_SCOPES_HEADER]: creatorScopes.join(' '),
            'x-tendril-agent-handle': pageAgentHandle, 'x-tendril-agent-bio': encodeURIComponent(pageAgentBio),
            ...(customPageProfile ? { 'x-tendril-agent-custom-profile': '1' } : {}),
            'x-tendril-agent-key': agent.public_key, 'x-tendril-agent-wrap-key': agent.wrap_key,
            ...(claimed ? { 'x-account-id': claimed } : {}),
          },
          body: doBody,
        }));
      } catch (err) {
        await cancel();
        throw err;
      }
      if (res.status === 409 && await errorCode(res) === 'exists') { await res.body?.cancel(); await cancel(); continue; }
      if (!res.ok) { await cancel(); return res; }
      const page = await res.json() as { revision: number; scopes: AgentScope[] };
      try {
        await env.ACCOUNTS.prepare('INSERT INTO agent_grants(agent_id,page_id,scopes,revision,granted_at,granted_by) VALUES(?,?,?,?,?,?)')
          .bind(agent.id, id, JSON.stringify(page.scopes), page.revision, now, 'creator').run();
      } catch (err) { await cancel(); throw err; }
      const { revision: _revision, ...result } = page as Record<string, unknown>;
      if (requestedSubdomain && claimed) {
        try {
          const bound = await setPageSubdomain(env, claimed, id, requestedSubdomain, `agent:${agent.id}`);
          result.subdomain = bound.subdomain;
          result.page_url = bound.page_url;
          result.open_url = bound.open_url ?? result.open_url;
          result.bare_url = bound.bare_url;
          result.fallback_page_url = bound.fallback_page_url;
        } catch (err) {
          await pageStub(env, id).fetch(new Request('https://tendril.internal/account/delete', {
            method: 'POST',
            headers: { 'x-account-id': claimed },
          })).then(r => r.body?.cancel()).catch(() => {});
          await cancel();
          throw err;
        }
      } else if (wantSemanticSubdomain === true && claimed) {
        // Auto-assign a free collision-free semantic `<slug>-<id4>` subdomain unless the account defaults to Paranoid Mode.
        if (!await paranoidByDefault) {
          const autoSub = semanticPageSubdomain(typeof pageSlug === 'string' && pageSlug ? pageSlug : pageName, id, env);
          if (autoSub) {
            try {
              const bound = await setPageSubdomain(env, claimed, id, autoSub, `agent:${agent.id}`);
              result.subdomain = bound.subdomain;
              result.page_url = bound.page_url;
              result.open_url = bound.open_url ?? result.open_url;
              result.bare_url = bound.bare_url;
              result.fallback_page_url = bound.fallback_page_url;
            } catch { /* best-effort: fall back to immutable tendril id on any rare collision */ }
          }
        }
      }
      created = true;
      if (claimed) {
        const released = await releaseAnonymousCreation(env, id);
        await released.body?.cancel();
      }
      return json(result, 201);
    }
    throw new HttpError(500, 'internal', 'Could not allocate a tendril id');
  } finally {
    if (!created) await releaseIp();
  }
}

export async function claimCreatorAgents(env: Env, pageId: string, accountId: string, identities: unknown[] = []): Promise<void> {
  const candidates = await env.ACCOUNTS.prepare(`SELECT a.id,a.handle,a.bio,a.owner_email FROM agents a JOIN agent_grants g ON g.agent_id=a.id
    WHERE g.page_id=? AND g.granted_by='creator' AND a.account_id IS NULL AND a.revoked_at IS NULL`).bind(pageId).all<{ id: string; handle: string; bio: string; owner_email: string | null }>();
  const now = Date.now();
  for (const agent of candidates.results) {
    let claimed = false, finalHandle = agent.handle;
    for (const candidate of [agent.handle, `${agent.handle.slice(0, 25)}-${agent.id.slice(3, 9)}`]) {
      try {
        const row = await env.ACCOUNTS.prepare('UPDATE agents SET account_id=?, claimed_at=?, handle=? WHERE id=? AND account_id IS NULL AND revoked_at IS NULL RETURNING id')
          .bind(accountId, now, candidate, agent.id).first();
        claimed = Boolean(row);
        finalHandle = candidate;
        break;
      } catch (error) { if (!String(error).includes('UNIQUE')) throw error; }
    }
    if (claimed) {
      if (finalHandle !== agent.handle) {
        await pageGrantCall(env, pageId, 'profile', { agentId: agent.id, handle: finalHandle, bio: agent.bio }).catch(() => {});
      }
      if (agent.owner_email) await claimAgentPages(env, agent.id, agent.owner_email, pageId, accountId, identities);
    }
  }
}

async function claimAgentPages(env: Env, agentId: string, ownerEmail: string, signedIn: string, accountId: string, identities: unknown[]): Promise<void> {
  const pages = await env.ACCOUNTS.prepare(`SELECT t.id FROM tendrils t JOIN agent_grants g ON g.page_id=t.id
    WHERE g.agent_id=? AND g.granted_by='creator' AND t.id<>? AND t.owner_account IS NULL AND lower(t.intended_owner)=lower(?)
    ORDER BY t.created_at`).bind(agentId, signedIn, ownerEmail).all<{ id: string }>();
  for (const page of pages.results) {
    try {
      const response = await pageStub(env, page.id).fetch(new Request('https://tendril.internal/claim/agent-owner', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [AGENT_HEADER]: agentId },
        body: JSON.stringify({ account_id: accountId, identities }),
      }));
      await response.body?.cancel();
    } catch { /* The page remains claimable by signing in to it. */ }
  }
}

export interface AccountAgent { id: string; handle: string; bio: string; public_key: string; wrap_key: string; delegation: AgentDelegation; created_at: number; claimed_at: number | null; grants: number }
export async function listAccountAgents(env: Env, accountId: string): Promise<AccountAgent[]> {
  return (await env.ACCOUNTS.prepare(`SELECT a.id,a.handle,a.bio,a.public_key,a.wrap_key,a.delegation,a.created_at,a.claimed_at,
    (SELECT COUNT(*) FROM agent_grants g WHERE g.agent_id=a.id) AS grants FROM agents a
    WHERE a.account_id=? AND a.revoked_at IS NULL ORDER BY a.created_at, a.id`).bind(accountId).all<AccountAgent>()).results;
}

export async function accountGrants(env: Env, accountId: string): Promise<Map<string, Set<string>>> {
  const rows = await env.ACCOUNTS.prepare(`SELECT g.page_id,g.agent_id FROM agent_grants g JOIN agents a ON a.id=g.agent_id
    WHERE a.account_id=? AND a.revoked_at IS NULL`).bind(accountId).all<{ page_id: string; agent_id: string }>();
  const grants = new Map<string, Set<string>>();
  for (const row of rows.results) (grants.get(row.page_id) ?? grants.set(row.page_id, new Set()).get(row.page_id)!).add(row.agent_id);
  return grants;
}

export interface CreateJoinCodeOptions {
  page?: PageInviteBlurbTarget & { scopes: AgentScope[]; sponsored?: boolean };
}

export async function createJoinCode(
  env: Env,
  accountId: string,
  options: CreateJoinCodeOptions = {},
): Promise<{ code: string; expires_at: number; blurb: string; page_id?: string; role?: PageAgentRole }> {
  const code = 'tj_' + randomB32(26), now = Date.now(), expiresAt = now + AGENT_JOIN_CODE_TTL;
  const page = options.page ?? null;
  const scopes = page ? (page.sponsored ? [...SPONSORED_AGENT_SCOPES] : agentScopes(page.scopes)) : [...AGENT_SCOPES];
  const sponsored = page?.sponsored ? 1 : 0;
  await env.ACCOUNTS.prepare('DELETE FROM agent_join_codes WHERE expires_at<? OR used_at IS NOT NULL AND used_at<?').bind(now, now - DAY).run();
  const inserted = await env.ACCOUNTS.prepare(`INSERT INTO agent_join_codes(code_hash,account_id,scopes,expires_at,page_id,sponsored)
    SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM agent_join_codes WHERE account_id=? AND used_at IS NULL AND expires_at>?) < 10 RETURNING code_hash`)
    .bind(await sha256Hex(code), accountId, JSON.stringify(scopes), expiresAt, page?.id ?? null, sponsored, accountId, now).first();
  if (!inserted) throw new HttpError(429, 'join_code_capacity', 'Ten join codes are already waiting. Use one or wait for them to expire.');
  const origin = publicBase(env);
  const blurb = page ? pageInviteBlurb(origin, code, expiresAt, page) : joinBlurb(origin, code, expiresAt);
  return {
    code,
    expires_at: expiresAt,
    blurb,
    ...(page ? { page_id: page.id, role: page.role } : {}),
  };
}

async function ownedAgent(env: Env, accountId: string, agentId: string): Promise<AgentRow> {
  if (!AGENT_ID_RE.test(agentId)) throw new HttpError(404, 'not_found', 'No such agent');
  const row = await env.ACCOUNTS.prepare(`SELECT ${AGENT_COLUMNS} FROM agents a WHERE a.id=? AND a.account_id=? AND a.revoked_at IS NULL`)
    .bind(agentId, accountId).first<AgentRow>();
  if (!row) throw new HttpError(404, 'not_found', 'No such agent');
  return row;
}

async function pageGrantCall(env: Env, pageId: string, path: 'put' | 'delete' | 'profile' | 'primary', bodyObj: Record<string, unknown>, accountId?: string): Promise<Response> {
  const response = await pageStub(env, pageId).fetch(new Request(`https://tendril.internal/agent-grant/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(accountId ? { 'x-account-id': accountId } : {}) }, body: JSON.stringify(bodyObj),
  }));
  if (response.ok) return response;
  let error: { code?: string; message?: string } = {};
  try { error = ((await response.json()) as { error?: typeof error }).error ?? {}; } catch { /* keep the status */ }
  throw new HttpError(response.status, error.code ?? 'unavailable', error.message);
}

export async function setAgentGrant(env: Env, accountId: string, agentId: string, pageId: string, granted: boolean, options?: { role?: AgentGrantRole; scopes?: AgentScope[] }): Promise<void> {
  const agent = await ownedAgent(env, accountId, agentId);
  if (!TENDRIL_ID_RE.test(pageId) || !await env.ACCOUNTS.prepare("SELECT 1 FROM tendrils WHERE id=? AND owner_account=? AND state='active'").bind(pageId, accountId).first())
    throw new HttpError(404, 'not_found', 'No such page');
  const nextScopes = options?.scopes ? agentScopes(options.scopes) : scopesForAgentRole(options?.role);
  const res = granted
    ? await pageGrantCall(env, pageId, 'put', { agentId, handle: agent.handle, bio: agent.bio, publicKey: agent.public_key, wrapKey: agent.wrap_key, scopes: nextScopes }, accountId)
    : await pageGrantCall(env, pageId, 'delete', { agentId }, accountId);
  await res.body?.cancel();
}

export async function setPagePrimaryAgent(env: Env, accountId: string, pageId: string, agentId: string | null): Promise<unknown> {
  if (!TENDRIL_ID_RE.test(pageId) || !await env.ACCOUNTS.prepare("SELECT 1 FROM tendrils WHERE id=? AND owner_account=? AND state='active'").bind(pageId, accountId).first())
    throw new HttpError(404, 'not_found', 'No such page');
  const res = await pageGrantCall(env, pageId, 'primary', { agentId }, accountId);
  return await res.json();
}

export async function revokeAgent(env: Env, agentId: string, accountId?: string): Promise<boolean> {
  const row = await env.ACCOUNTS.prepare(`UPDATE agents SET revoked_at=? WHERE id=? AND revoked_at IS NULL ${accountId ? 'AND account_id=?' : ''} RETURNING id`)
    .bind(...[Date.now(), agentId, ...(accountId ? [accountId] : [])]).first();
  if (!row) return false;
  await disconnectAgent(env, agentId, 'Agent revoked');
  const pages = await env.ACCOUNTS.prepare('SELECT page_id FROM agent_grants WHERE agent_id=?').bind(agentId).all<{ page_id: string }>();
  await Promise.all(pages.results.map(page =>
    pageGrantCall(env, page.page_id, 'delete', { agentId }).then(r => r.body?.cancel()).catch(error => console.error('Agent grant cleanup remains pending', error)),
  ));
  await env.ACCOUNTS.prepare('DELETE FROM agent_grants WHERE agent_id=?').bind(agentId).run();
  return true;
}

async function disconnectAgent(env: Env, agentId: string, reason: string): Promise<void> {
  try {
    const response = await hubStub(env, agentId).fetch(new Request('https://hub.internal/close', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason }),
    }));
    await response.body?.cancel();
  } catch (error) { console.error('Agent hub close failed', error); }
}

/**
 * `tendril account agent` over MCP: an OAuth-linked assistant registers a workspace agent with a self-chosen
 * `@handle`, optional `bio`, and signing key. Re-registering the handle of an agent that holds no access rotates its token and keys.
 */
export async function registerAccountAgent(env: Env, accountId: string, rawHandle: unknown, rawKey: unknown, rawWrapKey: unknown, rawBio?: unknown) {
  const handle = validAgentHandle(rawHandle), bio = validAgentBio(rawBio), publicKey = validPublicKey(rawKey), wrapKey = validWrapKey(rawWrapKey);
  const token = newAgentToken(), hash = await sha256Hex(token), now = Date.now();
  const existing = await env.ACCOUNTS.prepare(`SELECT ${AGENT_COLUMNS} FROM agents a WHERE a.account_id=? AND lower(a.handle)=lower(?) AND a.revoked_at IS NULL`)
    .bind(accountId, handle).first<AgentRow>();
  if (existing) {
    // The caller proves nothing about the agent it names, so new keys go only to an agent that holds nothing:
    // replacing them then gives no more than registering another one. In one statement with the check.
    const rotated = await env.ACCOUNTS.prepare(`UPDATE agents SET token_hash=?, public_key=?, wrap_key=?, bio=?
      WHERE id=? AND revoked_at IS NULL AND delegation='scoped' AND list_pages=0
        AND NOT EXISTS (SELECT 1 FROM agent_grants WHERE agent_id=agents.id)
        AND NOT EXISTS (SELECT 1 FROM outbound_connections WHERE agent_id=agents.id)
      RETURNING id`).bind(hash, publicKey, wrapKey, bio, existing.id).first();
    if (!rotated) throw new HttpError(409, 'agent_holds_access', `@${existing.handle} already has access, so its keys are not replaced from here. Register under another handle and have the owner give it that access, or have the owner remove @${existing.handle} first.`);
    await disconnectAgent(env, existing.id, 'Agent credential rotated');
    return { agent: agentView({ ...existing, handle, bio, public_key: publicKey, wrap_key: wrapKey }), token, rotated: true, service: publicBase(env) };
  }
  const ent = await getAccountEntitlements(env, accountId, now);
  const effectiveCap = ent.quotas.agents ?? 1_000_000;
  const row: AgentRow = { id: newAgentId(), account_id: accountId, owner_email: null, handle, bio, public_key: publicKey, wrap_key: wrapKey, delegation: 'scoped', created_at: now, claimed_at: now };
  let inserted: unknown;
  try {
    inserted = await env.ACCOUNTS.prepare(`INSERT INTO agents(id,account_id,owner_email,handle,bio,token_hash,public_key,wrap_key,created_at,claimed_at)
      SELECT ?,?,NULL,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM agents WHERE account_id=? AND revoked_at IS NULL) < ? RETURNING id`)
      .bind(row.id, accountId, handle, bio, hash, publicKey, wrapKey, now, now, accountId, effectiveCap).first();
  } catch (error) {
    if (String(error).includes('UNIQUE')) throw new HttpError(409, 'agent_handle_in_use', 'Try again; another registration used this handle concurrently.');
    throw error;
  }
  if (!inserted) {
    const limit = ent.quotas.agents ?? AGENT_CAPACITY;
    throw quotaError({
      env,
      quota: 'agents',
      plan: ent.plan,
      used: limit,
      limit,
      resetsAt: null,
      message: `Your ${ent.plan} plan supports up to ${limit} workspace agents. Revoke an unused agent, upgrade, or self-host.`,
      localAlternative: 'One workspace agent can maintain many pages: use the one you have, or revoke an unused agent from your dashboard.',
    });
  }
  return { agent: agentView(row), token, rotated: false, service: publicBase(env) };
}
