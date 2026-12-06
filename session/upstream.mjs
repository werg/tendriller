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
import { replayUpstreamRelease, bindUpstreamDescriptor, assertUpstreamApplicable } from './upstream-proof.mjs';
import { createCrossLogWatcher } from '@chronolog/peer-session/browser';
import { preparePublication, publicationFileHash } from './publication.mjs';
import { openPrivateRelease, publishPrivateRelease } from './private-publication.mjs';
import { createSourceRepo, redactGitRemoteUrl } from '../contract/source.mjs';

const LOG_ID_RE = /^[0-9a-f]{64}$/u;
const GIT_SHA_RE = /^[0-9a-f]{40}$/u;
const HEX64_RE = /^[0-9a-f]{64}$/u;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const canonical=value=>JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(key=>[key,v[key]])):v);

async function privateMirror(pageBaseUrl,fetcher,signal){
  if(!pageBaseUrl)return undefined;
  const {createCasMirrorClient}=await import('@chronolog/peer-session/mirror');
  const base=new URL('_tendril',pageBaseUrl.endsWith('/')?pageBaseUrl:pageBaseUrl+'/').href;
  return createCasMirrorClient(base,{fetch:(url,init)=>fetcher(url,{...init,credentials:'same-origin',...(signal?{signal}:{})})});
}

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
    try {
      const repo = createSourceRepo(session);
      const fromSource = await repo.upstream();
      if (fromSource) return withDomCommit(normalizeUpstreamSpec(fromSource));
    } catch { /* source topic optional */ }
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
      policy: 'prompt',
    }));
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
    const manifestText = await boundedResponseText(res, 1024 * 1024);
    const manifest = JSON.parse(manifestText);
    const manifestVerified = upstream.manifestHash !== null && upstream.manifestHash !== undefined &&
      await publicationFileHash(encoder.encode(manifestText)) === upstream.manifestHash;
    if (upstream.manifestHash && !manifestVerified) throw fail('UPSTREAM_MANIFEST_HASH_MISMATCH', 'The release manifest does not match the independently pinned artifact hash.');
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
    const descriptor = {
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
      verified: manifestVerified,
    };
    return manifestVerified ? bindUpstreamDescriptor(descriptor, { source: upstream.logId, url: upstream.url, packets: [] }) : descriptor;
  }

  if (!upstream.logId) throw fail('UPSTREAM_SOURCE_PIN_REQUIRED', 'Pin the independently obtained source log ID before inspecting a Tendril release.');
  const baseUrl = upstream.url.endsWith('/') ? upstream.url : `${upstream.url}/`;
  const releaseUrl = new URL(`_tendril/upstream/release?branch=${encodeURIComponent(upstream.branch)}`, baseUrl).href;
  const response = await fetcher(releaseUrl, { headers: { Accept: 'application/json' }, signal });
  if (!response.ok) throw fail('UPSTREAM_HISTORY_REQUIRED', `The source did not provide replayable publication evidence (${response.status}).`);
  const rel = JSON.parse(await boundedResponseText(response, 40 * 1024 * 1024));
  if (rel.logId && rel.logId !== upstream.logId) throw fail('UPSTREAM_LOG_ID_MISMATCH', 'The source does not match the pinned log ID.');
  if (rel.format !== 'tendriller-upstream-release/v1') throw fail('UPSTREAM_HISTORY_REQUIRED', 'A replayable publication descriptor is required.');
  const replay = await replayUpstreamRelease(upstream, rel);
  const { current, branch, topics } = replay;
  const signer = current.author ?? current.claim?.signer ?? null;
  if (upstream.trustedSigners.length > 0 && !upstream.trustedSigners.includes(signer)) throw fail('UPSTREAM_SIGNER_UNTRUSTED', 'The replayed publication does not match the target signer restriction.');
  const distrusted = topics.$builders?.distrusted;
  if (signer && (Array.isArray(distrusted) ? distrusted.includes(signer) : distrusted && Object.hasOwn(distrusted, signer))) throw fail('UPSTREAM_SIGNER_SANCTIONED', 'The publication signer is sanctioned by replayed source policy.');
  const revision = branch.revision;
  const assetVersion = Number.isSafeInteger(rel.servedVersion) && rel.servedVersion > 0 ? rel.servedVersion : revision;
  const files = current.files.map(f => ({ path: f.path, type: f.type, size: f.size, hash: f.hash,
    url: new URL(`_publications/${encodeURIComponent(String(assetVersion))}/${f.path}?raw=1`, baseUrl).href }));
  return bindUpstreamDescriptor({ kind: 'tendril', logId: upstream.logId, branch: upstream.branch, revision,
    version: current.version ?? null, sourceCommit: current.commitSha ?? null,
    bundleHash: current.treeRoot ?? null, treeRoot: current.treeRoot ?? null,
    derivation: current.derivation ?? null, signer, runtime: topics.$reducers?.runtime ?? null,
    reducers: topics.$reducers, entry: current.entry, files,
    changelog: Array.isArray(current.changelog) ? current.changelog.map(String) : (current.message ? [String(current.message)] : []),
    verified: true,
  }, { source: upstream.logId, url: upstream.url, packets: replay.packets });
}

