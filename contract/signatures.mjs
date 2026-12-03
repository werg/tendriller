/**
 * Inert ML-DSA-65 primitive for the browser's system-notice verifier.
 * Keep the fixed FIPS context equal to Chronolog's signing profile. Importing the
 * browser kernel must not instantiate the application runtime or browser globals.
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

export const SIGNING_ALGORITHM = 'ML-DSA-65';
export const SIGNING_CONTEXT = 'chronolog/ML-DSA-65/v1';
export const SIGNING_PUBLIC_KEY_BYTES = 1952;
export const SIGNATURE_BYTES = 3309;
const context = () => new TextEncoder().encode(SIGNING_CONTEXT);
export const bytesToHex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
export function hexToBytes(hex) {
  if (typeof hex !== 'string' || !/^(?:[0-9a-f]{2})+$/u.test(hex)) throw new TypeError('Expected canonical lowercase hex');
  return Uint8Array.from(hex.match(/../gu), byte => parseInt(byte, 16));
}
function keyPair(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new TypeError('ML-DSA-65 seed must be 32 bytes');
  return ml_dsa65.keygen(seed);
}
export function signingPublicKey(seed) {
  const pair = keyPair(seed);
  try { return pair.publicKey.slice(); }
  finally { pair.secretKey.fill(0); }
}
export function signBytes(seed, message) {
  const pair = keyPair(seed);
  try { return ml_dsa65.sign(message, pair.secretKey, { context: context() }); }
  finally { pair.secretKey.fill(0); }
}
export function verifyBytes(publicKey, message, signature) {
  if (!(publicKey instanceof Uint8Array) || !(signature instanceof Uint8Array) ||
      publicKey.length !== SIGNING_PUBLIC_KEY_BYTES || signature.length !== SIGNATURE_BYTES) return false;
  try { return ml_dsa65.verify(signature, message, publicKey, { context: context() }); }
  catch { return false; }
}
