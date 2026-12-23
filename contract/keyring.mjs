// Keyrings: the keys one 32-byte secret derives on a page.
//
// A keyring is a reader-only account of a page log, admitted under the account id
// `keyring:<scope>` (session/log-admission.mjs), whose ML-DSA-65 signing seed and ML-KEM-768 wrap
// seed derive from one secret and the page's log id. An administrator admits it once and from then
// on every epoch key is sealed to its wrap key like to any member, so rotation needs no passkey
// prompt. A new device of the owner's account that can reproduce the secret rebuilds the keyring's
// keys, opens the epoch keys sealed to it and keeps copies sealed to itself (`admission.keyring.unlock`).
//
// Where the secret comes from (`scope`):
// - `account` (default): one passkey on the service origin; its broker (`/passkey/broker`, an
//   iframe) derives a separate secret per page with HKDF over the PRF output, the page origin and
//   the log id, so a page only ever receives its own secret;
// - `page`: a passkey whose RP ID is the page origin; the secret is its PRF output, evaluated at
//   SHA-256("tendriller/keyring/v1" ‖ logId);
// - `recovery`: a Home recovery code;
// - `home`: a Personal Home's link to a page (its secret kept in Home's access group).
import { deriveLogPrincipal } from '@chronolog/peer-session/log-service';
/** @typedef {'account' | 'page' | 'recovery' | 'home'} KeyringScope */

/** @param {Uint8Array} bytes */
const bytesToHex = bytes => { let out = ''; for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0'); return out; };
/** @param {string} hex */
const hexToBytes = hex => { const out = new Uint8Array(hex.length / 2); for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16); return out; };

export const KEYRING_SUBJECT = 'keyring';
/** @type {readonly KeyringScope[]} */
const KEYRING_SCOPES = Object.freeze(['account', 'page', 'recovery', 'home']);
export const KEYRING_LABEL = 'Passkey unlock';
/** The HKDF `info` every keyring derives under, salted with its log id. */
export const KEYRING_INFO = 'tendriller/keyring/v1';
const HEX32 = /^[0-9a-f]{64}$/u;
/** @param {string} code @param {string} [message] */
const failure = (code, message = code) => Object.assign(new Error(message), { code });

/**
 * A keyring's log identity on `logId` (ML-DSA-65 signing and ML-KEM-768 wrap keys): Chronolog's
 * `deriveLogPrincipal(secret, 'tendriller/keyring/v1', { salt: logId })`. The same secret on
 * another log yields unrelated keys. The caller zeroes `secret` and wipes the identity's
 * `signingSeed` and `wrapSecretKey` after use.
 * @param {Uint8Array} secret @param {string} logId
 */
export function keyringIdentity(secret, logId) {
  if (!(secret instanceof Uint8Array) || secret.byteLength < 32) throw failure('KEYRING_SECRET_INVALID', 'The passkey returned no usable secret.');
  if (!HEX32.test(logId ?? '')) throw failure('KEYRING_LOG_ID_INVALID');
  return deriveLogPrincipal(secret, KEYRING_INFO, { salt: hexToBytes(logId) });
}

/**
 * A scope name (`account` by default); throws `KEYRING_SCOPE_INVALID` for any other.
 * @param {unknown} [value]
 */
export function keyringScope(value) {
  const scope = /** @type {KeyringScope} */ (value ?? 'account');
  if (!KEYRING_SCOPES.includes(scope)) throw failure('KEYRING_SCOPE_INVALID', `Choose a passkey scope: ${KEYRING_SCOPES.join(' or ')}.`);
  return scope;
}

/**
 * A Home recovery enrollment's id: SHA-256 of the recovery keyring's public key. The page log
 * names the keyring (a member `keyring:recovery`); account and passkey copies of its secret are
 * kept under this id, so a new recovery code (a new keyring) leaves the old copies unusable.
 * @param {string} publicKeyHex
 */
export async function recoveryEnrollmentId(publicKeyHex) {
  if (typeof publicKeyHex !== 'string' || !/^[0-9a-f]+$/u.test(publicKeyHex) || publicKeyHex.length % 2) throw failure('KEYRING_PUBLIC_KEY_INVALID');
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', hexToBytes(publicKeyHex))));
}

/** The scope Home's keyring is admitted under (`keyring:home` names Home's keyrings on a page). */
export const HOME_KEYRING_SCOPE = 'home';
/** Home manages the page's access through its keyring: it is one of the page's owners. */
export const HOME_KEYRING_ROLE = 'owner';

/**
 * The id of the key Home takes what is sealed to it with (its inbox key): SHA-256 of its bytes, in hex.
 * @param {string} wrapKeyHex
 */
export async function homeInboxId(wrapKeyHex) {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', hexToBytes(wrapKeyHex))));
}
