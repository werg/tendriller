// Home as every private page's keyring (docs/design/HOME_KEYRING.md).
//
// The owner's Personal Home publishes an inbox key (ML-KEM-768; its private half stays in Home's
// owner-only access group). Whoever administers a private page (the agent program that created it,
// or the owner's browser) links the page to Home without Home being open: it makes the page's Home
// keyring secret, seals it to the inbox key for the host to keep (`_tendril/log/home-seal`), and
// admits the keyring it derives (`keyring:home`, contract/keyring.mjs) as an owner of the page, so
// members seal it the page keys every epoch. A new device of the account later opens the page
// through Home: Home opens the seal, keeps the secret in its access group and hands it to the page
// (session/home-link.mjs). Home also manages the page's access as that keyring (session/log-home.mjs
// `homePages.*`: join requests, devices, invites that carry keys, central access) without the page
// being open. Paranoid (approval) pages have no keyrings.
import { admitKeyringAs, deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import { bytesToHex } from './log-primitives.mjs';
import { openKeyBytes, sealKeyBytes } from '../contract/key-envelope.mjs';
import { HOME_KEYRING_ROLE, HOME_KEYRING_SCOPE, homeInboxId, keyringIdentity } from '../contract/keyring.mjs';
import { confirmMemberKeys } from './log-member-keys.mjs';
import { delegateToHome, delegateToRoster } from './log-home-delegation.mjs';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {import('./log-primitives.mjs').LogPrincipalIdentity} LogPrincipalIdentity */
/** @typedef {import('./log-home-delegation.mjs').LogServiceApi} LogServiceApi */
/** @typedef {import('./log-home-delegation.mjs').DelegationOutcome} DelegationOutcome */
/** @typedef {{ readonly keyring: string, readonly inbox: string }} HomeSealRef A page's Home seal as the host names it: its keyring and the id of the inbox key it is sealed to. */
/** @typedef {HomeSealRef & { readonly box: import('../contract/key-envelope.mjs').KeyEnvelope }} HomeSeal */
/** @typedef {{ readonly stored: boolean, readonly seal: HomeSealRef | null }} HomeSealAnswer Whether the host took a replacement, and the seal it holds after the call. */
/** @typedef {{ (): Promise<HomeSealRef | null>, (replacement: HomeSeal & { readonly replaces: string | null }): Promise<HomeSealAnswer> }} HomeSealRoute Reads (no argument) or replaces the page's Home seal. */
/** @typedef {{ readonly logId?: string | null, readonly source: LogServiceApi }} FollowedLog A log whose list the page follows, and the page's route to it. */
/**
 * @typedef {object} HomeLinkOptions
 * @property {string | null} [homeInbox] Home's inbox key (hex), if it published one.
 * @property {HomeSealRoute} [seal]
 * @property {HomeSealRef | null} [sealHint] What the host's `log/page` said of the seal.
 * @property {FollowedLog | null} [home]
 * @property {FollowedLog | null} [roster]
 * @property {boolean} [expectAdmin] Wait for this device's administrator role instead of giving up.
 */
/**
 * @typedef {object} HomeLinkResult
 * @property {true} [linked]
 * @property {string[]} [removed] The keyrings retired.
 * @property {true} [pending]
 * @property {DelegationOutcome} [delegation]
 * @property {DelegationOutcome} [roster]
 */

export const HOME_SEAL_DOMAIN = 'tendriller/home-keyring/v1';
const WRAP_KEY = /^[0-9a-f]{2368}$/u;

const sealContext = (/** @type {string} */ logId, /** @type {string} */ keyringHex) => JSON.stringify([logId, keyringHex]);

/**
 * A keyring's log identity from its secret on this log; the caller wipes it.
 * @param {Uint8Array} secret @param {string} logId
 */
export async function homeKeyringIdentity(secret, logId) {
  return keyringIdentity(secret, logId);
}
const wipe = (/** @type {LogPrincipalIdentity} */ keyring) => { keyring.signingSeed.fill(0); keyring.wrapSecretKey.fill(0); };

/**
 * Home's keyring for a log that is being made, on it from its first entry, with the seal the host
 * keeps beside the log (null: Home has published no inbox key). It gets the page's keys in the
 * request that makes the log (`firstLockboxes`), which carries the seal too: Home opens the page
 * from its first moment.
 * @param {string | null | undefined} homeInbox @param {string} logId
 * @returns {Promise<(import('./log-member-keys.mjs').FirstKeyring & { readonly seal: HomeSeal }) | null>}
 */
export async function firstHomeKeyring(homeInbox, logId) {
  if (typeof homeInbox !== 'string' || !WRAP_KEY.test(homeInbox)) return null;
  const secret = crypto.getRandomValues(new Uint8Array(32));
  let identity;
  try {
    identity = await homeKeyringIdentity(secret, logId);
    const keyring = identity.publicKeyHex, wrapKey = bytesToHex(identity.wrapPublicKey);
    const [inbox, box] = await Promise.all([homeInboxId(homeInbox), sealKeyBytes(homeInbox, secret, HOME_SEAL_DOMAIN, sealContext(logId, keyring))]);
    return { keyring, wrapKey, seal: { keyring, inbox, box },
      assertions: [...admitKeyringAs(keyring, HOME_KEYRING_ROLE, HOME_KEYRING_SCOPE), { relation: 'member_wrap_key', principalHex: keyring, wrapKeyHex: wrapKey }] };
  } finally {
    secret.fill(0);
    if (identity) wipe(identity);
  }
}

/**
 * Link a private page to its owner's Home, if this device administers it and Home has an inbox
 * key. `seal` reads (no argument) and replaces (`{ keyring, inbox, box, replaces }`) the page's
 * Home seal at the host: the host stores it only while its seal still names `replaces` (the keyring
 * hex, or null for none), and answers `{ stored, seal }` with the seal it holds after the call.
 * `sealHint` is the host's `log/page` `homeSeal` (`{ keyring, inbox }` or null; undefined when the
 * host named none): when it names this Home's keyring and that keyring is the only one on the log,
 * linking costs no request.
 *
 * The host's seal decides the page's one Home keyring. Every administrator device converges on it:
 * it removes every other `keyring:home` member (each removal rotates the page keys), mints a new
 * keyring only when the seal names none, an earlier inbox (a replaced Home), a keyring the log
 * removed, or one another device sealed but never admitted, and adopts the winner when another
 * device's replacement got there first. A keyring sealed but not yet on the log is waited for
 * (`HOME_SEAL_ADMIT_GRACE_MS`), since its device admits it right after sealing. Calls on one
 * session run one at a time.
 *
 * The device links only while it holds the current key of every group it belongs to, so it seals
 * them to the keyring in the same step (a device that leaves at once leaves no keyring without keys).
 * Returns `{ linked: true, removed }` when it changed the log, `{ pending: true }` when it waits
 * (for its own keys, or for another device's keyring), else null.
 *
 * This is the one place a page is linked to Home. With `home` (`{ logId, source }`: Home's log id
 * and the page's route to Home's log, session/log-home-delegation.mjs) the page also follows Home's
 * list: it imports Home's delegation view and delegates to it (up to administrator), so Home's list
 * grants and takes back the people's roles on the page, checked by the page's own log. That part
 * needs no keyring, so a paranoid page follows Home too (its listed accounts skip approval). The
 * keyring stays: delegation grants roles, the keyring (and central access) carries the keys.
 * With `roster` (`{ logId, source }`: the team's roster log, server/src/team-roster.ts, and the
 * route to it) a team's page, or a team's Home itself, follows the team's roster the same way.
 * The result carries `delegation` (`delegateToHome`'s) and `roster` (`delegateToRoster`'s) when
 * those were given.
 * @param {LogApplicationSession} app @param {HomeLinkOptions} options
 * @returns {Promise<HomeLinkResult | null>}
 */
export function linkPageToHome(app, options) {
  // One at a time per session: open, `refreshRoles` and the retry loop each link
  const run = (linking.get(app) ?? Promise.resolve()).catch(() => {}).then(() => linkOnce(app, options));
  linking.set(app, run);
  void run.catch(() => {}).finally(() => { if (linking.get(app) === run) linking.delete(app); });
  return run;
}
/** @type {WeakMap<LogApplicationSession, Promise<HomeLinkResult | null>>} */
const linking = new WeakMap();

/**
 * @param {LogApplicationSession} app @param {HomeLinkOptions} options
 * @returns {Promise<HomeLinkResult | null>}
 */
async function linkOnce(app, { homeInbox, seal, sealHint, home = null, roster = null, expectAdmin = false }) {
  const delegation = home ? await delegateToHome(app, { homeLogId: home.logId, source: home.source }).catch(() => null) : null;
  const followsRoster = roster ? await delegateToRoster(app, { rosterLogId: roster.logId, source: roster.source }).catch(() => null) : null;
  const linked = await linkKeyring(app, { homeInbox, seal, sealHint, expectAdmin });
  const out = { ...(linked ?? {}), ...(delegation ? { delegation } : {}), ...(followsRoster ? { roster: followsRoster } : {}) };
  return Object.keys(out).length ? out : null;
}

/** How long a link waits for a keyring another device sealed to appear on the log before replacing it. */
export const HOME_SEAL_ADMIT_GRACE_MS = 30_000;
/**
 * The page's Home keyrings on the log (one, once linking settled).
 * @param {LogApplicationSession} app
 */
export const homeKeyrings = app => app.keyrings({ scope: HOME_KEYRING_SCOPE });
// Per session: the sealed keyring this device waits to see admitted, and since when
/** @type {WeakMap<LogApplicationSession, { readonly keyring: string, readonly sinceMs: number }>} */
const awaitedKeyring = new WeakMap();

/**
 * @param {LogApplicationSession} app @param {Pick<HomeLinkOptions, 'homeInbox' | 'seal' | 'sealHint' | 'expectAdmin'>} options
 * @returns {Promise<Pick<HomeLinkResult, 'linked' | 'removed' | 'pending'> | null>}
 */
async function linkKeyring(app, { homeInbox, seal, sealHint, expectAdmin = false }) {
  if (typeof homeInbox !== 'string' || !WRAP_KEY.test(homeInbox) || typeof seal !== 'function') return null;
  const groups = app.session.authority?.latest().registers.groups;
  if (!groups?.size || app.admissionMode === 'approval') return null;
  if (!app.can('admin')) return expectAdmin ? { pending: true } : null;
  const holding = [...groups].filter(([group]) => app.holdsGroup(group));
  if (!holding.length || app.status.awaitingKeys || holding.some(([group, g]) => app.session.getGroupKey(group, g.currentEpoch) === null)) return { pending: true };
  const inbox = await homeInboxId(homeInbox);
  const sealedMember = (/** @type {HomeSealRef | null | undefined} */ stored) => stored?.inbox === inbox ? homeKeyrings(app).find(m => m.principalHex === stored.keyring) : undefined;
  // The host's hint names this Home's keyring, and it is the only one: nothing to do
  if (sealHint && homeKeyrings(app).length === 1 && sealedMember(sealHint)) return null;
  let stored = await seal().catch(() => undefined);
  if (stored === undefined) return null; // offline: the next open links
  let synced = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    let sealed = sealedMember(stored);
    // A keyring another device sealed a moment ago: that device admits it right after sealing
    if (!sealed && !synced && stored?.inbox === inbox && !removedFromLog(app, stored.keyring)) {
      synced = true;
      await app.sync().catch(() => {});
      sealed = sealedMember(stored);
    }
    if (sealed) {
      awaitedKeyring.delete(app);
      const removed = await retireOtherKeyrings(app, sealed.principalHex);
      return removed.length ? { linked: true, removed } : null;
    }
    if (stored?.inbox === inbox && awaitingAdmission(app, stored.keyring)) return { pending: true };
    // None sealed, sealed to an earlier inbox, removed, or never admitted: replace it
    const answer = await replaceKeyring(app, { homeInbox, inbox, seal, replaces: stored?.keyring ?? null });
    if ('linked' in answer) return answer;
    stored = answer.seal; // another device's replacement got there first: adopt it
  }
  return { pending: true };
}

