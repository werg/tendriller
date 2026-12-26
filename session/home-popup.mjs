// Shared origin validation and single-use request nonce primitives for Personal Home pop-up
// protocols (`session/home-link.mjs` and `session/home-signin.mjs`).

import { bytesToHex } from '../contract/codec.mjs';

export const NONCE_RE = /^[0-9a-f]{32}$/u;

/**
 * Validate that `raw` is a secure `https:` origin (or loopback `http:`) with no embedded credentials.
 * @param {string} raw
 * @returns {string | null}
 */
export function secureOrigin(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) return null;
  return url.origin;
}

/** Generate a 128-bit single-use hex request nonce. @returns {string} */
export function randomNonce() {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
}
