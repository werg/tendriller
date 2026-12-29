// Home's list of people and the team's roster as the source of truth for linked pages
// (docs/design/HOME_KEYRING.md, "Access through Home").
//
// A Home (Personal, or a team's) publishes a Chronolog delegation view (`delegation`, entries
// `account:<id>`) of the people its own log names; each linked page log imports it under `home` and
// delegates to it (session/log-home-delegation.mjs). A team's Home object also keeps the team's
// roster log (team-roster.ts), whose view the host publishes whenever the roster changes; a team's
// Home and its pages import it under `roster` and delegate to it too. Chronolog verifies every cut
// a log takes against the source creator's signed cut. This file is what the host adds:
//
// - The page's route to those logs (`_tendril/log/home/<method>`, `_tendril/log/roster/<method>` on
//   the page origin): `genesisOf`, `readExportedView` of the view, forwarded to
//   Home's Durable Object, which answers only its own pages (a roster: only its team's pages). On a
//   team's Home the roster route is served there, to the team's members and managing agents.
// - Push: a page that follows Home or the roster subscribes with Home's object; after a new cut
//   (Home's devices publish Home's, the host publishes the roster's), Home's object tells each
//   follower, and the page moves to the cut as its central-access keyring (a member, which may
//   relay a cut), so a removal reaches pages with no device online. Home's own log moves to each
//   roster cut the same way. Paranoid pages and pages with central access off are moved by their
//   member devices as they open.
// - Privacy: Home's view is served on Home's origin only to Home's owner and to the accounts it
//   lists, the roster's only through the roster route (log-service.ts), and both through the
//   internal routes only to Home's own pages.
// - Host access: an account a page's verified delegations list may sign in on the page. A page
//   that follows Home grants `@signed-in` nothing (session/log-home-delegation.mjs), so once a
//   later cut drops an account its devices hold no grant on the page's log itself, and the host's
//   mirror of who may sign in (`member_account_ids`, log-service.ts) follows the log's members:
//   the host keeps no list of its own and refuses nothing the log would grant.
// - Team pages: a page a team owns follows the team's (organization) Home and roster, as a personal
//   page follows its owner's Personal Home (`homeOfPage`).

import type { Tendril } from './tendril';
import { HttpError, json, readJson } from './http';
import { isCanonicalPersonalHome, personalHomeId } from './home-tendrils';
import { TENDRIL_ID_RE } from './ids';
import { publicBase } from './urls';
import { advanceDelegationAsKeyring, logServiceHost, logWire, pageLogId, pageLogRegisters, type DelegationChanges, type DelegationSource } from './log-service';
import { centralKeyring } from './central-access';
import { acknowledgeRevocations, applyPushedRevocations, pendingRevocations, type PushedRevocation } from './page-session-revocation';
import { TEAM_ROSTER_ALIAS, TEAM_ROSTER_VIEW, announceTeamRoster, ensureTeamRosterLog, isTeamMember, noteTeamRosterRetry, publishTeamRoster, teamOfHome, teamRosterLogId } from './team-roster';
import { accountIsPageMember } from './access';
import { PAGE, type AuthorityRegisters } from './log-authority';

/** The view Home publishes (session/log-home-delegation.mjs `HOME_DELEGATION_VIEW`). */
export const HOME_DELEGATION_VIEW = 'delegation';
/** The methods a page reaches Home's log and its team's roster log with. */
const HOME_LOG_METHODS = new Set(['genesisOf', 'boot', 'pullAfter', 'getLatestCheckpoint', 'certificatesAfter']);
const LOG_ID_RE = /^[0-9a-f]{64}$/u;
const FOLLOWERS_KEY = 'home_delegation_followers';
const FOLLOWERS_MAX = 1024;
/** The cutTimeMs of each source log's cut last pushed to followers: the next push carries what changed since. */
const PUSHED_KEY = (logId: string) => `home_delegation_pushed:${logId}`;
/** Pushes in flight at once (an object keeps six connections open; more would wait out their timeout queued). */
const PUSH_CONCURRENCY = 6;
/** How long a roster announce waits for its pushes before answering (its caller gives up after 20 s). */
const PUSH_ANSWER_MS = 10_000;
/**
 * The following pages a push did not move yet, by `<pageId> <sourceLogId>`: the cut cutTimeMs each
 * must reach (null: the latest), its failed tries and when it is retried next. Home's object alarm
 * keeps moving them (`retryBehindFollowers`) until every follower is current, so a removal reaches
 * every following page with nobody online.
 */
