import type { GitIdentity } from '@chronolog/peer-session';
import type { ContentAddressedStore } from '@chronolog/peer-session/kernel';

/**
 * A page log session as the repository uses it: the page's content, its topic queries and writes,
 * and the page owner's extensions (`source.meta|init`, `branches.list|setPolicy|route`,
 * `privatePub.list`; session/log-source.mjs).
 */
export interface SourceSession {
  readonly identity: { readonly publicKey: string };
  readonly content: {
    put(bytes: Uint8Array, options?: Record<string, unknown>): Promise<SourceContentRef>;
    get(ref: SourceContentRef): Promise<Uint8Array | null>;
  };
  query(topic: string, input?: unknown): Promise<any>;
  submit(params: { readonly operationId?: string; readonly updates: readonly { readonly topic: string; readonly input: unknown }[] }): Promise<{
    readonly id: string;
    readonly operationId?: string;
    materialized(): Promise<{ readonly outcome: string; readonly rejectionCode?: string | null }>;
  }>;
  readonly operations?: { get?(operationId: string): Promise<{ materialized(): Promise<{ readonly outcome: string; readonly rejectionCode?: string | null }> } | null | undefined> };
  readonly extensions: { call(name: string, args?: readonly unknown[]): Promise<any> };
}

export declare const SOURCE_TOPIC: 'source';
export declare const SOURCE_FORMAT: 'chronolog-source/v2';
export declare const SOURCE_TREE_FORMAT: 'chronolog-source-tree/v1';
export declare const SOURCE_TREE_MEDIA_TYPE: string;
export declare const PAGE_MANIFEST_FILE: 'tendril.json';
export declare const PAGE_MANIFEST_FORMAT: 'tendriller-page/v1';
export declare const MAX_COMMITS_PER_PUSH: 64;
export declare const MAX_SOURCE_PAGE: 256;
/** The program a page log binds its `source` topic to (on the first push). */
export declare const SOURCE_BINDING: { readonly module: 'chronolog/source'; readonly export: 'sourceRepo' };
export declare const DEFAULT_SOURCE_IGNORE: readonly string[];

export interface PageManifest {
  readonly format: 'tendriller-page/v1';
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly entry: string;
  readonly html: string;
  readonly worker: string | null;
  readonly reducers: Readonly<Record<string, string>>;
  readonly icon?: string;
  readonly themeColor?: string;
  readonly kit?: string;
  readonly starter?: Record<string, unknown>;
  readonly upstreamUrl?: string;
  /** A list: the public pages this one builds on (source-upstreams.mjs). An object: a template it follows. */
  readonly upstream?: readonly import('./source-layers.mjs').UpstreamEntry[] | TemplateUpstream;
}
export interface TemplateUpstream {
  readonly name?: string;
  readonly url: string;
  readonly logId?: string;
  readonly manifestHash?: string;
  readonly kind?: 'home-bundle' | 'tendril';
  readonly releaseKey?: string;
  readonly releaseChannel?: Record<string, unknown>;
  readonly branch?: string;
  readonly baseCommitSha?: string | null;
  readonly baseReleaseRev?: number | null;
  readonly baseTreeRoot?: string | null;
  readonly policy?: 'auto' | 'prompt' | 'auto-ff' | 'manual';
  readonly trustedSigners?: readonly string[];
}

/** The path rules every source writer and reader applies. */
export declare const sourcePathPolicy: {
  readonly maxPathBytes: number;
  readonly maxSegmentBytes: number;
  readonly maxDepth: number;
  validSegment(name: string): boolean;
  isSecret(path: string): boolean;
  isIgnored(path: string): boolean;
};
export declare function normalizeSourcePath(raw: string): string;
export declare function isIgnoredSourcePath(rawPath: string): boolean;
export declare function assertPublicSourceSafe(paths: Iterable<string>, options?: { readonly allowUnignored?: boolean }): void;
export declare function validatePageManifest(value: unknown): PageManifest;
export declare function redactGitRemoteUrl(raw: string): string;
export declare function defaultGitIdentity(options?: Partial<GitIdentity>): GitIdentity;
export declare function bytesToBase64(bytes: Uint8Array): string;
export declare function base64ToBytes(text: string): Uint8Array;

