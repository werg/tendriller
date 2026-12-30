// Which pages a connected assistant (an OAuth grant for `/mcp`) may use, and connecting it to them
// without anyone opening each page.
//
// - A page its owner connected it to, under Page options (`mcp_connections.picked`).
// - A page an assistant made (`tendrils.made_by_assistant`): every assistant of the owner's account.
// - Any page of the owner's, when they chose "All my pages" for it (`page_access` = 'all').
//
// The last two never hold for a page that is or was a Home, a team's page, a paranoid page, a page
// whose owner turned the host's key off (`tendrils.central_off`), or a page its owner took the
// assistant off (`mcp_page_removals`). "All my pages" also stops where the owner lets the host keep no
// key ("Only I hold the key"): they connect it page by page, where the page says what that means.
//
// The connection itself is what the page's own screen makes (docs/tutorial/shared/helpers/hosted-mcp.ts):
// a signing identity of its own, its seed sealed to the grant's key, so nothing here can act as it
// without the assistant's token. The host makes it on the first call. Its role on the page's log is
// for a device that governs the page to give: the page itself as its owner opens it, or Home for the
// pages nobody opens (`assistantsWaiting`, session/log-assistants.ts). The page's keys come from its
// members, central access among them.
import { givesPublishing, publishingRights } from '../../contract/assistant-publishing.ts';
import { accountSubject, pageGrantsTo } from './log-authority';
import { activeGrant, scopesOf } from './accounts/oauth-data';
import { addActivity } from './activity';
import { AGENT_HANDLE_RE, isGenericAgentHandle, notifyRosterChanged, pageAgents, reconcilePrimaryAgent } from './agent-grants';
import { selectedApplication } from './application';
import { getAccountEntitlements, quotaError } from './billing/entitlements';
import { centralAccessStatus, centralTurnedOff } from './central-access';
import { accountHostKeys } from './host-keys';
import type { Env } from './env';
import { HttpError, json, readJson } from './http';
import { pageLogParanoid, pageLogRegisters } from './log-service';
import { endEventSubscriptions } from './mcp-events';
import { deleteHostedDevice, newHostedDevice } from './mcp-log-session';
import { APP_ID, CONNECTED_PAGE_LIMIT, mcpOAuth, string, type ConnectedApp } from './mcp-shared';
import { clientLabel, handleName } from './accounts/oauth-open-clients';
import type { OAuthConfig } from './accounts/oauth-support';
import { requireWritesOpen } from './service-state';
import { notifySetupChanged } from './setup-watch';
import type { Tendril } from './tendril';

export type PageAccess = 'all' | 'picked';
export const isPageAccess = (value: unknown): value is PageAccess => value === 'all' || value === 'picked';

/**
 * The client of grant `g`, as a removal names it: the same over re-consents. A self-registered client
 * gets a new id each time, so it is named by where it returns to and what it calls itself.
 */
const CLIENT = "CASE WHEN g.client_callback IS NULL THEN g.client_id ELSE 'self '||g.client_callback||' '||g.client_name END";
/** The owner took a client off page `t`; `o`. */
const REMOVED = 'SELECT 1 FROM mcp_page_removals o WHERE o.page_id=t.id AND o.account_id=g.account_id';
/**
 * A client the operator did not register (`client_name`) says itself who it is, and whoever was taken
 * off could say anything else: a page its owner took any assistant off stays shut to it until picked.
 */
const UNSURE = `g.client_name IS NOT NULL AND EXISTS(${REMOVED})`;
/** Whether grant `g` may use page `t` with no connection of its own there. */
const OPEN_TO = `t.owner_team_id IS NULL AND COALESCE(t.paranoid,0)=0 AND t.was_home=0 AND t.central_off=0
  AND NOT EXISTS(${REMOVED} AND o.client_key=${CLIENT}) AND NOT (${UNSURE})
  AND (t.made_by_assistant=1 OR g.page_access='all' AND EXISTS(SELECT 1 FROM accounts a WHERE a.id=g.account_id AND a.host_keys='kept'))`;
