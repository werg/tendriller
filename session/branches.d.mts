import type { ApplicationSession, ApplicationDevice, CreatedLogBranch, JsonValue, SessionCasNode } from '@chronolog/peer-session';
import type { WorkerApplicationSession } from '@chronolog/peer-session/browser';
import type { AuthorityClient } from '../contract/authority.mjs';
import type { OwnerGrant, SignalPolicyPreset } from './admission.mjs';
import type { PrivateReleaseInputFile, PublishedPrivateRelease } from './private-publication.mjs';

/** Private transfer material; files are re-encrypted under the child's fresh keys. */
export interface PageForkPublicationSeed {
  readonly group: string;
  readonly branch: string;
  readonly defaultBranch: string;
  readonly entry: string;
  readonly css: readonly string[];
  readonly params: Readonly<Record<string, unknown>>;
  readonly retainKey: string;
  readonly files: readonly PrivateReleaseInputFile[];
}
export interface CreatedPageFork extends CreatedLogBranch {
  readonly privatePublicationSeeds?: readonly PageForkPublicationSeed[];
  readonly sourceSeeds?: readonly {
    readonly topic: string;
    readonly defaultBranch: string;
    readonly refs: readonly { readonly name: string; readonly sha: string }[];
    readonly objects: readonly { readonly type: 'commit' | 'tree' | 'blob' | 'tag'; readonly sha: string; readonly bytes: Uint8Array }[];
  }[];
}

