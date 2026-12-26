/** Page-object side of agent grants, @handle/bio mirrors, primary-agent selection, and hub events. */
import { agentScopes, isParticipantGrant, localAgentGrant, roleForAgentGrant, SPONSORED_AGENT_SCOPES, sponsorOf, type AgentGrantor, type AgentScope, type LocalAgentGrant } from './access';
import { addActivity } from './activity';
import { selectedApplication } from './application';
import { HttpError, json, readJson } from './http';
import { AGENT_ID_RE } from './ids';
import { notifyAgentsWatchers } from './publication-watch';
import { closeAgentHubSubscribers } from './hub-streams';
import type { Tendril } from './tendril';

export type AgentEventKind = 'grant' | 'revoked' | 'page-deleted' | 'page-lifecycle' | 'publication' | 'agents-changed' | 'proc-deadline';
export const AGENT_PUBLIC_KEY_RE = /^[A-Za-z0-9_-]{2602}[AEIMQUYcgkosw048]$/;
/** ML-KEM-768 key-wrap public key, 2368 lowercase hex (Chronolog encoding). */
export const AGENT_WRAP_KEY_RE = /^[0-9a-f]{2368}$/;
export const AGENT_HANDLE_RE = /^[a-z][a-z0-9_-]{1,31}$/;
export const AGENT_BIO_MAX = 160;
/** Placeholder/unnamed handles that cannot be used by connected agents. */
export const GENERIC_AGENT_HANDLES = new Set([
  'agent', 'personal-agent', 'default', 'default-agent', 'my-agent',
  'unnamed', 'unknown', 'anonymous', 'workspace-agent', 'tendril-agent',
  'placeholder', 'none', 'null', 'self', 'bot', 'my-bot',
]);

export function isGenericAgentHandle(value: unknown): boolean {
  const handle = typeof value === 'string' ? value.trim().replace(/^@+/, '').toLowerCase() : '';
  return !handle || GENERIC_AGENT_HANDLES.has(handle);
}

export function validAgentHandle(value: unknown): string {
  const handle = typeof value === 'string' ? value.trim().replace(/^@+/, '').toLowerCase() : '';
  if (!AGENT_HANDLE_RE.test(handle)) {
    throw new HttpError(400, 'invalid_agent_handle', 'Agent handles must be 2–32 lowercase characters starting with a letter (a-z, 0-9, _, -).');
  }
  if (GENERIC_AGENT_HANDLES.has(handle)) {
    throw new HttpError(400, 'invalid_agent_handle', `Handle @${handle} is too generic. Choose a descriptive name for this agent (for example @harbor-watch or @review-pilot).`);
  }
  return handle;
}

export function isCustomAgentProfile(t: Tendril, agentId: string): boolean {
  const map = t.db.get<Record<string, boolean>>('agent_custom_profiles', {});
  return Boolean(map && map[agentId]);
}

export function markCustomAgentProfile(t: Tendril, agentId: string, custom: boolean): void {
  const current = { ...(t.db.get<Record<string, boolean>>('agent_custom_profiles', {}) ?? {}) };
  if (custom) current[agentId] = true;
  else delete current[agentId];
  if (Object.keys(current).length) t.db.set('agent_custom_profiles', current);
  else t.db.del('agent_custom_profiles');
}

export function assertUniquePageHandle(t: Tendril, handle: string, excludeAgentId?: string): void {
  const lower = handle.toLowerCase();
  const wsClash = t.db.all<{ agent_id: string; handle: string }>('SELECT agent_id,handle FROM agent_grants')
    .find(entry => entry.agent_id !== excludeAgentId && entry.handle.toLowerCase() === lower);
  const mcpClash = t.db.all<{ grant_id: string; handle: string }>('SELECT grant_id,handle FROM mcp_connections')
    .find(entry => `mcp:${entry.grant_id}` !== excludeAgentId && entry.handle.toLowerCase() === lower);
  if (wsClash || mcpClash) {
    throw new HttpError(409, 'agent_handle_in_use', `Handle @${lower} is already used by another agent on this page. Choose a distinct handle.`);
  }
}

