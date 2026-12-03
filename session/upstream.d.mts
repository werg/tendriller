import type { ApplicationSession } from '@chronolog/peer-session';

export interface UpstreamSpec {
  readonly name: string;
  readonly kind: 'tendril' | 'home-bundle';
  readonly url: string;
  readonly logId: string | null;
  readonly branch: string;
  readonly baseCommitSha: string | null;
  readonly baseReleaseRev: number | null;
  readonly baseTreeRoot: string | null;
  readonly bundleHash: string | null;
  readonly version: string | null;
  readonly sourceCommit: string | null;
  readonly policy: 'prompt' | 'auto-ff' | 'manual';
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

export declare function normalizeUpstreamSpec(raw: unknown): UpstreamSpec | null;
export declare function resolveConfiguredUpstream(session: ApplicationSession | null, options?: { readonly upstream?: unknown; readonly configuration?: Record<string, unknown> | null }): Promise<UpstreamSpec | null>;
export declare function fetchUpstreamDescriptor(upstream: UpstreamSpec, options?: { readonly fetcher?: typeof fetch; readonly signal?: AbortSignal }): Promise<UpstreamDescriptor>;
export declare function inspectUpstream(session: ApplicationSession | null, options?: { readonly upstream?: unknown; readonly configuration?: Record<string, unknown> | null; readonly fetcher?: typeof fetch; readonly signal?: AbortSignal }): Promise<UpstreamInspection>;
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
}): Promise<{ readonly upgraded: true; readonly mode: 'public' | 'encrypted'; readonly revision: number | null; readonly treeRoot: string | null; readonly bundleHash: string | null; readonly commitSha: string | null }>;
export declare function createUpstreamWatcher(session: ApplicationSession, options?: {
  readonly upstream?: unknown;
  readonly configuration?: Record<string, unknown> | null;
  readonly pageBaseUrl?: string | null;
  readonly paranoid?: boolean;
  readonly pollIntervalMs?: number;
  readonly fetcher?: typeof fetch;
  readonly onState?: (state: unknown) => void;
}): {
  readonly mode: 'hint-driven' | 'poll';
  readonly snapshot: () => unknown;
  readonly checkNow: () => Promise<void>;
  readonly notifyHint: (hint: Record<string, unknown>) => void;
  readonly pullHostHints: () => Promise<readonly unknown[]>;
  readonly stop: () => void;
};
