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
import type {
  OpenedFile,
  OpenedPrivateRelease,
  PrivateRelease,
  PrivateReleasesState,
  PublishedPrivateRelease,
} from '../contract/private-publication.ts';
import { escapeTemplateText } from '../contract/page-template.ts';
import type { ReleaseChannelSource } from '../contract/release-channel.ts';
import type { SourceCommit, SourceRepo, SourceSession } from '../contract/source-types.d.mts';
import type { UpstreamListing } from '../contract/source-upstreams-types.d.mts';
import { parseManifest, templateUpstream, upstreamLayers } from '../contract/source-layers.ts';
import { PAGE_MANIFEST_FILE, createSourceRepo, normalizeSourcePath, redactGitRemoteUrl } from '../contract/source.ts';
import type { Caught, LogApplicationSession } from './log-primitives.ts';
import { logReleaseHistory, preparePublication, publicationFileHash, releaseFileRecord, uploadReleaseAssets } from './publication.ts';
import type { PublicationAsset, PublicationEntry, PublicationFile } from './publication.ts';
import { normalizeReleaseChannelSource, readVerifiedReleaseEntry } from './release-channel.ts';
import type { ReleaseChannelEntry, ReleaseChannelReadOptions } from './release-channel.ts';
import { assertUpstreamApplicable, bindUpstreamDescriptor } from './upstream-proof.ts';
import type { RemoteLogApplication } from '@chronolog/peer-session/log-service';
import type { ReleaseFileRecord } from './publication.ts';
import type { PageSession } from './page-session.ts';

/** The page's session: its log application session, the owner port's client of it, or the page session over either. */
export type ApplicationSession = LogApplicationSession | RemoteLogApplication | PageSession;

/** What reading the upstream state needs: the page's session, or one that answers its queries and owner extensions. */
export type UpstreamReadSession = ApplicationSession | (SourceSession & Partial<Pick<RemoteLogApplication, 'releases'>>);

/** What the upgrade path reads of a page's `configuration.json`; the rest is carried over unread. */
export interface UpstreamConfiguration {
  readonly applicationId?: string | null;
  readonly serviceOrigin?: string | null;
  readonly params?: Readonly<Record<string, unknown>> | null;
  readonly [key: string]: unknown;
}

export interface UpstreamSpec {
  readonly name: string;
  readonly kind: 'tendril' | 'home-bundle';
  readonly url: string;
  readonly logId: string | null;
  readonly branch: string;
  readonly channel: string;
  readonly releaseChannel: Readonly<Required<ReleaseChannelSource>> | null;
  readonly releaseKey: string;
  readonly baseCommitSha: string | null;
  readonly baseReleaseRev: number | null;
  readonly baseTreeRoot: string | null;
  readonly bundleHash: string | null;
  /** SHA-256 of exact official manifest bytes, obtained independently of the download. */
  readonly manifestHash?: string | null;
  readonly version: string | null;
  readonly sourceCommit: string | null;
  readonly policy: 'auto' | 'prompt' | 'auto-ff' | 'manual';
  readonly trustedSigners: readonly string[];
  /** An entry of tendril.json's `upstream` list: its newer versions are source commits, which the page's owner asks it for. */
  readonly listed?: true;
}

export interface UpstreamDescriptor {
  readonly kind: 'tendril' | 'home-bundle';
  readonly logId: string | null;
  readonly branch: string;
  readonly revision: number | null;
  readonly version: string | null;
  readonly sourceCommit: string | null;
  readonly bundleHash: string | null;
  readonly treeRoot: string | null;
  readonly signer: string | null;
  readonly runtime: Record<string, unknown> | null;
  readonly entry: string;
  readonly files: readonly (PublicationFile & { readonly url: string })[];
  readonly changelog: readonly string[];
  readonly verified: boolean;
}

/** A release the signed channel names, whose files this device has not verified (or the host does not serve). */
type ReleaseHeadField = 'kind' | 'branch' | 'revision' | 'version' | 'sourceCommit' | 'treeRoot' | 'verified';
export type UpstreamReleaseHead = Pick<UpstreamDescriptor, ReleaseHeadField> & Partial<Omit<UpstreamDescriptor, ReleaseHeadField>>;

interface InspectionFields {
  readonly status: 'none' | 'up-to-date' | 'fast-forward' | 'diverged' | 'blocked';
  readonly blockedReason: string | null;
  readonly ahead: number;
  readonly behind: number;
  readonly changelog: readonly string[];
  readonly verified: boolean;
  /** The host serves the build this page runs, ahead of the signed channel, whose entry is `signedRelease`. */
  readonly awaitingSignedRelease?: true;
  readonly signedRelease?: UpstreamReleaseHead;
}
/** An upstream beside this page: only one that may be fast-forwarded is sure to carry its files. */
export type UpstreamInspection = InspectionFields & (
  | { readonly fastForwardEligible: true; readonly upstream: UpstreamSpec; readonly remote: UpstreamDescriptor }
  | { readonly fastForwardEligible: false; readonly upstream: UpstreamSpec | null; readonly remote: UpstreamReleaseHead | null }
);

export interface UpstreamSourceOptions {
  /** An upstream as configured: `normalizeUpstreamSpec` checks each field it reads. */
  readonly upstream?: unknown;
  readonly configuration?: UpstreamConfiguration | null;
  readonly serviceOrigin?: string | null;
}

/** A release to publish again. */
export interface RollbackRelease {
  readonly treeRoot: string;
  readonly entry?: string;
  readonly revision?: number | null;
  readonly version?: string | null;
  /** A private release's files, or a page log release's files by path. */
  readonly files?: PrivateRelease['files'] | readonly PublicationFile[] | Readonly<ReleaseFileRecord>;
  readonly branch?: string;
  readonly encrypted?: boolean;
  readonly group?: string;
}
export interface RollbackTarget extends RollbackRelease {
  readonly revision: number | null;
  readonly entry: string;
  readonly files: NonNullable<RollbackRelease['files']>;
  readonly version: string | null;
  readonly publishedAtMs?: number | null;
  readonly branch: string;
  readonly encrypted: boolean;
  readonly group: string;
  readonly fromWatchdog?: boolean;
}

