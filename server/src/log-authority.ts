// What the page host reads from its page log's authority (docs/AUTHORITY_MODEL.md in Chronolog):
// grants of roles on targets, judged by Chronolog's evaluator. The host mirrors a few answers
// (open roles, organization group rules, member accounts) into its own tables for routing.
import {
  ANYONE,
  AuthorityRegisters,
  PAGE,
  SIGNED_IN,
  authorityStateOf,
  capable,
  holdsWithin,
  grantKey,
  membersOf,
  pageRoleOf,
  deviceSubjectOf,
  principalOfSubject,
  type AuthorityGenesis,
} from '@chronolog/peer-session';
import type { DomainLogGenesis } from '@chronolog/peer-session/log-service';

// The rest of the host takes Chronolog's grant vocabulary from here: the dev line exports it only
// from the package root, and this module is the host's one reader of page authority.
export {
  CHRONOLOG_PROTOCOL,
  PAGE,
  SIGNED_IN,
  admitKeyringAs,
  assertionOf,
  createAuthorityEntry,
  decodeAnyEntry,
  decodeEntry,
  deviceSubjectOf,
  guestContentStanding,
  isJoined,
  principalOfSubject,
  publicNames,
  readEntry,
  type AuthorityGenesis,
  type AuthorityRegisters,
} from '@chronolog/peer-session';

import { approvesNewcomers, type RuleRegisters } from '../../contract/page-rules.ts';

type Grants = Pick<AuthorityRegisters, 'grants' | 'timeMs'>;

/** Whether a grant still holds at the registers' authority time. */
const current = (untilMs: number | undefined, timeMs: number) => untilMs === undefined || untilMs > timeMs;

/** The roles `subject` holds on the page itself by its own grants (`@anyone`, `org:<group>`, a device's `pid:`). */
export function pageGrantsTo(regs: Grants, subject: string): string[] {
  const roles: string[] = [];
  for (const g of regs.grants.values()) if (g.subject === subject && g.target === PAGE && current(g.untilMs, regs.timeMs)) roles.push(g.role);
  return roles.sort();
}

/** The roles the page is open to anyone as: its grants to `@anyone` on the page. */
export function openRolesOf(regs: Grants): string[] {
  return pageGrantsTo(regs, ANYONE);
}

// The standard roles that read, and that write (docs/AUTHORITY_MODEL.md in Chronolog)
const READING_ROLES = new Set(['owner', 'admin', 'courier', 'writer', 'reader']);
const WRITING_ROLES = new Set(['owner', 'admin', 'writer']);
/** Whether anyone reads the page, given `@anyone`'s roles (grants are a union: a writer reads too). */
export const openReads = (openRoles: readonly string[]): boolean => openRoles.some(r => READING_ROLES.has(r));
/** Whether anyone writes on the page, given `@anyone`'s roles. */
export const openWrites = (openRoles: readonly string[]): boolean => openRoles.some(r => WRITING_ROLES.has(r));

/**
 * Whether an unauthenticated `@anyone` guest holds a writing role on the page or on any domain/topic.
 * `write-anonymous` grants `@anyone` `reader` on `page` plus `writer` on one or more `domain:*` / `topic:*` targets.
 */
export function openAnonymousWrites(regs: Grants): boolean {
  if (openWrites(openRolesOf(regs))) return true;
  for (const g of regs.grants.values()) {
    if (g.subject === ANYONE && WRITING_ROLES.has(g.role) && current(g.untilMs, regs.timeMs)) return true;
  }
  return false;
}

/** The organization group rules: the role each attested group (`org:<kind>:<id>`) holds on the page. */
export function orgGroupGrantsOf(regs: Grants): Map<string, string> {
  const out = new Map<string, string>();
  for (const g of regs.grants.values()) {
    if (!g.subject.startsWith('org:') || g.target !== PAGE || !current(g.untilMs, regs.timeMs)) continue;
    const group = g.subject.slice('org:'.length);
    // A group granted two roles shows the stronger: the standard ones come from owner down
    const prior = out.get(group);
    out.set(group, prior === undefined ? g.role : strongestRole([prior, g.role])!);
  }
  return out;
}

const ROLE_ORDER = ['owner', 'admin', 'courier', 'writer', 'reader'];

