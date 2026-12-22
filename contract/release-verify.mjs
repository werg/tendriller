// Shared pure-Node release downloader and SHA-256 integrity verifier used by
// tendriller, tendriller-contrib, and the standalone single-file bootstrapper.
import { createHash } from 'node:crypto';
import { mkdirSync, openSync, closeSync, writeFileSync, fsyncSync, renameSync, unlinkSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, parse, basename } from 'node:path';
import { unpackTarGz } from './archive.mjs';

/**
 * `executableBytes` and `executablesTotalBytes` bound the single-file executable assets only
 * (tendriller-sea-<platform>-<version>.tgz): per file, and in aggregate (kept out of `totalBytes`).
 * @typedef {{
 *   readonly metadataBytes: number,
 *   readonly artifactBytes: number,
 *   readonly totalBytes: number,
 *   readonly executableBytes?: number,
 *   readonly executablesTotalBytes?: number,
 *   readonly artifacts: number,
 *   readonly redirects: number,
 *   readonly timeoutMs: number,
 * }} ReleaseDownloadLimits
 */
/**
 * @typedef {{
 *   readonly fetcher?: typeof globalThis.fetch,
 *   readonly limits?: ReleaseDownloadLimits,
 *   readonly allowedHosts?: ReadonlySet<string>,
 *   readonly signal?: AbortSignal,
 *   readonly onVerified?: (file: string, content: Uint8Array) => void | Promise<void>,
 * }} ReleaseDownloaderOptions
 */

export const RELEASE_DOWNLOAD_LIMITS = Object.freeze({
  metadataBytes: 1024 * 1024,
  artifactBytes: 64 * 1024 * 1024,
  totalBytes: 256 * 1024 * 1024,
  // The single-file executables (role sea-<platform>) are the one asset kind with their own bounds, deliberately and only for them:
  // each is a stand-alone Node binary (~125 MB of Node, ~46 MB gzipped) plus the embedded runtime, and a release carries one per
  // platform, so five together exceed the aggregate bound that covers the packages, kit and proofs. Per file they still fit the
  // ordinary artifact bound; only their aggregate has a separate budget (five platforms at the per-file bound).
  executableBytes: 64 * 1024 * 1024,
  executablesTotalBytes: 5 * 64 * 1024 * 1024,
  artifacts: 32,
  redirects: 3,
  timeoutMs: 300_000,
});

const SHA256_RE = /^[a-f0-9]{64}$/u;
const COMMIT_RE = /^[a-f0-9]{40}$/u;
/** @type {ReadonlySet<string>} */
const ALLOWED_REDIRECT_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);

/** The single-file executable assets: tendriller-sea-<platform>-<version>.tgz. @param {string} file */
export const isExecutableAsset = file => /^tendriller-sea-[a-z0-9]+-[a-z0-9]+-\d[0-9A-Za-z.-]*\.tgz$/u.test(file);

/** @param {string} code @param {string} message */
const fail = (code, message) => Object.assign(new Error(message), { code });
/** @param {Uint8Array} bytes */
const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

/** @param {string} location @param {URL} previous @param {URL} initial @param {ReadonlySet<string>} [allowedHosts] */
export function validateRedirectTarget(location, previous, initial, allowedHosts = ALLOWED_REDIRECT_HOSTS) {
  let target;
  try { target = new URL(location, previous); }
  catch { throw fail('release_redirect_invalid', 'The public release returned an invalid asset redirect.'); }
  if (target.protocol !== 'https:' || target.username || target.password || target.port || target.hash ||
      !allowedHosts.has(target.hostname) ||
      (target.hostname === 'github.com' && (target.pathname !== initial.pathname || target.search))) {
    throw fail('release_redirect_forbidden', `The public release redirected outside permitted HTTPS locations: ${target.hostname}`);
  }
  return target;
}

/**
 * Create a bounded, redirect-validated, SHA-256-verifying downloader for a pinned release base URL.
 * @param {string} baseUrl @param {ReleaseDownloaderOptions} [options]
 */