async function boundedResponseText(response, maximum) {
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
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * Safe QuickJS dry-run for backwards-compatible reducer / schema upgrades (Item 5).
 * Compares upstream application reducer bindings against local `$reducers` & `$seals`:
 * - Identical bindings -> `unchanged` (fast-forward safe)
 * - Sealed topic changed -> `sealed` (hard-blocked from agent-free FF)
 * - Additive or updated reducer bindings -> verifies hash-pinned module CAS integrity
 *   and executes a read-only `session.simulate()` dry-run against real local state.
 */
export async function dryRunReducerUpgrade(session, remoteReducers, {
  localReducers = null,
  localSeals = null,
  fetcher = globalThis.fetch,
  upstreamBaseUrl = null,
  signal,
} = {}) {
  const remoteTopics = remoteReducers?.topics && typeof remoteReducers.topics === 'object' ? remoteReducers.topics : null;
  const localTopics = localReducers?.topics && typeof localReducers.topics === 'object' ? localReducers.topics : null;
  if (!remoteTopics) {
    return { status: 'unchanged', compatible: true, changedTopics: [], addedTopics: [], blockedTopics: [], verifiedPackages: {}, error: null };
  }
  const changedTopics = [];
  const addedTopics = [];
  const remoteImports = remoteReducers?.imports && typeof remoteReducers.imports === 'object' ? remoteReducers.imports : {};
  const localImports = localReducers?.imports && typeof localReducers.imports === 'object' ? localReducers.imports : {};

  for (const [topic, binding] of Object.entries(remoteTopics)) {
    if (topic.startsWith('$')) continue;
    const prev = localTopics?.[topic] ?? null;
    if (!prev) {
      addedTopics.push(topic);
      continue;
    }
    const prevMod = prev.module;
    const nextMod = binding?.module;
    const prevImp = prevMod ? localImports[prevMod] : null;
    const nextImp = nextMod ? remoteImports[nextMod] : null;
    if (canonical(prev)!==canonical(binding) || prevImp !== nextImp) {
      changedTopics.push(topic);
    }
  }
  for(const topic of Object.keys(localTopics??{}))if(!topic.startsWith('$')&&!Object.hasOwn(remoteTopics,topic))changedTopics.push(topic);
  // Dependencies can change behavior without changing a topic's direct binding.
  if(canonical(localImports)!==canonical(remoteImports)||canonical(localReducers?.packages??{})!==canonical(remoteReducers?.packages??{})||canonical(localReducers?.bundle??null)!==canonical(remoteReducers?.bundle??null)){
    for(const topic of Object.keys(remoteTopics))if(!topic.startsWith('$')&&!addedTopics.includes(topic)&&!changedTopics.includes(topic))changedTopics.push(topic);
  }
  if (!changedTopics.length && !addedTopics.length) {
    return { status: 'unchanged', compatible: true, changedTopics: [], addedTopics: [], blockedTopics: [], verifiedPackages: {}, error: null };
  }

  // Enforce $seals immutability: never touch a sealed reducer topic in agent-free mode.
  const sealedMap = localSeals?.reducers && typeof localSeals.reducers === 'object' ? localSeals.reducers : {};
  const blockedTopics = changedTopics.filter(t => localSeals?.frozenReducers === true || Boolean(sealedMap[t]));
  if (blockedTopics.length > 0) {
    return {
      status: 'sealed',
      compatible: false,
      changedTopics,
      addedTopics,
      blockedTopics,
      verifiedPackages: {},
      error: `Sealed reducer topic(s) cannot be modified automatically: ${blockedTopics.join(', ')}`,
    };
  }

  // Verify any newly referenced hash-pinned CAS module packages from upstream.
  const verifiedPackages = {};
  for (const topic of [...changedTopics, ...addedTopics]) {
    const mod = remoteTopics[topic]?.module;
    const ref = mod ? remoteImports[mod] : null;
    if (typeof ref === 'string' && ref.startsWith('cas:sha256-')) {
      const expectedHash = ref.slice('cas:sha256-'.length);
      if (upstreamBaseUrl) {
        const casUrl = new URL(`_tendril/cas/${expectedHash}`, upstreamBaseUrl.endsWith('/') ? upstreamBaseUrl : `${upstreamBaseUrl}/`).href;
        const res = await fetcher(casUrl, { signal });
        if (!res.ok) {
          return {
            status: 'incompatible',
            compatible: false,
            changedTopics,
            addedTopics,
            blockedTopics: [],
            verifiedPackages,
            error: `Could not fetch hash-pinned reducer package ${mod} (${res.status}).`,
          };
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        const actualHash = await publicationFileHash(bytes);
        if (actualHash !== expectedHash) {
          return {
            status: 'incompatible',
            compatible: false,
            changedTopics,
            addedTopics,
            blockedTopics: [],
            verifiedPackages,
            error: `Hash mismatch for reducer package ${mod}: expected ${expectedHash}, got ${actualHash}.`,
          };
        }
        verifiedPackages[mod] = { ref, hash: actualHash, bytes };
      } else {
        verifiedPackages[mod] = { ref, hash: expectedHash };
      }
    }
  }

  // Run read-only QuickJS dry-run simulation against real local state when `session.simulate` is available.
  if (typeof session?.simulate === 'function') {
    try {
      for (const candidate of Object.values(verifiedPackages)) {
        if (candidate.bytes && session.cas?.putRaw) await session.cas.putRaw(candidate.hash,candidate.bytes,'public');
      }
      const sim = await session.simulate({
        visibility: 'public',
        updates: [{topic:'$reducers',input:{
          imports: Object.fromEntries([...new Set([...changedTopics,...addedTopics].map(t=>remoteTopics[t]?.module).filter(Boolean))]
            .filter(module=>Object.hasOwn(remoteImports,module)).map(module=>[module,remoteImports[module]])),
          topics: Object.fromEntries([...changedTopics,...addedTopics].map(topic=>[topic,remoteTopics[topic]??null])),
        }}],
      });
      if (!sim || sim.ok !== true || sim.outcome !== 'accepted') {
        return {
          status: 'incompatible',
          compatible: false,
          changedTopics,
          addedTopics,
          blockedTopics: [],
          verifiedPackages,
          error: String(sim?.rejectionDetail || sim?.rejectionCode || 'Reducer dry-run simulation rejected the upgrade.'),
        };
      }
    } catch (err) {
      return {
        status: 'incompatible',
        compatible: false,
        changedTopics,
        addedTopics,
        blockedTopics: [],
        verifiedPackages,
        error: err?.message || String(err || 'Reducer dry-run simulation failed.'),
      };
    }
  } else if (changedTopics.length > 0) {
    // Existing topics changed without a simulator to prove migration safety -> escalate to agent.
    return {
      status: 'incompatible',
      compatible: false,
      changedTopics,
      addedTopics,
      blockedTopics: [],
      verifiedPackages,
      error: `Modified reducer topic(s) (${changedTopics.join(', ')}) require dry-run simulation or agent-assisted migration.`,
    };
  }

  return {
    status: 'compatible',
    compatible: true,
    changedTopics,
    addedTopics,
    blockedTopics: [],
    verifiedPackages,
    error: null,
  };
}

/**
 * Inspect upstream vs local page state and classify whether an agent-free fast-forward
 * upgrade is safe, whether the page has diverged (requiring an agent merge), or is blocked.
 */
export async function inspectUpstream(session, { upstream = null, configuration = null, serviceOrigin = null, fetcher = globalThis.fetch, signal } = {}) {
  const resolved = await resolveConfiguredUpstream(session, { upstream, configuration, serviceOrigin });
  if (!resolved) {
    return { status: 'none', fastForwardEligible: false, blockedReason: null, upstream: null, remote: null, ahead: 0, behind: 0, changelog: [], verified: false, reducerMigration: null };
  }
  const remote = await fetchUpstreamDescriptor(resolved, { fetcher, signal });

  if (!remote.verified) return { status: 'blocked', fastForwardEligible: false, blockedReason: 'artifact_pin_required',
    upstream: resolved, remote, ahead: 0, behind: 0, changelog: remote.changelog, verified: false, reducerMigration: null };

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
        reducerMigration: null,
      };
    }
  }

  // Evaluate reducer & schema compatibility via $seals check + safe QuickJS dry-run.
  const reducerMigration = remote.reducers
    ? await dryRunReducerUpgrade(session, remote.reducers, {
        localReducers,
        localSeals,
        fetcher,
        upstreamBaseUrl: resolved.kind === 'tendril' ? resolved.url : null,
        signal,
      })
    : { status: 'unchanged', compatible: true, changedTopics: [], addedTopics: [], blockedTopics: [], verifiedPackages: {}, error: null };

  if ((localSeals?.frozenReducers === true && remote.reducersChanged === true) || reducerMigration.status === 'sealed') {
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
      reducerMigration,
    };
  }
  // File-only updates cannot safely change the application reducer graph.
  if (!reducerMigration.compatible || reducerMigration.status !== 'unchanged') {
    return {
      status: 'diverged',
      fastForwardEligible: false,
      blockedReason: 'reducer_migration_required',
      upstream: resolved,
      remote,
      ahead: 0,
      behind: 1,
      changelog: remote.changelog,
      derivation: remote.derivation,
      verified: remote.verified,
      reducerMigration,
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
    reducerMigration,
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
  const assertReducerGraph=async()=>{
    if(!remote.reducers)return;
    const result=await dryRunReducerUpgrade(session,remote.reducers,{localReducers:await session.topic('$reducers'),localSeals:await session.topic('$seals')});
    if(result.status!=='unchanged')throw fail('UPSTREAM_REDUCER_REVIEW_REQUIRED','Application code or schema changed. Prepare and review a complete update preview.');
  };
  await assertReducerGraph();
  await assertUpstreamApplicable(session, upstream, remote);
  onProgress({ step: 'fetch', message: `Downloading ${remote.files.length} verified release files…` });

  const entries = [];
  const title = configuration?.params?.title || 'My Home';
  for (const file of remote.files) {
    if (file.path === 'configuration.json') continue;
    const res = await fetcher(file.url, { signal });
    if (!res.ok) throw fail('UPSTREAM_ASSET_FETCH_FAILED', `Could not download ${file.path} (${res.status}).`);
    let bytes = new Uint8Array(await res.arrayBuffer());
    if (!HEX64_RE.test(file.hash)) throw fail('UPSTREAM_FILE_HASH_REQUIRED', `Missing signed asset hash for ${file.path}.`);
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

  // Capture previous release before upgrading so we can arm the boot-failure rollback watchdog.
  let previousRelease = null;
  try {
    const pubs = await session?.topic?.(encrypted ? `chronolog.publications.${group}` : '$publications');
    const b = pubs?.branches?.[branch] ?? (branch === (pubs?.defaultBranch ?? 'main') ? pubs : null);
    if (b?.current?.treeRoot) {
      previousRelease = {
        revision: b.revision ?? b.current.revision ?? null,
        treeRoot: b.current.treeRoot,
        entry: b.current.entry || 'index.html',
        files: Array.isArray(b.current.files) ? b.current.files : [],
        version: b.current.version ?? null,
        branch,
        encrypted,
        group,
      };
    }
  } catch { /* optional */ }

  await assertUpstreamApplicable(session, upstream, remote);
  await assertReducerGraph();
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
    const published = await publishPrivateRelease(session, {
      files: entries,
      entry: remote.entry || 'index.html',
      group,
      branch,
      mirror:await privateMirror(pageBaseUrl,fetcher,signal),
      ...(remote.derivation ? { derivation: remote.derivation } : {}),
    });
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

  // Standard browser publisher path: sign `$publications` op on-log, then push op + assets to host mirror.
  const pubOp = await session.publishRelease({
    branch,
    entry: remote.entry || 'index.html',
    files: prepared.files,
    treeRoot: prepared.treeRoot,
    ...(remote.derivation ? { derivation: remote.derivation } : {}),
  });
  const outcome=await pubOp.materialized();
  if(outcome.outcome!=='accepted')throw fail('UPSTREAM_PUBLICATION_REJECTED',outcome.rejectionDetail||outcome.rejectionCode||'The page did not accept the update.');

  if (pageBaseUrl) {
    const opBytes = pubOp?.id && session.extensions?.call
      ? await session.extensions.call('publication.publicOp', [pubOp.id])
      : null;
    if(!opBytes)throw fail('UPSTREAM_PUBLICATION_BYTES_MISSING','The signed update is saved locally, but its upload bytes are unavailable. Retry after reconnecting.');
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

  return finishWithWatchdog({
    upgraded: true,
    mode: 'public',
    revision: pubOp?.revision ?? null,
    treeRoot: prepared.treeRoot,
    bundleHash: remote.bundleHash,
    commitSha: remote.sourceCommit,
  });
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

/** List previous signed releases on `$publications` (or `chronolog.publications.<group>`) available for 1-click rollback. */
export async function listRollbackTargets(session, { branch = 'main', encrypted = false, group = 'default', appId = null, storage = defaultStorage() } = {}) {
  const targets = [];
  const seenRoots = new Set();
  let currentTreeRoot = null;
  try {
    const topicName = encrypted ? `chronolog.publications.${group}` : '$publications';
    const pubs = await session?.topic?.(topicName);
    const b = pubs?.branches?.[branch] ?? (branch === (pubs?.defaultBranch ?? 'main') ? pubs : null);
    currentTreeRoot = b?.current?.treeRoot ?? null;
    if (currentTreeRoot) seenRoots.add(currentTreeRoot);
    const history = Array.isArray(b?.history) ? b.history
      : Array.isArray(b?.releases) ? b.releases
      : Array.isArray(pubs?.history) ? pubs.history
      : [];
    for (let i = history.length - 1; i >= 0; i--) {
      const rel = history[i];
      if (!rel?.treeRoot || seenRoots.has(rel.treeRoot)) continue;
      seenRoots.add(rel.treeRoot);
      targets.push({
        revision: rel.revision ?? i,
        treeRoot: rel.treeRoot,
        entry: rel.entry || 'index.html',
        files: Array.isArray(rel.files) ? rel.files : [],
        version: rel.version ?? (rel.revision != null ? `v${rel.revision}` : `rev ${i}`),
        publishedAtMs: rel.publishedAtMs ?? rel.atMs ?? null,
        branch,
        encrypted,
        group,
      });
    }
  } catch { /* optional */ }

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
 * Append-only 1-click rollback: publishes a new monotonic `$publications` (or private group) release
 * pointing to a verified prior release's `treeRoot` — never rewrites log history.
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
    const opened=await openPrivateRelease(session,target,{signal,eagerBytes:Infinity});
    const files=[...opened.files].map(([path,file])=>({path,bytes:file.bytes,type:file.type}));
    const result=await publishPrivateRelease(session,{files,entry:opened.entry,css:opened.css,params:opened.params,group,branch,mirror:await privateMirror(pageBaseUrl,fetcher,signal)});
    if(appId)clearUpgradeWatchdog(appId,storage);
    return {rolledBack:true,mode:'encrypted',branch,treeRoot:result.treeRoot,revision:result.revision};
  }
  if (typeof publishPublicRelease === 'function') {
    const receipt = await publishPublicRelease({ target, branch, rollback: true });
    if (appId) clearUpgradeWatchdog(appId, storage);
    return { rolledBack: true, mode: 'public', branch, treeRoot: target.treeRoot, revision: receipt?.revision ?? null };
  }
  const pubOp = await session.publishRelease({
    branch,
    entry: target.entry || 'index.html',
    files: Array.isArray(target.files) ? target.files : [],
    treeRoot: target.treeRoot,
  });
  const outcome=await pubOp.materialized();
  if(outcome.outcome!=='accepted')throw fail('UPSTREAM_PUBLICATION_REJECTED',outcome.rejectionDetail||outcome.rejectionCode||'The page did not accept the restore.');
  if (pageBaseUrl) {
    const opBytes = pubOp?.id&&session.extensions?.call?await session.extensions.call('publication.publicOp', [pubOp.id]):null;
    if(!opBytes)throw fail('UPSTREAM_PUBLICATION_BYTES_MISSING','The restore is saved locally, but its upload bytes are unavailable. Retry after reconnecting.');
    if (opBytes) {
      const b64Op = typeof Buffer === 'function'
        ? Buffer.from(opBytes).toString('base64')
        : btoa(String.fromCharCode(...new Uint8Array(opBytes)));
      const endpoint = new URL('_tendril/peers/publications', pageBaseUrl.endsWith('/') ? pageBaseUrl : `${pageBaseUrl}/`).href;
      const response=await fetcher(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ action: 'publish', operation: b64Op, assets: {} }),
        signal,
      });
      if(!response.ok)throw fail('UPSTREAM_HOST_PUBLISH_FAILED',`The page saved the restore locally, but uploading it failed (${response.status}). Retry when connected.`);
    }
  }
  if (appId) clearUpgradeWatchdog(appId, storage);
  return { rolledBack: true, mode: 'public', branch, treeRoot: target.treeRoot, revision: pubOp?.revision ?? null };
}

