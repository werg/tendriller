import type { ApplicationSession, GitIdentity, GitSpecialFileMode, SourceCommitRecord, SourcePublishedProvenance, SourceTopicState } from '@chronolog/peer-session';

export declare const SOURCE_TOPIC: 'source';
export declare const SOURCE_FORMAT: 'chronolog-source/v1';
export declare const PAGE_MANIFEST_FILE: 'tendril.json';
export declare const PAGE_MANIFEST_FORMAT: 'tendriller-page/v1';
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
}

export declare function normalizeSourcePath(raw: string): string;
export declare function isIgnoredSourcePath(rawPath: string): boolean;
export declare function assertPublicSourceSafe(files: Readonly<Record<string, unknown>>, options?: { readonly allowUnignored?: boolean }): void;
export declare function validatePageManifest(value: unknown): PageManifest;
export declare function defaultGitIdentity(options?: Partial<GitIdentity>): GitIdentity;
export declare function readSourceState(session: Pick<ApplicationSession, 'topic'>): SourceTopicState | null;
export declare function resolveSourceCommit(state: SourceTopicState | null, refOrSha?: string): SourceCommitRecord | null;
export declare function readSourceFileBytes(session: ApplicationSession, commit: SourceCommitRecord, path: string, options?: { readonly state?: SourceTopicState | null; readonly publicMirror?: import('@chronolog/peer-session/mirror').CasMirrorClient }): Promise<Uint8Array | null>;
export declare function readAllSourceFiles(session: ApplicationSession, refOrSha?: string): Promise<{ readonly commit: SourceCommitRecord; readonly files: Readonly<Record<string, Uint8Array>>; readonly treeSha: string } | null>;
export declare function listSourceFiles(session: Pick<ApplicationSession, 'topic'>, refOrSha?: string): { readonly commitSha: string; readonly treeSha: string; readonly treeRef: string; readonly files: readonly { readonly path: string; readonly bytes: number; readonly mode: string; readonly casRef: string }[] } | null;
export declare function prepareSourceCommit(files: Readonly<Record<string, string | Uint8Array>>, options?: {
  readonly fileModes?: Readonly<Record<string, GitSpecialFileMode>>;
  readonly parents?: readonly string[];
  readonly message?: string;
  readonly author?: GitIdentity;
  readonly committer?: GitIdentity;
  readonly encoding?: string;
  readonly gpgsig?: string;
  readonly extraHeaders?: readonly (readonly [string, string])[];
  readonly partition?: 'public' | 'private';
  readonly includeInlineBlobs?: boolean;
}): Promise<{
  readonly commit: SourceCommitRecord;
  readonly casNodes: readonly { readonly hash: string; readonly bytes: Uint8Array; readonly partition: 'public' | 'private' }[];
  readonly inlineBlobs?: Readonly<Record<string, string>>;
  readonly normalizedFiles: Readonly<Record<string, Uint8Array>>;
}>;
export declare function commitSourceFiles(session: ApplicationSession, options: {
  readonly files?: Readonly<Record<string, string | Uint8Array>>;
  readonly patch?: Readonly<Record<string, string | Uint8Array | null>>;
  readonly fileModes?: Readonly<Record<string, GitSpecialFileMode>>;
  readonly ref?: string;
  readonly message?: string;
  readonly author?: GitIdentity;
  readonly committer?: GitIdentity;
  readonly expectedOldSha?: string | null;
  readonly force?: boolean;
  readonly published?: Partial<SourcePublishedProvenance>;
  readonly allowUnignored?: boolean;
  readonly operationId?: string;
}): Promise<{ readonly commit: SourceCommitRecord; readonly receipt: unknown; readonly casNodes: readonly unknown[]; readonly op: unknown }>;
export declare function pushSourceCommitBatch(session: ApplicationSession, options: {
  readonly ref: string;
  readonly expectedOldSha: string | null;
  readonly newSha: string;
  readonly force?: boolean;
  readonly commits: readonly SourceCommitRecord[];
  readonly casNodes?: readonly { readonly hash: string; readonly bytes: Uint8Array; readonly partition: 'public' | 'private' }[];
  readonly inlineBlobs?: Readonly<Record<string, string>>;
  readonly published?: SourcePublishedProvenance;
  readonly operationId?: string;
}): Promise<{ readonly receipt: unknown; readonly op: unknown }>;
export declare function stampSourcePublished(session: ApplicationSession, published: SourcePublishedProvenance, options?: { readonly operationId?: string }): Promise<unknown>;
export declare function diffSourceTrees(baseFiles?: Readonly<Record<string, string | Uint8Array>>, headFiles?: Readonly<Record<string, string | Uint8Array>>): {
  readonly added: readonly { readonly path: string; readonly bytes: number }[];
  readonly modified: readonly { readonly path: string; readonly addedLines: number; readonly removedLines: number }[];
  readonly deleted: readonly { readonly path: string; readonly bytes: number }[];
};