/** The strongest of `roles` (the standard ones from owner down, then defined ones by name), or null. */
export function strongestRole(roles: readonly string[]): string | null {
  const rank = (r: string) => { const i = ROLE_ORDER.indexOf(r); return i < 0 ? ROLE_ORDER.length : i; };
  return [...roles].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))[0] ?? null;
}

/** The page owner's accounts (`grp:owners`, session/log-grants.mjs): its grant on the page is the owner grant. */
export const OWNERS_GROUP = 'grp:owners';
/** The page's agents. */
export const AGENTS_GROUP = 'grp:agents';
/** An account as the log's grants and groups name it. */
export const accountSubject = (accountId: string): string => `acct:${accountId}`;

/** The owner grant: the role `grp:owners` holds on the page, else `owner` (the creator account's genesis grant). */
export function ownerGrantOf(regs: Grants): string {
  return strongestRole(pageGrantsTo(regs, OWNERS_GROUP)) ?? 'owner';
}

/** The role an account holds on the page: its own grants, and the owner grant when it is one of `grp:owners`. */
export function accountPageRole(regs: Pick<AuthorityRegisters, 'grants' | 'timeMs' | 'groupMembers'>, accountId: string): string | null {
  const subject = accountSubject(accountId);
  const roles = pageGrantsTo(regs, subject);
  for (const m of regs.groupMembers.values()) {
    if (m.group === OWNERS_GROUP && m.member === subject && current(m.untilMs, regs.timeMs)) roles.push(...pageGrantsTo(regs, OWNERS_GROUP));
  }
  return strongestRole(roles);
}

/**
 * Whether an invited person may join as their account: signing in then gives them no more than the
 * invitation does, since every signed-in account holds the `@signed-in` role too. A reader invited
 * to a page where that is writer joins with the invitation alone. A page that follows a Home gives
 * that role to nobody, but gets it back when it stops (`stopFollowingHome`), so there what the page
 * was made with counts. On a page that asks for approval
 * the request of a signed-in device names its account and not the invitation's role, so only an
 * invitation to write, which is what an approval gives, is joined that way.
 */
export function inviteSignsIn(genesis: Pick<DomainLogGenesis, 'grants'>, regs: Grants & RuleRegisters, inviteRole: string): boolean {
  if (approvesNewcomers(regs) !== null) return inviteRole === 'writer';
  const base = strongestRole(pageGrantsTo(regs, SIGNED_IN)) ?? genesis.grants.find(g => g.subject === SIGNED_IN && g.target === PAGE)?.role ?? null;
  return base === null || (inviteRole === base || inviteRole === 'owner' || inviteRole === 'admin' || base === 'reader');
}

/** Whether device `principalHex` holds `role` on the page by a grant to its own key. */
export function holdsPageGrant(regs: Pick<AuthorityRegisters, 'grants' | 'timeMs' | 'revoked'>, principalHex: string, role: string): boolean {
  const id = principalOfSubject(deviceSubjectOf(principalHex));
  if (regs.revoked.has(id)) return false;
  const g = regs.grants.get(grantKey(deviceSubjectOf(id), role, PAGE));
  return g !== undefined && current(g.untilMs, regs.timeMs);
}

/** The account a device signed in as on the page (an attested join, or an admission bound to it). */
export function accountOfDevice(regs: Pick<AuthorityRegisters, 'accounts'>, principalHex: string): string | undefined {
  return regs.accounts.get(principalOfSubject(deviceSubjectOf(principalHex)));
}

/** A keyring's scope (`recovery`, `central`, `invite:<id>`), or undefined for an ordinary device. */
export function keyringScopeOf(regs: Pick<AuthorityRegisters, 'keyringScopes'>, principalHex: string): string | undefined {
  return regs.keyringScopes.get(principalOfSubject(deviceSubjectOf(principalHex)));
}

export interface PageMember {
  readonly publicKey: string;
  /** The page role it holds, for display (`pageRoleOf`). */
  readonly role: string;
  readonly accountId: string | null;
  readonly keyringScope: string | null;
}

/** The page's members (joined and holding `read` on the page), each with its role for display. */
export function pageMembers(genesis: DomainLogGenesis, regs: AuthorityRegisters): PageMember[] {
  const out: PageMember[] = [];
  for (const publicKey of membersOf(genesis, regs)) {
    const role = pageRoleOf(genesis, regs, publicKey);
    if (role === null) continue;
    out.push({ publicKey, role, accountId: accountOfDevice(regs, publicKey) ?? null, keyringScope: keyringScopeOf(regs, publicKey) ?? null });
  }
  return out;
}