// ============================================================================
// Item 3: Preview Branch (`P~upgrade-upstream/` / `#~upgrade-upstream/`) Bar Helpers
// ============================================================================

/** Detect whether the current page URL/branch is an `upgrade-*` preview branch. */
export function detectActivePreviewBranch({ branch = null, location = globalThis.location } = {}) {
  const candidates = [];
  if (typeof branch === 'string' && branch.trim()) candidates.push({ name: branch.trim(), transport: 'explicit' });
  const runtimeBranch = globalThis.window?.tendril?.branch;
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
export async function inspectPreviewBranch(session, { branch, baseBranch = 'main', encrypted = false, group = 'default' } = {}) {
  if (!branch) throw fail('PREVIEW_BRANCH_REQUIRED', 'Preview branch name is required.');
  let release = null;
  let commits = [];
  let diffFiles = [];
  try {
    const topicName = encrypted ? `chronolog.publications.${group}` : '$publications';
    const pubs = await session?.topic?.(topicName);
    const b = pubs?.branches?.[branch] ?? null;
    if (b?.current) {
      release = {
        revision: b.revision ?? b.current.revision ?? null,
        treeRoot: b.current.treeRoot ?? null,
        entry: b.current.entry || 'index.html',
        files: Array.isArray(b.current.files) ? b.current.files : [],
        version: b.current.version ?? null,
      };
    }
  } catch { /* optional */ }
  try {
    const repo = createSourceRepo(session);
    if (await repo.isInitialized()) {
      const logRes = await repo.log?.({ ref: `refs/heads/${branch}`, limit: 12 }).catch(() => null);
      if (Array.isArray(logRes?.commits)) commits = logRes.commits;
      const diffRes = await repo.diff?.({ base: `refs/heads/${baseBranch}`, head: `refs/heads/${branch}` }).catch(() => null);
      if (Array.isArray(diffRes?.files)) diffFiles = diffRes.files;
      else if (Array.isArray(diffRes?.changes)) diffFiles = diffRes.changes;
    }
  } catch { /* source optional */ }
  return { branch, baseBranch, release, commits, diffFiles };
}

/** Promote a verified `upgrade-*` preview branch release onto `targetBranch` (`main`). */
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
} = {}) {
  if (!branch || branch === targetBranch) throw fail('PREVIEW_BRANCH_INVALID', 'Preview branch must differ from target branch.');
  const info = await inspectPreviewBranch(session, { branch, baseBranch: targetBranch, encrypted, group });
  if (!info.release?.treeRoot) {
    throw fail('PREVIEW_RELEASE_MISSING', `Preview branch "${branch}" does not have a published release to promote.`);
  }
  // Arm rollback watchdog against current targetBranch release before promoting.
  let previousRelease = null;
  try {
    const topicName = encrypted ? `chronolog.publications.${group}` : '$publications';
    const pubs = await session?.topic?.(topicName);
    const b = pubs?.branches?.[targetBranch] ?? (targetBranch === (pubs?.defaultBranch ?? 'main') ? pubs : null);
    if (b?.current?.treeRoot) {
      previousRelease = {
        revision: b.revision ?? b.current.revision ?? null,
        treeRoot: b.current.treeRoot,
        entry: b.current.entry || 'index.html',
        files: Array.isArray(b.current.files) ? b.current.files : [],
        version: b.current.version ?? null,
        branch: targetBranch,
        encrypted,
        group,
      };
    }
  } catch { /* optional */ }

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
export async function discardPreviewBranch(session, { branch, encrypted = false, group = 'default' } = {}) {
  if (!branch || branch === 'main') throw fail('PREVIEW_BRANCH_INVALID', 'Cannot discard main branch.');
  const topicName=encrypted?`chronolog.publications.${group}`:'$publications';
  const operation=await session.submit({updates:[{topic:topicName,input:{action:'deleteBranch',branch}}]});
  const outcome=await operation.materialized();
  if(outcome.outcome!=='accepted')throw fail('PREVIEW_DISCARD_REJECTED',outcome.rejectionCode||'The page refused to discard this preview.');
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
 * Generalized cross-log upstream watcher (Phases 2 & 6).
 * Uses Chronolog's `createCrossLogWatcher`:
 * - Non-Paranoid pages use `hint-driven` mode (untrusted host hints + live WebSocket push frames
 *   wake up Layer-1 verification; automatically registers the host watch once on attach).
 * - Paranoid pages use `poll` mode (direct client checks, zero host watches, hints, or WS frames).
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
  const watcher = createCrossLogWatcher({
    mode,
    pollIntervalMs,
    checkOnStart: true,
    sources: [{
      sourceId,
      kind: 'release-head',
      async check({ signal }) {
        const inspection = await inspectUpstream(session, { upstream, configuration, serviceOrigin, fetcher, signal });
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

  // Live WebSocket push hints over the existing discovery socket (strictly disabled in Paranoid mode).
  let unsubscribePush = () => {};
  if (!paranoid && typeof session?.extensions?.subscribe === 'function') {
    unsubscribePush = session.extensions.subscribe(msg => {
      if (msg?.topic !== 'upstream_hint' || !msg.hint) return;
      const h = msg.hint;
      watcher.notifyHint({
        sourceId,
        revision: typeof h.latestRev === 'number' ? h.latestRev : undefined,
        commitSha: typeof h.commitSha === 'string' ? h.commitSha : undefined,
        treeRoot: typeof h.treeRoot === 'string' ? h.treeRoot : undefined,
        observedAtMs: typeof h.observedAtMs === 'number' ? h.observedAtMs : Date.now(),
      });
    });
  }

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
    checkNow: () => watcher.checkNow(sourceId),
    notifyHint: hint => watcher.notifyHint({ ...hint, sourceId }),
    pullHostHints,
    ensureHostWatch,
    stop() {
      unsubscribe();
      unsubscribePush();
      watcher.stop();
    },
  });
}
