// Shared origin validation and single-use request nonce primitives for Personal Home pop-up
// protocols (`session/home-link.ts` and `session/home-signin.ts`).

import { bytesToHex } from '../contract/codec.ts';

export const NONCE_RE = /^[0-9a-f]{32}$/u;

/**
 * Validate that `raw` is a secure `https:` origin (or loopback `http:`) with no embedded credentials.
 */
export function secureOrigin(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    return null;
  }
  return url.origin;
}

/** Generate a 128-bit single-use hex request nonce. */
export function randomNonce(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
}
