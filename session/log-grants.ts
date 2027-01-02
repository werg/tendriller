// What a page's owner extensions read from the log's authority (Chronolog's authority model,
// docs/AUTHORITY_MODEL.md): grants of roles on targets (`page`, `domain:<d>`, `keys:<g>`,
// `topic:<t>`) to subjects (`acct:<id>`, `pid:<principal>`, `keyring:<scope>`, `grp:<name>`,
// `org:<group>`, `@signed-in`, `@anyone`). Pure reads over the registers; writes go through the
// session's `grant` / `revokeGrant`.

import { deviceSubjectOf } from '@chronolog/peer-session/log-service';
import type { AuthorityAssertion } from '@chronolog/peer-session/log-service';
import { authorityStateOf, can, lacksOf, principalOfSubject } from '@chronolog/peer-session';
import { pageQuorum, type PageQuorum } from '../contract/page-rules.ts';
import { ANYONE, PAGE, SIGNED_IN, accountSubject } from './log-primitives.ts';
import type { AuthorityRegisters, LogApplicationSession } from './log-primitives.ts';

export { ANYONE, PAGE, SIGNED_IN, accountSubject };

/** Null before this device holds the authority. */
export type Registers = AuthorityRegisters | null | undefined;

/** The standard roles from strongest to weakest (Chronolog's `STANDARD_ROLES`). */
const ROLE_ORDER = ['owner', 'admin', 'courier', 'writer', 'reader'];

/**
 * The strongest of `roles` (standard ones from owner down, then defined ones by name), or null.
 */
export function strongestRole(roles: Iterable<string>): string | null {
  const rank = (r: string): number => { const i = ROLE_ORDER.indexOf(r); return i < 0 ? ROLE_ORDER.length : i; };
  return [...roles].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))[0] ?? null;
}

const live = (g: { readonly untilMs?: number }, timeMs: number): boolean => g.untilMs === undefined || g.untilMs > timeMs;

/** The stronger of a role already held (if any) and `role`. */
const strongestOf = (held: string | undefined, role: string): string => strongestRole(held === undefined ? [role] : [held, role]) ?? role;

/**
 * The registers this device folded (null before it holds the authority).
 */
export const registersOf = (app: LogApplicationSession | null | undefined): AuthorityRegisters | null => app?.session?.authority?.latest().registers ?? null;

/** Whether `subject` can do something on this log that `by` can't: then `by` neither removes nor vouches for them. */
export function outranks(genesis: LogApplicationSession['genesis'], regs: AuthorityRegisters, subject: string, by: string, at: number): boolean {
  const state = authorityStateOf(genesis, regs);
  return lacksOf(state, subject, at, (cap, target) => can(state, by, cap, target, at)) !== null;
}

/**
 * Every grant in force (`{ subject, role, target, untilMs? }`).
 */
export function liveGrants(regs: Registers) {
  return regs ? [...regs.grants.values()].filter(g => live(g, regs.timeMs)) : [];
}

/**
 * The roles `subject` holds on `target` by its own grants.
 */
export function grantsTo(regs: Registers, subject: string, target: string = PAGE): string[] {
  return liveGrants(regs).filter(g => g.subject === subject && g.target === target).map(g => g.role).sort();
}

/**
 * The role an account holds on the page by its grant (`acct:<id>`) or as an owner account (`grp:owners`), or null.
 */
export function accountRoleOf(regs: Registers, accountId: string | null | undefined): string | null {
  return accountId ? accountRoles(regs).get(accountId) ?? null : null;
}

/**
 * Accounts granted a role on the page (their own grant, or the owner grant as owner accounts), each with its strongest role.
 */
export function accountRoles(regs: Registers): Map<string, string> {
  const out = new Map<string, string>();
  const add = (account: string, role: string) => out.set(account, strongestOf(out.get(account), role));
  for (const g of liveGrants(regs)) if (g.target === PAGE && g.subject.startsWith('acct:')) add(g.subject.slice('acct:'.length), g.role);
  const owners = strongestRole(grantsTo(regs, OWNERS_GROUP));
  if (regs && owners !== null) {
    for (const m of regs.groupMembers?.values() ?? []) {
      if (m.group === OWNERS_GROUP && m.member.startsWith('acct:') && live(m, regs.timeMs)) add(m.member.slice('acct:'.length), owners);
    }
  }
  return out;
}

