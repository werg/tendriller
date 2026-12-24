// What a page's owner extensions read from the log's authority (Chronolog's authority model,
// docs/AUTHORITY_MODEL.md): grants of roles on targets (`page`, `domain:<d>`, `keys:<g>`,
// `topic:<t>`) to subjects (`acct:<id>`, `pid:<principal>`, `keyring:<scope>`, `grp:<name>`,
// `org:<group>`, `@signed-in`, `@anyone`). Pure reads over the registers; writes go through the
// session's `grant` / `revokeGrant`.

import { deviceSubjectOf } from '@chronolog/peer-session/log-service';
import { principalOfSubject } from '@chronolog/peer-session';
import { ANYONE, PAGE, SIGNED_IN, accountSubject } from './log-primitives.mjs';

export { ANYONE, PAGE, SIGNED_IN, accountSubject };

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {import('./log-primitives.mjs').AuthorityRegisters} AuthorityRegisters */
/** @typedef {import('@chronolog/peer-session/log-service').AuthorityAssertion} AuthorityAssertion */
/** @typedef {AuthorityRegisters | null | undefined} Registers Null before this device holds the authority. */

/** The standard roles from strongest to weakest (Chronolog's `STANDARD_ROLES`). */
const ROLE_ORDER = ['owner', 'admin', 'courier', 'writer', 'reader'];

/**
 * The strongest of `roles` (standard ones from owner down, then defined ones by name), or null.
 * @param {Iterable<string>} roles
 * @returns {string | null}
 */
export function strongestRole(roles) {
  const rank = (/** @type {string} */ r) => { const i = ROLE_ORDER.indexOf(r); return i < 0 ? ROLE_ORDER.length : i; };
  return [...roles].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))[0] ?? null;
}

/** @param {{ readonly untilMs?: number }} g @param {number} timeMs */
const live = (g, timeMs) => g.untilMs === undefined || g.untilMs > timeMs;

/** The stronger of a role already held (if any) and `role`. @param {string | undefined} held @param {string} role */
const strongestOf = (held, role) => strongestRole(held === undefined ? [role] : [held, role]) ?? role;

/**
 * The registers this device folded (null before it holds the authority).
 * @param {LogApplicationSession | null | undefined} app
 */
export const registersOf = app => app?.session?.authority?.latest().registers ?? null;

/**
 * Every grant in force (`{ subject, role, target, untilMs? }`).
 * @param {Registers} regs
 */
export function liveGrants(regs) {
  return regs ? [...regs.grants.values()].filter(g => live(g, regs.timeMs)) : [];
}

/**
 * The roles `subject` holds on `target` by its own grants.
 * @param {Registers} regs @param {string} subject @param {string} [target]
 */
export function grantsTo(regs, subject, target = PAGE) {
  return liveGrants(regs).filter(g => g.subject === subject && g.target === target).map(g => g.role).sort();
}

/**
 * The role an account holds on the page by its grant (`acct:<id>`) or as an owner account (`grp:owners`), or null.
 * @param {Registers} regs @param {string | null | undefined} accountId
 */
export function accountRoleOf(regs, accountId) {
  return accountId ? accountRoles(regs).get(accountId) ?? null : null;
}

/**
 * Accounts granted a role on the page (their own grant, or the owner grant as owner accounts), each with its strongest role.
 * @param {Registers} regs
 * @returns {Map<string, string>}
 */