/** Whether grant `g` may use page `t`; `c`: its connection there, if it has one. */
export const MAY_USE = `t.owner_account=g.account_id AND (c.picked=1 OR ${OPEN_TO})`;
const LIVE = 'g.revoked_at IS NULL AND g.expires_at>?';

interface Row { application_id: string | null; page_id: string; grant_id: string; handle: string | null; public_key: string | null; label: string | null; picked: number | null; made: number }
const appOf = (row: Row & { application_id: string }): ConnectedApp => ({
  applicationId: row.application_id,
  pageId: row.page_id,
  grantId: row.grant_id,
  label: row.label ?? 'Tendril',
  ...(row.handle !== null && row.public_key !== null ? { handle: row.handle, publicKey: row.public_key } : {}),
  access: row.picked === 1 ? 'picked' : row.made === 1 ? 'made_by_assistant' : 'all_pages',
});

const page = (env: Env, id: string, path: string, body: object) => env.TENDRIL.get(env.TENDRIL.idFromName(id))
  .fetch(new Request(`https://tendril.internal/mcp/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));

/** A page's application id, for a page the index does not know it of (made before the index kept it). */
async function indexApplication(env: Env, row: Row): Promise<Row & { application_id: string } | null> {
  if (row.application_id !== null) return row as Row & { application_id: string };
  const response = await page(env, row.page_id, 'application', {}).catch(() => null);
  const id = response?.ok ? (await response.json() as { applicationId?: unknown }).applicationId : null;
  if (typeof id !== 'string' || !APP_ID.test(id)) return null;
  await env.ACCOUNTS.prepare('UPDATE tendrils SET application_id=? WHERE id=? AND application_id IS NULL').bind(id, row.page_id).run();
  return { ...row, application_id: id };
}

/** A page made before the index kept its application id has it in the summary it last sent. */
const APPLICATION = "COALESCE(c.application_id,t.application_id,json_extract(t.summary_json,'$.application.id'))";
const SELECT = `SELECT ${APPLICATION} AS application_id,t.id AS page_id,g.id AS grant_id,c.handle,c.public_key,
    COALESCE(c.label,t.name) AS label,c.picked,t.made_by_assistant AS made
  FROM integration_oauth_grants g JOIN tendrils t ON t.owner_account=g.account_id LEFT JOIN mcp_connections c ON c.page_id=t.id AND c.grant_id=g.id
  WHERE g.id=? AND g.account_id=? AND t.state='active' AND ${MAY_USE}`;

/** The pages this grant may use, in pages of 100. Only a page the index lacks an id of is woken. */
export async function listConnected(env: Env, account: string, grantId: string, cursor: string | null = null): Promise<{ applications: ConnectedApp[]; nextCursor: string | null }> {
  const { results } = await env.ACCOUNTS.prepare(`${SELECT} AND t.id>? ORDER BY t.id LIMIT ?`)
    .bind(grantId, account, cursor ?? '', CONNECTED_PAGE_LIMIT + 1).all<Row>();
  const visible = results.slice(0, CONNECTED_PAGE_LIMIT), applications: ConnectedApp[] = [];
  for (let at = 0; at < visible.length; at += 10) {
    const known = await Promise.all(visible.slice(at, at + 10).map(row => indexApplication(env, row)));
    applications.push(...known.flatMap(row => row ? [appOf(row)] : []));
  }
  return { applications, nextCursor: results.length > CONNECTED_PAGE_LIMIT ? (visible.at(-1)?.page_id ?? null) : null };
}

/** The page `pageId`, if this grant may use it. */
export async function connectedPage(env: Env, account: string, grantId: string, pageId: string): Promise<ConnectedApp | null> {
  const row = await env.ACCOUNTS.prepare(`${SELECT} AND t.id=?`).bind(grantId, account, pageId).first<Row>();
  const known = row && await indexApplication(env, row);
  return known ? appOf(known) : null;
}

/** The page an assistant names by its application id, connecting it there first when it may use the page and is new to it. */
export async function resolveConnection(env: Env, account: string, grantId: string, applicationId: string): Promise<ConnectedApp & { handle: string; publicKey: string }> {
  const row = await env.ACCOUNTS.prepare(`${SELECT} AND ${APPLICATION}=?`)
    .bind(grantId, account, applicationId).first<Row & { application_id: string }>();
  if (!row) {
    throw new HttpError(404, 'application_not_connected', 'This assistant may not use that page, or there is no such page. The owner connects it on the page itself, under Page options, Agents & MCP, or gives it all their pages at /oauth/connections.');
  }
  const app = appOf(row);
  if (app.handle !== undefined && app.publicKey !== undefined) return { ...app, handle: app.handle, publicKey: app.publicKey };
  const response = await page(env, row.page_id, 'connect-assistant', { accountId: account, grantId });
  const made = await response.json() as { handle: string; publicKey: string; error?: { code?: string; message?: string } };
  if (!response.ok || made.error) {
    const { code = 'mcp_unavailable', message, ...rest } = made.error ?? {};
    throw new HttpError(response.status, code, message, rest);
  }
  return { ...app, handle: made.handle, publicKey: made.publicKey };
}

/** The handle an assistant gets on a page: its client's name, numbered while another agent there has it. */
export function assistantHandle(clientName: string, taken: ReadonlySet<string>): string {
  const plain = clientName.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/gu, '-').replace(/^[^a-z]+|-+$/gu, '').slice(0, 28).replace(/-+$/u, '');
  const base = AGENT_HANDLE_RE.test(plain) && !isGenericAgentHandle(plain) ? plain : 'assistant';
  for (let n = 1; ; n++) {
    const handle = n === 1 ? base : `${base}-${n}`;
    if (!taken.has(handle)) return handle;
  }
}

/** Refuse one page more than the owner's plan connects assistants to. Answers how many it allows; null: any number, or this page counts already. */
export async function requireAssistantPageRoom(t: Tendril, accountId: string): Promise<number | null> {
  if (t.db.one('SELECT 1 AS x FROM mcp_connections LIMIT 1')) return null;
  const ent = await getAccountEntitlements(t.env, accountId, t.now());
  const limit = ent.quotas.mcpPages;
  if (limit === null) return null;
  const row = await t.env.ACCOUNTS.prepare('SELECT COUNT(DISTINCT page_id) AS n FROM mcp_connections WHERE account_id=? AND page_id!=?')
    .bind(accountId, t.tid).first<{ n: number }>();
  const used = row?.n ?? 0;
  if (used < limit) return limit;
  throw quotaError({
    env: t.env,
    quota: 'mcp_pages',
    plan: ent.plan,
    used,
    limit,
    resetsAt: null,
    message: `Your ${ent.plan} plan supports hosted MCP on up to ${limit} ${limit === 1 ? 'page' : 'pages'}. Disconnect another page, upgrade, or run tendril agent run locally.`,
    localAlternative: 'Run `tendril agent run` locally to connect unlimited pages without hosted MCP page limits.',
  });
}

interface Connection { handle: string; public_key: string; label: string; created_at: number }

/** `POST https://tendril.internal/mcp/{application,connect-assistant}`, from this module on the Worker. */
export async function assistantRequest(t: Tendril, req: Request, path: string): Promise<Response> {
  if (path === '/mcp/application') return json({ applicationId: selectedApplication(t).id });
  if (path !== '/mcp/connect-assistant') throw new HttpError(404, 'not_found');
  const body = await readJson(req, 1024);
  const accountId = string(body.accountId, 128), grantId = string(body.grantId, 128);
  const connection = await connectAssistant(t, accountId, grantId);
  return json({ handle: connection.handle, publicKey: connection.public_key });
}

/** Whether an assistant may use this page now. */
export const mayUsePage = async (t: Tendril, grantId: string): Promise<boolean> => await t.env.ACCOUNTS.prepare(
  `SELECT 1 AS ok FROM integration_oauth_grants g JOIN tendrils t ON t.id=? LEFT JOIN mcp_connections c ON c.page_id=t.id AND c.grant_id=g.id
    WHERE g.id=? AND ${MAY_USE}`).bind(t.tid, grantId).first() !== null;

async function connectAssistant(t: Tendril, accountId: string, grantId: string): Promise<Connection> {
  const refused = () => new HttpError(404, 'application_not_connected', 'This assistant may not use that page.');
  if (t.db.get('disabled', false) || t.db.get<string | null>('owner_account', null) !== accountId) throw refused();
  await requireWritesOpen(t.env);
  if (await pageLogParanoid(t)) throw new HttpError(403, 'paranoid_hosted_mcp', 'This page is in paranoid mode, which turns hosted MCP off.');
  const oauth = await mcpOAuth(t.env);
  const [grant, may, central, hostKeys] = await Promise.all([
    oauth && activeGrant(t.env, oauth, grantId, accountId),
    mayUsePage(t, grantId),
    centralAccessStatus(t),
    accountHostKeys(t.env, accountId),
  ]);
  if (!grant || !may) throw refused();
  // Turned off for this very page (an account that lets the host keep no key anywhere was asked above)
  if (centralTurnedOff(t) || central.state === 'off' && hostKeys === 'kept') {
    throw new HttpError(409, 'page_keeps_own_key', 'The owner turned central access off for this page, so no assistant is connected to it on its own. They can connect this one on the page, under Page options, Agents & MCP.');
  }
  const limit = await requireAssistantPageRoom(t, accountId);
  const applicationId = selectedApplication(t).id, now = t.now();
  const calledIt = handleName(oauth!, grant), label = clientLabel(oauth!, grant);
  const { publicKeyHex, sealed } = await newHostedDevice(grant.wrap_public_key, `${t.tid}:${applicationId}:${grantId}`);
  const held = () => t.db.one<Connection>('SELECT handle,public_key,label,created_at FROM mcp_connections WHERE grant_id=?', grantId);
  // Two first calls at once make one connection: the later one takes the earlier's
  const connection = t.transaction(() => {
    const before = held();
    if (before) return before;
    const handle = assistantHandle(calledIt, new Set(pageAgents(t).agents.map(agent => agent.handle.toLowerCase())));
    t.db.run(`INSERT INTO mcp_connections(grant_id,handle,bio,public_key,wrapped_keys,label,capabilities,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
      grantId, handle, `Hosted MCP (${label})`.slice(0, 160), publicKeyHex, sealed.slice().buffer, t.db.get('name', 'Tendril').slice(0, 100),
      JSON.stringify({ read: true, write: scopesOf(grant).includes('applications:write'), queries: null, commands: null }), now, now);
    if (!t.db.get<string | null>('primary_agent_id', null)) t.db.set('primary_agent_id', `mcp:${grantId}`);
    addActivity(t, { kind: 'mcp_connect', summary: `Connected hosted MCP agent @${handle}`, by: `mcp:${grantId}` });
    t.afterCommit(() => { notifyRosterChanged(t); notifySetupChanged(t); });
    return held()!;
  });
  // Asked again as it is written: meanwhile the owner may have taken it off or turned the host's key
  // off, or other pages the last place of the plan
  const [, written] = await t.env.ACCOUNTS.batch<{ connected: number }>([
    t.env.ACCOUNTS.prepare(`INSERT INTO mcp_connections(page_id,grant_id,account_id,application_id,handle,public_key,label,created_at,picked)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,0 WHERE EXISTS(SELECT 1 FROM integration_oauth_grants g JOIN tendrils t ON t.id=?1 WHERE g.id=?2 AND ${OPEN_TO})
        AND (?9 IS NULL OR (SELECT COUNT(DISTINCT page_id) FROM mcp_connections WHERE account_id=?3 AND page_id!=?1)<?9)
      ON CONFLICT(page_id,grant_id) DO NOTHING`)
      .bind(t.tid, grantId, accountId, applicationId, connection.handle, connection.public_key, connection.label, connection.created_at, limit),
    t.env.ACCOUNTS.prepare('SELECT 1 AS connected FROM mcp_connections WHERE page_id=? AND grant_id=?').bind(t.tid, grantId),
  ]);
  if (written!.results.length > 0) return connection;
  forgetConnection(t, grantId, { by: `mcp:${grantId}`, key: connection.public_key });
  if (limit !== null) await requireAssistantPageRoom(t, accountId);
  throw refused();
}

/** End an assistant's connection on this page: its sealed key, device state and event subscriptions. `key`: only the connection with this key. */
export function forgetConnection(t: Tendril, grantId: string, { by, key }: { readonly by: string; readonly key?: string }): boolean {
  return t.transaction(() => {
    const held = t.db.one<{ handle: string; public_key: string }>('SELECT handle,public_key FROM mcp_connections WHERE grant_id=?', grantId);
    if (!held || (key !== undefined && held.public_key !== key)) return false;
    t.db.run('DELETE FROM mcp_connections WHERE grant_id=?', grantId);
    deleteHostedDevice(t, grantId);
    endEventSubscriptions(t, grantId);
    reconcilePrimaryAgent(t);
    addActivity(t, { kind: 'mcp_disconnect', summary: `Disconnected hosted MCP agent @${held.handle}`, by });
    t.afterCommit(() => { notifyRosterChanged(t); notifySetupChanged(t); });
    return true;
  });
}

/** An assistant of the account, as the page's owner sees it on the page. */
export interface PageAssistant {
  readonly id: string; readonly client_id: string; readonly client_name: string; readonly scope: string; readonly wrap_public_key: string;
  readonly created_at: number; readonly expires_at: number;
  /** The handle it would get here. */
  readonly handle: string;
  /** Why it may use this page; null: it may not. */
  readonly access: ConnectedApp['access'] | null;
  /** Whether it may publish this page: `ask` where only its owner's word is missing (`allowPublishing`), `no` where it only reads or runs chosen commands. */
  readonly publishes: 'yes' | 'ask' | 'no';
  /** The owner took it off this page. */
  readonly taken_off: boolean;
  /** The owner took an assistant off this page, and this one cannot be told from it. */
  readonly unsure: boolean;
}

/** What a connection's own settings on a page (its stored `capabilities`, none where it has none yet) leave of its scopes. It publishes what it can change: not where it only reads, or runs only the commands its owner chose. */
function changesHere(scopes: readonly string[], capabilities: string | undefined): { readonly write: boolean; readonly all: boolean } {
  const scope = scopes.includes('applications:write');
  if (capabilities === undefined) return { write: scope, all: scope };
  try {
    const { write, queries, commands } = JSON.parse(capabilities) as { write?: unknown; queries?: unknown; commands?: unknown };
    return { write: write !== false, all: scope && write !== false && !(queries ?? commands) };
  } catch { return { write: true, all: scope }; }
}
const connectionsHere = (t: Tendril): ReadonlyMap<string, string> =>
  new Map(t.db.all<{ grant_id: string; capabilities: string }>('SELECT grant_id,capabilities FROM mcp_connections').map(row => [row.grant_id, row.capabilities]));

/** The account's live assistants and what each may do with this page. */
export async function pageAssistants(t: Tendril, oauth: OAuthConfig, accountId: string): Promise<PageAssistant[]> {
  const [{ results }, central] = await Promise.all([
    t.env.ACCOUNTS.prepare(`SELECT g.id,g.client_id,g.client_name,g.client_callback,g.scope,g.wrap_public_key,g.created_at,g.expires_at,g.may_publish,c.picked,t.made_by_assistant AS made,(${MAY_USE}) AS may,
        EXISTS(${REMOVED} AND o.client_key=${CLIENT}) AS off,(${UNSURE}) AS unsure
      FROM integration_oauth_grants g JOIN tendrils t ON t.id=? LEFT JOIN mcp_connections c ON c.page_id=t.id AND c.grant_id=g.id
      WHERE g.account_id=? AND g.resource=? AND ${LIVE} ORDER BY g.created_at DESC LIMIT 50`)
      .bind(t.tid, accountId, oauth.resource, Date.now()).all<Omit<PageAssistant, 'handle' | 'access' | 'publishes' | 'taken_off' | 'unsure' | 'client_name'> & { may_publish: number; client_name: string | null; client_callback: string | null; picked: number | null; made: number; may: number; off: number; unsure: number }>(),
    centralAccessStatus(t),
  ]);
  const connectsAlone = !centralTurnedOff(t) && (central.state !== 'off' || await accountHostKeys(t.env, accountId) !== 'kept');
  const regs = await pageLogRegisters(t), publishable = !regs || givesPublishing(regs);
  const taken = new Set(pageAgents(t).agents.map(agent => agent.handle.toLowerCase())), connections = connectionsHere(t);
  return results.map(({ picked, made, may, off, unsure, may_publish, client_callback, ...row }) => ({
    ...row,
    client_name: clientLabel(oauth, { ...row, client_callback }),
    handle: assistantHandle(handleName(oauth, row), taken),
    access: picked === 1 ? 'picked' : may !== 1 || picked === null && !connectsAlone ? null : made === 1 ? 'made_by_assistant' : 'all_pages',
    publishes: !publishable || !changesHere(row.scope.split(' '), connections.get(row.id)).all ? 'no' : may_publish === 1 ? 'yes' : 'ask',
    taken_off: off === 1,
    unsure: unsure === 1 && off !== 1 && picked !== 1,
  }));
}

/** The owner took an assistant off this page (`off`), or connected it here themselves. */
export async function noteAssistantChoice(t: Tendril, grantId: string, off: boolean): Promise<void> {
  const db = t.env.ACCOUNTS;
  if (!off) {
    await db.prepare(`DELETE FROM mcp_page_removals WHERE page_id=?1 AND EXISTS(SELECT 1 FROM integration_oauth_grants g
      WHERE g.id=?2 AND g.account_id=mcp_page_removals.account_id AND ${CLIENT}=mcp_page_removals.client_key)`).bind(t.tid, grantId).run();
    return;
  }
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO mcp_page_removals(page_id,account_id,client_key,created_at)
      SELECT ?1,g.account_id,${CLIENT},?2 FROM integration_oauth_grants g WHERE g.id=?3`).bind(t.tid, Date.now(), grantId),
    db.prepare('DELETE FROM mcp_connections WHERE page_id=? AND grant_id=?').bind(t.tid, grantId),
  ]);
  await endAutomatic(t);
}

/** End the connections that came to this page on their own and may not use it any more. */
async function endAutomatic(t: Tendril): Promise<void> {
  const { results } = await t.env.ACCOUNTS.prepare(`DELETE FROM mcp_connections WHERE page_id=?1 AND picked=0 AND NOT EXISTS(
      SELECT 1 FROM integration_oauth_grants g JOIN tendrils t ON t.id=?1
      WHERE g.id=mcp_connections.grant_id AND t.owner_account=g.account_id AND ${OPEN_TO})
    RETURNING grant_id,public_key`).bind(t.tid).all<{ grant_id: string; public_key: string }>();
  const by = `owner:${t.db.get<string | null>('owner_account', null)}`;
  for (const { grant_id, public_key } of results) forgetConnection(t, grant_id, { by, key: public_key });
}

/** Keep the index saying whether the owner turned the host's key off for this page, and end what came on its own. */
export async function noteCentralChoice(t: Tendril): Promise<void> {
  const db = t.env.ACCOUNTS, off = centralTurnedOff(t);
  const changed = await db.prepare('UPDATE tendrils SET central_off=?1 WHERE id=?2 AND central_off!=?1 RETURNING owner_account')
    .bind(off ? 1 : 0, t.tid).first<{ owner_account: string | null }>();
  if (off) await endAutomatic(t);
  // On again: assistants may use it that Home has not let in there
  else if (changed?.owner_account) await db.prepare('UPDATE integration_oauth_grants SET access_at=? WHERE account_id=?').bind(Date.now(), changed.owner_account).run();
}

/** An assistant as an account of a page's log. `publishes`: with the right to publish it (contract/assistant-publishing.ts). */
export interface AssistantAccount { accountId: string; role: 'writer' | 'reader'; publishes?: true }

/** At most this many assistants that never called are let in ahead of their first call; every reconnect is a new grant. */
const AHEAD_MAX = 12;

/**
 * The page's connected assistants as accounts of its log (`mcp:<grant>`) with the role each gets, for
 * a device that governs the page to keep their log roles in step: those connected here, and the
 * newest that may use the page and have not called yet, so their first call finds the page open.
 */
export async function assistantLogAccounts(t: Tendril): Promise<AssistantAccount[]> {
  // The keyring may have left the log without the index hearing of it
  if (centralTurnedOff(t)) await noteCentralChoice(t);
  const { results } = await t.env.ACCOUNTS.prepare(`SELECT g.id,g.scope,g.may_publish,c.grant_id AS connected FROM tendrils t JOIN integration_oauth_grants g ON g.account_id=t.owner_account
    LEFT JOIN mcp_connections c ON c.page_id=t.id AND c.grant_id=g.id
    WHERE t.id=? AND ${LIVE} AND ${MAY_USE} ORDER BY g.created_at DESC,g.id LIMIT 200`).bind(t.tid, Date.now()).all<{ id: string; scope: string; may_publish: number; connected: string | null }>();
  const connections = connectionsHere(t);
  let ahead = 0;
  return results.flatMap(({ id, scope, may_publish, connected }) => {
    const scopes = scope.split(' ');
    if (connected === null && (!scopes.includes('applications:read') || ++ahead > AHEAD_MAX)) return [];
    const { write, all } = changesHere(scopes, connections.get(id)), publishes = all && may_publish === 1;
    return [{ accountId: `mcp:${id}`, role: write ? 'writer' as const : 'reader' as const, ...(publishes ? { publishes } : {}) }];
  }).sort((a, b) => (a.accountId < b.accountId ? -1 : 1));
}

/** The assistants that may use this page and lack their role on its log, or the right to publish it; none where signing in gives one.
 * A device of one that publishes has yet to be confirmed while only this host's word says whose it is (session/log-assistants.ts `confirmPublishers`). */
export async function assistantsWaiting(t: Tendril): Promise<AssistantAccount[]> {
  const regs = await pageLogRegisters(t);
  if (regs === null || regs.admissionMode === 'approval') return [];
  const unconfirmed = new Set([...regs.accounts].flatMap(([device, account]) => regs.settledJoins.get(device) === false && !regs.revoked.has(device) ? [account] : []));
  return (await assistantLogAccounts(t)).filter(({ accountId, publishes }) => pageGrantsTo(regs, accountSubject(accountId)).length === 0
    || publishes && givesPublishing(regs) && (unconfirmed.has(accountId) || publishingRights(regs, accountSubject(accountId)).lacking.length > 0));
}

/** The pages one request of Home's looks at. */
const PAGES_PER_REQUEST = 40;

/**
 * `GET|POST account/assistants` on the account's Home, for its owner's browser: the pages where an
 * assistant that may use them waits to be let in.
 * `GET ?after=`: `{ at, grants, pages: [{ id, accounts }], next }`; `grants` are the ones not looked at since they
 * were connected or given more, and with none there is nothing to do.
 * `POST { grants, at }`: Home let them in everywhere it could, as things were at `at`.
 */
export async function handleAssistants(t: Tendril, req: Request, accountId: string): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store' }, now = Date.now(), db = t.env.ACCOUNTS;
  const unseen = `g.account_id=? AND COALESCE(g.let_in_at,0)<=g.access_at AND ${LIVE}`;
  if (req.method === 'POST') {
    const { grants, at } = await readJson<{ grants?: unknown; at?: unknown }>(req, 16 * 1024);
    if (!Array.isArray(grants) || grants.length > 100 || !Number.isSafeInteger(at) || (at as number) > now) throw new HttpError(400, 'bad_request', 'Expected { grants, at }');
    const ids = grants.map(id => string(id, 128));
    if (ids.length) await db.batch(ids.map(id => db.prepare('UPDATE integration_oauth_grants SET let_in_at=? WHERE id=? AND account_id=?').bind(at, id, accountId)));
    return json({ ok: true }, 200, headers);
  }
  if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'GET or POST.');
  const after = new URL(req.url).searchParams.get('after') ?? '';
  const grants = (await db.prepare(`SELECT g.id FROM integration_oauth_grants g WHERE ${unseen} LIMIT 100`).bind(accountId, now).all<{ id: string }>()).results.map(row => row.id);
  if (!grants.length) return json({ at: now, grants, pages: [], next: null }, 200, headers);
  const { results } = await db.prepare(`SELECT DISTINCT t.id FROM integration_oauth_grants g JOIN tendrils t ON t.owner_account=g.account_id
    LEFT JOIN mcp_connections c ON c.page_id=t.id AND c.grant_id=g.id
    WHERE ${unseen} AND t.state='active' AND t.log_id IS NOT NULL AND t.id>? AND ${MAY_USE} ORDER BY t.id LIMIT ?`)
    .bind(accountId, now, after, PAGES_PER_REQUEST).all<{ id: string }>();
  const pages = await Promise.all(results.map(async ({ id }) => {
    const response = await t.env.TENDRIL.get(t.env.TENDRIL.idFromName(id)).fetch(new Request('https://tendril.internal/account/assistants-waiting', { headers: { 'x-account-id': accountId } }));
    if (!response.ok) throw new HttpError(503, 'page_unavailable', 'One of your pages did not answer. Try again.');
    return { id, ...await response.json<{ accounts: { accountId: string; role: string }[] }>() };
  }));
  return json({ at: now, grants, pages: pages.filter(p => p.accounts.length > 0), next: results.length === PAGES_PER_REQUEST ? results.at(-1)!.id : null }, 200, headers);
}