/**
 * The roles the page is open to anyone as (`@anyone` on the page).
 */
export const openRolesOf = (regs: Registers): string[] => grantsTo(regs, ANYONE);

/**
 * The role a signed-in account the page names no other way holds (`@signed-in` on the page), or null.
 */
export const signedInRoleOf = (regs: Registers): string | null => strongestRole(grantsTo(regs, SIGNED_IN));

/**
 * Organization group rules: the role each attested group (`org:<kind>:<id>`) holds on the page.
 */
export function orgGroupRolesOf(regs: Registers): Map<string, string> {
  const out = new Map<string, string>();
  for (const g of liveGrants(regs)) {
    if (g.target !== PAGE || !g.subject.startsWith('org:')) continue;
    const group = g.subject.slice('org:'.length);
    out.set(group, strongestOf(out.get(group), g.role));
  }
  return out;
}

/**
 * Who writes without joining (guest writes): `@signed-in` or `@anyone` holding `write` below the page
 * (a topic or a domain). `{ who, targets }`, or null when nobody does.
 */
export function guestWritesOf(regs: Registers): { readonly who: 'anyone' | 'signed-in'; readonly targets: readonly string[] } | null {
  const below = liveGrants(regs).filter(g => g.target !== PAGE && (g.subject === ANYONE || g.subject === SIGNED_IN) && g.role === 'writer');
  if (below.length === 0) return null;
  const who = below.some(g => g.subject === ANYONE) ? 'anyone' : 'signed-in';
  return { who, targets: [...new Set(below.filter(g => g.subject === (who === 'anyone' ? ANYONE : SIGNED_IN)).map(g => g.target))].sort() };
}

/** The page's quorum (`pageQuorum`): several people agree to who owns and administers it. Null: one does it alone. */
export const quorumOf = (app: LogApplicationSession): PageQuorum | null => pageQuorum(registersOf(app));

/**
 * Submit authority assertions as one fact. A refusal throws its code; where a rule asks others to agree
 * (`AUTHORITY_RULE_ASKS`) the error carries the assertions and the rules, so `governed` proposes them whole.
 */
export async function submitAssertions(app: LogApplicationSession, assertions: readonly AuthorityAssertion[]): Promise<void> {
  if (assertions.length === 0) return;
  const res = await app.session.submitAuthority(assertions);
  if (res.ok !== true) throw Object.assign(Error(`${res.code}: ${res.reason ?? ''}`), { code: res.code, ...(res.code === 'AUTHORITY_RULE_ASKS' ? { assertions, rules: res.rules ?? [], ...(res.together ? { together: true } : {}) } : {}) });
}

/**
 * Replace the page's grants of `subject` on `target` with `role` (null: none), in one fact: the
 * grant first, then revoking what else it held there, so the subject is never left with nothing.
 */
export async function setGrant(app: LogApplicationSession, subject: string, role: string | null, target: string = PAGE): Promise<void> {
  await submitAssertions(app, replaceGrantAssertions(registersOf(app), subject, role, target));
}

export function replaceGrantAssertions(registers: Registers, subject: string, role: string | null, target: string = PAGE): AuthorityAssertion[] {
  const held = grantsTo(registers, subject, target);
  const page: AuthorityAssertion[] = [
    ...(role !== null && !held.includes(role) ? [{ relation: 'grant' as const, subject, role, target }] : []),
    ...held.filter(r => r !== role).map(r => ({ relation: 'revoke_grant' as const, subject, role: r, target })),
  ];
  // A page grant that changes takes the key-group readers it justified with it, in the same fact
  return page.length > 0 && target === PAGE ? [...page, ...keyReaderRevocations(registers, subject, role)] : page;
}

/** Roles whose holders a `role:writer` group selector names (session/log-groups.ts `logGroupPolicy`). */
const KEY_READER_ROLES: readonly (string | null)[] = Object.freeze(['owner', 'admin', 'writer']);