/** Paranoid mode on the page log: signed-in devices wait for approval (`approvesNewcomers`). */
export const registersParanoid = (regs: RuleRegisters): boolean => approvesNewcomers(regs) !== null;

/** The browser accounts taking part in the page (members holding a page role), for "Shared with you". */
export function memberAccountIds(genesis: DomainLogGenesis, regs: AuthorityRegisters): Set<string> {
  const out = new Set<string>();
  // Agents and hosted connections (`agent:`, `mcp:`) are not accounts
  for (const { accountId } of pageMembers(genesis, regs)) if (accountId !== null && !accountId.includes(':')) out.add(accountId);
  return out;
}

/**
 * The `page_participants` rows a membership change makes: an account that joined is listed (if it
 * is an account), one that left is not. `before` null: only list (a backfill never removes).
 */
export function participantStatements(db: D1Database, tid: string, before: ReadonlySet<string> | null, after: ReadonlySet<string>, now: number): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  for (const account of after) if (!before?.has(account)) out.push(db.prepare(
    'INSERT OR IGNORE INTO page_participants(account_id, page_id, recorded_at) SELECT ?, ?, ? WHERE EXISTS(SELECT 1 FROM accounts WHERE id = ?)',
  ).bind(account, tid, now, account));
  if (before) for (const account of before) if (!after.has(account)) out.push(db.prepare(
    'DELETE FROM page_participants WHERE account_id = ? AND page_id = ?',
  ).bind(account, tid));
  return out;
}

/**
 * A page object's one-time reconcile of the D1 mirror (paranoid, `page_participants`) from the
 * registers it read, under the authority mark it read from D1 *before* them: if the Worker commits
 * an authority change in between, the mark moved and every statement here is a no-op, so a lagging
 * object never overwrites what the Worker wrote.
 */
export function reconcileMembershipStatements(db: D1Database, tid: string, mark: string, paranoid: boolean, members: ReadonlySet<string>, now: number): D1PreparedStatement[] {
  const unchanged = `EXISTS(SELECT 1 FROM tendrils WHERE id = ? AND COALESCE(authority_mark, '') = ?)`;
  const listed = [...members];
  return [
    db.prepare(`UPDATE tendrils SET paranoid = ? WHERE id = ? AND COALESCE(authority_mark, '') = ?`).bind(+paranoid, tid, mark),
    db.prepare(`DELETE FROM page_participants WHERE page_id = ? AND account_id NOT IN (SELECT value FROM json_each(?)) AND ${unchanged}`)
      .bind(tid, JSON.stringify(listed), tid, mark),
    ...listed.map(account => db.prepare(`INSERT OR IGNORE INTO page_participants(account_id, page_id, recorded_at)
      SELECT ?, ?, ? WHERE EXISTS(SELECT 1 FROM accounts WHERE id = ?) AND ${unchanged}`).bind(account, tid, now, account, tid, mark)),
  ];
}

/** Whether a page role administers the page (the host's `isAdministrator`: owners and administrators). */
export const administers = (role: string | null | undefined): boolean => role === 'owner' || role === 'admin';

const genesisCache = new Map<string, DomainLogGenesis>();
/** A log's genesis if this isolate read it already (`cachedGenesis`), for synchronous callers. */
export function knownGenesis(logId: string): DomainLogGenesis | undefined {
  return genesisCache.get(logId);
}

/** A log's genesis, kept once read: a genesis never changes. */
export async function cachedGenesis(service: { heldGenesis?(logId: string): Promise<DomainLogGenesis>; genesisOf(logId: string): Promise<DomainLogGenesis> }, logId: string): Promise<DomainLogGenesis> {
  const kept = genesisCache.get(logId);
  if (kept !== undefined) return kept;
  const genesis = await (service.heldGenesis ? service.heldGenesis(logId) : service.genesisOf(logId));
  if (genesisCache.size >= 256) genesisCache.delete(genesisCache.keys().next().value!);
  genesisCache.set(logId, genesis);
  return genesis;
}

/** What an account may do on a page, from least to most. */
export const LEVEL = { none: 0, read: 1, write: 2, administer: 3 } as const;
export type Level = (typeof LEVEL)[keyof typeof LEVEL];