export type GitObjectType = 'blob' | 'tree' | 'commit' | 'tag';
export interface GitTreeEntry { readonly name: string; readonly mode: string; readonly sha: string }
export declare function gitObjectSha(type: GitObjectType, body: Uint8Array): string;
export declare function encodeGitTree(entries: readonly GitTreeEntry[]): Uint8Array;
export declare function decodeGitTree(body: Uint8Array): GitTreeEntry[];
export interface ParsedGitCommit {
  readonly treeSha: string;
  readonly parents: readonly string[];
  readonly author: GitIdentity | null;
  readonly committer: GitIdentity | null;
  readonly encoding?: string;
  readonly signed: boolean;
  readonly message: string;
  readonly headers: readonly (readonly [string, string])[];
}
export declare function parseGitCommit(raw: Uint8Array): ParsedGitCommit;

/** A content reference: public `chronolog-blob-v2` blob or private `authored-content-v1` content. */
export type SourceContentRef = Readonly<Record<string, unknown>>;

export interface SourceCommit {
  readonly sha: string;
  readonly raw: Uint8Array;
  readonly parents: readonly string[];
  readonly treeSha: string;
  readonly treeRef: SourceContentRef;
  /** `cas:sha256-<hex>` of the root tree: the derivation input naming this commit's source. */
  readonly treeHash: string;
  readonly files: number;
  readonly bytes: number;
  readonly author: GitIdentity | null;
  readonly committer: GitIdentity | null;
  readonly message: string;
  readonly encoding?: string;
  readonly signed: boolean;
}

export interface SourcePushResult {
  readonly operationId: string;
  readonly opId?: string;
  readonly ref?: string | null;
  readonly sha?: string | null;
  /** `updated`, `unchanged`, `stored` (no ref), `deleted`, or `conflict` (kept under `conflictRef`). */
  readonly outcome?: string;
  readonly conflictRef?: string | null;
  readonly stored?: number;
  readonly replayed?: true;
}

/** Every regular file of a public source tree read from CAS alone, verified against Git SHAs. */
export declare function readPublicSourceTree(cas: Pick<ContentAddressedStore, 'get'>, treeHash: string): Promise<Map<string, { readonly mode: string; readonly bytes: Uint8Array }>>;

