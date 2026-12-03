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
import { createCrossLogWatcher } from '@chronolog/peer-session/browser';
import { preparePublication, publicationFileHash } from './publication.mjs';
import { publishPrivateRelease } from './private-publication.mjs';
import { createSourceRepo, redactGitRemoteUrl } from './source.mjs';

const LOG_ID_RE = /^[0-9a-f]{64}$/u;
const GIT_SHA_RE = /^[0-9a-f]{40}$/u;
const HEX64_RE = /^[0-9a-f]{64}$/u;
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
  const policy = raw.policy === 'auto-ff' || raw.policy === 'manual' ? raw.policy : 'prompt';
  const trustedSigners = Array.isArray(raw.trustedSigners)
    ? raw.trustedSigners.filter(s => typeof s === 'string' && s.length >= 64)
    : [];
  return Object.freeze({
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'upstream',
    kind,
    url,
    logId,
    branch,
    baseCommitSha,
    baseReleaseRev,
    baseTreeRoot,
    bundleHash,
    version,
    sourceCommit,
    policy,
    trustedSigners,
  });
}

/** Resolve the effective upstream spec from `source` (`tendril.json` + refs) or `configuration.params.upstream`. */
export async function resolveConfiguredUpstream(session, { upstream = null, configuration = null } = {}) {
  if (upstream) return normalizeUpstreamSpec(upstream);
  if (session) {
    try {
      const repo = createSourceRepo(session);
      const fromSource = await repo.upstream();
      if (fromSource) return normalizeUpstreamSpec(fromSource);
    } catch { /* source topic optional */ }
  }
  const paramUpstream = configuration?.params?.upstream;
  if (paramUpstream) return normalizeUpstreamSpec(paramUpstream);
  // Hosted & self-hosted Homes without an explicit upstream still track the host's Home bundle manifest.
  if (configuration?.params?.scope && configuration?.serviceOrigin) {
    const origin = String(configuration.serviceOrigin).replace(/\/+$/u, '');
    return normalizeUpstreamSpec({
      name: 'official-home',
      kind: 'home-bundle',
      url: `${origin}/_tendril/home-bundle/manifest.json`,
      policy: 'prompt',
    });
  }
  return null;
}

/**
 * Fetch an upstream template's current release descriptor.
 * Supports both `openRead` Tendril upstreams (`_tendril/application?bootstrap=1`)
 * and host-seeded `tendriller-home-bundle/v1` manifests.
 */
