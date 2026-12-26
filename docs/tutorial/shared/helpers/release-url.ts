/**
 * Resolve a copied release asset relative to the release root, whether the caller
 * lives at the root (`page.mjs`, `worker.mjs`) or inside a code-split `chunks/` module.
 */
export function releaseUrl(relPath: string, moduleUrl: string = import.meta.url): URL {
  const root = String(moduleUrl).replace(/\/chunks\/[^/]+$/u, '/');
  return new URL(relPath, root);
}

interface PrivateReleaseHandle {
  readAsset?: (path: string) => Promise<Uint8Array<ArrayBuffer> | null>;
  workerUrl?: (path: string) => Promise<string | null>;
}

/** The opened private release, when the loader mounted one (`__TENDRIL_PRIVATE__`). */
const openedRelease = (): PrivateReleaseHandle | undefined =>
  (globalThis as unknown as { __TENDRIL_PRIVATE__?: PrivateReleaseHandle }).__TENDRIL_PRIVATE__;

/**
 * Fetch a data file of this release. An encrypted page's files are published nowhere: there it
 * comes out of the opened release, so use this rather than `fetch(releaseUrl(...))`.
 */
export async function fetchRelease(relPath: string, moduleUrl: string = import.meta.url): Promise<Response> {
  const bytes = await openedRelease()?.readAsset?.(relPath);
  return bytes ? new Response(bytes) : fetch(releaseUrl(relPath, moduleUrl));
}

/**
 * Where to start a module worker of this release from: `new Worker(await releaseWorkerUrl('./w.mjs',
 * import.meta.url), { type: 'module' })`. On an encrypted page the worker and all it imports by a
 * literal path come out of the opened release.
 */
export async function releaseWorkerUrl(relPath: string, moduleUrl: string = import.meta.url): Promise<string> {
  return await openedRelease()?.workerUrl?.(relPath) ?? releaseUrl(relPath, moduleUrl).href;
}
