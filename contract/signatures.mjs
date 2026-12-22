/**
 * ML-DSA-65 for system broadcasts: Chronolog's one implementation (`@chronolog/peer-session/signing`,
 * from the package every bundle here already loads, and its `mldsa65.wasm`), with Chronolog's fixed FIPS 204
 * context. The Worker installs the compiled module before first use (server/src/mldsa65.ts);
 * elsewhere Chronolog compiles its embedded copy on first use. The browser runtime loads this only
 * to verify a broadcast (runtime asset `broadcast-verify.mjs`).
 */
import {
  MLDSA65_PUBLIC_KEY_BYTES, MLDSA65_SIGNATURE_BYTES, SIGNING_ALGORITHM as CHRONOLOG_ALGORITHM, SIGNING_CONTEXT as CHRONOLOG_CONTEXT,
  mldsa65PublicKeyFromSeedSync, signMLDSA65Sync, verifyMLDSA65,
} from '@chronolog/peer-session/signing';

export const SIGNING_ALGORITHM = CHRONOLOG_ALGORITHM;
export const SIGNING_CONTEXT = CHRONOLOG_CONTEXT;
export const SIGNING_PUBLIC_KEY_BYTES = MLDSA65_PUBLIC_KEY_BYTES;
export const SIGNATURE_BYTES = MLDSA65_SIGNATURE_BYTES;
/** @param {Uint8Array} bytes */
export const bytesToHex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
/** @param {string} hex */
export function hexToBytes(hex) {
  if (typeof hex !== 'string' || !/^(?:[0-9a-f]{2})+$/u.test(hex)) throw new TypeError('Expected canonical lowercase hex');
  return Uint8Array.from(hex.match(/../gu) ?? [], byte => parseInt(byte, 16));
}
/** @param {Uint8Array} seed */
function checkSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new TypeError('ML-DSA-65 seed must be 32 bytes');
}
/** @param {Uint8Array} seed */
export function signingPublicKey(seed) {
  checkSeed(seed);
  return mldsa65PublicKeyFromSeedSync(seed);
}
/**
 * Hedged FIPS 204 signing (fresh randomness each time) under Chronolog's context.
 * @param {Uint8Array} seed @param {Uint8Array} message
 */
export function signBytes(seed, message) {
  checkSeed(seed);
  return signMLDSA65Sync(seed, message);
}
/** @param {Uint8Array} publicKey @param {Uint8Array} message @param {Uint8Array} signature */
export async function verifyBytes(publicKey, message, signature) {
  if (!(publicKey instanceof Uint8Array) || !(signature instanceof Uint8Array) ||
      publicKey.length !== SIGNING_PUBLIC_KEY_BYTES || signature.length !== SIGNATURE_BYTES) return false;
  try { return await verifyMLDSA65(publicKey, message, signature); }
  catch { return false; }
}