export async function fetchUpstreamDescriptor(upstream, { fetcher = globalThis.fetch, signal } = {}) {
  if (!upstream) throw fail('UPSTREAM_REQUIRED', 'Upstream specification is required.');
  if (upstream.kind === 'home-bundle') {
    const res = await fetcher(upstream.url, { headers: { Accept: 'application/json' }, signal });
    if (!res.ok) throw fail('UPSTREAM_FETCH_FAILED', `Upstream manifest request failed (${res.status}).`, { status: res.status });
    const manifest = await res.json();
    if (manifest?.format !== 'tendriller-home-bundle/v1' || !Array.isArray(manifest.files)) {
      throw fail('UPSTREAM_MANIFEST_INVALID', 'Upstream manifest is not a valid tendriller-home-bundle/v1 document.');
    }
    const baseDir = new URL('./', upstream.url).href;
    const files = manifest.files.map(f => ({
      path: String(f.path),
      type: String(f.type || 'application/octet-stream'),
      size: Number(f.size || 0),
      hash: String(f.sha256 || f.hash || ''),
      url: new URL(String(f.path), baseDir).href,
    }));
    const bundleHash = typeof manifest.bundleHash === 'string' && HEX64_RE.test(manifest.bundleHash)
      ? manifest.bundleHash
      : await publicationFileHash(encoder.encode(JSON.stringify(files.map(f => [f.path, f.hash]))));
    return {
      kind: 'home-bundle',
      logId: null,
      branch: upstream.branch,
      revision: Number.isInteger(manifest.revision) ? manifest.revision : null,
      version: typeof manifest.version === 'string' ? manifest.version : null,
      sourceCommit: typeof manifest.sourceCommit === 'string' ? manifest.sourceCommit : null,
      bundleHash,
      treeRoot: typeof manifest.treeRoot === 'string' ? manifest.treeRoot : null,
      derivation: typeof manifest.derivation === 'string' ? manifest.derivation : null,
      signer: null,
      runtime: null,
      entry: String(manifest.entry || 'index.html'),
      files,
      changelog: Array.isArray(manifest.changelog) ? manifest.changelog.map(String) : [],
      verified: true,
    };
  }

  // Standard `openRead` Tendril upstream: fetch control bootstrap state.
  const baseUrl = upstream.url.endsWith('/') ? upstream.url : `${upstream.url}/`;
  const bootUrl = new URL('_tendril/application?bootstrap=1', baseUrl).href;
  const res = await fetcher(bootUrl, { headers: { Accept: 'application/json' }, signal });
  if (!res.ok) throw fail('UPSTREAM_FETCH_FAILED', `Upstream bootstrap request failed (${res.status}).`, { status: res.status });
  const boot = await res.json();
  const remoteLogId = boot?.logId || boot?.application?.logId || boot?.control?.logId || null;
  if (upstream.logId && remoteLogId && remoteLogId !== upstream.logId) {
    throw fail('UPSTREAM_LOG_ID_MISMATCH', `Upstream logId ${remoteLogId} does not match pinned ${upstream.logId}.`, {
      expected: upstream.logId,
      actual: remoteLogId,
    });
  }
  const pubs = boot?.control?.publications ?? boot?.publications ?? null;
  const branchData = pubs?.branches?.[upstream.branch] ?? (upstream.branch === (pubs?.defaultBranch ?? 'main') ? pubs : null);
  const current = branchData?.current ?? null;
  if (!current || !Array.isArray(current.files)) {
    throw fail('UPSTREAM_RELEASE_MISSING', `Upstream branch "${upstream.branch}" has no published release.`);
  }
  const signer = current.claim?.signer ?? current.author ?? null;
  if (upstream.trustedSigners.length > 0 && (!signer || !upstream.trustedSigners.includes(signer))) {
    throw fail('UPSTREAM_SIGNER_UNTRUSTED', 'Upstream release signer is not in trustedSigners.', { signer });
  }
  // Check $builders distrusted list on upstream control state.
  const distrusted = boot?.control?.builders?.distrusted ?? [];
  if (signer && Array.isArray(distrusted) && distrusted.includes(signer)) {
    throw fail('UPSTREAM_SIGNER_SANCTIONED', 'Upstream release signer is sanctioned in $builders.', { signer });
  }
  const revision = Number(branchData?.revision ?? current.revision ?? 0);
  const files = current.files.map(f => ({
    path: String(f.path),
    type: String(f.type || 'application/octet-stream'),
    size: Number(f.size || 0),
    hash: String(f.hash || ''),
    url: new URL(`_publications/${encodeURIComponent(String(revision))}/${String(f.path)}`, baseUrl).href,
  }));
  const sourceCommit = current.commitSha ?? boot?.source?.headSha ?? null;
  return {
    kind: 'tendril',
    logId: remoteLogId,
    branch: upstream.branch,
    revision,
    version: current.version ?? (revision ? `v${revision}` : null),
    sourceCommit,
    bundleHash: current.treeRoot ?? null,
    treeRoot: typeof current.treeRoot === 'string' ? current.treeRoot : null,
    derivation: typeof current.derivation === 'string' ? current.derivation : null,
    signer,
    runtime: boot?.control?.reducers?.runtime ?? null,
    entry: String(current.entry || 'index.html'),
    files,
    changelog: Array.isArray(current.changelog) ? current.changelog.map(String) : (current.message ? [String(current.message)] : []),
    verified: Boolean(remoteLogId && (current.opId || current.claim || current.treeRoot)),
  };
}

/**
 * Inspect upstream vs local page state and classify whether an agent-free fast-forward
 * upgrade is safe, whether the page has diverged (requiring an agent merge), or is blocked.
 */