/** Refuse peer/sync connection when the agent still bears a missing or generic placeholder handle on this page. */
export function requireValidPageAgentHandle(t: Tendril, agentId: string): LocalAgentGrant {
  const grant = localAgentGrant(t, agentId);
  if (!grant || !AGENT_HANDLE_RE.test(grant.handle) || GENERIC_AGENT_HANDLES.has(grant.handle.toLowerCase())) {
    throw new HttpError(
      409,
      'agent_handle_required',
      `Choose a specific @handle for this agent on this page before connecting (PATCH /api/agent/pages/${t.tid}/agent-profile or \`tendril page handle\`). Generic handles like @${grant?.handle || 'personal-agent'} cannot connect.`,
    );
  }
  return grant;
}

export function validAgentBio(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_agent_bio', 'Agent bio must be a string.');
  const trimmed = value.trim();
  if (trimmed.length > AGENT_BIO_MAX || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new HttpError(400, 'invalid_agent_bio', `Agent bio must be at most ${AGENT_BIO_MAX} printable characters.`);
  }
  return trimmed;
}

export interface PageAgentEntry {
  id: string;
  kind: 'workspace' | 'hosted-mcp';
  handle: string;
  bio: string;
  public_key: string;
  is_primary: boolean;
  granted_by?: string;
  /** The member whose own agent this is (`bring your own agent`), by account. */
  sponsor?: string;
  granted_at: number;
}

export interface PageAgentRoster {
  primary_agent_id: string | null;
  agents: PageAgentEntry[];
}

/** Every agent-owned socket attachment names its agent either directly or through its principal. */
function socketAgent(ws: WebSocket): { agentId: string; revision?: number } | null {
  let value: { agentId?: unknown; principal?: { kind?: unknown; agentId?: unknown; revision?: unknown } } | null;
  try { value = ws.deserializeAttachment(); } catch { return null; }
  if (value?.principal?.kind === 'agent' && typeof value.principal.agentId === 'string')
    return { agentId: value.principal.agentId, revision: value.principal.revision as number };
  return typeof value?.agentId === 'string' ? { agentId: value.agentId } : null;
}

/** Closes an agent's page sockets and hub subscriptions, or only those of an older grant revision. */
export function closeAgentSockets(t: Tendril, agentId: string, reason: string, keepRevision?: number): void {
  for (const ws of t.ctx.getWebSockets()) {
    const owner = socketAgent(ws);
    if (!owner || owner.agentId !== agentId || keepRevision !== undefined && owner.revision === keepRevision) continue;
    try { ws.close(4003, reason); } catch { /* already closed */ }
  }
  closeAgentHubSubscribers(t, agentId, reason, keepRevision);
}

/** Mirrored workspace agents, for page-wide events such as publication, roster change and deletion. */
export function mirroredAgents(t: Tendril): string[] {
  return t.db.all<{ agent_id: string }>('SELECT agent_id FROM agent_grants ORDER BY agent_id').map(row => row.agent_id);
}

/**
 * The page's granted agents as page-log accounts (`agent:<id>`) with the role their scopes give
 * them: an agent that may manage the page (`host:manage`) is an admin; any other a courier
 * (and writer on the log), which writes and delivers page keys to new members when no person's device is online,
 * but cannot rebind topics, admit or remove members, or publish releases. A member's own agent
 * (sponsored) is a writer: it takes part like its sponsor and delivers no keys.
 */
export function agentLogAccounts(t: Tendril, prefix: string): { accountId: string; role: 'admin' | 'courier' | 'writer' }[] {
  return t.db.all<{ agent_id: string; scopes: string; granted_by: string }>('SELECT agent_id, scopes, granted_by FROM agent_grants ORDER BY agent_id')
    .map(row => {
      let scopes: unknown = [];
      try { scopes = JSON.parse(row.scopes); } catch { /* no scopes */ }
      const manage = Array.isArray(scopes) && scopes.includes('host:manage');
      const role = sponsorOf(row.granted_by) ? 'writer' as const : manage ? 'admin' as const : 'courier' as const;
      return { accountId: `${prefix}${row.agent_id}`, role };
    });
}

