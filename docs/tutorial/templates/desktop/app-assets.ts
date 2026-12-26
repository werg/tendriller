import { fingerprint } from './app-saves.ts';
import { catalog, simulationBuildText } from './gui-catalog.ts';
import type { CatalogApp } from './gui-catalog.ts';
import { downloadProgress } from './download-progress.ts';
import { EXTERNAL_DESKTOP_ASSETS } from './desktop-assets.ts';
import { fetchRelease, releaseUrl } from './release-url.ts';

interface LoadingJob {
  done: boolean;
  promise: Promise<BuiltinApp> | null;
  listeners: Set<(text: string) => unknown>;
}

const loading = new Map<string, LoadingJob>();
export const builtinIsReady = (id: string): boolean => loading.get(id)?.done === true;

/** Resolve the page's scope root (supporting custom subdomains, `/s/<key>/`, `_publications/`, and `_tendril/private/`). */
export function pageScopeBase(moduleUrl = import.meta.url, pageHref = typeof location !== 'undefined' ? location.href : undefined): URL {
  const here = new URL('.', moduleUrl);
  for (const marker of ['/_publications/', '/_tendril/private/']) {
    const idx = here.pathname.indexOf(marker);
    if (idx >= 0) return new URL(here.pathname.slice(0, idx + 1), here.origin);
  }
  if (pageHref) {
    try {
      const current = new URL(pageHref);
      if (current.origin && current.origin !== 'null') return new URL('./', current);
    } catch { /* fall back to module directory */ }
  }
  return here;
}

export type ExternalAssets = Readonly<Record<string, { sha256?: unknown } | undefined>>;

/** The SHA-256 of an asset the release leaves out (`EXTERNAL_DESKTOP_ASSETS`), or null for one it ships. */
const externalDigest = (file: string, externalAssets: ExternalAssets = EXTERNAL_DESKTOP_ASSETS): string | null => {
  const sha256 = externalAssets?.[file]?.sha256;
  return typeof sha256 === 'string' && /^[a-f0-9]{64}$/u.test(sha256) ? sha256 : null;
};

/**
 * Where a desktop asset is: an external one (too big for the release: the games, Chess, the
 * puzzles) only in the host's content-addressed store, `_tendril/assets/<sha256>/<name>.json`;
 * every other one beside the release's modules. An external asset is never in the release (build.mjs
 * leaves it out), so there is nothing to fall back on.
 */
export function assetUrl(
  name: string,
  { externalAssets = EXTERNAL_DESKTOP_ASSETS, moduleUrl = import.meta.url, pageHref }: { externalAssets?: ExternalAssets; moduleUrl?: string; pageHref?: string } = {},
): string {
  const file = name + '.json';
  const sha256 = externalDigest(file, externalAssets);
  return sha256 ? new URL(`_tendril/assets/${sha256}/${file}`, pageScopeBase(moduleUrl, pageHref)).href : releaseUrl(file, moduleUrl).href;
}

async function readResponseBytes(response: Response, progress: (received: number, total: number) => unknown): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body) return new Uint8Array(await response.arrayBuffer());
  const total = Number(response.headers.get('content-length'));
  let received = 0;
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.length;
      progress(received, total);
      controller.enqueue(chunk);
    },
  }));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * `download()`, tried again when the connection drops under it (a network change, a computer that
 * slept): fetch and its body reject with a TypeError then. An answer from the host is final.
 */
export async function retryDropped<T>(download: () => Promise<T>, { waits = [300, 1500] }: { waits?: number[] } = {}): Promise<T> {
  for (const wait of waits) {
    try { return await download(); }
    catch (error) { if (!(error instanceof TypeError)) throw error; }
    await new Promise(resolve => setTimeout(resolve, wait));
  }
  return download();
}
export const DESKTOP_ASSETS_CACHE = 'tendriller-desktop-assets-v1';

/**
 * Canonical content-addressed CacheStorage key (`<origin>/_tendril/assets/<sha256>/<file>`).
 * Sharing the key across scoped paths on the same origin avoids duplicate downloads across rooms.
 */
export function assetCacheKey(url: string, sha256: string, file: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.origin}/_tendril/assets/${sha256}/${file}`;
    }
  } catch { /* fall back to canonical synthetic origin */ }
  return `https://tendriller.invalid/_tendril/assets/${sha256}/${file}`;
}