/** Whether the log removed this member (a keyring that was linked, then removed). */
const removedFromLog = (/** @type {LogApplicationSession} */ app, /** @type {string} */ principalHex) => app.session.authority?.latest().registers.revoked?.has(principalOfSubject(deviceSubjectOf(principalHex))) === true;

/**
 * Whether to keep waiting for a keyring the seal names to appear on the log.
 * @param {LogApplicationSession} app @param {string} keyring
 */
function awaitingAdmission(app, keyring) {
  if (removedFromLog(app, keyring)) return false;
  const seen = awaitedKeyring.get(app);
  if (!seen || seen.keyring !== keyring) {
    awaitedKeyring.set(app, { keyring, sinceMs: Date.now() });
    return true;
  }
  return Date.now() - seen.sinceMs < HOME_SEAL_ADMIT_GRACE_MS;
}

/**
 * Remove every Home keyring but `keep` (each removal rotates the page keys).
 * @param {LogApplicationSession} app @param {string} keep
 */
async function retireOtherKeyrings(app, keep) {
  const removed = [];
  for (const m of homeKeyrings(app)) {
    if (m.principalHex === keep) continue;
    await app.removeDevice(m.principalHex);
    removed.push(m.principalHex);
  }
  return removed;
}

/**
 * Mint a keyring and seal its secret to Home in place of `replaces`. When the host still held that
 * seal, admit the keyring and retire the others: `{ linked: true, removed }`. Else `{ seal }`: the
 * seal the host holds instead.
 * @param {LogApplicationSession} app
 * @param {{ homeInbox: string, inbox: string, seal: HomeSealRoute, replaces: string | null }} options
 * @returns {Promise<{ linked: true, removed: string[] } | { seal: HomeSealRef | null }>}
 */
