import type { ApprovalRule, Approver, GitIdentity } from '@chronolog/peer-session';
import type { ApprovalObject } from '@chronolog/peer-session/approval';
import type { LogContent } from '@chronolog/peer-session/log-service';
import type { PrivateReleasesState } from './private-publication.mjs';
/**
 * A page log session as the repository uses it: the page's content, its topic queries and writes,
 * and the page owner's extensions (`source.meta|init`, `branches.list|setPolicy|route`,
 * `privatePub.list`; session/log-source.mjs).
 */
export interface SourceSession {
  /** The device's key: hex from a page owner's port, bytes on a raw log session (which also has `publicKeyHex`), none on a page read without signing in. */
  readonly identity?: { readonly publicKey: string | Uint8Array };
  readonly publicKeyHex?: string;
  readonly content: { get(ref: SourceContentRef): Promise<Uint8Array | null> };
  query(topic: string, input?: unknown): Promise<unknown>;
  submit(params: {
    readonly operationId?: string;
    readonly updates: readonly { readonly topic: string; readonly input: unknown }[];
    readonly content?: readonly string[];
    readonly approved?: Approver;
  }): Promise<{
    readonly id: string;
    readonly operationId?: string;
    materialized(): Promise<{ readonly outcome: string; readonly rejectionCode?: string | null }>;
  }>;
  approval?(): ApprovalRule | null | Promise<ApprovalRule | null>;
  setApproval?(rule: ApprovalRule | null, options?: { readonly approved?: Approver }): Promise<void>;
  approvalObject?(what: ApprovalObject): Promise<Uint8Array | null>;
  readonly operations?: { get?(operationId: string): Promise<{ materialized(): Promise<{ readonly outcome: string; readonly rejectionCode?: string | null }> } | null | undefined> };
  readonly extensions: { call(name: string, args?: readonly unknown[]): Promise<unknown> };
}
/** What the page's owner answers each extension the repository calls (`session/log-source.mjs`, `session/publication.mjs`). */
export interface SourceOwnerAnswers {
  'source.meta': SourceState;
  'source.init': { readonly topic: string; readonly bound: true; readonly created: boolean };
  /** A content reference per item; for one with `names`, its content list's (`cas:sha256-…`). */
  'source.put': readonly SourceObjectRef[];
  'source.tree': Uint8Array;
  'source.seal': boolean;
  'branches.list': SourceReleases;
  'branches.setPolicy': object;
  'branches.route': object;
  'privatePub.list': { readonly publicationsByGroup?: Readonly<Record<string, PrivateReleasesState>> | null } | null;
  'privatePub.defaultBranch': object;
  'privatePub.route': object;
}
/** A page log's source topic, as the page's owner describes it. */
export interface SourceState {
  readonly log: true;
  readonly topic: string;
  readonly repositories: readonly string[];
  readonly logId: string;
  readonly domain?: string;
  readonly group?: string;
  readonly available: boolean;
  readonly bound: boolean;
  readonly sealed: boolean;
  readonly privateLog: boolean;
  readonly paranoid: boolean;
  readonly canPush: boolean;
  readonly approval: ApprovalRule | null;
  readonly guarded: boolean;
}
/** The page log's public releases: its branches, their read policies, and who lands on which. */
export interface SourceReleases {
  readonly defaultBranch?: string;
  readonly routes?: Readonly<Record<string, string>>;
  readonly branches: readonly { readonly name: string; readonly treeRoot?: string; readonly policy?: object | null }[];
}
/** A commit as the source topic keeps it: `raw` is base64, `treeRef` its root directory's content list, `treeHash` that hash in bare hex. */
export interface SourceCommitRow {
  readonly sha: string;
  readonly raw: string;
  readonly treeSha: string;
  readonly treeRef: string;
  readonly treeHash: string;
  readonly files: number;
  readonly bytes: number;
  readonly committedAt: number;
  readonly generation: number;
  readonly parents: readonly string[];
}
/** What the source topic (`chronolog/source` `sourceRepo`) answers each kind of query. */
export interface SourceQueryAnswers {
  summary: { readonly format: string; readonly defaultBranch: string; readonly head: string | null; readonly refCount: number; readonly commitCount: number; readonly mirror: { readonly url: string; readonly lastSha?: string } | null };
  refs: SourceRefs;
  resolve: { readonly sha: string | null };
  commits: { readonly commits: readonly SourceCommitRow[] };
  tags: { readonly tags: readonly { readonly sha: string; readonly raw: string; readonly targetSha: string; readonly targetType: string }[] };
  log: { readonly head: string | null; readonly commits: readonly SourceCommitRow[]; readonly cursor: string | null };
  has: { readonly present: readonly string[] };
  ancestry: { readonly ancestor: string | null; readonly descendant: string | null; readonly isAncestor: boolean };
  request: SourceRequestRecord | null;
}
/** A page of refs, by name. */
export interface SourceRefs { readonly defaultBranch: string; readonly refs: readonly { readonly name: string; readonly sha: string; readonly opId?: string }[]; readonly cursor: string | null }
/** What the topic recorded for one push or ref deletion. */
export interface SourceRequestRecord { readonly opId: string; readonly ref: string | null; readonly sha: string | null; readonly outcome: string; readonly conflictRef: string | null }
/** What a page works with besides its own log, by the page's own names. `space`: an app the Space has, its id, or `*`. */
export type PageSources = Readonly<Record<string, Readonly<{ space: string; rights: 'read' | 'write'; why: string }>>>;
export interface PageManifest {
  readonly format: 'tendriller-page/v1';
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly entry: string;
  readonly html: string;
  /** The page Worker's module path, or its declarative options. */
  readonly worker: string | Readonly<Record<string, unknown>> | null;
  /** Topic to reducer module path or spec. */
  readonly reducers: Readonly<Record<string, unknown>>;
  readonly modules?: readonly string[];
  readonly copy?: readonly string[];
  readonly publication?: unknown;
  readonly sharedRuntime?: true;
  readonly compactPage?: true;
  readonly groups?: object;
  readonly sandbox?: false | object;
  readonly configuration?: Readonly<Record<string, unknown>>;
  /** As written; the build checks them (`PageSources`). */
  readonly sources?: unknown;
  readonly icon?: string;
  readonly themeColor?: string;
  readonly kit?: string;
  readonly starter?: object;
  readonly upstreamUrl?: string;
  /** A list: the public pages this one builds on (source-upstreams.mjs). An object: a template it follows. */
  readonly upstream?: readonly import('./source-upstreams-types.mjs').UpstreamEntry[] | TemplateUpstream;
}
/** As written: only its being an object is checked here; `SourceRepo.upstream` checks each field it reads. */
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
export type GitObjectType = 'blob' | 'tree' | 'commit' | 'tag';
/** One entry of a stored directory: `ref` is a file's content, a folder's content list (`cas:sha256-…`), or null for a submodule. */
/** How a tree names an object: a file by its content reference, a directory by its content list (`cas:sha256-…`). */
export type SourceObjectRef = SourceContentRef | string;
export interface SourceTreeEntry extends GitTreeEntry { readonly ref: SourceObjectRef | null }
/** A stored directory: its entries, and the files and bytes under it. */
export interface SourceTreeNode { readonly entries: readonly SourceTreeEntry[]; readonly files: number; readonly bytes: number }
export interface GitTreeEntry { readonly name: string; readonly mode: string; readonly sha: string }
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
/** A content reference: public `chronolog-blob-v2` blob or private `authored-content-v1` content. */
/** The page log session an owner of `source.tree` reads with. */
export type SourceLogApp = import('@chronolog/peer-session/log-service').LogApplicationSession;
export type SourceContentRef = Awaited<ReturnType<LogContent['put']>>;
export interface SourceCommit {
  readonly sha: string;
  readonly raw: Uint8Array;
  readonly parents: readonly string[];
  readonly treeSha: string;
  readonly treeRef: string;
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
  /** `updated`, `unchanged`, `stored` (no ref), `deleted`, `conflict` (kept under `conflictRef`), or `rejected` (`rejectionCode`). */
  readonly outcome?: string;
  readonly rejectionCode?: string | null;
  readonly conflictRef?: string | null;
  readonly stored?: number;
  readonly replayed?: true;
}
export interface MergeReview {
  readonly topic: string;
  readonly defaultBranch: string;
  readonly ref: string;
  readonly from: string;
  readonly base: string | null;
  readonly baseRevision: string | null;
  readonly head: string;
  readonly treeHash: string;
}
export interface SourceApprovalStatus {
  readonly rule: ApprovalRule | null;
  readonly guarded: boolean;
}
export interface SourceRepo {
  repositories(): Promise<readonly string[]>;
  repositoryInfo(): Promise<SourceState>;
  sealProgram(): Promise<boolean>;
  approval(): Promise<SourceApprovalStatus>;
  protectMain(options: { readonly origin: string; readonly need?: 1 | 2; readonly approved?: Approver }): Promise<ApprovalRule | null>;
  unprotectMain(options?: { readonly approved?: Approver }): Promise<ApprovalRule | null>;
  mergeReview(branch: string): Promise<MergeReview>;
  mergeMain(review: MergeReview, options?: { readonly approved?: Approver; readonly operationId?: string }): Promise<SourcePushResult>;
  approvalObject(what: ApprovalObject, review?: MergeReview): Promise<Uint8Array | null>;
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
  branches(): Promise<{ readonly defaultBranch: string; readonly routes: Readonly<Record<string, string>>; readonly branches: readonly { readonly name: string; readonly sourceSha: string | null; readonly published: SourcePublished | null; readonly policy: object | null }[] }>;
  /** All verified regular files of `ref` (skipping symlinks & submodules). */
  readAllFiles(ref?: string): Promise<{ readonly commit: SourceCommit; readonly files: Map<string, { readonly mode: string; readonly bytes: Uint8Array }> }>;
  summary(): Promise<SourceQueryAnswers['summary'] & { readonly initialized: boolean }>;
  refs(options?: { readonly prefix?: string; readonly cursor?: string; readonly limit?: number }): Promise<SourceRefs>;
  resolve(ref?: string | null, options?: { readonly peel?: boolean }): Promise<string | null>;
  getCommit(refOrSha?: string): Promise<SourceCommit | null>;
  getTag(sha: string): Promise<{ readonly sha: string; readonly raw: Uint8Array; readonly targetSha: string; readonly targetType: string } | null>;
  has(shas: readonly string[]): Promise<readonly string[]>;
  log(options?: { readonly ref?: string; readonly limit?: number; readonly cursor?: string }): Promise<{ readonly head: string | null; readonly commits: readonly SourceCommit[]; readonly cursor: string | null }>;
  tree(ref?: string, options?: { readonly cursor?: string; readonly limit?: number }): Promise<{ readonly commitSha: string | null; readonly treeSha: string | null; readonly treeHash: string | null; readonly files: readonly { readonly path: string; readonly mode: string; readonly sha: string; readonly bytes: number }[]; readonly cursor: string | null }>;
  read(ref: string | null | undefined, path: string): Promise<{ readonly path: string; readonly commitSha: string; readonly mode: string; readonly sha: string; readonly bytes: Uint8Array }>;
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
    readonly onProgress?: ((progress: { readonly step: string; readonly files?: number }) => void) | null;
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
    /** Read a commit's trees and files; needed only for `commits` the repository lacks. */
    loadTree?(sha: string): Promise<readonly GitTreeEntry[]>;
    loadBlob?(sha: string): Promise<Uint8Array>;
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
    readonly commits?: readonly PreparedCommit[];
    readonly tags?: readonly { readonly sha: string; readonly raw: Uint8Array }[];
    readonly expectedOldSha?: string | null;
    readonly force?: boolean;
    readonly cas?: boolean;
    readonly operationId?: string;
  }): Promise<SourcePushResult>;
  /** The recorded outcome of an earlier request by this author. */
  request(operationId: string): Promise<SourcePushResult | null>;
  deleteRef(options: { readonly ref: string; readonly expectedOldSha?: string; readonly operationId?: string }): Promise<{ readonly ref: string; readonly deleted: true }>;
  /** Set who the host serves a published branch to (administrators). */
  configureBranch(branch: string, policy: object): Promise<object & { readonly accepted: true }>;
  /** Route `target` (`account:<id>`, `pk:<hex>`, `invite:<id>`, `link:<id>`) to `branch` at the page address; null clears it. */
  route(target: string, branch: string | null, options?: { readonly group?: string }): Promise<object & { readonly accepted: true; readonly encrypted?: true }>;
  setDefaultBranch(branch: string, options?: { readonly operationId?: string }): Promise<void>;
  setMirror(options: { readonly url: string | null; readonly lastSha?: string; readonly operationId?: string }): Promise<void>;
  upstream(options?: { readonly ref?: string }): Promise<{
    readonly name: string;
    readonly url: string;
    readonly logId?: string;
    readonly manifestHash?: string;
    readonly kind?: 'home-bundle';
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
/** A tree this repository stored or holds: `body` is its encoding when it was just written. */
export interface StoredTree { readonly sha: string; readonly ref: string; readonly files: number; readonly bytes: number }
/** A commit ready to push, over a stored tree. */
export interface PreparedCommit { readonly sha: string; readonly raw: Uint8Array; readonly treeRef: string; readonly files: number; readonly bytes: number }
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
