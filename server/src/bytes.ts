/**
 * Byte and hex helpers.
 */
import { decodeCasNode, hashCasNode } from '@chronolog/peer-session/kernel';

/** Detached copy of a SQLite BLOB or caller-owned byte view. */
export function asBytes(value: ArrayBuffer | Uint8Array): Uint8Array {
  return value instanceof Uint8Array ? value.slice() : new Uint8Array(value).slice();
}

/** Exact `ArrayBuffer` for a SQLite BLOB binding. */
export function blob(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

export const isHex32 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** Lowercase even-length hex to bytes, or null. */
export function parseHexBytes(value: unknown, maxBytes: number): Uint8Array | null {
  if (typeof value !== 'string' || value.length > maxBytes * 2 || !/^(?:[0-9a-f]{2})*$/u.test(value)) return null;
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * The links of a canonical CAS node whose encoding hashes to `hash`, or null when the bytes are
 * not that node (a different hash, or not a node encoding). The shared image store checks every
 * node it takes with this (shared-content.ts).
 */
export function casNodeLinks(hash: string, bytes: Uint8Array): readonly string[] | null {
  if (!isHex32(hash) || hashCasNode(bytes) !== hash) return null;
  try { return decodeCasNode(bytes).links; } catch { return null; }
}