export function createReleaseDownloader(baseUrl, {
  fetcher = globalThis.fetch,
  limits = RELEASE_DOWNLOAD_LIMITS,
  allowedHosts = ALLOWED_REDIRECT_HOSTS,
  signal,
  onVerified,
} = {}) {
  const base = String(baseUrl).replace(/\/+$/u, '');
  const parsedBase = new URL(base);
  if (parsedBase.protocol !== 'https:' || parsedBase.username || parsedBase.password || parsedBase.port || parsedBase.search || parsedBase.hash || !allowedHosts.has(parsedBase.hostname))
    throw fail('release_expectation_invalid', 'Require an allowed public HTTPS release base URL.');
  const lifetime = signal ? AbortSignal.any([signal, AbortSignal.timeout(limits.timeoutMs)]) : AbortSignal.timeout(limits.timeoutMs);
  let totalBytes = 0, executableTotal = 0, artifacts = 0;

  /**
   * Read one asset and check it; resolves with its bytes only when `retain` is set.
   * @param {string} file @param {string} [expectedHash] @param {number} [expectedSize] @param {boolean} [retain]
   * @returns {Promise<Uint8Array | undefined>}
   */
  async function download(file, expectedHash, expectedSize, retain = false) {
    if (typeof file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(file) ||
        expectedHash !== undefined && !SHA256_RE.test(expectedHash) ||
        expectedSize !== undefined && (!Number.isSafeInteger(expectedSize) || expectedSize < 0))
      throw fail('release_expectation_invalid', 'Require a release asset filename and valid hash/size expectations.');
    if (++artifacts > limits.artifacts) throw fail('release_size_limit', 'Release asset count exceeds its bound.');
    const initial = new URL(`${base}/${file}`);
    const executable = isExecutableAsset(file);
    const maximum = file.endsWith('.json') ? limits.metadataBytes : executable ? limits.executableBytes ?? limits.artifactBytes : limits.artifactBytes;
    let url = initial;
    /** @type {Response} */
    let response;
    for (let redirect = 0; ; redirect++) {
      try {
        response = await fetcher(url.href, {
          redirect: 'manual',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          signal: lifetime,
        });
      } catch {
        throw fail('release_download_failed', `Could not read public release asset ${file}.`);
      }
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      await response.body?.cancel();
      if (redirect >= limits.redirects) throw fail('release_redirect_limit', `Too many redirects for ${file}.`);
      const location = response.headers.get('location');
      if (!location) throw fail('release_redirect_invalid', `Missing redirect location for ${file}.`);
      url = validateRedirectTarget(location, url, initial, allowedHosts);
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw fail('release_unavailable', `Public release asset ${file} returned HTTP ${response.status}.`);
    }
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/u.test(length) || Number(length) > maximum)) {
      await response.body?.cancel();
      throw fail('release_size_limit', `Public release asset ${file} exceeds its download bound.`);
    }
    const digest = createHash('sha256');
    /** @type {Uint8Array[]} */
    const chunks = [];
    let bytes = 0;
    try {
      if (response.body) {
        for await (const chunk of response.body) {
          const piece = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
          bytes += piece.byteLength;
          if (executable) executableTotal += piece.byteLength; else totalBytes += piece.byteLength;
          if (bytes > maximum || (expectedSize !== undefined && bytes > expectedSize) || totalBytes > limits.totalBytes ||
              executableTotal > (limits.executablesTotalBytes ?? limits.totalBytes)) {
            throw fail('release_size_limit', `Public release asset ${file} exceeds its expected size or total download bound.`);
          }
          digest.update(piece);
          if (retain || onVerified) chunks.push(piece);
        }
      }
    } catch (error) {
      const code = /** @type {{ readonly code?: unknown } | null | undefined} */ (error)?.code;
      if (typeof code === 'string' && code.startsWith('release_')) throw error;
      throw fail('release_download_failed', `Public release asset ${file} could not be read completely.`);
    }
    const actualHash = digest.digest('hex');
    if ((expectedSize !== undefined && bytes !== expectedSize) || (expectedHash !== undefined && actualHash !== expectedHash)) {
      throw fail('release_bytes_mismatch', `Public release asset ${file} failed SHA-256 or byte-length verification.`);
    }
    const content = retain || onVerified ? Buffer.concat(chunks) : undefined;
    if (onVerified && content) await onVerified(file, content);
    return retain ? content : undefined;
  }

  return Object.freeze({
    download,
    get downloadedBytes() { return totalBytes + executableTotal; },
  });
}