/**
 * Change which pages an assistant may use. Taking "All my pages" back ends the connections that came
 * with it at once (the index no longer names them); each page then forgets its own part.
 */
export async function setPageAccess(env: Env, accountId: string, grantId: string, access: PageAccess, waitUntil?: (work: Promise<unknown>) => void): Promise<boolean> {
  const changed = await env.ACCOUNTS.prepare(`UPDATE integration_oauth_grants SET access_at=CASE WHEN page_access=?1 THEN access_at ELSE ?2 END, page_access=?1
    WHERE id=?3 AND account_id=?4 AND revoked_at IS NULL`).bind(access, Date.now(), grantId, accountId).run();
  if ((changed.meta.changes ?? 0) === 0) return false;
  if (access === 'all') return true;
  const { results } = await env.ACCOUNTS.prepare(`DELETE FROM mcp_connections WHERE grant_id=? AND account_id=? AND picked=0
    AND page_id NOT IN (SELECT id FROM tendrils WHERE made_by_assistant=1) RETURNING page_id,public_key`).bind(grantId, accountId).all<{ page_id: string; public_key: string }>();
  const forget = (async () => {
    for (let at = 0; at < results.length; at += 10) {
      await Promise.all(results.slice(at, at + 10).map(async ({ page_id, public_key }) => {
        const response = await env.TENDRIL.get(env.TENDRIL.idFromName(page_id)).fetch(new Request('https://tendril.internal/account/mcp-disconnect', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'x-account-id': accountId }, body: JSON.stringify({ grant_id: grantId, with_access: true, public_key }),
        }));
        await response.body?.cancel();
        // 404: the page never kept it, forgot it already, or its owner has connected it there themselves since
        if (!response.ok && response.status !== 404) console.error('A page kept an assistant it no longer serves', page_id, response.status);
      }));
    }
  })();
  if (waitUntil) waitUntil(forget); else await forget;
  return true;
}

/** Its owner lets an assistant they connected earlier publish what it may change. Home gives it the right on their pages next. */
export async function allowPublishing(env: Env, accountId: string, grantId: string): Promise<boolean> {
  const changed = await env.ACCOUNTS.prepare(`UPDATE integration_oauth_grants SET may_publish=1, access_at=?1
    WHERE id=?2 AND account_id=?3 AND revoked_at IS NULL AND ' '||scope||' ' LIKE '% applications:write %'`).bind(Date.now(), grantId, accountId).run();
  return (changed.meta.changes ?? 0) > 0;
}
