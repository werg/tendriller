// Home as the source of truth for who holds access to its linked pages (docs/design/HOME_KEYRING.md,
// "Access through Home", and Chronolog docs/SHOWN.md §1).
//
// In Chronolog 0.4.0, a linked page log follows Home directly via an authority source
// (`setSource('home', { logId })`) and grants to `from:home/<audience>` (capped at `maxRole`), and
// a team's Home and pages follow the team's roster log via `setSource('roster', { logId })` and
// `from:roster/<audience>`. Chronolog verifies every seat and loss proof against the source log's
// signed authority state, with no exported delegation view.
//
// A following page grants `@signed-in` nothing: a signed-in device holds a role only from Home's
// authority (via `from:home/*`), its account's own grant on the page (the owner, agents), an
// organization group rule, or its own approval.
import { connectLogService, deviceSubjectOf } from '@chronolog/peer-session/log-service';
import type { LogServiceApi } from '@chronolog/peer-session/log-service';
import { PAGE, SIGNED_IN, accountRoleOf, grantsTo, nameInvitedAccounts, registersOf, setGrant, signedInRoleOf } from './log-grants.ts';
import type { Caught, LogApplicationSession } from './log-primitives.ts';
import type { HomeRosterAccount } from './log-home.ts';
import type { HomeListFailure } from './log-home-types.d.mts';

export type { LogServiceApi, HomeListFailure };

export interface DelegationGrant {
  readonly accountId?: string;
  readonly deviceHex?: string;
  readonly role: string;
  readonly expiresAtMs?: number;
}

/** What reading a source log needs of a log service. */
export type DelegationReader = Pick<LogServiceApi, 'genesisOf'> & Partial<Pick<LogServiceApi, 'boot' | 'pullAfter' | 'getLatestCheckpoint'>>;

/** The sources a page follows: Home's log and its team's roster log. */
export type FollowedAlias = 'home' | 'roster';

export interface DelegationCut {
  readonly cutTimeMs: number;
  readonly grants: DelegationGrant[];
}

export interface DelegationPublication {
  readonly published: boolean;
  readonly cutTimeMs: number | null;
}

/**
 * What setting a page to follow a source did: `pending` before the source has a signed state, `off`
 * when the page's owner turned following off.
 */
export interface DelegationOutcome {
  readonly following?: boolean;
  readonly cutTimeMs?: number;
  readonly pending?: true;
  readonly off?: true;
}

export interface DelegateOptions {
  /** The route to the source's log. */
  readonly source?: LogServiceApi | null;
  /** The highest role its list may give here. */
  readonly maxRole?: string;
  /** Follow again though the page's owner turned following off. */
  readonly force?: boolean;
}

/** A short text this device keeps. */
export interface DeviceNote {
  readonly get: () => Promise<string | null>;
  readonly set: (value: string) => Promise<unknown>;
}

/** The alias a page log declares Home's authority source under. */
export const HOME_DELEGATION_ALIAS = 'home';
/** The legacy view name kept for diagnostics/routing compatibility. */
export const HOME_DELEGATION_VIEW = 'delegation';
/** The alias a team's Home and pages declare the team's roster source under (server/src/team-roster.ts). */
export const ROSTER_DELEGATION_ALIAS = 'roster';
/** The legacy roster view name kept for diagnostics/routing compatibility. */
export const ROSTER_DELEGATION_VIEW = 'roster';
/** The highest role a log lets the team's roster give, unless capped lower. */
export const ROSTER_DELEGATION_MAX_ROLE = 'admin';
/** The highest role a page lets Home give, unless the owner caps it lower. */
export const HOME_DELEGATION_MAX_ROLE = 'admin';

/** The two sources a page follows: Home's own authority and its team's roster. */
const FOLLOWED: Readonly<Record<FollowedAlias, { readonly view: string; readonly max: string }>> = Object.freeze({
  [HOME_DELEGATION_ALIAS]: { view: HOME_DELEGATION_VIEW, max: HOME_DELEGATION_MAX_ROLE },
  [ROSTER_DELEGATION_ALIAS]: { view: ROSTER_DELEGATION_VIEW, max: ROSTER_DELEGATION_MAX_ROLE },
});

