// Application-owned key handoffs use Chronolog's mandatory ML-KEM-768 HPKE suite.
// Purpose and recipient context are authenticated; no classical-only envelope is accepted.
/** @typedef {{ readonly v: 1, readonly alg: 'ML-KEM-768/HKDF-SHA256/AES-256-GCM', readonly enc: string, readonly ct: string }} KeyEnvelope */

/** @param {string} value */
const encode = value => new TextEncoder().encode(value);
/** @param {Uint8Array} bytes */
const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
export const KEY_ENVELOPE_ALGORITHM = 'ML-KEM-768/HKDF-SHA256/AES-256-GCM';
const MAX_CIPHERTEXT_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_PLAINTEXT_BYTES = Math.floor(MAX_CIPHERTEXT_TEXT_BYTES * 3 / 4) - 16;
const MAX_ENVELOPE_TEXT_BYTES = MAX_CIPHERTEXT_TEXT_BYTES + 4096;
/** @param {string} domain @param {string} context */
const domainBytes = (domain, context) => {
  if (typeof domain !== 'string' || !domain || domain.length > 256 || typeof context !== 'string' || !context || context.length > 16384) throw new TypeError('Bounded key envelope purpose and context are required');
  const info = encode(domain);
  if (info.length > 256 || encode(context).length > 16384) throw new TypeError('Bounded key envelope purpose and context are required');
  return { info, aad: encode(JSON.stringify([domain, context])) };
};
/** @param {Uint8Array} bytes */
const toBase64url = bytes => {
  let raw = '';
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
};
/** @param {string} text */
const fromBase64url = text => {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(text)) throw new TypeError('Invalid key envelope ciphertext');
  const bytes = Uint8Array.from(atob(text.replace(/-/gu, '+').replace(/_/gu, '/')), c => c.charCodeAt(0));
  if (toBase64url(bytes) !== text || bytes.length < 16) throw new TypeError('Invalid key envelope ciphertext');
  return bytes;
};
/** @param {string} publicKey @param {Uint8Array} bytes @param {string} domain @param {string} context @returns {Promise<KeyEnvelope>} */
export async function sealKeyBytes(publicKey, bytes, domain, context) {
  if (typeof publicKey !== 'string' || !/^[0-9a-f]{2368}$/u.test(publicKey)) throw new TypeError('Expected an ML-KEM-768 public key');
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_PLAINTEXT_BYTES) throw new TypeError('Expected bounded plaintext bytes');
  const { info, aad } = domainBytes(domain, context);
  const plaintext = bytes.slice();
  try {
    const { hpkeSealBase, hexToBytes, bytesToHex } = await import('@chronolog/peer-session');
    const sealed = await hpkeSealBase(hexToBytes(publicKey), plaintext, info, aad);
    return { v: 1, alg: KEY_ENVELOPE_ALGORITHM, enc: bytesToHex(sealed.encapsulatedKey), ct: toBase64url(sealed.ciphertext) };
  } finally { plaintext.fill(0); }
}
/**
 * Returns owned plaintext bytes. The caller must clear them when finished.
 * @param {Uint8Array} privateKey @param {string} publicKey @param {KeyEnvelope | string} value @param {string} domain @param {string} context
 * @returns {Promise<Uint8Array>}
 */
export async function openKeyBytes(privateKey, publicKey, value, domain, context) {
  if (typeof value === 'string' && value.length > MAX_ENVELOPE_TEXT_BYTES) throw new TypeError('Invalid ML-KEM-768 key envelope');
  /** @type {KeyEnvelope} */
  const envelope = typeof value === 'string' ? JSON.parse(value) : value;
  if (!(privateKey instanceof Uint8Array) || privateKey.length !== 64 || typeof publicKey !== 'string' || !/^[0-9a-f]{2368}$/u.test(publicKey) ||
      !envelope || typeof envelope !== 'object' || Array.isArray(envelope) || Object.keys(envelope).sort().join() !== 'alg,ct,enc,v' || envelope.v !== 1 ||
      envelope.alg !== KEY_ENVELOPE_ALGORITHM || typeof envelope.enc !== 'string' || !/^[0-9a-f]{2176}$/u.test(envelope.enc) ||
      typeof envelope.ct !== 'string' || envelope.ct.length > MAX_CIPHERTEXT_TEXT_BYTES) throw new TypeError('Invalid ML-KEM-768 key envelope');
  const { info, aad } = domainBytes(domain, context);
  const ciphertext = fromBase64url(envelope.ct), encapsulation = envelope.enc, seed = privateKey.slice();
  try {
    const { hpkeOpenBase, hexToBytes } = await import('@chronolog/peer-session');
    return await hpkeOpenBase(seed, hexToBytes(publicKey), hexToBytes(encapsulation), ciphertext, info, aad);
  } finally { seed.fill(0); }
}
/** @param {string} publicKey @param {unknown} payload @param {string} domain @param {string} context */
export async function sealKeyEnvelope(publicKey, payload, domain, context) {
  const serialized = JSON.stringify(payload);
  if (typeof serialized !== 'string') throw new TypeError('Expected a JSON payload');
  const plaintext = encode(serialized);
  try { return await sealKeyBytes(publicKey, plaintext, domain, context); }
  finally { plaintext.fill(0); }
}
/**
 * @param {Uint8Array} privateKey @param {string} publicKey @param {KeyEnvelope | string} value @param {string} domain @param {string} context
 * @returns {Promise<unknown>}
 */
export async function openKeyEnvelope(privateKey, publicKey, value, domain, context) {
  const plaintext = await openKeyBytes(privateKey, publicKey, value, domain, context);
  try { return JSON.parse(decode(plaintext)); }
  finally { plaintext.fill(0); }
}