const BEHIND_KEY = 'home_delegation_behind';
/** A Team's session withdrawal a push carries (`account token`), until the page applied it. */
type Withdrawal = readonly [account: string, token: string];
type Behind = Record<string, { readonly cutTimeMs: number | null; readonly tries: number; readonly retryAt: number; readonly revoke?: readonly Withdrawal[] }>;
/**
 * The first retry of a page a push missed; each later one waits four times longer, up to an hour.
 * (The home-scale bench holds it over the announce it measures, whose retries it counts apart.)
 */
export const followerRetry = { ms: 15_000 };
const BEHIND_RETRY_MAX_MS = 3_600_000;
/** Wire bytes of changes a push carries at most; a page moved by a larger change reads it itself. */
const PUSH_CHANGES_MAX_BYTES = 96 * 1024;
const HOME_CACHE_KEY = 'home_delegation_home';
const HOME_CACHE_MS = 5 * 60_000;
const SUBSCRIBED_KEY = 'home_delegation_subscribed';

const ROLE_RANK: Record<string, number> = { admin: 3, courier: 2, writer: 1, reader: 0 };

function sourceRecordOf(regs: Pick<AuthorityRegisters, 'sources'>, alias: string): { readonly sourceLogId: string; readonly cutTimeMs: number } | null {
  const entry = regs.sources.get(alias);
  if (!entry) return null;
  const record = entry.record as { readonly rule?: { readonly of?: readonly string[] }; readonly roots?: readonly { readonly throughMs: number }[] } | undefined;
  const sourceLogId = record?.rule?.of?.[0];
  if (typeof sourceLogId !== 'string') return null;
  return { sourceLogId, cutTimeMs: record?.roots?.[0]?.throughMs ?? 0 };
}

/** The accounts seated on this page through a followed authority source (`from:<alias>/*`). */
export function delegatedAccounts(regs: AuthorityRegisters, nowMs: number): Set<string> {
  const out = new Set<string>();
  for (const gm of regs.groupMembers.values()) {
    if (!gm.group.startsWith('from:')) continue;
    if (gm.untilMs !== undefined && gm.untilMs <= nowMs) continue;
    if (gm.member.startsWith('acct:')) out.add(gm.member.slice('acct:'.length));
  }
  return out;
}

/** The aliases a page follows its Home and its team's roster under. */
type FollowedAlias = 'home' | typeof TEAM_ROSTER_ALIAS;
const FOLLOWED: readonly FollowedAlias[] = ['home', TEAM_ROSTER_ALIAS];

/** The page's source under `alias` (Home's log, `home`; the team's roster, `roster`), as Home's access sheet shows it. */
export function delegationSummary(regs: unknown, alias: FollowedAlias): { sourceLogId: string; maxRole: string; cutTimeMs: number; grants: number } | null {
  const r = regs as AuthorityRegisters;
  const src = sourceRecordOf(r, alias);
  if (!src) return null;
  const prefix = `from:${alias}/`;
  let maxRole: string | null = null;
  for (const g of r.grants.values()) {
    if (g.target !== PAGE || !g.subject.startsWith(prefix)) continue;
    if (maxRole === null || (ROLE_RANK[g.role] ?? -1) > (ROLE_RANK[maxRole] ?? -1)) maxRole = g.role;
  }
  if (maxRole === null) return null;
  let grants = 0;
  for (const gm of r.groupMembers.values()) if (gm.group.startsWith(prefix)) grants += 1;
  return { sourceLogId: src.sourceLogId, maxRole, cutTimeMs: src.cutTimeMs, grants };
}

/**
 * After an authority change of the page log: the accounts seated via followed sources. Subscribes
 * the page with its Home when it follows Home's log or the team's roster.
 */
export function noteHomeDelegation(t: Tendril, regs: AuthorityRegisters): Set<string> {
  const listed = delegatedAccounts(regs, t.now());
  const sources = FOLLOWED.flatMap(alias => {
    const sum = delegationSummary(regs, alias);
    return sum ? [sum.sourceLogId] : [];
  }).sort().join(',');
  if (sources && t.db.get<string | null>(SUBSCRIBED_KEY, null) !== sources) scheduleSubscribe(t, sources);
  return listed;
}

const homeStub = (t: Tendril, id: string) => t.env.TENDRIL.get(t.env.TENDRIL.idFromName(id));

