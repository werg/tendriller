// Home's list of people as the source of truth for its linked pages (docs/design/HOME_KEYRING.md,
// "Access through Home").
//
// A Home (Personal, or a team's) publishes a Chronolog delegation view (`delegation`, entries `account:<id>`) of the
// people who hold access through it; each linked page log imports it under `home` and delegates to
// it (session/log-home-delegation.mjs). Chronolog verifies every cut a page takes against Home's
// sequencer signature. This file is what the host adds:
//
// - The page's route to its owner's Home log (`_tendril/log/home/<method>` on the page origin):
//   `genesisOf`, `readExportedView` of the delegation view and `takeoversOf`, forwarded to Home's
//   Durable Object, which answers only pages its own account owns.
// - Push: a page that follows Home subscribes with Home's object; after Home publishes a cut, Home's
//   object tells each follower, and the page moves to the cut as its central-access keyring (a
//   member, which may relay a cut), so a removal reaches pages with no device online. Paranoid pages
//   and pages with central access off are moved by their member devices as they open.
// - Privacy: Home's view is served on Home's origin only to Home's owner and to the accounts it
//   lists (log-service.ts), and through the internal routes only to the owner's own pages.
// - Host access: an account a page's verified delegation lists may sign in on the page. A page
//   that follows Home has no default join role (session/log-home-delegation.mjs), so once a later
//   cut drops an account its devices hold no role on the page's log itself, and the host's mirror
//   of who may sign in (`member_account_ids`, log-service.ts) follows the log's effective roles:
//   the host keeps no list of its own and refuses nothing the log would grant.
// - Team pages: a page a team owns follows the team's (organization) Home, as a personal page
//   follows its owner's Personal Home (`homeOfPage`).
// - An organization Home's roster (`_tendril/log/roster` on its origin, `teamRoster`): the team's
//   active members and their roster roles, which an administrator's Home device sets as account
//   roles on Home's log and takes away when a member leaves. The host's roster thereby drives page
//   roles through Home, capped by each page's delegation `maxRole`.

import type { Tendril } from './tendril';
import { HttpError, json, readJson } from './http';
import { isCanonicalPersonalHome, personalHomeId } from './home-tendrils';
import { TENDRIL_ID_RE } from './ids';
import { advanceDelegationAsKeyring, logServiceHost, logWire, pageLogId, pageLogRegisters, type DelegationSource } from './log-service';
import { centralKeyringSecret } from './central-access';

/** The view Home publishes (session/log-home-delegation.mjs `HOME_DELEGATION_VIEW`). */
export const HOME_DELEGATION_VIEW = 'delegation';
/** The methods a page reaches Home's log with. */
const HOME_LOG_METHODS = new Set(['genesisOf', 'readExportedView', 'takeoversOf']);
const LOG_ID_RE = /^[0-9a-f]{64}$/u;
const FOLLOWERS_KEY = 'home_delegation_followers';
const FOLLOWERS_MAX = 1024;
const HOME_CACHE_KEY = 'home_delegation_home';
const HOME_CACHE_MS = 5 * 60_000;
const SUBSCRIBED_KEY = 'home_delegation_subscribed';

interface DelegationRegisters {
  readonly delegations?: ReadonlyMap<string, { readonly maxRole: string }>;
  readonly imports: ReadonlyMap<string, { readonly sourceLogId: string; readonly height: number; readonly cutTimeMs?: number; readonly grants?: ReadonlyMap<string, { readonly role: string; readonly expiresAtMs?: number }> }>;
  readonly accountRoles: ReadonlyMap<string, unknown>;
}

/** The accounts the page log's delegations list now (their grants not lapsed). */
export function delegatedAccounts(regs: DelegationRegisters, nowMs: number): Set<string> {
  const out = new Set<string>();
  for (const alias of regs.delegations?.keys() ?? []) {
    for (const [key, grant] of regs.imports.get(alias)?.grants ?? []) {
      if (key.startsWith('account:') && (grant.expiresAtMs === undefined || grant.expiresAtMs > nowMs)) out.add(key.slice('account:'.length));
    }
  }
  return out;
}

/** The page's delegation to its Home (alias `home`), as Home's access sheet shows it. */
export function homeDelegationSummary(regs: DelegationRegisters): { sourceLogId: string; maxRole: string; height: number; cutTimeMs: number | null; grants: number } | null {
  const d = regs.delegations?.get('home');
  const imp = regs.imports.get('home');
  if (!d || !imp) return null;
  return { sourceLogId: imp.sourceLogId, maxRole: d.maxRole, height: imp.height, cutTimeMs: imp.cutTimeMs ?? null, grants: imp.grants?.size ?? 0 };
}

