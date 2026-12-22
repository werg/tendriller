/**
 * Upstream template lineage, verified inspection, agent-free fast-forward upgrades,
 * and generalized cross-log watcher integration.
 *
 * Works identically in browsers and Node (zero `node:*` imports).
 * Security invariants:
 * - Untrusted host hints NEVER decide what to install; they only trigger Layer-1 verification.
 * - Pinned `upstream.logId` and monotonic revisions are enforced (`UPSTREAM_LOG_ID_MISMATCH`,
 *   `UPSTREAM_DOWNGRADE_REFUSED`).
 * - Every downloaded release asset is SHA-256 verified before signing or publishing.
 * - Paranoid pages NEVER register host watches or consume host hints (direct polling only).
 */
import { bindUpstreamDescriptor, assertUpstreamApplicable } from './upstream-proof.mjs';
import { logReleaseHistory, preparePublication, publicationFileHash, releaseFileRecord, uploadReleaseAssets } from './publication.mjs';
import { createSourceRepo, normalizeSourcePath, redactGitRemoteUrl } from '../contract/source.mjs';
import { normalizeReleaseChannelSource, readVerifiedReleaseEntry } from './release-channel.mjs';

export { normalizeReleaseChannelSource, readVerifiedReleaseChannel, readVerifiedReleaseEntry } from './release-channel.mjs';

const LOG_ID_RE = /^[0-9a-f]{64}$/u;
const GIT_SHA_RE = /^[0-9a-f]{40}$/u;
const HEX64_RE = /^[0-9a-f]{64}$/u;
const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u;
const TEMPLATE_KEY_RE = /^template\/[a-z0-9][a-z0-9._/-]{0,117}$/u;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_RELEASE_FILE_BYTES = 32 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const fail = (code, message, detail = {}) => Object.assign(new Error(message), { code, ...detail });

function isAllowedHttpUrl(raw) {
  try {
    const u = new URL(String(raw));
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) return true;
    return false;
  } catch { return false; }
}

function escapeHtml(text) {
  return String(text).replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;');
}

/** Validate and normalize an upstream template specification. */
export function normalizeUpstreamSpec(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const url = typeof raw.url === 'string' ? redactGitRemoteUrl(raw.url.trim()) : '';
  if (!url || !isAllowedHttpUrl(url)) return null;
  const kind = raw.kind === 'home-bundle' || url.endsWith('/_tendril/home-bundle/manifest.json')
    ? 'home-bundle'
    : 'tendril';
  const branch = typeof raw.branch === 'string' && raw.branch.trim() ? raw.branch.trim() : 'main';
  const logId = typeof raw.logId === 'string' && LOG_ID_RE.test(raw.logId) ? raw.logId : null;
  const baseCommitSha = typeof raw.baseCommitSha === 'string' && GIT_SHA_RE.test(raw.baseCommitSha) ? raw.baseCommitSha : null;
  const baseReleaseRev = Number.isInteger(raw.baseReleaseRev) && raw.baseReleaseRev >= 0 ? raw.baseReleaseRev : null;
  const baseTreeRoot = typeof raw.baseTreeRoot === 'string' && raw.baseTreeRoot.startsWith('cas:sha256-') ? raw.baseTreeRoot : null;
  const bundleHash = typeof raw.bundleHash === 'string' && HEX64_RE.test(raw.bundleHash) ? raw.bundleHash : null;
  const version = typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : null;
  const sourceCommit = typeof raw.sourceCommit === 'string' && GIT_SHA_RE.test(raw.sourceCommit) ? raw.sourceCommit : null;
  const policy = raw.policy === 'auto' || raw.policy === 'auto-ff' || raw.policy === 'prompt' || raw.policy === 'manual' ? raw.policy : 'auto';
  const releaseChannel = normalizeReleaseChannelSource(raw.releaseChannel == null ? null : {
    ...raw.releaseChannel,
    viewName: raw.releaseChannel.viewName ?? raw.channel,
  });
  const releaseKey = raw.releaseKey ?? 'template/home';
  if (!TEMPLATE_KEY_RE.test(releaseKey)) throw fail('UPSTREAM_RELEASE_KEY_INVALID', 'The release key must name a template.');
  const channel = releaseChannel?.viewName ?? (typeof raw.channel === 'string' && /^channel\/[a-z0-9][a-z0-9._-]{0,63}$/u.test(raw.channel.trim())
    ? raw.channel.trim()
    : 'channel/production');
  const trustedSigners = Array.isArray(raw.trustedSigners)
    ? raw.trustedSigners.filter(s => typeof s === 'string' && s.length >= 64)
    : [];
  return Object.freeze({
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'upstream',
    kind,
    url,
    logId,
    branch,
    channel,
    releaseChannel,
    releaseKey,
    baseCommitSha,
    baseReleaseRev,
    baseTreeRoot,
    bundleHash,
    manifestHash: typeof raw.manifestHash === 'string' && HEX64_RE.test(raw.manifestHash) ? raw.manifestHash : null,
    version,
    sourceCommit,
    policy,
    trustedSigners,
  });
}

/** Resolve the effective upstream spec from `source` (`tendril.json` + refs) or `configuration.params.upstream`. */
export async function resolveConfiguredUpstream(session, { upstream = null, configuration = null, serviceOrigin = null } = {}) {
  const domBundleCommit = typeof globalThis.document?.querySelector === 'function'
    ? globalThis.document.querySelector('meta[name="tendriller-bundle-commit"]')?.getAttribute('content')?.trim() || null
    : null;
  const withDomCommit = spec => {
    if (!spec) return null;
    if (spec.kind === 'home-bundle' && !spec.sourceCommit && !spec.bundleHash && domBundleCommit && GIT_SHA_RE.test(domBundleCommit)) {
      return normalizeUpstreamSpec({ ...spec, sourceCommit: domBundleCommit, baseCommitSha: domBundleCommit });
    }
    return spec;
  };
  if (upstream) return withDomCommit(normalizeUpstreamSpec(upstream));
  if (session) {
    let fromSource = null;
    try { fromSource = await createSourceRepo(session).upstream(); } catch { /* source topic optional */ }
    if (fromSource) return withDomCommit(normalizeUpstreamSpec(fromSource));
  }
  const paramUpstream = configuration?.params?.upstream;
  if (paramUpstream) return withDomCommit(normalizeUpstreamSpec(paramUpstream));
  // Hosted & self-hosted Homes without an explicit upstream still track the host's Home bundle manifest
  // (including pre-upstream Homes once accountOverview supplies serviceOrigin).
  const effectiveOrigin = serviceOrigin || configuration?.serviceOrigin || null;
  if (configuration?.params?.scope && effectiveOrigin) {
    const origin = String(effectiveOrigin).replace(/\/+$/u, '');
    return withDomCommit(normalizeUpstreamSpec({
      name: 'official-home',
      kind: 'home-bundle',
      url: `${origin}/_tendril/home-bundle/manifest.json`,
      ...(domBundleCommit && GIT_SHA_RE.test(domBundleCommit) ? { sourceCommit: domBundleCommit, baseCommitSha: domBundleCommit } : {}),
      policy: 'auto',
    }));
  }
  return null;
}

/**
 * Fetch an upstream template's current release descriptor: a host-seeded
 * `tendriller-home-bundle/v1` manifest, or a public Tendril page's release read from its page log
 * (`kind: 'tendril'`).
 */
