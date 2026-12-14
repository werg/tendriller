// What a page's owner extensions read from the log's authority (Chronolog's authority model,
// docs/AUTHORITY_MODEL.md): grants of roles on targets (`page`, `domain:<d>`, `keys:<g>`,
// `topic:<t>`) to subjects (`acct:<id>`, `pid:<principal>`, `keyring:<scope>`, `grp:<name>`,
// `org:<group>`, `@signed-in`, `@anyone`). Pure reads over the registers; writes go through the
// session's `grant` / `revokeGrant`.

import { ANYONE, PAGE, SIGNED_IN, accountSubject } from '@chronolog/peer-session';

export { ANYONE, PAGE, SIGNED_IN, accountSubject };

/** The standard roles from strongest to weakest (Chronolog's `STANDARD_ROLES`). */
const ROLE_ORDER = ['owner', 'admin', 'courier', 'writer', 'reader'];

/** The strongest of `roles` (standard ones from owner down, then defined ones by name), or null. */
export function strongestRole(roles) {
  const rank = r => { const i = ROLE_ORDER.indexOf(r); return i < 0 ? ROLE_ORDER.length : i; };
  return [...roles].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))[0] ?? null;
}

const live = (g, timeMs) => g.untilMs === undefined || g.untilMs > timeMs;

/** The registers this device folded (null before it holds the authority). */
export const registersOf = app => app?.session?.authority?.latest().registers ?? null;

/** Every grant in force (`{ subject, role, target, untilMs? }`). */
export function liveGrants(regs) {
  return regs ? [...regs.grants.values()].filter(g => live(g, regs.timeMs)) : [];
}

/** The roles `subject` holds on `target` by its own grants. */
export function grantsTo(regs, subject, target = PAGE) {
  return liveGrants(regs).filter(g => g.subject === subject && g.target === target).map(g => g.role).sort();
}

/** The role an account holds on the page by its grant (`acct:<id>`) or as an owner account (`grp:owners`), or null. */
export function accountRoleOf(regs, accountId) {
  return accountId ? accountRoles(regs).get(accountId) ?? null : null;
}

/** Accounts granted a role on the page (their own grant, or the owner grant as owner accounts), each with its strongest role. */
export function accountRoles(regs) {
  const out = new Map();
  const add = (account, role) => out.set(account, strongestRole([...(out.has(account) ? [out.get(account)] : []), role]));
  for (const g of liveGrants(regs)) if (g.target === PAGE && g.subject.startsWith('acct:')) add(g.subject.slice('acct:'.length), g.role);
  const owners = grantsTo(regs, OWNERS_GROUP);
  if (owners.length > 0) {
    for (const m of regs?.groupMembers?.values() ?? []) {
      if (m.group === OWNERS_GROUP && m.member.startsWith('acct:') && (m.untilMs === undefined || m.untilMs > regs.timeMs)) add(m.member.slice('acct:'.length), strongestRole(owners));
    }
  }
  return out;
}

/** The roles the page is open to anyone as (`@anyone` on the page). */
export const openRolesOf = regs => grantsTo(regs, ANYONE);
/** The role a signed-in account the page names no other way holds (`@signed-in` on the page), or null. */
export const signedInRoleOf = regs => strongestRole(grantsTo(regs, SIGNED_IN));
/** Organization group rules: the role each attested group (`org:<kind>:<id>`) holds on the page. */
export function orgGroupRolesOf(regs) {
  const out = new Map();
  for (const g of liveGrants(regs)) {
    if (g.target !== PAGE || !g.subject.startsWith('org:')) continue;
    const group = g.subject.slice('org:'.length);
    out.set(group, strongestRole([...(out.has(group) ? [out.get(group)] : []), g.role]));
  }
  return out;
}

/**
 * Who writes without joining (guest writes): `@signed-in` or `@anyone` holding `write` below the page
 * (a topic or a domain). `{ who, targets }`, or null when nobody does.
 */