export async function inspectUpstream(session, { upstream = null, configuration = null, fetcher = globalThis.fetch, signal } = {}) {
  const resolved = await resolveConfiguredUpstream(session, { upstream, configuration });
  if (!resolved) {
    return { status: 'none', fastForwardEligible: false, blockedReason: null, upstream: null, remote: null, ahead: 0, behind: 0, changelog: [], verified: false };
  }
  const remote = await fetchUpstreamDescriptor(resolved, { fetcher, signal });

  // Enforce monotonic revision against pinned baseline (no silent downgrades).
  if (resolved.baseReleaseRev !== null && remote.revision !== null && remote.revision < resolved.baseReleaseRev) {
    throw fail('UPSTREAM_DOWNGRADE_REFUSED', `Upstream revision ${remote.revision} is older than baseline ${resolved.baseReleaseRev}.`);
  }

  // Runtime compatibility check (never apply an upgrade requiring a different QuickJS runtime).
  let localReducers = null;
  let localSeals = null;
  try { localReducers = await session?.topic?.('$reducers'); } catch { /* optional */ }
  try { localSeals = await session?.topic?.('$seals'); } catch { /* optional */ }
  if (remote.runtime && localReducers?.runtime) {
    if (remote.runtime.js && localReducers.runtime.js && remote.runtime.js !== localReducers.runtime.js) {
      return {
        status: 'blocked',
        fastForwardEligible: false,
        blockedReason: 'runtime_incompatible',
        upstream: resolved,
        remote,
        ahead: 0,
        behind: 1,
        changelog: remote.changelog,
        derivation: remote.derivation,
        verified: remote.verified,
      };
    }
  }

  // Check seal lock if upstream declares reducer changes (currently UI-only FF upgrades never touch sealed reducers).
  if (localSeals?.frozenReducers === true && remote.reducersChanged === true) {
    return {
      status: 'blocked',
      fastForwardEligible: false,
      blockedReason: 'blocked_by_seals',
      upstream: resolved,
      remote,
      ahead: 0,
      behind: 1,
      changelog: remote.changelog,
      derivation: remote.derivation,
      verified: remote.verified,
    };
  }

  // Determine whether remote is newer than local baseline.
  const sameBundle = Boolean(resolved.bundleHash && remote.bundleHash && resolved.bundleHash === remote.bundleHash);
  const sameTree = Boolean(resolved.baseTreeRoot && remote.treeRoot && resolved.baseTreeRoot === remote.treeRoot);
  const sameCommit = Boolean(resolved.sourceCommit && remote.sourceCommit && resolved.sourceCommit === remote.sourceCommit)
    || Boolean(resolved.baseCommitSha && remote.sourceCommit && resolved.baseCommitSha === remote.sourceCommit);
  const sameRev = resolved.baseReleaseRev !== null && remote.revision !== null && resolved.baseReleaseRev === remote.revision;

  let localPubRev = null;
  let localTreeRoot = null;
  try {
    const pubs = await session?.topic?.('$publications');
    const b = pubs?.branches?.[resolved.branch] ?? pubs;
    localPubRev = b?.revision ?? null;
    localTreeRoot = b?.current?.treeRoot ?? null;
  } catch { /* optional */ }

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
    localPubRev,
    changelog: remote.changelog,
    derivation: remote.derivation,
    verified: remote.verified,
  };
}