/** Where a branch's release is: public on the page log, or (`encrypted`) a key group's private one. */
export interface ReleasePlace {
  readonly branch?: string;
  readonly encrypted?: boolean;
  readonly group?: string;
}
/** Publishes a public release in the page log's place: a prepared one, or an earlier one again. */
export type PublishPublicRelease = (release:
  | { readonly prepared: Awaited<ReturnType<typeof preparePublication>>; readonly remote: UpstreamDescriptor; readonly upstream: UpstreamSpec; readonly branch: string }
  | { readonly target: RollbackRelease; readonly branch: string; readonly rollback: true }
) => Promise<{ readonly revision?: number } | null | void>;
/** How a release reaches the page's host. */
export interface ReleaseDeliveryOptions {
  readonly pageBaseUrl?: string | null;
  readonly fetcher?: typeof fetch;
  readonly publishPublicRelease?: PublishPublicRelease | null;
  readonly signal?: AbortSignal;
}
export type WatchdogStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface FastForwardOptions extends ReleasePlace, ReleaseDeliveryOptions {
  readonly configuration?: UpstreamConfiguration | null;
  readonly onProgress?: (step: { readonly step: string; readonly message: string }) => void;
}
export interface FastForwardResult {
  readonly upgraded: true;
  readonly mode: 'public' | 'encrypted';
  readonly revision: number | null;
  readonly treeRoot: string | null;
  readonly bundleHash: string | null;
  readonly commitSha: string | null;
  readonly previousRelease: RollbackTarget | null;
}

/** What the boot-failure watchdog keeps of an upgrade: the release to roll back to. */
export interface UpgradeWatchdogRecord extends ReleasePlace {
  readonly previousRelease: RollbackRelease;
  readonly upgradedToRev?: number | null;
  readonly upgradedToTreeRoot?: string | null;
  readonly upgradedAtMs?: number;
}
/** An armed watchdog, with its deadline's start. */
export interface UpgradeWatchdog extends UpgradeWatchdogRecord {
  readonly armedAtMs?: number;
  readonly healthy?: boolean;
  readonly healthyAtMs?: number;
}

export interface RollbackOptions extends ReleasePlace, ReleaseDeliveryOptions {
  readonly appId?: string | null;
  readonly storage?: WatchdogStorage | null;
}
export interface PromoteOptions extends RollbackOptions {
  readonly branch: string;
  readonly targetBranch?: string;
}

/** A check's result that did not go back: its revision and digest, and the inspection it made (`payload`). */
export interface VerifiedUpstreamCheck {
  readonly revision: number;
  readonly digest: string;
  readonly updateAvailable: boolean;
  readonly payload: UpstreamInspection;
}
export interface UpstreamWatchState {
  readonly sourceId: string;
  readonly kind: string;
  readonly phase: 'idle' | 'checking' | 'current' | 'update-available' | 'error';
  readonly verified: VerifiedUpstreamCheck | null;
  readonly lastCheckedAtMs: number | null;
  readonly lastHintAtMs: number | null;
  readonly consecutiveErrors: number;
  readonly error: string | null;
}
/** An untrusted wake-up: it only starts a check. */
export interface UpstreamHint {
  readonly sourceId: string;
  readonly revision?: number;
  readonly commitSha?: string;
  readonly treeRoot?: string;
  readonly observedAtMs?: number;
}
export interface UpstreamWatcherOptions extends UpstreamSourceOptions {
  readonly pageBaseUrl?: string | null;
  readonly paranoid?: boolean;
  readonly autoWatch?: boolean;
  readonly pollIntervalMs?: number;
  readonly fetcher?: typeof fetch;
  readonly onState?: ((state: UpstreamWatchState | null) => void) | null;
}
export interface UpstreamWatcher {
  readonly mode: 'hint-driven' | 'poll';
  /** The followed source's state: the last verified check (`verified.payload` is the inspection), the phase, and the last error. */
  readonly snapshot: () => UpstreamWatchState | null;
  /** Check now (joining a check in flight); its outcome is in `snapshot()`. */
  readonly checkNow: () => Promise<void>;
  readonly notifyHint: (hint: Omit<UpstreamHint, 'sourceId'>) => void;
  /** The host's hints as it sent them, each already passed to `notifyHint`. */
  readonly pullHostHints: () => Promise<readonly unknown[]>;
  readonly ensureHostWatch: () => Promise<boolean>;
  readonly stop: () => void;
}

/** A `tendriller-home-bundle/v1` manifest as the host sent it: read only after its bytes matched the pinned digest, or as the host's bare claim. */
export interface HomeBundleManifest {
  readonly format?: string;
  readonly files?: readonly { readonly path: string; readonly sha256?: string; readonly hash?: string; readonly size: number; readonly type?: string }[];
  readonly treeRoot?: string | null;
  readonly entry?: string;
  readonly bundleHash?: unknown;
  readonly revision?: number;
  readonly version?: unknown;
  readonly sourceCommit?: unknown;
  readonly changelog?: unknown;
}
/** What `UPSTREAM_MANIFEST_HASH_MISMATCH` carries: the signed entry, and the host's manifest as its claim. */
export interface ManifestMismatchDetail {
  readonly release?: ReleaseChannelEntry;
  readonly hostManifest?: HomeBundleManifest;
}
export type FetchUpstreamOptions = ReleaseChannelReadOptions;

export {
  normalizeReleaseChannelSource,
  parseReleaseChannelEntry,
  readVerifiedReleaseChannel,
  readVerifiedReleaseEntry,
  readVerifiedReleaseContent,
} from './release-channel.ts';
export type { ReleaseChannelSource };

/** A release a branch held, as `branches.history` or `privatePub.history` answers it. */
type EarlierRelease = RollbackRelease & Partial<Omit<PrivateRelease, 'files'>> & { readonly publishedAtMs?: number | null };

/** A followed source's settings. */
interface FollowSourceOptions {
  readonly sourceId: string;
  readonly kind: string;
  check(options: { readonly signal: AbortSignal; readonly hint?: UpstreamHint }): Promise<VerifiedUpstreamCheck | null>;
  readonly mode: 'hint-driven' | 'poll' | 'manual';
  readonly pollIntervalMs: number;
  readonly checkOnStart?: boolean;
  readonly now?: () => number;
}

const LOG_ID_RE = /^[0-9a-f]{64}$/u;
const GIT_SHA_RE = /^[0-9a-f]{40}$/u;
const HEX64_RE = /^[0-9a-f]{64}$/u;
const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u;
const TEMPLATE_KEY_RE = /^template\/[a-z0-9][a-z0-9._/-]{0,117}$/u;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_RELEASE_FILE_BYTES = 32 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const fail = (code: string, message?: string, detail: object = {}): Error & { code: string } =>
  Object.assign(new Error(message), { code, ...detail });

/** The page's repository. A session without the owner's extensions has none to read: its reads are refused, as before `source.init`. */
const sourceRepo = (session: UpstreamReadSession): SourceRepo =>
  createSourceRepo(session as unknown as SourceSession);

/** The page owner's own methods, which a session served over its port has. */
const ownerExtensions = (session: UpstreamReadSession | null | undefined) =>
  session && 'extensions' in session && typeof session.extensions?.call === 'function' ? session.extensions : null;

/** Ask the page's owner. */
function askOwner(session: UpstreamReadSession, name: string, args: readonly unknown[]): Promise<unknown> {
  const extensions = ownerExtensions(session);
  if (!extensions) throw fail('PRIVATE_RELEASE_OWNER_REQUIRED', "Private releases are published and opened by the page's owner session.");
  return extensions.call(name, args);
}

