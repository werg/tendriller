import type { LogApplicationSession, RemoteLogApplication } from '@chronolog/peer-session/log-service';

/** The page's session: its log application session, or the owner port's client of it. */
type ApplicationSession = LogApplicationSession | RemoteLogApplication;

import type { ReleaseChannelSource } from '../contract/release-channel.mjs';
export { normalizeReleaseChannelSource, type ReleaseChannelSource } from '../contract/release-channel.mjs';

interface ReleaseChannelReadOptions {
  readonly fetcher?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly store?: import('@chronolog/peer-session').BytesStore;
}

export declare function readVerifiedReleaseChannel(source: ReleaseChannelSource, options: ReleaseChannelReadOptions & {
  readonly keys: readonly string[];
}): Promise<import('@chronolog/peer-session').ChannelCutSnapshot>;
export declare function readVerifiedReleaseEntry(source: ReleaseChannelSource, options: ReleaseChannelReadOptions & {
  readonly key: string;
}): Promise<{ readonly entry: import('@chronolog/peer-session').ReleaseChannelEntry; readonly cut: import('@chronolog/peer-session').ExportedViewCut }>;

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
  readonly files: readonly { readonly path: string; readonly type: string; readonly size: number; readonly hash: string; readonly url: string }[];
  readonly changelog: readonly string[];
  readonly verified: boolean;
}

export interface UpstreamInspection {
  readonly status: 'none' | 'up-to-date' | 'fast-forward' | 'diverged' | 'blocked';
  readonly fastForwardEligible: boolean;
  readonly blockedReason: string | null;
  readonly upstream: UpstreamSpec | null;
  readonly remote: UpstreamDescriptor | null;
  readonly ahead: number;
  readonly behind: number;
  readonly changelog: readonly string[];
  readonly derivation?: string | null;
  readonly verified: boolean;
}

export interface RollbackTarget {
  readonly revision: number | null;
  readonly treeRoot: string;
  readonly entry: string;
  /** A private release's files, or a page log release's files by path. */
  readonly files: readonly unknown[] | Readonly<Record<string, unknown>>;
  readonly version: string | null;
  readonly publishedAtMs: number | null;
  readonly branch: string;
  readonly encrypted: boolean;
  readonly group: string;
  readonly fromWatchdog?: boolean;
}