/**
 * The page's hosted MCP connections as page-log accounts (`mcp:<grant>`) with the role their
 * capabilities give them, for an admin device to keep their log roles in step.
 */
export function hostedLogAccounts(t: Tendril): { accountId: string; role: 'writer' | 'reader' }[] {
  return t.db.all<{ grant_id: string; capabilities: string }>('SELECT grant_id, capabilities FROM mcp_connections ORDER BY grant_id')
    .map(row => {
      let write = true;
      try { write = (JSON.parse(row.capabilities) as { write?: unknown }).write !== false; } catch { /* the default capabilities */ }
      return { accountId: `mcp:${row.grant_id}`, role: write ? 'writer' as const : 'reader' as const };
    });
}

/** Unified roster of conversational/participant workspace agents (`participants:connect`) and opted-in hosted MCP agents on this page. */
export function pageAgents(t: Tendril): PageAgentRoster {
  const primaryId = t.db.get<string | null>('primary_agent_id', null);
  const workspaceRows = t.db.all<{ agent_id: string; handle: string; bio: string; public_key: string; scopes: string; granted_by: string; granted_at: number }>(
    'SELECT agent_id,handle,bio,public_key,scopes,granted_by,granted_at FROM agent_grants ORDER BY granted_at, agent_id',
  ).filter(row => {
    try {
      const parsed = JSON.parse(row.scopes);
      return Array.isArray(parsed) && isParticipantGrant(parsed);
    } catch { return false; }
  });
  const mcpRows = t.db.all<{ grant_id: string; handle: string; bio: string; public_key: string; created_at: number }>(
    'SELECT grant_id,handle,bio,public_key,created_at FROM mcp_connections ORDER BY created_at, grant_id',
  );
  const agents: PageAgentEntry[] = [
    ...workspaceRows.map(row => ({
      id: row.agent_id,
      kind: 'workspace' as const,
      handle: row.handle,
      bio: row.bio,
      public_key: row.public_key,
      is_primary: row.agent_id === primaryId,
      granted_by: row.granted_by,
      ...(sponsorOf(row.granted_by) ? { sponsor: sponsorOf(row.granted_by)! } : {}),
      granted_at: row.granted_at,
    })),
    ...mcpRows.map(row => ({
      id: `mcp:${row.grant_id}`,
      kind: 'hosted-mcp' as const,
      handle: row.handle,
      bio: row.bio,
      public_key: row.public_key,
      is_primary: `mcp:${row.grant_id}` === primaryId,
      granted_at: row.created_at,
    })),
  ];
  const resolvedPrimary = primaryId && agents.some(item => item.id === primaryId) ? primaryId : null;
  return { primary_agent_id: resolvedPrimary, agents };
}

/** Operator/publisher-only workspace grants on this page (deploy/manage without `participants:connect`). */
export function operatorAgents(t: Tendril): Array<{ id: string; handle: string; bio: string; scopes: AgentScope[]; granted_by: string; granted_at: number }> {
  const rows = t.db.all<{ agent_id: string; handle: string; bio: string; scopes: string; granted_by: string; granted_at: number }>(
    'SELECT agent_id,handle,bio,scopes,granted_by,granted_at FROM agent_grants ORDER BY granted_at, agent_id',
  );
  const out: Array<{ id: string; handle: string; bio: string; scopes: AgentScope[]; granted_by: string; granted_at: number }> = [];
  for (const row of rows) {
    let parsed: AgentScope[] = [];
    try { parsed = JSON.parse(row.scopes) as AgentScope[]; } catch { continue; }
    if (!Array.isArray(parsed) || isParticipantGrant(parsed)) continue;
    out.push({ id: row.agent_id, handle: row.handle, bio: row.bio, scopes: parsed, granted_by: row.granted_by, granted_at: row.granted_at });
  }
  return out;
}

