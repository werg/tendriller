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

/**
 * The links of a canonical CAS node whose encoding hashes to `hash`, or null when the bytes are
 * not that node (a different hash, or not a node encoding). The shared image store checks every
 * node it takes with this (shared-content.ts).
 */
export function casNodeLinks(hash: string, bytes: Uint8Array): readonly string[] | null {
  if (!isHex32(hash) || hashCasNode(bytes) !== hash) return null;
  try { return decodeCasNode(bytes).links; } catch { return null; }
}