/**
 * After a settled authority change of the page log: the accounts its delegations list (they may
 * sign in on the page before their first device joins). Subscribes the page with its Home when it
 * follows one.
 */
export function noteHomeDelegation(t: Tendril, regs: DelegationRegisters): Set<string> {
  const listed = delegatedAccounts(regs, t.now());
  const source = regs.delegations?.has('home') ? regs.imports.get('home')?.sourceLogId : undefined;
  if (source && t.db.get<string | null>(SUBSCRIBED_KEY, null) !== source) scheduleSubscribe(t, source);
  return listed;
}

const homeStub = (t: Tendril, id: string) => t.env.TENDRIL.get(t.env.TENDRIL.idFromName(id));

async function internal<T>(t: Tendril, id: string, path: string, body: unknown): Promise<T> {
  const res = await homeStub(t, id).fetch(new Request(`https://tendril.internal/home-delegation/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
  }));
  const data = await res.json().catch(() => ({})) as T & { error?: { message?: string } };
  if (!res.ok) throw new HttpError(res.status === 404 ? 404 : 502, 'home_unreachable', data?.error?.message ?? "The owner's Home could not answer");
  return data;
}

/**
 * The Home whose list this page follows (its object and its log), cached for a few minutes; null
 * without one: a team's page follows the team's Home, any other page its owner's Personal Home.
 */
export async function homeOfPage(t: Tendril): Promise<{ tendrilId: string; logId: string } | null> {
  const owner = t.db.get<string | null>('owner_account', null);
  if (!owner || !t.env.ACCOUNTS) return null;
  const cached = t.db.get<{ tendrilId: string; logId: string; owner: string; at: number } | null>(HOME_CACHE_KEY, null);
  if (cached && cached.owner === owner && t.now() - cached.at < HOME_CACHE_MS) return { tendrilId: cached.tendrilId, logId: cached.logId };
  const team = await t.env.ACCOUNTS.prepare('SELECT tm.home_tendril_id AS home FROM tendrils p JOIN teams tm ON tm.id = p.owner_team_id WHERE p.id = ?')
    .bind(t.tid).first<string | null>('home').catch(() => null);
  const homeId = team ?? await personalHomeId(t.env, owner).catch(() => null);
  if (!homeId || homeId === t.tid) return null;
  const { logId } = await internal<{ logId: string | null }>(t, homeId, 'info', { pageId: t.tid }).catch(() => ({ logId: null }));
  if (!logId || !LOG_ID_RE.test(logId)) return null;
  t.db.set(HOME_CACHE_KEY, { tendrilId: homeId, logId, owner, at: t.now() });
  return { tendrilId: homeId, logId };
}

/** Home's log service as this page reaches it (Home's object answers only its account's pages). */
function homeSource(t: Tendril, home: { tendrilId: string }): DelegationSource {
  const call = async (method: string, args: unknown[]) => {
    const { wire } = await internal<{ wire: string }>(t, home.tendrilId, 'read', { pageId: t.tid, method, args: logWire.encode(args) });
    const out = logWire.decode(wire) as { result?: unknown; error?: string };
    if (out.error !== undefined) throw new Error(out.error);
    return out.result;
  };
  return {
    genesisOf: logId => call('genesisOf', [logId]),
    takeoversOf: logId => call('takeoversOf', [logId]),
    readExportedView: (logId, viewName, atHeight) => call('readExportedView', atHeight === undefined ? [logId, viewName] : [logId, viewName, atHeight]),
  } as DelegationSource;
}

/**
 * `POST /log/home/<method>` on the page origin, for the page's devices (and `log/home/<method>` of a
 * granted agent's page API): Home's genesis, takeovers and delegation view. The page's owner and an
 * agent that manages the page may always ask (to set following up); anyone else signed in on the
 * page only while the page follows that Home (its log then holds the same grants anyway).
 */
export async function handlePageHomeLog(t: Tendril, req: Request, method: string, principal: { role: string; accountId: string | null; manage?: boolean }): Promise<Response> {
  if (!HOME_LOG_METHODS.has(method)) return logWire.response(404, { error: `LOG_METHOD_UNKNOWN: home/${method}` });
  if (req.method !== 'POST') return logWire.response(405, { error: 'LOG_METHOD_NOT_ALLOWED: use POST' });
  if (!principal.accountId) throw new HttpError(401, 'unauthorized', 'Sign in to reach this page\'s Home');
  const home = await homeOfPage(t);
  if (!home) return logWire.response(404, { error: 'HOME_NOT_FOUND: this page has no Home to follow' });
  // The owner, or an agent that manages the page (it sets following up), may always ask
  if (principal.role !== 'owner' && principal.manage !== true) {
    const regs = await pageLogRegisters(t);
    const follows = regs !== null && homeDelegationSummary(regs as unknown as DelegationRegisters)?.sourceLogId === home.logId;
    if (!follows) throw new HttpError(403, 'forbidden', 'This page does not follow its owner\'s Home');
  }
  const text = await req.text();
  if (text.length > 64 * 1024) return logWire.response(413, { error: 'LOG_BODY_TOO_LARGE' });
  const { wire } = await internal<{ wire: string }>(t, home.tendrilId, 'read', { pageId: t.tid, method, args: text });
  return new Response(wire, { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

// --- Home's object ---

/**
 * Whether `pageId` follows this Home: a page of the account whose canonical Personal Home this
 * object is, or a page of the team whose Home this object is.
 */
async function ownPage(t: Tendril, pageId: unknown): Promise<boolean> {
  if (typeof pageId !== 'string' || !TENDRIL_ID_RE.test(pageId) || pageId === t.tid || !t.env.ACCOUNTS) return false;
  const team = await t.env.ACCOUNTS.prepare('SELECT 1 AS ok FROM tendrils p JOIN teams tm ON tm.id = p.owner_team_id WHERE p.id = ? AND tm.home_tendril_id = ?')
    .bind(pageId, t.tid).first();
  if (team) return true;
  const owner = t.db.get<string | null>('owner_account', null);
  if (!owner || !(await isCanonicalPersonalHome(t.env, owner, t.tid))) return false;
  // A team's page follows its team's Home, not its creator's
  const row = await t.env.ACCOUNTS.prepare('SELECT 1 AS ok FROM tendrils WHERE id = ? AND owner_account = ? AND owner_team_id IS NULL').bind(pageId, owner).first();
  return Boolean(row);
}

/**
 * Internal routes between a Home's object and its account's pages' objects (`/home-delegation/*`):
 * `info` and `read` (Home's log id; its genesis, takeovers and delegation view), `subscribe` (a
 * page that follows Home), and on a page `advance` (Home published a cut).
 */
export async function handleHomeDelegationInternal(t: Tendril, req: Request, url: URL): Promise<Response> {
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  const body = await readJson(req, 128 * 1024) as { pageId?: unknown; method?: unknown; args?: unknown; homeLogId?: unknown };
  const sub = url.pathname.slice('/home-delegation/'.length);
  if (sub === 'advance') return json(await advanceFromHome(t, body.homeLogId));
  if (!(await ownPage(t, body.pageId))) throw new HttpError(403, 'forbidden', 'Not a page of this Home\'s account');
  const logId = pageLogId(t);
  if (sub === 'info') return json({ logId });
  if (logId === null) throw new HttpError(404, 'not_found', 'This Home has no log yet');
  if (sub === 'subscribe') {
    const now = t.now();
    const followers = t.db.get<{ pageId: string; at: number }[]>(FOLLOWERS_KEY, []).filter(f => f.pageId !== body.pageId);
    followers.push({ pageId: body.pageId as string, at: now });
    t.db.set(FOLLOWERS_KEY, followers.slice(-FOLLOWERS_MAX));
    return json({ subscribed: true, logId });
  }
  if (sub === 'read') {
    const method = String(body.method);
    if (!HOME_LOG_METHODS.has(method) || typeof body.args !== 'string') throw new HttpError(400, 'bad_request', 'Unknown Home log method');
    const args = logWire.decode(body.args) as unknown[];
    if (!Array.isArray(args) || args[0] !== logId || (method === 'readExportedView' && args[1] !== HOME_DELEGATION_VIEW)) {
      return json({ wire: logWire.encode({ error: 'FORBIDDEN: a page reads only its Home\'s delegation view' }) });
    }
    try {
      return json({ wire: logWire.encode({ result: await logServiceHost(t).call(method as never, args) }) });
    } catch (error) {
      return json({ wire: logWire.encode({ error: error instanceof Error ? error.message : String(error) }) });
    }
  }
  throw new HttpError(404, 'not_found');
}

/** After Home published a cut of its view: tell every page that follows it (once the call returned). */
export function scheduleHomeDelegationPush(t: Tendril): void {
  const followers = t.db.get<{ pageId: string; at: number }[]>(FOLLOWERS_KEY, []);
  const logId = pageLogId(t);
  if (!followers.length || logId === null) return;
  t.ctx.waitUntil(new Promise<void>(resolve => setTimeout(resolve, 0)).then(async () => {
    const gone = new Set<string>();
    await Promise.all(followers.map(async f => {
      const res = await internal<{ following?: boolean }>(t, f.pageId, 'advance', { homeLogId: logId }).catch(() => null);
      if (res && res.following === false) gone.add(f.pageId);
    }));
    if (gone.size) t.db.set(FOLLOWERS_KEY, t.db.get<{ pageId: string; at: number }[]>(FOLLOWERS_KEY, []).filter(f => !gone.has(f.pageId)));
  }).then(() => undefined, () => undefined));
}

function scheduleSubscribe(t: Tendril, sourceLogId: string): void {
  t.ctx.waitUntil(new Promise<void>(resolve => setTimeout(resolve, 0)).then(async () => {
    const home = await homeOfPage(t);
    if (!home || home.logId !== sourceLogId) return;
    await internal(t, home.tendrilId, 'subscribe', { pageId: t.tid });
    t.db.set(SUBSCRIBED_KEY, sourceLogId);
  }).then(() => undefined, () => undefined));
}

/**
 * On a page: Home published a cut. Move the page's delegation to it as the page's central-access
 * keyring, when the page follows that Home and keeps central access (never on a paranoid page;
 * its members move it as they open). Answers `{ following }` so Home forgets pages that stopped.
 */
export async function advanceFromHome(t: Tendril, homeLogId: unknown): Promise<{ following: boolean; height?: number }> {
  if (typeof homeLogId !== 'string' || !LOG_ID_RE.test(homeLogId)) throw new HttpError(400, 'bad_request', 'homeLogId');
  const regs = await pageLogRegisters(t);
  if (regs === null || homeDelegationSummary(regs as unknown as DelegationRegisters)?.sourceLogId !== homeLogId) return { following: false };
  if (regs.admissionMode === 'approval') return { following: true };
  const secret = centralKeyringSecret(t, regs);
  const home = secret ? await homeOfPage(t) : null;
  if (!secret || !home || home.logId !== homeLogId) return { following: true };
  const height = await advanceDelegationAsKeyring(t, secret, 'home', homeSource(t, home));
  return { following: true, ...(height !== null ? { height } : {}) };
}

/** An organization member's role on the host's roster (`team_members.role`). */
export type RosterRole = 'owner' | 'admin' | 'member' | 'billing';

/**
 * The roster of the organization whose Home this page is: the team's active members (not expired)
 * with their roster roles, sorted by account. Null for any other page (a Personal Home, any page).
 */
export async function teamRoster(t: Tendril): Promise<{ team: string; members: { accountId: string; role: RosterRole }[] } | null> {
  if (!t.env.ACCOUNTS) return null;
  const team = await t.env.ACCOUNTS.prepare('SELECT id, slug FROM teams WHERE home_tendril_id = ?').bind(t.tid).first<{ id: string; slug: string }>();
  if (!team) return null;
  const rows = await t.env.ACCOUNTS.prepare(
    'SELECT account_id, role FROM team_members WHERE team_id = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY account_id',
  ).bind(team.id, t.now()).all<{ account_id: string; role: RosterRole }>();
  return { team: team.slug, members: (rows.results ?? []).map(r => ({ accountId: r.account_id, role: r.role })) };
}

/**
 * `GET _tendril/log/roster`: an organization Home's roster, for its devices (any active member of
 * the organization, who may list its members anyway) and an agent that manages Home. `{ roster:
 * null }` on every other page, so a Personal Home's devices learn they follow no roster.
 */
export async function handleTeamRoster(t: Tendril, req: Request, principal: { accountId: string | null; manage?: boolean }): Promise<Response> {
  if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
  const roster = await teamRoster(t);
  if (roster === null) return json({ roster: null }, 200, { 'Cache-Control': 'no-store' });
  const member = principal.accountId !== null && roster.members.some(m => m.accountId === principal.accountId);
  if (!member && !principal.manage) throw new HttpError(403, 'forbidden', "Only the organization's members read its roster");
  return json({ roster }, 200, { 'Cache-Control': 'no-store' });
}