/** Keep primary_agent_id valid after grant/connection changes: auto-select first or sole survivor, clear if dangling. */
export function reconcilePrimaryAgent(t: Tendril): string | null {
  const current = t.db.get<string | null>('primary_agent_id', null);
  const roster = pageAgents(t);
  if (current && roster.agents.some(item => item.id === current)) return current;
  const next = roster.agents.length === 1 ? (roster.agents[0]?.id ?? null) : null;
  if (next) t.db.set('primary_agent_id', next);
  else t.db.del('primary_agent_id');
  return next;
}

/** Best-effort delivery: a hub without a connection drops events; agents re-read state on reconnect. */
export function notifyAgentHub(t: Tendril, agentId: string, kind: AgentEventKind, data: unknown = {}, page = t.tid): Promise<void> {
  const hub = t.env.AGENT_HUB;
  if (!hub || !page) return Promise.resolve();
  const delivery = hub.get(hub.idFromName(agentId)).fetch(new Request('https://hub.internal/event', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page, kind, data }),
  })).then(response => response.body?.cancel()).catch(() => {});
  t.ctx.waitUntil(delivery);
  return delivery;
}

export function notifyGrantedAgents(t: Tendril, kind: AgentEventKind, data: unknown = {}): void {
  for (const agentId of mirroredAgents(t)) void notifyAgentHub(t, agentId, kind, data);
}

/** Push live roster + primary state to every granted workspace agent hub and every open browser tab. */
export function notifyRosterChanged(t: Tendril): void {
  const roster = pageAgents(t);
  notifyGrantedAgents(t, 'agents-changed', roster);
  notifyAgentsWatchers(t);
}

/** Allocates a revision that is never reused by this page, even after a grant is removed. */
function nextRevision(t: Tendril): number {
  const revision = t.db.get<number>('agent_grant_revision', 0) + 1;
  t.db.set('agent_grant_revision', revision);
  return revision;
}

export function writeLocalGrant(
  t: Tendril,
  agentId: string,
  handle: string,
  bio: string,
  publicKey: string,
  wrapKey: string,
  scopes: AgentScope[],
  grantedBy: AgentGrantor,
): LocalAgentGrant {
  const revision = nextRevision(t);
  t.db.run(`INSERT INTO agent_grants(agent_id,handle,bio,public_key,wrap_key,scopes,revision,granted_by,granted_at) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(agent_id) DO UPDATE SET handle=excluded.handle,bio=excluded.bio,public_key=excluded.public_key,wrap_key=excluded.wrap_key,
      scopes=excluded.scopes,revision=excluded.revision,granted_by=excluded.granted_by,granted_at=excluded.granted_at`,
    agentId, handle, bio, publicKey, wrapKey, JSON.stringify(scopes), revision, grantedBy, t.now());
  // A member's own agent never becomes the page's primary on its own
  if (isParticipantGrant(scopes) && !sponsorOf(grantedBy)) {
    if (!t.db.get<string | null>('primary_agent_id', null)) {
      t.db.set('primary_agent_id', agentId);
    }
  } else if (t.db.get<string | null>('primary_agent_id', null) === agentId) {
    reconcilePrimaryAgent(t);
  }
  return localAgentGrant(t, agentId)!;
}

/** Owner action: explicitly choose (or clear) the page's primary agent. */
export function setPrimaryAgent(t: Tendril, agentId: string | null, by: string): PageAgentRoster {
  const roster = pageAgents(t);
  if (agentId !== null && !roster.agents.some(item => item.id === agentId)) {
    throw new HttpError(404, 'not_found', 'That agent does not have access to this page.');
  }
  const previous = roster.primary_agent_id;
  if (previous !== agentId) {
    t.transaction(() => {
      if (agentId === null) {
        t.db.del('primary_agent_id');
        addActivity(t, { kind: 'agent_primary', summary: 'Cleared the primary agent for this page', by });
      } else {
        const chosen = roster.agents.find(item => item.id === agentId)!;
        t.db.set('primary_agent_id', agentId);
        addActivity(t, { kind: 'agent_primary', summary: `Set @${chosen.handle} as primary agent`, by });
      }
      t.afterCommit(() => notifyRosterChanged(t));
    });
  }
  return pageAgents(t);
}