export async function fetchUpstreamDescriptor(upstream, /** @type {{ fetcher?: typeof fetch, signal?: AbortSignal, store?: any }} */ { fetcher = globalThis.fetch, signal, store } = {}) {
  if (!upstream) throw fail('UPSTREAM_REQUIRED', 'Upstream specification is required.');
  let release = null;
  if (upstream.releaseChannel) {
    ({ entry: release } = await readVerifiedReleaseEntry(upstream.releaseChannel, {
      key: upstream.releaseKey, fetcher, signal, store,
    }));
    if (release.revoked) throw fail('UPSTREAM_RELEASE_REVOKED', 'The release channel revoked this template.');
    if (!CAS_REF_RE.test(release.treeRoot ?? '')) {
      throw fail('UPSTREAM_TREE_ROOT_REQUIRED', 'The verified template entry must pin the release tree.');
    }
  }
  if (upstream.kind !== 'home-bundle') return fetchTendrilUpstream(upstream, { fetcher, signal, channelRelease: release });

  const pinnedManifestHash = release ? release.manifestHash : upstream.manifestHash;
  if (typeof pinnedManifestHash !== 'string' || !HEX64_RE.test(pinnedManifestHash)) {
    throw fail('UPSTREAM_MANIFEST_HASH_REQUIRED', 'Home-bundle manifests require an independently pinned SHA-256 digest.');
  }
  // The host can serve the bytes, but a response that differs from the signed pin cannot authorize an upgrade.
  const res = await fetcher(upstream.url, { headers: { Accept: 'application/json' }, credentials: 'omit', signal });
  if (!res.ok) throw fail('UPSTREAM_FETCH_FAILED', `Upstream manifest request failed (${res.status}).`, { status: res.status });
  const manifestBytes = await boundedResponseBytes(res, MAX_MANIFEST_BYTES);
  if (await publicationFileHash(manifestBytes) !== pinnedManifestHash) {
    // The host's manifest comes along only as its claim (never evidence): inspectUpstream uses it to
    // tell a host serving this page's own build ahead of the channel from an unrelated manifest
    let hostManifest = null;
    try { hostManifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)); } catch { /* malformed */ }
    throw fail('UPSTREAM_MANIFEST_HASH_MISMATCH', 'The release manifest does not match the independently pinned artifact hash.', {
      ...(release ? { release } : {}),
      ...(hostManifest && typeof hostManifest === 'object' && !Array.isArray(hostManifest) ? { hostManifest } : {}),
    });
  }
  const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes));
  if (manifest?.format !== 'tendriller-home-bundle/v1' || !Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw fail('UPSTREAM_MANIFEST_INVALID', 'Upstream manifest is not a valid tendriller-home-bundle/v1 document.');
  }
  const pinnedTreeRoot = release?.treeRoot ?? null;
  if (pinnedTreeRoot && manifest.treeRoot && manifest.treeRoot !== pinnedTreeRoot) {
    throw fail('UPSTREAM_TREE_ROOT_MISMATCH', 'The release manifest treeRoot differs from the verified release entry.');
  }
  const treeRoot = pinnedTreeRoot ?? manifest.treeRoot ?? null;
  if (treeRoot && !CAS_REF_RE.test(treeRoot)) throw fail('UPSTREAM_MANIFEST_INVALID', 'Invalid release tree ref.');
  const baseDir = new URL('./', upstream.url).href;
  const paths = new Set();
  const files = manifest.files.map(f => {
    const path = normalizeSourcePath(f.path);
    const hash = f.sha256 ?? f.hash;
    if (path !== f.path || paths.has(path) || !HEX64_RE.test(hash ?? '') ||
        !Number.isSafeInteger(f.size) || f.size < 0 || f.size > MAX_RELEASE_FILE_BYTES) {
      throw fail('UPSTREAM_MANIFEST_INVALID', `Invalid or duplicated manifest file ${path}.`);
    }
    paths.add(path);
    const url = new URL(path.split('/').map(encodeURIComponent).join('/'), baseDir);
    return { path, type: String(f.type || 'application/octet-stream'), size: f.size, hash, url: url.href };
  });
  const entry = String(manifest.entry || 'index.html');
  if (!paths.has(entry) || entry === 'configuration.json') throw fail('UPSTREAM_MANIFEST_INVALID', 'Manifest entry is missing.');
  const bundleHash = typeof manifest.bundleHash === 'string' && HEX64_RE.test(manifest.bundleHash)
    ? manifest.bundleHash
    : await publicationFileHash(encoder.encode(JSON.stringify(files.map(f => [f.path, f.hash]))));
  return bindUpstreamDescriptor({
    kind: 'home-bundle',
    logId: null,
    branch: upstream.branch,
    revision: release?.seq ?? (Number.isSafeInteger(manifest.revision) ? manifest.revision : null),
    version: release?.version ?? (typeof manifest.version === 'string' ? manifest.version : null),
    sourceCommit: release?.commitSha ?? (typeof manifest.sourceCommit === 'string' ? manifest.sourceCommit : null),
    bundleHash,
    treeRoot,
    derivation: typeof manifest.derivation === 'string' ? manifest.derivation : null,
    signer: null,
    runtime: null,
    entry,
    files,
    changelog: Array.isArray(manifest.changelog) ? manifest.changelog.map(String) : [],
    verified: true,
  }, { source: upstream.logId, url: upstream.url }, upstream);
}

/**
 * Another Tendril page's release, read from its public page log without signing in
 * (`openPublicLog`: every statement and fact verified, starting from the page's newest checkpoint).
 * The release register names each file's hash, size and type; the bytes come from the page's served
 * release and are checked against those hashes when applied. `trustedSigners` (when set) names
 * the devices whose releases this page takes.
 */
async function fetchTendrilUpstream(upstream, { fetcher, signal, channelRelease }) {
  const pageUrl = new URL('./', upstream.url).href;
  const doFetch = (input, init = {}) => fetcher(input, { ...init, ...(signal ? { signal } : {}) });
  let logId = upstream.logId;
  if (logId === null) {
    const res = await doFetch(new URL('_tendril/log/page', pageUrl).href, { headers: { Accept: 'application/json' }, credentials: 'omit' });
    if (!res.ok) throw fail('UPSTREAM_FETCH_FAILED', `The upstream page did not answer for its log (${res.status}).`, { status: res.status });
    logId = (await res.json())?.logId ?? null;
    if (!LOG_ID_RE.test(logId ?? '')) throw fail('UPSTREAM_FETCH_FAILED', 'The upstream page has no page log yet.');
  }
  const { openPublicLog } = await import('./log-public-reader.mjs');
  let reader;
  try {
    reader = await openPublicLog(pageUrl, logId, { fetch: doFetch });
  } catch (error) {
    if (error?.code === 'PUBLIC_LOG_PRIVATE') throw fail('UPSTREAM_PRIVATE', 'The upstream page is private: only a public page can be followed as an upstream.');
    throw error;
  }
  try {
    const registers = reader.app.session.authority?.latest().registers;
    const release = registers?.releases?.get(upstream.branch) ?? null;
    if (!release) throw fail('UPSTREAM_RELEASE_MISSING', `The upstream page has no release on branch ${upstream.branch}.`);
    if (channelRelease && release.treeRoot !== channelRelease.treeRoot) {
      throw fail('UPSTREAM_TREE_ROOT_MISMATCH', 'The upstream page release differs from the verified release entry.');
    }
    if (upstream.trustedSigners.length > 0 && !upstream.trustedSigners.includes(release.author)) {
      throw fail('UPSTREAM_SIGNER_UNTRUSTED', 'The upstream release was published by a device this page does not trust (trustedSigners).');
    }
    const defaultBranch = registers.routes?.get('default') ?? 'main';
    const base = upstream.branch === defaultBranch ? pageUrl : new URL(`~${encodeURIComponent(upstream.branch)}/`, pageUrl).href;
    const files = Object.entries(release.files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, f]) => ({
      path, type: String(f.type || 'application/octet-stream'), size: Number(f.size || 0), hash: String(f.hash), url: new URL(path, base).href,
    }));
    const descriptor = {
      kind: 'tendril',
      logId,
      branch: upstream.branch,
      revision: channelRelease?.seq ?? reader.app.session.authority?.latestTimeMs ?? null,
      version: channelRelease?.version ?? null,
      sourceCommit: channelRelease?.commitSha ?? null,
      bundleHash: await publicationFileHash(encoder.encode(JSON.stringify(files.map(f => [f.path, f.hash])))),
      treeRoot: release.treeRoot ?? null,
      derivation: null,
      signer: release.author ?? null,
      runtime: null,
      entry: String(release.entry || 'index.html'),
      files,
      changelog: [],
      verified: true,
    };
    return bindUpstreamDescriptor(descriptor, { source: upstream.logId, url: upstream.url }, upstream);
  } finally {
    await reader.close();
  }
}

