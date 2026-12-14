// An organization's roster as a log the host keeps (docs/design/HOME_KEYRING.md, "An organization
// Home follows the host's roster").
//
// The team's Home object hosts one Chronolog log per team, next to Home's own log on the same
// service. Its only member is its creator, an identity the host derives from a
// 32-byte secret it keeps in Home's object (like central access's keyring secret). Whenever the
// team's roster changes (teams.ts: a member joins, leaves, changes role, the team is deleted, an
// account is deleted), the host publishes that log's delegation view (`roster`, entries
// `account:<id>` → the role `ROSTER_PAGE_ROLE` maps the roster role to, with the membership's expiry)
// and moves every log that follows it (home-delegation.ts): Home's own log and the team's pages,
// each importing the view under `roster` and delegating to it. A departure takes effect at once,
// with no device online.
//
// A change is durable before it is announced: it bumps the team's `roster_revision` in D1 in the
// same batch, and Home's object records the revision each cut carries (`roster_published_revision`).
// A change Home's object did not take (unreachable, failed) is retried with backoff
// (`roster_retry_at`): by the next request that touches the team (teams.ts), when a team page or
// the team's Home opens (home-delegation.ts `catchUpTeamRoster`), and by the scheduled sweep
// (`retryTeamRosters`). Deleting a team keeps a tombstone (`team_roster_tombstones`) until its Home
// publishes the last, empty cut; the sweep retries it the same way.
//
// Trust is unchanged: the host's roster already drove page roles. The view is not public: the
// team's members, the pages that follow it and managing agents read it (home-delegation.ts), and
// the generic log routes refuse the roster log (log-service.ts).

import { sha256Hex } from './ids';
import { createKeyringLog, publishDelegationAsKeyring } from './log-service';
import type { Env } from './env';
import type { Tendril } from './tendril';

/** The alias a log imports its team's roster view under (session/log-home-delegation.mjs `ROSTER_DELEGATION_ALIAS`). */
export const TEAM_ROSTER_ALIAS = 'roster';
/** The roster log's delegation view. */
export const TEAM_ROSTER_VIEW = 'roster';
/** The account the roster log's creator (the host) acts as. */
const TEAM_ROSTER_ACCOUNT = 'host:team-roster';
const RECORD_KEY = 'team_roster_log';
const ROSTER_DOMAIN = 'roster';
/** Entries one delegation view holds at most (Chronolog's `MAX_DELEGATION_GRANTS`). */
const MAX_ROSTER_GRANTS = 100_000;
const HEX = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/** An organization member's role on the host's roster (`team_members.role`). */
export type RosterRole = 'owner' | 'admin' | 'member' | 'billing';
type PageRole = 'admin' | 'writer';

/**
 * A roster role → the role it gives on logs that follow the roster (owners and administrators
 * administer, members write, billing members get none). A log's delegation cap applies on top.
 */
export const ROSTER_PAGE_ROLE: Readonly<Record<RosterRole, PageRole | null>> = Object.freeze({ owner: 'admin', admin: 'admin', member: 'writer', billing: null });
const RANK: Record<PageRole, number> = { admin: 1, writer: 0 };

interface RosterRecord {
  readonly teamId: string;
  readonly logId: string;
  readonly secret: string;
}

const record = (t: Tendril): RosterRecord | null => t.db.get<RosterRecord | null>(RECORD_KEY, null);

/** The team whose Home this object is, or null. */
export async function teamOfHome(t: Tendril): Promise<{ id: string; slug: string } | null> {
  if (!t.env.ACCOUNTS) return null;
  return await t.env.ACCOUNTS.prepare('SELECT id, slug FROM teams WHERE home_tendril_id = ?').bind(t.tid).first<{ id: string; slug: string }>() ?? null;
}