/**
 * Grant an agent: mirror first, then the D1 routing row; a D1 failure restores the mirror. The
 * owner grants any of its agents; a member (`sponsor`) grants only its own agents, with the
 * sponsored scopes, and never replaces an agent someone else granted.
 */
export async function putAgentGrant(
  t: Tendril,
  account: string,
  agentId: string,
  handle: string,
  bio: string,
  publicKey: string,
  wrapKey: string,
  scopes: AgentScope[],
  { sponsored = false }: { sponsored?: boolean } = {},
): Promise<LocalAgentGrant> {
  const ownerAccount = () => t.db.get<string | null>('owner_account', null);
  if (!sponsored && account !== ownerAccount()) throw new HttpError(403, 'forbidden', 'Only the page owner can grant agents');
  if (!AGENT_ID_RE.test(agentId)) throw new HttpError(400, 'invalid_agent');
  if (!AGENT_PUBLIC_KEY_RE.test(publicKey)) throw new HttpError(400, 'invalid_public_key');
  if (!AGENT_WRAP_KEY_RE.test(wrapKey)) throw new HttpError(400, 'invalid_wrap_key');
  const cleanHandle = validAgentHandle(handle);
  const cleanBio = validAgentBio(bio);
  const previous = localAgentGrant(t, agentId);
  const previousPrimary = t.db.get<string | null>('primary_agent_id', null);
  if (sponsored && previous && previous.granted_by !== `member:${account}`) throw new HttpError(409, 'agent_granted_by_another', 'This agent is already on the page under another grant.');
  const grant = t.transaction(() => {
    if (!sponsored && account !== ownerAccount()) throw new HttpError(403, 'forbidden');
    const retainProfile = previous && isCustomAgentProfile(t, agentId);
    const pageHandle = retainProfile ? previous.handle : cleanHandle;
    const pageBio = retainProfile ? previous.bio : cleanBio;
    assertUniquePageHandle(t, pageHandle, agentId);
    const grantor: AgentGrantor = sponsored ? `member:${account}` : previous?.granted_by === 'creator' ? 'creator' : 'owner';
    const next = writeLocalGrant(t, agentId, pageHandle, pageBio, publicKey, wrapKey, scopes, grantor);
    if (!previous) addActivity(t, sponsored
      ? { kind: 'agent_grant', summary: `A member added their agent @${cleanHandle}`, by: `member:${account}` }
      : { kind: 'agent_grant', summary: `The owner granted @${cleanHandle} access`, by: `owner:${account}` });
    return next;
  });
  try {
    await t.env.ACCOUNTS.prepare(`INSERT INTO agent_grants(agent_id,page_id,scopes,revision,granted_at,granted_by) VALUES(?,?,?,?,?,?)
      ON CONFLICT(agent_id,page_id) DO UPDATE SET scopes=excluded.scopes,revision=excluded.revision,granted_at=excluded.granted_at`)
      .bind(agentId, t.tid, JSON.stringify(grant.scopes), grant.revision, grant.granted_at, grant.granted_by).run();
  } catch (error) {
    t.transaction(() => {
      if (localAgentGrant(t, agentId)?.revision !== grant.revision) return;
      if (previous) writeLocalGrant(t, agentId, previous.handle, previous.bio, previous.public_key, previous.wrap_key, previous.scopes, previous.granted_by as AgentGrantor);
      else t.db.run('DELETE FROM agent_grants WHERE agent_id=?', agentId);
      if (previousPrimary) t.db.set('primary_agent_id', previousPrimary);
      else t.db.del('primary_agent_id');
    });
    throw error;
  }
  closeAgentSockets(t, agentId, 'Agent grant changed', grant.revision);
  void notifyAgentHub(t, agentId, 'grant', { scopes: grant.scopes });
  notifyRosterChanged(t);
  return grant;
}

