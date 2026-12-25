// Verify that a live Tendriller host, a live page origin (including a verified
// page's document and CSP), or a local build matches the platform file hashes
// signed into the pinned Chronolog release log (`shell/tendriller-platform/files`).
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  PLATFORM_RELEASE_KEY,
  comparePlatformManifests,
  parsePlatformManifest,
  platformPathsForOrigin,
  verifyVerifiedDocument,
} from '@tendriller/core/platform-manifest';
import { normalizeReleaseChannel } from './binary-upgrade.mjs';
import { readWorkspaceReleaseChannel, workspaceReleaseChannel } from './release-channels.mjs';

/** @typedef {import('@tendriller/core/platform-manifest').PlatformManifest} PlatformManifest */
/** @typedef {import('./release-channels.mjs').ReleaseChannelSource} ReleaseChannelSource */
/** @typedef {import('./release-channels.mjs').ChannelWorkspace} ChannelWorkspace */
/** @typedef {import('./release-channels.mjs').CutStore} CutStore */

const sha256Hex = (/** @type {Uint8Array} */ bytes) => createHash('sha256').update(bytes).digest('hex');
const failure = (/** @type {string} */ code, /** @type {string} */ message, exit = 1, extra = {}) =>
  Object.assign(new Error(message), { code, exit, ...extra });

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_PLATFORM_FILE_BYTES = 64 * 1024 * 1024;
const DEFAULT_CONCURRENCY = 8;

/** @param {typeof fetch} fetcher @param {string} url @param {AbortSignal | undefined} signal @param {number} maxBytes */
async function fetchBytes(fetcher, url, signal, maxBytes) {
  const response = await fetcher(url, {
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, status: response.status, headers: response.headers, bytes: new Uint8Array() };
  }
  const lengthHeader = response.headers.get('content-length');
  if (lengthHeader !== null && /^\d+$/u.test(lengthHeader) && Number(lengthHeader) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw failure('verify_asset_too_large', `${url} exceeds the ${maxBytes}-byte verification limit.`);
  }
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      const piece = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      total += piece.byteLength;
      if (total > maxBytes) {
        throw failure('verify_asset_too_large', `${url} exceeds the ${maxBytes}-byte verification limit.`);
      }
      chunks.push(piece);
    }
  }
  return { ok: true, status: response.status, headers: response.headers, bytes: Buffer.concat(chunks, total) };
}

/**
 * Load and verify the signed platform file manifest from a pinned Chronolog release log.
 * Fetches the manifest bytes from the release log's own public CAS (`treeRoot`) first,
 * falling back to the signed HTTPS URL only when CAS is unavailable, and checks SHA-256
 * against the signed release-channel entry in every case.
 * @param {ReleaseChannelSource} releaseSource
 * @param {{ channel?: string, workspace?: ChannelWorkspace | null, store?: CutStore, fetcher?: typeof fetch, signal?: AbortSignal }} [options]
 */