/** The team's active members (not expired) with their roster roles and expiry, sorted by account. */
export async function teamRoster(t: Tendril): Promise<{ team: { id: string; slug: string }; members: { accountId: string; role: RosterRole; expiresAt: number | null }[] } | null> {
  const team = await teamOfHome(t);
  if (!team) return null;
  const rows = await t.env.ACCOUNTS.prepare(
    'SELECT account_id, role, expires_at FROM team_members WHERE team_id = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY account_id',
  ).bind(team.id, t.now()).all<{ account_id: string; role: RosterRole; expires_at: number | null }>();
  return { team, members: (rows.results ?? []).map(r => ({ accountId: r.account_id, role: r.role, expiresAt: r.expires_at ?? null })) };
}

/** Whether `accountId` is an active member of the team whose Home this object is. */
export async function isTeamMember(t: Tendril, accountId: string | null): Promise<boolean> {
  if (!accountId || !t.env.ACCOUNTS) return false;
  const row = await t.env.ACCOUNTS.prepare(
    'SELECT 1 AS ok FROM teams tm JOIN team_members m ON m.team_id = tm.id WHERE tm.home_tendril_id = ? AND m.account_id = ? AND (m.expires_at IS NULL OR m.expires_at > ?)',
  ).bind(t.tid, accountId, t.now()).first();
  return Boolean(row);
}

/**
 * The roster's grants: one per member whose roster role gives a role, expiring with the
 * membership. Beyond `MAX_ROSTER_GRANTS` the strongest roles are kept.
 */