/** Update an agent's per-page handle/bio on this page only, enforcing per-page uniqueness. */
export function setPageAgentProfile(
  t: Tendril,
  agentId: string,
  input: { handle?: unknown; bio?: unknown },
): { agent_id: string; handle: string; bio: string; custom_handle: boolean; agents: PageAgentEntry[] } {
  const existing = localAgentGrant(t, agentId);
  if (!existing) throw new HttpError(403, 'forbidden', 'This agent does not have access to this page.');
  for (const key of Object.keys(input)) {
    if (!['handle', 'bio'].includes(key)) throw new HttpError(400, 'invalid_agent_profile', `Unknown agent profile field: ${key}`);
  }
  const cleanHandle = input.handle !== undefined ? validAgentHandle(input.handle) : validAgentHandle(existing.handle);
  const cleanBio = input.bio !== undefined ? validAgentBio(input.bio) : existing.bio;
  assertUniquePageHandle(t, cleanHandle, agentId);
  const changed = existing.handle !== cleanHandle || existing.bio !== cleanBio || !isCustomAgentProfile(t, agentId);
  if (changed) {
    t.transaction(() => {
      t.db.run('UPDATE agent_grants SET handle=?, bio=? WHERE agent_id=?', cleanHandle, cleanBio, agentId);
      markCustomAgentProfile(t, agentId, true);
      if (existing.handle !== cleanHandle) {
        addActivity(t, { kind: 'agent_profile', summary: `Agent renamed on this page from @${existing.handle} to @${cleanHandle}`, by: `agent:${agentId}` });
      }
      t.afterCommit(() => notifyRosterChanged(t));
    });
  }
  return { agent_id: agentId, handle: cleanHandle, bio: cleanBio, custom_handle: true, agents: pageAgents(t).agents };
}

/** Update an agent's mirrored handle/bio from an account-level rename (never overwrites a page-specific override). */
export function syncAgentProfile(t: Tendril, agentId: string, handle: string, bio: string): boolean {
  const existing = localAgentGrant(t, agentId);
  if (!existing) return false;
  if (isCustomAgentProfile(t, agentId)) return false;
  const cleanHandle = validAgentHandle(handle);
  const cleanBio = validAgentBio(bio);
  if (existing.handle === cleanHandle && existing.bio === cleanBio) return true;
  if (pageAgents(t).agents.some(entry => entry.id !== agentId && entry.handle.toLowerCase() === cleanHandle)) return false;
  t.transaction(() => {
    t.db.run('UPDATE agent_grants SET handle=?, bio=? WHERE agent_id=?', cleanHandle, cleanBio, agentId);
    t.afterCommit(() => notifyRosterChanged(t));
  });
  return true;
}

/** Revocation: mirror first (applies at the next synchronous check), then sockets, then D1. */
export async function deleteAgentGrant(t: Tendril, agentId: string, by: string): Promise<boolean> {
  const removed = t.transaction(() => {
    const existing = localAgentGrant(t, agentId);
    if (!existing) return false;
    t.db.run('DELETE FROM agent_grants WHERE agent_id=?', agentId);
    markCustomAgentProfile(t, agentId, false);
    reconcilePrimaryAgent(t);
    addActivity(t, { kind: 'agent_grant', summary: `Agent @${existing.handle} lost access`, by });
    return true;
  });
  closeAgentSockets(t, agentId, 'Agent access revoked');
  await t.env.ACCOUNTS.prepare('DELETE FROM agent_grants WHERE agent_id=? AND page_id=?').bind(agentId, t.tid).run();
  if (removed) {
    void notifyAgentHub(t, agentId, 'revoked');
    notifyRosterChanged(t);
  }
  return removed;
}

/** Whether `account` still stands on the page as a member who may sponsor agents (as `put` requires). */
function standsAsMember(t: Tendril, account: string): boolean {
  return account === t.db.get<string | null>('owner_account', null)
    || Boolean(t.db.one('SELECT 1 FROM guest_accounts WHERE account_id=? AND approved=1', account))
    || Boolean(t.db.one('SELECT 1 FROM page_sessions WHERE account_id=? AND role!=? AND expires_at>?', account, 'display', t.now()));
}

/**
 * After a member's standing is withdrawn (a revoked guest link, a Team removal): the agents it
 * added itself (`member:<account>`) lose the page with it, unless it still stands as a member.
 */