async function openAssetCache(): Promise<Cache | null> {
  try {
    if (typeof globalThis.caches?.open !== 'function') return null;
    return await globalThis.caches.open(DESKTOP_ASSETS_CACHE);
  } catch {
    return null;
  }
}

/**
 * Decode a base64 string using native `Uint8Array.fromBase64` when available (Chrome 140+,
 * Firefox 133+, Safari 18.2+, Node 24), falling back to a tight `atob` loop otherwise.
 */
export function decodeBase64(data: string): Uint8Array<ArrayBuffer> {
  const fromBase64 = (Uint8Array as unknown as { fromBase64?: (value: string) => Uint8Array<ArrayBuffer> }).fromBase64;
  if (typeof fromBase64 === 'function') return fromBase64(data);
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Stream-decompress a gzipped payload (`ReadableStream`, `Response`, `Blob`, `Uint8Array`, or
 * `ArrayBuffer`) through `DecompressionStream('gzip')`.
 */
export async function decompressGzip(
  source: ReadableStream<Uint8Array<ArrayBuffer>> | Response | Blob | Uint8Array<ArrayBuffer> | ArrayBuffer,
): Promise<Uint8Array<ArrayBuffer>> {
  let input: ReadableStream<Uint8Array<ArrayBuffer>>;
  if (source instanceof ReadableStream) {
    input = source;
  } else if (source instanceof Response) {
    input = source.body
      ? (source.body as ReadableStream<Uint8Array<ArrayBuffer>>)
      : (new Blob([await source.arrayBuffer()]).stream() as ReadableStream<Uint8Array<ArrayBuffer>>);
  } else if (source instanceof Blob) {
    input = source.stream() as ReadableStream<Uint8Array<ArrayBuffer>>;
  } else {
    input = new Blob([source]).stream() as ReadableStream<Uint8Array<ArrayBuffer>>;
  }
  const stream = input.pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Fetch raw bytes for an external content-addressed or release-bundled asset, using `CacheStorage`
 * (`tendriller-desktop-assets-v1`) for verified content-addressed bundles so reloads make zero
 * network roundtrips while never caching bytes that fail their SHA-256 integrity check.
 */
async function fetchVerifiedBytes({ file, expected, url, contentType, progress = () => {} }: {
  file: string;
  expected: string | null;
  url: string;
  contentType: string;
  progress?: (received: number, total: number) => unknown;
}): Promise<Uint8Array<ArrayBuffer>> {
  const cache = expected ? await openAssetCache() : null;
  const cacheKey = expected ? assetCacheKey(url, expected, file) : null;
  if (cache && cacheKey) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const cachedBytes = new Uint8Array(await cached.arrayBuffer());
        if ((await fingerprint(cachedBytes)) === expected) {
          progress(cachedBytes.byteLength, cachedBytes.byteLength);
          return cachedBytes;
        }
        // Corrupted local cache entry: evict and refetch from host.
        void cache.delete(cacheKey).catch(() => {});
      }
    } catch { /* CacheStorage read unavailable; fall through to network */ }
  }
  const bytes = await retryDropped(async () => {
    const response = await (expected ? fetch(url) : fetchRelease(file, import.meta.url));
    if (!response.ok) {
      throw Error(expected ? `This page's host does not hold the app bundle ${file} (${response.status})` : `Missing published asset ${file} (${response.status})`);
    }
    return await readResponseBytes(response, progress);
  });
  // The host's copy is checked against the digest this release names before caching or returning.
  if (expected && (await fingerprint(bytes)) !== expected) throw Error('The bundled asset failed its integrity check.');
  if (cache && cacheKey) {
    void cache.put(cacheKey, new Response(bytes, {
      headers: { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=31536000, immutable' },
    })).catch(() => {});
  }
  return bytes;
}

interface AssetPack {
  parts?: number;
  encoding?: string;
  file?: string;
  sha256?: string;
  data?: string | ReadableStream<Uint8Array<ArrayBuffer>> | Response | Blob | Uint8Array<ArrayBuffer> | ArrayBuffer;
  digest: string;
}