export function rosterGrants(members: readonly { accountId: string; role: RosterRole; expiresAt: number | null }[]): { accountId: string; role: PageRole; expiresAtMs?: number }[] {
  const grants = members.flatMap(m => {
    const role = ROSTER_PAGE_ROLE[m.role];
    return role ? [{ accountId: m.accountId, role, ...(m.expiresAt !== null ? { expiresAtMs: m.expiresAt } : {}) }] : [];
  });
  grants.sort((a, b) => (RANK[b.role] - RANK[a.role]) || (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
  return grants.slice(0, MAX_ROSTER_GRANTS).sort((a, b) => (a.accountId < b.accountId ? -1 : 1));
}

let salt: Promise<string> | null = null;
/** The salt the roster keyring derives over (contract/keyring.mjs; the log id is not known before its genesis). */
const rosterSalt = () => (salt ??= sha256Hex('tendriller/team-roster/v1'));

/** The roster log this object keeps, if any (no creation). */
export function teamRosterLogId(t: Tendril): string | null {
  return record(t)?.logId ?? null;
}

const creating = new WeakMap<Tendril, Promise<string | null>>();
/**
 * The roster log of the team whose Home this object is, made on first ask (and its first cut
 * published). Null when this object is no team's Home and keeps no roster log. A Home that keeps a
 * log of a team it no longer serves keeps serving it (its last cut is empty once published).
 */
export function ensureTeamRosterLog(t: Tendril): Promise<string | null> {
  const pending = creating.get(t);
  if (pending) return pending;
  const run = (async () => {
    const team = await teamOfHome(t);
    const current = record(t);
    if (!team || current?.teamId === team.id) return current?.logId ?? null;
    const secret = HEX(crypto.getRandomValues(new Uint8Array(32)));
    const logId = await createKeyringLog(t, secret, await rosterSalt(), TEAM_ROSTER_ACCOUNT, ROSTER_DOMAIN);
    t.db.set(RECORD_KEY, { teamId: team.id, logId, secret } satisfies RosterRecord);
    await publishLocked(t);
    return logId;
  })();
  creating.set(t, run);
  return run.finally(() => creating.delete(t));
}

const publishing = new WeakMap<Tendril, Promise<unknown>>();
async function publishLocked(t: Tendril): Promise<{ logId: string; cutTimeMs: number; published: boolean; since: number | null } | null> {
  const current = record(t);
  if (!current) return null;
  // The revision first: a change that lands while this publishes stays pending for the next run
  const row = await t.env.ACCOUNTS.prepare('SELECT roster_revision FROM teams WHERE id = ?').bind(current.teamId).first<{ roster_revision: number }>().catch(() => undefined);
  const revision = row?.roster_revision ?? null;
  const roster = await teamRoster(t);
  // A team that is gone (or a Home that serves another team now) lists nobody
  const grants = rosterGrants(roster && roster.team.id === current.teamId ? roster.members : []);
  const out = await publishDelegationAsKeyring(t, {
    logId: current.logId, secretHex: current.secret, saltHex: await rosterSalt(), accountId: TEAM_ROSTER_ACCOUNT, domain: ROSTER_DOMAIN, viewName: TEAM_ROSTER_VIEW,
  }, grants);
  if (revision !== null) {
    await t.env.ACCOUNTS.prepare(`UPDATE teams SET roster_published_revision = MAX(roster_published_revision, ?1),
      roster_retries = CASE WHEN roster_revision <= ?1 THEN 0 ELSE roster_retries END,
      roster_retry_at = CASE WHEN roster_revision <= ?1 THEN NULL ELSE roster_retry_at END WHERE id = ?2`).bind(revision, current.teamId).run();
  }
  // The team is gone and its empty last cut is out: its tombstone (and any of this Home's older,
  // logless teams) goes
  if (row === null) await dropTombstones(t);
  return { logId: current.logId, ...out };
}

/**
 * Publish the team's roster as the roster log's next cut, when it differs from the last (one at a
 * time per object). Makes the log first. Null when this object keeps no roster log.
 */
export async function publishTeamRoster(t: Tendril): Promise<{ logId: string; cutTimeMs: number; published: boolean; since: number | null } | null> {
  const before = await ensureTeamRosterLog(t);
  // No roster log here: a deleted team's tombstone has no cut to wait for
  if (before === null) { await dropTombstones(t); return null; }
  const prior = publishing.get(t) ?? Promise.resolve();
  const run = prior.catch(() => null).then(() => publishLocked(t));
  publishing.set(t, run);
  return run.finally(() => { if (publishing.get(t) === run) publishing.delete(t); });
}

/** The first retry of a roster change Home's object did not take; each later one waits four times longer, up to an hour. */
const ROSTER_RETRY_MS = 15_000;
const ROSTER_RETRY_MAX_MS = 3_600_000;

/**
 * The statement that records a change of team `teamId`'s roster, for the batch that changes it: the
 * revision goes up, and a retry is due shortly unless this request announces it first.
 */
export function bumpTeamRoster(env: Env, teamId: string, now = Date.now()): D1PreparedStatement {
  return env.ACCOUNTS.prepare('UPDATE teams SET roster_revision = roster_revision + 1, roster_retry_at = COALESCE(roster_retry_at, ?2) WHERE id = ?1')
    .bind(teamId, now + ROSTER_RETRY_MS);
}

/**
 * After a change of a team's roster (teams.ts, account deletion, or a retry): its Home's object
 * publishes the roster log's next cut, records its revision and moves the logs that follow it
 * before this returns. When Home's object does not take it, the next retry is set back (four times
 * longer each time); until then the host already refuses a departed account's new sign-ins on team
 * pages.
 */
export async function announceTeamRoster(env: Env, team: { id: string; home: string | null | undefined }): Promise<boolean> {
  return (await postTeamRoster(env, team, {})) !== null;
}

/**
 * `announceTeamRoster` for a member's removal: the push to the pages that follow the roster also
 * carries the member's session withdrawal (`token`, pending in the directory for every team page).
 * Answers the pages it reaches that way; the caller delivers the others' (none when Home failed).
 */
export async function announceTeamRemoval(env: Env, team: { id: string; home: string | null | undefined }, account: string, token: string): Promise<Set<string>> {
  const out = await postTeamRoster(env, team, { revoke: { account, token } });
  return new Set(Array.isArray(out?.revoking) ? out.revoking.filter((id): id is string => typeof id === 'string') : []);
}

async function postTeamRoster(env: Env, team: { id: string; home: string | null | undefined }, body: object): Promise<{ revoking?: unknown[] } | null> {
  if (!team.home) return null;
  const out = await env.TENDRIL.get(env.TENDRIL.idFromName(team.home)).fetch(new Request('https://tendril.internal/home-delegation/roster', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  })).then(async res => res.ok ? await res.json().catch(() => ({})) as { revoking?: unknown[] } : (await res.body?.cancel(), null), () => null);
  if (!out) await noteTeamRosterRetry(env, team.id).catch(() => undefined);
  return out;
}

/** Set back a pending roster change's (or a deleted team's tombstone's) next retry, while it is still pending. */
export async function noteTeamRosterRetry(env: Env, teamId: string, now = Date.now()): Promise<void> {
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare(`UPDATE teams SET roster_retries = roster_retries + 1,
      roster_retry_at = ?2 + MIN(?3 * (1 << (2 * MIN(roster_retries, 8))), ?4)
      WHERE id = ?1 AND roster_published_revision < roster_revision`).bind(teamId, now, ROSTER_RETRY_MS, ROSTER_RETRY_MAX_MS),
    env.ACCOUNTS.prepare(`UPDATE team_roster_tombstones SET retries = retries + 1,
      retry_at = ?2 + MIN(?3 * (1 << (2 * MIN(retries, 8))), ?4) WHERE team_id = ?1`).bind(teamId, now, ROSTER_RETRY_MS, ROSTER_RETRY_MAX_MS),
  ]);
}