export async function revokeSponsoredAgentGrants(t: Tendril, accounts: Iterable<string>, by: string): Promise<number> {
  let removed = 0;
  for (const account of new Set(accounts)) {
    if (standsAsMember(t, account)) continue;
    const rows = t.db.all<{ agent_id: string }>('SELECT agent_id FROM agent_grants WHERE granted_by=?', `member:${account}`);
    for (const { agent_id } of rows) if (await deleteAgentGrant(t, agent_id, by)) removed++;
  }
  return removed;
}

/** Internal grant & roster routes, called by account surfaces after their D1 ownership checks. */
export async function handleAgentGrants(t: Tendril, req: Request, url: URL): Promise<Response> {
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  // A grant carries the complete ML-DSA identity and ML-KEM-768 wrap key plus bounded metadata.
  const body = await readJson(req, url.pathname === '/agent-grant/put' ? 16 * 1024 : 4096), account = req.headers.get('x-account-id');
  if (url.pathname === '/agent-grant/primary') {
    if (!account || account !== t.db.get<string | null>('owner_account', null)) throw new HttpError(403, 'forbidden', 'Only the page owner can choose the primary agent');
    const agentId = body.agentId === null || body.agentId === '' ? null : typeof body.agentId === 'string' ? body.agentId : undefined;
    if (agentId === undefined) throw new HttpError(400, 'invalid_agent');
    return json(setPrimaryAgent(t, agentId, `owner:${account}`));
  }
  if (typeof body.agentId !== 'string' || !AGENT_ID_RE.test(body.agentId)) throw new HttpError(400, 'invalid_agent');
  if (url.pathname === '/agent-grant/put') {
    if (!account) throw new HttpError(403, 'forbidden', 'Only the page owner or an invited member can grant agents');
    if (typeof body.publicKey !== 'string') throw new HttpError(400, 'invalid_public_key');
    if (typeof body.wrapKey !== 'string') throw new HttpError(400, 'invalid_wrap_key');
    const sponsored = body.sponsored === true;
    if (sponsored) {
      if (!t.db.get<boolean>('allow_member_agents', true)) {
        throw new HttpError(403, 'member_agents_disabled', 'Only the page owner can invite or add agents to this page.');
      }
      const owner = t.db.get<string | null>('owner_account', null);
      const isApprovedGuest = Boolean(t.db.one('SELECT 1 FROM guest_accounts WHERE account_id=? AND approved=1', account));
      const hasSession = Boolean(t.db.one('SELECT 1 FROM page_sessions WHERE account_id=? AND role!=? AND expires_at>?', account, 'display', t.now()));
      if (account !== owner && !isApprovedGuest && !hasSession) {
        throw new HttpError(403, 'forbidden', 'This member no longer has write access to this page.');
      }
    }
    const scopes = sponsored ? [...SPONSORED_AGENT_SCOPES] : agentScopes(body.scopes);
    const grant = await putAgentGrant(t, account, body.agentId, body.handle, body.bio, body.publicKey, body.wrapKey, scopes, { sponsored });
    const bareUrl = t.barePageUrl();
    return json({
      agentId: body.agentId,
      handle: grant.handle,
      bio: grant.bio,
      page: t.tid,
      name: t.db.get('name', 'Tendril'),
      subdomain: t.activeSubdomain(),
      page_url: sponsored ? bareUrl : t.mainPageUrl(),
      bare_url: bareUrl,
      application: selectedApplication(t),
      scopes: grant.scopes,
      role: roleForAgentGrant(grant.scopes, grant.granted_by),
      revision: grant.revision,
      granted_by: grant.granted_by,
    });
  }
  if (url.pathname === '/agent-grant/profile') {
    const updated = syncAgentProfile(t, body.agentId, body.handle, body.bio);
    return json({ agentId: body.agentId, updated });
  }
  if (url.pathname === '/agent-grant/delete')
    return json({ agentId: body.agentId, page: t.tid, removed: await deleteAgentGrant(t, body.agentId, account ? `owner:${account}` : 'service') });
  throw new HttpError(404, 'not_found');
}
