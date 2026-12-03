// Application-owned key handoffs use Chronolog's mandatory X-Wing HPKE suite.
// Purpose and recipient context are authenticated; no classical-only envelope is accepted.
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
export const KEY_ENVELOPE_ALGORITHM = 'X-Wing/HKDF-SHA256/AES-256-GCM';
const domainBytes = (domain, context) => {
  if (typeof domain !== 'string' || !domain || domain.length > 256 || typeof context !== 'string' || !context || context.length > 16384) throw new TypeError('Bounded key envelope purpose and context are required');
  return { info: encoder.encode(domain), aad: encoder.encode(JSON.stringify([domain, context])) };
};
const toBase64url = bytes => {
  let raw = '';
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
};
const fromBase64url = text => {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(text)) throw new TypeError('Invalid key envelope ciphertext');
  const bytes = Uint8Array.from(atob(text.replace(/-/gu, '+').replace(/_/gu, '/')), c => c.charCodeAt(0));
  if (toBase64url(bytes) !== text || bytes.length < 16) throw new TypeError('Invalid key envelope ciphertext');
  return bytes;
};
export async function sealKeyBytes(publicKey, bytes, domain, context) {
  if (typeof publicKey !== 'string' || !/^[0-9a-f]{2432}$/u.test(publicKey)) throw new TypeError('Expected an X-Wing public key');
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected plaintext bytes');
  const { hpkeSealBase, hexToBytes, bytesToHex } = await import('@chronolog/peer-session');
  const { info, aad } = domainBytes(domain, context);
  const plaintext = bytes.slice();
  try {
    const sealed = await hpkeSealBase(hexToBytes(publicKey), plaintext, info, aad);
    return { v: 1, alg: KEY_ENVELOPE_ALGORITHM, enc: bytesToHex(sealed.encapsulatedKey), ct: toBase64url(sealed.ciphertext) };
  } finally { plaintext.fill(0); }
}
export async function openKeyBytes(privateKey, publicKey, value, domain, context) {
  const envelope = typeof value === 'string' ? JSON.parse(value) : value;
  if (!(privateKey instanceof Uint8Array) || privateKey.length !== 32 || typeof publicKey !== 'string' || !/^[0-9a-f]{2432}$/u.test(publicKey) ||
      !envelope || typeof envelope !== 'object' || Object.keys(envelope).sort().join() !== 'alg,ct,enc,v' || envelope.v !== 1 ||
      envelope.alg !== KEY_ENVELOPE_ALGORITHM || typeof envelope.enc !== 'string' || !/^[0-9a-f]{2240}$/u.test(envelope.enc) ||
      typeof envelope.ct !== 'string' || envelope.ct.length > 2 * 1024 * 1024) throw new TypeError('Invalid X-Wing key envelope');
  const { hpkeOpenBase, hexToBytes } = await import('@chronolog/peer-session');
  const { info, aad } = domainBytes(domain, context);
  return hpkeOpenBase(privateKey, hexToBytes(publicKey), hexToBytes(envelope.enc), fromBase64url(envelope.ct), info, aad);
}
export async function sealKeyEnvelope(publicKey, payload, domain, context) {
  const plaintext = encoder.encode(JSON.stringify(payload));
  try { return await sealKeyBytes(publicKey, plaintext, domain, context); }
  finally { plaintext.fill(0); }
}
export async function openKeyEnvelope(privateKey, publicKey, value, domain, context) {
  const plaintext = await openKeyBytes(privateKey, publicKey, value, domain, context);
  try { return JSON.parse(decoder.decode(plaintext)); }
  finally { plaintext.fill(0); }
}
