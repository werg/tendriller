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

import { bytesToHex, hexToBytes as decodeHex } from './codec.ts';

export const SIGNING_ALGORITHM = CHRONOLOG_ALGORITHM;
export const SIGNING_CONTEXT = CHRONOLOG_CONTEXT;
export const SIGNING_PUBLIC_KEY_BYTES = MLDSA65_PUBLIC_KEY_BYTES;
export const SIGNATURE_BYTES = MLDSA65_SIGNATURE_BYTES;
export { bytesToHex };

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  if (typeof hex !== 'string' || !/^(?:[0-9a-f]{2})+$/u.test(hex)) throw new TypeError('Expected canonical lowercase hex');
  return decodeHex(hex);
}

function checkSeed(seed: Uint8Array): void {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new TypeError('ML-DSA-65 seed must be 32 bytes');
}

export function signingPublicKey(seed: Uint8Array): Uint8Array {
  checkSeed(seed);
  return mldsa65PublicKeyFromSeedSync(seed);
}

/**
 * Hedged FIPS 204 signing (fresh randomness each time) under Chronolog's context.
 */
export function signBytes(seed: Uint8Array, message: Uint8Array): Uint8Array {
  checkSeed(seed);
  return signMLDSA65Sync(seed, message);
}

export async function verifyBytes(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  if (!(publicKey instanceof Uint8Array) || !(signature instanceof Uint8Array) ||
      publicKey.length !== SIGNING_PUBLIC_KEY_BYTES || signature.length !== SIGNATURE_BYTES) return false;
  try { return await verifyMLDSA65(publicKey, message, signature); }
  catch { return false; }
}
