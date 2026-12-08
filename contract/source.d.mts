import type { ApplicationSession, GitIdentity, JsonValue } from '@chronolog/peer-session';
import type { CasMirrorClient } from '@chronolog/peer-session/mirror';

export declare const SOURCE_TOPIC: 'source';
export declare const SOURCE_FORMAT: 'chronolog-source/v2';
export declare const SOURCE_TREE_FORMAT: 'chronolog-source-tree/v1';
export declare const SOURCE_TREE_MEDIA_TYPE: string;
export declare const PAGE_MANIFEST_FILE: 'tendril.json';
export declare const PAGE_MANIFEST_FORMAT: 'tendriller-page/v1';
export declare const MAX_COMMITS_PER_PUSH: 256;
export declare const MAX_SOURCE_PAGE: 256;
/** The build a release made from a page's source names (`profile: 'external'`, trust-only). */
export declare const SOURCE_BUILD_FN: 'tendriller/page-build@1';
/** The `$reducers` binding a page's source repository uses (added on first write). */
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
  readonly upstream?: {
    readonly name?: string;
    readonly url: string;
    readonly logId?: string;
    readonly manifestHash?: string;
    readonly branch?: string;
    readonly baseCommitSha?: string | null;
    readonly baseReleaseRev?: number | null;
    readonly baseTreeRoot?: string | null;
    readonly policy?: 'prompt' | 'auto-ff' | 'manual';
    readonly trustedSigners?: readonly string[];
  };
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
export declare function readPublicSourceTree(cas: ApplicationSession['cas'], treeHash: string): Promise<Map<string, { readonly mode: string; readonly bytes: Uint8Array }>>;

export interface SourceRepo {
  readonly privateLog: boolean;
  isPrivateLog(): Promise<boolean>;
  /** The session's public CAS; null on a page log once known (its content goes through the log). */
  readonly cas: Pick<ApplicationSession['cas'], 'put' | 'get' | 'has'> | null;
  /** The CAS a build is recorded in for a derivation; null on a page log, whose releases name none. */
  buildCas(): Promise<Pick<ApplicationSession['cas'], 'put' | 'get' | 'has'> | null>;
  /** Bind the `source` topic (on a page log: the page owner's `source.init`, needing `bind`); writes call it first. Reads of an unbound page return an empty repository. */
  init(options?: { readonly operationId?: string }): Promise<{ readonly topic: string; readonly bound: true; readonly created: boolean; readonly opId?: string }>;
  initialized(): boolean;
  isInitialized(): Promise<boolean>;
  /** Store the publication derivation (source commit tree -> published tree) of `ref`'s commit; private pages salt the input. Pass `derivation` to `publishPage`. */
  derivation(options?: {
    readonly ref?: string;
    /** A pinned builder `cas:sha256-…` ref (profile `wasi-cas-v1`, verifiable), or an external builder id (default SOURCE_BUILD_FN, trust-only). */
    readonly fn?: string;
    readonly profile?: 'wasi-cas-v1' | 'quickjs-inline' | 'external';
    readonly params?: Readonly<Record<string, JsonValue>>;
    /** Further named public inputs (`deps`, `lock`). */
    readonly inputs?: Readonly<Record<string, string>>;
  }): Promise<{ readonly commitSha: string; readonly treeHash: string; readonly derivation: string | null; readonly verifiable: boolean }>;
  /** The served release's provenance against `ref` (or `branch`): `drift` is true when its source tree is not `ref`'s (null when unknown, with `reason`). */
  publication(options?: { readonly ref?: string; readonly branch?: string }): Promise<SourcePublication>;
  /** List published branches & policies from `$publications` together with source branch heads. */
  branches(): Promise<{ readonly defaultBranch: string; readonly routes: Readonly<Record<string, string>>; readonly branches: readonly { readonly name: string; readonly sourceSha: string | null; readonly published: { readonly branch?: string; readonly revision?: number; readonly opId?: string; readonly timestampMs?: number; readonly derivation: string | null; readonly treeRoot: string | null; readonly visibility?: 'public' | 'private'; readonly group?: string } | null; readonly policy: Record<string, unknown> | null }[] }>;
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
    readonly branch: string;
    readonly baseCommitSha: string | null;
    readonly baseReleaseRev: number | null;
    readonly baseTreeRoot: string | null;
    readonly policy: 'prompt' | 'auto-ff' | 'manual';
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

export declare function createSourceRepo(session: ApplicationSession, options?: { readonly topic?: string }): SourceRepo;
export declare function createSourceOwnerExtensions(session: ApplicationSession): { call(name: string, args?: readonly unknown[]): Promise<unknown> };
export declare function casMirrorContentSource(mirror: CasMirrorClient, options?: { readonly maxBytes?: number }): { manifest(): Promise<null>; chunk(): Promise<null>; blobInfo(hash: string): Promise<{ readonly hash: string; readonly bytes: number } | null>; blobChunk(hash: string, index: number): Promise<Uint8Array | null> };

export interface SourcePublication {
  readonly branch?: string;
  readonly published: { readonly branch?: string; readonly revision: number; readonly opId: string; readonly treeRoot: string | null; readonly derivation: string | null; readonly signer: string | null;
    /** The release's build: pinned (`verifiable: true`, re-derivable) or external (trust-only, with a `note`). */
    readonly build?: { readonly fn: string; readonly profile: string; readonly verifiable: boolean; readonly note?: string } } | null;
  readonly head: { readonly commitSha: string; readonly treeHash: string } | null;
  /** The source tree (`cas:sha256-…`) the release's derivation names. */
  readonly source: string | null;
  readonly drift: boolean | null;
  readonly reason?: 'no_derivation' | 'derivation_unavailable' | 'no_source_input' | 'source_key_unavailable';
}