async function replaceKeyring(app, { homeInbox, inbox, seal, replaces }) {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  let keyring;
  try {
    keyring = await homeKeyringIdentity(secret, app.logId);
    const box = await sealKeyBytes(homeInbox, secret, HOME_SEAL_DOMAIN, sealContext(app.logId, keyring.publicKeyHex));
    // The seal first: a keyring on the log is never left without a way for Home to reach it
    const answer = await seal({ keyring: keyring.publicKeyHex, inbox, box, replaces });
    if (!answer?.stored) return { seal: answer?.seal ?? null };
    // An owner, its wrap key in the same fact: members seal it every epoch's keys from now on
    await app.admitMember({ principalHex: keyring.publicKeyHex, role: HOME_KEYRING_ROLE, keyringScope: HOME_KEYRING_SCOPE, wrapKeyHex: bytesToHex(keyring.wrapPublicKey) });
    awaitedKeyring.delete(app);
    return { linked: true, removed: await retireOtherKeyrings(app, keyring.publicKeyHex) };
  } finally {
    secret.fill(0);
    if (keyring) wipe(keyring);
  }
}

/**
 * Home's side, acting as the page's present Home keyring (`app`): put a new one in its place, sealed
 * to Home's current inbox key, since somebody may know the old secret (a removed device, or the host).
 * On the log and with its keys before it is sealed: closed at any moment, Home still opens the page
 * with one of the two. Then Home opens the page as the new keyring and retires the old one
 * (`retireHomeKeyrings`). Answers the new secret (the caller zeroes it), or null when the host's seal
 * is for this inbox already or another device's replacement got there first: that seal names the keyring.
 * @param {LogApplicationSession} app
 * @param {{ homeInbox: string, seal: HomeSealRoute }} options
 * @returns {Promise<Uint8Array | null>}
 */
