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
import { bytesToHex, hexToBytes } from '@chronolog/peer-session';

export const KEYRING_SUBJECT = 'keyring';
const KEYRING_SCOPES = Object.freeze(['account', 'page', 'recovery', 'home']);
export const KEYRING_LABEL = 'Passkey unlock';
const HEX32 = /^[0-9a-f]{64}$/u;
const failure = (code, message = code) => Object.assign(new Error(message), { code });
const utf8 = value => new TextEncoder().encode(value);
async function hkdf(ikm, salt, info, length = 32) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8(info) }, key, length * 8));
}

/**
 * The raw seeds of a keyring's keys: an ML-DSA-65 signing seed and a 64-byte ML-KEM-768 seed, for
 * a page log identity (`createLogIdentity({ signingSeed, wrapSeed })`). The same secret on another
 * log yields unrelated keys. The caller zeroes both seeds after use.
 */
export async function deriveKeyringSeeds(secret, logId) {
  if (!(secret instanceof Uint8Array) || secret.byteLength < 32) throw failure('KEYRING_SECRET_INVALID', 'The passkey returned no usable secret.');
  if (!HEX32.test(logId ?? '')) throw failure('KEYRING_LOG_ID_INVALID');
  const seed = await hkdf(secret, hexToBytes(logId), 'tendriller/keyring/v1');
  try {
    return {
      signingSeed: await hkdf(seed, new Uint8Array(0), 'tendriller/keyring/v1/ML-DSA-65'),
      wrapSeed: await hkdf(seed, new Uint8Array(0), 'tendriller/keyring/v1/ML-KEM-768', 64),
    };
  } finally { seed.fill(0); }
}

export function keyringScope(value) {
  const scope = value ?? 'account';
  if (!KEYRING_SCOPES.includes(scope)) throw failure('KEYRING_SCOPE_INVALID', `Choose a passkey scope: ${KEYRING_SCOPES.join(' or ')}.`);
  return scope;
}

/**
 * A Home recovery enrollment's id: SHA-256 of the recovery keyring's public key. The page log
 * names the keyring (a member `keyring:recovery`); account and passkey copies of its secret are
 * kept under this id, so a new recovery code (a new keyring) leaves the old copies unusable.
 */
export async function recoveryEnrollmentId(publicKeyHex) {
  if (typeof publicKeyHex !== 'string' || !/^[0-9a-f]+$/u.test(publicKeyHex) || publicKeyHex.length % 2) throw failure('KEYRING_PUBLIC_KEY_INVALID');
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', hexToBytes(publicKeyHex))));
}
