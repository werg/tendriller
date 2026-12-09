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
import { bytesToHex, createLogIdentity } from '@chronolog/peer-session';
import { openKeyBytes, sealKeyBytes } from '../contract/key-envelope.mjs';
import { deriveKeyringSeeds } from '../contract/keyring.mjs';
import { delegateToHome, delegateToRoster } from './log-home-delegation.mjs';

export const HOME_KEYRING_ACCOUNT = 'keyring:home';
/** Home manages the page's access through its keyring: it is one of the page's owners. */
export const HOME_KEYRING_ROLE = 'owner';
export const HOME_SEAL_DOMAIN = 'tendriller/home-keyring/v1';
const WRAP_KEY = /^[0-9a-f]{2368}$/u;

/** The id of an inbox key: SHA-256 of its bytes, in hex. */
export async function homeInboxId(wrapKeyHex) {
  const bytes = Uint8Array.from(wrapKeyHex.match(/../gu), byte => parseInt(byte, 16));
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

const sealContext = (logId, keyringHex) => JSON.stringify([logId, keyringHex]);

/** A keyring's log identity from its secret on this log; the caller wipes it. */
export async function homeKeyringIdentity(secret, logId) {
  const { signingSeed, wrapSeed } = await deriveKeyringSeeds(secret, logId);
  try { return createLogIdentity({ signingSeed, wrapSeed, accountId: HOME_KEYRING_ACCOUNT }); } finally { signingSeed.fill(0); wrapSeed.fill(0); }
}
const wipe = keyring => { keyring.signingSeed.fill(0); keyring.wrapSecretKey.fill(0); };

/**
 * Link a private page to its owner's Home, if this device administers it and Home has an inbox
 * key. `seal` reads (no argument) and stores (`{ keyring, inbox, box }`) the page's Home seal at the
 * host. A keyring sealed to an earlier inbox (a replaced Home) is replaced, rotating the page keys.
 * The device links only while it holds the current key of every group it belongs to, so it seals
 * them to the keyring in the same step (a device that leaves at once leaves no keyring without keys).
 * Returns `{ linked: true }` when it linked, `{ pending: true }` when it waits for its own keys,
 * else null.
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
 */
export async function linkPageToHome(app, { homeInbox, seal, home = null, roster = null }) {
  const delegation = home ? await delegateToHome(app, { homeLogId: home.logId, source: home.source }).catch(() => null) : null;
  const followsRoster = roster ? await delegateToRoster(app, { rosterLogId: roster.logId, source: roster.source }).catch(() => null) : null;
  const linked = await linkKeyring(app, { homeInbox, seal });
  const out = { ...(linked ?? {}), ...(delegation ? { delegation } : {}), ...(followsRoster ? { roster: followsRoster } : {}) };
  return Object.keys(out).length ? out : null;
}

async function linkKeyring(app, { homeInbox, seal }) {
  if (typeof homeInbox !== 'string' || !WRAP_KEY.test(homeInbox) || typeof seal !== 'function') return null;
  const groups = app.session.authority?.latest().registers.groups;
  if (!groups?.size || !app.can('admin') || app.admissionMode === 'approval') return null;
  const holding = [...groups].filter(([group]) => app.holdsGroup(group));
  if (!holding.length || app.status.awaitingKeys || holding.some(([group, g]) => app.session.getGroupKey(group, g.currentEpoch) === null)) return { pending: true };
  const inbox = await homeInboxId(homeInbox);
  const current = app.members().filter(m => m.accountId === HOME_KEYRING_ACCOUNT);
  if (current.length) {
    const stored = await seal().catch(() => undefined);
    // Unknown (offline) or still sealed to this Home with Home's role: nothing to do
    if (stored === undefined || (stored && stored.inbox === inbox && current.some(m => m.principalHex === stored.keyring && m.role === HOME_KEYRING_ROLE))) return null;
  }
  const secret = crypto.getRandomValues(new Uint8Array(32));
  let keyring;
  try {
    keyring = await homeKeyringIdentity(secret, app.logId);
    const box = await sealKeyBytes(homeInbox, secret, HOME_SEAL_DOMAIN, sealContext(app.logId, keyring.publicKeyHex));
    // The seal first: a keyring on the log is never left without a way for Home to reach it
    await seal({ keyring: keyring.publicKeyHex, inbox, box });
    // An owner, its wrap key in the same fact: members seal it every epoch's keys from now on
    await app.admitMember({ principalHex: keyring.publicKeyHex, role: HOME_KEYRING_ROLE, accountId: HOME_KEYRING_ACCOUNT, wrapKeyHex: bytesToHex(keyring.wrapPublicKey) });
    for (const m of current) await app.removeMember(m.principalHex);
    return { linked: true };
  } finally {
    secret.fill(0);
    if (keyring) wipe(keyring);
  }
}

/**
 * Home's side: open a page's Home seal with Home's inbox key pair and check it names the keyring
 * the secret derives on that log. Returns the secret (32 bytes; the caller zeroes it).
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