function isAllowedHttpUrl(raw: string): boolean {
  try {
    const u = new URL(String(raw));
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

/** Validate and normalize an upstream template specification. */
export function normalizeUpstreamSpec(value: unknown): UpstreamSpec | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as { readonly [K in keyof UpstreamSpec]?: unknown };
  const url = typeof raw.url === 'string' ? redactGitRemoteUrl(raw.url.trim()) : '';
  if (!url || !isAllowedHttpUrl(url)) return null;
  const kind: UpstreamSpec['kind'] = raw.kind === 'home-bundle' || url.endsWith('/_tendril/home-bundle/manifest.json')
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
  const policy: UpstreamSpec['policy'] = raw.policy === 'auto' || raw.policy === 'auto-ff' || raw.policy === 'prompt' || raw.policy === 'manual' ? raw.policy : 'auto';
  const givenChannel = raw.releaseChannel as Partial<ReleaseChannelSource> | null | undefined; // Checked by the call
  const releaseChannel = normalizeReleaseChannelSource(
    givenChannel == null
      ? null
      : {
          ...givenChannel,
          viewName: givenChannel.viewName ?? (raw.channel as string | undefined),
        },
  );
  const releaseKey = raw.releaseKey ?? 'template/home';
  if (typeof releaseKey !== 'string' || !TEMPLATE_KEY_RE.test(releaseKey)) {
    throw fail('UPSTREAM_RELEASE_KEY_INVALID', 'The release key must name a template.');
  }
  const channel = releaseChannel?.viewName ?? (
    typeof raw.channel === 'string' && /^channel\/[a-z0-9][a-z0-9._-]{0,63}$/u.test(raw.channel.trim())
      ? raw.channel.trim()
      : 'channel/production'
  );
  const trustedSigners = Array.isArray(raw.trustedSigners)
    ? raw.trustedSigners.filter((s): s is string => typeof s === 'string' && s.length >= 64)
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
    ...(raw.listed === true ? { listed: true as const } : {}),
  });
}

/**
 * The upstream this page is compared with: the template an older `tendril.json` names, else the release its
 * published configuration follows (`params.upstream`), else the page its `tendril.json` lists as its base
 * (`listed`), which also stands for the same page named in the configuration.
 */
