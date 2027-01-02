// The people of a page: who is here, what they may do, and removing one of them: one implementation for
// "Remove" (a person's last device, or all of them), a departure (`admission.removeDeparted`) and Home.
//
// Removing a person is one fact on the page's log: it removes their devices, takes the roles and lists
// that name the account, and bans it. The page's devices and its host refuse a banned account,
// whatever sign-in or key it brings, until somebody who may do all it could lets it back in.
import { capable, principalOfSubject } from '@chronolog/peer-session';
import { deviceSubjectOf } from '@chronolog/peer-session/log-service';
import type { AuthorityAssertion } from '@chronolog/peer-session/log-service';
import type { LogApplicationSession } from './log-primitives.ts';
import { OWNERS_GROUP, PAGE, accountRoleOf, accountSubject, liveGrants, outranks, registersOf, replaceGrantAssertions, strongestRole, submitAssertions } from './log-grants.ts';
import { PERSON_ACCOUNT, homeListsAccount } from './log-home-delegation.ts';

const refused = (code: string, message: string): Error & { code: string } => Object.assign(Error(message), { code });
/** The account a key acts for, a removed key's too. */
const accountOf = (app: LogApplicationSession, publicKey: string): string | null =>
  registersOf(app)?.accounts.get(principalOfSubject(deviceSubjectOf(publicKey))) ?? null;
const memberships = (app: LogApplicationSession) => [...(registersOf(app)?.groupMembers.values() ?? [])];
const isRemoved = (app: LogApplicationSession, accountId: string): boolean => app.banned().has(accountSubject(accountId));

/** Whether this device may moderate the page (an owner's, unless a role of the page's own says otherwise). */
export const mayModerate = (app: LogApplicationSession): boolean => {
  const regs = registersOf(app);
  return regs !== null && capable(app.genesis, regs, app.id, 'moderate');
};

/**
 * Refuse to ban or change the role of whoever can do more on the page than this device: the account by what names it, and
 * every device of it by what the device holds.
 */
export function requireOutranks(app: LogApplicationSession, subject: string, doing = 'remove'): void {
  const regs = registersOf(app);
  if (regs === null) return;
  const accountId = subject.startsWith('acct:')
    ? subject.slice('acct:'.length)
    : subject.startsWith('account:')
      ? subject.slice('account:'.length)
      : null;
  const subjectId = accountId === null ? principalOfSubject(deviceSubjectOf(subject)) : null;
  const devices = app.members().filter(m => (accountId === null ? m.principalHex === subjectId : m.accountId === accountId));
  const me = deviceSubjectOf(app.publicKeyHex);
  const at = Date.now();
  if (![...(accountId === null ? [] : [accountSubject(accountId)]), ...devices.map(m => deviceSubjectOf(m.principalHex))].some(s => outranks(app.genesis, regs, s, me, at))) return;
  const owner = devices.some(m => m.role === 'owner') || accountRoleOf(regs, accountId) === 'owner';
  throw refused('OUTRANKED', owner ? `Only an owner can ${doing} an owner.` : `This person can do more on this page than you, so only an owner can ${doing} them.`);
}

/**
 * Whether removing `accountId` keeps it out: a person's account other than one's own (`self`; Home
 * acts on a page with a key of no account, and names it) and the page's creator's. An agent's or
 * hosted connection's access is its grant at the host.
 */
const keepsOut = (
  app: LogApplicationSession,
  accountId: string | null | undefined,
  self: string | null = accountOf(app, app.id),
): boolean => PERSON_ACCOUNT(accountId) && accountId !== self && accountId !== app.genesis?.creatorAccountId;

/**
 * Remove every device of an account, and keep the account out; the page keys rotate. One fact, so a
 * quorum's approvers endorse it whole.
 */