export interface PageForkOptions {
  /** A destination device may own the fork while the source device signs its origin. */
  readonly creatorPublicKey?: string;
  readonly wrapKey: string;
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
  /** Copy readable private UIs through the encrypted handoff. Default true for all-topic copies, false for explicit subsets. */
  readonly copyPrivatePublications?: boolean;
  /** Canonical CAS references for selected resources hidden inside opaque application state. */
  readonly resourceRoots?: readonly string[];
  /** Explicitly grant existing source contributors writer-only roles in a following branch (source administrators only). */
  readonly keepParentWriters?: boolean;
  readonly subject?: 'device' | 'agent';
  readonly ownerGrant?: OwnerGrant | 'reader' | 'writer' | 'admin';
  readonly signalPolicy?: SignalPolicyPreset;
  readonly minClientVersion?: string;
  readonly fuel?: 'trusted' | 'metered';
  readonly paranoid?: boolean;
  readonly signal?: AbortSignal;
}
/** The destination's public identity, gathered by a fork transport. */
export interface PageForkTarget {
  readonly publicKey: string;
  readonly wrapKey: string;
  readonly hostKey: string;
  readonly accounts?: readonly string[];
  readonly paranoidRequired?: boolean;
  readonly subject?: 'device' | 'agent';
}
export interface ForkPageOptions<T = CreatedPageFork> {
  readonly mode?: 'closed' | 'open';
  /** `state` (default for closed), `clean` (reset application state) or `follow` (exactly `open`). */
  readonly starter?: 'clean' | 'state' | 'follow';
  /** With `follow`, grant current parent contributors writer-only roles. Needs a source administrator. */
  readonly keepParentWriters?: boolean;
  readonly label?: string;
  readonly topics?: readonly string[];
  readonly resourceRoots?: readonly string[];
  readonly copyPrivatePublications?: boolean;
  /** Deliver the prepared branch (browser handoff, CLI initialization); its result is returned. */
  readonly transport?: { deliver(prepared: CreatedPageFork): Promise<T> };
  readonly signal?: AbortSignal;
}
/** The one client fork: policy, then the prepared private branch (or the transport's result). */
export declare function forkPage(source: ApplicationSession | WorkerApplicationSession, target: PageForkTarget, options?: ForkPageOptions): Promise<CreatedPageFork>;
export declare function forkPage<T>(source: ApplicationSession | WorkerApplicationSession, target: PageForkTarget, options: ForkPageOptions<T> & { readonly transport: { deliver(prepared: CreatedPageFork): Promise<T> } }): Promise<T>;
/** Relay later parent operations to a following fork, dropping authors the parent no longer admits as writers. */
export declare function followParent(parent: ApplicationSession | WorkerApplicationSession, child: ApplicationSession | WorkerApplicationSession, options?: {
  readonly opIds?: readonly string[]; readonly signal?: AbortSignal;
}): Promise<{ readonly followed: readonly string[]; readonly dropped: readonly { readonly opId: string; readonly author: string }[] }>;
/** One atomic merge of selected source operations; `dryRun` writes nothing to the target. */
export declare function mergePages(source: ApplicationSession | WorkerApplicationSession | null, target: ApplicationSession | WorkerApplicationSession, options?: {
  readonly opIds?: readonly string[];
  readonly dryRun?: boolean;
  readonly operationId?: string;
  /** A retained `previewPageMerge` result, used instead of a live source. */
  readonly selection?: Awaited<ReturnType<typeof previewPageMerge>>;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly dryRun: boolean;
  readonly source: Awaited<ReturnType<ApplicationSession['branchInfo']>>;
  readonly destination: Awaited<ReturnType<typeof describePageBranches>>;
  readonly operations: Awaited<ReturnType<typeof previewPageMerge>>['rows'];
  readonly preview?: Awaited<ReturnType<ApplicationSession['previewBranchMerge']>>;
  readonly result?: Awaited<ReturnType<ApplicationSession['mergeBranch']>>;
}>;
/** The lower-level primitive under forkPage. The result contains private CAS and the fresh child key; retain it privately. */
export declare function createPageFork(source: ApplicationSession | WorkerApplicationSession, options: PageForkOptions): Promise<CreatedPageFork>;
export declare function validatePageFork(value: unknown): CreatedPageFork;
/** Contains private application data and child epoch keys. Encrypt before transmission. */
export declare function encodePageFork(prepared: CreatedPageFork): Uint8Array;
export declare function decodePageFork(bytes: Uint8Array): CreatedPageFork;
/** After initializeBranchKeys, publish the exact retained private UI using child keys; safe to retry. */
export declare function initializePageForkPublications(session: ApplicationSession | WorkerApplicationSession, prepared: CreatedPageFork): Promise<PublishedPrivateRelease[]>;
/** Restore verified source history under destination content keys after initializeBranchKeys. */
export declare function initializePageForkSource(session: ApplicationSession | WorkerApplicationSession, prepared: CreatedPageFork): Promise<{ topic: string; refs: number; objects: number }[]>;
export declare function initializePageFork(options: {
  readonly store: ApplicationDevice['store'];
  readonly peers: AuthorityClient;
  readonly applicationId: string;
  readonly prepared: CreatedPageFork;
  readonly publicOps?: readonly Uint8Array[];
  /** Include CAS created by child key initialization and its first publication. */
  readonly casNodes?: readonly SessionCasNode[];
  /** Reuse the compiled QuickJS module on browser/Worker runtimes. */
  readonly wasmModule?: WebAssembly.Module;
  /** Supply the host's SQLite runtime for pinned control programs that require it. */
  readonly sqliteWasmModule?: WebAssembly.Module;
  readonly sqliteWasmLoader?: () => Promise<WebAssembly.Module>;
  readonly signal?: AbortSignal;
}): Promise<CreatedPageFork & { readonly publicOps: readonly Uint8Array[]; readonly created: boolean;
  /** Control ops left out of initialization because they wait for history (or a checkpoint excludes them); ordinary sync delivers them. */
  readonly deferredControlOps?: readonly { readonly kind: 'history' | 'excluded'; readonly opId: string }[] }>;
/** Split control `pendingDependencies` into needed CAS hashes and ops waiting on history or excluded by a checkpoint; an unknown kind throws. */
export declare function controlDependencies(pending: readonly string[]): { readonly hashes: string[]; readonly waiting: { readonly kind: 'history' | 'excluded'; readonly opId: string }[] };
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
