/**
 * What an encrypted page's loader serves of its opened release (`__TENDRIL_PRIVATE__`).
 * @typedef {{ __TENDRIL_PRIVATE__?: { readAsset?(path: string): Promise<Uint8Array<ArrayBuffer> | null>, workerUrl?(path: string): string | null | Promise<string | null> } }} OpenedReleaseScope
 */

/**
 * Resolve a copied release asset relative to the release root, whether the caller
 * lives at the root (`page.mjs`, `worker.mjs`) or inside a code-split `chunks/` module.
 * @param {string | URL} relPath
 * @param {string | URL} [moduleUrl]
 */
export function releaseUrl(relPath, moduleUrl = import.meta.url) {
  const root = String(moduleUrl).replace(/\/chunks\/[^/]+$/u, '/');
  return new URL(relPath, root);
}

/**
 * Fetch a data file of this release. An encrypted page's files are published nowhere: there it
 * comes out of the opened release, so use this rather than `fetch(releaseUrl(...))`.
 * @param {string} relPath
 * @param {string} [moduleUrl]
 * @returns {Promise<Response>}
 */
export async function fetchRelease(relPath, moduleUrl = import.meta.url) {
  const bytes = await /** @type {OpenedReleaseScope} */ (globalThis).__TENDRIL_PRIVATE__?.readAsset?.(relPath);
  return bytes ? new Response(bytes) : fetch(releaseUrl(relPath, moduleUrl));
}

/**
 * Where to start a module worker of this release from: `new Worker(await releaseWorkerUrl('./w.mjs',
 * import.meta.url), { type: 'module' })`. On an encrypted page the worker and all it imports by a
 * literal path come out of the opened release.
 * @param {string} relPath
 * @param {string} [moduleUrl]
 * @returns {Promise<string>}
 */
export async function releaseWorkerUrl(relPath, moduleUrl = import.meta.url) {
  return await /** @type {OpenedReleaseScope} */ (globalThis).__TENDRIL_PRIVATE__?.workerUrl?.(relPath) ?? releaseUrl(relPath, moduleUrl).href;
}
