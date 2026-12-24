// Invites that carry a private page's keys (docs/design/HOME_KEYRING.md, "Invites carry keys").
//
// An invite link's fragment holds the invite's 32-byte token (`#invite=<hex>`), which browsers never
// send to the host. A device that creates an invite on a private page, and holds the current key of
// every group it belongs to, also admits a reader keyring `keyring:invite:<inviteId>` whose keys derive
// from that token (HKDF under its own label, then the keyring chain of contract/keyring.mjs), and seals
// it the page keys in the same step. The invitee's device joins with the invite as before, derives the
// same keyring from the link and adopts the keys sealed to it: nobody else need be online. Later
// rotations seal to the keyring like to any member, until it is retired: when the invite is withdrawn,
// and by any administrator device that opens the page once the invite expired or was used up.
// Pages that ask for approval of each device have no such keyring: an invite's device waits there too.
import { bytesToHex } from './log-primitives.mjs';
import { keyringIdentity } from '../contract/keyring.mjs';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {import('./log-primitives.mjs').LogPrincipalIdentity} LogPrincipalIdentity */

/** The scope of an invite's keyring is `invite:<inviteId>` (`keyring:invite:<inviteId>` names it). */
export const INVITE_KEYRING_PREFIX = 'invite:';
const HEX64 = /^[0-9a-f]{64}$/u;
const hexBytes = (/** @type {string} */ hex) => Uint8Array.from(hex.match(/../gu) ?? [], byte => parseInt(byte, 16));

/**
 * The invite id a keyring's scope names (`invite:<inviteId>`), else null.
 * @param {unknown} scope
 */
export function inviteOfKeyring(scope) {
  if (typeof scope !== 'string' || !scope.startsWith(INVITE_KEYRING_PREFIX)) return null;
  const id = scope.slice(INVITE_KEYRING_PREFIX.length);
  return HEX64.test(id) ? id : null;
}

/**
 * The invite keyring's log identity, from the invite token and the page's log id; the caller wipes it.
 * @param {string} token
 * @param {string} logId
 * @returns {Promise<LogPrincipalIdentity>}
 */
export async function inviteKeyringIdentity(token, logId) {
  if (!HEX64.test(token ?? '') || !HEX64.test(logId ?? '')) throw Object.assign(Error('This invite link is not valid'), { code: 'ADMISSION_INVITE_MALFORMED' });
  const ikm = hexBytes(token);
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  ikm.fill(0);
  // Its own label: the token itself is the invite's signing seed
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: hexBytes(logId), info: new TextEncoder().encode('tendriller/invite-keyring/v1') }, key, 256));
  try { return keyringIdentity(secret, logId); } finally { secret.fill(0); }
}
const wipe = (/** @type {LogPrincipalIdentity} */ keyring) => { keyring.signingSeed.fill(0); keyring.wrapSecretKey.fill(0); };

/**
 * Whether this device holds the current key of every group it belongs to (and belongs to one).
 * @param {LogApplicationSession} app
 */
function holdsCurrentKeys(app) {
  const groups = app.session.authority?.latest().registers.groups;
  if (!groups?.size || app.status.awaitingKeys) return false;
  const holding = [...groups].filter(([group]) => app.holdsGroup(group));
  return holding.length > 0 && holding.every(([group, g]) => app.session.getGroupKey(group, g.currentEpoch) !== null);
}

/**
 * Let a new invite carry the page keys: admit its keyring (a reader, its wrap key in the same fact)
 * and seal it every epoch this device holds. Returns whether the invite carries keys: not on a
 * public page, a paranoid page, or from a device that may not admit or lacks keys.
 * @param {LogApplicationSession} app
 * @param {{ readonly token: string, readonly inviteId: string }} invite
 */
