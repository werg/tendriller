/**
 * Byte and hex helpers.
 */
import { computeCasHash, decodeCasNode, hashCasNode } from '@chronolog/peer-session/kernel';
import { HttpError } from './http';

/** Detached copy of a SQLite BLOB or caller-owned byte view. */
export function asBytes(value: ArrayBuffer | Uint8Array): Uint8Array {
  return value instanceof Uint8Array ? value.slice() : new Uint8Array(value).slice();
}

/** Exact `ArrayBuffer` for a SQLite BLOB binding. */
export function blob(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

export const isSigningKey = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{3904}$/.test(value);
export const isWrapKey = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{2368}$/.test(value);
export const isHex32 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** Lowercase even-length hex to bytes, or null. */
export function parseHexBytes(value: unknown, maxBytes: number): Uint8Array | null {
  if (typeof value !== 'string' || value.length > maxBytes * 2 || !/^(?:[0-9a-f]{2})*$/u.test(value)) return null;
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export interface CasNodeInput { readonly hash: string; readonly bytes: Uint8Array }

/**
 * Parse `{ hash, bytes }` hex CAS input. Each node must be a canonical
 * `CasNode` encoding whose hash matches, or a raw leaf blob whose content hash
 * matches. Unknown fields are rejected.
 */
export function parseCasNodesInput(
  raw: unknown,
  { maxNodes = 128, maxNodeBytes, allowFields = [] }: { maxNodes?: number; maxNodeBytes: number; allowFields?: readonly string[] },
): CasNodeInput[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > maxNodes) throw new HttpError(400, 'cas_nodes_invalid');
  const out: CasNodeInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
      Object.keys(item).some(key => key !== 'hash' && key !== 'bytes' && !allowFields.includes(key))) {
      throw new HttpError(400, 'cas_nodes_invalid');
    }
    const { hash, bytes: hexBytes } = item as { hash: unknown; bytes: unknown };
    if (!isHex32(hash) || typeof hexBytes !== 'string') throw new HttpError(400, 'cas_nodes_invalid');
    if (hexBytes.length > maxNodeBytes * 2) throw new HttpError(413, 'cas_node_too_large');
    const bytes = parseHexBytes(hexBytes, maxNodeBytes);
    if (!bytes) throw new HttpError(400, 'cas_nodes_invalid');
    if (hashCasNode(bytes) === hash) {
      try { decodeCasNode(bytes); } catch { throw new HttpError(400, 'cas_nodes_invalid'); }
    } else if (computeCasHash(bytes) !== hash) {
      throw new HttpError(400, 'cas_hash_mismatch');
    }
    out.push({ hash, bytes });
  }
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

/**
 * Check binary CAS input: each node must be a canonical `CasNode` encoding
 * whose hash matches, or a raw leaf blob whose content hash matches.
 */
export function verifyCasNodes(nodes: readonly CasNodeInput[], maxNodeBytes: number, maxNodes = 512): CasNodeInput[] {
  if (nodes.length > maxNodes) throw new HttpError(400, 'cas_nodes_invalid');
  return nodes.map(node => {
    if (!isHex32(node.hash) || !(node.bytes instanceof Uint8Array)) throw new HttpError(400, 'cas_nodes_invalid');
    if (node.bytes.byteLength > maxNodeBytes) throw new HttpError(413, 'cas_node_too_large');
    if (hashCasNode(node.bytes) === node.hash) {
      try { decodeCasNode(node.bytes); } catch { throw new HttpError(400, 'cas_nodes_invalid'); }
    } else if (computeCasHash(node.bytes) !== node.hash) {
      throw new HttpError(400, 'cas_hash_mismatch');
    }
    return { hash: node.hash, bytes: node.bytes };
  });
}