async function boundedResponseBytes(response, maximum) {
  const declared = Number(response.headers.get('content-length'));
  if (declared > maximum) throw fail('UPSTREAM_WITNESS_LIMIT', 'The source evidence exceeds the download limit.');
  const reader = response.body?.getReader();
  if (!reader) throw fail('UPSTREAM_HISTORY_REQUIRED');
  const chunks = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) throw fail('UPSTREAM_WITNESS_LIMIT', 'The source evidence exceeds the download limit.');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

/**
 * Inspect upstream vs local page state and classify whether an agent-free fast-forward
 * upgrade is safe, whether the page has diverged (requiring an agent merge), or is blocked.
 */
export async function inspectUpstream(session, /** @type {{ upstream?: any, configuration?: any, serviceOrigin?: any, fetcher?: typeof fetch, signal?: AbortSignal, store?: any }} */ { upstream = null, configuration = null, serviceOrigin = null, fetcher = globalThis.fetch, signal, store } = {}) {
  const resolved = await resolveConfiguredUpstream(session, { upstream, configuration, serviceOrigin });
  if (!resolved) {
    return { status: 'none', fastForwardEligible: false, blockedReason: null, upstream: null, remote: null, ahead: 0, behind: 0, changelog: [], verified: false };
  }
  if (resolved.kind === 'home-bundle' && !resolved.releaseChannel && !resolved.manifestHash) {
    return { status: 'blocked', fastForwardEligible: false, blockedReason: 'artifact_pin_required',
      upstream: resolved, remote: null, ahead: 0, behind: 0, changelog: [], verified: false };
  }
  const localTreeRoot = (await currentRelease(session, { branch: resolved.branch }))?.treeRoot ?? null;
  let remote;
  try {
    remote = await fetchUpstreamDescriptor(resolved, { fetcher, signal, store });
  } catch (err) {
    if (err?.code === 'UPSTREAM_MANIFEST_HASH_MISMATCH' && resolved.releaseChannel && err.release) {
      // The host serves a manifest the signed release entry does not pin. Only that signed entry is
      // evidence: what the host's manifest claims never makes the page verified, and never hides a
      // newer signed release behind "up to date".
      const rel = err.release;
      const signed = {
        kind: 'home-bundle',
        branch: resolved.branch,
        revision: rel.seq ?? null,
        version: rel.version ?? null,
        sourceCommit: rel.commitSha ?? null,
        treeRoot: rel.treeRoot ?? null,
        verified: true,
      };
      const settled = (status, extra) => ({ status, fastForwardEligible: false, blockedReason: null, upstream: resolved,
        remote: null, ahead: 0, behind: 0, changelog: [], derivation: null, verified: false, ...extra });
      const alreadyOnSigned = Boolean(
        (resolved.baseTreeRoot && rel.treeRoot && resolved.baseTreeRoot === rel.treeRoot)
        || (localTreeRoot && rel.treeRoot && localTreeRoot === rel.treeRoot)
        || (resolved.sourceCommit && rel.commitSha && resolved.sourceCommit === rel.commitSha)
        || (resolved.baseCommitSha && rel.commitSha && resolved.baseCommitSha === rel.commitSha)
        || (resolved.baseReleaseRev !== null && rel.seq === resolved.baseReleaseRev),
      );
      if (alreadyOnSigned) return settled('up-to-date', { remote: signed, verified: true });
      // A newer signed release this host does not serve (yet): shown as an update that waits for it
      if (resolved.baseReleaseRev !== null && Number.isSafeInteger(rel.seq) && rel.seq > resolved.baseReleaseRev) {
        return settled('blocked', { blockedReason: 'release_not_served', remote: signed, behind: 1 });
      }
      // The host serves the build this page already runs, ahead of the signed channel (its claim:
      // nothing to apply, nothing verified). Current, unverified, with the signed entry beside it.
      const hm = err.hostManifest;
      const hostServesThisBuild = Boolean(hm && (
        (resolved.bundleHash && hm.bundleHash === resolved.bundleHash)
        || (resolved.sourceCommit && hm.sourceCommit === resolved.sourceCommit)
        || (resolved.baseCommitSha && hm.sourceCommit === resolved.baseCommitSha)
        || (localTreeRoot && hm.treeRoot === localTreeRoot)
      ));
      if (hostServesThisBuild) return settled('up-to-date', { awaitingSignedRelease: true, signedRelease: signed });
    }
    throw err;
  }

  // Enforce monotonic revision against pinned baseline (no silent downgrades).
  if (resolved.baseReleaseRev !== null && remote.revision !== null && remote.revision < resolved.baseReleaseRev) {
    throw fail('UPSTREAM_DOWNGRADE_REFUSED', `Upstream revision ${remote.revision} is older than baseline ${resolved.baseReleaseRev}.`);
  }

  // A home-bundle release carries the app's files only: the page binds its programs on the log itself
  // Determine whether remote is newer than local baseline.
  const sameBundle = Boolean(resolved.bundleHash && remote.bundleHash && resolved.bundleHash === remote.bundleHash);
  const sameTree = Boolean(resolved.baseTreeRoot && remote.treeRoot && resolved.baseTreeRoot === remote.treeRoot);
  const sameCommit = Boolean(resolved.sourceCommit && remote.sourceCommit && resolved.sourceCommit === remote.sourceCommit)
    || Boolean(resolved.baseCommitSha && remote.sourceCommit && resolved.baseCommitSha === remote.sourceCommit);
  const sameRev = resolved.baseReleaseRev !== null && remote.revision !== null && resolved.baseReleaseRev === remote.revision;

  const treeMatchesLive = Boolean(localTreeRoot && remote.treeRoot && localTreeRoot === remote.treeRoot);
  const revMatches = sameRev
    && (!resolved.sourceCommit || !remote.sourceCommit || sameCommit)
    && (!resolved.baseTreeRoot || !remote.treeRoot || sameTree);
  if (sameBundle || sameTree || treeMatchesLive || revMatches || (sameCommit && remote.revision === null)) {
    return {
      status: 'up-to-date',
      fastForwardEligible: false,
      blockedReason: null,
      upstream: resolved,
      remote,
      ahead: 0,
      behind: 0,
      changelog: [],
      derivation: remote.derivation,
      verified: remote.verified,
    };
  }

  // Check local `chronolog/source` Git divergence when `source` is initialized.
  let ahead = 0;
  let behind = 1;
  let divStatus = 'fast-forward';
  if (session) {
    try {
      const repo = createSourceRepo(session);
      if (await repo.isInitialized()) {
        const div = await repo.divergence({
          branch: resolved.branch,
          baseSha: resolved.baseCommitSha ?? resolved.sourceCommit,
          upstreamSha: remote.sourceCommit,
        });
        ahead = div.ahead;
        behind = Math.max(div.behind, 1);
        if (div.status === 'diverged') divStatus = 'diverged';
      }
    } catch { /* source optional on Steward-seeded pages without local source commits */ }
  }

  return {
    status: divStatus,
    fastForwardEligible: divStatus === 'fast-forward',
    blockedReason: null,
    upstream: resolved,
    remote,
    ahead,
    behind,
    changelog: remote.changelog,
    derivation: remote.derivation,
    verified: remote.verified,
  };
}