/**
 * Subjects that stand for an audience rather than a named account or device.
 */
export const audienceSubject = (subject: string): boolean => subject === ANYONE || subject === SIGNED_IN || subject.startsWith('org:');

/**
 * The revocations that keep declared key groups (`keys:<group>`) in step with the page's grants
 * when an audience subject (`@anyone`, `@signed-in`, `org:<group>`) leaves writer on the page
 * (`role` its page role from now on, null: none). A `role:writer` or `role:admin` group names the
 * subjects holding that role on the page when its policy is written; an audience no longer
 * holding it must not keep reading the group, or opening a page to read (`@signed-in` from writer
 * to reader) would hand every signed-in visitor the key. Named accounts and devices are left to
 * the group's own policy (`groups.member`, `groups.declare`).
 */
export function keyReaderRevocations(regs: Registers, subject: string, role: string | null): AuthorityAssertion[] {
  if (!regs || !audienceSubject(subject) || KEY_READER_ROLES.includes(role)) return [];
  return liveGrants(regs).filter(g => g.subject === subject && g.target.startsWith('keys:'))
    .map(g => ({ relation: 'revoke_grant' as const, subject, role: g.role, target: g.target }))
    .sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
}

/**
 * The role that lets guests decide derivations (their execution claims count for trusting
 * readers): `decide` on the page and nothing else. A guest's `writer` grant on a topic or domain
 * lets it write there, never decide; a page opts guests in by granting them this role on the page.
 */
export const DECIDER_ROLE = 'decider';

/**
 * Which guests decide derivations: `anyone`, `signed-in` or `none` (members decide by their role).
 */
export function guestDecidersOf(regs: Registers): 'anyone' | 'signed-in' | 'none' {
  const subjects = new Set(liveGrants(regs).filter(g => g.target === PAGE && g.role === DECIDER_ROLE).map(g => g.subject));
  return subjects.has(ANYONE) ? 'anyone' : subjects.has(SIGNED_IN) ? 'signed-in' : 'none';
}

/**
 * Let guests decide derivations (`anyone`, `signed-in`) or stop (`none`): defines `decider` once
 * (needs `govern`, an owner's device) and grants it on the page. No fact when the log already says so.
 */
export async function setGuestDeciders(app: LogApplicationSession, who: 'anyone' | 'signed-in' | 'none'): Promise<void> {
  if (!['anyone', 'signed-in', 'none'].includes(who)) throw Object.assign(Error('Guests deciding derivations are anyone, signed-in or none.'), { code: 'DERIVATION_DECIDERS_INVALID' });
  const regs = registersOf(app);
  if (guestDecidersOf(regs) === who) return;
  const want = who === 'anyone' ? ANYONE : who === 'signed-in' ? SIGNED_IN : null;
  if (want !== null && !app.roles().some(r => r.name === DECIDER_ROLE)) await app.defineRole(DECIDER_ROLE, { label: 'Decides derivations', caps: ['decide'] });
  if (want !== null) await app.grant({ subject: want, role: DECIDER_ROLE, target: PAGE });
  for (const subject of [ANYONE, SIGNED_IN]) {
    if (subject !== want && grantsTo(regs, subject).includes(DECIDER_ROLE)) await app.revokeGrant({ subject, role: DECIDER_ROLE, target: PAGE });
  }
}

/**
 * The page owner's accounts: members of `grp:owners`, which holds the owner grant's role on the
 * page (`ownerGrantOf`). The host names the page's owner (`syncOwnerRole`); a page created by its
 * owner's own account holds that account in the group too once its owner grant changed.
 */
export const OWNERS_GROUP = 'grp:owners';

/**
 * The role the owner's accounts hold (the owner grant): `grp:owners`'s on the page, else `owner` (the creator account's genesis grant).
 */
export function ownerGrantOf(regs: Registers): string {
  return strongestRole(grantsTo(regs, OWNERS_GROUP)) ?? 'owner';
}