export function accountRoles(regs) {
  /** @type {Map<string, string>} */
  const out = new Map();
  const add = (/** @type {string} */ account, /** @type {string} */ role) => out.set(account, strongestOf(out.get(account), role));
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
 * @param {Registers} regs
 */
export const openRolesOf = regs => grantsTo(regs, ANYONE);
/**
 * The role a signed-in account the page names no other way holds (`@signed-in` on the page), or null.
 * @param {Registers} regs
 */
export const signedInRoleOf = regs => strongestRole(grantsTo(regs, SIGNED_IN));
/**
 * Organization group rules: the role each attested group (`org:<kind>:<id>`) holds on the page.
 * @param {Registers} regs
 */
export function orgGroupRolesOf(regs) {
  /** @type {Map<string, string>} */
  const out = new Map();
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
 * @param {Registers} regs
 * @returns {{ readonly who: 'anyone' | 'signed-in', readonly targets: readonly string[] } | null}
 */
export function guestWritesOf(regs) {
  const below = liveGrants(regs).filter(g => g.target !== PAGE && (g.subject === ANYONE || g.subject === SIGNED_IN) && g.role === 'writer');
  if (below.length === 0) return null;
  const who = below.some(g => g.subject === ANYONE) ? 'anyone' : 'signed-in';
  return { who, targets: [...new Set(below.filter(g => g.subject === (who === 'anyone' ? ANYONE : SIGNED_IN)).map(g => g.target))].sort() };
}

/**
 * Submit authority assertions as one fact. A refusal throws its code; under a quorum
 * (`AUTHORITY_QUORUM_REQUIRED`) the error carries the assertions, so `governed` proposes them whole.
 * @param {LogApplicationSession} app
 * @param {readonly AuthorityAssertion[]} assertions
 */
export async function submitAssertions(app, assertions) {
  if (assertions.length === 0) return;
  const res = await app.session.submitAuthority(assertions);
  if (res.ok !== true) throw Object.assign(Error(`${res.code}: ${res.reason ?? ''}`), { code: res.code, ...(res.code === 'AUTHORITY_QUORUM_REQUIRED' ? { assertions } : {}) });
}

/**
 * Replace the page's grants of `subject` on `target` with `role` (null: none), in one fact: the
 * grant first, then revoking what else it held there, so the subject is never left with nothing.
 * @param {LogApplicationSession} app
 * @param {string} subject
 * @param {string | null} role
 * @param {string} [target]
 */
export async function setGrant(app, subject, role, target = PAGE) {
  await submitAssertions(app, replaceGrantAssertions(registersOf(app), subject, role, target));
}

/**
 * @param {Registers} registers
 * @param {string} subject
 * @param {string | null} role
 * @param {string} [target]
 * @returns {AuthorityAssertion[]}
 */
export function replaceGrantAssertions(registers, subject, role, target = PAGE) {
  const held = grantsTo(registers, subject, target);
  /** @type {AuthorityAssertion[]} */
  const page = [
    ...(role !== null && !held.includes(role) ? [{ relation: /** @type {const} */ ('grant'), subject, role, target }] : []),
    ...held.filter(r => r !== role).map(r => ({ relation: /** @type {const} */ ('revoke_grant'), subject, role: r, target })),
  ];
  // A page grant that changes takes the key-group readers it justified with it, in the same fact
  return page.length > 0 && target === PAGE ? [...page, ...keyReaderRevocations(registers, subject, role)] : page;
}

/** Roles whose holders a `role:writer` group selector names (session/log-groups.mjs `logGroupPolicy`). */
const KEY_READER_ROLES = Object.freeze([/** @type {string | null} */ ('owner'), 'admin', 'writer']);
/**
 * Subjects that stand for an audience rather than a named account or device.
 * @param {string} subject
 */
export const audienceSubject = subject => subject === ANYONE || subject === SIGNED_IN || subject.startsWith('org:');

/**
 * The revocations that keep declared key groups (`keys:<group>`) in step with the page's grants
 * when an audience subject (`@anyone`, `@signed-in`, `org:<group>`) leaves writer on the page
 * (`role` its page role from now on, null: none). A `role:writer` or `role:admin` group names the
 * subjects holding that role on the page when its policy is written; an audience no longer
 * holding it must not keep reading the group, or opening a page to read (`@signed-in` from writer
 * to reader) would hand every signed-in visitor the key. Named accounts and devices are left to
 * the group's own policy (`groups.member`, `groups.declare`).
 * @param {Registers} regs
 * @param {string} subject
 * @param {string | null} role
 * @returns {AuthorityAssertion[]}
 */
export function keyReaderRevocations(regs, subject, role) {
  if (!regs || !audienceSubject(subject) || KEY_READER_ROLES.includes(role)) return [];
  return liveGrants(regs).filter(g => g.subject === subject && g.target.startsWith('keys:'))
    .map(g => ({ relation: /** @type {const} */ ('revoke_grant'), subject, role: g.role, target: g.target }))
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
 * @param {Registers} regs
 * @returns {'anyone' | 'signed-in' | 'none'}
 */
export function guestDecidersOf(regs) {
  const subjects = new Set(liveGrants(regs).filter(g => g.target === PAGE && g.role === DECIDER_ROLE).map(g => g.subject));
  return subjects.has(ANYONE) ? 'anyone' : subjects.has(SIGNED_IN) ? 'signed-in' : 'none';
}

/**
 * Let guests decide derivations (`anyone`, `signed-in`) or stop (`none`): defines `decider` once
 * (needs `govern`, an owner's device) and grants it on the page. No fact when the log already says so.
 * @param {LogApplicationSession} app
 * @param {'anyone' | 'signed-in' | 'none'} who
 */
export async function setGuestDeciders(app, who) {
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
 * @param {Registers} regs
 * @returns {string}
 */
export function ownerGrantOf(regs) {
  return strongestRole(grantsTo(regs, OWNERS_GROUP)) ?? 'owner';
}

/** @param {Registers} regs @param {string} accountId */
const inOwners = (regs, accountId) => [...(regs?.groupMembers?.values() ?? [])].some(m => m.group === OWNERS_GROUP && m.member === accountSubject(accountId));

/**
 * Put the owner's account in `grp:owners`, which then holds the owner grant (`owner` unless set otherwise).
 * @param {LogApplicationSession} app @param {string} accountId
 */
export async function addOwnerAccount(app, accountId) {
  await submitAssertions(app, ownerAccountAssertions(registersOf(app), accountId));
}

/**
 * What makes `accountId` an owner account: membership of `grp:owners`, and the group's grant if it has none.
 * @param {Registers} regs @param {string} accountId
 * @returns {AuthorityAssertion[]}
 */
function ownerAccountAssertions(regs, accountId, role = 'owner') {
  return [
    ...(inOwners(regs, accountId) ? [] : [{ relation: /** @type {const} */ ('group_member'), group: OWNERS_GROUP, member: accountSubject(accountId) }]),
    ...(grantsTo(regs, OWNERS_GROUP).length === 0 ? [{ relation: /** @type {const} */ ('grant'), subject: OWNERS_GROUP, role, target: PAGE }] : []),
  ];
}

/** The group naming the key Home joined the page with for the length of removing a device (session/log-home-removal.mjs): no device of anybody's. */
export const HOME_VISIT_GROUP = 'grp:home-visit';
/** Whether a member is Home, there for a moment. @param {LogApplicationSession} app @param {string} publicKey */
export const isHomeVisit = (app, publicKey) => {
  const subject = deviceSubjectOf(publicKey);
  return [...(registersOf(app)?.groupMembers.values() ?? [])].some(m => m.group === HOME_VISIT_GROUP && m.member === subject);
};

/**
 * Whether this device may do what is the creator device's alone: it is that device, or a device of the
 * creator's account that governs, once the creator device was removed.
 * @param {LogApplicationSession} app
 */
export function actsAsCreator(app) {
  const { creator, creatorAccountId } = app.genesis, regs = registersOf(app);
  if (app.id === creator) return true;
  return creatorAccountId !== undefined && regs?.revoked.has(creator) === true
    && regs.accounts.get(app.id) === creatorAccountId && app.can('govern');
}

/**
 * Set the owner grant: the role the owner's accounts (`grp:owners`) hold on the page, so every
 * device they sign in with. The creator's own owner grant moves only from the creator's device:
 * the creator device keeps `owner` (a grant of its own) and its account joins `grp:owners`.
 * @param {LogApplicationSession} app @param {string} role
 */
export async function setOwnerGrant(app, role) {
  const creatorAccount = app.genesis.creatorAccountId;
  if (creatorAccount !== undefined && role !== 'owner' && grantsTo(registersOf(app), accountSubject(creatorAccount)).includes('owner')) {
    if (!actsAsCreator(app)) {
      throw Object.assign(Error("Change the owner grant from the device that created this page: its account's owner grant is that device's."), { code: 'ADMISSION_GRANT_CREATOR' });
    }
    // One fact: the creator device keeps owning, its account joins the owner accounts at `role`
    const regs = registersOf(app);
    const device = deviceSubjectOf(app.publicKeyHex);
    await submitAssertions(app, [
      ...(grantsTo(regs, device).includes('owner') ? [] : [{ relation: /** @type {const} */ ('grant'), subject: device, role: 'owner', target: PAGE }]),
      ...ownerAccountAssertions(regs, creatorAccount, role),
      ...(grantsTo(regs, OWNERS_GROUP).length > 0 && !grantsTo(regs, OWNERS_GROUP).includes(role) ? [{ relation: /** @type {const} */ ('grant'), subject: OWNERS_GROUP, role, target: PAGE }] : []),
      ...grantsTo(regs, OWNERS_GROUP).filter(r => r !== role).map(r => ({ relation: /** @type {const} */ ('revoke_grant'), subject: OWNERS_GROUP, role: r, target: PAGE })),
      { relation: 'revoke_grant', subject: accountSubject(creatorAccount), role: 'owner', target: PAGE },
    ]);
    return;
  }
  if (grantsTo(registersOf(app), OWNERS_GROUP).length === 0 && role === 'owner') return;
  await setGrant(app, OWNERS_GROUP, role);
}

/**
 * Give the account behind an accepted invitation the invitation's role by name, where signing in
 * alone gives less (nothing at all on a page that follows a Home): the log gives it to the device
 * that accepted, and the person's other devices join as the account. A device of anybody who may
 * give that role does this once, so an invited administrator's own device does it as it accepts;
 * a device that lost the role since, or left, names nobody. `signInGives`: what signing in gives
 * people here, null where that ends next.
 * @param {LogApplicationSession} app
 * @param {{ readonly signInGives?: string | null }} [options]
 * @returns {Promise<string[]>} The accounts it named.
 */
export async function nameInvitedAccounts(app, { signInGives = signedInRoleOf(registersOf(app)) } = {}) {
  const regs = registersOf(app);
  if (!regs?.invites.size || !app.can('admit') || app.admissionMode === 'approval') return [];
  const rank = (/** @type {string} */ role) => ROLE_ORDER.indexOf(role), given = app.can('bind') ? ['admin', 'writer', 'reader'] : ['writer', 'reader'];
  const members = new Map(app.members().map(m => [m.principalHex, m.accountId]));
  /** @type {Map<string, string>} */
  const roles = new Map();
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
