/**
 * Resolve a copied release asset relative to the release root, whether the caller
 * lives at the root (`page.mjs`, `worker.mjs`) or inside a code-split `chunks/` module.
 */
export function releaseUrl(relPath, moduleUrl = import.meta.url) {
  const root = String(moduleUrl).replace(/\/chunks\/[^/]+$/u, '/');
  return new URL(relPath, root);
}
