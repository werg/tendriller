// The people of a page: who is here, what they may do, and removing one of them: one implementation for
// "Remove" (a person's last device, or all of them), a departure (`admission.removeDeparted`) and Home.
//
// Removing a person is one fact on the page's log: it removes their devices, takes the roles and lists
// that name the account, and puts it in `grp:removed`. The host serves an account in that group
// nothing (server/src/removed-accounts.ts), whatever sign-in or key it brings, until an administrator
// lets it back in. Where the remover may ban (`moderate`: an owner), the same fact bans the account
// too, so every device of the page refuses it as well.
//
// From Chronolog 0.4 on the ban alone does all of this, for every administrator: then the group goes
// from here, with contract/removed-group.mjs and server/src/removed-accounts.ts.
import { authorityStateOf, capable, principalOfSubject, undominated } from '@chronolog/peer-session';
import { deviceSubjectOf } from '@chronolog/peer-session/log-service';
import { OWNERS_GROUP, PAGE, accountRoleOf, accountSubject, liveGrants, registersOf, replaceGrantAssertions, strongestRole, submitAssertions } from './log-grants.mjs';
import { PERSON_ACCOUNT, homeListsAccount } from './log-home-delegation.mjs';
import { REMOVED_GROUP } from '../contract/removed-group.mjs';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {import('@chronolog/peer-session/log-service').AuthorityAssertion} AuthorityAssertion */

const refused = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(Error(message), { code });
/** The account a key acts for, a removed key's too. */
const accountOf = (/** @type {LogApplicationSession} */ app, /** @type {string} */ publicKey) =>
  registersOf(app)?.accounts.get(principalOfSubject(deviceSubjectOf(publicKey))) ?? null;
const banOf = (/** @type {string} */ accountId) => `acct:${accountId}`;
const memberships = (/** @type {LogApplicationSession} */ app) => [...(registersOf(app)?.groupMembers.values() ?? [])];
const isRemoved = (/** @type {LogApplicationSession} */ app, /** @type {string} */ accountId) =>
  memberships(app).some(m => m.group === REMOVED_GROUP && m.member === accountSubject(accountId));

/** Whether this device may ban on the page. @param {LogApplicationSession} app */
export const mayBan = app => { const regs = registersOf(app); return regs !== null && capable(app.genesis, regs, app.id, 'moderate'); };

/**
 * Refuse to ban or change the role of whoever can do more on the page than this device: the account by what names it, and
 * every device of it by what the device holds.
 * @param {LogApplicationSession} app @param {string} subject A key (hex) or `account:<id>` @param {string} [doing] What is refused, in words that `them` can follow
 */
export function requireOutranks(app, subject, doing = 'remove') {
  const regs = registersOf(app);
  if (regs === null) return;
  const accountId = subject.startsWith('acct:') ? subject.slice('acct:'.length) : subject.startsWith('account:') ? subject.slice('account:'.length) : null;
  const subjectId = accountId === null ? principalOfSubject(deviceSubjectOf(subject)) : null;
  const devices = app.members().filter(m => (accountId === null ? m.principalHex === subjectId : m.accountId === accountId));
  const state = authorityStateOf(app.genesis, regs), me = deviceSubjectOf(app.publicKeyHex), at = Date.now();
  if (![...(accountId === null ? [] : [accountSubject(accountId)]), ...devices.map(m => deviceSubjectOf(m.principalHex))].some(s => undominated(state, me, s, at) !== null)) return;
  const owner = devices.some(m => m.role === 'owner') || accountRoleOf(regs, accountId) === 'owner';
  throw refused('OUTRANKED', owner ? `Only an owner can ${doing} an owner.` : `This person can do more on this page than you, so only an owner can ${doing} them.`);
}

/**
 * Whether removing `accountId` keeps it out: a person's account other than one's own (`self`; Home
 * acts on a page with a key of no account, and names it) and the page's creator's. An agent's or
 * hosted connection's access is its grant at the host.
 * @param {LogApplicationSession} app @param {string | null | undefined} accountId @param {string | null} [self]
 */
const keepsOut = (app, accountId, self = accountOf(app, app.id)) =>
  PERSON_ACCOUNT(accountId) && accountId !== self && accountId !== app.genesis?.creatorAccountId;

