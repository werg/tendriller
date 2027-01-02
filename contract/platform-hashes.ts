// The hashes of the platform inventory (platform-manifest.ts) in the spellings that browsers' integrity
// formats use (waict.ts, webcat.ts). Nothing here hashes a served file again: the inventory is the one list.
import { base64ToBytes, bytesToBase64, hexToBytes, toBase64Url } from './codec.ts';
import { platformDigest } from './platform-manifest.ts';

/** Padded standard base64 of a lowercase hex SHA-256. */
export const hexToBase64 = (hex: string): string => bytesToBase64(hexToBytes(hex));

/** Unpadded base64url of a lowercase hex SHA-256. */
export const hexToBase64Url = (hex: string): string => toBase64Url(hexToBytes(hex));

/** Code units, as RFC 8785 and `Object.keys().sort()` order them: the same on every machine. */
export const sortedRecord = <T>(entries: Iterable<readonly [string, T]>): Record<string, T> =>
  Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

// "\0asm" and version 1, as base64 starts a module that a script carries in its text
const EMBEDDED_WASM = /AGFzbQEAAA[A-D][A-Za-z0-9+/]*={0,2}/gu;

/**
 * Hex SHA-256 of each WebAssembly module that a script carries as base64. Such a module is no file of its
 * own, so the inventory covers it only through its script, but a browser asks for its hash by itself.
 */
export function embeddedWasmDigests(code: string): string[] {
  const found = new Set<string>();
  for (const [text] of code.matchAll(EMBEDDED_WASM)) {
    const bare = text.replace(/=+$/u, '');
    if (bare.length % 4 === 1) continue;
    found.add(platformDigest(base64ToBytes(bare.padEnd(Math.ceil(bare.length / 4) * 4, '='))));
  }
  return [...found].sort();
}
