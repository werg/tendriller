// The types of session/upstream.mjs, which exports each of them under the same name.
import type { LogApplicationSession, RemoteLogApplication } from '@chronolog/peer-session/log-service';
import type { ReleaseChannelEntry } from '@chronolog/peer-session';
import type { SourceSession } from '../contract/source-types.mjs';
import type { ReleaseChannelSource } from '../contract/release-channel.mjs';
import type { PrivateRelease } from '../contract/private-publication.mjs';
import type { PublicationFile, ReleaseFileRecord, preparePublication } from './publication.mjs';
import type { PageSession } from './page-session.mjs';
import type { ReleaseChannelReadOptions } from './release-channel.mjs';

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
  readonly derivation: string | null;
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
  readonly derivation?: string | null;
  readonly verified: boolean;
  /** The host serves the build this page runs, ahead of the signed channel, whose entry is `signedRelease`. */
  readonly awaitingSignedRelease?: true;
  readonly signedRelease?: UpstreamReleaseHead;
  /** This Home names no release log: `upstream.releaseChannel` is its service's, and an accepted update keeps it. */
  readonly adoptsReleaseChannel?: true;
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
  readonly derivation?: unknown;
  readonly changelog?: unknown;
}
/** What `UPSTREAM_MANIFEST_HASH_MISMATCH` carries: the signed entry, and the host's manifest as its claim. */
export interface ManifestMismatchDetail {
  readonly release?: ReleaseChannelEntry;
  readonly hostManifest?: HomeBundleManifest;
}
export type FetchUpstreamOptions = ReleaseChannelReadOptions;
