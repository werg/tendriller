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

export { normalizeReleaseChannelSource, parseReleaseChannelEntry, readVerifiedReleaseChannel, readVerifiedReleaseEntry, readVerifiedReleaseContent } from './release-channel.mjs';

/** @typedef {import('../contract/release-channel.mjs').ReleaseChannelSource} ReleaseChannelSource */
/** @typedef {import('./upstream-types.mjs').ApplicationSession} ApplicationSession */
/** @typedef {import('./upstream-types.mjs').UpstreamReadSession} UpstreamReadSession */
/** @typedef {import('./upstream-types.mjs').UpstreamConfiguration} UpstreamConfiguration */
/** @typedef {import('./upstream-types.mjs').UpstreamSpec} UpstreamSpec */
/** @typedef {import('./upstream-types.mjs').UpstreamDescriptor} UpstreamDescriptor */
/** @typedef {import('./upstream-types.mjs').UpstreamReleaseHead} UpstreamReleaseHead */
/** @typedef {import('./upstream-types.mjs').UpstreamInspection} UpstreamInspection */
/** @typedef {import('./upstream-types.mjs').UpstreamSourceOptions} UpstreamSourceOptions */
/** @typedef {import('./upstream-types.mjs').RollbackRelease} RollbackRelease */
/** @typedef {import('./upstream-types.mjs').RollbackTarget} RollbackTarget */
/** @typedef {import('./upstream-types.mjs').ReleasePlace} ReleasePlace */
/** @typedef {import('./upstream-types.mjs').PublishPublicRelease} PublishPublicRelease */
/** @typedef {import('./upstream-types.mjs').FastForwardOptions} FastForwardOptions */
/** @typedef {import('./upstream-types.mjs').FastForwardResult} FastForwardResult */
/** @typedef {import('./upstream-types.mjs').WatchdogStorage} WatchdogStorage */
/** @typedef {import('./upstream-types.mjs').UpgradeWatchdogRecord} UpgradeWatchdogRecord */
/** @typedef {import('./upstream-types.mjs').UpgradeWatchdog} UpgradeWatchdog */
/** @typedef {import('./upstream-types.mjs').RollbackOptions} RollbackOptions */
/** @typedef {import('./upstream-types.mjs').PromoteOptions} PromoteOptions */
/** @typedef {import('./upstream-types.mjs').VerifiedUpstreamCheck} VerifiedUpstreamCheck */
/** @typedef {import('./upstream-types.mjs').UpstreamWatchState} UpstreamWatchState */
/** @typedef {import('./upstream-types.mjs').UpstreamHint} UpstreamHint */
/** @typedef {import('./upstream-types.mjs').UpstreamWatcherOptions} UpstreamWatcherOptions */
/** @typedef {import('./upstream-types.mjs').UpstreamWatcher} UpstreamWatcher */
/** @typedef {import('./upstream-types.mjs').HomeBundleManifest} HomeBundleManifest */
/** @typedef {import('./release-channel.mjs').ReleaseChannelReadOptions} ReleaseChannelReadOptions */
/** @typedef {import('./release-channel.mjs').ReleaseChannelEntry} ReleaseChannelEntry */
/** @typedef {import('./publication.mjs').PublicationEntry} PublicationEntry */
/** @typedef {import('./publication.mjs').PublicationFile} PublicationFile */
/** @typedef {import('../contract/private-publication.mjs').PrivateReleasesState} PrivateReleasesState */
/** @typedef {import('../contract/private-publication.mjs').OpenedFile} OpenedFile */
/** @typedef {import('../contract/source-types.mjs').SourceSession} SourceSession */
/** @typedef {import('./log-primitives.mjs').Caught} Caught */
/** A release a branch held, as `branches.history` or `privatePub.history` answers it. @typedef {RollbackRelease & Partial<Omit<import('../contract/private-publication.mjs').PrivateRelease, 'files'>> & { readonly publishedAtMs?: number | null }} EarlierRelease */
/** A followed source's settings. @typedef {{ readonly sourceId: string, readonly kind: string, check(options: { readonly signal: AbortSignal, readonly hint?: UpstreamHint }): Promise<VerifiedUpstreamCheck | null>, readonly mode: 'hint-driven' | 'poll' | 'manual', readonly pollIntervalMs: number, readonly checkOnStart?: boolean, readonly now?: () => number }} FollowSourceOptions */