export async function loadPlatformManifestFromReleaseChannel(
  releaseSource,
  { channel, workspace, store, fetcher = globalThis.fetch, signal } = {},
) {
  const normalizedChannel = normalizeReleaseChannel(channel ?? releaseSource?.viewName);
  if (!releaseSource) {
    throw failure(
      'release_channel_unconfigured',
      `Pin a release log (--channel-log-id and --channel-url, workspace releaseChannel, or TENDRIL_RELEASE_CHANNEL_LOG_ID/TENDRIL_RELEASE_CHANNEL_URL) or pass --manifest <path>.`,
      64,
    );
  }
  if (releaseSource.authPolicy !== undefined && releaseSource.authPolicy !== 'quorum') {
    throw failure('verify_quorum_required', 'Platform verification requires a quorum-authenticated release channel.');
  }
  const viewName = `channel/${normalizedChannel}`;
  const pin = { ...releaseSource, viewName, authPolicy: /** @type {const} */ ('quorum') };
  const snapshot = await readWorkspaceReleaseChannel(pin, {
    workspace,
    keys: [PLATFORM_RELEASE_KEY],
    fetcher,
    signal,
    store,
  }).catch(error => {
    throw failure(
      'verify_channel_unavailable',
      `Could not verify ${viewName} from the pinned release log (${error instanceof Error ? error.message : String(error)}).`,
    );
  });
  if (snapshot.lastError || snapshot.staleChannel) {
    throw failure('verify_channel_stale', `Could not verify a current cut for ${viewName}.`);
  }
  if (snapshot.cut.auth.kind !== 'quorum') {
    throw failure('verify_quorum_required', 'Platform verification requires a quorum-authenticated release channel.');
  }
  const rawEntry = snapshot.entries.get(PLATFORM_RELEASE_KEY);
  const { parseReleaseChannelEntry, readVerifiedReleaseContent } = await import('@tendriller/core/upstream');
  const entry = rawEntry ? parseReleaseChannelEntry(rawEntry) : null;
  if (!entry) {
    throw failure(
      'verify_platform_entry_missing',
      `No signed ${PLATFORM_RELEASE_KEY} entry found on ${viewName}. This release log has not recorded platform file hashes yet.`,
    );
  }
  if (entry.revoked === true) {
    throw failure('verify_platform_revoked', `The signed platform release (${entry.version ?? 'unknown'}) on ${viewName} has been revoked.`);
  }
  if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(entry.sha256) || typeof entry.commitSha !== 'string' || !/^[a-f0-9]{40}$/u.test(entry.commitSha)) {
    throw failure('verify_platform_entry_invalid', `Malformed ${PLATFORM_RELEASE_KEY} entry on ${viewName}.`);
  }

  /** @type {Uint8Array | null} */
  let bytes = null;
  let manifestSource = 'release-log-cas';
  if (typeof entry.treeRoot === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(entry.treeRoot)) {
    try {
      bytes = await readVerifiedReleaseContent(pin, entry.treeRoot, { fetcher, signal, maxBytes: MAX_MANIFEST_BYTES });
    } catch (error) {
      if (signal?.aborted) throw error;
      bytes = null;
    }
  }
  if (!bytes && Array.isArray(entry.urls)) {
    for (const url of entry.urls) {
      if (typeof url !== 'string') continue;
      let parsedUrl;
      try { parsedUrl = new URL(url); } catch { continue; }
      if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsedUrl.hostname))) continue;
      try {
        const res = await fetchBytes(fetcher, parsedUrl.href, signal, MAX_MANIFEST_BYTES);
        if (res.ok && sha256Hex(res.bytes) === entry.sha256) {
          bytes = res.bytes;
          manifestSource = parsedUrl.href;
          break;
        }
      } catch (error) {
        if (signal?.aborted) throw error;
      }
    }
  }
  if (!bytes) {
    throw failure('verify_manifest_unavailable', `Could not fetch platform-manifest.json matching signed SHA-256 ${entry.sha256} from the release log or its release URLs.`);
  }
  const parsed = parsePlatformManifest(bytes, { expectedSha256: entry.sha256 });
  if (parsed.manifest.sourceCommit !== entry.commitSha || parsed.manifest.version !== entry.version) {
    throw failure('verify_manifest_mismatch', 'Signed platform-manifest.json does not match the release log commitSha or version.');
  }
  return {
    ...parsed,
    channel: normalizedChannel,
    cut: snapshot.cut,
    entry,
    manifestSource,
    verifiedFrom: /** @type {const} */ ('release-channel'),
  };
}

/**
 * Load a local `platform-manifest.json` from a file path or a built Tendriller directory.
 * @param {string} pathOrDir
 */
export async function loadLocalPlatformManifest(pathOrDir) {
  const full = resolve(pathOrDir);
  const info = await stat(full).catch(() => null);
  if (!info) throw failure('verify_local_manifest_missing', `Not found: ${pathOrDir}`, 64);
  let file = full;
  let rootDir = null;
  if (info.isDirectory()) {
    rootDir = full;
    const candidates = [
      join(full, 'server/public/_tendril/platform-manifest.json'),
      join(full, 'dist/platform-manifest.json'),
      join(full, 'platform-manifest.json'),
    ];
    const found = candidates.find(candidate => existsSync(candidate));
    if (!found) {
      throw failure('verify_local_manifest_missing', `No platform-manifest.json found under ${pathOrDir}. Run npm run build first.`, 64);
    }
    file = found;
  }
  const bytes = new Uint8Array(await readFile(file));
  const parsed = parsePlatformManifest(bytes);
  return { ...parsed, file, rootDir, verifiedFrom: /** @type {const} */ ('local-manifest') };
}