const inOwners = (regs: Registers, accountId: string): boolean => [...(regs?.groupMembers?.values() ?? [])].some(m => m.group === OWNERS_GROUP && m.member === accountSubject(accountId));

/**
 * Put the owner's account in `grp:owners`, which then holds the owner grant (`owner` unless set otherwise).
 */
export async function addOwnerAccount(app: LogApplicationSession, accountId: string): Promise<void> {
  await submitAssertions(app, ownerAccountAssertions(registersOf(app), accountId));
}

/**
 * What makes `accountId` an owner account: membership of `grp:owners`, and the group's grant if it has none.
 */
function ownerAccountAssertions(regs: Registers, accountId: string, role: string = 'owner'): AuthorityAssertion[] {
  return [
    ...(inOwners(regs, accountId) ? [] : [{ relation: 'group_member' as const, group: OWNERS_GROUP, member: accountSubject(accountId) }]),
    ...(grantsTo(regs, OWNERS_GROUP).length === 0 ? [{ relation: 'grant' as const, subject: OWNERS_GROUP, role, target: PAGE }] : []),
  ];
}

/** The group naming the key Home joined the page with for the length of removing a device (session/log-home-removal.ts): no device of anybody's. */
export const HOME_VISIT_GROUP = 'grp:home-visit';

/** Whether a member is Home, there for a moment. */
export const isHomeVisit = (app: LogApplicationSession, publicKey: string): boolean => {
  const subject = deviceSubjectOf(publicKey);
  return [...(registersOf(app)?.groupMembers.values() ?? [])].some(m => m.group === HOME_VISIT_GROUP && m.member === subject);
};

/**
 * Set the owner grant: the role the owner's accounts (`grp:owners`) hold on the page, so every
 * device they sign in with. The creator's own owner grant moves only from the creator's device:
 * the creator device keeps `owner` (a grant of its own) and its account joins `grp:owners`.
 */
export async function setOwnerGrant(app: LogApplicationSession, role: string): Promise<void> {
  const regs = registersOf(app);
  if (grantsTo(regs, OWNERS_GROUP).length === 0 && role === 'owner') return;
  await setGrant(app, OWNERS_GROUP, role);
}

/**
 * Give the account behind an accepted invitation the invitation's role by name, where signing in
 * alone gives less (nothing at all on a page that follows a Home): the log gives it to the device
 * that accepted, and the person's other devices join as the account. A device of anybody who may
 * give that role does this once, so an invited administrator's own device does it as it accepts;
 * a device that lost the role since, or left, names nobody. `signInGives`: what signing in gives
 * people here, null where that ends next.
 * Returns the accounts it named.
 */
export async function nameInvitedAccounts(app: LogApplicationSession, { signInGives = signedInRoleOf(registersOf(app)) }: { readonly signInGives?: string | null } = {}): Promise<string[]> {
  const regs = registersOf(app);
  if (!regs?.invites.size || !app.can('admit') || app.approvesNewcomers !== null) return [];
  const rank = (role: string): number => ROLE_ORDER.indexOf(role), given = app.can('bind') ? ['admin', 'writer', 'reader'] : ['writer', 'reader'];
  const members = new Map(app.members().map(m => [m.principalHex, m.accountId]));
  const roles = new Map<string, string>();
  for (const { role, redeemers } of regs.invites.values()) {
    if (!given.includes(role) || (signInGives !== null && rank(signInGives) <= rank(role))) continue;
    for (const device of redeemers) {
      const accountId = members.get(principalOfSubject(deviceSubjectOf(device))), before = accountId ? roles.get(accountId) : undefined;
      if (!accountId || accountRoleOf(regs, accountId) !== null || !grantsTo(regs, deviceSubjectOf(device)).includes(role)) continue;
      if (before === undefined || rank(role) < rank(before)) roles.set(accountId, role);
    }
  }
  if (roles.size) await submitAssertions(app, [...roles].sort(([a], [b]) => (a < b ? -1 : 1)).map(([accountId, role]) => ({ relation: 'grant', subject: accountSubject(accountId), role, target: PAGE })));
  return [...roles.keys()];
}