export async function resolveConfiguredUpstream(
  session: UpstreamReadSession | null | undefined,
  { upstream = null, configuration = null, serviceOrigin = null }: UpstreamSourceOptions = {},
): Promise<UpstreamSpec | null> {
  const domBundleCommit = typeof globalThis.document?.querySelector === 'function'
    ? globalThis.document.querySelector('meta[name="tendriller-bundle-commit"]')?.getAttribute('content')?.trim() || null
    : null;
  const withDomCommit = (spec: UpstreamSpec | null): UpstreamSpec | null => {
    if (!spec) return null;
    if (spec.kind === 'home-bundle' && !spec.sourceCommit && !spec.bundleHash && domBundleCommit && GIT_SHA_RE.test(domBundleCommit)) {
      return normalizeUpstreamSpec({ ...spec, sourceCommit: domBundleCommit, baseCommitSha: domBundleCommit });
    }
    return spec;
  };
  if (upstream) return withDomCommit(normalizeUpstreamSpec(upstream));
  let listed: UpstreamSpec | null = null;
  if (session) {
    let template = null;
    try {
      const manifest = parseManifest((await sourceRepo(session).read(null, PAGE_MANIFEST_FILE)).bytes);
      template = templateUpstream(manifest);
      const base = upstreamLayers(manifest).find((entry) => !entry.as);
      listed = base ? normalizeUpstreamSpec({
        name: 'base', url: base.from, logId: base.log, branch: base.branch, baseCommitSha: base.pin, policy: base.update === 'auto' ? 'auto' : 'prompt', listed: true,
      }) : null;
    } catch { /* source topic optional */ }
    if (template) return withDomCommit(normalizeUpstreamSpec(template));
  }
  const paramUpstream = configuration?.params?.upstream;
  if (paramUpstream) {
    const spec = normalizeUpstreamSpec(paramUpstream);
    const samePage = spec && listed && (spec.logId ? spec.logId === listed.logId : `${spec.url.replace(/\/+$/u, '')}/` === listed.url);
    if (!samePage) return withDomCommit(spec);
  }
  if (listed) return listed;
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
export async function fetchUpstreamDescriptor(
  upstream: UpstreamSpec,
  { fetcher = globalThis.fetch, signal, store }: ReleaseChannelReadOptions = {},
): Promise<UpstreamDescriptor> {
  if (!upstream) throw fail('UPSTREAM_REQUIRED', 'Upstream specification is required.');
  let release: ReleaseChannelEntry | null = null;
  if (upstream.releaseChannel) {
    ({ entry: release } = await readVerifiedReleaseEntry(upstream.releaseChannel, {
      key: upstream.releaseKey,
      fetcher,
      signal,
      store,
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
  if ((await publicationFileHash(manifestBytes)) !== pinnedManifestHash) {
    // The host's manifest comes along only as its claim (never evidence): inspectUpstream uses it to
    // tell a host serving this page's own build ahead of the channel from an unrelated manifest
    let hostManifest: HomeBundleManifest | null = null;
    try {
      hostManifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)) as HomeBundleManifest;
    } catch { /* malformed */ }
    throw fail('UPSTREAM_MANIFEST_HASH_MISMATCH', 'The release manifest does not match the independently pinned artifact hash.', {
      ...(release ? { release } : {}),
      ...(hostManifest && typeof hostManifest === 'object' && !Array.isArray(hostManifest) ? { hostManifest } : {}),
    });
  }
  const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)) as HomeBundleManifest | null;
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
  const paths = new Set<string>();
  const files = manifest.files.map((f) => {
    const path = normalizeSourcePath(f.path);
    const hash = f.sha256 ?? f.hash ?? '';
    if (
      path !== f.path ||
      paths.has(path) ||
      !HEX64_RE.test(hash) ||
      !Number.isSafeInteger(f.size) ||
      f.size < 0 ||
      f.size > MAX_RELEASE_FILE_BYTES
    ) {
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
    : await publicationFileHash(encoder.encode(JSON.stringify(files.map((f) => [f.path, f.hash]))));
  return bindUpstreamDescriptor(
    {
      kind: 'home-bundle',
      logId: null,
      branch: upstream.branch,
      revision: release?.seq ?? (typeof manifest.revision === 'number' && Number.isSafeInteger(manifest.revision) ? manifest.revision : null),
      version: release?.version ?? (typeof manifest.version === 'string' ? manifest.version : null),
      sourceCommit: release?.commitSha ?? (typeof manifest.sourceCommit === 'string' ? manifest.sourceCommit : null),
      bundleHash,
      treeRoot,
      signer: null,
      runtime: null,
      entry,
      files,
      changelog: Array.isArray(manifest.changelog) ? manifest.changelog.map(String) : [],
      verified: true,
    },
    { source: upstream.logId, url: upstream.url },
    upstream,
  );
}

/**
 * Another Tendril page's release, read from its public page log without signing in
 * (`openPublicLog`: every statement and fact verified, starting from the page's newest checkpoint).
 * The release register names each file's hash, size and type; the bytes come from the page's served
 * release and are checked against those hashes when applied. `trustedSigners` (when set) names
 * the devices whose releases this page takes.
 */
async function fetchTendrilUpstream(
  upstream: UpstreamSpec,
  { fetcher, signal, channelRelease }: { readonly fetcher: typeof fetch; readonly signal?: AbortSignal; readonly channelRelease: ReleaseChannelEntry | null },
): Promise<UpstreamDescriptor> {
  const pageUrl = new URL('./', upstream.url).href;
  const doFetch = (input: RequestInfo | URL, init: RequestInit = {}) => fetcher(input, { ...init, ...(signal ? { signal } : {}) });
  let logId = upstream.logId;
  if (logId === null) {
    const res = await doFetch(new URL('_tendril/log/page', pageUrl).href, { headers: { Accept: 'application/json' }, credentials: 'omit' });
    if (!res.ok) throw fail('UPSTREAM_FETCH_FAILED', `The upstream page did not answer for its log (${res.status}).`, { status: res.status });
    logId = ((await res.json()) as { readonly logId?: string | null } | null)?.logId ?? null;
    if (logId === null || !LOG_ID_RE.test(logId)) throw fail('UPSTREAM_FETCH_FAILED', 'The upstream page has no page log yet.');
  }
  const { openPublicLog } = await import('./log-public-reader.ts');
  let reader;
  try {
    reader = await openPublicLog(pageUrl, logId, { fetch: doFetch });
  } catch (error) {
    if ((error as Caught)?.code === 'PUBLIC_LOG_PRIVATE') {
      throw fail('UPSTREAM_PRIVATE', 'The upstream page is private: only a public page can be followed as an upstream.');
    }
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
    const files = Object.entries(release.files)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([path, f]) => ({
        path,
        type: String(f.type || 'application/octet-stream'),
        size: Number(f.size || 0),
        hash: String(f.hash),
        url: new URL(path.split('/').map(encodeURIComponent).join('/'), base).href,
      }));
    const descriptor: UpstreamDescriptor = {
      kind: 'tendril',
      logId,
      branch: upstream.branch,
      revision: (channelRelease?.seq as number | undefined) ?? reader.app.session.authority?.latestTimeMs ?? null,
      version: (channelRelease?.version as string | undefined) ?? null,
      sourceCommit: (channelRelease?.commitSha as string | undefined) ?? null,
      bundleHash: await publicationFileHash(encoder.encode(JSON.stringify(files.map((f) => [f.path, f.hash])))),
      treeRoot: release.treeRoot ?? null,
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

/**
 * A page that lists its upstreams: whether any has a newer version, as the page's owner finds (`upstreams.list`).
 * What is newer is source, which an update merges and the page then builds: never a fast-forward.
 */
async function inspectListedUpstreams(session: UpstreamReadSession | null | undefined, upstream: UpstreamSpec): Promise<UpstreamInspection> {
  const settled = { fastForwardEligible: false, blockedReason: null, ahead: 0, behind: 0, changelog: [] } as const;
  const owner = ownerExtensions(session);
  if (!owner) return { ...settled, status: 'none', upstream: null, remote: null, verified: false };
  const { upstreams } = (await owner.call('upstreams.list', [{ check: true }])) as UpstreamListing;
  const base = upstreams.find((entry) => !entry.as && entry.log === upstream.logId);
  if (base?.status === 'unreachable') throw fail('UPSTREAM_FETCH_FAILED', base.error?.message ?? `${base.from} did not answer.`);
  const newer = upstreams.filter((entry) => entry.status === 'available');
  const shown = base?.status === 'available' ? base : newer[0];
  return {
    ...settled,
    status: newer.length > 0 ? 'diverged' : 'up-to-date',
    upstream,
    remote: {
      kind: 'tendril', branch: upstream.branch, revision: null, version: null,
      sourceCommit: shown?.latest?.commit ?? upstream.baseCommitSha, treeRoot: null, verified: true,
    },
    behind: newer.length,
    changelog: newer.map((entry) => `${entry.name}: ${entry.latest?.message ?? ''}`),
    verified: true,
  };
}

async function boundedResponseBytes(response: Response, maximum: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length'));
  if (declared > maximum) throw fail('UPSTREAM_WITNESS_LIMIT', 'The source evidence exceeds the download limit.');
  const reader = response.body?.getReader();
  if (!reader) throw fail('UPSTREAM_HISTORY_REQUIRED');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) throw fail('UPSTREAM_WITNESS_LIMIT', 'The source evidence exceeds the download limit.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Inspect upstream vs local page state and classify whether an agent-free fast-forward
 * upgrade is safe, whether the page has diverged (requiring an agent merge), or is blocked.
 */
export async function inspectUpstream(
  session: UpstreamReadSession | null | undefined,
  { upstream = null, configuration = null, serviceOrigin = null, fetcher = globalThis.fetch, signal, store }: UpstreamSourceOptions & ReleaseChannelReadOptions = {},
): Promise<UpstreamInspection> {
  const resolved = await resolveConfiguredUpstream(session, { upstream, configuration, serviceOrigin });
  if (!resolved) {
    return { status: 'none', fastForwardEligible: false, blockedReason: null, upstream: null, remote: null, ahead: 0, behind: 0, changelog: [], verified: false };
  }
  if (resolved.listed) return inspectListedUpstreams(session, resolved);
  if (resolved.kind === 'home-bundle' && !resolved.releaseChannel && !resolved.manifestHash) {
    return {
      status: 'blocked',
      fastForwardEligible: false,
      blockedReason: 'artifact_pin_required',
      upstream: resolved,
      remote: null,
      ahead: 0,
      behind: 0,
      changelog: [],
      verified: false,
    };
  }
  const localTreeRoot = (await currentRelease(session, { branch: resolved.branch }))?.treeRoot ?? null;
  let remote: UpstreamDescriptor;
  try {
    remote = await fetchUpstreamDescriptor(resolved, { fetcher, signal, store });
  } catch (caught) {
    const err = caught as Caught & ManifestMismatchDetail;
    if (err?.code === 'UPSTREAM_MANIFEST_HASH_MISMATCH' && resolved.releaseChannel && err.release) {
      // The host serves a manifest the signed release entry does not pin. Only that signed entry is
      // evidence: what the host's manifest claims never makes the page verified, and never hides a
      // newer signed release behind "up to date".
      const rel = err.release;
      const signed: UpstreamReleaseHead = {
        kind: 'home-bundle',
        branch: resolved.branch,
        revision: (rel.seq as number | undefined) ?? null,
        version: (rel.version as string | undefined) ?? null,
        sourceCommit: (rel.commitSha as string | undefined) ?? null,
        treeRoot: (rel.treeRoot as string | undefined) ?? null,
        verified: true,
      };
      const settled = (
        status: UpstreamInspection['status'],
        extra: Partial<Omit<UpstreamInspection, 'fastForwardEligible' | 'upstream'>>,
      ): UpstreamInspection => ({
        status,
        fastForwardEligible: false,
        blockedReason: null,
        upstream: resolved,
        remote: null,
        ahead: 0,
        behind: 0,
        changelog: [],
        verified: false,
        ...extra,
      });
      const alreadyOnSigned = Boolean(
        (resolved.baseTreeRoot && rel.treeRoot && resolved.baseTreeRoot === rel.treeRoot) ||
        (localTreeRoot && rel.treeRoot && localTreeRoot === rel.treeRoot) ||
        (resolved.sourceCommit && rel.commitSha && resolved.sourceCommit === rel.commitSha) ||
        (resolved.baseCommitSha && rel.commitSha && resolved.baseCommitSha === rel.commitSha) ||
        (resolved.baseReleaseRev !== null && rel.seq === resolved.baseReleaseRev),
      );
      if (alreadyOnSigned) return settled('up-to-date', { remote: signed, verified: true });
      // A newer signed release this host does not serve (yet): shown as an update that waits for it
      if (resolved.baseReleaseRev !== null && typeof rel.seq === 'number' && Number.isSafeInteger(rel.seq) && rel.seq > resolved.baseReleaseRev) {
        return settled('blocked', { blockedReason: 'release_not_served', remote: signed, behind: 1 });
      }
      // The host serves the build this page already runs, ahead of the signed channel (its claim:
      // nothing to apply, nothing verified). Current, unverified, with the signed entry beside it.
      const hm = err.hostManifest;
      const hostServesThisBuild = Boolean(
        hm && (
          (resolved.bundleHash && hm.bundleHash === resolved.bundleHash) ||
          (resolved.sourceCommit && hm.sourceCommit === resolved.sourceCommit) ||
          (resolved.baseCommitSha && hm.sourceCommit === resolved.baseCommitSha) ||
          (localTreeRoot && hm.treeRoot === localTreeRoot)
        ),
      );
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
      verified: remote.verified,
    };
  }

  // Check local `chronolog/source` Git divergence when `source` is initialized.
  let ahead = 0;
  let behind = 1;
  let divStatus: 'fast-forward' | 'diverged' = 'fast-forward';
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
    verified: remote.verified,
  };
}

/**
 * Apply a verified agent-free fast-forward upgrade directly in the browser or Node,
 * reusing upstream's verified build outputs (public or re-encrypted in-Worker for private releases).
 */
export async function applyFastForwardUpgrade(
  session: ApplicationSession,
  inspection: UpstreamInspection,
  {
    fetcher = globalThis.fetch,
    configuration = null,
    pageBaseUrl = null,
    encrypted = false,
    group = 'default',
    branch = 'main',
    publishPublicRelease = null,
    onProgress = () => {},
    signal,
  }: FastForwardOptions = {},
): Promise<FastForwardResult> {
  if (!inspection || !inspection.fastForwardEligible || !inspection.remote) {
    const code = inspection?.status === 'diverged'
      ? 'UPSTREAM_DIVERGED'
      : inspection?.status === 'blocked'
        ? 'UPSTREAM_BLOCKED'
        : 'UPSTREAM_NOT_FAST_FORWARD';
    throw fail(code, `Cannot fast-forward upgrade (status: ${inspection?.status ?? 'unknown'}).`);
  }
  const { remote, upstream } = inspection;
  await assertUpstreamApplicable(session, upstream, remote);
  onProgress({ step: 'fetch', message: `Downloading ${remote.files.length} verified release files…` });

  const entries: PublicationEntry[] = [];
  const original: PublicationEntry[] = [];
  const title = configuration?.params?.title || 'My Home';
  for (const file of remote.files) {
    const res = await fetcher(file.url, { signal });
    if (!res.ok) throw fail('UPSTREAM_ASSET_FETCH_FAILED', `Could not download ${file.path} (${res.status}).`);
    let bytes: Uint8Array = await boundedResponseBytes(res, MAX_RELEASE_FILE_BYTES);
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
      bytes = encoder.encode(decoder.decode(bytes).replaceAll('{{title}}', escapeTemplateText(title)));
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
  const finishWithWatchdog = (result: Omit<FastForwardResult, 'previousRelease'>): FastForwardResult => {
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
    const published = (await askOwner(session, 'privatePub.publish', [
      { files: entries, entry: remote.entry || 'index.html', group, branch },
    ])) as PublishedPrivateRelease;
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
    const receipt = (await publishPublicRelease({ prepared, remote, upstream, branch })) as { readonly revision?: number } | null | undefined;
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
async function publishLogRelease(
  session: ApplicationSession,
  { branch, entry, treeRoot, files }: { readonly branch: string; readonly entry: string; readonly treeRoot: string; readonly files: Parameters<typeof releaseFileRecord>[0] },
): Promise<void> {
  try {
    await session.publishRelease({ branch, entry, treeRoot, files: releaseFileRecord(files) });
  } catch (error) {
    throw fail('UPSTREAM_PUBLICATION_REJECTED', (error as Caught)?.message || 'The page did not accept the release.', { cause: error });
  }
}

/** POST to the page origin's `_tendril/log/assets` route. */
async function logAssetsRequest(
  pageBaseUrl: string,
  body: unknown,
  { fetcher, signal }: { readonly fetcher: typeof fetch; readonly signal?: AbortSignal },
): Promise<{ readonly missing?: readonly string[] }> {
  const endpoint = new URL('_tendril/log/assets', pageBaseUrl.endsWith('/') ? pageBaseUrl : `${pageBaseUrl}/`).href;
  const res = await fetcher(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  const reply = (await res.json().catch(() => ({}))) as { readonly missing?: readonly string[]; readonly error?: { readonly message?: string } };
  if (!res.ok) throw fail('UPSTREAM_HOST_PUBLISH_FAILED', reply?.error?.message || `Uploading the release files failed (${res.status}).`, { status: res.status });
  return reply;
}

/** Store the release files (`assets`: `{ hash, bytes: base64 }`) the page's host does not hold yet. */
function uploadLogAssets(
  pageBaseUrl: string,
  files: readonly PublicationFile[],
  assets: readonly PublicationAsset[],
  options: { readonly fetcher: typeof fetch; readonly signal?: AbortSignal },
) {
  return uploadReleaseAssets((_path, init) => logAssetsRequest(pageBaseUrl, init?.body, options), files, assets);
}

// ============================================================================
// Item 4: Fearless Upgrades — Boot-Failure Watchdog & 1-Click Rollback
// ============================================================================

const WATCHDOG_PREFIX = 'tendril:upgrade-watchdog:';
export const UPGRADE_WATCHDOG_TTL_MS = 45_000;

function defaultStorage(): WatchdogStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Arm a short-lived local watchdog right before reloading after an in-browser upgrade.
 */
export function armUpgradeWatchdog(
  appId: string | null | undefined,
  record: UpgradeWatchdogRecord,
  storage: WatchdogStorage | null = defaultStorage(),
): boolean {
  if (!appId || !storage || !record?.previousRelease?.treeRoot) return false;
  try {
    storage.setItem(`${WATCHDOG_PREFIX}${appId}`, JSON.stringify({
      ...record,
      healthy: false,
      armedAtMs: record.upgradedAtMs ?? Date.now(),
    }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Read an active boot-failure watchdog (returns null if absent, already healthy, or expired).
 */
export function readUpgradeWatchdog(
  appId: string | null | undefined,
  { storage = defaultStorage(), nowMs = Date.now(), includeHealthy = false }: { readonly storage?: WatchdogStorage | null; readonly nowMs?: number; readonly includeHealthy?: boolean } = {},
): UpgradeWatchdog | null {
  if (!appId || !storage) return null;
  try {
    const raw = storage.getItem(`${WATCHDOG_PREFIX}${appId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UpgradeWatchdog | null;
    if (!parsed || typeof parsed !== 'object' || !parsed.previousRelease?.treeRoot) return null;
    if (!includeHealthy && parsed.healthy === true) return null;
    const age = nowMs - Number(parsed.armedAtMs ?? 0);
    if (!includeHealthy && age > UPGRADE_WATCHDOG_TTL_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Mark the freshly upgraded page healthy once it has mounted cleanly without boot errors.
 */
export function markUpgradeHealthy(appId: string | null | undefined, storage: WatchdogStorage | null = defaultStorage()): boolean {
  if (!appId || !storage) return false;
  try {
    const raw = storage.getItem(`${WATCHDOG_PREFIX}${appId}`);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return false;
    storage.setItem(`${WATCHDOG_PREFIX}${appId}`, JSON.stringify({ ...parsed, healthy: true, healthyAtMs: Date.now() }));
    return true;
  } catch {
    return false;
  }
}

export function clearUpgradeWatchdog(appId: string | null | undefined, storage: WatchdogStorage | null = defaultStorage()): void {
  if (!appId || !storage) return;
  try {
    storage.removeItem(`${WATCHDOG_PREFIX}${appId}`);
  } catch { /* ignore */ }
}

/**
 * A branch's current release on the page log: its public release register, or (`encrypted`) the
 * key group's private release. Null when the branch has none or the session cannot say.
 */
async function currentRelease(
  session: UpstreamReadSession | null | undefined,
  { branch = 'main', encrypted = false, group = 'default' }: ReleasePlace = {},
): Promise<(RollbackRelease & Required<Pick<RollbackTarget, 'revision' | 'version' | 'entry' | 'files'>>) | null> {
  try {
    if (encrypted) {
      const listed = (await ownerExtensions(session)?.call('privatePub.list', [])) as
        | { readonly publicationsByGroup?: Readonly<Record<string, PrivateReleasesState>> | null }
        | null
        | undefined;
      const entry = listed?.publicationsByGroup?.[group]?.branches?.[branch];
      if (!entry?.current?.treeRoot) return null;
      return { ...entry.current, revision: entry.revision ?? null, version: entry.revision != null ? `v${entry.revision}` : null };
    }
    const release = (await session?.releases?.())?.[branch];
    if (!release?.treeRoot) return null;
    return { revision: null, treeRoot: release.treeRoot, entry: release.entry || 'index.html', files: release.files ?? {}, version: null };
  } catch {
    return null;
  }
}

/**
 * The releases a branch held, oldest first: the log's release register as its authority settled
 * it (`branches.history`), or a key group's settled private releases (`privatePub.history`). A
 * session served by a page owner answers through its extensions; an owned log session directly.
 */
async function releaseHistory(
  session: UpstreamReadSession | null | undefined,
  { branch, encrypted, group }: Required<ReleasePlace>,
): Promise<readonly EarlierRelease[]> {
  const extensions = ownerExtensions(session);
  if (encrypted) return extensions ? ((await extensions.call('privatePub.history', [{ group, branch }])) as readonly EarlierRelease[]) : [];
  if (extensions) return (await extensions.call('branches.history', [branch])) as readonly EarlierRelease[];
  return logReleaseHistory(session as LogApplicationSession, branch);
}

/**
 * List the earlier releases of a branch available for 1-click rollback, newest first: the page
 * log's release history (public, or a key group's private releases), then the locally retained
 * watchdog baseline. The current release is never one.
 */
export async function listRollbackTargets(
  session: ApplicationSession | null | undefined,
  {
    branch = 'main',
    encrypted = false,
    group = 'default',
    appId = null,
    storage = defaultStorage(),
  }: ReleasePlace & { readonly appId?: string | null; readonly storage?: WatchdogStorage | null } = {},
): Promise<RollbackTarget[]> {
  const targets: RollbackTarget[] = [];
  const seenRoots = new Set<string>();
  const current = await currentRelease(session, { branch, encrypted, group });
  if (current) seenRoots.add(current.treeRoot);
  let history: readonly EarlierRelease[] = [];
  try {
    history = (await releaseHistory(session, { branch, encrypted, group })) ?? [];
  } catch { /* the log cannot say */ }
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
 */
export async function rollbackToRelease(
  session: ApplicationSession,
  target: RollbackRelease,
  {
    branch = target?.branch ?? 'main',
    encrypted = Boolean(target?.encrypted),
    group = target?.group ?? 'default',
    appId = null,
    pageBaseUrl = null,
    fetcher = globalThis.fetch,
    publishPublicRelease = null,
    storage = defaultStorage(),
    signal,
  }: RollbackOptions = {},
): Promise<{
  readonly rolledBack: true;
  readonly mode: 'public' | 'encrypted';
  readonly branch: string;
  readonly treeRoot: string;
  readonly revision: number | null;
}> {
  if (!target?.treeRoot) throw fail('ROLLBACK_TARGET_INVALID', 'A rollback target with a verified treeRoot is required.');
  if (encrypted) {
    const opened = (await askOwner(session, 'privatePub.open', [{ release: target }])) as Omit<OpenedPrivateRelease, 'readFile'>;
    const files = [...opened.files];
    for (const lazy of opened.lazy ?? []) {
      const file = (await askOwner(session, 'privatePub.readFile', [{ release: target, path: lazy.path }])) as OpenedFile | null;
      if (!file) throw fail('ROLLBACK_FILE_MISSING', `The release's file ${lazy.path} could not be opened.`, { path: lazy.path });
      files.push(file);
    }
    const result = (await askOwner(session, 'privatePub.publish', [{
      files: files.map((f) => ({ path: f.path, bytes: f.bytes, type: f.type })),
      entry: opened.entry,
      css: opened.css,
      params: opened.params,
      group,
      branch,
    }])) as PublishedPrivateRelease;
    if (appId) clearUpgradeWatchdog(appId, storage);
    return { rolledBack: true, mode: 'encrypted', branch, treeRoot: result.treeRoot, revision: result.revision };
  }
  if (typeof publishPublicRelease === 'function') {
    const receipt = (await publishPublicRelease({ target, branch, rollback: true })) as { readonly revision?: number } | null | undefined;
    if (appId) clearUpgradeWatchdog(appId, storage);
    return { rolledBack: true, mode: 'public', branch, treeRoot: target.treeRoot, revision: receipt?.revision ?? null };
  }
  const files = releaseFileRecord(target.files ?? []);
  // The host serves a restored release only while it still holds its files
  if (pageBaseUrl) {
    const hashes = [...new Set(Object.values(files).map((f) => f.hash))];
    const { missing = [] } = hashes.length ? await logAssetsRequest(pageBaseUrl, { have: hashes }, { fetcher, signal }) : {};
    if (missing.length) {
      throw fail('UPSTREAM_ROLLBACK_FILES_MISSING', "The host no longer holds this release's files; publish it again from its source.", { missing });
    }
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
 */
export function detectActivePreviewBranch(
  { branch = null, location = globalThis.location }: { readonly branch?: string | null; readonly location?: { readonly hash?: string; readonly pathname?: string } } = {},
): { readonly name: string; readonly transport: 'explicit' | 'public' | 'confidential' } | null {
  const candidates: { readonly name: string; readonly transport: 'explicit' | 'public' | 'confidential' }[] = [];
  if (typeof branch === 'string' && branch.trim()) candidates.push({ name: branch.trim(), transport: 'explicit' });
  const runtimeBranch = (globalThis.window as { readonly tendril?: { readonly identity?: { readonly branch?: { readonly id?: unknown } } } } | undefined)?.tendril?.identity?.branch?.id;
  if (typeof runtimeBranch === 'string' && runtimeBranch.trim()) candidates.push({ name: runtimeBranch.trim(), transport: 'public' });
  const hash = typeof location?.hash === 'string' ? location.hash : '';
  const hashMatch = /^#~([a-zA-Z0-9._-]+)(?:\/|$)/u.exec(hash);
  if (hashMatch?.[1]) candidates.push({ name: hashMatch[1], transport: 'confidential' });
  const pathname = typeof location?.pathname === 'string' ? location.pathname : '';
  const pathMatch = /~([a-zA-Z0-9._-]+)(?:\/|$)/u.exec(pathname);
  if (pathMatch?.[1]) candidates.push({ name: pathMatch[1], transport: 'public' });
  for (const c of candidates) {
    if (/^upgrade-[a-zA-Z0-9._-]+$/u.test(c.name)) return c;
  }
  return null;
}

/**
 * Inspect commits, file diff, and current published release of an `upgrade-*` preview branch vs `baseBranch`.
 */
export async function inspectPreviewBranch(
  session: ApplicationSession,
  { branch, baseBranch = 'main', encrypted = false, group = 'default' }: ReleasePlace & { readonly branch: string; readonly baseBranch?: string } = {} as ReleasePlace & { readonly branch: string; readonly baseBranch?: string },
) {
  if (!branch) throw fail('PREVIEW_BRANCH_REQUIRED', 'Preview branch name is required.');
  const release = await currentRelease(session, { branch, encrypted, group });
  let commits: readonly SourceCommit[] = [];
  let diffFiles: Awaited<ReturnType<SourceRepo['diff']>>['changes'] = [];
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
 * `sourceWarning` is set when the release landed but its source branch still needs attention.
 */
export async function promotePreviewBranch(
  session: ApplicationSession,
  {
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
  }: PromoteOptions = {} as PromoteOptions,
): Promise<{
  readonly promoted: true;
  readonly sourceWarning: string | null;
  readonly branch: string;
  readonly targetBranch: string;
  readonly treeRoot: string;
  readonly revision: number | null;
  readonly previousRelease: RollbackTarget | null;
}> {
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
  let sourceWarning: string | null = null;
  try {
    const repo = sourceRepo(session);
    if (await repo.isInitialized()) {
      const page = await repo.refs();
      const preview = page.refs.find((ref) => ref.name === `refs/heads/${branch}`);
      const target = page.refs.find((ref) => ref.name === `refs/heads/${targetBranch}`);
      // A preview built from another branch's commit has none of its own to land
      if (preview && preview.sha !== target?.sha) {
        await repo.push({ ref: `refs/heads/${targetBranch}`, newSha: preview.sha, expectedOldSha: target?.sha ?? null });
      }
      // Keep the preview ref as a recovery point; discarding is a separate reviewed action.
    }
  } catch (error) {
    sourceWarning = `Page published, but its source branch still needs attention: ${(error as Error).message}`;
  }

  return { promoted: true, sourceWarning, branch, targetBranch, treeRoot: info.release.treeRoot, revision: promoted.revision, previousRelease };
}

/**
 * Discard an `upgrade-*` preview branch (removes preview ref and unpublishes preview branch when supported).
 * `sourceWarning` is set when the preview was hidden but its source ref still needs cleanup.
 */
export async function discardPreviewBranch(
  session: ApplicationSession,
  { branch, encrypted = false, group = 'default' }: ReleasePlace & { readonly branch: string } = {} as ReleasePlace & { readonly branch: string },
): Promise<{
  readonly discarded: true;
  readonly sourceWarning: string | null;
  readonly branch: string;
  readonly deletedRef: boolean;
}> {
  if (!branch || branch === 'main') throw fail('PREVIEW_BRANCH_INVALID', 'Cannot discard main branch.');
  try {
    if (encrypted) await askOwner(session, 'privatePub.unpublish', [{ group, branch }]);
    else await session.unpublishRelease(branch);
  } catch (caught) {
    const error = caught as Caught;
    throw fail('PREVIEW_DISCARD_REJECTED', error?.code || error?.message || 'The page refused to discard this preview.', { cause: error });
  }
  let deletedRef = false;
  let sourceWarning: string | null = null;
  try {
    const repo = sourceRepo(session);
    if (await repo.isInitialized()) {
      const refs = await repo.refs();
      const ref = refs.refs.find((item) => item.name === `refs/heads/${branch}`);
      if (ref) {
        await repo.deleteRef({ ref: ref.name, expectedOldSha: ref.sha });
        deletedRef = true;
      }
    }
  } catch (error) {
    sourceWarning = `Preview hidden, but its source ref still needs cleanup: ${(error as Error).message}`;
  }

  return { discarded: true, branch, deletedRef, sourceWarning };
}

/**
 * One verified source followed by checks (`check`): an untrusted hint (`notifyHint`, `hint-driven`
 * mode only) or a timer (`poll` mode) only wakes a check, never supplies its result, and a check's
 * result replaces the last only when its revision does not go back. Overlapping wake-ups fold into
 * one follow-up check; a failed check retries with backoff (2 s doubling to 60 s).
 */
function followSource({ sourceId, kind, check, mode, pollIntervalMs, checkOnStart = true, now = () => Date.now() }: FollowSourceOptions) {
  const listeners = new Set<(states: Readonly<Record<string, UpstreamWatchState>>) => void>();
  const controller = new AbortController();
  let state: UpstreamWatchState = {
    sourceId,
    kind,
    phase: 'idle',
    verified: null,
    lastCheckedAtMs: null,
    lastHintAtMs: null,
    consecutiveErrors: 0,
    error: null,
  };
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  let followUp = false;
  let pendingHint: UpstreamHint | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  const snapshot = (): Readonly<Record<string, UpstreamWatchState>> => ({ [sourceId]: state });
  const emit = (): void => {
    const snap = snapshot();
    for (const fn of listeners) {
      try {
        fn(snap);
      } catch { /* a listener never stops the follower */ }
    }
  };
  const settle = (patch: Partial<UpstreamWatchState>): void => {
    state = { ...state, ...patch };
    emit();
  };
  const retry = (): void => {
    clearTimeout(retryTimer);
    const delay = Math.min(60_000, 2_000 * 2 ** Math.min(6, Math.max(0, state.consecutiveErrors - 1)));
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!stopped) void run();
    }, delay);
  };
  const run = (hint?: UpstreamHint): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (inFlight) {
      followUp = true;
      if (hint) pendingHint = hint;
      return inFlight;
    }
    clearTimeout(retryTimer);
    retryTimer = undefined;
    inFlight = (async () => {
      let active = hint;
      for (;;) {
        if (stopped) return;
        followUp = false;
        pendingHint = undefined;
        settle({ phase: 'checking', error: null });
        try {
          const result = await check({ signal: controller.signal, ...(active ? { hint: active } : {}) });
          if (stopped) return;
          const verified = result !== null && (state.verified === null || result.revision >= state.verified.revision) ? result : state.verified;
          settle({ phase: verified?.updateAvailable ? 'update-available' : 'current', verified, lastCheckedAtMs: now(), consecutiveErrors: 0, error: null });
        } catch (error) {
          if (stopped) return;
          settle({ phase: 'error', lastCheckedAtMs: now(), consecutiveErrors: state.consecutiveErrors + 1, error: error instanceof Error ? error.message : String(error) });
          if (!followUp) {
            if (mode !== 'manual') retry();
            return;
          }
        }
        if (!followUp || stopped) return;
        active = pendingHint;
      }
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
  const notifyHint = (hint: UpstreamHint, { force = false } = {}): void => {
    // A paranoid page polls: it takes no host hints unless forced
    if (stopped || (mode !== 'hint-driven' && !force) || hint.sourceId !== sourceId) return;
    const prev = state.verified;
    const digest = hint.commitSha ?? hint.treeRoot ?? null;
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
    subscribe: (listener: (states: Readonly<Record<string, UpstreamWatchState>>) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stop() {
      if (stopped) return;
      stopped = true;
      controller.abort();
      clearInterval(pollTimer);
      clearTimeout(retryTimer);
      listeners.clear();
    },
  };
}

/**
 * Check an upstream against a release manifest digest the person pinned, by the page's own
 * verification (a paranoid watcher: no host hints). Resolves to the inspection that permits a
 * fast-forward; throws why it does not (`checkNow` itself resolves to nothing: the outcome is the
 * watcher's state).
 */
export async function verifyPinnedUpstream(
  session: ApplicationSession | null | undefined,
  {
    upstream,
    pin,
    configuration,
    serviceOrigin,
    pageBaseUrl,
    fetcher,
  }: Pick<UpstreamWatcherOptions, 'configuration' | 'serviceOrigin' | 'pageBaseUrl' | 'fetcher'> & {
    readonly upstream: UpstreamSpec | null;
    readonly pin: string;
  },
): Promise<UpstreamInspection> {
  const watcher = createUpstreamWatcher(session, {
    upstream: upstream ? { ...upstream, manifestHash: pin } : { manifestHash: pin },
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
export function createUpstreamWatcher(
  session: ApplicationSession | null | undefined,
  {
    upstream = null,
    configuration = null,
    serviceOrigin = null,
    pageBaseUrl = null,
    paranoid = false,
    autoWatch = true,
    pollIntervalMs = 300_000,
    fetcher = globalThis.fetch,
    onState = null,
  }: UpstreamWatcherOptions = {},
): Readonly<UpstreamWatcher> {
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
        updateAvailable:
          inspection.status === 'fast-forward' ||
          inspection.status === 'diverged' ||
          (inspection.status === 'blocked' && inspection.blockedReason !== 'artifact_pin_required'),
        payload: inspection,
      };
    },
  });

  const unsubscribe = onState ? watcher.subscribe((state) => onState(state[sourceId] ?? null)) : () => {};

  // Idempotently ensure the non-Paranoid host watch is registered so same-host push hints & Home badges work.
  async function ensureHostWatch(): Promise<boolean> {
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
        const data = (await listRes.json().catch(() => null)) as {
          readonly paranoid?: boolean;
          readonly watches?: readonly ({ readonly url?: unknown; readonly branch?: unknown } | null)[];
        } | null;
        if (data?.paranoid) return false;
        const watches = Array.isArray(data?.watches) ? data.watches : [];
        const already = watches.some((w) => w?.url === configured.url && w?.branch === configured.branch);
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
    } catch {
      return false;
    }
  }

  // Non-Paranoid pages fetch untrusted wake-up hints once on attach (strictly skipped in Paranoid mode
  // or when no upstream is configured).
  async function pullHostHints(): Promise<readonly unknown[]> {
    if (paranoid || !pageBaseUrl) return [];
    const configured = await resolveConfiguredUpstream(session, { upstream, configuration, serviceOrigin });
    if (!configured) return [];
    void ensureHostWatch();
    try {
      const url = new URL('_tendril/upstream/hints', pageBaseUrl.endsWith('/') ? pageBaseUrl : `${pageBaseUrl}/`).href;
      const res = await fetcher(url, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        readonly paranoid?: boolean;
        readonly hints?: readonly { readonly latestRev?: unknown; readonly commitSha?: unknown; readonly treeRoot?: unknown; readonly observedAtMs?: unknown }[];
      } | null;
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
    } catch {
      return [];
    }
  }

  return Object.freeze({
    mode,
    snapshot: () => watcher.snapshot()[sourceId] ?? null,
    checkNow: () => watcher.checkNow(),
    notifyHint: (hint: Omit<UpstreamHint, 'sourceId'>) => watcher.notifyHint({ ...hint, sourceId }),
    pullHostHints,
    ensureHostWatch,
    stop() {
      unsubscribe();
      watcher.stop();
    },
  });
}