/**
 * Remove every device of an account, and keep the account out; the page keys rotate. One fact, so a
 * quorum's approvers endorse it whole.
 * @param {LogApplicationSession} app @param {string} accountId @param {string | null} [self]
 */
export async function removeAccount(app, accountId, self = undefined) {
  const devices = app.members().filter(m => m.accountId === accountId).map(m => m.principalHex);
  if (!keepsOut(app, accountId, self)) {
    for (const device of devices) await app.removeDevice(device);
    return;
  }
  const subject = accountSubject(accountId);
  const bans = mayBan(app);
  if (bans) requireOutranks(app, banOf(accountId));
  // Home's list (or the team's roster) gives the role on its own: only a ban outweighs it
  else if (homeListsAccount(app, accountId)) {
    throw refused('REMOVE_IN_HOME', 'This person has access through the list of the Home this page follows. Remove them there, or ask an owner of the page.');
  }
  /** @type {AuthorityAssertion[]} */
  const assertions = [
    ...(isRemoved(app, accountId) ? [] : [{ relation: /** @type {const} */ ('group_member'), group: REMOVED_GROUP, member: subject }]),
    ...(bans && !app.banned().has(banOf(accountId)) ? [{ relation: /** @type {const} */ ('ban'), subject: banOf(accountId), banned: true }] : []),
    ...devices.map(principalHex => ({ relation: /** @type {const} */ ('revoke_device'), principalHex })),
    ...liveGrants(registersOf(app)).filter(g => g.subject === subject).map(g => ({ relation: /** @type {const} */ ('revoke_grant'), subject, role: g.role, target: g.target })),
    ...memberships(app).filter(m => m.member === subject && m.group !== REMOVED_GROUP).map(m => ({ relation: /** @type {const} */ ('group_member'), group: m.group, member: subject, remove: true })),
  ];
  if (!assertions.length) return;
  await submitAssertions(app, assertions);
  await app.sync().catch(() => {}); // Rotates the keys the removed devices held; else the next sync or write does
}

/**
 * Remove one device. The last one of somebody else's account removes the person (`removeAccount`).
 * @param {LogApplicationSession} app @param {string} publicKey @param {string | null} [self]
 * @param {readonly string[]} [_views] Kept for caller compatibility; Chronolog 0.4.0 has no exported view signers.
 */
export async function removeDevice(app, publicKey, self = undefined, _views = []) {
  const accountId = app.members().find(m => m.principalHex === publicKey)?.accountId;
  if (accountId && keepsOut(app, accountId, self) && !app.members().some(m => m.accountId === accountId && m.principalHex !== publicKey)) return removeAccount(app, accountId, self);
  try { await app.removeDevice(publicKey); } catch (error) {
    if (/** @type {{ code?: unknown } | null} */ (error)?.code !== 'AUTHORITY_DEVICE_RETURNED') throw error;
    throw Object.assign(refused('AUTHORITY_DEVICE_RETURNED', 'That device came in with a recovery code after this one did, so this one cannot remove it. Use that device, or another person who manages access here.'), { cause: error });
  }
}

/**
 * The other people of the page, whom `removePerson` takes off it until somebody lets them in again and `setPersonRole` gives a role, with what they call themselves and the strongest
 * role that they or a device of theirs has: by their account, or by their device if they came with an invitation that is joined without one. Neither this device's person nor the page's creator is one of them.
 * @param {LogApplicationSession} app @param {string | null} [self] @returns {{ who: string, name: string, role: string }[]}
 */
export function otherPeople(app, self = undefined) {
  /** @type {Map<string, { name: string, role: string }>} */
  const people = new Map(), regs = registersOf(app);
  for (const { accountId, displayName, keyringScope, principalHex, role } of app.members()) {
    if (keyringScope !== undefined || principalHex === app.id || (accountId && !keepsOut(app, accountId, self))) continue;
    const who = accountId || principalHex, had = people.get(who);
    people.set(who, { name: had?.name || displayName || '', role: strongestRole([had?.role ?? 'reader', role ?? 'reader', accountRoleOf(regs, accountId) ?? 'reader']) ?? 'reader' });
  }
  return [...people].map(([who, is]) => ({ who, ...is }));
}

