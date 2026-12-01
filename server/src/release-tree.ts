/**
 * A release's treeRoot: the `chronolog-tree/v1` of path -> each file's `chronolog-blob/v1` ref
 * (`@tendriller/core/publication` computes the same). Every `$publications` release names one;
 * the host computes it only for a version it assembles itself (a fork's copied app, whose
 * configuration it rewrites), which the page's first browser then signs on-log.
 */
import { computeBlobDagHash, computeCasHash, encodeTreeNode } from '@chronolog/peer-session/kernel';
import type { Tendril } from './tendril';

export function releaseTreeRoot(files: Iterable<{ readonly path: string; readonly bytes: Uint8Array }>): string {
  const entries: Record<string, string> = {};
  for (const file of files) entries[file.path] = `cas:sha256-${computeBlobDagHash(file.bytes)}`;
  const node = encodeTreeNode({ format: 'chronolog-tree/v1', entries });
  return `cas:sha256-${computeCasHash(node.bytes, node.links)}`;
}

const KEY = (version: number) => `version_tree:${version}`;

/** Remember a host version's treeRoot (from the signed publication, or computed for a copy). */
export function setVersionTreeRoot(t: Tendril, version: number, treeRoot: string): void {
  if (/^cas:sha256-[0-9a-f]{64}$/u.test(treeRoot)) t.db.set(KEY(version), treeRoot);
}

export function versionTreeRoot(t: Tendril, version: number): string | null {
  return t.db.get<string | null>(KEY(version), null);
}