export function guestWritesOf(regs) {
  const below = liveGrants(regs).filter(g => g.target !== PAGE && (g.subject === ANYONE || g.subject === SIGNED_IN) && g.role === 'writer');
  if (below.length === 0) return null;
  const who = below.some(g => g.subject === ANYONE) ? 'anyone' : 'signed-in';
  return { who, targets: [...new Set(below.filter(g => g.subject === (who === 'anyone' ? ANYONE : SIGNED_IN)).map(g => g.target))].sort() };
}

/**
 * Replace the page's grants of `subject` on `target` with `role` (null: none): grant first, then
 * revoke what else it held there, so the subject is never left between two roles with nothing.
 */
export async function setGrant(app, subject, role, target = PAGE) {
  const held = grantsTo(registersOf(app), subject, target);
  if (role !== null && !held.includes(role)) await app.grant({ subject, role, target });
  for (const r of held) if (r !== role) await app.revokeGrant({ subject, role: r, target });
}

/**
 * The role that lets guests decide derivations (their execution claims count for trusting
 * readers): `decide` on the page and nothing else. A guest's `writer` grant on a topic or domain
 * lets it write there, never decide; a page opts guests in by granting them this role on the page.
 */
export const DECIDER_ROLE = 'decider';

/** Which guests decide derivations: `anyone`, `signed-in` or `none` (members decide by their role). */
export function guestDecidersOf(regs) {
  const subjects = new Set(liveGrants(regs).filter(g => g.target === PAGE && g.role === DECIDER_ROLE).map(g => g.subject));
  return subjects.has(ANYONE) ? 'anyone' : subjects.has(SIGNED_IN) ? 'signed-in' : 'none';
}

/**
 * Let guests decide derivations (`anyone`, `signed-in`) or stop (`none`): defines `decider` once
 * (needs `govern`, an owner's device) and grants it on the page. No fact when the log already says so.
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

/** The role the owner's accounts hold (the owner grant): `grp:owners`'s on the page, else `owner` (the creator account's genesis grant). */
export function ownerGrantOf(regs) {
  return strongestRole(grantsTo(regs, OWNERS_GROUP)) ?? 'owner';
}

const inOwners = (regs, accountId) => [...(regs?.groupMembers?.values() ?? [])].some(m => m.group === OWNERS_GROUP && m.member === accountSubject(accountId));

/** Put the owner's account in `grp:owners`, which then holds the owner grant (`owner` unless set otherwise). */
export async function addOwnerAccount(app, accountId) {
  const regs = registersOf(app);
  if (!inOwners(regs, accountId)) await app.addGroupMember(OWNERS_GROUP, accountSubject(accountId));
  if (grantsTo(registersOf(app), OWNERS_GROUP).length === 0) await app.grant({ subject: OWNERS_GROUP, role: 'owner', target: PAGE });
}

/**
 * Set the owner grant: the role the owner's accounts (`grp:owners`) hold on the page, so every
 * device they sign in with. The creator's own owner grant moves only from the creator's device:
 * the creator device keeps `owner` (a grant of its own) and its account joins `grp:owners`.
 */
export async function setOwnerGrant(app, role) {
  const creatorAccount = app.genesis.creatorAccountId;
  const creatorGrant = creatorAccount !== undefined && grantsTo(registersOf(app), accountSubject(creatorAccount)).includes('owner');
  if (creatorGrant && role !== 'owner') {
    if (app.publicKeyHex !== app.genesis.creatorPublicKeyHex) {
      throw Object.assign(Error("Change the owner grant from the device that created this page: its account's owner grant is that device's."), { code: 'ADMISSION_GRANT_CREATOR' });
    }
    await app.grant({ subject: app.publicKeyHex, role: 'owner', target: PAGE });
    await addOwnerAccount(app, creatorAccount);
    await setGrant(app, OWNERS_GROUP, role);
    await app.revokeGrant({ subject: accountSubject(creatorAccount), role: 'owner', target: PAGE });
    return;
  }
  if (grantsTo(registersOf(app), OWNERS_GROUP).length === 0 && role === 'owner') return;
  await setGrant(app, OWNERS_GROUP, role);
}
