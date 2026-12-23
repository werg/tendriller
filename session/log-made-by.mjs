// What a key let in or handed out on a page: the invitations it made that still work, the keyrings it
// set up, and the roles it gave to other accounts. Removing a device, or taking a recovery code back,
// leaves these standing (the log's registers do not say who made them), so they are read from the
// log's own entries, each signed by its author.
import { AUTHORITY_DOMAIN, cameInThrough, deviceSubjectOf, inviteIdOf, partToAssertion } from '@chronolog/peer-session';
import { PAGE, accountSubject, liveGrants, registersOf, submitAssertions } from './log-grants.mjs';
import { inviteOfKeyring, retireRevokedInvite } from './log-invite-keyring.mjs';
import { governed } from './log-governance.mjs';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} App */
/** @typedef {import('@chronolog/peer-session').SignedFact} SignedFact */
/** @typedef {{ readonly inviteId: string, readonly role: string, readonly expiresAtMs: number }} MadeInvite */
/** @typedef {{ readonly accountId: string, readonly role: string, readonly atMs: number }} MadeGrant */
/** @typedef {{ readonly publicKey: string, readonly scope: string }} MadeKeyring */
/** @typedef {{ readonly invites: MadeInvite[], readonly grants: MadeGrant[], readonly keyrings: MadeKeyring[] }} MadeBy */

const hexOf = (/** @type {Uint8Array} */ bytes) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/** The page's authority entries, those behind the checkpoint this device started from included. @param {App} app @returns {Promise<Iterable<SignedFact>>} */
async function authorityFacts(app) {
  const view = app.session.authority, host = app.session.host;
  if (!view) return [];
  if (view.base === null || view.history !== null) return [...(view.history?.values() ?? []), ...view.facts().values()];
  if (!host) return view.facts().values();
  /** @type {SignedFact[]} */
  const facts = [];
  for (let cursor = '', more = true; more;) {
    const page = await host.pullAfter(app.logId, AUTHORITY_DOMAIN, cursor);
    for (const entry of page.entries) if (entry.publicFact) facts.push(entry.publicFact);
    ({ more, next: cursor } = page);
  }
  return facts;
}

/**
 * What `keys` made on the page that still counts.
 * @param {App} app @param {readonly string[]} keys @returns {Promise<MadeBy>}
 */
export async function madeBy(app, keys) {
  const regs = registersOf(app), now = app.session.nowMs?.() ?? Date.now();
  /** @type {MadeBy} */
  const made = { invites: [], grants: [], keyrings: [] };
  if (!regs || keys.length === 0) return made;
  const live = new Map([...regs.invites].filter(([, i]) => !i.revoked && i.expiresAtMs > now && i.uses < i.maxUses));
  const own = new Set(keys.map(key => regs.accounts.get(key) ?? regs.keyringOwners.get(key)?.accountId));
  const grants = new Map(liveGrants(regs).filter(g => g.target === PAGE && g.subject.startsWith('acct:') && !own.has(g.subject.slice('acct:'.length))).map(g => [`${g.subject} ${g.role}`, g]));
  for (const m of app.keyrings()) if (keys.includes(m.keyringOwner?.principalHex ?? '') && inviteOfKeyring(m.keyringScope) === null) made.keyrings.push({ publicKey: m.principalHex, scope: m.keyringScope ?? '' });
  if (live.size === 0 && grants.size === 0) return made;
  /** The last entry that gave each role: a later one by somebody else stands on its own. @type {Map<string, { by: string, atMs: number }>} */
  const given = new Map();
  for (const fact of [...await authorityFacts(app)].sort((a, b) => (a.authorTime ?? 0) - (b.authorTime ?? 0))) {
    const by = hexOf(fact.author);
    for (const part of fact.parts) {
      const a = partToAssertion(part);
      if (a?.relation === 'grant') given.set(`${a.subject} ${a.role}`, { by, atMs: fact.authorTime ?? 0 });
      const invite = a?.relation === 'invite' && keys.includes(by) ? live.get(inviteIdOf(a.publicKeyHex)) : undefined;
      if (a?.relation === 'invite' && invite) made.invites.push({ inviteId: inviteIdOf(a.publicKeyHex), role: invite.role, expiresAtMs: invite.expiresAtMs });
    }
  }
  for (const [key, grant] of grants) {
    const from = given.get(key);
    if (from && keys.includes(from.by)) made.grants.push({ accountId: grant.subject.slice('acct:'.length), role: grant.role, atMs: from.atMs });
  }
  return made;
}

/**
 * Withdraw invitations, with the page keys their links carry; answers how many went (under a quorum the
 * others are asked and none has gone yet).
 * @param {App} app @param {readonly MadeInvite[]} invites
 */
export async function takeBackInvites(app, invites) {
  let gone = 0;
  for (const { inviteId } of invites) {
    if (!(await governed(app, () => app.revokeInvite(inviteId))).applied) continue;
    await retireRevokedInvite(app, inviteId);
    gone += 1;
  }
  return gone;
}

/**
 * What a recovery code let in, itself included, and what it and they gave to others: taking the code
 * back removes the devices, not the invitations and roles.
 * @param {App} app @param {string} keyring
 * @returns {Promise<{ readonly devices: string[], readonly invites: MadeInvite[], readonly grants: MadeGrant[] }>}
 */
export async function throughKeyring(app, keyring) {
  // `returned` names the keyring each device came back with
  const returned = registersOf(app)?.returned ?? new Map();
  const keys = new Set([keyring]);
  for (let size = 0; size !== keys.size;) { size = keys.size; for (const [device, via] of returned) if (keys.has(via.keyringHex)) keys.add(device); }
  const { invites, grants } = await madeBy(app, [...keys]);
  return { devices: [...keys].filter(key => key !== keyring && app.members().some(m => m.principalHex === key)), invites, grants };
}

/**
 * This person's devices that came in through one of these recovery codes, this device aside.
 * @param {App} app @param {readonly string[]} codes
 */
export function cameThroughCodes(app, codes) {
  const returned = registersOf(app)?.returned ?? new Map(), account = registersOf(app)?.accounts.get(app.publicKeyHex);
  const through = new Set(codes.flatMap(code => [...cameInThrough(returned, code)]));
  return app.members().filter(m => through.has(m.principalHex) && m.keyringScope === undefined && m.principalHex !== app.publicKeyHex && m.accountId !== undefined && m.accountId === account)
    .map(m => ({ publicKey: m.principalHex, label: m.displayName ?? '', atMs: returned.get(m.principalHex)?.atMs ?? null }));
}

/**
 * Take a recovery code back. What came in through it stays but for `without`: only this moment can
 * remove a device that came back with a code, no device from before it can later.
 * @param {App} app @param {string} code @param {readonly string[]} without
 */
export function takeBackCode(app, code, without) {
  if (without.length === 0) return governed(app, () => app.revokeKeyring(code));
  const keeps = [...cameInThrough(registersOf(app)?.returned ?? new Map(), code)].filter(key => !without.includes(key)).map(key => deviceSubjectOf(key).slice('pid:'.length)).sort();
  return governed(app, () => submitAssertions(app, [{ relation: /** @type {const} */ ('revoke_keyring'), principalHex: code, keeps }]));
}

/** Take back roles given to other accounts, all in one entry. @param {App} app @param {readonly Pick<MadeGrant, 'accountId' | 'role'>[]} grants */
export const takeBackGrants = (app, grants) => governed(app, () => submitAssertions(app, grants.map(({ accountId, role }) => ({ relation: /** @type {const} */ ('revoke_grant'), subject: accountSubject(accountId), role, target: PAGE }))));