export async function attachInviteKeys(app, invite) {
  if (app.admissionMode === 'approval' || !app.can('admit') || !holdsCurrentKeys(app)) return false;
  const keyring = await inviteKeyringIdentity(invite.token, app.logId);
  try {
    await app.admitMember({ principalHex: keyring.publicKeyHex, role: 'reader', keyringScope: INVITE_KEYRING_PREFIX + invite.inviteId, wrapKeyHex: bytesToHex(keyring.wrapPublicKey) });
    return true;
  } finally { wipe(keyring); }
}

/**
 * As the invitee's device (a member now): adopt the keys sealed to the invite's keyring. Returns the keys gained.
 * @param {LogApplicationSession} app
 * @param {string} token
 */
export async function openWithInvite(app, token) {
  const keyring = await inviteKeyringIdentity(token, app.logId);
  try {
    if (!app.isMember() || !app.isMember(keyring.publicKeyHex)) return 0;
    return await app.unlockWith(keyring);
  } finally { wipe(keyring); }
}

/**
 * The keyring members of an invite (all invite keyrings when `inviteId` is null).
 * @param {LogApplicationSession} app
 * @param {string | null} [inviteId]
 */
export async function inviteKeyrings(app, inviteId = null) {
  return (await app.members()).filter(m => {
    const of = inviteOfKeyring(m.keyringScope);
    return of !== null && (inviteId === null || of === inviteId);
  });
}

// A warm reopen can run housekeeping alongside an explicit revocation. Each removal
// advances a group epoch, so read the remaining members only after the prior rotation.
/** @type {WeakMap<LogApplicationSession, Promise<string[]>>} */
const retirements = new WeakMap();

/**
 * As an administrator device: retire the keyrings of invites that were withdrawn, expired or used
 * up (each removal rotates the page keys). Returns the keyrings removed.
 * @param {LogApplicationSession} app
 * @param {{ readonly now?: number }} [options]
 */
export async function retireInviteKeyrings(app, { now = app.session.nowMs?.() ?? Date.now() } = {}) {
  return queueRetirement(app, null, now);
}

/**
 * @param {LogApplicationSession} app
 * @param {string} inviteId
 */
export function retireRevokedInvite(app, inviteId) {
  return queueRetirement(app, inviteId);
}

/**
 * Take a keyring back. Devices clear the same ones at the same time: one that another device took
 * back is gone all the same, and where another device's change came first this one is made again.
 * @param {LogApplicationSession} app @param {string} publicKey
 */
export async function takeKeyringBack(app, publicKey) {
  for (let tries = 3; ; tries--) {
    try { return await app.removeDevice(publicKey); }
    catch (error) {
      if (/** @type {{ code?: unknown } | null} */ (error)?.code !== 'AUTHORITY_MALFORMED') throw error;
      await app.sync();
      if (!app.keyrings().some(k => k.principalHex === publicKey)) return;
      if (tries === 1) throw error;
    }
  }
}

/** @param {LogApplicationSession} app @param {string | null} inviteId @param {number} [now] */
async function queueRetirement(app, inviteId, now) {
  /** @type {Promise<unknown>} */
  const prior = retirements.get(app) ?? Promise.resolve();
  const task = prior.catch(() => {}).then(() => removeKeyrings(app, inviteId, now));
  retirements.set(app, task);
  try { return await task; }
  finally { if (retirements.get(app) === task) retirements.delete(app); }
}

/**
 * @param {LogApplicationSession} app @param {string | null} inviteId @param {number} [now]
 * @returns {Promise<string[]>}
 */
async function removeKeyrings(app, inviteId, now = Date.now()) {
  if (inviteId === null && !app.can('admit')) return [];
  const invites = new Map(app.invites().map(i => [i.inviteId, i]));
  const removed = [];
  for (const m of await inviteKeyrings(app, inviteId)) {
    const invite = invites.get(inviteOfKeyring(m.keyringScope) ?? '');
    if (inviteId === null && invite && !invite.revoked && invite.expiresAtMs > now && invite.uses < invite.maxUses) continue;
    await takeKeyringBack(app, m.principalHex);
    removed.push(m.principalHex);
  }
  return removed;
}