export async function renewHomeKeyring(app, { homeInbox, seal }) {
  const inbox = await homeInboxId(homeInbox), stored = await seal() ?? null;
  if (stored?.inbox === inbox) return null;
  const secret = crypto.getRandomValues(new Uint8Array(32)), keyring = await homeKeyringIdentity(secret, app.logId);
  let kept = false;
  try {
    const box = await sealKeyBytes(homeInbox, secret, HOME_SEAL_DOMAIN, sealContext(app.logId, keyring.publicKeyHex));
    await app.admitMember({ principalHex: keyring.publicKeyHex, role: HOME_KEYRING_ROLE, keyringScope: HOME_KEYRING_SCOPE, wrapKeyHex: bytesToHex(keyring.wrapPublicKey) });
    await confirmMemberKeys(app, keyring.publicKeyHex);
    kept = (await seal({ keyring: keyring.publicKeyHex, inbox, box, replaces: stored?.keyring ?? null })).stored;
    return kept ? secret : null;
  } finally {
    if (!kept) secret.fill(0);
    wipe(keyring);
  }
}
/** Remove every Home keyring of the page but the one `app` acts as. @param {LogApplicationSession} app */
export const retireHomeKeyrings = app => retireOtherKeyrings(app, app.publicKeyHex);
/**
 * A page's Home seal by Home's route to the account's pages (`homePageRoutes`), as `HomeSealRoute`.
 * @param {Pick<import('./log-home.mjs').HomePageRoutes, 'json'>} pages @param {string} pageId
 */
export const homeSealRoute = (pages, pageId) => /** @type {{ (): Promise<HomeSeal | null> } & HomeSealRoute} */ (/** @type {unknown} */ (async (/** @type {unknown} */ body) =>
  (body === undefined ? (await pages.json(pageId, 'home-seal')).seal : pages.json(pageId, 'home-seal', body, 'PUT'))));

/**
 * Home's side: open a page's Home seal with Home's inbox key pair and check it names the keyring
 * the secret derives on that log. Returns the secret (32 bytes; the caller zeroes it).
 * @param {{ logId: string, seal: HomeSeal | null | undefined, inbox: import('@chronolog/peer-session').WrapKeyPair }} options
 */
export async function openHomeSeal({ logId, seal, inbox }) {
  if (!seal || typeof seal.keyring !== 'string' || seal.inbox !== await homeInboxId(inbox.publicKey)) {
    throw Object.assign(Error('This page is not linked to your current Home.'), { code: 'HOME_SEAL_UNKNOWN' });
  }
  const secret = await openKeyBytes(inbox.privateKey, inbox.publicKey, seal.box, HOME_SEAL_DOMAIN, sealContext(logId, seal.keyring));
  const keyring = await homeKeyringIdentity(secret, logId);
  try {
    if (keyring.publicKeyHex !== seal.keyring) {
      secret.fill(0);
      throw Object.assign(Error("This page's Home link does not match its keyring."), { code: 'HOME_SEAL_INVALID' });
    }
  } finally { wipe(keyring); }
  return secret;
}