/** A bundled asset's JSON: a manifest (`parts`, `digest`, and `data` when it has no parts), or one part (bare base64 string). */
async function asset(name: string, progress: (received: number, total: number) => unknown = () => {}): Promise<AssetPack> {
  const file = name + '.json';
  const expected = externalDigest(file);
  const bytes = await fetchVerifiedBytes({
    file,
    expected,
    url: expected ? assetUrl(name) : '',
    contentType: 'application/json',
    progress,
  });
  return JSON.parse(new TextDecoder().decode(bytes)) as AssetPack;
}

/**
 * Stream a gzipped binary payload from a release or content-addressed external URL directly
 * through progress accounting and `DecompressionStream('gzip')`.
 */
async function streamGzippedBinary(file: string, expected: string | null, progress: (received: number, total: number) => unknown): Promise<Uint8Array<ArrayBuffer>> {
  const url = expected ? new URL(`_tendril/assets/${expected}/${file}`, pageScopeBase()).href : releaseUrl(file, import.meta.url).href;
  if (expected) {
    const compressed = await fetchVerifiedBytes({
      file,
      expected,
      url,
      contentType: 'application/gzip',
      progress,
    });
    return decompressGzip(compressed);
  }
  return retryDropped(async () => {
    const response = await fetchRelease(file, import.meta.url);
    if (!response.ok) throw Error(`Missing published asset ${file} (${response.status})`);
    if (!response.body) return decompressGzip(new Uint8Array(await response.arrayBuffer()));
    const total = Number(response.headers.get('content-length'));
    let received = 0;
    const metered = response.body.pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, controller) {
        received += chunk.length;
        progress(received, total);
        controller.enqueue(chunk);
      },
    }));
    return decompressGzip(metered);
  });
}

// `report(text, progress)`: progress is download-progress.mjs's reading (bytes so far, and of how
// many once every part's size is known)
export type AssetReport = (text: string, progress?: ReturnType<ReturnType<typeof downloadProgress>['update']>) => unknown;

// `parts`: how many numbered parts follow the manifest; a one-file pack (the Doom source) names none.
export async function unpackAsset(name: string, parts?: number, report: AssetReport = () => {}): Promise<{ bytes: Uint8Array<ArrayBuffer>; digest: string }> {
  const tally = downloadProgress({ files: (parts ?? 0) + 1 });
  const fetchPart = (part: string) => asset(part, (received, total) => {
    const progress = tally.update(part, received, total);
    report(progress.text, progress);
  });
  const pack = await fetchPart(name);
  if (pack.parts !== parts) throw Error('Application manifest mismatch.');
  let bytes: Uint8Array<ArrayBuffer>;
  if (pack.encoding === 'gzip') {
    if (typeof pack.file === 'string' && pack.file) {
      const file = pack.file;
      const expected = typeof pack.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(pack.sha256)
        ? pack.sha256
        : externalDigest(file);
      bytes = await streamGzippedBinary(file, expected, (received, total) => {
        const progress = tally.update(file, received, total);
        report(progress.text, progress);
      });
    } else if (
      pack.data instanceof ReadableStream ||
      pack.data instanceof Response ||
      pack.data instanceof Blob ||
      pack.data instanceof Uint8Array ||
      pack.data instanceof ArrayBuffer
    ) {
      report('Unpacking…');
      bytes = await decompressGzip(pack.data);
    } else if (typeof pack.data === 'string') {
      report('Unpacking…');
      bytes = await decompressGzip(decodeBase64(pack.data));
    } else {
      throw Error('Invalid gzipped application manifest.');
    }
  } else {
    const data = parts
      ? (await Promise.all(Array.from({ length: parts }, (_, i) => fetchPart(name + '-' + i))))
          .map(part => (typeof part === 'string' ? part : (part.data as string)))
          .join('')
      : (pack.data as string);
    report('Unpacking…');
    bytes = await decompressGzip(decodeBase64(data));
  }
  report('Checking the build…');
  if ((await fingerprint(bytes)) !== pack.digest) throw Error('The bundled app failed its integrity check.');
  return { bytes, digest: pack.digest };
}