const LOG_ID_RE = /^[0-9a-f]{64}$/u;
const GIT_SHA_RE = /^[0-9a-f]{40}$/u;
const HEX64_RE = /^[0-9a-f]{64}$/u;
const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u;
const TEMPLATE_KEY_RE = /^template\/[a-z0-9][a-z0-9._/-]{0,117}$/u;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_RELEASE_FILE_BYTES = 32 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const fail = (/** @type {string} */ code, /** @type {string | undefined} */ message = undefined, /** @type {object} */ detail = {}) => Object.assign(new Error(message), { code, ...detail });

/** The page's repository. A session without the owner's extensions has none to read: its reads are refused, as before `source.init`. @param {UpstreamReadSession} session */
const sourceRepo = session => createSourceRepo(/** @type {SourceSession} */ (/** @type {unknown} */ (session)));

/** The page owner's own methods, which a session served over its port has. @param {UpstreamReadSession | null | undefined} session */
const ownerExtensions = session => session && 'extensions' in session && typeof session.extensions?.call === 'function' ? session.extensions : null;

/** Ask the page's owner. @param {UpstreamReadSession} session @param {string} name @param {readonly unknown[]} args */
function askOwner(session, name, args) {
  const extensions = ownerExtensions(session);
  if (!extensions) throw fail('PRIVATE_RELEASE_OWNER_REQUIRED', 'Private releases are published and opened by the page\'s owner session.');
  return extensions.call(name, args);
}

/** @param {string} raw */
function isAllowedHttpUrl(raw) {
  try {
    const u = new URL(String(raw));
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) return true;
    return false;
  } catch { return false; }
}

/** @param {unknown} text */
function escapeHtml(text) {
  return String(text).replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;');
}

