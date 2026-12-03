/**
 * Zero-plaintext-at-rest key wrapping for hosted MCP participants.
 *
 * Each OAuth grant owns an ML-KEM-768 wrapping keypair:
 * - `wrap_public_key` (2368-hex) is stored in D1 so the owner's browser can seal
 *   a page's revocable ML-DSA-65 signing seed at any later time.
 * - `wrap_private_key` (64-byte ML-KEM seed) is NEVER stored in D1 or DO SQLite; it travels only
 *   inside the OAuth access & refresh tokens (encrypted under the Worker's OAUTH_SIGNING_JWK
 *   secret) and is unwrapped strictly in RAM for the duration of an authenticated /mcp call.
 */
import { base64url } from './accounts/oauth-support';
import { HttpError } from './http';

import { createWrapKeyPair, MLKEM_SEED_BYTES, isSigningPublicKeyHex, mldsa65PublicKeyFromSeedSync } from '@chronolog/peer-session';
import { sealKeyEnvelope, openKeyEnvelope } from '../../contract/key-envelope.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[a-f0-9]*$/iu.test(hex)) {
    throw new HttpError(400, 'invalid_hex');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function unbase64url(encoded: string): Uint8Array {
  if (typeof encoded !== 'string' || !encoded || !/^[A-Za-z0-9_-]+$/u.test(encoded)) {
    throw new HttpError(400, 'invalid_encoding');
  }
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(padded);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function asBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/** Generate the sole OAuth-grant wrapping key: ML-KEM-768 with a compact private seed. */
export async function generateWrapKeyPair(): Promise<{ publicKeyHex: string; privateKeyBytes: Uint8Array }> {
  const pair = await createWrapKeyPair();
  return { publicKeyHex: pair.publicKey, privateKeyBytes: pair.privateKey };
}
export interface HostedKeyMaterial {
  /** 32-byte ML-DSA-65 seed, held only during the authenticated call. */
  signingSeedHex: string;
  /** Complete 1,952-byte ML-DSA-65 public key as lowercase hex. */
  signingPublicKey: string;
}
export function normalizeSigningSeedHex(hex: string): string {
  if (typeof hex !== 'string' || !/^[0-9a-f]{64}$/u.test(hex)) throw new HttpError(400, 'invalid_wrapped_keys');
  return hex;
}
function validateHostedKeyMaterial(material: HostedKeyMaterial): void {
  if (!material || typeof material !== 'object' || Object.keys(material).sort().join() !== 'signingPublicKey,signingSeedHex' ||
      !isSigningPublicKeyHex(material.signingPublicKey)) throw new HttpError(400, 'invalid_wrapped_keys');
  const seed = hexToBytes(normalizeSigningSeedHex(material.signingSeedHex));
  try {
    if (bytesToHex(mldsa65PublicKeyFromSeedSync(seed)) !== material.signingPublicKey) throw new HttpError(400, 'invalid_wrapped_keys');
  } finally { seed.fill(0); }
}
export async function sealHostedKeys(wrapPublicKeyHex: string, material: HostedKeyMaterial, aadContext: string): Promise<Uint8Array> {
  validateHostedKeyMaterial(material);
  return encoder.encode(JSON.stringify(await sealKeyEnvelope(wrapPublicKeyHex, material, 'tendriller-mcp-keys/v1', aadContext)));
}
export async function unsealHostedKeys(wrapPrivateKeyBytes: Uint8Array, wrapPublicKeyHex: string, sealedBytes: Uint8Array, aadContext: string): Promise<HostedKeyMaterial> {
  let parsed: HostedKeyMaterial;
  try { parsed = await openKeyEnvelope(wrapPrivateKeyBytes, wrapPublicKeyHex, decoder.decode(sealedBytes), 'tendriller-mcp-keys/v1', aadContext) as HostedKeyMaterial; }
  catch { throw new HttpError(403, 'mcp_key_unwrap_failed', 'The OAuth token could not unwrap this page’s hosted MCP keys.'); }
  validateHostedKeyMaterial(parsed);
  return parsed;
}

/**
 * Derive an AES-256-GCM key from the Worker's OAUTH_SIGNING_JWK secret so `wk` carried inside
 * OAuth tokens (and transient 120s auth codes) is opaque even if a client inspects JWT claims.
 */
async function tokenProtectionKey(secretMaterial: string): Promise<CryptoKey> {
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(`tendriller-oauth-wk-v1:${secretMaterial}`));
  return crypto.subtle.importKey('raw', hash, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function sealTokenWrapKey(secretMaterial: string, context: string, seed: Uint8Array): Promise<string> {
  if (seed.byteLength !== MLKEM_SEED_BYTES) throw new Error('Expected 64-byte ML-KEM-768 seed');
  const key = await tokenProtectionKey(secretMaterial);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = encoder.encode(`wk:${context}`);
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: asBuffer(iv), additionalData: asBuffer(aad) },
    key,
    asBuffer(seed),
  ));
  const combined = new Uint8Array(12 + ct.byteLength);
  combined.set(iv, 0);
  combined.set(ct, 12);
  return base64url(combined);
}

export async function unsealTokenWrapKey(secretMaterial: string, context: string, sealed: string): Promise<Uint8Array> {
  const combined = unbase64url(sealed);
  if (combined.byteLength <= 12) throw new HttpError(401, 'invalid_token');
  const key = await tokenProtectionKey(secretMaterial);
  const iv = combined.subarray(0, 12);
  const ct = combined.subarray(12);
  const aad = encoder.encode(`wk:${context}`);
  try {
    const plain = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: asBuffer(iv), additionalData: asBuffer(aad) },
      key,
      asBuffer(ct),
    ));
    if (plain.byteLength !== MLKEM_SEED_BYTES) { plain.fill(0); throw Error('bad length'); }
    return plain;
  } catch {
    throw new HttpError(401, 'invalid_token');
  }
}

async function hostedRequestKey(signingSeedHex: string, usage: ('encrypt' | 'decrypt')[]): Promise<CryptoKey> {
  const seed = await crypto.subtle.importKey('raw', asBuffer(hexToBytes(signingSeedHex.toLowerCase())), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: encoder.encode('tendriller-hosted-mcp-requests-v1') },
    seed, { name: 'AES-GCM', length: 256 }, false, usage);
}

/**
 * Seal the hosted participant's own signed-intent request records (operationId → proposal) under a key
 * derived from its wrapped signing seed. Only an authenticated call that unwraps that seed can reopen them,
 * so a retried operationId resolves to its original proposal without plaintext metadata at rest.
 */
export async function sealHostedRequests(signingSeedHex: string, context: string, bytes: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: asBuffer(iv), additionalData: asBuffer(encoder.encode('requests:' + context)) },
    await hostedRequestKey(signingSeedHex, ['encrypt']), asBuffer(bytes)));
  const out = new Uint8Array(12 + ct.byteLength); out.set(iv, 0); out.set(ct, 12);
  return out;
}

/** Null when the record was sealed by another (rotated) hosted identity or context. */
export async function unsealHostedRequests(signingSeedHex: string, context: string, sealed: Uint8Array): Promise<Uint8Array | null> {
  if (sealed.byteLength <= 12) return null;
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: asBuffer(sealed.subarray(0, 12)), additionalData: asBuffer(encoder.encode('requests:' + context)) },
      await hostedRequestKey(signingSeedHex, ['decrypt']), asBuffer(sealed.subarray(12))));
  } catch { return null; }
}
