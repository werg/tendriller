import { fingerprint } from './app-saves.mjs';
import { catalog, simulationBuildText } from './gui-catalog.mjs';
import { downloadProgress } from './download-progress.mjs';
import { EXTERNAL_DESKTOP_ASSETS } from './desktop-assets.mjs';
import { fetchRelease, releaseUrl } from './release-url.mjs';

/** @typedef {import('./gui-catalog.mjs').CatalogApp} CatalogApp */

/** @type {Map<string, { done: boolean, promise: Promise<BuiltinApp> | null, listeners: Set<(text: string) => unknown> }>} */
const loading = new Map();
export const builtinIsReady = (/** @type {string} */ id) => loading.get(id)?.done === true;

/** Resolve the page's scope root (supporting custom subdomains, `/s/<key>/`, `_publications/`, and `_tendril/private/`). */
export function pageScopeBase(moduleUrl = import.meta.url, pageHref = typeof location !== 'undefined' ? location.href : undefined) {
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

/** @typedef {Readonly<Record<string, { sha256?: unknown } | undefined>>} ExternalAssets */

/** The SHA-256 of an asset the release leaves out (`EXTERNAL_DESKTOP_ASSETS`), or null for one it ships. */
const externalDigest = (/** @type {string} */ file, /** @type {ExternalAssets} */ externalAssets = EXTERNAL_DESKTOP_ASSETS) => {
  const sha256 = externalAssets?.[file]?.sha256;
  return typeof sha256 === 'string' && /^[a-f0-9]{64}$/u.test(sha256) ? sha256 : null;
};

/**
 * Where a desktop asset is: an external one (too big for the release: the games, Chess, the
 * puzzles) only in the host's content-addressed store, `_tendril/assets/<sha256>/<name>.json`;
 * every other one beside the release's modules. An external asset is never in the release (build.mjs
 * leaves it out), so there is nothing to fall back on.
 * @param {string} name
 * @param {{ externalAssets?: ExternalAssets, moduleUrl?: string, pageHref?: string }} [options]
 */
export function assetUrl(name, { externalAssets = EXTERNAL_DESKTOP_ASSETS, moduleUrl = import.meta.url, pageHref } = {}) {
  const file = name + '.json';
  const sha256 = externalDigest(file, externalAssets);
  return sha256 ? new URL(`_tendril/assets/${sha256}/${file}`, pageScopeBase(moduleUrl, pageHref)).href : releaseUrl(file, moduleUrl).href;
}

async function readResponseBytes(/** @type {Response} */ response, /** @type {(received: number, total: number) => unknown} */ progress) {
  if (!response.body) return new Uint8Array(await response.arrayBuffer());
  const total = Number(response.headers.get('content-length'));
  let received = 0;
  const stream = response.body.pipeThrough(new TransformStream({
    transform(/** @type {Uint8Array} */ chunk, controller) {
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
 * @template T
 * @param {() => Promise<T>} download
 * @param {{ waits?: number[] }} [options]
 * @returns {Promise<T>}
 */
export async function retryDropped(download, { waits = [300, 1500] } = {}) {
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
 * @param {string} url
 * @param {string} sha256
 * @param {string} file
 */
export function assetCacheKey(url, sha256, file) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.origin}/_tendril/assets/${sha256}/${file}`;
    }
  } catch { /* fall back to canonical synthetic origin */ }
  return `https://tendriller.invalid/_tendril/assets/${sha256}/${file}`;
}

async function openAssetCache() {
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
 * @param {string} data
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function decodeBase64(data) {
  const fromBase64 = /** @type {{ fromBase64?: (value: string) => Uint8Array<ArrayBuffer> }} */ (/** @type {unknown} */ (Uint8Array)).fromBase64;
  if (typeof fromBase64 === 'function') return fromBase64(data);
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Stream-decompress a gzipped payload (`ReadableStream`, `Response`, `Blob`, `Uint8Array`, or
 * `ArrayBuffer`) through `DecompressionStream('gzip')`.
 * @param {ReadableStream<Uint8Array<ArrayBuffer>> | Response | Blob | Uint8Array<ArrayBuffer> | ArrayBuffer} source
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
export async function decompressGzip(source) {
  /** @type {ReadableStream<Uint8Array<ArrayBuffer>>} */
  let input;
  if (source instanceof ReadableStream) {
    input = source;
  } else if (source instanceof Response) {
    input = source.body
      ? /** @type {ReadableStream<Uint8Array<ArrayBuffer>>} */ (source.body)
      : /** @type {ReadableStream<Uint8Array<ArrayBuffer>>} */ (new Blob([await source.arrayBuffer()]).stream());
  } else if (source instanceof Blob) {
    input = /** @type {ReadableStream<Uint8Array<ArrayBuffer>>} */ (source.stream());
  } else {
    input = /** @type {ReadableStream<Uint8Array<ArrayBuffer>>} */ (new Blob([source]).stream());
  }
  const stream = input.pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Fetch raw bytes for an external content-addressed or release-bundled asset, using `CacheStorage`
 * (`tendriller-desktop-assets-v1`) for verified content-addressed bundles so reloads make zero
 * network roundtrips while never caching bytes that fail their SHA-256 integrity check.
 * @param {object} options
 * @param {string} options.file
 * @param {string | null} options.expected
 * @param {string} options.url
 * @param {string} options.contentType
 * @param {(received: number, total: number) => unknown} [options.progress]
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
async function fetchVerifiedBytes({ file, expected, url, contentType, progress = () => {} }) {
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

/**
 * A bundled asset's JSON: a manifest (`parts`, `digest`, and `data` when it has no parts), or one part.
 * @param {string} name
 * @param {(received: number, total: number) => unknown} [progress]
 */
async function asset(name, progress = () => {}) {
  const file = name + '.json';
  const expected = externalDigest(file);
  const bytes = await fetchVerifiedBytes({
    file,
    expected,
    url: expected ? assetUrl(name) : '',
    contentType: 'application/json',
    progress,
  });
  return JSON.parse(new TextDecoder().decode(bytes));
}

/**
 * Stream a gzipped binary payload from a release or content-addressed external URL directly
 * through progress accounting and `DecompressionStream('gzip')`.
 * @param {string} file
 * @param {string | null} expected
 * @param {(received: number, total: number) => unknown} progress
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
async function streamGzippedBinary(file, expected, progress) {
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
    const metered = response.body.pipeThrough(new TransformStream({
      transform(/** @type {Uint8Array<ArrayBuffer>} */ chunk, controller) {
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
/**
 * @typedef {(text: string, progress?: ReturnType<ReturnType<typeof downloadProgress>['update']>) => unknown} AssetReport
 */
/**
 * @param {string} name
 * @param {number} [parts] how many numbered parts follow the manifest; a one-file pack (the Doom source) names none
 * @param {AssetReport} [report]
 */
export async function unpackAsset(name, parts, report = () => {}) {
  const tally = downloadProgress({ files: (parts ?? 0) + 1 });
  const fetchPart = (/** @type {string} */ part) => asset(part, (received, total) => {
    const progress = tally.update(part, received, total);
    report(progress.text, progress);
  });
  const pack = await fetchPart(name);
  if (pack.parts !== parts) throw Error('Application manifest mismatch.');
  /** @type {Uint8Array<ArrayBuffer>} */
  let bytes;
  if (pack.encoding === 'gzip') {
    if (typeof pack.file === 'string' && pack.file) {
      const expected = typeof pack.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(pack.sha256)
        ? pack.sha256
        : externalDigest(pack.file);
      bytes = await streamGzippedBinary(pack.file, expected, (received, total) => {
        const progress = tally.update(pack.file, received, total);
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
      ? (await Promise.all(Array.from({ length: parts }, (_, i) => fetchPart(name + '-' + i)))).join('')
      : pack.data;
    report('Unpacking…');
    bytes = await decompressGzip(decodeBase64(data));
  }
  report('Checking the build…');
  if ((await fingerprint(bytes)) !== pack.digest) throw Error('The bundled app failed its integrity check.');
  return { bytes, digest: pack.digest };
}
async function load(/** @type {CatalogApp} */ spec, /** @type {(text: string) => unknown} */ report) {
  const { id, parts } = spec;
  if (spec.runtime === 'fixed') {
    // Defer fetching the actual assets until a reader explicitly joins.
    const [{ digest }, { digest: engine }] = await Promise.all([asset(id), asset(/** @type {string} a fixed simulation names its engine */ (spec.engine))]);
    const build = await fingerprint(new TextEncoder().encode(simulationBuildText(spec, digest, engine)));
    return { ...spec, build, digest, engineDigest: engine };
  }
  const { bytes, digest } = await unpackAsset(id, parts,report);
  // A commutation profile measured for this exact build, if the catalog names
  // one. rebasePlan ignores a profile whose build differs.
  const profile = spec.profile ? await asset(spec.profile).catch(() => null) : null;
  return { ...spec, build: digest, document: new TextDecoder().decode(bytes), profile };
}
/** A catalog app with its document unpacked (a fixed simulation: with its digests). @typedef {CatalogApp & { build: string, document?: string, digest?: string, engineDigest?: string }} BuiltinApp */

/**
 * @param {string} [id]
 * @param {(text: string) => unknown} [report]
 * @returns {Promise<BuiltinApp>}
 */
export async function builtin(id = 'fifteen', report = () => {}) {
  const spec = catalog.find((app) => app.id === id);
  if (!spec) throw Error('This build does not include that application.');
  let job = loading.get(id);
  if (!job) {
    // Reuse a verified document when the shared window mounts and on reopen.
    // Keep at most three completed documents, irrespective of active downloads.
    /** @type {Set<(text: string) => unknown>} */
    const listeners = new Set();
    job = {listeners, done: false, promise: /** @type {Promise<BuiltinApp> | null} */ (null)};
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
  try { return await /** @type {Promise<BuiltinApp>} set as the job was made */ (job.promise); }
  finally { job.listeners.delete(report); }
}

// A link explicitly requests one app. Overlap its static data with opening
// the replica. Permissions, the shared window and seats still wait for it.
export async function warmLinkedApp(/** @type {{ kind: string, id?: string } | null | undefined} */ link) {
  if (link?.kind !== 'app') return;
  const spec = catalog.find(item => item.id === link.id);
  if (!spec) return;
  if (spec.runtime === 'fixed') await Promise.all([builtin(spec.id), simulationData(spec)]);
  else await builtin(spec.id);
}

// Keep only the most recent simulation payload across window mounts and
// recordings. Each window must match its own manifest before using it.
/** @typedef {{ id: string, parts?: number, listeners: Set<(text: string) => unknown>, promise: ReturnType<typeof unpackAsset> | null }} SimulationJob */
/** @type {SimulationJob | null | undefined} */
let recent;
/**
 * @param {{ id: string, parts?: number, digest?: string }} app
 * @param {(text: string) => unknown} [report]
 */
export async function simulationData(app, report = () => {}) {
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
    const data = await /** @type {ReturnType<typeof unpackAsset>} set above */ (job.promise);
    if (app.digest != null && data.digest !== app.digest) {
      if (recent === job) recent = null;
      throw Error('Application data changed');
    }
    return data;
  } finally { job.listeners.delete(report); }
}