/** Map a served platform URL path to its built file under `<buildDir>/server/public/`. @param {string} buildDir @param {string} runtimeId @param {string} urlPath */
function diskPathForPlatformFile(buildDir, runtimeId, urlPath) {
  const pub = join(buildDir, 'server/public');
  if (urlPath === '/verify/') return join(pub, 'verify/index.html');
  if (urlPath === '/_tendril/receipt-verifier.wasm' || urlPath === '/_tendril/receipt-verifier-metered.wasm') {
    return join(pub, 'verify/receipt-verifier.wasm');
  }
  if (urlPath.startsWith('/_tendril/sdk/')) {
    return join(pub, '_tendril/runtime', runtimeId, 'sdk', urlPath.slice('/_tendril/sdk/'.length));
  }
  return join(pub, urlPath.slice(1));
}

/**
 * Compare a local build directory against an expected (e.g., release-log signed) platform manifest,
 * checking both `platform-manifest.json` and every file on disk under `server/public/`.
 * @param {string} buildDir
 * @param {PlatformManifest} expectedManifest
 * @param {string} expectedSha256
 */
export async function verifyLocalBuild(buildDir, expectedManifest, expectedSha256) {
  const local = await loadLocalPlatformManifest(buildDir);
  const diff = comparePlatformManifests(expectedManifest, local.manifest);
  /** @type {{ path: string, reason: string }[]} */
  const fileMismatches = [];
  const rootDir = local.rootDir ?? resolve(buildDir);
  if (existsSync(join(rootDir, 'server/public'))) {
    for (const [urlPath, expected] of Object.entries(expectedManifest.files)) {
      const diskPath = diskPathForPlatformFile(rootDir, expectedManifest.runtimeId, urlPath);
      const bytes = await readFile(diskPath).catch(() => null);
      if (!bytes) {
        fileMismatches.push({ path: urlPath, reason: 'missing on disk' });
        continue;
      }
      const actualHash = sha256Hex(bytes);
      if (bytes.byteLength !== expected.size || actualHash !== expected.sha256) {
        fileMismatches.push({ path: urlPath, reason: `expected ${expected.sha256.slice(0, 12)} (${expected.size} B), got ${actualHash.slice(0, 12)} (${bytes.byteLength} B)` });
      }
    }
  }
  const ok = local.sha256 === expectedSha256 && diff.ok && fileMismatches.length === 0;
  return {
    ok,
    buildDir: rootDir,
    expectedSha256,
    localSha256: local.sha256,
    fileCount: Object.keys(expectedManifest.files).length,
    differences: diff.differences,
    fileMismatches,
  };
}

/**
 * Run an async task over items with bounded concurrency.
 * @template T, R
 * @param {readonly T[]} items @param {number} concurrency @param {(item: T) => Promise<R>} fn @returns {Promise<R[]>}
 */