/**
 * Apply a verified agent-free fast-forward upgrade directly in the browser or Node,
 * reusing upstream's verified build outputs (public or re-encrypted in-Worker for private releases).
 */
export async function applyFastForwardUpgrade(session, inspection, /** @type {{ fetcher?: typeof fetch, configuration?: any, pageBaseUrl?: any, encrypted?: boolean, group?: string, branch?: string, publishPublicRelease?: any, onProgress?: any, signal?: AbortSignal }} */ {
  fetcher = globalThis.fetch,
  configuration = null,
  pageBaseUrl = null,
  encrypted = false,
  group = 'default',
  branch = 'main',
  publishPublicRelease = null,
  onProgress = /** @type {(progress: any) => void} */ (() => {}),
  signal,
} = {}) {
  if (!inspection || !inspection.fastForwardEligible || !inspection.remote) {
    const code = inspection?.status === 'diverged' ? 'UPSTREAM_DIVERGED'
      : inspection?.status === 'blocked' ? 'UPSTREAM_BLOCKED'
      : 'UPSTREAM_NOT_FAST_FORWARD';
    throw fail(code, `Cannot fast-forward upgrade (status: ${inspection?.status ?? 'unknown'}).`);
  }
  const { remote, upstream } = inspection;
  await assertUpstreamApplicable(session, upstream, remote);
  onProgress({ step: 'fetch', message: `Downloading ${remote.files.length} verified release files…` });

  const entries = [];
  const original = [];
  const title = configuration?.params?.title || 'My Home';
  for (const file of remote.files) {
    const res = await fetcher(file.url, { signal });
    if (!res.ok) throw fail('UPSTREAM_ASSET_FETCH_FAILED', `Could not download ${file.path} (${res.status}).`);
    let bytes = await boundedResponseBytes(res, MAX_RELEASE_FILE_BYTES);
    if (!HEX64_RE.test(file.hash)) throw fail('UPSTREAM_FILE_HASH_REQUIRED', `Missing signed asset hash for ${file.path}.`);
    if (file.hash) {
      const actualHash = await publicationFileHash(bytes);
      if (actualHash !== file.hash) {
        throw fail('UPSTREAM_FILE_HASH_MISMATCH', `Integrity mismatch for ${file.path}: expected ${file.hash}, got ${actualHash}.`, { path: file.path });
      }
    }
    if (bytes.byteLength !== file.size) throw fail('UPSTREAM_FILE_SIZE_MISMATCH', `Size mismatch for ${file.path}.`);
    original.push({ path: file.path, bytes, type: file.type });
    if (file.path === 'configuration.json') continue;
    if (file.path === 'index.html' && upstream.kind === 'home-bundle') {
      bytes = encoder.encode(decoder.decode(bytes).replaceAll('{{title}}', escapeHtml(title)));
    }
    entries.push({ path: file.path, bytes, type: file.type });
  }

  if (remote.treeRoot && (await preparePublication(original)).treeRoot !== remote.treeRoot) {
    throw fail('UPSTREAM_TREE_ROOT_MISMATCH', 'The verified bytes do not produce the release tree root.');
  }

  // Preserve instance configuration.json while updating params.upstream to the newly applied baseline.
  if (configuration) {
    const nextConfig = {
      ...configuration,
      params: {
        ...(configuration.params ?? {}),
        upstream: {
          name: upstream.name,
          kind: upstream.kind,
          url: upstream.url,
          ...(remote.logId || upstream.logId ? { logId: remote.logId || upstream.logId } : {}),
          branch: upstream.branch,
          channel: upstream.channel,
          ...(upstream.releaseChannel ? { releaseChannel: upstream.releaseChannel, releaseKey: upstream.releaseKey } : {}),
          ...(upstream.manifestHash ? { manifestHash: upstream.manifestHash } : {}),
          ...(remote.sourceCommit ? { sourceCommit: remote.sourceCommit, baseCommitSha: remote.sourceCommit } : {}),
          ...(remote.revision !== null ? { baseReleaseRev: remote.revision } : {}),
          ...(remote.treeRoot ? { baseTreeRoot: remote.treeRoot } : {}),
          ...(remote.bundleHash ? { bundleHash: remote.bundleHash } : {}),
          ...(remote.version ? { version: remote.version } : {}),
          policy: upstream.policy,
          ...(upstream.trustedSigners.length ? { trustedSigners: upstream.trustedSigners } : {}),
          updatedAt: Date.now(),
        },
      },
    };
    entries.push({
      path: 'configuration.json',
      bytes: encoder.encode(JSON.stringify(nextConfig, null, 2) + '\n'),
      type: 'application/json',
    });
  }

  // Capture previous release before upgrading so we can arm the boot-failure rollback watchdog.
  const current = await currentRelease(session, { branch, encrypted, group });
  const previousRelease = current ? { ...current, branch, encrypted, group } : null;

  await assertUpstreamApplicable(session, upstream, remote);
  onProgress({ step: 'publish', message: encrypted ? 'Re-encrypting release for your key group…' : 'Signing and publishing verified release…' });

  const appId = configuration?.applicationId || session?.applicationId || null;
  const finishWithWatchdog = result => {
    if (appId && previousRelease) {
      armUpgradeWatchdog(appId, {
        previousRelease,
        upgradedToRev: result.revision ?? remote.revision ?? null,
        upgradedToTreeRoot: result.treeRoot ?? null,
        upgradedAtMs: Date.now(),
        branch,
        encrypted,
        group,
      });
    }
    return { ...result, previousRelease };
  };

  if (encrypted) {
    // The page's owner seals the files as the group's private content (private releases carry no provenance claim yet)
    const published = await session.extensions.call('privatePub.publish', [{ files: entries, entry: remote.entry || 'index.html', group, branch }], { timeoutMs: 300_000 });
    return finishWithWatchdog({
      upgraded: true,
      mode: 'encrypted',
      revision: published.revision ?? null,
      treeRoot: published.treeRoot ?? null,
      bundleHash: remote.bundleHash,
      commitSha: remote.sourceCommit,
    });
  }

  const prepared = await preparePublication(entries);
  if (typeof publishPublicRelease === 'function') {
    const receipt = await publishPublicRelease({ prepared, remote, upstream, branch });
    return finishWithWatchdog({
      upgraded: true,
      mode: 'public',
      revision: receipt?.revision ?? null,
      treeRoot: prepared.treeRoot,
      bundleHash: remote.bundleHash,
      commitSha: remote.sourceCommit,
    });
  }

  // The page log: the host stores the release's files, then the release is a fact on the log,
  // which the host serves once it settles (a release on the log carries no provenance claim yet)
  if (pageBaseUrl) await uploadLogAssets(pageBaseUrl, prepared.files, prepared.assets, { fetcher, signal });
  await publishLogRelease(session, { branch, entry: remote.entry || 'index.html', treeRoot: prepared.treeRoot, files: prepared.files });

  return finishWithWatchdog({
    upgraded: true,
    mode: 'public',
    revision: null,
    treeRoot: prepared.treeRoot,
    bundleHash: remote.bundleHash,
    commitSha: remote.sourceCommit,
  });
}


