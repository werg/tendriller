/** Portable primitives for the service protocol, independent of the Chronolog runtime.
 * Fixed suites only: FIPS 204 ML-DSA-65 and X-Wing (ML-KEM-768 + X25519).
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';

export const SIGNING_PUBLIC_KEY_BYTES = 1952;
export const SIGNATURE_BYTES = 3309;
export const WRAP_PUBLIC_KEY_BYTES = 1216;
export const WRAP_ENCAPSULATED_KEY_BYTES = 1120;
export const WRAP_ALGORITHM = 'XWing-HKDF-SHA256-A256GCM';
// Package imports remain inert in browser-less tool/inspection contexts.
const encodeUtf8 = value => new TextEncoder().encode(value);
const decodeUtf8 = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const source = value => Uint8Array.from(value).buffer;
export const bytesToHex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
export function hexToBytes(hex) {
  if (typeof hex !== 'string' || !/^(?:[0-9a-f]{2})+$/u.test(hex)) throw new TypeError('Expected canonical lowercase hex');
  return Uint8Array.from(hex.match(/../gu), byte => parseInt(byte, 16));
}
export function base64url(bytes) {
  let value = '';
  for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}
export function unbase64url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new TypeError('Expected canonical base64url');
  const out = Uint8Array.from(atob(value.replace(/-/gu, '+').replace(/_/gu, '/')), char => char.charCodeAt(0));
  if (base64url(out) !== value) throw new TypeError('Expected canonical base64url');
  return out;
}
export function signingPublicKey(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new TypeError('ML-DSA-65 seed must be 32 bytes');
  const pair = ml_dsa65.keygen(seed);
  try { return Uint8Array.from(pair.publicKey); } finally { pair.secretKey.fill(0); }
}
function signingContext(context) {
  if (typeof context !== 'string' || !context) throw new TypeError('A signing context is required');
  const bytes = encodeUtf8(context);
  if (bytes.length > 255) throw new TypeError('Signing context exceeds 255 bytes');
  return bytes;
}
export function signBytes(seed, message, context) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new TypeError('ML-DSA-65 seed must be 32 bytes');
  const domain = signingContext(context);
  const pair = ml_dsa65.keygen(seed);
  try { return ml_dsa65.sign(message, pair.secretKey, { context: domain }); }
  finally { pair.secretKey.fill(0); }
}
export function verifyBytes(publicKey, message, signature, context) {
  if (!(publicKey instanceof Uint8Array) || !(signature instanceof Uint8Array) ||
      publicKey.length !== SIGNING_PUBLIC_KEY_BYTES || signature.length !== SIGNATURE_BYTES) return false;
  try { return ml_dsa65.verify(signature, message, publicKey, { context: signingContext(context) }); }
  catch { return false; }
}
export function generateWrapKeys(seed) {
  const pair = ml_kem768_x25519.keygen(seed);
  try { return { publicKey: bytesToHex(pair.publicKey), privateKey: Uint8Array.from(pair.secretKey) }; }
  finally { pair.secretKey.fill(0); }
}

/**
 * Application KEM-DEM construction: X-Wing's specified combiner supplies the shared secret;
 * HKDF-SHA256 uses SHA256(encapsulation || recipient public key) as salt and the complete
 * purpose/context as info. AES-256-GCM binds that same context as AAD. This is not a TLS suite
 * or an RFC 9180 HPKE wire format. Never accept a classical-only fallback.
 */
async function wrappingKey(sharedSecret, encapsulation, publicKey, aad, usage) {
  const saltInput = new Uint8Array(encapsulation.length + publicKey.length);
  saltInput.set(encapsulation); saltInput.set(publicKey, encapsulation.length);
  const salt = await crypto.subtle.digest('SHA-256', source(saltInput));
  const ikm = await crypto.subtle.importKey('raw', source(sharedSecret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: source(aad) }, ikm,
    { name: 'AES-GCM', length: 256 }, false, [usage]);
}
function contextBytes(context) {
  if (typeof context !== 'string' || !context || context.length > 8192) throw new TypeError('Invalid wrapping context');
  return encodeUtf8(`tendriller/xwing-wrap/v1\0${context}`);
}
export async function sealWrapBytes(publicKeyHex, bytes, context) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected wrapping bytes');
  const aad = contextBytes(context);
  const publicKey = hexToBytes(publicKeyHex);
  if (publicKey.length !== WRAP_PUBLIC_KEY_BYTES) throw new TypeError('X-Wing public key must be 1216 bytes');
  const { cipherText: encapsulation, sharedSecret } = ml_kem768_x25519.encapsulate(publicKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = Uint8Array.from(bytes);
  try {
    const key = await wrappingKey(sharedSecret, encapsulation, publicKey, aad, 'encrypt');
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: source(iv), additionalData: source(aad), tagLength: 128 }, key, source(plaintext)));
    return { v: 1, alg: WRAP_ALGORITHM, enc: bytesToHex(encapsulation), iv: base64url(iv), ct: base64url(ciphertext) };
  } finally { sharedSecret.fill(0); plaintext.fill(0); }
}
export async function openWrapBytes(privateKey, publicKeyHex, envelope, context) {
  if (!(privateKey instanceof Uint8Array) || privateKey.length !== 32) throw new TypeError('X-Wing seed must be 32 bytes');
  const aad = contextBytes(context);
  const env = typeof envelope === 'string' ? JSON.parse(envelope) : envelope;
  if (!env || env.v !== 1 || env.alg !== WRAP_ALGORITHM || typeof env.enc !== 'string' || env.enc.length !== WRAP_ENCAPSULATED_KEY_BYTES * 2 ||
      typeof env.iv !== 'string' || typeof env.ct !== 'string' || env.ct.length > 2 * 1024 * 1024 || Object.keys(env).sort().join() !== 'alg,ct,enc,iv,v') throw new TypeError('Invalid X-Wing envelope');
  const publicKey = hexToBytes(publicKeyHex), encapsulation = hexToBytes(env.enc), iv = unbase64url(env.iv), ciphertext = unbase64url(env.ct);
  if (publicKey.length !== WRAP_PUBLIC_KEY_BYTES || iv.length !== 12 || ciphertext.length < 16) throw new TypeError('Invalid X-Wing envelope');
  const pair = ml_kem768_x25519.keygen(privateKey);
  try { if (bytesToHex(pair.publicKey) !== publicKeyHex) throw new TypeError('X-Wing key pair mismatch'); }
  finally { pair.secretKey.fill(0); }
  const sharedSecret = ml_kem768_x25519.decapsulate(encapsulation, privateKey);
  let plaintext;
  try {
    const key = await wrappingKey(sharedSecret, encapsulation, publicKey, aad, 'decrypt');
    plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: source(iv), additionalData: source(aad), tagLength: 128 }, key, source(ciphertext)));
    return Uint8Array.from(plaintext);
  } finally { sharedSecret.fill(0); plaintext?.fill(0); }
}

export async function sealWrapPayload(publicKeyHex, payload, context) {
  const bytes = encodeUtf8(JSON.stringify(payload));
  try { return await sealWrapBytes(publicKeyHex, bytes, context); }
  finally { bytes.fill(0); }
}
export async function openWrapPayload(privateKey, publicKeyHex, envelope, context) {
  const bytes = await openWrapBytes(privateKey, publicKeyHex, envelope, context);
  try { return JSON.parse(decodeUtf8(bytes)); }
  finally { bytes.fill(0); }
}
