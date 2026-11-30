import type { ApplicationSession, ApplicationDevice, CreatedLogBranch, JsonValue, SessionCasNode } from '@chronolog/peer-session';
import type { WorkerApplicationSession } from '@chronolog/peer-session/browser';
import type { AuthorityClient } from '../contract/authority.mjs';
import type { OwnerGrant, SignalPolicyPreset, SnapshotTrustMode } from './admission.mjs';

export interface PageForkOptions {
  /** A destination device may own the fork while the source device signs its origin. */
  readonly creatorPublicKey?: string;
  readonly wrapKey: string;
  readonly pqWrapKey?: string;
  readonly hostKey: string;
  readonly accounts?: readonly string[];
  readonly mode?: 'closed' | 'open';
  readonly label?: string;
  /** Application topics to copy; omitted means all source application topics. */
  readonly topics?: readonly string[];
  /** Choose the encryption partition for a closed fork. */
  readonly privateLog?: boolean;
  /** Retain reducer bindings and source history while resetting application state. */
  readonly resetApplicationState?: boolean;
  /** Canonical CAS references for selected resources hidden inside opaque application state. */
  readonly resourceRoots?: readonly string[];
  /** Explicitly grant existing source contributors writer-only roles in a following branch. */
  readonly keepParentWriters?: boolean;
  readonly subject?: 'device' | 'agent';
  readonly ownerGrant?: OwnerGrant | 'reader' | 'writer' | 'admin';
  readonly signalPolicy?: SignalPolicyPreset;
  readonly snapshotTrust?: SnapshotTrustMode;
  readonly fuel?: 'trusted' | 'metered';
  readonly paranoid?: boolean;
  readonly signal?: AbortSignal;
}
/** The result contains private CAS and the fresh child key; retain it privately. */
export declare function createPageFork(source: ApplicationSession | WorkerApplicationSession, options: PageForkOptions): Promise<CreatedLogBranch>;
export declare function validatePageFork(value: unknown): CreatedLogBranch;
/** Contains private application data and child epoch keys. Encrypt before transmission. */
export declare function encodePageFork(prepared: CreatedLogBranch): Uint8Array;
export declare function decodePageFork(bytes: Uint8Array): CreatedLogBranch;
export declare function initializePageFork(options: {
  readonly store: ApplicationDevice['store'];
  readonly peers: AuthorityClient;
  readonly applicationId: string;
  readonly prepared: CreatedLogBranch;
  readonly publicOps?: readonly Uint8Array[];
  /** Include CAS created by child key initialization and its first publication. */
  readonly casNodes?: readonly SessionCasNode[];
  /** Reuse the compiled QuickJS module on browser/Worker runtimes. */
  readonly wasmModule?: WebAssembly.Module;
  readonly signal?: AbortSignal;
}): Promise<CreatedLogBranch & { readonly publicOps: readonly Uint8Array[]; readonly created: boolean }>;
export declare function describePageBranches(session: ApplicationSession | WorkerApplicationSession): Promise<{
  readonly logId: string;
  readonly rootLogId: string;
  readonly parentLogId?: string;
  readonly originHash?: string;
  readonly depth: number;
  readonly mode?: 'closed' | 'open';
  readonly label?: string;
  readonly privateLog: boolean;
  readonly enabled: boolean;
  readonly sourceCheckpoint?: JsonValue;
  readonly branches: readonly JsonValue[];
  readonly logTargets: JsonValue | null;
}>;
export declare function previewPageMerge(source: ApplicationSession | WorkerApplicationSession, options?: { readonly opIds?: readonly string[] }): Promise<{
  readonly source: Awaited<ReturnType<ApplicationSession['branchInfo']>>;
  readonly operations: readonly Uint8Array[];
  readonly history: Awaited<ReturnType<ApplicationSession['exportBranchHistory']>>;
  readonly rows: readonly {
    readonly opId: string; readonly operationId: string; readonly author: string;
    readonly authorTimestampMs: string; readonly logId: string; readonly topics: readonly string[]; readonly historyRef?: string;
  }[];
}>;
