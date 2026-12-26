/**
 * What an encrypted page's loader serves of its opened release (`__TENDRIL_PRIVATE__`).
 */
export interface OpenedReleaseScope {
  __TENDRIL_PRIVATE__?: {
    readAsset?(path: string): Promise<Uint8Array<ArrayBuffer> | null>;
    workerUrl?(path: string): string | null | Promise<string | null>;
  };
}

/**
 * Resolve a copied release asset relative to the release root, whether the caller
 * lives at the root (`page.mjs`, `worker.mjs`) or inside a code-split `chunks/` module.
 */
export function releaseUrl(relPath: string | URL, moduleUrl: string | URL = import.meta.url): URL {
  const root = String(moduleUrl).replace(/\/chunks\/[^/]+$/u, '/');
  return new URL(relPath, root);
}

/**
 * Fetch a data file of this release. An encrypted page's files are published nowhere: there it
 * comes out of the opened release, so use this rather than `fetch(releaseUrl(...))`.
 */
export async function fetchRelease(relPath: string, moduleUrl: string = import.meta.url): Promise<Response> {
  const bytes = await (globalThis as OpenedReleaseScope).__TENDRIL_PRIVATE__?.readAsset?.(relPath);
  return bytes ? new Response(bytes) : fetch(releaseUrl(relPath, moduleUrl));
}

/**
 * Where to start a module worker of this release from: `new Worker(await releaseWorkerUrl('./w.mjs',
 * import.meta.url), { type: 'module' })`. On an encrypted page the worker and all it imports by a
 * literal path come out of the opened release.
 */
export async function releaseWorkerUrl(relPath: string, moduleUrl: string = import.meta.url): Promise<string> {
  return (await (globalThis as OpenedReleaseScope).__TENDRIL_PRIVATE__?.workerUrl?.(relPath)) ?? releaseUrl(relPath, moduleUrl).href;
}