/**
 * The role a person holds on each linked page, from their role on Home. A delegation never gives
 * `owner`: the owner's account is an administrator on its pages through Home (its page devices that
 * created the page stay owners there).
 */
export const PAGE_ROLE_OF: Readonly<Record<string, string>> = Object.freeze({ owner: 'admin', admin: 'admin', writer: 'writer', reader: 'reader' });
const FOLLOWED_ALIASES: FollowedAlias[] = [HOME_DELEGATION_ALIAS, ROSTER_DELEGATION_ALIAS];
/** Maximum grants reported in a Home roster summary. */
export const MAX_HOME_GRANTS = 100_000;
const ROLE_RANK: Record<string, number> = { admin: 3, courier: 2, writer: 1, reader: 0 };
const DELEGABLE = new Set(Object.keys(ROLE_RANK));
const CAPPED_ORDER = ['owner', 'admin', 'writer', 'reader'];
const refused = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });
const messageOf = (error: unknown): string => String((error as Caught)?.message ?? error);

/**
 * The grants of Home's people, from Home's roster (`homeRoster`): one per person's account that
 * Home's own log names, with the role it maps to on pages.
 */
export function homeDelegationGrants(
  roster: { readonly accounts?: readonly HomeRosterAccount[] } | null | undefined,
): { accountId: string; role: string }[] {
  const grants = (roster?.accounts ?? []).flatMap(a =>
    a.accountId && a.source === 'home' && a.pageRole !== null && DELEGABLE.has(a.pageRole)
      ? [{ accountId: a.accountId, role: a.pageRole }]
      : [],
  );
  grants.sort((a, b) => ((ROLE_RANK[b.role] ?? 0) - (ROLE_RANK[a.role] ?? 0)) || (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
  return grants.slice(0, MAX_HOME_GRANTS).sort((a, b) => (a.accountId < b.accountId ? -1 : 1));
}

/**
 * Normalize a list of delegation grants (kept for compatibility with tests/tools).
 */
export function cutGrants(cut: { readonly entries?: readonly unknown[] } | null | undefined): DelegationGrant[] {
  const raw = cut?.entries;
  if (!Array.isArray(raw)) return [];
  const out: DelegationGrant[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw refused('HOME_DELEGATION_VIEW_INVALID', 'Invalid delegation grant entry.');
    const g = item as Record<string, unknown>;
    if (typeof g.role !== 'string') throw refused('HOME_DELEGATION_VIEW_INVALID', 'Delegation grant is missing a role.');
    out.push({
      ...(typeof g.accountId === 'string' ? { accountId: g.accountId } : {}),
      ...(typeof g.deviceHex === 'string' ? { deviceHex: g.deviceHex } : {}),
      role: g.role,
      ...(typeof g.expiresAtMs === 'number' ? { expiresAtMs: g.expiresAtMs } : {}),
    });
  }
  return out;
}

/**
 * Read Home's latest signed authority timestamp, or null before it exists.
 */
export async function homeDelegationCutTime(host: DelegationReader, homeLogId: string): Promise<number | null> {
  try {
    const genesis = await host.genesisOf(homeLogId);
    if (!genesis) return null;
    if (typeof host.getLatestCheckpoint === 'function') {
      const ckpt = await host.getLatestCheckpoint(homeLogId, 'authority').catch(() => null);
      if (ckpt) return ckpt.throughMs;
    }
    return genesis.createdAtMs ?? 0;
  } catch {
    return null;
  }
}

/**
 * Home's latest published cut summary (`{ cutTimeMs, grants }`), or null if unreachable.
 */
export async function readHomeDelegation(host: DelegationReader, homeLogId: string): Promise<DelegationCut | null> {
  const cutTimeMs = await homeDelegationCutTime(host, homeLogId);
  return cutTimeMs === null ? null : { cutTimeMs, grants: [] };
}

// --- Home's side ---

/** The devices that sign Home's authority roots are the owners'. */
export const signsHomeList = (app: LogApplicationSession, device: LogApplicationSession['id'] = app.id): boolean =>
  app.can('bind', device) && app.members().some(m => m.principalHex === device && m.role === 'owner');

/**
 * In Chronolog 0.4.0 Home's own authority state is the source of truth (docs/SHOWN.md §1):
 * syncing and letting the service record a vote/checkpoint exposes the latest seats and losses.
 */
export async function publishHomeDelegation(
  app: LogApplicationSession,
  _grants: readonly DelegationGrant[],
): Promise<DelegationPublication> {
  const host = app.session.host;
  if (!host || !signsHomeList(app)) return { published: false, cutTimeMs: null };
  await app.session.tellFollowed().catch(() => {});
  await app.sync().catch(() => {});
  const cutTimeMs = app.session.authority?.latest().registers.timeMs ?? Date.now();
  return { published: true, cutTimeMs };
}

const HOME_LIST_IDLE_MS = 2_000;

/**
 * Watch Home's roster while Home runs, syncing authority state changes so following pages hear
 * of them. Returns `{ flush, failure, onFailure, stop }`.
 */
export function watchHomeDelegation(
  app: LogApplicationSession,
  grantsOf: () => DelegationGrant[],
  { delayMs = 500, idleMs = HOME_LIST_IDLE_MS, ready = Promise.resolve(), kept = null }: {
    delayMs?: number;
    idleMs?: number;
    ready?: Promise<unknown>;
    kept?: DeviceNote | null;
  } = {},
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last: string | null = null;
  let failed: HomeListFailure | null = null;
  let stopped = false;
  let looked = false;
  let running: Promise<DelegationPublication | null> = Promise.resolve(null);
  const listeners = new Set<(failure: HomeListFailure | null) => void>();
  const tell = (next: HomeListFailure | null) => {
    if (next?.code === failed?.code && next?.message === failed?.message) return;
    failed = next;
    for (const listener of listeners) listener(next);
  };
  const flush = () => {
    running = running.then(async () => {
      if (stopped || !app.isMember()) return null;
      const regs = registersOf(app);
      const account = regs?.accounts.get(app.id) ?? null;
      const isOwner = app.members().some(m => m.principalHex === app.id && m.role === 'owner')
        || (regs !== null && account !== null && accountRoleOf(regs, account) === 'owner');
      if (!isOwner) return null;
      if (!signsHomeList(app)) {
        await app.sync().catch(() => {});
        if (!signsHomeList(app)) {
          tell({ code: 'VIEW_SIGNER_REQUIRED', message: 'This device cannot sign Home’s list yet.' });
          return null;
        }
      }
      const grants = grantsOf();
      const list = JSON.stringify(grants);
      if (list === last) { tell(null); return null; }
      const outcome = await publishHomeDelegation(app, grants);
      last = list;
      tell(null);
      if (kept) await kept.set(String(outcome.cutTimeMs ?? '')).catch(() => {});
      return outcome;
    }).catch(error => {
      tell({ code: (error as Caught)?.code ?? null, message: messageOf(error) });
      return null;
    });
    return running;
  };
  const schedule = (ms: number) => {
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = undefined; void flush(); }, ms);
    (timer as { unref?: () => void }).unref?.();
  };
  const changed = () => { if (looked) schedule(delayMs); };
  const stopChange = app.onChange(changed);
  const stopStatus = app.onStatus(changed);
  void ready.catch(() => {}).then(() => { looked = true; schedule(idleMs); });
  const stop = () => { stopped = true; clearTimeout(timer); stopChange(); stopStatus(); };
  app.signal?.addEventListener('abort', stop, { once: true });
  return {
    flush,
    failure: () => failed,
    onFailure(listener: (failure: HomeListFailure | null) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    stop,
  };
}

// --- The page's side ---

/** A page's route to a log it follows through its host: `_tendril/log/home/*` (its Home) or `_tendril/log/roster/*` (its team's roster). */
function delegationSource(base: string | URL, route: FollowedAlias, fetcher: typeof fetch): LogServiceApi {
  return connectLogService(new URL(`_tendril/log/${route}`, base).href, {
    fetch: (input, init = {}) => fetcher(input, { credentials: 'same-origin', cache: 'no-store', ...init }),
    signals: false,
  });
}

/** A page's route to its owner's Home log (`_tendril/log/home/*` on the page origin). */
export function homeDelegationSource(base: string | URL, fetcher: typeof fetch = globalThis.fetch): LogServiceApi {
  return delegationSource(base, 'home', fetcher);
}

/** A page's (or a team Home's) route to its team's roster log (`_tendril/log/roster/*`). */
export function rosterDelegationSource(base: string | URL, fetcher: typeof fetch = globalThis.fetch): LogServiceApi {
  return delegationSource(base, 'roster', fetcher);
}

/** The highest role granted to `from:<alias>/*` on `PAGE`, or null when no such grant exists. */
function maxRoleForAlias(app: LogApplicationSession, alias: FollowedAlias): string | null {
  const regs = registersOf(app);
  if (!regs) return null;
  const prefix = `from:${alias}/`;
  let best: string | null = null;
  for (const grant of regs.grants.values()) {
    if (grant.target !== PAGE || !grant.subject.startsWith(prefix)) continue;
    if (best === null || (ROLE_RANK[grant.role] ?? -1) > (ROLE_RANK[best] ?? -1)) best = grant.role;
  }
  return best;
}

/** The page's source/delegation under `alias`, as `app.sources()` and `from:<alias>/*` grants record it, or null. */
const delegationOf = (
  app: LogApplicationSession,
  alias: FollowedAlias,
  sourceLogId: string | null = null,
): { readonly alias: FollowedAlias; readonly sourceLogId: string; readonly max: string; readonly cutTimeMs: number; readonly grants: readonly DelegationGrant[] } | null => {
  const src = app.sources().find(s => s.name === alias) ?? null;
  if (!src || (sourceLogId !== null && src.logId !== sourceLogId)) return null;
  const max = maxRoleForAlias(app, alias);
  if (max === null) return null;
  const grants: DelegationGrant[] = [];
  for (const m of app.members()) {
    if (m.role && m.seats?.some(([name]) => name === alias)) {
      grants.push({ ...(m.accountId ? { accountId: m.accountId } : { deviceHex: m.principalHex }), role: m.role });
    }
  }
  return { alias, sourceLogId: src.logId, max, cutTimeMs: src.heardMs ?? 0, grants };
};

/** The page's delegation to Home, or null. */
export function homeDelegationOf(app: LogApplicationSession, homeLogId: string | null = null) {
  return delegationOf(app, HOME_DELEGATION_ALIAS, homeLogId);
}

/** The log's delegation to its team's roster, or null. */
export function rosterDelegationOf(app: LogApplicationSession, rosterLogId: string | null = null) {
  return delegationOf(app, ROSTER_DELEGATION_ALIAS, rosterLogId);
}

/** The source the page declared under `alias` (whether or not `from:<alias>/*` grants are active), or null. */
const declaredSource = (app: LogApplicationSession, alias: FollowedAlias) =>
  app.sources().find(s => s.name === alias) ?? null;

/** Whether the page follows Home (and its team's roster), and as of which heard time: what Home's access sheet shows. */
export function homeFollowing(app: LogApplicationSession) {
  const d = homeDelegationOf(app);
  const r = rosterDelegationOf(app);
  const roster = r ? { rosterLogId: r.sourceLogId, maxRole: r.max, cutTimeMs: r.cutTimeMs, grants: r.grants.length } : null;
  return d
    ? { following: true, homeLogId: d.sourceLogId, maxRole: d.max, cutTimeMs: d.cutTimeMs, grants: d.grants.length, roster }
    : { following: false, homeLogId: declaredSource(app, HOME_DELEGATION_ALIAS)?.logId ?? null, roster };
}

/** Each source audience mapped to itself, or to `max` when stronger. */
function cappedRoles(max: string): Record<string, string> {
  const cap = CAPPED_ORDER.indexOf(max);
  return Object.fromEntries(CAPPED_ORDER.map((role, i) => [role, cap >= 0 && i < cap ? max : role]));
}

/**
 * Let a source's authority give roles on this log (an administrator's device, or Home's keyring):
 * declare `setSource(alias, { logId: sourceLogId })` and grant `from:<alias>/<audience>` up to
 * `maxRole`.
 */
async function delegateTo(
  app: LogApplicationSession,
  alias: FollowedAlias,
  { sourceLogId, source, teamId = null, maxRole = FOLLOWED[alias].max, force = false }: DelegateOptions & { sourceLogId?: string | null; teamId?: string | null },
): Promise<DelegationOutcome | null> {
  if (typeof sourceLogId !== 'string' || !/^[0-9a-f]{64}$/u.test(sourceLogId) || !source || sourceLogId === app.logId) return null;
  if (!app.isMember?.() || !app.can('admin')) return null;
  const declared = declaredSource(app, alias);
  const current = delegationOf(app, alias);
  const mapped = cappedRoles(maxRole);
  const syncTeamGroups = async () => {
    if (alias !== ROSTER_DELEGATION_ALIAS || !teamId) return;
    await setGrant(app, `org:team:${teamId}:admin`, mapped.admin ?? null);
    await setGrant(app, `org:team:${teamId}:writer`, mapped.writer ?? null);
  };
  if (current?.sourceLogId === sourceLogId && (current.max === maxRole || !force)) {
    await syncTeamGroups();
    await dropSignedInGrant(app, { keep: false });
    return { following: true, cutTimeMs: current.cutTimeMs };
  }
  if (declared?.logId === sourceLogId && !current && !force) return { following: false, off: true };
  // On a private source (Home), the page's device is not a member of Home and cannot call genesisOf
  // unauthenticated; Chronolog 0.4 authority sources (`setSource`) bind by `sourceLogId` directly.
  const cutTimeMs = (await homeDelegationCutTime(source, sourceLogId)) ?? Date.now();
  if (declared?.logId !== sourceLogId) {
    await app.setSource(alias, { logId: sourceLogId });
  }
  for (const [audience, role] of Object.entries(mapped)) {
    await setGrant(app, `from:${alias}/${audience}`, role);
  }
  await syncTeamGroups();
  await dropSignedInGrant(app, { keep: !current || current.sourceLogId !== sourceLogId });
  return { following: true, cutTimeMs };
}

/** Follow Home's authority (`home`): `delegateTo` Home's log (`homeLogId`), read through `source` (`homeDelegationSource`). */
export function delegateToHome(
  app: LogApplicationSession,
  { homeLogId, ...options }: DelegateOptions & { homeLogId?: string | null },
): Promise<DelegationOutcome | null> {
  return delegateTo(app, HOME_DELEGATION_ALIAS, { sourceLogId: homeLogId, ...options });
}

/** Follow the team's roster (`roster`): `delegateTo` the roster log (`rosterLogId`), read through `source` (`rosterDelegationSource`). */
export function delegateToRoster(
  app: LogApplicationSession,
  { rosterLogId, ...options }: DelegateOptions & { rosterLogId?: string | null; teamId?: string | null },
): Promise<DelegationOutcome | null> {
  return delegateTo(app, ROSTER_DELEGATION_ALIAS, { sourceLogId: rosterLogId, ...options });
}

/** A person's account (not a keyring, an agent or a hosted MCP connection). */
export const PERSON_ACCOUNT = (accountId: string | null | undefined): accountId is string =>
  typeof accountId === 'string' && accountId !== '' && !/^(keyring|agent|mcp):/u.test(accountId);

/** The page's devices that hold their role only through the page's `@signed-in` grant. */
function signedInMembers(app: LogApplicationSession) {
  const regs = registersOf(app);
  const role = signedInRoleOf(regs);
  if (!regs || role === null) return [];
  return app.members().filter(m =>
    regs.settledJoins.has(m.principalHex)
    && grantsTo(regs, deviceSubjectOf(m.principalHex)).length === 0
    && m.principalHex !== app.genesis.creator
    && PERSON_ACCOUNT(m.accountId)
    && accountRoleOf(regs, m.accountId) === null
    && !(m.seats?.length)
    && !(m.accountId && regs.joinGroups?.get(m.accountId)?.length)
    && !(regs.joinGroups?.get(m.principalHex)?.length),
  ).map(m => ({ principalHex: m.principalHex, accountId: m.accountId, role }));
}

/**
 * Take the page's `@signed-in` grant away, first giving the accounts of accepted invitations their role by name and
 * `keep`'s devices that held their role through it that role.
 */
async function dropSignedInGrant(app: LogApplicationSession, { keep }: { readonly keep: boolean }): Promise<void> {
  if (signedInRoleOf(registersOf(app)) === null || !app.can('admin')) return;
  await nameInvitedAccounts(app, { signInGives: null });
  if (keep) for (const m of signedInMembers(app)) await app.grant({ subject: m.principalHex, role: m.role, target: PAGE });
  await setGrant(app, SIGNED_IN, null);
}

/**
 * Stop letting Home's authority (and the team's roster) give roles here. The source stays declared
 * without `from:<alias>/*` grants so the page stays off unless `force: true`.
 */
export async function stopFollowingHome(app: LogApplicationSession): Promise<{ following: false }> {
  const followed = FOLLOWED_ALIASES.filter(alias => delegationOf(app, alias));
  if (!followed.length) return { following: false };
  const genesisRole = app.genesis.grants.find(g => g.subject === SIGNED_IN && g.target === PAGE)?.role ?? null;
  if (signedInRoleOf(registersOf(app)) === null && genesisRole !== null) {
    const regs = registersOf(app);
    const members = new Set(app.members().map(m => m.principalHex));
    for (const principalHex of regs?.settledJoins.keys() ?? []) {
      const accountId = regs?.accounts.get(principalHex);
      if (members.has(principalHex) || regs?.revoked.has(principalHex) || !PERSON_ACCOUNT(accountId) || principalHex === app.genesis.creator) continue;
      await app.removeDevice(principalHex);
    }
    await setGrant(app, SIGNED_IN, genesisRole);
  }
  for (const alias of followed) {
    for (const audience of CAPPED_ORDER) {
      await setGrant(app, `from:${alias}/${audience}`, null);
    }
  }
  const regsAfter = registersOf(app);
  if (regsAfter) {
    const teamSubjects = new Set([...regsAfter.grants.values()].filter(g => g.target === PAGE && g.subject.startsWith('org:team:')).map(g => g.subject));
    for (const subject of teamSubjects) await setGrant(app, subject, null);
  }
  return { following: false };
}

/** Whether the page follows Home or its team's roster and lists `accountId` via a seat. */
export function homeListsAccount(app: LogApplicationSession, accountId: string | null | undefined): boolean {
  return typeof accountId === 'string' && FOLLOWED_ALIASES.some(alias => delegationOf(app, alias)?.grants.some(g => g.accountId === accountId));
}

/** The role to approve a waiting device with when none is chosen. */
export function approvalRole(
  app: LogApplicationSession,
  request: { readonly accountId?: string | null; readonly role?: string | null } | null | undefined,
  fallback = 'writer',
): string {
  if (request?.accountId && (homeListsAccount(app, request.accountId) || accountRoleOf(registersOf(app), request.accountId) !== null)) return 'inherit';
  return request?.role ?? fallback;
}

/** Refresh this log's view of source `alias`. */
async function followDelegation(app: LogApplicationSession, alias: FollowedAlias, _source: LogServiceApi) {
  const d = delegationOf(app, alias);
  if (!d || !app.isMember?.()) return null;
  const before = d.cutTimeMs;
  await app.sync().catch(() => {});
  const after = delegationOf(app, alias)?.cutTimeMs ?? before;
  return { cutTimeMs: after, moved: after > before };
}

/** Refresh this page's Home source (`source`: `homeDelegationSource`). */
export function followHomeDelegation(app: LogApplicationSession, source: LogServiceApi) {
  return followDelegation(app, HOME_DELEGATION_ALIAS, source);
}

/** Refresh this log's roster source (`source`: `rosterDelegationSource`). */
export function followRosterDelegation(app: LogApplicationSession, source: LogServiceApi) {
  return followDelegation(app, ROSTER_DELEGATION_ALIAS, source);
}