export interface MergeReview {
  readonly from: string; readonly base: string | null; readonly head: string; readonly treeHash: string;
  readonly mode: 'dual' | 'server'; readonly server: string; readonly message: string;
  readonly body: { readonly log: string; readonly topic: string; readonly [key: string]: unknown };
}
export interface SourceRepo {
  repositories(): Promise<readonly string[]>;
  repositoryInfo(): Promise<{ readonly logId: string; readonly topic: string; readonly sealed: boolean }>;
  sealProgram(server: string): Promise<boolean>;
  mainApproval(): Promise<{ mode: 'dual' | 'server'; owner: string; server: string; recovery: string; topic: string; revision: string } | null>;
  recoveryReview(options: { server: string; recovery: string }): Promise<{ body: Record<string, string>; message: string }>;
  recoverMain(options: { server: string; recovery: string; signature: string }): Promise<unknown>;
  protectMain(options: { mode: 'dual' | 'server'; server: string; recovery: string }): Promise<unknown>;
  mergeReview(branch: string): Promise<MergeReview>;
  mergeMain(review: MergeReview, receipt: { issued: number; signature: string }): Promise<unknown>;
  readonly privateLog: boolean;
  isPrivateLog(): Promise<boolean>;
  /** The CAS a build is recorded in: always null, a release on the page log names no derivation. */
  buildCas(): Promise<null>;
  /** Bind the `source` topic (the page owner's `source.init`, needing `bind`); writes call it first. Reads of an unbound page return an empty repository. */
  init(): Promise<{ readonly topic: string; readonly bound: true; readonly created: boolean }>;
  isInitialized(): Promise<boolean>;
  /** The commit a publication of `ref` builds; a release on the page log names no derivation (`derivation: null`, `verifiable: false`). */
  derivation(options?: { readonly ref?: string }): Promise<{ readonly commitSha: string; readonly treeHash: string; readonly derivation: null; readonly verifiable: false }>;
  /** The published release of `branch` beside `ref`'s head (`source` and `drift` null: `reason: 'no_derivation'`). */
  publication(options?: { readonly ref?: string; readonly branch?: string }): Promise<SourcePublication>;
  /** Published branches and their policies (the log's releases, routes and read rules) beside source branch heads. */
  branches(): Promise<{ readonly defaultBranch: string; readonly routes: Readonly<Record<string, string>>; readonly branches: readonly { readonly name: string; readonly sourceSha: string | null; readonly published: SourcePublished | null; readonly policy: Record<string, unknown> | null }[] }>;
  /** All verified regular files of `ref` (skipping symlinks & submodules). */
  readAllFiles(ref?: string): Promise<{ readonly commit: SourceCommit; readonly files: Map<string, { readonly mode: string; readonly bytes: Uint8Array }> }>;
  summary(): Promise<{ readonly initialized: boolean; readonly format: string; readonly defaultBranch: string; readonly head: string | null; readonly refCount: number; readonly commitCount: number; readonly mirror: { readonly url: string; readonly lastSha?: string } | null }>;
  refs(options?: { readonly prefix?: string; readonly cursor?: string; readonly limit?: number }): Promise<{ readonly defaultBranch: string; readonly refs: readonly { readonly name: string; readonly sha: string; readonly opId?: string }[]; readonly cursor: string | null }>;
  resolve(ref?: string | null, options?: { readonly peel?: boolean }): Promise<string | null>;
  getCommit(refOrSha?: string): Promise<SourceCommit | null>;
  getTag(sha: string): Promise<{ readonly sha: string; readonly raw: Uint8Array; readonly targetSha: string; readonly targetType: string } | null>;
  has(shas: readonly string[]): Promise<readonly string[]>;
  log(options?: { readonly ref?: string; readonly limit?: number; readonly cursor?: string }): Promise<{ readonly head: string | null; readonly commits: readonly SourceCommit[]; readonly cursor: string | null }>;
  tree(ref?: string, options?: { readonly cursor?: string; readonly limit?: number }): Promise<{ readonly commitSha: string | null; readonly treeSha: string | null; readonly treeHash: string | null; readonly files: readonly { readonly path: string; readonly mode: string; readonly sha: string; readonly bytes: number }[]; readonly cursor: string | null }>;
  read(ref: string | undefined, path: string): Promise<{ readonly path: string; readonly commitSha: string; readonly mode: string; readonly sha: string; readonly bytes: Uint8Array }>;
  diff(base?: string, head?: string, options?: { readonly cursor?: string; readonly limit?: number }): Promise<{ readonly baseSha: string | null; readonly headSha: string; readonly changes: readonly { readonly path: string; readonly status: 'added' | 'modified' | 'deleted'; readonly oldSha?: string; readonly newSha?: string; readonly oldMode?: string; readonly newMode?: string; readonly bytes?: number }[]; readonly cursor: string | null }>;
  commit(options: {
    readonly patch?: Readonly<Record<string, string | Uint8Array | null>>;
    readonly files?: Readonly<Record<string, string | Uint8Array>>;
    readonly fileModes?: Readonly<Record<string, '100644' | '100755' | '120000'>>;
    readonly ref?: string;
    readonly message?: string;
    readonly author?: GitIdentity;
    readonly committer?: GitIdentity;
    readonly expectedOldSha?: string | null;
    readonly force?: boolean;
    readonly allowUnignored?: boolean;
    readonly skipIfUnchanged?: boolean;
    readonly operationId?: string;
  }): Promise<SourcePushResult & { readonly commitSha?: string; readonly treeSha?: string; readonly treeHash?: string }>;
  importGit(options: {
    readonly ref?: string;
    readonly newSha?: string;
    readonly commits?: readonly { readonly sha?: string; readonly raw: Uint8Array }[];
    readonly tags?: readonly { readonly sha?: string; readonly raw: Uint8Array }[];
    readonly expectedOldSha?: string | null;
    readonly force?: boolean;
    readonly cas?: boolean;
    readonly allowUnignored?: boolean;
    readonly operationId?: string;
    loadTree(sha: string): Promise<readonly GitTreeEntry[]>;
    loadBlob(sha: string): Promise<Uint8Array>;
  }): Promise<SourcePushResult>;
  exportGit(options: {
    readonly tips: readonly string[];
    readonly exclude?: readonly string[];
    write(type: GitObjectType, sha: string, body: Uint8Array): Promise<void> | void;
    skip?(sha: string): boolean;
    has?(shas: readonly string[]): Promise<Set<string> | readonly string[]> | Set<string> | readonly string[];
  }): Promise<{ readonly commits: number; readonly tags?: number }>;
  push(options: {
    readonly ref?: string;
    readonly newSha?: string;
    readonly commits?: readonly { readonly sha: string; readonly raw: Uint8Array; readonly treeRef: SourceContentRef; readonly treeHash: string; readonly files: number; readonly bytes: number }[];
    readonly tags?: readonly { readonly sha: string; readonly raw: Uint8Array }[];
    readonly expectedOldSha?: string | null;
    readonly force?: boolean;
    readonly cas?: boolean;
    readonly operationId?: string;
  }): Promise<SourcePushResult>;
  request(operationId: string): Promise<SourcePushResult | null>;
  deleteRef(options: { readonly ref: string; readonly expectedOldSha?: string; readonly operationId?: string }): Promise<{ readonly ref: string; readonly deleted: true; readonly replayed?: true }>;
  setDefaultBranch(branch: string, options?: { readonly operationId?: string }): Promise<void>;
  setMirror(options: { readonly url: string | null; readonly lastSha?: string; readonly operationId?: string }): Promise<void>;
  upstream(options?: { readonly ref?: string }): Promise<{
    readonly name: string;
    readonly url: string;
    readonly logId?: string;
    readonly manifestHash?: string;
    readonly kind?: 'home-bundle' | 'tendril';
    readonly releaseKey?: string;
    readonly releaseChannel?: Record<string, unknown>;
    readonly branch: string;
    readonly baseCommitSha: string | null;
    readonly baseReleaseRev: number | null;
    readonly baseTreeRoot: string | null;
    readonly policy: 'auto' | 'prompt' | 'auto-ff' | 'manual';
    readonly trustedSigners?: readonly string[];
  } | null>;
  isAncestor(ancestorSha: string, descendantSha: string, options?: { readonly maxDepth?: number }): Promise<boolean>;
  divergence(options?: { readonly branch?: string; readonly baseSha?: string | null; readonly upstreamSha?: string | null; readonly maxDepth?: number }): Promise<{
    readonly status: 'up-to-date' | 'fast-forward' | 'diverged' | 'untracked';
    readonly localSha: string | null;
    readonly baseSha: string | null;
    readonly ahead: number;
    readonly behind: number;
  }>;
}

export declare function createSourceRepo(session: SourceSession, options?: { readonly topic?: string }): SourceRepo;
/** A branch's published release: public, or a private page's release under its key group. */
export interface SourcePublished {
  readonly branch: string;
  readonly revision?: number;
  readonly treeRoot: string | null;
  readonly derivation: null;
  readonly visibility: 'public' | 'private';
  readonly group?: string;
}
export interface SourcePublication {
  readonly branch: string;
  readonly published: SourcePublished | null;
  readonly head: { readonly commitSha: string; readonly treeHash: string } | null;
  /** Always null: a release on the page log names no derivation, so its source tree is unknown. */
  readonly source: null;
  /** True when the branch has a head and no release; otherwise null (unknown). */
  readonly drift: boolean | null;
  readonly reason?: 'no_derivation';
}