/**
 * Give somebody that `otherPeople` names a role on the page, in one fact: by their account, and what their devices held by themselves goes, such as the role of the invitation that they came with.
 * Refused where something else gives them their role, since it would stay theirs.
 * @param {LogApplicationSession} app @param {string} who @param {string} role @param {string | null} [self]
 * @returns {Promise<{ unconfirmed: number }>} Devices of theirs that have less for now: one that came by signing in alone does no more than write until somebody confirms it (`app.confirmDevice`)
 */
export async function setPersonRole(app, who, role, self = undefined) {
  if (!otherPeople(app, self).some(p => p.who === who)) throw refused('PERSON_NOT_HERE', 'This person is not here any more, or it is you.');
  const theirs = () => app.members().filter(m => m.principalHex === who || m.accountId === who);
  const devices = theirs().map(m => deviceSubjectOf(m.principalHex)), subject = devices.includes(deviceSubjectOf(who)) ? deviceSubjectOf(who) : accountSubject(who);
  if (homeListsAccount(app, who)) throw refused('ROLE_IN_HOME', 'This person has their role through the list of the Home this page follows. Change it there.');
  if (memberships(app).some(m => m.member === subject && m.group === OWNERS_GROUP)) throw refused('ROLE_OF_OWNER', 'This person owns the page. What owners may do is changed for all of them together.');
  requireOutranks(app, subject === accountSubject(who) ? subject : who, 'change the role of');
  const regs = registersOf(app);
  await submitAssertions(app, [...replaceGrantAssertions(regs, subject, role), ...devices.filter(d => d !== subject).flatMap(d => replaceGrantAssertions(regs, d, null))]);
  if (theirs().some(m => m.role !== null && m.role !== role && strongestRole([m.role, role]) === m.role)) {
    throw refused('ROLE_ELSEWHERE', 'They have this role now, but still may do more here through a group or an organization that this page names.');
  }
  return { unconfirmed: theirs().filter(m => m.role !== role && registersOf(app)?.settledJoins.get(m.principalHex) === false).length };
}

/** Remove somebody that `otherPeople` names. @param {LogApplicationSession} app @param {string} who @param {string | null} [self] */
export const removePerson = (app, who, self = undefined) => (app.members().some(m => m.principalHex === who) ? removeDevice(app, who, self) : removeAccount(app, who, self));

/** The accounts kept out of the page. @param {LogApplicationSession} app @returns {string[]} */
export const removedAccounts = app => memberships(app).filter(m => m.group === REMOVED_GROUP && m.member.startsWith('acct:')).map(m => m.member.slice('acct:'.length)).sort();

/** Whether only an owner can let the account back in: it is banned, and this device may not lift that. @param {LogApplicationSession} app @param {string} accountId */
export const needsOwner = (app, accountId) => app.banned().has(banOf(accountId)) && !mayBan(app);

/**
 * Let a removed account back in, with `role` on the page by name (null, or an account Home's list gives
 * a role: only what else names it).
 * @param {LogApplicationSession} app @param {string} accountId @param {string | null} role
 */
export async function letBackIn(app, accountId, role) {
  if (!isRemoved(app, accountId)) return;
  if (needsOwner(app, accountId)) throw refused('LET_BACK_IN_NEEDS_OWNER', 'An owner removed this person, so only an owner of this page can let them back in. Ask one of them.');
  const subject = accountSubject(accountId);
  await submitAssertions(app, [
    { relation: 'group_member', group: REMOVED_GROUP, member: subject, remove: true },
    ...(app.banned().has(banOf(accountId)) ? [{ relation: /** @type {const} */ ('ban'), subject: banOf(accountId), banned: false }] : []),
    ...(role !== null && !homeListsAccount(app, accountId) && accountRoleOf(registersOf(app), accountId) === null ? [{ relation: /** @type {const} */ ('grant'), subject, role, target: PAGE }] : []),
  ]);
}

/** An approved device brings its account back, if it was removed. @param {LogApplicationSession} app @param {string} publicKey */
export async function letDeviceBackIn(app, publicKey) {
  const accountId = accountOf(app, publicKey);
  if (accountId !== null) await letBackIn(app, accountId, null);
}
