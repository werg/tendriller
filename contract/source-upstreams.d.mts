import type { QuickJsSandbox } from '@chronolog/peer-session/log-service';
import type { SourceCommit } from './source.mjs';
import type { Composed, MergeConflict, SourceFiles, UpstreamEntry } from './source-layers.mjs';

export type { Composed, ComposedLayer, MergeConflict, SourceFile, SourceFiles, UpstreamEntry } from './source-layers.mjs';
export { composeLayers, hasConflictMarkers, mergeText, upstreamLayers, UPSTREAM_DIR, UPSTREAM_LIMITS } from './source-layers.mjs';

/** A `createSourceRepo(session)` repository. */
type Repo = any;
type Author = { readonly name: string; readonly email: string; readonly timestampSec: number; readonly tzOffset: string };

/** How the operations reach other pages, and run the `source` program of their logs. */
export interface UpstreamContext {
  readonly fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Makes the sandbox one upstream's log runs in; closing that log disposes it, so never hand out one in use. */
  readonly sandbox?: () => QuickJsSandbox;
  readonly builtins?: unknown;
  readonly signal?: AbortSignal;
  readonly openUpstream?: typeof openUpstream;
}
export interface UpstreamView { readonly name: string; readonly from: string; readonly log: string; readonly pin: string; readonly tree: string; readonly as?: string; readonly update: 'auto' | 'ask';
  readonly inherit?: readonly string[]; readonly omit?: readonly string[] }
export interface UpstreamUpdate {
  readonly name: string; readonly from: string; readonly previous: string; readonly pin?: string; readonly tree?: string; readonly message?: string;
  readonly status: 'updated' | 'current' | 'conflict' | 'rules' | 'older' | 'unrelated' | 'held' | 'refused';
  readonly merged?: readonly string[]; readonly dropped?: readonly string[]; readonly shadowed?: readonly string[]; readonly conflicts?: readonly MergeConflict[];
  readonly rules?: { readonly fields: readonly string[]; readonly files: readonly string[] };
  readonly branch?: string; readonly next?: string; readonly error?: { readonly code: string; readonly message: string };
}

export declare const UPSTREAM_COPY_REFS: 'refs/notes/upstreams/';
export declare const MAX_APP_CONFIG: 2048;
export declare function upstreamCopyOf(copyRaw: Uint8Array): { readonly pin: string; readonly tree: string; readonly raw: Uint8Array } | null;
export declare function readUpstreamCopy(repo: Repo, entry: UpstreamEntry): Promise<SourceFiles>;
export declare function readBuildFiles(repo: Repo, ref?: string): Promise<Composed & { readonly commit: SourceCommit }>;
export declare const composeBuildFiles: (repo: Repo, files: SourceFiles) => Promise<Composed>;
export declare function composeSessionFiles(session: any, sourceFiles: Record<string, Uint8Array | string> | null, options?: { readonly head?: boolean }): Promise<Record<string, Uint8Array | string> | null>;
export declare function readUpstreamFiles(repo: Repo, options?: { readonly ref?: string }): Promise<{ readonly commitSha: string | null; readonly files: readonly { readonly path: string; readonly size: number; readonly overridden?: true }[] }>;
export declare function readUpstreamFiles(repo: Repo, options: { readonly ref?: string; readonly path: string }): Promise<{ readonly commitSha: string | null; readonly path: string; readonly bytes: Uint8Array; readonly overridden: boolean }>;
export declare function fetchPinnedSource(pin: Pick<UpstreamEntry, 'from' | 'log' | 'pin' | 'tree'>, options?: UpstreamContext & { readonly raw?: Uint8Array | null; readonly budget?: { nodes: number; bytes: number } }): Promise<{
  readonly pin: string; readonly tree: string; readonly raw: Uint8Array; readonly treeSha: string;
  readonly trees: Map<string, { readonly name: string; readonly mode: string; readonly sha: string }[]>; readonly blobs: Map<string, Uint8Array>; readonly files: SourceFiles }>;
export declare function openUpstream(page: { readonly from: string; readonly log: string }, options?: UpstreamContext): Promise<{ readonly logId: string; readonly repo: Repo; close(): Promise<void> }>;
export declare function publicSourceVersion(address: string, options?: UpstreamContext & { readonly commit?: string }): Promise<{ readonly from: string; readonly log: string; readonly commit: string; readonly tree: string }>;
export declare function listUpstreams(repo: Repo, options?: { readonly check?: boolean; readonly name?: string; readonly ref?: string }, context?: UpstreamContext): Promise<{
  readonly commitSha: string | null; readonly problem?: { readonly code: string; readonly message: string }; readonly template?: string;
  readonly upstreams: readonly (UpstreamView & { readonly kept: boolean; readonly files?: number; readonly offers?: readonly string[]; readonly withheld?: readonly string[];
    readonly status?: 'current' | 'available' | 'older' | 'unrelated' | 'unreachable'; readonly latest?: { readonly commit: string; readonly tree: string; readonly message: string; readonly at: number | null };
    readonly error?: { readonly code: string; readonly message: string } })[] }>;
type Written = { readonly commitSha: string | null; readonly outcome: string | null; readonly conflictRef?: string };
export declare function addUpstream(repo: Repo, options: { readonly from: string; readonly log?: string; readonly as?: string; readonly commit?: string; readonly inherit?: 'all' | readonly string[]; readonly omit?: readonly string[];
  readonly update?: 'auto' | 'ask'; readonly create?: { readonly name?: string; readonly title?: string; readonly configuration?: Record<string, unknown> }; readonly ref?: string; readonly operationId?: string; readonly author?: Author }, context?: UpstreamContext):
  Promise<Written & { readonly upstream: UpstreamView & { readonly files: number; readonly offers?: readonly string[]; readonly withheld?: readonly string[] } }>;
export declare function removeUpstream(repo: Repo, options: { readonly name: string; readonly ref?: string; readonly operationId?: string; readonly author?: Author }): Promise<Written & { readonly removed: UpstreamView; readonly left?: readonly string[] }>;
export declare function updateUpstreams(repo: Repo, options?: { readonly name?: string; readonly check?: boolean; readonly auto?: boolean; readonly commit?: string; readonly from?: string; readonly allowRewind?: boolean; readonly acceptRules?: boolean;
  readonly ref?: string; readonly operationId?: string; readonly author?: Author }, context?: UpstreamContext): Promise<{ readonly commitSha: string | null; readonly outcome?: string | null; readonly conflictRef?: string; readonly fetched?: readonly string[]; readonly upstreams: readonly any[] }>;
export declare function startOnUpstream(repo: Repo, options: { readonly from: string; readonly log?: string; readonly commit?: string; readonly name?: string; readonly title?: string; readonly config?: string; readonly operationId?: string; readonly author?: Author },
  context?: UpstreamContext): Promise<{ readonly started: boolean } & Partial<Written> & { readonly upstream?: UpstreamView }>;