/** State a public release on the page log (`publishRelease`, needs `bind`). */
async function publishLogRelease(session, { branch, entry, treeRoot, files }) {
  try {
    await session.publishRelease({ branch, entry, treeRoot, files: releaseFileRecord(files) });
  } catch (error) {
    throw fail('UPSTREAM_PUBLICATION_REJECTED', error?.message || 'The page did not accept the release.', { cause: error });
  }
}

/** POST to the page origin's `_tendril/log/assets` route. */
async function logAssetsRequest(pageBaseUrl, body, { fetcher, signal }) {
  const endpoint = new URL('_tendril/log/assets', pageBaseUrl.endsWith('/') ? pageBaseUrl : `${pageBaseUrl}/`).href;
  const res = await fetcher(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  const reply = await res.json().catch(() => ({}));
  if (!res.ok) throw fail('UPSTREAM_HOST_PUBLISH_FAILED', reply?.error?.message || `Uploading the release files failed (${res.status}).`, { status: res.status });
  return reply;
}

/** Store the release files (`assets`: `{ hash, bytes: base64 }`) the page's host does not hold yet. */
function uploadLogAssets(pageBaseUrl, files, assets, options) {
  return uploadReleaseAssets((_path, init) => logAssetsRequest(pageBaseUrl, init.body, options), files, assets);
}

// ============================================================================
// Item 4: Fearless Upgrades — Boot-Failure Watchdog & 1-Click Rollback
// ============================================================================

const WATCHDOG_PREFIX = 'tendril:upgrade-watchdog:';
export const UPGRADE_WATCHDOG_TTL_MS = 45_000;

function defaultStorage() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

/** Arm a short-lived local watchdog right before reloading after an in-browser upgrade. */
export function armUpgradeWatchdog(appId, record, storage = defaultStorage()) {
  if (!appId || !storage || !record?.previousRelease?.treeRoot) return false;
  try {
    storage.setItem(`${WATCHDOG_PREFIX}${appId}`, JSON.stringify({
      ...record,
      healthy: false,
      armedAtMs: record.upgradedAtMs ?? Date.now(),
    }));
    return true;
  } catch { return false; }
}

/** Read an active boot-failure watchdog (returns null if absent, already healthy, or expired). */
export function readUpgradeWatchdog(appId, { storage = defaultStorage(), nowMs = Date.now(), includeHealthy = false } = {}) {
  if (!appId || !storage) return null;
  try {
    const raw = storage.getItem(`${WATCHDOG_PREFIX}${appId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.previousRelease?.treeRoot) return null;
    if (!includeHealthy && parsed.healthy === true) return null;
    const age = nowMs - Number(parsed.armedAtMs ?? 0);
    if (!includeHealthy && age > UPGRADE_WATCHDOG_TTL_MS) return null;
    return parsed;
  } catch { return null; }
}

/** Mark the freshly upgraded page healthy once it has mounted cleanly without boot errors. */
export function markUpgradeHealthy(appId, storage = defaultStorage()) {
  if (!appId || !storage) return false;
  try {
    const raw = storage.getItem(`${WATCHDOG_PREFIX}${appId}`);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return false;
    storage.setItem(`${WATCHDOG_PREFIX}${appId}`, JSON.stringify({ ...parsed, healthy: true, healthyAtMs: Date.now() }));
    return true;
  } catch { return false; }
}

export function clearUpgradeWatchdog(appId, storage = defaultStorage()) {
  if (!appId || !storage) return;
  try { storage.removeItem(`${WATCHDOG_PREFIX}${appId}`); } catch { /* ignore */ }
}

/**
 * A branch's current release on the page log: its public release register, or (`encrypted`) the
 * key group's private release. Null when the branch has none or the session cannot say.
 */
async function currentRelease(session, { branch = 'main', encrypted = false, group = 'default' } = {}) {
  try {
    if (encrypted) {
      const listed = await session?.extensions?.call?.('privatePub.list', []);
      const entry = listed?.publicationsByGroup?.[group]?.branches?.[branch];
      if (!entry?.current?.treeRoot) return null;
      return { ...entry.current, revision: entry.revision ?? null, version: entry.revision != null ? `v${entry.revision}` : null };
    }
    const release = (await session?.releases?.())?.[branch];
    if (!release?.treeRoot) return null;
    return { revision: null, treeRoot: release.treeRoot, entry: release.entry || 'index.html', files: release.files ?? {}, version: null };
  } catch { return null; }
}

/**
 * The releases a branch held, oldest first: the log's release register as its authority settled
 * it (`branches.history`), or a key group's settled private releases (`privatePub.history`). A
 * session served by a page owner answers through its extensions; an owned log session directly.
 */
async function releaseHistory(session, { branch, encrypted, group }) {
  const call = typeof session?.extensions?.call === 'function' ? (name, args) => session.extensions.call(name, args) : null;
  if (encrypted) return call ? call('privatePub.history', [{ group, branch }]) : [];
  return call ? call('branches.history', [branch]) : logReleaseHistory(session, branch);
}

/**
 * List the earlier releases of a branch available for 1-click rollback, newest first: the page
 * log's release history (public, or a key group's private releases), then the locally retained
 * watchdog baseline. The current release is never one.
 */
export async function listRollbackTargets(session, { branch = 'main', encrypted = false, group = 'default', appId = null, storage = defaultStorage() } = {}) {
  const targets = [];
  const seenRoots = new Set();
  const current = await currentRelease(session, { branch, encrypted, group });
  if (current) seenRoots.add(current.treeRoot);
  let history = [];
  try { history = await releaseHistory(session, { branch, encrypted, group }) ?? []; } catch { /* the log cannot say */ }
  for (let i = history.length - 1; i >= 0; i--) {
    const rel = history[i];
    if (!rel?.treeRoot || seenRoots.has(rel.treeRoot)) continue;
    seenRoots.add(rel.treeRoot);
    targets.push({
      ...(encrypted ? rel : {}),
      revision: rel.revision ?? i + 1,
      treeRoot: rel.treeRoot,
      entry: rel.entry || 'index.html',
      files: rel.files ?? (encrypted ? [] : {}),
      version: `v${rel.revision ?? i + 1}`,
      publishedAtMs: rel.publishedAtMs ?? null,
      branch,
      encrypted,
      group,
    });
  }

  // Also surface the locally retained watchdog baseline (useful immediately after a fast-forward upgrade).
  const wd = appId ? readUpgradeWatchdog(appId, { storage, includeHealthy: true }) : null;
  if (wd?.previousRelease?.treeRoot && !seenRoots.has(wd.previousRelease.treeRoot)) {
    seenRoots.add(wd.previousRelease.treeRoot);
    targets.unshift({
      revision: wd.previousRelease.revision ?? null,
      treeRoot: wd.previousRelease.treeRoot,
      entry: wd.previousRelease.entry || 'index.html',
      files: Array.isArray(wd.previousRelease.files) ? wd.previousRelease.files : [],
      version: wd.previousRelease.version ?? (wd.previousRelease.revision != null ? `v${wd.previousRelease.revision}` : 'previous'),
      publishedAtMs: wd.armedAtMs ?? null,
      branch: wd.previousRelease.branch ?? branch,
      encrypted: Boolean(wd.previousRelease.encrypted ?? encrypted),
      group: wd.previousRelease.group ?? group,
      fromWatchdog: true,
    });
  }
  return targets;
}

/**
 * Append-only 1-click rollback: publishes a new page log release (or private group release)
 * pointing to a verified prior release's `treeRoot` — never rewrites log history.
 */
export async function rollbackToRelease(session, target, /** @type {{ branch?: string, encrypted?: any, group?: string, appId?: any, pageBaseUrl?: any, fetcher?: typeof fetch, publishPublicRelease?: any, storage?: any, signal?: AbortSignal }} */ {
  branch = target?.branch ?? 'main',
  encrypted = Boolean(target?.encrypted),
  group = target?.group ?? 'default',
  appId = null,
  pageBaseUrl = null,
  fetcher = globalThis.fetch,
  publishPublicRelease = null,
  storage = defaultStorage(),
  signal,
} = {}) {
  if (!target?.treeRoot) throw fail('ROLLBACK_TARGET_INVALID', 'A rollback target with a verified treeRoot is required.');
  if (encrypted) {
    const opened = await session.extensions.call('privatePub.open', [{ release: target }]);
    const files = [...opened.files];
    for (const lazy of opened.lazy ?? []) files.push(await session.extensions.call('privatePub.readFile', [{ release: target, path: lazy.path }]));
    const result = await session.extensions.call('privatePub.publish', [{ files: files.map(f => ({ path: f.path, bytes: f.bytes, type: f.type })),
      entry: opened.entry, css: opened.css, params: opened.params, group, branch }], { timeoutMs: 300_000 });
    if(appId)clearUpgradeWatchdog(appId,storage);
    return {rolledBack:true,mode:'encrypted',branch,treeRoot:result.treeRoot,revision:result.revision};
  }
  if (typeof publishPublicRelease === 'function') {
    const receipt = await publishPublicRelease({ target, branch, rollback: true });
    if (appId) clearUpgradeWatchdog(appId, storage);
    return { rolledBack: true, mode: 'public', branch, treeRoot: target.treeRoot, revision: receipt?.revision ?? null };
  }
  const files = releaseFileRecord(Array.isArray(target.files) ? target.files : target.files ?? []);
  // The host serves a restored release only while it still holds its files
  if (pageBaseUrl) {
    const hashes = [...new Set(Object.values(files).map(f => f.hash))];
    const { missing = [] } = hashes.length ? await logAssetsRequest(pageBaseUrl, { have: hashes }, { fetcher, signal }) : {};
    if (missing.length) throw fail('UPSTREAM_ROLLBACK_FILES_MISSING', 'The host no longer holds this release\'s files; publish it again from its source.', { missing });
  }
  await publishLogRelease(session, { branch, entry: target.entry || 'index.html', treeRoot: target.treeRoot, files });
  if (appId) clearUpgradeWatchdog(appId, storage);
  return { rolledBack: true, mode: 'public', branch, treeRoot: target.treeRoot, revision: null };
}

// ============================================================================
// Item 3: Preview Branch (`P~upgrade-upstream/` / `#~upgrade-upstream/`) Bar Helpers
// ============================================================================

/** Detect whether the current page URL/branch is an `upgrade-*` preview branch. */
export function detectActivePreviewBranch({ branch = null, location = globalThis.location } = {}) {
  const candidates = [];
  if (typeof branch === 'string' && branch.trim()) candidates.push({ name: branch.trim(), transport: 'explicit' });
  const runtimeBranch = globalThis.window?.tendril?.identity?.branch?.id;
  if (typeof runtimeBranch === 'string' && runtimeBranch.trim()) candidates.push({ name: runtimeBranch.trim(), transport: 'public' });
  const hash = typeof location?.hash === 'string' ? location.hash : '';
  const hashMatch = /^#~([a-zA-Z0-9._-]+)(?:\/|$)/u.exec(hash);
  if (hashMatch) candidates.push({ name: hashMatch[1], transport: 'confidential' });
  const pathname = typeof location?.pathname === 'string' ? location.pathname : '';
  const pathMatch = /~([a-zA-Z0-9._-]+)(?:\/|$)/u.exec(pathname);
  if (pathMatch) candidates.push({ name: pathMatch[1], transport: 'public' });
  for (const c of candidates) {
    if (/^upgrade-[a-zA-Z0-9._-]+$/u.test(c.name)) return c;
  }
  return null;
}

/** Inspect commits, file diff, and current published release of an `upgrade-*` preview branch vs `baseBranch`. */
export async function inspectPreviewBranch(session, /** @type {{ branch?: string, baseBranch?: string, encrypted?: boolean, group?: string }} */ { branch, baseBranch = 'main', encrypted = false, group = 'default' } = {}) {
  if (!branch) throw fail('PREVIEW_BRANCH_REQUIRED', 'Preview branch name is required.');
  const release = await currentRelease(session, { branch, encrypted, group });
  let commits = [];
  let diffFiles = [];
  try {
    const repo = createSourceRepo(session);
    if (await repo.isInitialized()) {
      const logRes = await repo.log?.({ ref: `refs/heads/${branch}`, limit: 12 }).catch(() => null);
      if (Array.isArray(logRes?.commits)) commits = logRes.commits;
      const diffRes = await repo.diff?.(`refs/heads/${baseBranch}`, `refs/heads/${branch}`).catch(() => null);
      if (Array.isArray(diffRes?.files)) diffFiles = diffRes.files;
      else if (Array.isArray(diffRes?.changes)) diffFiles = diffRes.changes;
    }
  } catch { /* source optional */ }
  return { branch, baseBranch, release, commits, diffFiles };
}

/** Promote a verified `upgrade-*` preview branch release onto `targetBranch` (`main`). */
export async function promotePreviewBranch(session, /** @type {{ branch?: string, targetBranch?: string, encrypted?: boolean, group?: string, appId?: any, pageBaseUrl?: any, fetcher?: typeof fetch, publishPublicRelease?: any, storage?: any, signal?: AbortSignal }} */ {
  branch,
  targetBranch = 'main',
  encrypted = false,
  group = 'default',
  appId = null,
  pageBaseUrl = null,
  fetcher = globalThis.fetch,
  publishPublicRelease = null,
  storage = defaultStorage(),
  signal,
} = {}) {
  if (!branch || branch === targetBranch) throw fail('PREVIEW_BRANCH_INVALID', 'Preview branch must differ from target branch.');
  const info = await inspectPreviewBranch(session, { branch, baseBranch: targetBranch, encrypted, group });
  if (!info.release?.treeRoot) {
    throw fail('PREVIEW_RELEASE_MISSING', `Preview branch "${branch}" does not have a published release to promote.`);
  }
  // Arm rollback watchdog against current targetBranch release before promoting.
  const current = await currentRelease(session, { branch: targetBranch, encrypted, group });
  const previousRelease = current ? { ...current, branch: targetBranch, encrypted, group } : null;

  const promoted = await rollbackToRelease(session, info.release, {
    branch: targetBranch,
    encrypted,
    group,
    pageBaseUrl,
    fetcher,
    publishPublicRelease,
    storage,
    signal,
  });
  if (appId && previousRelease) {
    armUpgradeWatchdog(appId, {
      previousRelease,
      upgradedToRev: promoted.revision ?? null,
      upgradedToTreeRoot: info.release.treeRoot,
      upgradedAtMs: Date.now(),
      branch: targetBranch,
      encrypted,
      group,
    }, storage);
  }
  let sourceWarning=null;
  try {
    const repo=createSourceRepo(session);
    if(await repo.isInitialized()){
      const page=await repo.refs();
      const preview=page.refs.find(ref=>ref.name===`refs/heads/${branch}`);
      const target=page.refs.find(ref=>ref.name===`refs/heads/${targetBranch}`);
      if(!preview)throw Error('Preview source branch is missing.');
      if(preview.sha!==target?.sha)await repo.push({ref:`refs/heads/${targetBranch}`,newSha:preview.sha,expectedOldSha:target?.sha??null});
      // Keep the preview ref as a recovery point; discarding is a separate reviewed action.
    }
  }catch(error){sourceWarning=`Page published, but its source branch still needs attention: ${error.message}`;}

  return { promoted: true, sourceWarning, branch, targetBranch, treeRoot: info.release.treeRoot, revision: promoted.revision, previousRelease };
}

/** Discard an `upgrade-*` preview branch (removes preview ref and unpublishes preview branch when supported). */
export async function discardPreviewBranch(session, /** @type {{ branch?: string, encrypted?: boolean, group?: string }} */ { branch, encrypted = false, group = 'default' } = {}) {
  if (!branch || branch === 'main') throw fail('PREVIEW_BRANCH_INVALID', 'Cannot discard main branch.');
  try {
    if (encrypted) await session.extensions.call('privatePub.unpublish', [{ group, branch }]);
    else await session.unpublishRelease(branch);
  } catch (error) {
    throw fail('PREVIEW_DISCARD_REJECTED', error?.code || error?.message || 'The page refused to discard this preview.', { cause: error });
  }
  let deletedRef=false,sourceWarning=null;
  try{
    const repo=createSourceRepo(session);
    if(await repo.isInitialized()){
      const refs=await repo.refs();
      const ref=refs.refs.find(item=>item.name===`refs/heads/${branch}`);
      if(ref){await repo.deleteRef({ref:ref.name,expectedOldSha:ref.sha});deletedRef=true;}
    }
  }catch(error){sourceWarning=`Preview hidden, but its source ref still needs cleanup: ${error.message}`;}

  return { discarded: true, branch, deletedRef, sourceWarning };
}

/**
 * One verified source followed by checks (`check`): an untrusted hint (`notifyHint`, `hint-driven`
 * mode only) or a timer (`poll` mode) only wakes a check, never supplies its result, and a check's
 * result replaces the last only when its revision does not go back. Overlapping wake-ups fold into
 * one follow-up check; a failed check retries with backoff (2 s doubling to 60 s).
 */
function followSource({ sourceId, kind, check, mode, pollIntervalMs, checkOnStart = true, now = () => Date.now() }) {
  const listeners = new Set(), controller = new AbortController();
  let state = { sourceId, kind, phase: 'idle', verified: null, lastCheckedAtMs: null, lastHintAtMs: null, consecutiveErrors: 0, error: null };
  let stopped = false, inFlight = null, followUp = false, pendingHint, retryTimer = null, pollTimer = null;
  const snapshot = () => ({ [sourceId]: state });
  const emit = () => { const snap = snapshot(); for (const fn of listeners) { try { fn(snap); } catch { /* a listener never stops the follower */ } } };
  const settle = patch => { state = { ...state, ...patch }; emit(); };
  const retry = () => {
    clearTimeout(retryTimer);
    const delay = Math.min(60_000, 2_000 * 2 ** Math.min(6, Math.max(0, state.consecutiveErrors - 1)));
    retryTimer = setTimeout(() => { retryTimer = null; if (!stopped) void run(); }, delay);
  };
  const run = hint => {
    if (stopped) return Promise.resolve();
    if (inFlight) { followUp = true; if (hint) pendingHint = hint; return inFlight; }
    clearTimeout(retryTimer); retryTimer = null;
    inFlight = (async () => {
      let active = hint;
      for (;;) {
        if (stopped) return;
        followUp = false; pendingHint = undefined;
        settle({ phase: 'checking', error: null });
        try {
          const result = await check({ signal: controller.signal, ...(active ? { hint: active } : {}) });
          if (stopped) return;
          const verified = result !== null && (state.verified === null || result.revision >= state.verified.revision) ? result : state.verified;
          settle({ phase: verified?.updateAvailable ? 'update-available' : 'current', verified, lastCheckedAtMs: now(), consecutiveErrors: 0, error: null });
        } catch (error) {
          if (stopped) return;
          settle({ phase: 'error', lastCheckedAtMs: now(), consecutiveErrors: state.consecutiveErrors + 1, error: error instanceof Error ? error.message : String(error) });
          if (!followUp) { if (mode !== 'manual') retry(); return; }
        }
        if (!followUp || stopped) return;
        active = pendingHint;
      }
    })().finally(() => { inFlight = null; });
    return inFlight;
  };
  const notifyHint = (hint, { force = false } = {}) => {
    // A paranoid page polls: it takes no host hints unless forced
    if (stopped || (mode !== 'hint-driven' && !force) || hint.sourceId !== sourceId) return;
    const prev = state.verified, digest = hint.commitSha ?? hint.treeRoot ?? null;
    state = { ...state, lastHintAtMs: hint.observedAtMs ?? now() };
    // A hint of a revision already verified wakes nothing
    if (prev !== null && typeof hint.revision === 'number' && hint.revision <= prev.revision && (!digest || digest === prev.digest)) return;
    void run(hint);
  };
  if (mode === 'poll') pollTimer = setInterval(() => { if (!stopped) void run(); }, Math.max(500, pollIntervalMs));
  if (mode !== 'manual' && checkOnStart) void run();
  return {
    snapshot,
    notifyHint,
    checkNow: () => run(),
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    stop() {
      if (stopped) return;
      stopped = true; controller.abort(); clearInterval(pollTimer); clearTimeout(retryTimer); listeners.clear();
    },
  };
}

/**
 * Check an upstream against a release manifest digest the person pinned, by the page's own
 * verification (a paranoid watcher: no host hints). Resolves to the inspection that permits a
 * fast-forward; throws why it does not (`checkNow` itself resolves to nothing: the outcome is the
 * watcher's state).
 */
export async function verifyPinnedUpstream(session, { upstream, pin, configuration, serviceOrigin, pageBaseUrl, fetcher }) {
  const watcher = createUpstreamWatcher(session, {
    upstream: { ...upstream, manifestHash: pin },
    configuration,
    serviceOrigin,
    pageBaseUrl,
    paranoid: true,
    fetcher,
  });
  try {
    await watcher.checkNow();
    const state = watcher.snapshot();
    const verified = state?.verified?.payload;
    if (!verified?.fastForwardEligible) throw new Error(verified?.blockedReason || state?.error || 'Manifest did not verify for fast-forward.');
    return verified;
  } finally {
    watcher.stop();
  }
}

/**
 * Generalized cross-log upstream watcher (Phases 2 & 6), over `followSource`:
 * - Non-Paranoid pages use `hint-driven` mode (untrusted host hints pulled on attach wake up
 *   Layer-1 verification; automatically registers the host watch once on attach).
 * - Paranoid pages use `poll` mode (direct client checks, zero host watches or hints).
 */
export function createUpstreamWatcher(session, {
  upstream = null,
  configuration = null,
  serviceOrigin = null,
  pageBaseUrl = null,
  paranoid = false,
  autoWatch = true,
  pollIntervalMs = 300_000,
  fetcher = globalThis.fetch,
  onState = null,
} = {}) {
  const mode = paranoid ? 'poll' : 'hint-driven';
  const sourceId = 'upstream';
  const watcher = followSource({
    mode,
    pollIntervalMs,
    checkOnStart: true,
    sourceId,
    kind: 'release-head',
    async check({ signal }) {
      const inspection = await inspectUpstream(session, { upstream, configuration, serviceOrigin, fetcher, signal });
      if (inspection.status === 'none') return null;
      if (!inspection.remote && inspection.status !== 'blocked') return null;
      return {
        revision: inspection.remote?.revision ?? (inspection.status === 'up-to-date' ? 0 : 1),
        digest: inspection.remote?.bundleHash || inspection.remote?.treeRoot || inspection.remote?.sourceCommit || inspection.blockedReason || 'current',
        updateAvailable: inspection.status === 'fast-forward' || inspection.status === 'diverged' || inspection.status === 'blocked',
        payload: inspection,
      };
    },
  });

  const unsubscribe = onState ? watcher.subscribe(state => onState(state[sourceId] ?? null)) : () => {};

  // Idempotently ensure the non-Paranoid host watch is registered so same-host push hints & Home badges work.
  async function ensureHostWatch() {
    if (paranoid || !pageBaseUrl || !autoWatch) return false;
    const configured = await resolveConfiguredUpstream(session, { upstream, configuration, serviceOrigin });
    if (!configured) return false;
    try {
      const base = pageBaseUrl.endsWith('/') ? pageBaseUrl : `${pageBaseUrl}/`;
      const listRes = await fetcher(new URL('_tendril/upstream/watches', base).href, {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
      });
      if (listRes.ok) {
        const data = await listRes.json().catch(() => null);
        if (data?.paranoid) return false;
        const watches = Array.isArray(data?.watches) ? data.watches : [];
        const already = watches.some(w => w?.url === configured.url && w?.branch === configured.branch);
        if (already) return true;
      }
      const postRes = await fetcher(new URL('_tendril/upstream/watch', base).href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          id: sourceId,
          url: configured.url,
          branch: configured.branch,
          ...(configured.logId ? { logId: configured.logId } : {}),
          ...(configured.baseReleaseRev !== null ? { baseReleaseRev: configured.baseReleaseRev } : {}),
          ...(configured.baseTreeRoot ? { baseTreeRoot: configured.baseTreeRoot } : {}),
          ...(configured.bundleHash ? { baseBundleHash: configured.bundleHash } : {}),
        }),
      });
      return postRes.ok;
    } catch { return false; }
  }

  // Non-Paranoid pages fetch untrusted wake-up hints once on attach (strictly skipped in Paranoid mode
  // or when no upstream is configured).
  async function pullHostHints() {
    if (paranoid || !pageBaseUrl) return [];
    const configured = await resolveConfiguredUpstream(session, { upstream, configuration, serviceOrigin });
    if (!configured) return [];
    void ensureHostWatch();
    try {
      const url = new URL('_tendril/upstream/hints', pageBaseUrl.endsWith('/') ? pageBaseUrl : `${pageBaseUrl}/`).href;
      const res = await fetcher(url, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
      if (!res.ok) return [];
      const data = await res.json();
      if (data?.paranoid) return [];
      const hints = Array.isArray(data?.hints) ? data.hints : [];
      for (const h of hints) {
        watcher.notifyHint({
          sourceId,
          revision: typeof h.latestRev === 'number' ? h.latestRev : undefined,
          commitSha: typeof h.commitSha === 'string' ? h.commitSha : undefined,
          treeRoot: typeof h.treeRoot === 'string' ? h.treeRoot : undefined,
          observedAtMs: typeof h.observedAtMs === 'number' ? h.observedAtMs : Date.now(),
        });
      }
      return hints;
    } catch { return []; }
  }

  return Object.freeze({
    mode,
    snapshot: () => watcher.snapshot()[sourceId] ?? null,
    checkNow: () => watcher.checkNow(),
    notifyHint: hint => watcher.notifyHint({ ...hint, sourceId }),
    pullHostHints,
    ensureHostWatch,
    stop() {
      unsubscribe();
      watcher.stop();
    },
  });
}

/**
 * Deterministic 3-way merge preview for cleanly mergeable diverged forks (works in browsers,
 * Workers, and Node with zero `node:*` imports; mirrors `runDeterministicThreeWayMerge` in `@chronolog/pack`).
 */
export function previewThreeWayMerge({ base = {}, ours = {}, theirs = {} } = {}) {
  const allPaths = [...new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)])].sort();
  const merged = {};
  const conflicts = [];
  for (const path of allPaths) {
    const b = base[path], o = ours[path], t = theirs[path];
    if (o === t) { if (o !== undefined) merged[path] = o; continue; }
    if (o === b) { if (t !== undefined) merged[path] = t; continue; }
    if (t === b) { if (o !== undefined) merged[path] = o; continue; }
    if (typeof b === 'string' && typeof o === 'string' && typeof t === 'string') {
      const bl = b.split('\n'), ol = o.split('\n'), tl = t.split('\n');
      const maxLen = Math.max(bl.length, ol.length, tl.length);
      const out = [];
      let conflicted = false;
      for (let i = 0; i < maxLen; i++) {
        const bv = bl[i], ov = ol[i], tv = tl[i];
        if (ov === tv) { if (ov !== undefined) out.push(ov); }
        else if (ov === bv) { if (tv !== undefined) out.push(tv); }
        else if (tv === bv) { if (ov !== undefined) out.push(ov); }
        else {
          conflicted = true;
          out.push('<<<<<<< ours');
          if (ov !== undefined) out.push(ov);
          out.push('=======');
          if (tv !== undefined) out.push(tv);
          out.push('>>>>>>> theirs');
        }
      }
      merged[path] = out.join('\n');
      if (conflicted) conflicts.push(path);
    } else {
      conflicts.push(path);
      if (o !== undefined) merged[path] = o;
    }
  }
  return { clean: conflicts.length === 0, merged, conflicts };
}