/** Validate and normalize an upstream template specification. @param {unknown} value @returns {UpstreamSpec | null} */
export function normalizeUpstreamSpec(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = /** @type {{ readonly [K in keyof UpstreamSpec]?: unknown }} */ (value);
  const url = typeof raw.url === 'string' ? redactGitRemoteUrl(raw.url.trim()) : '';
  if (!url || !isAllowedHttpUrl(url)) return null;
  const kind = raw.kind === 'home-bundle' || url.endsWith('/_tendril/home-bundle/manifest.json')
    ? 'home-bundle'
    : 'tendril';
  const branch = typeof raw.branch === 'string' && raw.branch.trim() ? raw.branch.trim() : 'main';
  const logId = typeof raw.logId === 'string' && LOG_ID_RE.test(raw.logId) ? raw.logId : null;
  const baseCommitSha = typeof raw.baseCommitSha === 'string' && GIT_SHA_RE.test(raw.baseCommitSha) ? raw.baseCommitSha : null;
  const baseReleaseRev = typeof raw.baseReleaseRev === 'number' && Number.isInteger(raw.baseReleaseRev) && raw.baseReleaseRev >= 0 ? raw.baseReleaseRev : null;
  const baseTreeRoot = typeof raw.baseTreeRoot === 'string' && raw.baseTreeRoot.startsWith('cas:sha256-') ? raw.baseTreeRoot : null;
  const bundleHash = typeof raw.bundleHash === 'string' && HEX64_RE.test(raw.bundleHash) ? raw.bundleHash : null;
  const version = typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : null;
  const sourceCommit = typeof raw.sourceCommit === 'string' && GIT_SHA_RE.test(raw.sourceCommit) ? raw.sourceCommit : null;
  const policy = raw.policy === 'auto' || raw.policy === 'auto-ff' || raw.policy === 'prompt' || raw.policy === 'manual' ? raw.policy : 'auto';
  const givenChannel = /** @type {Partial<ReleaseChannelSource> | null | undefined} */ (raw.releaseChannel); // Checked by the call
  const releaseChannel = normalizeReleaseChannelSource(givenChannel == null ? null : {
    ...givenChannel,
    viewName: givenChannel.viewName ?? raw.channel,
  });
  const releaseKey = raw.releaseKey ?? 'template/home';
  if (typeof releaseKey !== 'string' || !TEMPLATE_KEY_RE.test(releaseKey)) throw fail('UPSTREAM_RELEASE_KEY_INVALID', 'The release key must name a template.');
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

/**
 * Resolve the effective upstream spec from `source` (`tendril.json` + refs) or `configuration.params.upstream`.
 * @param {UpstreamReadSession | null | undefined} session
 * @param {UpstreamSourceOptions} [options]
 * @returns {Promise<UpstreamSpec | null>}
 */
export async function resolveConfiguredUpstream(session, { upstream = null, configuration = null, serviceOrigin = null } = {}) {
  const domBundleCommit = typeof globalThis.document?.querySelector === 'function'
    ? globalThis.document.querySelector('meta[name="tendriller-bundle-commit"]')?.getAttribute('content')?.trim() || null
    : null;
  const withDomCommit = (/** @type {UpstreamSpec | null} */ spec) => {
    if (!spec) return null;
    if (spec.kind === 'home-bundle' && !spec.sourceCommit && !spec.bundleHash && domBundleCommit && GIT_SHA_RE.test(domBundleCommit)) {
      return normalizeUpstreamSpec({ ...spec, sourceCommit: domBundleCommit, baseCommitSha: domBundleCommit });
    }
    return spec;
  };
  if (upstream) return withDomCommit(normalizeUpstreamSpec(upstream));
  if (session) {
    let fromSource = null;
    try { fromSource = await sourceRepo(session).upstream(); } catch { /* source topic optional */ }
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
 * @param {UpstreamSpec} upstream
 * @param {ReleaseChannelReadOptions} [options]
 * @returns {Promise<UpstreamDescriptor>}
 */
export async function fetchUpstreamDescriptor(upstream, { fetcher = globalThis.fetch, signal, store } = {}) {
  if (!upstream) throw fail('UPSTREAM_REQUIRED', 'Upstream specification is required.');
  let /** @type {ReleaseChannelEntry | null} */ release = null;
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
    let /** @type {HomeBundleManifest | null} */ hostManifest = null;
    try { hostManifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)); } catch { /* malformed */ }
    throw fail('UPSTREAM_MANIFEST_HASH_MISMATCH', 'The release manifest does not match the independently pinned artifact hash.', {
      ...(release ? { release } : {}),
      ...(hostManifest && typeof hostManifest === 'object' && !Array.isArray(hostManifest) ? { hostManifest } : {}),
    });
  }
  /** @type {HomeBundleManifest | null} */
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
    const hash = f.sha256 ?? f.hash ?? '';
    if (path !== f.path || paths.has(path) || !HEX64_RE.test(hash) ||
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
    revision: release?.seq ?? (typeof manifest.revision === 'number' && Number.isSafeInteger(manifest.revision) ? manifest.revision : null),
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
 * @param {UpstreamSpec} upstream
 * @param {{ readonly fetcher: typeof fetch, readonly signal?: AbortSignal, readonly channelRelease: ReleaseChannelEntry | null }} options
 */
async function fetchTendrilUpstream(upstream, { fetcher, signal, channelRelease }) {
  const pageUrl = new URL('./', upstream.url).href;
  const doFetch = (/** @type {RequestInfo | URL} */ input, /** @type {RequestInit} */ init = {}) => fetcher(input, { ...init, ...(signal ? { signal } : {}) });
  let logId = upstream.logId;
  if (logId === null) {
    const res = await doFetch(new URL('_tendril/log/page', pageUrl).href, { headers: { Accept: 'application/json' }, credentials: 'omit' });
    if (!res.ok) throw fail('UPSTREAM_FETCH_FAILED', `The upstream page did not answer for its log (${res.status}).`, { status: res.status });
    logId = /** @type {{ readonly logId?: string | null } | null} */ (await res.json())?.logId ?? null;
    if (logId === null || !LOG_ID_RE.test(logId)) throw fail('UPSTREAM_FETCH_FAILED', 'The upstream page has no page log yet.');
  }
  const { openPublicLog } = await import('./log-public-reader.mjs');
  let reader;
  try {
    reader = await openPublicLog(pageUrl, logId, { fetch: doFetch });
  } catch (error) {
    if (/** @type {Caught} */ (error)?.code === 'PUBLIC_LOG_PRIVATE') throw fail('UPSTREAM_PRIVATE', 'The upstream page is private: only a public page can be followed as an upstream.');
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
    const defaultBranch = registers?.routes?.get('default') ?? 'main';
    const base = upstream.branch === defaultBranch ? pageUrl : new URL(`~${encodeURIComponent(upstream.branch)}/`, pageUrl).href;
    const files = Object.entries(release.files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, f]) => ({
      path, type: String(f.type || 'application/octet-stream'), size: Number(f.size || 0), hash: String(f.hash), url: new URL(path, base).href,
    }));
    /** @type {UpstreamDescriptor} */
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

/** @param {Response} response @param {number} maximum */
async function boundedResponseBytes(response, maximum) {
  const declared = Number(response.headers.get('content-length'));
  if (declared > maximum) throw fail('UPSTREAM_WITNESS_LIMIT', 'The source evidence exceeds the download limit.');
  const reader = response.body?.getReader();
  if (!reader) throw fail('UPSTREAM_HISTORY_REQUIRED');
  const chunks = /** @type {Uint8Array[]} */ ([]); let size = 0;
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
 * The release log a Home's service names, for a Home that names none (made before the service had one).
 * Null while the service names none or its answer can't be read: the next check asks again.
 * @param {UpstreamSpec} spec
 * @param {ReleaseChannelReadOptions} options
 */
async function serviceReleaseChannel(spec, { fetcher = globalThis.fetch, signal }) {
  try {
    const response = await fetcher(new URL('/api/release-channel', spec.url).href, { signal, redirect: 'manual', credentials: 'omit' });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400) || !response.ok) { await response.body?.cancel(); return null; }
    return normalizeReleaseChannelSource((await response.json()).releaseChannel);
  } catch { return null; }
}

/**
 * Inspect upstream vs local page state and classify whether an agent-free fast-forward
 * upgrade is safe, whether the page has diverged (requiring an agent merge), or is blocked.
 * @param {UpstreamReadSession | null | undefined} session
 * @param {UpstreamSourceOptions & ReleaseChannelReadOptions} [options]
 * @returns {Promise<UpstreamInspection>}
 */
export async function inspectUpstream(session, { upstream = null, configuration = null, serviceOrigin = null, fetcher = globalThis.fetch, signal, store } = {}) {
  const resolved = await resolveConfiguredUpstream(session, { upstream, configuration, serviceOrigin });
  if (!resolved) {
    return { status: 'none', fastForwardEligible: false, blockedReason: null, upstream: null, remote: null, ahead: 0, behind: 0, changelog: [], verified: false };
  }
  if (resolved.kind === 'home-bundle' && !resolved.releaseChannel && !resolved.manifestHash) {
    const releaseChannel = await serviceReleaseChannel(resolved, { fetcher, signal });
    // Nothing is written here. The update its owner accepts carries it into the Home's configuration.
    if (releaseChannel) return { ...await inspectUpstream(session, { upstream: { ...resolved, releaseChannel }, configuration, fetcher, signal, store }), adoptsReleaseChannel: true };
    return { status: 'blocked', fastForwardEligible: false, blockedReason: 'artifact_pin_required',
      upstream: resolved, remote: null, ahead: 0, behind: 0, changelog: [], verified: false };
  }
  const localTreeRoot = (await currentRelease(session, { branch: resolved.branch }))?.treeRoot ?? null;
  let remote;
  try {
    remote = await fetchUpstreamDescriptor(resolved, { fetcher, signal, store });
  } catch (caught) {
    const err = /** @type {Caught & import('./upstream-types.mjs').ManifestMismatchDetail} */ (caught);
    if (err?.code === 'UPSTREAM_MANIFEST_HASH_MISMATCH' && resolved.releaseChannel && err.release) {
      // The host serves a manifest the signed release entry does not pin. Only that signed entry is
      // evidence: what the host's manifest claims never makes the page verified, and never hides a
      // newer signed release behind "up to date".
      const rel = err.release;
      /** @type {UpstreamReleaseHead} */
      const signed = {
        kind: 'home-bundle',
        branch: resolved.branch,
        revision: rel.seq ?? null,
        version: rel.version ?? null,
        sourceCommit: rel.commitSha ?? null,
        treeRoot: rel.treeRoot ?? null,
        verified: true,
      };
      /** @param {UpstreamInspection['status']} status @param {Partial<Omit<UpstreamInspection, 'fastForwardEligible' | 'upstream'>>} extra @returns {UpstreamInspection} */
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
      if (resolved.baseReleaseRev !== null && typeof rel.seq === 'number' && Number.isSafeInteger(rel.seq) && rel.seq > resolved.baseReleaseRev) {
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
    throw caught;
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
  let /** @type {'fast-forward' | 'diverged'} */ divStatus = 'fast-forward';
  if (session) {
    try {
      const repo = sourceRepo(session);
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
 * @param {ApplicationSession} session
 * @param {UpstreamInspection} inspection
 * @param {FastForwardOptions} [options]
 * @returns {Promise<FastForwardResult>}
 */
export async function applyFastForwardUpgrade(session, inspection, {
  fetcher = globalThis.fetch,
  configuration = null,
  pageBaseUrl = null,
  encrypted = false,
  group = 'default',
  branch = 'main',
  publishPublicRelease = null,
  onProgress = () => {},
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

  const entries = /** @type {PublicationEntry[]} */ ([]);
  const original = /** @type {PublicationEntry[]} */ ([]);
  const title = configuration?.params?.title || 'My Home';
  for (const file of remote.files) {
    const res = await fetcher(file.url, { signal });
    if (!res.ok) throw fail('UPSTREAM_ASSET_FETCH_FAILED', `Could not download ${file.path} (${res.status}).`);
    let /** @type {Uint8Array} */ bytes = await boundedResponseBytes(res, MAX_RELEASE_FILE_BYTES);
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
  const finishWithWatchdog = (/** @type {Omit<FastForwardResult, 'previousRelease'>} */ result) => {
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
    const published = /** @type {import('../contract/private-publication.mjs').PublishedPrivateRelease} */ (
      await askOwner(session, 'privatePub.publish', [{ files: entries, entry: remote.entry || 'index.html', group, branch }]));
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
    const receipt = /** @type {{ readonly revision?: number } | null | undefined} */ (await publishPublicRelease({ prepared, remote, upstream, branch }));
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


/**
 * State a public release on the page log (`publishRelease`, needs `bind`).
 * @param {ApplicationSession} session
 * @param {{ readonly branch: string, readonly entry: string, readonly treeRoot: string, readonly files: Parameters<typeof releaseFileRecord>[0] }} release
 */
async function publishLogRelease(session, { branch, entry, treeRoot, files }) {
  try {
    await session.publishRelease({ branch, entry, treeRoot, files: releaseFileRecord(files) });
  } catch (error) {
    throw fail('UPSTREAM_PUBLICATION_REJECTED', /** @type {Caught} */ (error)?.message || 'The page did not accept the release.', { cause: error });
  }
}

/**
 * POST to the page origin's `_tendril/log/assets` route.
 * @param {string} pageBaseUrl @param {unknown} body @param {{ readonly fetcher: typeof fetch, readonly signal?: AbortSignal }} options
 * @returns {Promise<{ readonly missing?: readonly string[] }>}
 */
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

/**
 * Store the release files (`assets`: `{ hash, bytes: base64 }`) the page's host does not hold yet.
 * @param {string} pageBaseUrl @param {readonly PublicationFile[]} files @param {readonly import('./publication.mjs').PublicationAsset[]} assets
 * @param {Parameters<typeof logAssetsRequest>[2]} options
 */
function uploadLogAssets(pageBaseUrl, files, assets, options) {
  return uploadReleaseAssets((_path, init) => logAssetsRequest(pageBaseUrl, init?.body, options), files, assets);
}

// ============================================================================
// Item 4: Fearless Upgrades — Boot-Failure Watchdog & 1-Click Rollback
// ============================================================================

const WATCHDOG_PREFIX = 'tendril:upgrade-watchdog:';
export const UPGRADE_WATCHDOG_TTL_MS = 45_000;

/** @returns {WatchdogStorage | null} */
function defaultStorage() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

/**
 * Arm a short-lived local watchdog right before reloading after an in-browser upgrade.
 * @param {string | null | undefined} appId @param {UpgradeWatchdogRecord} record @param {WatchdogStorage | null} [storage]
 */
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

/**
 * Read an active boot-failure watchdog (returns null if absent, already healthy, or expired).
 * @param {string | null | undefined} appId
 * @param {{ readonly storage?: WatchdogStorage | null, readonly nowMs?: number, readonly includeHealthy?: boolean }} [options]
 * @returns {UpgradeWatchdog | null}
 */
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

/**
 * Mark the freshly upgraded page healthy once it has mounted cleanly without boot errors.
 * @param {string | null | undefined} appId @param {WatchdogStorage | null} [storage]
 */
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

/** @param {string | null | undefined} appId @param {WatchdogStorage | null} [storage] */
export function clearUpgradeWatchdog(appId, storage = defaultStorage()) {
  if (!appId || !storage) return;
  try { storage.removeItem(`${WATCHDOG_PREFIX}${appId}`); } catch { /* ignore */ }
}

/**
 * A branch's current release on the page log: its public release register, or (`encrypted`) the
 * key group's private release. Null when the branch has none or the session cannot say.
 * @param {UpstreamReadSession | null | undefined} session @param {ReleasePlace} [place]
 * @returns {Promise<(RollbackRelease & Required<Pick<RollbackTarget, 'revision' | 'version' | 'entry' | 'files'>>) | null>}
 */
async function currentRelease(session, { branch = 'main', encrypted = false, group = 'default' } = {}) {
  try {
    if (encrypted) {
      const listed = /** @type {{ readonly publicationsByGroup?: Readonly<Record<string, PrivateReleasesState>> | null } | null | undefined} */ (
        await ownerExtensions(session)?.call('privatePub.list', []));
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
 * @param {UpstreamReadSession | null | undefined} session @param {Required<ReleasePlace>} place
 * @returns {Promise<readonly EarlierRelease[]>}
 */
async function releaseHistory(session, { branch, encrypted, group }) {
  const extensions = ownerExtensions(session);
  if (encrypted) return extensions ? /** @type {Promise<readonly EarlierRelease[]>} */ (extensions.call('privatePub.history', [{ group, branch }])) : [];
  if (extensions) return /** @type {Promise<readonly EarlierRelease[]>} */ (extensions.call('branches.history', [branch]));
  return logReleaseHistory(/** @type {import('./log-primitives.mjs').LogApplicationSession} */ (session), branch);
}

/**
 * List the earlier releases of a branch available for 1-click rollback, newest first: the page
 * log's release history (public, or a key group's private releases), then the locally retained
 * watchdog baseline. The current release is never one.
 * @param {ApplicationSession | null | undefined} session
 * @param {ReleasePlace & { readonly appId?: string | null, readonly storage?: WatchdogStorage | null }} [options]
 * @returns {Promise<RollbackTarget[]>}
 */
export async function listRollbackTargets(session, { branch = 'main', encrypted = false, group = 'default', appId = null, storage = defaultStorage() } = {}) {
  const targets = /** @type {RollbackTarget[]} */ ([]);
  const seenRoots = new Set();
  const current = await currentRelease(session, { branch, encrypted, group });
  if (current) seenRoots.add(current.treeRoot);
  let /** @type {readonly EarlierRelease[]} */ history = [];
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
      files: wd.previousRelease.files ?? [],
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
 * @param {ApplicationSession} session
 * @param {RollbackRelease} target
 * @param {RollbackOptions} [options]
 * @returns {Promise<{ readonly rolledBack: true, readonly mode: 'public' | 'encrypted', readonly branch: string, readonly treeRoot: string, readonly revision: number | null }>}
 */
export async function rollbackToRelease(session, target, {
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
    const opened = /** @type {Omit<import('../contract/private-publication.mjs').OpenedPrivateRelease, 'readFile'>} */ (await askOwner(session, 'privatePub.open', [{ release: target }]));
    const files = [...opened.files];
    for (const lazy of opened.lazy ?? []) {
      const file = /** @type {OpenedFile | null} */ (await askOwner(session, 'privatePub.readFile', [{ release: target, path: lazy.path }]));
      if (!file) throw fail('ROLLBACK_FILE_MISSING', `The release's file ${lazy.path} could not be opened.`, { path: lazy.path });
      files.push(file);
    }
    const result = /** @type {import('../contract/private-publication.mjs').PublishedPrivateRelease} */ (await askOwner(session, 'privatePub.publish', [{ files: files.map(f => ({ path: f.path, bytes: f.bytes, type: f.type })),
      entry: opened.entry, css: opened.css, params: opened.params, group, branch }]));
    if(appId)clearUpgradeWatchdog(appId,storage);
    return {rolledBack:true,mode:'encrypted',branch,treeRoot:result.treeRoot,revision:result.revision};
  }
  if (typeof publishPublicRelease === 'function') {
    const receipt = /** @type {{ readonly revision?: number } | null | undefined} */ (await publishPublicRelease({ target, branch, rollback: true }));
    if (appId) clearUpgradeWatchdog(appId, storage);
    return { rolledBack: true, mode: 'public', branch, treeRoot: target.treeRoot, revision: receipt?.revision ?? null };
  }
  const files = releaseFileRecord(target.files ?? []);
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

/**
 * Detect whether the current page URL/branch is an `upgrade-*` preview branch.
 * @param {{ readonly branch?: string | null, readonly location?: { readonly hash?: string, readonly pathname?: string } }} [options]
 * @returns {{ readonly name: string, readonly transport: 'explicit' | 'public' | 'confidential' } | null}
 */
export function detectActivePreviewBranch({ branch = null, location = globalThis.location } = {}) {
  const candidates = /** @type {{ readonly name: string, readonly transport: 'explicit' | 'public' | 'confidential' }[]} */ ([]);
  if (typeof branch === 'string' && branch.trim()) candidates.push({ name: branch.trim(), transport: 'explicit' });
  const runtimeBranch = /** @type {{ readonly tendril?: { readonly identity?: { readonly branch?: { readonly id?: unknown } } } } | undefined} */ (globalThis.window)?.tendril?.identity?.branch?.id;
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

/**
 * Inspect commits, file diff, and current published release of an `upgrade-*` preview branch vs `baseBranch`.
 * @param {ApplicationSession} session
 * @param {ReleasePlace & { readonly branch: string, readonly baseBranch?: string }} options
 */
export async function inspectPreviewBranch(session, { branch, baseBranch = 'main', encrypted = false, group = 'default' } = /** @type {{ branch: string }} */ ({})) {
  if (!branch) throw fail('PREVIEW_BRANCH_REQUIRED', 'Preview branch name is required.');
  const release = await currentRelease(session, { branch, encrypted, group });
  let /** @type {readonly import('../contract/source.mjs').SourceCommit[]} */ commits = [];
  let /** @type {Awaited<ReturnType<import('../contract/source.mjs').SourceRepo['diff']>>['changes']} */ diffFiles = [];
  try {
    const repo = sourceRepo(session);
    if (await repo.isInitialized()) {
      const logRes = await repo.log?.({ ref: `refs/heads/${branch}`, limit: 12 }).catch(() => null);
      if (logRes) commits = logRes.commits;
      const diffRes = await repo.diff?.(`refs/heads/${baseBranch}`, `refs/heads/${branch}`).catch(() => null);
      if (diffRes) diffFiles = diffRes.changes;
    }
  } catch { /* source optional */ }
  return { branch, baseBranch, release, commits, diffFiles };
}

/**
 * Promote a verified `upgrade-*` preview branch release onto `targetBranch` (`main`).
 * @param {ApplicationSession} session
 * @param {PromoteOptions} options
 * @returns {Promise<{ readonly promoted: true, readonly sourceWarning: string | null, readonly branch: string, readonly targetBranch: string, readonly treeRoot: string, readonly revision: number | null, readonly previousRelease: RollbackTarget | null }>} `sourceWarning` is set when the release landed but its source branch still needs attention.
 */
export async function promotePreviewBranch(session, {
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
} = /** @type {PromoteOptions} */ ({})) {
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
  let /** @type {string | null} */ sourceWarning=null;
  try {
    const repo=sourceRepo(session);
    if(await repo.isInitialized()){
      const page=await repo.refs();
      const preview=page.refs.find(ref=>ref.name===`refs/heads/${branch}`);
      const target=page.refs.find(ref=>ref.name===`refs/heads/${targetBranch}`);
      if(!preview)throw Error('Preview source branch is missing.');
      if(preview.sha!==target?.sha)await repo.push({ref:`refs/heads/${targetBranch}`,newSha:preview.sha,expectedOldSha:target?.sha??null});
      // Keep the preview ref as a recovery point; discarding is a separate reviewed action.
    }
  }catch(error){sourceWarning=`Page published, but its source branch still needs attention: ${/** @type {Error} */ (error).message}`;}

  return { promoted: true, sourceWarning, branch, targetBranch, treeRoot: info.release.treeRoot, revision: promoted.revision, previousRelease };
}

/**
 * Discard an `upgrade-*` preview branch (removes preview ref and unpublishes preview branch when supported).
 * @param {ApplicationSession} session
 * @param {ReleasePlace & { readonly branch: string }} options
 * @returns {Promise<{ readonly discarded: true, readonly sourceWarning: string | null, readonly branch: string, readonly deletedRef: boolean }>} `sourceWarning` is set when the preview was hidden but its source ref still needs cleanup.
 */
export async function discardPreviewBranch(session, { branch, encrypted = false, group = 'default' } = /** @type {{ branch: string }} */ ({})) {
  if (!branch || branch === 'main') throw fail('PREVIEW_BRANCH_INVALID', 'Cannot discard main branch.');
  try {
    if (encrypted) await askOwner(session, 'privatePub.unpublish', [{ group, branch }]);
    else await session.unpublishRelease(branch);
  } catch (caught) {
    const error = /** @type {Caught} */ (caught);
    throw fail('PREVIEW_DISCARD_REJECTED', error?.code || error?.message || 'The page refused to discard this preview.', { cause: error });
  }
  let deletedRef=false,/** @type {string | null} */ sourceWarning=null;
  try{
    const repo=sourceRepo(session);
    if(await repo.isInitialized()){
      const refs=await repo.refs();
      const ref=refs.refs.find(item=>item.name===`refs/heads/${branch}`);
      if(ref){await repo.deleteRef({ref:ref.name,expectedOldSha:ref.sha});deletedRef=true;}
    }
  }catch(error){sourceWarning=`Preview hidden, but its source ref still needs cleanup: ${/** @type {Error} */ (error).message}`;}

  return { discarded: true, branch, deletedRef, sourceWarning };
}

/**
 * One verified source followed by checks (`check`): an untrusted hint (`notifyHint`, `hint-driven`
 * mode only) or a timer (`poll` mode) only wakes a check, never supplies its result, and a check's
 * result replaces the last only when its revision does not go back. Overlapping wake-ups fold into
 * one follow-up check; a failed check retries with backoff (2 s doubling to 60 s).
 * @param {FollowSourceOptions} options
 */
function followSource({ sourceId, kind, check, mode, pollIntervalMs, checkOnStart = true, now = () => Date.now() }) {
  const listeners = /** @type {Set<(states: Readonly<Record<string, UpstreamWatchState>>) => void>} */ (new Set()), controller = new AbortController();
  let /** @type {UpstreamWatchState} */ state = { sourceId, kind, phase: 'idle', verified: null, lastCheckedAtMs: null, lastHintAtMs: null, consecutiveErrors: 0, error: null };
  let stopped = false, /** @type {Promise<void> | null} */ inFlight = null, followUp = false, /** @type {UpstreamHint | undefined} */ pendingHint;
  let /** @type {ReturnType<typeof setTimeout> | undefined} */ retryTimer, /** @type {ReturnType<typeof setInterval> | undefined} */ pollTimer;
  const snapshot = () => ({ [sourceId]: state });
  const emit = () => { const snap = snapshot(); for (const fn of listeners) { try { fn(snap); } catch { /* a listener never stops the follower */ } } };
  const settle = (/** @type {Partial<UpstreamWatchState>} */ patch) => { state = { ...state, ...patch }; emit(); };
  const retry = () => {
    clearTimeout(retryTimer);
    const delay = Math.min(60_000, 2_000 * 2 ** Math.min(6, Math.max(0, state.consecutiveErrors - 1)));
    retryTimer = setTimeout(() => { retryTimer = undefined; if (!stopped) void run(); }, delay);
  };
  /** @param {UpstreamHint} [hint] @returns {Promise<void>} */
  const run = hint => {
    if (stopped) return Promise.resolve();
    if (inFlight) { followUp = true; if (hint) pendingHint = hint; return inFlight; }
    clearTimeout(retryTimer); retryTimer = undefined;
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
  const notifyHint = (/** @type {UpstreamHint} */ hint, { force = false } = {}) => {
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
    subscribe: (/** @type {(states: Readonly<Record<string, UpstreamWatchState>>) => void} */ listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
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
 * @param {ApplicationSession | null | undefined} session
 * @param {Pick<UpstreamWatcherOptions, 'configuration' | 'serviceOrigin' | 'pageBaseUrl' | 'fetcher'> & { readonly upstream: UpstreamSpec | null, readonly pin: string }} options
 * @returns {Promise<UpstreamInspection>}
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
 * @param {ApplicationSession | null | undefined} session
 * @param {UpstreamWatcherOptions} [options]
 * @returns {Readonly<UpstreamWatcher>}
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
        updateAvailable: inspection.status === 'fast-forward' || inspection.status === 'diverged'
          || (inspection.status === 'blocked' && inspection.blockedReason !== 'artifact_pin_required'),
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
        const data = /** @type {{ readonly paranoid?: boolean, readonly watches?: readonly ({ readonly url?: unknown, readonly branch?: unknown } | null)[] } | null} */ (await listRes.json().catch(() => null));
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
      const data = /** @type {{ readonly paranoid?: boolean, readonly hints?: readonly { readonly latestRev?: unknown, readonly commitSha?: unknown, readonly treeRoot?: unknown, readonly observedAtMs?: unknown }[] } | null} */ (await res.json());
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
    notifyHint: (/** @type {Omit<UpstreamHint, 'sourceId'>} */ hint) => watcher.notifyHint({ ...hint, sourceId }),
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
 * @template T
 * @param {{ readonly base?: Readonly<Record<string, T>>, readonly ours?: Readonly<Record<string, T>>, readonly theirs?: Readonly<Record<string, T>> }} [files] Each side's files by path; text merges by line.
 * @returns {{ clean: boolean, merged: Record<string, T | string>, conflicts: string[] }}
 */
export function previewThreeWayMerge({ base = {}, ours = {}, theirs = {} } = {}) {
  const allPaths = [...new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)])].sort();
  const merged = /** @type {Record<string, T | string>} */ ({});
  const conflicts = /** @type {string[]} */ ([]);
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