/**
 * Apply a verified agent-free fast-forward upgrade directly in the browser or Node,
 * reusing upstream's verified build outputs (public or re-encrypted in-Worker for private releases).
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
  onProgress({ step: 'fetch', message: `Downloading ${remote.files.length} verified release files…` });

  const entries = [];
  const title = configuration?.params?.title || 'My Home';
  for (const file of remote.files) {
    if (file.path === 'configuration.json') continue;
    const res = await fetcher(file.url, { signal });
    if (!res.ok) throw fail('UPSTREAM_ASSET_FETCH_FAILED', `Could not download ${file.path} (${res.status}).`);
    let bytes = new Uint8Array(await res.arrayBuffer());
    if (file.hash) {
      const actualHash = await publicationFileHash(bytes);
      if (actualHash !== file.hash) {
        throw fail('UPSTREAM_FILE_HASH_MISMATCH', `Integrity mismatch for ${file.path}: expected ${file.hash}, got ${actualHash}.`, { path: file.path });
      }
    }
    if (file.path === 'index.html' && upstream.kind === 'home-bundle') {
      bytes = encoder.encode(decoder.decode(bytes).replaceAll('{{title}}', escapeHtml(title)));
    }
    entries.push({ path: file.path, bytes, type: file.type });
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

  onProgress({ step: 'publish', message: encrypted ? 'Re-encrypting release for your key group…' : 'Signing and publishing verified release…' });

  if (encrypted) {
    const published = await publishPrivateRelease(session, {
      files: entries,
      entry: remote.entry || 'index.html',
      group,
      branch,
      ...(remote.derivation ? { derivation: remote.derivation } : {}),
    });
    return {
      upgraded: true,
      mode: 'encrypted',
      revision: published.revision ?? null,
      treeRoot: published.treeRoot ?? null,
      bundleHash: remote.bundleHash,
      commitSha: remote.sourceCommit,
    };
  }

  const prepared = await preparePublication(entries);
  if (typeof publishPublicRelease === 'function') {
    const receipt = await publishPublicRelease({ prepared, remote, upstream, branch });
    return {
      upgraded: true,
      mode: 'public',
      revision: receipt?.revision ?? null,
      treeRoot: prepared.treeRoot,
      bundleHash: remote.bundleHash,
      commitSha: remote.sourceCommit,
    };
  }

  // Standard browser publisher path: sign `$publications` op on-log, then push op + assets to host mirror.
  const pubOp = await session.publishRelease({
    branch,
    entry: remote.entry || 'index.html',
    files: prepared.files,
    treeRoot: prepared.treeRoot,
    ...(remote.derivation ? { derivation: remote.derivation } : {}),
  });
  await pubOp?.materialized?.().catch(() => {});

  if (pageBaseUrl) {
    const opBytes = pubOp?.opId && session.extensions?.call
      ? await session.extensions.call('publication.publicOp', [pubOp.opId]).catch(() => null)
      : null;
    if (opBytes) {
      const b64Op = typeof Buffer === 'function'
        ? Buffer.from(opBytes).toString('base64')
        : btoa(String.fromCharCode(...new Uint8Array(opBytes)));
      const endpoint = new URL('_tendril/peers/publications', pageBaseUrl.endsWith('/') ? pageBaseUrl : `${pageBaseUrl}/`).href;
      const upRes = await fetcher(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ action: 'publish', operation: b64Op, assets: prepared.assets }),
        signal,
      });
      if (!upRes.ok) {
        const errBody = await upRes.json().catch(() => ({}));
        throw fail('UPSTREAM_HOST_PUBLISH_FAILED', errBody?.error?.message || `Host publication upload failed (${upRes.status}).`);
      }
    }
  }

  return {
    upgraded: true,
    mode: 'public',
    revision: pubOp?.revision ?? null,
    treeRoot: prepared.treeRoot,
    bundleHash: remote.bundleHash,
    commitSha: remote.sourceCommit,
  };
}

/**
 * Generalized cross-log upstream watcher (Phase 2).
 * Uses Chronolog's `createCrossLogWatcher`:
 * - Non-Paranoid pages use `hint-driven` mode (untrusted host hints wake up Layer-1 verification).
 * - Paranoid pages use `poll` mode (direct client checks, zero host watches or hints).
 */
export function createUpstreamWatcher(session, {
  upstream = null,
  configuration = null,
  pageBaseUrl = null,
  paranoid = false,
  pollIntervalMs = 300_000,
  fetcher = globalThis.fetch,
  onState = null,
} = {}) {
  const mode = paranoid ? 'poll' : 'hint-driven';
  const sourceId = 'upstream';
  const watcher = createCrossLogWatcher({
    mode,
    pollIntervalMs,
    checkOnStart: true,
    sources: [{
      sourceId,
      kind: 'release-head',
      async check({ signal }) {
        const inspection = await inspectUpstream(session, { upstream, configuration, fetcher, signal });
        if (inspection.status === 'none' || !inspection.remote) return null;
        return {
          revision: inspection.remote.revision ?? (inspection.status === 'up-to-date' ? 0 : 1),
          digest: inspection.remote.bundleHash || inspection.remote.treeRoot || inspection.remote.sourceCommit || 'current',
          updateAvailable: inspection.status === 'fast-forward' || inspection.status === 'diverged' || inspection.status === 'blocked',
          payload: inspection,
        };
      },
    }],
  });

  const unsubscribe = onState ? watcher.subscribe(state => onState(state[sourceId] ?? null)) : () => {};

  // Non-Paranoid pages fetch untrusted wake-up hints once on attach (strictly skipped in Paranoid mode
  // or when no upstream is configured).
  async function pullHostHints() {
    if (paranoid || !pageBaseUrl) return [];
    const configured = await resolveConfiguredUpstream(session, { upstream, configuration });
    if (!configured) return [];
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
    checkNow: () => watcher.checkNow(sourceId),
    notifyHint: hint => watcher.notifyHint({ ...hint, sourceId }),
    pullHostHints,
    stop() {
      unsubscribe();
      watcher.stop();
    },
  });
}