async function internal<T>(t: Tendril, id: string, path: string, body: unknown): Promise<T> {
  const res = await homeStub(t, id).fetch(new Request(`https://tendril.internal/home-delegation/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
  }));
  const data = await res.json().catch(() => ({})) as T & { error?: { message?: string } };
  if (!res.ok) throw new HttpError(res.status === 404 ? 404 : 502, 'home_unreachable', data?.error?.message ?? "The owner's Home could not answer");
  return data;
}

/** The Home a page follows: its object, Home's log (null before it has one) and, on a team's page, the team's roster log. */
export interface PageHome { readonly tendrilId: string; readonly logId: string | null; readonly rosterLogId: string | null }

/**
 * The Home whose list this page follows (its object, its log and its team's roster log), cached
 * for a few minutes; null without one: a team's page follows the team's Home, any other page its
 * owner's Personal Home.
 */
export async function homeOfPage(t: Tendril): Promise<PageHome | null> {
  const owner = t.db.get<string | null>('owner_account', null);
  if (!owner || !t.env.ACCOUNTS) return null;
  const cached = t.db.get<(PageHome & { owner: string; at: number }) | null>(HOME_CACHE_KEY, null);
  if (cached && cached.owner === owner && t.now() - cached.at < HOME_CACHE_MS) {
    return { tendrilId: cached.tendrilId, logId: cached.logId, rosterLogId: cached.rosterLogId };
  }
  const team = await t.env.ACCOUNTS.prepare('SELECT tm.home_tendril_id AS home FROM tendrils p JOIN teams tm ON tm.id = p.owner_team_id WHERE p.id = ?')
    .bind(t.tid).first<string | null>('home').catch(() => null);
  const homeId = team ?? await personalHomeId(t.env, owner).catch(() => null);
  if (!homeId || homeId === t.tid) return null;
  const info = await internal<{ logId: string | null; rosterLogId?: string | null }>(t, homeId, 'info', { pageId: t.tid }).catch(() => null);
  const logId = info?.logId && LOG_ID_RE.test(info.logId) ? info.logId : null;
  const rosterLogId = info?.rosterLogId && LOG_ID_RE.test(info.rosterLogId) ? info.rosterLogId : null;
  if (logId === null && rosterLogId === null) return null;
  t.db.set(HOME_CACHE_KEY, { tendrilId: homeId, logId, rosterLogId, owner, at: t.now() });
  return { tendrilId: homeId, logId, rosterLogId };
}

/**
 * Whether `accountId` is allowed to enter this page through its followed Home (`from:home/*` in
 * Chronolog 0.4.0 is seat-based, so the page does not store Home's full account list).
 */
export async function homeAllowsAccount(t: Tendril, accountId: string): Promise<boolean> {
  if (!accountId) return false;
  const regs = await pageLogRegisters(t);
  if (!regs || delegationSummary(regs, 'home') === null) return false;
  const home = await homeOfPage(t);
  if (!home) return false;
  const res = await internal<{ allowed?: boolean }>(t, home.tendrilId, 'check-member', { pageId: t.tid, accountId }).catch(() => null);
  return res?.allowed === true;
}

/** The team roster log this page follows: its own on a team's Home (made on first ask), its team's on a team's page; else null. */
export async function rosterLogIdOfPage(t: Tendril, knownHome?: { rosterLogId: string | null } | null | Promise<{ rosterLogId: string | null } | null>): Promise<string | null> {
  return (await ensureTeamRosterLog(t)) ?? (await (knownHome !== undefined ? knownHome : homeOfPage(t)))?.rosterLogId ?? null;
}

/** A source log as this page reaches it through its Home's object (which answers only its own pages). */
function homeSource(t: Tendril, home: { tendrilId: string }): DelegationSource {
  const call = async (method: string, args: unknown[]) => {
    const { wire } = await internal<{ wire: string }>(t, home.tendrilId, 'read', { pageId: t.tid, method, args: logWire.encode(args) });
    const out = logWire.decode(wire) as { result?: unknown; error?: string };
    if (out.error !== undefined) throw new Error(out.error);
    return out.result;
  };
  return {
    address: publicBase(t.env),
    genesisOf: logId => call('genesisOf', [logId]),
    boot: request => call('boot', [request]),
    pullAfter: (logId, domain, cursor, options) => call('pullAfter', options === undefined ? [logId, domain, cursor] : [logId, domain, cursor, options]),
    getLatestCheckpoint: (logId, domain, reader) => call('getLatestCheckpoint', reader === undefined ? [logId, domain] : [logId, domain, reader]),
    certificatesAfter: (logId, domain, after, options) => call('certificatesAfter', options === undefined ? [logId, domain, after] : [logId, domain, after, options]),
  } as DelegationSource;
}

/** This object's own service, for its own log following the roster log next to it. */
function localSource(t: Tendril): DelegationSource {
  const service = logServiceHost(t).service;
  return {
    genesisOf: logId => service.heldGenesis(logId),
    boot: request => service.boot(request),
    pullAfter: (logId, domain, cursor, options) => service.pullAfter(logId, domain, cursor, options),
    getLatestCheckpoint: (logId, domain, reader) => service.getLatestCheckpoint(logId, domain, reader),
    certificatesAfter: (logId, domain, after, options) => service.certificatesAfter(logId, domain, after, options),
  } as DelegationSource;
}

/** Whether a call `(method, args)` reads only `logId` (and its authority domain where applicable). */
const readsOnly = (method: string, args: unknown, logId: string | null, _view: string) => {
  if (logId === null || !Array.isArray(args)) return false;
  const target = method === 'boot' ? (args[0] as { logId?: unknown } | null)?.logId : args[0];
  return target === logId && (method === 'genesisOf' || method === 'boot' || args[1] === 'authority');
};

/**
 * `POST /log/home/<method>` and `/log/roster/<method>` on the page origin, for the page's devices
 * (and `log/home|roster/<method>` of a granted agent's page API): the genesis and
 * delegation view of the page's Home or of its team's roster. The page's owner and an agent that
 * manages the page may always ask (to set following up); anyone else signed in on the page only
 * while the page follows that log (its log then holds the same grants anyway). On a team's Home
 * the roster log is next to Home's own: its team's active members and managing agents read it.
 */
export async function handleDelegationSourceLog(t: Tendril, req: Request, which: 'home' | 'roster', method: string, principal: { role: string; accountId: string | null; manage?: boolean }): Promise<Response> {
  if ((which !== 'home' && which !== 'roster') || !HOME_LOG_METHODS.has(method)) return logWire.response(404, { error: `LOG_METHOD_UNKNOWN: ${which}/${method}` });
  if (req.method !== 'POST') return logWire.response(405, { error: 'LOG_METHOD_NOT_ALLOWED: use POST' });
  if (!principal.accountId) throw new HttpError(401, 'unauthorized', `Sign in to reach this page's ${which === 'home' ? 'Home' : 'team roster'}`);
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength > 64 * 1024) return logWire.response(413, { error: 'LOG_BODY_TOO_LARGE' });
  let args: unknown;
  try { args = bytes.byteLength === 0 ? [] : logWire.decodeValue(bytes); } catch { return logWire.response(400, { error: 'LOG_WIRE_MALFORMED: the body cannot be read' }); }
  if (which === 'roster') {
    const own = await ensureTeamRosterLog(t);
    if (own !== null) {
      if (principal.manage !== true && !(await isTeamMember(t, principal.accountId))) throw new HttpError(403, 'forbidden', "Only the team's members read its roster");
      if (!readsOnly(method, args, own, TEAM_ROSTER_VIEW)) return logWire.response(403, { error: "FORBIDDEN: this route reads only the team's roster" });
      try {
        const result = method === 'genesisOf' ? await logServiceHost(t).service.heldGenesis((args as string[])[0]!) : await logServiceHost(t).call(method as never, args as unknown[]);
        return logWire.response(200, { result });
      } catch (error) {
        return logWire.response(400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  const home = await homeOfPage(t);
  const sourceLogId = which === 'home' ? home?.logId : home?.rosterLogId;
  if (!home || !sourceLogId) return logWire.response(404, { error: which === 'home' ? 'HOME_NOT_FOUND: this page has no Home to follow' : 'ROSTER_NOT_FOUND: this page has no team roster to follow' });
  // The owner, or an agent that manages the page (it sets following up), may always ask
  if (principal.role !== 'owner' && principal.manage !== true) {
    const regs = await pageLogRegisters(t);
    const follows = regs !== null && delegationSummary(regs, which)?.sourceLogId === sourceLogId;
    if (!follows) throw new HttpError(403, 'forbidden', which === 'home' ? "This page does not follow its owner's Home" : "This page does not follow its team's roster");
  }
  const { wire } = await internal<{ wire: string }>(t, home.tendrilId, 'read', { pageId: t.tid, method, args: logWire.encode(args) });
  return logWire.response(200, logWire.decode(wire));
}

// --- Home's object ---

/**
 * Whether `pageId` follows this Home: `team`, a page of the team whose Home this object is;
 * `personal`, a page of the account whose canonical Personal Home this object is; else null.
 */
async function ownPage(t: Tendril, pageId: unknown): Promise<'team' | 'personal' | null> {
  if (typeof pageId !== 'string' || !TENDRIL_ID_RE.test(pageId) || pageId === t.tid || !t.env.ACCOUNTS) return null;
  const team = await t.env.ACCOUNTS.prepare('SELECT 1 AS ok FROM tendrils p JOIN teams tm ON tm.id = p.owner_team_id WHERE p.id = ? AND tm.home_tendril_id = ?')
    .bind(pageId, t.tid).first();
  if (team) return 'team';
  const owner = t.db.get<string | null>('owner_account', null);
  if (!owner || !(await isCanonicalPersonalHome(t.env, owner, t.tid))) return null;
  // A team's page follows its team's Home, not its creator's
  const row = await t.env.ACCOUNTS.prepare('SELECT 1 AS ok FROM tendrils WHERE id = ? AND owner_account = ? AND owner_team_id IS NULL').bind(pageId, owner).first();
  return row ? 'personal' : null;
}

/** A page's read of Home's delegation view (`logId`) or its team's roster (`rosterLogId`), and nothing else. */
async function readDelegationSource(t: Tendril, body: { method?: unknown; args?: unknown }, logId: string | null, rosterLogId: string | null): Promise<Response> {
  const method = String(body.method);
  if (!HOME_LOG_METHODS.has(method) || typeof body.args !== 'string') throw new HttpError(400, 'bad_request', 'Unknown Home log method');
  const args = logWire.decode(body.args) as unknown[];
  if (!readsOnly(method, args, logId, HOME_DELEGATION_VIEW) && !readsOnly(method, args, rosterLogId, TEAM_ROSTER_VIEW)) {
    return json({ wire: logWire.encode({ error: "FORBIDDEN: a page reads only its Home's delegation view and its team's roster" }) });
  }
  try {
    const result = method === 'genesisOf' ? await logServiceHost(t).service.heldGenesis(args[0] as string) : await logServiceHost(t).call(method as never, args);
    return json({ wire: logWire.encode({ result }) });
  } catch (error) {
    return json({ wire: logWire.encode({ error: error instanceof Error ? error.message : String(error) }) });
  }}

/** Page `pageId` followed this Home's roster log, and the team is gone (its roster lists nobody). */
async function formerTeamFollower(t: Tendril, pageId: unknown): Promise<boolean> {
  if (typeof pageId !== 'string' || teamRosterLogId(t) === null) return false;
  if (!t.db.get<{ pageId: string }[]>(FOLLOWERS_KEY, []).some(f => f.pageId === pageId)) return false;
  return (await teamOfHome(t)) === null;
}

/**
 * Internal routes between a Home's object and its pages' objects (`/home-delegation/*`): `info`
 * and `read` (Home's log id and its team's roster log id; their genesis and views),
 * `subscribe` (a page that follows Home or the roster), on a page `advance` (a new cut to move
 * to), and on a team's Home `roster` (teams.ts: the roster changed).
 */
export async function handleHomeDelegationInternal(t: Tendril, req: Request, url: URL): Promise<Response> {
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  const body = await readJson(req, 128 * 1024) as { pageId?: unknown; accountId?: unknown; method?: unknown; args?: unknown; sourceLogId?: unknown; from?: unknown; changes?: unknown; revocations?: unknown; revoke?: unknown };
  const sub = url.pathname.slice('/home-delegation/'.length);
  if (sub === 'advance') {
    let changes: DelegationChanges | undefined;
    try { changes = typeof body.changes === 'string' ? logWire.decode(body.changes) as DelegationChanges : undefined; } catch { changes = undefined; }
    // A Team change's session withdrawals ride in its push, applied before the page moves
    const revoked = await applyPushedRevocations(t, body.revocations);
    const moved = await advanceFollowedLog(t, body.sourceLogId, undefined, typeof body.from === 'string' ? body.from : undefined, changes);
    return json(revoked.length ? { ...moved, revoked } : moved);
  }
  if (sub === 'roster') {
    const r = body.revoke as { account?: unknown; token?: unknown } | undefined;
    return json(await teamRosterChanged(t, typeof r?.account === 'string' && typeof r.token === 'string' ? [r.account, r.token] : undefined));
  }
  const kind = await ownPage(t, body.pageId);
  if (!kind) {
    // A deleted team's pages are detached, yet still follow its roster log: they read its last,
    // empty cut from the team's former Home
    if (sub === 'read' && await formerTeamFollower(t, body.pageId)) return readDelegationSource(t, body, null, teamRosterLogId(t));
    throw new HttpError(403, 'forbidden', 'Not a page of this Home');
  }
  const logId = pageLogId(t);
  const rosterLogId = kind === 'team' ? await ensureTeamRosterLog(t) : null;
  if (sub === 'info') return json({ logId, rosterLogId });
  if (logId === null && rosterLogId === null) throw new HttpError(404, 'not_found', 'This Home has no log yet');
  if (sub === 'subscribe') {
    const now = t.now();
    const followers = t.db.get<{ pageId: string; at: number }[]>(FOLLOWERS_KEY, []).filter(f => f.pageId !== body.pageId);
    followers.push({ pageId: body.pageId as string, at: now });
    t.db.set(FOLLOWERS_KEY, followers.slice(-FOLLOWERS_MAX));
    return json({ subscribed: true, logId, rosterLogId });
  }
  if (sub === 'check-member') {
    const allowed = typeof body.accountId === 'string' && body.accountId.length > 0 && accountIsPageMember(t, body.accountId);
    return json({ allowed });
  }
  if (sub === 'read') return readDelegationSource(t, body, logId, rosterLogId);

  throw new HttpError(404, 'not_found');
}

/**
 * Tell every page that follows `sourceLogId` (Home's log or its team's roster log) to move to its
 * latest cut, a few at a time. Each push carries what changed since the cut last pushed, read once
 * here: a page that holds that cut moves without calling back. Pages that stopped following are
 * forgotten.
 */
async function pushToFollowers(t: Tendril, sourceLogId: string, _viewName: string, _changedFrom?: number | null, revoke?: Withdrawal, onRevoking?: (pageIds: string[]) => void): Promise<void> {
  const followers = t.db.get<{ pageId: string; at: number }[]>(FOLLOWERS_KEY, []);
  if (!followers.length) return;
  const service = logServiceHost(t).service;
  let cutTimeMs: number | null = null;
  try {
    const ckpt = await service.getLatestCheckpoint(sourceLogId, 'authority').catch(() => null);
    cutTimeMs = ckpt?.throughMs ?? (await service.authorityRegisters(sourceLogId)).timeMs;
  } catch { /* no authority state yet */ }
  // Every follower is behind until its push lands: recorded first, so an object that stops mid-push retries the rest
  const now = t.now();
  const behind = t.db.get<Behind>(BEHIND_KEY, {});
  for (const f of followers) {
    const held = behind[`${f.pageId} ${sourceLogId}`];
    const withdrawals = [...(held?.revoke ?? []), ...(revoke ? [revoke] : [])];
    behind[`${f.pageId} ${sourceLogId}`] = {
      cutTimeMs: Math.max(held?.cutTimeMs ?? 0, cutTimeMs ?? 0) || null, tries: held?.tries ?? 0, retryAt: now + followerRetry.ms,
      ...(withdrawals.length ? { revoke: withdrawals } : {}),
    };
  }
  t.db.set(BEHIND_KEY, behind);
  t.scheduleAlarm();
  if (cutTimeMs !== null) t.db.set(PUSHED_KEY(sourceLogId), cutTimeMs);
  const changes = cutTimeMs !== null ? logWire.encode({ cutTimeMs }) : undefined;
  await moveFollowers(t, followers.map(f => `${f.pageId} ${sourceLogId}`), changes, onRevoking);
}

/**
 * Ask following pages (`<pageId> <sourceLogId>` keys of the behind record) to move, six at a time,
 * then settle the record: a page that moved to its cutTimeMs (or that follows no more, or whose own
 * members move it: a paranoid page, or one without central access) is no longer behind; one that
 * failed is retried later, each time four times later, up to an hour.
 */
async function moveFollowers(t: Tendril, keys: readonly string[], changes?: string, onRevoking?: (pageIds: string[]) => void): Promise<void> {
  const behind = t.db.get<Behind>(BEHIND_KEY, {});
  const reached = new Map<string, number>(), failed = new Set<string>(), gone = new Set<string>();
  const queue = keys.filter(k => behind[k]);
  // The withdrawals these pushes carry, read for all of them at once; one gone from the directory
  // (applied and acknowledged, or replaced) is dropped, and an unreadable set waits for the retry
  const asked = queue.flatMap(key => (behind[key]!.revoke ?? []).map(([account, token]) => [key.split(' ')[0]!, account, token] as const));
  const pending = asked.length ? await pendingRevocations(t.env, asked).catch(() => null) : new Map<string, PushedRevocation[]>();
  onRevoking?.(pending ? [...pending.keys()] : []);
  const settledRevocations = new Map<string, Withdrawal[]>(), acknowledged: (readonly [string, string, string])[] = [];
  await Promise.all(Array.from({ length: Math.min(PUSH_CONCURRENCY, queue.length) }, async () => {
    for (let key = queue.shift(); key; key = queue.shift()) {
      const [pageId, sourceLogId] = key.split(' ') as [string, string];
      const target = behind[key]!.cutTimeMs;
      const revocations = pending?.get(pageId) ?? [];
      const pushedChanges = changes ?? (target !== null ? logWire.encode({ cutTimeMs: target }) : undefined);
      // A page that is gone (404) follows no more
      const res: { following?: boolean; cutTimeMs?: number; revoked?: unknown } | null = await internal<{ following?: boolean; cutTimeMs?: number; revoked?: unknown }>(t, pageId, 'advance', {
        sourceLogId, from: t.tid, ...(pushedChanges ? { changes: pushedChanges } : {}), ...(revocations.length ? { revocations } : {}),
      }).catch(error => (error instanceof HttpError && error.status === 404 ? { following: false } : null));
      if (res === null) failed.add(key);
      else {
        if (res.following === false) gone.add(pageId);
        if (res.cutTimeMs === undefined || target === null || res.cutTimeMs >= target) reached.set(key, res.cutTimeMs ?? Infinity);
        else failed.add(key);
      }
      // Settled: applied on the page, or no longer pending in the directory
      if (pending) {
        const applied = new Set(Array.isArray(res?.revoked) ? res.revoked as string[] : []);
        for (const r of revocations) if (applied.has(r.account)) acknowledged.push([pageId, r.account, r.token]);
        settledRevocations.set(key, (behind[key]!.revoke ?? []).filter(([account]) => applied.has(account) || !revocations.some(r => r.account === account)));
      }
    }
  }));
  // One acknowledgment for the whole round
  if (acknowledged.length) await acknowledgeRevocations(t.env, acknowledged).catch(() => undefined);
  // Pushes that landed meanwhile may have changed the record: settle against the stored one
  const now = t.now();
  const latest = t.db.get<Behind>(BEHIND_KEY, {});
  for (const [key, settled] of settledRevocations) {
    const held = latest[key];
    if (!held?.revoke) continue;
    const left = held.revoke.filter(w => !settled.some(s => s[0] === w[0] && s[1] === w[1]));
    latest[key] = left.length ? { ...held, revoke: left } : (({ revoke: _, ...rest }) => rest)(held);
  }
  // A page that moved is no longer behind, unless a withdrawal is still to reach it
  for (const [key, cutTimeMs] of reached) {
    if (!latest[key] || cutTimeMs < (latest[key]!.cutTimeMs ?? 0)) continue;
    if (latest[key]!.revoke?.length) failed.add(key);
    else delete latest[key];
  }
  for (const key of failed) {
    const held = latest[key];
    if (held) latest[key] = { ...held, tries: held.tries + 1, retryAt: now + Math.min(followerRetry.ms * 4 ** Math.min(held.tries, 8), BEHIND_RETRY_MAX_MS) };
  }
  for (const key of Object.keys(latest)) if (gone.has(key.split(' ')[0]!)) delete latest[key];
  t.db.set(BEHIND_KEY, latest);
  if (gone.size) t.db.set(FOLLOWERS_KEY, t.db.get<{ pageId: string; at: number }[]>(FOLLOWERS_KEY, []).filter(f => !gone.has(f.pageId)));
  if (Object.keys(latest).length) t.scheduleAlarm();
}

/** When Home's object next retries a following page a push missed (its alarm), or null when none is behind. */
export function nextFollowerDeadline(t: Tendril): number | null {
  const times = Object.values(t.db.get<Behind>(BEHIND_KEY, {})).map(b => b.retryAt);
  return times.length ? Math.min(...times) : null;
}

/** The following pages still behind a cut (`pageId`, source log, tries), for status and tests. */
export function behindFollowers(t: Tendril): { pageId: string; sourceLogId: string; tries: number }[] {
  return Object.entries(t.db.get<Behind>(BEHIND_KEY, {})).map(([key, b]) => {
    const [pageId, sourceLogId] = key.split(' ') as [string, string];
    return { pageId, sourceLogId, tries: b.tries };
  });
}

/** Home's object alarm: move the following pages whose retry is due (six at a time); returns how many it asked. */
export async function retryBehindFollowers(t: Tendril): Promise<number> {
  const now = t.now();
  const due = Object.entries(t.db.get<Behind>(BEHIND_KEY, {})).filter(([, b]) => b.retryAt <= now).map(([key]) => key);
  if (due.length) await moveFollowers(t, due);
  return due.length;
}

/** After Home published a cut of its view: tell every page that follows it (once the call returned). */
export function scheduleHomeDelegationPush(t: Tendril, changedFrom: number | null = null): void {
  const logId = pageLogId(t);
  if (logId === null) return;
  t.ctx.waitUntil(new Promise<void>(resolve => setTimeout(resolve, 0)).then(() => pushToFollowers(t, logId, HOME_DELEGATION_VIEW, changedFrom)).then(() => undefined, () => undefined));
}

/**
 * On a team's Home, after its roster changed (teams.ts): publish the roster log's next cut, move
 * Home's own log to it (as Home's central keyring) and push it to every page that follows it, so a
 * departure takes effect with no device online. The answer waits for the pushes up to a bound.
 */
export async function teamRosterChanged(t: Tendril, revoke?: Withdrawal): Promise<{ logId: string | null; cutTimeMs?: number; published: boolean; since?: number | null; revoking?: string[] }> {
  const out = await publishTeamRoster(t);
  if (!out) return { logId: null, published: false };
  let revoking: string[] = [];
  if (out.published) {
    await advanceFollowedLog(t, out.logId, localSource(t)).catch(() => null);
    // The pages move before the answer while that is quick; past a bound the push goes on after it
    // (the announce's caller waits for at most 20 s), and a page it misses catches up as it opens.
    // A member's session withdrawal (`revoke`) rides in the same push, retried with it until applied.
    const push = pushToFollowers(t, out.logId, TEAM_ROSTER_VIEW, out.since, revoke, pages => { revoking = pages; }).catch(() => undefined);
    t.ctx.waitUntil(push);
    await Promise.race([push, new Promise(resolve => setTimeout(resolve, PUSH_ANSWER_MS))]);
  }
  // The pages whose withdrawal this push delivers (the caller delivers the others')
  return revoke ? { ...out, revoking } : out;
}

/**
 * When a team's page or the team's Home opens (`log/page`): a roster change the Home's object did
 * not take yet (team-roster.ts: its revision is ahead of the published one) is published now, and a
 * page whose imported roster cut a push missed moves to the latest one. Runs after the response.
 */
export function catchUpTeamRoster(t: Tendril): void {
  if (!t.env.ACCOUNTS) return;
  t.ctx.waitUntil((async () => {
    // Only a team's Home (it keeps a roster log) or a team's page (its Home names one, cached) asks D1
    if (teamRosterLogId(t) === null && !(await homeOfPage(t))?.rosterLogId) return;
    const team = await t.env.ACCOUNTS.prepare(`SELECT id, home_tendril_id AS home, roster_revision AS revision, roster_published_revision AS published
      FROM teams WHERE home_tendril_id = ?1 OR id = (SELECT owner_team_id FROM tendrils WHERE id = ?1) LIMIT 1`)
      .bind(t.tid).first<{ id: string; home: string | null; revision: number; published: number }>();
    // A Home whose team is gone publishes its empty last cut, if a push of it was lost (a no-op once out)
    if (!team) { if (teamRosterLogId(t) !== null) await teamRosterChanged(t); return; }
    if (!team.home) return;
    if (team.published < team.revision) {
      // The team's Home publishes itself; a page asks its Home (both move this log with the rest)
      if (team.home === t.tid) await teamRosterChanged(t).catch(() => noteTeamRosterRetry(t.env, team.id));
      else await announceTeamRoster(t.env, team);
      return;
    }
    const regs = await pageLogRegisters(t);
    const roster = regs ? delegationSummary(regs, TEAM_ROSTER_ALIAS) : null;
    if (roster) await advanceFollowedLog(t, roster.sourceLogId, team.home === t.tid ? localSource(t) : undefined);
  })().then(() => undefined, () => undefined));
}

function scheduleSubscribe(t: Tendril, sources: string): void {
  t.ctx.waitUntil(new Promise<void>(resolve => setTimeout(resolve, 0)).then(async () => {
    const home = await homeOfPage(t);
    if (!home || !sources.split(',').every(id => id === home.logId || id === home.rosterLogId)) return;
    await internal(t, home.tendrilId, 'subscribe', { pageId: t.tid });
    t.db.set(SUBSCRIBED_KEY, sources);
  }).then(() => undefined, () => undefined));
}

/**
 * On a page (or a team's Home itself, given `source`): a new cut of `sourceLogId`, which the page
 * follows as Home's list (`home`) or its team's roster (`roster`). Move the page's delegation to it
 * as the page's central-access keyring, when the page keeps central access (never on a paranoid
 * page; its members move it as they open). Answers `{ following }` (whether the page follows
 * either) so Home forgets pages that stopped.
 */
export async function advanceFollowedLog(t: Tendril, sourceLogId: unknown, source?: DelegationSource, relayedBy?: string, pushed?: DelegationChanges): Promise<{ following: boolean; cutTimeMs?: number }> {
  if (typeof sourceLogId !== 'string' || !LOG_ID_RE.test(sourceLogId)) throw new HttpError(400, 'bad_request', 'sourceLogId');
  const regs = await pageLogRegisters(t);
  if (regs === null) return { following: false };
  const following = FOLLOWED.some(alias => delegationSummary(regs, alias) !== null);
  const alias = FOLLOWED.find(a => delegationSummary(regs, a)?.sourceLogId === sourceLogId);
  if (!alias || regs.admissionMode === 'approval') return { following };
  const keyring = centralKeyring(t, regs);
  if (!keyring) return { following };
  let from = source;
  if (!from) {
    const home = await homeOfPage(t);
    const ours = !!home && (alias === 'home' ? home.logId : home.rosterLogId) === sourceLogId;
    // A deleted team's former Home pushes the roster's last cut to its detached pages; the import
    // pins the roster log, so whichever object relays it, only that log's signed cuts are taken
    if (!ours && !(alias === TEAM_ROSTER_ALIAS && relayedBy)) return { following };
    from = homeSource(t, ours ? home! : { tendrilId: relayedBy! });
  }
  // What a push carries is checked like any relayed cut: the log takes it only against the source creator's signed cut
  const cutTimeMs = await advanceDelegationAsKeyring(t, keyring, alias, from, pushed);
  return { following, ...(cutTimeMs !== null ? { cutTimeMs } : {}) };
}