/** @param {string} sourceCommit @param {ReleaseDownloaderOptions & { readonly repository?: string }} [options] */
export async function readPublishedManifest(sourceCommit, options = {}) {
  if (!COMMIT_RE.test(sourceCommit)) {
    throw fail('release_expectation_invalid', 'Require an exact 40-character source commit SHA before acquiring a release manifest.');
  }
  const repository = options.repository ?? 'werg/tendriller';
  const downloader = createReleaseDownloader(`https://github.com/${repository}/releases/download/source-${sourceCommit}`, options);
  return /** @type {Promise<Uint8Array>} */ (downloader.download('manifest.json', undefined, undefined, true)); // retained
}

/** Make `path` and its parents, refusing a symbolic link anywhere on the way. @param {string} path */
function ensureSafeDirectory(path) {
  const full = resolve(path), root = parse(full).root;
  let current = root;
  for (const segment of full.slice(root.length).split(/[\\/]/u).filter(Boolean)) {
    current = join(current, segment);
    try { mkdirSync(current); } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error; }
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail('ARCHIVE_PATH_UNSAFE', 'Extraction requires real directories, without symbolic links.');
  }
}

/**
 * Atomically write verified bytes to a target file with fsync + rename (no partial files on crash).
 * @param {string} targetPath @param {Uint8Array} bytes
 */
export function writeVerifiedFileAtomic(targetPath, bytes) {
  const full = resolve(targetPath);
  ensureSafeDirectory(dirname(full));
  try {
    if (lstatSync(full).isSymbolicLink()) throw fail('ARCHIVE_PATH_UNSAFE', 'Refusing a symbolic link destination.');
  } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error; }
  const temp = `${full}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const fd = openSync(temp, 'wx', 0o644);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, full);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

/**
 * Verify a tar.gz buffer's SHA-256 hash and extract it cleanly using pure Node (no GNU tar binary).
 * Preserves existing files when `preserveExisting` matches a path (nondestructive restart).
 * @param {Uint8Array | ArrayBuffer} archiveBytes
 * @param {string} targetDirectory
 * @param {{
 *   readonly expectedSha256?: string,
 *   readonly stripPrefix?: string,
 *   readonly preserveExisting?: (relativePath: string, absolutePath: string) => boolean,
 *   readonly maxTotalBytes?: number,
 * }} [options]
 */
export function extractVerifiedTarGz(archiveBytes, targetDirectory, {
  expectedSha256,
  stripPrefix = '',
  preserveExisting = () => false,
  maxTotalBytes,
} = {}) {
  const bytes = archiveBytes instanceof Uint8Array ? archiveBytes : new Uint8Array(archiveBytes);
  if (expectedSha256 !== undefined) {
    if (!SHA256_RE.test(expectedSha256)) throw fail('release_expectation_invalid', 'Invalid expected SHA-256 digest.');
    if (sha256Hex(bytes) !== expectedSha256) throw fail('release_bytes_mismatch', 'Archive SHA-256 digest mismatch.');
  }
  const files = unpackTarGz(bytes, { ...(maxTotalBytes === undefined ? {} : { maxTotalBytes }) });
  const requestedRoot = resolve(targetDirectory);
  // Parent directories are supplied by the caller, not by archive entries.
  // Resolve OS aliases (macOS /var, /tmp) before inspecting the extraction root.
  mkdirSync(dirname(requestedRoot), {recursive:true});
  const destinationRoot = join(realpathSync(dirname(requestedRoot)), basename(requestedRoot));
  ensureSafeDirectory(destinationRoot);
  /** @type {string[]} */
  const written = [];
  /** @type {string[]} */
  const preserved = [];
  for (const [entryPath, content] of files) {
    const relativePath = stripPrefix && entryPath.startsWith(stripPrefix) ? entryPath.slice(stripPrefix.length) : entryPath;
    if (!relativePath) continue;
    const outputPath = resolve(destinationRoot, relativePath);
    if (!outputPath.startsWith(destinationRoot + '/') && !outputPath.startsWith(destinationRoot + '\\') && outputPath !== destinationRoot) {
      throw fail('ARCHIVE_PATH_UNSAFE', `Archive entry escapes target directory: ${entryPath}`);
    }
    if (preserveExisting(relativePath, outputPath)) {
      preserved.push(relativePath);
      continue;
    }
    writeVerifiedFileAtomic(outputPath, content);
    written.push(relativePath);
  }
  return Object.freeze({ written, preserved, sha256: sha256Hex(bytes) });
}