export async function removeAccount(
  app: LogApplicationSession,
  accountId: string,
  self?: string | null,
): Promise<void> {
  const devices = app.members().filter(m => m.accountId === accountId).map(m => m.principalHex);
  if (!keepsOut(app, accountId, self)) {
    for (const device of devices) await app.removeDevice(device);
    return;
  }
  const subject = accountSubject(accountId);
  requireOutranks(app, subject);
  const assertions: AuthorityAssertion[] = [
    ...(isRemoved(app, accountId) ? [] : [{ relation: 'ban' as const, subject, banned: true }]),
    ...devices.map(principalHex => ({ relation: 'revoke_device' as const, principalHex })),
    ...liveGrants(registersOf(app)).filter(g => g.subject === subject).map(g => ({ relation: 'revoke_grant' as const, subject, role: g.role, target: g.target })),
    ...memberships(app).filter(m => m.member === subject).map(m => ({ relation: 'group_member' as const, group: m.group, member: subject, remove: true })),
  ];
  if (!assertions.length) return;
  await submitAssertions(app, assertions);
  await app.sync().catch(() => {}); // Rotates the keys the removed devices held; else the next sync or write does
}

/**
 * Remove one device. The last one of somebody else's account removes the person (`removeAccount`).
 */
export async function removeDevice(
  app: LogApplicationSession,
  publicKey: string,
  self?: string | null,
): Promise<void> {
  const accountId = app.members().find(m => m.principalHex === publicKey)?.accountId;
  if (accountId && keepsOut(app, accountId, self) && !app.members().some(m => m.accountId === accountId && m.principalHex !== publicKey)) {
    return removeAccount(app, accountId, self);
  }
  try { await app.removeDevice(publicKey); } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'AUTHORITY_DEVICE_RETURNED') throw error;
    throw Object.assign(
      refused('AUTHORITY_DEVICE_RETURNED', 'That device came in with a recovery code after this one did, so this one cannot remove it. Use that device, or another person who manages access here.'),
      { cause: error },
    );
  }
}

/**
 * The other people of the page, whom `removePerson` takes off it until somebody lets them in again and `setPersonRole` gives a role, with what they call themselves and the strongest
 * role that they or a device of theirs has: by their account, or by their device if they came with an invitation that is joined without one. Neither this device's person nor the page's creator is one of them.
 */
export function otherPeople(app: LogApplicationSession, self?: string | null): { who: string; name: string; role: string }[] {
  const people = new Map<string, { name: string; role: string }>(), regs = registersOf(app);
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
 * Returns `{ unconfirmed }`: devices of theirs that have less for now (one that came by signing in alone does no more than write until somebody confirms it via `app.confirmDevice`).
 */
export async function setPersonRole(
  app: LogApplicationSession,
  who: string,
  role: string,
  self?: string | null,
): Promise<{ unconfirmed: number }> {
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

/** Remove somebody that `otherPeople` names. */
export const removePerson = (
  app: LogApplicationSession,
  who: string,
  self?: string | null,
): Promise<void> => (app.members().some(m => m.principalHex === who) ? removeDevice(app, who, self) : removeAccount(app, who, self));

/** The accounts kept out of the page. */
export const removedAccounts = (app: LogApplicationSession): string[] =>
  [...app.banned()].filter(subject => subject.startsWith('acct:')).map(subject => subject.slice('acct:'.length)).sort();

/** Whether only an owner can let the account back in: the page still makes it one, and this device is no owner's. */
export const needsOwner = (app: LogApplicationSession, accountId: string): boolean => {
  const regs = registersOf(app);
  return regs !== null && isRemoved(app, accountId) && accountRoleOf(regs, accountId) === 'owner' && !capable(app.genesis, regs, app.id, 'govern');
};

/**
 * Let a removed account back in, with `role` on the page by name (null, or an account Home's list gives
 * a role: only what else names it).
 */
export async function letBackIn(app: LogApplicationSession, accountId: string, role: string | null): Promise<void> {
  if (!isRemoved(app, accountId)) return;
  if (needsOwner(app, accountId)) {
    throw refused('LET_BACK_IN_NEEDS_OWNER', 'This person could do more on this page than you, so only an owner can let them back in. Ask one of them.');
  }
  const subject = accountSubject(accountId);
  await submitAssertions(app, [
    { relation: 'ban', subject, banned: false },
    ...(role !== null && !homeListsAccount(app, accountId) && accountRoleOf(registersOf(app), accountId) === null
      ? [{ relation: 'grant' as const, subject, role, target: PAGE }]
      : []),
  ]);
}

/** An approved device brings its account back, if it was removed. */
export async function letDeviceBackIn(app: LogApplicationSession, publicKey: string): Promise<void> {
  const accountId = accountOf(app, publicKey);
  if (accountId !== null) await letBackIn(app, accountId, null);
}