/**
 * The statement that keeps a tombstone for team `teamId`, for the batch that deletes it: until its
 * Home publishes the roster log's last, empty cut, the scheduled sweep retries it.
 */
export function tombstoneTeamRoster(env: Env, teamId: string, home: string, now = Date.now()): D1PreparedStatement {
  return env.ACCOUNTS.prepare('INSERT OR REPLACE INTO team_roster_tombstones (team_id, home_tendril_id, retry_at, retries) VALUES (?, ?, ?, 0)')
    .bind(teamId, home, now + ROSTER_RETRY_MS);
}

/** This Home's tombstones whose team is gone: its roster log (if any) carries the empty cut now. */
async function dropTombstones(t: Tendril): Promise<void> {
  await t.env.ACCOUNTS?.prepare('DELETE FROM team_roster_tombstones WHERE home_tendril_id = ? AND team_id NOT IN (SELECT id FROM teams)').bind(t.tid).run();
}

/** Retry team `teamId`'s pending roster change when its retry is due (`retryAt` as read with the team). */
export async function retryTeamRosterIfDue(env: Env, team: { id: string; home: string | null; retryAt: number | null }, now = Date.now()): Promise<void> {
  if (team.retryAt !== null && team.retryAt <= now) await announceTeamRoster(env, team);
}

/** The scheduled sweep: retry the roster changes that are due, a bounded batch at a time. */
export async function retryTeamRosters(env: Env, now = Date.now()): Promise<void> {
  if (!env.ACCOUNTS) return;
  const due = await env.ACCOUNTS.prepare(`SELECT id, home_tendril_id AS home FROM teams
    WHERE roster_retry_at IS NOT NULL AND roster_retry_at <= ? ORDER BY roster_retry_at LIMIT 25`).bind(now).all<{ id: string; home: string | null }>();
  await inTurn(due.results ?? [], async team => {
    if (team.home) await announceTeamRoster(env, team);
    // A team without a Home has no roster log: nothing to retry
    else await env.ACCOUNTS.prepare('UPDATE teams SET roster_retry_at = NULL, roster_retries = 0 WHERE id = ?').bind(team.id).run();
  });
  const gone = await env.ACCOUNTS.prepare(`SELECT team_id AS id, home_tendril_id AS home FROM team_roster_tombstones
    WHERE retry_at <= ? ORDER BY retry_at LIMIT 25`).bind(now).all<{ id: string; home: string }>();
  await inTurn(gone.results ?? [], team => announceTeamRoster(env, team));
}

/** Announces a sweep makes at once: each Home's object answers after moving its pages, which takes a while. */
const SWEEP_CONCURRENCY = 5;
async function inTurn<T>(items: readonly T[], run: (item: T) => Promise<unknown>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(SWEEP_CONCURRENCY, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await run(item);
  }));
}