/** A catalog app with its document unpacked (a fixed simulation: with its digests). */
export interface BuiltinApp extends CatalogApp {
  build: string;
  document?: string;
  digest?: string;
  engineDigest?: string;
  profile?: string | AssetPack | null;
}

async function load(spec: CatalogApp, report: (text: string) => unknown): Promise<BuiltinApp> {
  const { id, parts } = spec;
  if (spec.runtime === 'fixed') {
    // Defer fetching the actual assets until a reader explicitly joins.
    // a fixed simulation names its engine
    const [{ digest }, { digest: engine }] = await Promise.all([asset(id), asset(spec.engine as string)]);
    const build = await fingerprint(new TextEncoder().encode(simulationBuildText(spec, digest, engine)));
    return { ...spec, build, digest, engineDigest: engine, profile: typeof spec.profile === 'string' ? spec.profile : null };
  }
  const { bytes, digest } = await unpackAsset(id, parts,report);
  // A commutation profile measured for this exact build, if the catalog names
  // one. rebasePlan ignores a profile whose build differs.
  const profile = typeof spec.profile === 'string' ? await asset(spec.profile).catch(() => null) : null;
  return { ...spec, build: digest, document: new TextDecoder().decode(bytes), profile };
}

export async function builtin(id = 'fifteen', report: (text: string) => unknown = () => {}): Promise<BuiltinApp> {
  const spec = catalog.find((app) => app.id === id);
  if (!spec) throw Error('This build does not include that application.');
  let job = loading.get(id);
  if (!job) {
    // Reuse a verified document when the shared window mounts and on reopen.
    // Keep at most three completed documents, irrespective of active downloads.
    const listeners = new Set<(text: string) => unknown>();
    job = {listeners, done: false, promise: null};
    loading.set(id,job);
    const created = job;
    job.promise = load(spec, text => { for (const listener of listeners) listener(text); })
      .then(app => {
        created.done = true;
        performance.mark('desktop.app-cached', {detail: {id}});
        // Bound unpacked document strings in JS RAM (the compressed bundles remain immutable-cached
        // in the browser HTTP cache). Evict heavy-external bundles first once more than 2 are cached.
        const ready = [...loading].filter(([, v]) => v.done);
        if (ready.length > 2) {
          const victim = ready.find(([k]) => k !== id && catalog.find(c => c.id === k)?.bundleCost === 'heavy-external') ?? ready[0];
          if (victim) loading.delete(victim[0]);
        }
        return app;
      }, error => { loading.delete(id); throw error; });
  }
  job.listeners.add(report);
  try { return await (job.promise as Promise<BuiltinApp>); }
  finally { job.listeners.delete(report); }
}

// A link explicitly requests one app. Overlap its static data with opening
// the replica. Permissions, the shared window and seats still wait for it.
export async function warmLinkedApp(link: { kind: string; id?: string } | null | undefined): Promise<void> {
  if (link?.kind !== 'app') return;
  const spec = catalog.find(item => item.id === link.id);
  if (!spec) return;
  if (spec.runtime === 'fixed') await Promise.all([builtin(spec.id), simulationData(spec)]);
  else await builtin(spec.id);
}

// Keep only the most recent simulation payload across window mounts and
// recordings. Each window must match its own manifest before using it.
interface SimulationJob {
  id: string;
  parts?: number;
  listeners: Set<(text: string) => unknown>;
  promise: ReturnType<typeof unpackAsset> | null;
}

let recent: SimulationJob | null | undefined;

export async function simulationData(app: { id: string; parts?: number; digest?: string }, report: (text: string) => unknown = () => {}) {
  let job = recent;
  if (!job || job.id !== app.id || job.parts !== app.parts) {
    job = {id:app.id, parts:app.parts, listeners:new Set(), promise: null};
    recent = job;
    const created = job;
    job.promise = unpackAsset(app.id, app.parts, text => {
      for (const listener of created.listeners) listener(text);
    }).catch(error => {
      if (recent === created) recent = null;
      throw error;
    });
  }
  job.listeners.add(report);
  try {
    const data = await (job.promise as ReturnType<typeof unpackAsset>);
    if (app.digest != null && data.digest !== app.digest) {
      if (recent === job) recent = null;
      throw Error('Application data changed');
    }
    return data;
  } finally { job.listeners.delete(report); }
}