export declare const UPGRADE_WATCHDOG_TTL_MS: number;
export declare function normalizeUpstreamSpec(raw: unknown): UpstreamSpec | null;
export declare function resolveConfiguredUpstream(session: ApplicationSession | null, options?: { readonly upstream?: unknown; readonly configuration?: Record<string, unknown> | null; readonly serviceOrigin?: string | null }): Promise<UpstreamSpec | null>;
export declare function fetchUpstreamDescriptor(upstream: UpstreamSpec, options?: ReleaseChannelReadOptions): Promise<UpstreamDescriptor>;
export declare function inspectUpstream(session: ApplicationSession | null, options?: { readonly upstream?: unknown; readonly configuration?: Record<string, unknown> | null; readonly serviceOrigin?: string | null } & ReleaseChannelReadOptions): Promise<UpstreamInspection>;
export declare function applyFastForwardUpgrade(session: ApplicationSession, inspection: UpstreamInspection, options?: {
  readonly fetcher?: typeof fetch;
  readonly configuration?: Record<string, unknown> | null;
  readonly pageBaseUrl?: string | null;
  readonly encrypted?: boolean;
  readonly group?: string;
  readonly branch?: string;
  readonly publishPublicRelease?: (ctx: unknown) => Promise<{ readonly revision?: number } | void>;
  readonly onProgress?: (step: { readonly step: string; readonly message: string }) => void;
  readonly signal?: AbortSignal;
}): Promise<{ readonly upgraded: true; readonly mode: 'public' | 'encrypted'; readonly revision: number | null; readonly treeRoot: string | null; readonly bundleHash: string | null; readonly commitSha: string | null; readonly previousRelease: RollbackTarget | null }>;
export declare function armUpgradeWatchdog(appId: string, record: Record<string, unknown>, storage?: Storage | null): boolean;
/** What the boot-failure watchdog kept of an upgrade: the release to roll back to, and the deadline. */
export interface UpgradeWatchdog {
  readonly previousRelease: RollbackTarget;
  readonly armedAtMs?: number;
  readonly healthy?: boolean;
  readonly [key: string]: unknown;
}
export declare function readUpgradeWatchdog(appId: string, options?: { readonly storage?: Storage | null; readonly nowMs?: number; readonly includeHealthy?: boolean }): UpgradeWatchdog | null;
export declare function markUpgradeHealthy(appId: string, storage?: Storage | null): boolean;
export declare function clearUpgradeWatchdog(appId: string, storage?: Storage | null): void;
export declare function listRollbackTargets(session: ApplicationSession, options?: { readonly branch?: string; readonly encrypted?: boolean; readonly group?: string; readonly appId?: string | null; readonly storage?: Storage | null }): Promise<readonly RollbackTarget[]>;
export declare function rollbackToRelease(session: ApplicationSession, target: RollbackTarget, options?: { readonly branch?: string; readonly encrypted?: boolean; readonly group?: string; readonly appId?: string | null; readonly pageBaseUrl?: string | null; readonly fetcher?: typeof fetch; readonly publishPublicRelease?: (ctx: unknown) => Promise<{ readonly revision?: number } | void>; readonly storage?: Storage | null; readonly signal?: AbortSignal }): Promise<{ readonly rolledBack: true; readonly mode: 'public' | 'encrypted'; readonly branch: string; readonly treeRoot: string; readonly revision: number | null }>;
export declare function detectActivePreviewBranch(options?: { readonly branch?: string | null; readonly location?: Location | { readonly hash?: string; readonly pathname?: string } }): { readonly name: string; readonly transport: 'explicit' | 'public' | 'confidential' } | null;
export declare function inspectPreviewBranch(session: ApplicationSession, options: { readonly branch: string; readonly baseBranch?: string; readonly encrypted?: boolean; readonly group?: string }): Promise<{ readonly branch: string; readonly baseBranch: string; readonly release: Record<string, unknown> | null; readonly commits: readonly unknown[]; readonly diffFiles: readonly unknown[] }>;
export declare function promotePreviewBranch(session: ApplicationSession, options: { readonly branch: string; readonly targetBranch?: string; readonly encrypted?: boolean; readonly group?: string; readonly appId?: string | null; readonly pageBaseUrl?: string | null; readonly fetcher?: typeof fetch; readonly publishPublicRelease?: (ctx: unknown) => Promise<{ readonly revision?: number } | void>; readonly storage?: Storage | null; readonly signal?: AbortSignal }): Promise<{ readonly promoted: true; /** Set when the release landed but its source branch still needs attention. */ readonly sourceWarning: string | null; readonly branch: string; readonly targetBranch: string; readonly treeRoot: string; readonly revision: number | null; readonly previousRelease: RollbackTarget | null }>;
export declare function discardPreviewBranch(session: ApplicationSession, options: { readonly branch: string; readonly encrypted?: boolean; readonly group?: string }): Promise<{ readonly discarded: true; /** Set when the preview was hidden but its source ref still needs cleanup. */ readonly sourceWarning: string | null; readonly branch: string; readonly deletedRef: boolean }>;
/** Verify `upstream` against the release manifest digest `pin`; resolves to the fast-forwardable inspection or throws why not. */
export declare function verifyPinnedUpstream(session: ApplicationSession | null, options: {
  readonly upstream: UpstreamSpec | null;
  readonly pin: string;
  readonly configuration?: Record<string, unknown> | null;
  readonly serviceOrigin?: string | null;
  readonly pageBaseUrl?: string | null;
  readonly fetcher?: typeof fetch;
}): Promise<UpstreamInspection>;
export interface UpstreamWatchState {
  readonly sourceId: string;
  readonly kind: string;
  readonly phase: 'idle' | 'checking' | 'current' | 'update-available' | 'error';
  /** The last check that did not go back: its revision and digest, and the inspection it made (`payload`). */
  readonly verified: { readonly revision: number; readonly digest: string; readonly updateAvailable: boolean; readonly payload: UpstreamInspection } | null;
  readonly lastCheckedAtMs: number | null;
  readonly lastHintAtMs: number | null;
  readonly consecutiveErrors: number;
  readonly error: string | null;
}
export declare function createUpstreamWatcher(session: ApplicationSession, options?: {
  readonly upstream?: unknown;
  readonly configuration?: Record<string, unknown> | null;
  readonly serviceOrigin?: string | null;
  readonly pageBaseUrl?: string | null;
  readonly paranoid?: boolean;
  readonly autoWatch?: boolean;
  readonly pollIntervalMs?: number;
  readonly fetcher?: typeof fetch;
  readonly onState?: (state: unknown) => void;
}): {
  readonly mode: 'hint-driven' | 'poll';
  /** The followed source's state: the last verified check (`verified.payload` is the inspection), the phase, and the last error. */
  readonly snapshot: () => UpstreamWatchState | null;
  /** Check now (joining a check in flight); its outcome is in `snapshot()`. */
  readonly checkNow: () => Promise<void>;
  readonly notifyHint: (hint: Record<string, unknown>) => void;
  readonly pullHostHints: () => Promise<readonly unknown[]>;
  readonly ensureHostWatch: () => Promise<boolean>;
  readonly stop: () => void;
};
export declare function previewThreeWayMerge(files?: { readonly base?: Record<string, any>; readonly ours?: Record<string, any>; readonly theirs?: Record<string, any> }): any;