async function mapBounded(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Fetch and compare all served platform files (and, on verified pages, the HTML document + CSP)
 * from a live Tendriller service or page URL against a verified platform manifest.
 * @param {{
 *   targetUrl: string,
 *   expected: { manifest: PlatformManifest, sha256: string, verifiedFrom: string, channel?: string, manifestSource?: string, cut?: unknown },
 *   originKind?: 'service' | 'page',
 *   includeAliases?: boolean,
 *   requireVerifiedPage?: boolean,
 *   fetcher?: typeof fetch,
 *   signal?: AbortSignal,
 *   concurrency?: number,
 * }} options
 */
export async function verifyServedPlatform({
  targetUrl,
  expected,
  originKind,
  includeAliases = false,
  requireVerifiedPage = false,
  fetcher = globalThis.fetch,
  signal,
  concurrency = DEFAULT_CONCURRENCY,
}) {
  let parsedUrl;
  try { parsedUrl = new URL(targetUrl); } catch {
    throw failure('verify_invalid_url', `Invalid URL: ${targetUrl}`, 64);
  }
  if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsedUrl.hostname))) {
    throw failure('verify_invalid_url', 'Target URL must use https:// (or http:// on loopback).', 64);
  }
  const origin = parsedUrl.origin;
  const keyedMatch = /^(\/s\/[a-z2-7]{26}\/)/u.exec(parsedUrl.pathname);
  const pageBase = keyedMatch ? keyedMatch[1] : '/';

  /** @type {Record<string, unknown> | null} */
  let readinessBody = null;
  let detectedKind = originKind;
  if (!detectedKind) {
    if (keyedMatch) {
      detectedKind = 'page';
    } else {
      const probe = await fetcher(`${origin}/api/readiness`, { redirect: 'manual', credentials: 'omit', cache: 'no-store', signal }).catch(() => null);
      if (probe && probe.ok) {
        const json = await probe.json().catch(() => null);
        if (json && typeof json === 'object' && json.serviceOrigin === origin && json.schemaVersion === 1) {
          detectedKind = 'service';
          readinessBody = json;
        }
      } else {
        await probe?.body?.cancel().catch(() => {});
      }
      detectedKind ??= 'page';
    }
  }

  /** @type {string[]} */
  const problems = [];

  // 1. Check the host's served /_tendril/platform-manifest.json
  let manifestMatch = false;
  let servedManifestSha256 = null;
  try {
    const res = await fetchBytes(fetcher, `${origin}/_tendril/platform-manifest.json`, signal, MAX_MANIFEST_BYTES);
    if (!res.ok) {
      problems.push(`/_tendril/platform-manifest.json returned HTTP ${res.status}.`);
    } else {
      servedManifestSha256 = sha256Hex(res.bytes);
      manifestMatch = servedManifestSha256 === expected.sha256;
      if (!manifestMatch) {
        problems.push(`/_tendril/platform-manifest.json SHA-256 mismatch: expected ${expected.sha256}, got ${servedManifestSha256}.`);
      }
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    problems.push(`Failed to fetch /_tendril/platform-manifest.json: ${error instanceof Error ? error.message : String(error)}`);
  }

  // 2. On a service origin, check /api/readiness build identity
  /** @type {Record<string, unknown> | null} */
  let readinessCheck = null;
  if (detectedKind === 'service') {
    if (!readinessBody) {
      const res = await fetcher(`${origin}/api/readiness`, { redirect: 'error', credentials: 'omit', cache: 'no-store', signal }).catch(() => null);
      if (res?.ok) readinessBody = await res.json().catch(() => null);
      else await res?.body?.cancel().catch(() => {});
    }
    const build = /** @type {{ runtimeId?: string, platformId?: string | null, sourceCommit?: string | null, coreRelease?: string } | null} */ (
      readinessBody && typeof readinessBody === 'object' ? readinessBody.build : null
    );
    if (!build) {
      problems.push('/api/readiness did not return a valid build identity.');
      readinessCheck = { ok: false };
    } else {
      const rProblems = [];
      if (build.runtimeId !== expected.manifest.runtimeId) {
        rProblems.push(`readiness build.runtimeId (${build.runtimeId}) != expected (${expected.manifest.runtimeId})`);
      }
      if (build.platformId !== expected.sha256) {
        rProblems.push(`readiness build.platformId (${build.platformId ?? 'missing'}) != expected (${expected.sha256})`);
      }
      if (build.sourceCommit !== null && build.sourceCommit !== undefined && build.sourceCommit !== expected.manifest.sourceCommit) {
        rProblems.push(`readiness build.sourceCommit (${build.sourceCommit}) != expected (${expected.manifest.sourceCommit})`);
      }
      problems.push(...rProblems);
      readinessCheck = {
        ok: rProblems.length === 0,
        coreRelease: build.coreRelease ?? null,
        runtimeId: build.runtimeId ?? null,
        platformId: build.platformId ?? null,
        sourceCommit: build.sourceCommit ?? null,
      };
    }
  }

  // 3. Fetch and SHA-256-verify every served platform file for this origin kind
  const targets = platformPathsForOrigin(expected.manifest, detectedKind, { pageBase, includeAliases });
  /** @type {{ path: string, expectedSha256: string, actualSha256: string, expectedSize: number, actualSize: number }[]} */
  const mismatchedFiles = [];
  /** @type {{ path: string, status: number | null, error?: string }[]} */
  const missingFiles = [];
  let checkedFiles = 0;

  await mapBounded(targets, concurrency, async item => {
    const url = `${origin}${item.requestPath}`;
    try {
      const res = await fetchBytes(fetcher, url, signal, MAX_PLATFORM_FILE_BYTES);
      if (!res.ok) {
        missingFiles.push({ path: item.requestPath, status: res.status });
        return;
      }
      const actualHash = sha256Hex(res.bytes);
      checkedFiles++;
      if (actualHash !== item.record.sha256 || res.bytes.byteLength !== item.record.size) {
        mismatchedFiles.push({
          path: item.requestPath,
          expectedSha256: item.record.sha256,
          actualSha256: actualHash,
          expectedSize: item.record.size,
          actualSize: res.bytes.byteLength,
        });
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      missingFiles.push({ path: item.requestPath, status: null, error: error instanceof Error ? error.message : String(error) });
    }
  });

  for (const miss of missingFiles) {
    problems.push(`Missing platform file ${miss.path}: ${miss.status !== null ? `HTTP ${miss.status}` : miss.error ?? 'fetch failed'}.`);
  }
  for (const mismatch of mismatchedFiles) {
    problems.push(
      `Platform file mismatch at ${mismatch.path}: expected sha256=${mismatch.expectedSha256} (${mismatch.expectedSize} B), got sha256=${mismatch.actualSha256} (${mismatch.actualSize} B).`,
    );
  }

  // 4. On a page URL, inspect the HTML document + CSP when publicly readable
  /** @type {Record<string, unknown> | null} */
  let documentCheck = null;
  if (detectedKind === 'page') {
    const res = await fetcher(parsedUrl.href, { redirect: 'manual', credentials: 'omit', cache: 'no-store', signal }).catch(error => {
      if (signal?.aborted) throw error;
      return null;
    });
    if (!res) {
      if (requireVerifiedPage) problems.push(`Could not fetch page document at ${parsedUrl.href}.`);
      documentCheck = { status: null, verifiedPage: false };
    } else if (res.status === 200 && (res.headers.get('content-type') ?? '').toLowerCase().includes('text/html')) {
      const html = await res.text();
      const csp = res.headers.get('content-security-policy');
      const checked = verifyVerifiedDocument(html, csp, origin, pageBase, expected.manifest);
      documentCheck = { status: 200, ...checked };
      if (checked.verifiedPage || requireVerifiedPage) {
        problems.push(...checked.problems);
      }
    } else {
      await res.body?.cancel().catch(() => {});
      documentCheck = { status: res.status, verifiedPage: false };
      if (requireVerifiedPage) {
        problems.push(`Expected a publicly readable verified page document (HTTP 200 text/html), got HTTP ${res.status}.`);
      }
    }
  }

  return {
    ok: problems.length === 0,
    target: parsedUrl.href,
    originKind: detectedKind,
    verifiedFrom: expected.verifiedFrom,
    ...(expected.channel ? { channel: expected.channel } : {}),
    ...(expected.manifestSource ? { manifestSource: expected.manifestSource } : {}),
    sourceCommit: expected.manifest.sourceCommit,
    version: expected.manifest.version,
    runtimeId: expected.manifest.runtimeId,
    platformId: expected.sha256,
    servedManifestSha256,
    manifestMatch,
    totalFiles: targets.length,
    checkedFiles,
    missingFiles,
    mismatchedFiles,
    ...(readinessCheck ? { readiness: readinessCheck } : {}),
    ...(documentCheck ? { document: documentCheck } : {}),
    problems,
  };
}

/**
 * CLI entry point for `tendril verify`.
 * @param {string[]} args
 * @param {import('./args.mjs').Flags} flags
 * @param {{ workspace?: ChannelWorkspace | null, defaultServer?: string | null, env?: NodeJS.ProcessEnv, fetcher?: typeof fetch, signal?: AbortSignal, store?: CutStore }} [options]
 */
export async function verifyPlatformCommand(args, flags, { workspace = null, defaultServer = null, env = process.env, fetcher = globalThis.fetch, signal, store } = {}) {
  const targetUrl = args[0] ?? (typeof flags.server === 'string' ? flags.server : env.TENDRIL_SERVER) ?? defaultServer ?? null;
  const channelLogId = typeof flags['channel-log-id'] === 'string' ? flags['channel-log-id'].trim() : null;
  const channelUrl = typeof flags['channel-url'] === 'string' ? flags['channel-url'].trim() : null;
  if (Boolean(channelLogId) !== Boolean(channelUrl)) {
    throw failure('verify_channel_flags', 'Pass both --channel-log-id and --channel-url together.', 64);
  }
  const explicitSource = channelLogId && channelUrl ? { logId: channelLogId, logUrl: channelUrl } : null;
  const releaseSource = explicitSource ?? workspaceReleaseChannel(workspace, env);

  const manifestPath = typeof flags.manifest === 'string' ? flags.manifest : null;
  const compareBuildDir = typeof flags['compare-build'] === 'string' ? flags['compare-build'] : null;

  if (!targetUrl && !compareBuildDir && !manifestPath) {
    throw failure(
      'verify_target_required',
      'Pass a Tendriller service or page URL to verify (e.g. `tendril verify https://tendriller.dev`), or pass `--compare-build <dir>` to compare a local build against the pinned release log.',
      64,
    );
  }

  let expected;
  if (manifestPath && !releaseSource) {
    expected = await loadLocalPlatformManifest(manifestPath);
  } else if (releaseSource) {
    expected = await loadPlatformManifestFromReleaseChannel(releaseSource, {
      channel: typeof flags.channel === 'string' ? flags.channel : undefined,
      workspace,
      store,
      fetcher,
      signal,
    });
  } else {
    throw failure(
      'release_channel_unconfigured',
      'Pin a release log (--channel-log-id <64-hex> --channel-url <https://…/_tendril/log>, workspace releaseChannel, or TENDRIL_RELEASE_CHANNEL_LOG_ID/URL), or pass --manifest <path> to compare against a local build. (Inspect <service>/api/release-channel out-of-band to find a service\'s log pin.)',
      64,
    );
  }

  let localBuild = null;
  const buildToCompare = compareBuildDir ?? (manifestPath && releaseSource ? manifestPath : null);
  if (buildToCompare) {
    localBuild = await verifyLocalBuild(buildToCompare, expected.manifest, expected.sha256);
  }

  let remote = null;
  if (targetUrl) {
    remote = await verifyServedPlatform({
      targetUrl,
      expected,
      includeAliases: Boolean(flags['include-aliases']),
      requireVerifiedPage: Boolean(flags['require-verified-page']),
      fetcher,
      signal,
    });
  }

  const ok = (remote ? remote.ok : true) && (localBuild ? localBuild.ok : true);
  const report = {
    ok,
    verifiedFrom: expected.verifiedFrom,
    ...('channel' in expected && expected.channel ? { channel: expected.channel } : {}),
    sourceCommit: expected.manifest.sourceCommit,
    version: expected.manifest.version,
    runtimeId: expected.manifest.runtimeId,
    platformId: expected.sha256,
    ...(remote ? { remote } : {}),
    ...(localBuild ? { localBuild } : {}),
  };
  if (!ok) {
    const summary = [
      ...(remote?.problems ?? []),
      ...(localBuild?.differences ?? []),
      ...(localBuild?.fileMismatches?.map(m => `local file ${m.path}: ${m.reason}`) ?? []),
    ];
    throw failure('PLATFORM_VERIFICATION_FAILED', summary[0] ?? 'Platform verification failed.', 1, { report });
  }
  return report;
}
