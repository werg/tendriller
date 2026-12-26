// Canonical byte, hex, base64url, and WebCrypto HMAC helpers shared across contract/, server/,
// session/, runtime/, tools/, and @tendriller/kit. Zero runtime dependencies.

/**
 * Encode raw bytes to lowercase hexadecimal.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

/**
 * Decode an even-length hexadecimal string to bytes. Throws on invalid hex.
 * @param {string} hex
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/u.test(hex)) {
    throw new TypeError('Invalid hexadecimal string');
  }
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Encode raw bytes as unpadded base64url.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

/**
 * Decode a base64 or base64url string (padded or unpadded) to raw bytes.
 * @param {string} input
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function fromBase64Url(input) {
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Constant-time equality comparison for equal-length byte arrays.
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {boolean}
 */
export function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Compute HMAC-SHA256 using WebCrypto (works in browsers, Cloudflare Workers, and Node 24+).
 * @param {Uint8Array} keyBytes
 * @param {Uint8Array} messageBytes
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
export async function hmacSha256(keyBytes, messageBytes) {
  // `Uint8Array.from` of a text is a 0 for every letter: messages that differ would get the same code
  if (!ArrayBuffer.isView(keyBytes) || !ArrayBuffer.isView(messageBytes)) throw new TypeError('hmacSha256 takes bytes: encode a text first');
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(keyBytes), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, Uint8Array.from(messageBytes)));
}
