/**
 * Resolve a copied release asset relative to the release root, whether the caller
 * lives at the root (`page.mjs`, `runtime-chunk-*.mjs`) or inside `chunks/`.
 */
export function releaseUrl(relPath, moduleUrl = import.meta.url) {
  const root = String(moduleUrl).replace(/\/chunks\/[^/]+$/u, '/');
  return new URL(relPath, root);
}