export interface OrgMember {
  /** What the account holds by grants that name it otherwise (and by what is open to everyone). */
  readonly without: Level;
  /** What any signed-in account the host lets in holds. */
  readonly signedIn: Level;
  /** What it holds by each group alone. */
  readonly groups: ReadonlyMap<string, Level>;
}

const strongest = (...levels: Level[]) => Math.max(...levels) as Level;

/** The organization groups the log names: in grants on any target, in groups of the log, in branch read rules. */
export function groupsNamedBy(regs: AuthorityRegisters): Set<string> {
  const out = new Set<string>();
  const add = (subject: string) => { if (subject.startsWith('org:')) out.add(subject.slice('org:'.length)); };
  for (const g of regs.grants.values()) if (current(g.untilMs, regs.timeMs)) add(g.subject);
  for (const m of regs.groupMembers.values()) if (current(m.untilMs, regs.timeMs)) add(m.member);
  for (const policy of regs.branchPolicies.values()) for (const group of (policy as { read?: { groups?: readonly string[] } }).read?.groups ?? []) out.add(group);
  return out;
}

function levelOf(genesis: AuthorityGenesis, regs: AuthorityRegisters, devices: readonly string[]): Level {
  if (devices.some(hex => capable(genesis, regs, hex, 'admit') || capable(genesis, regs, hex, 'govern'))) return LEVEL.administer;
  const state = authorityStateOf(genesis, regs);
  const holdsAny = (cap: string) => devices.some(hex => holdsWithin(state, deviceSubjectOf(hex), cap, regs.timeMs));
  return holdsAny('write') ? LEVEL.write : holdsAny('read') ? LEVEL.read : LEVEL.none;
}

/** The registers with only `group` attested to anyone (null: none), and without what `@signed-in` holds unless `signedIn`. */
function registersWith(regs: AuthorityRegisters, group: string | null, signedIn: boolean): AuthorityRegisters {
  const next = new AuthorityRegisters(regs);
  const attested = next.joinGroups as Map<string, readonly string[]>, grants = next.grants as Map<string, unknown>, members = next.groupMembers as Map<string, unknown>;
  for (const [hex, groups] of regs.joinGroups) if (group !== null && groups.includes(group)) attested.set(hex, [group]); else attested.delete(hex);
  if (!signedIn) {
    for (const [key, g] of regs.grants) if (g.subject === SIGNED_IN) grants.delete(key);
    for (const [key, m] of regs.groupMembers) if (m.member === SIGNED_IN) members.delete(key);
  }
  return next;
}

/** The accounts whose devices were attested for a group the log names, judged by the log's own rules. */
export function orgMembersOf(genesis: AuthorityGenesis, regs: AuthorityRegisters): Map<string, OrgMember> {
  const out = new Map<string, OrgMember>();
  if (regs.joinGroups.size === 0) return out;
  const named = groupsNamedBy(regs), groupsOf = new Map<string, Set<string>>();
  const activeDevices = new Map<string, string[]>();
  for (const hex of regs.accounts.keys()) {
    if (regs.revoked.has(hex)) continue;
    const account = accountOfDevice(regs, hex)!;
    activeDevices.set(account, [...(activeDevices.get(account) ?? []), hex]);
  }
  for (const [account, groups] of regs.joinGroups) {
    // Agents and hosted connections (`agent:`, `mcp:`) belong to no organization; skip accounts with no active devices
    if (account.includes(':') || !activeDevices.has(account)) continue;
    for (const group of groups) if (named.has(group)) groupsOf.set(account, (groupsOf.get(account) ?? new Set()).add(group));
  }
  if (groupsOf.size === 0) return out;
  // On a page not open to read, `@signed-in` holds a role because the host lets in only whom the page
  // invited: it is no reason of its own to serve an account whose membership let it in
  const open = openReads(openRolesOf(regs)), rules = orgGroupGrantsOf(regs);
  const signedIn = registersWith(regs, null, true), without = open ? signedIn : registersWith(regs, null, false);
  const byGroup = new Map([...new Set([...groupsOf.values()].flatMap(g => [...g]))].map(group => [group, registersWith(regs, group, open || rules.has(group))]));
  for (const [account, groups] of groupsOf) {
    const keys = activeDevices.get(account) ?? [];
    out.set(account, {
      without: levelOf(genesis, without, keys), signedIn: levelOf(genesis, signedIn, keys),
      groups: new Map([...groups].map(group => [group, levelOf(genesis, byGroup.get(group)!, keys)])),
    });
  }
  return out;
}
