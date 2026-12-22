import type { GitIdentity } from '@chronolog/peer-session';
import type { BuiltinRuntime, QuickJsSandbox } from '@chronolog/peer-session/log-service';
import type { MergeConflict, SourceFiles, UpstreamEntry } from './source-layers-types.mjs';

/** How the operations reach other pages, and run the `source` program of their logs. */
export interface UpstreamContext {
  /** Default: `fetch`. */
  readonly fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Makes the sandbox one upstream's log runs in; closing that log disposes it, so never hand out one in use. */
  readonly sandbox?: () => QuickJsSandbox;
  readonly builtins?: BuiltinRuntime;
  readonly signal?: AbortSignal;
  readonly openUpstream?: typeof import('./source-upstreams.mjs').openUpstream;
}
/** A pinned commit, checked and in memory. */
export interface FetchedPin {
  readonly pin: string;
  readonly tree: string;
  readonly raw: Uint8Array;
  readonly treeSha: string;
  readonly trees: Map<string, { readonly name: string; readonly mode: string; readonly sha: string }[]>;
  readonly blobs: Map<string, Uint8Array>;
  readonly files: SourceFiles;
}
export interface UpstreamView {
  readonly name: string; readonly from: string; readonly log: string; readonly pin: string; readonly tree: string; readonly as?: string; readonly update: 'auto' | 'ask';
  readonly inherit?: readonly string[]; readonly omit?: readonly string[];
}
export interface UpstreamFailure { readonly code: string; readonly message: string }
/** One entry as `listUpstreams` answers it. */
export interface UpstreamListed extends UpstreamView {
  readonly kept: boolean;
  readonly files?: number;
  readonly offers?: readonly string[];
  readonly withheld?: readonly string[];
  readonly status?: 'current' | 'available' | 'older' | 'unrelated' | 'unreachable';
  readonly latest?: { readonly commit: string; readonly tree: string; readonly message: string; readonly at: number | null };
  readonly error?: UpstreamFailure;
}
export interface UpstreamListing {
  readonly commitSha: string | null;
  readonly upstreams: readonly UpstreamListed[];
  readonly problem?: UpstreamFailure;
  readonly template?: string;
}
/** What an update did with one entry. */
export interface UpstreamUpdate {
  readonly name: string; readonly from: string; readonly previous: string; readonly pin?: string; readonly tree?: string; readonly message?: string;
  readonly status: 'updated' | 'current' | 'conflict' | 'rules' | 'older' | 'unrelated' | 'held' | 'refused';
  readonly merged?: readonly string[]; readonly dropped?: readonly string[]; readonly shadowed?: readonly string[]; readonly conflicts?: readonly MergeConflict[];
  readonly rules?: { readonly fields: readonly string[]; readonly files: readonly string[] };
  readonly branch?: string; readonly next?: string; readonly error?: UpstreamFailure;
}
export interface UpstreamUpdates {
  readonly commitSha?: string | null;
  readonly outcome?: string | null;
  readonly conflictRef?: string;
  readonly fetched?: readonly string[];
  readonly upstreams: readonly UpstreamUpdate[];
}
/** The commit an operation made. */
export interface UpstreamWritten { readonly commitSha: string | null; readonly outcome: string | null; readonly conflictRef?: string }
/** What every writing operation takes. */
export interface UpstreamWrite { readonly ref?: string; readonly operationId?: string; readonly author?: GitIdentity }
export interface AddUpstreamOptions extends UpstreamWrite {
  readonly from: string;
  /** The log the address has to serve. */
  readonly log?: string;
  readonly as?: string;
  readonly commit?: string;
  readonly inherit?: 'all' | readonly string[];
  readonly omit?: readonly string[];
  readonly update?: 'auto' | 'ask';
  readonly create?: { readonly name?: string; readonly title?: string; readonly configuration?: Record<string, unknown> };
}
export interface AddedUpstream extends UpstreamWritten {
  readonly upstream: UpstreamView & { readonly files: number; readonly offers?: readonly string[]; readonly withheld?: readonly string[] };
}
export interface RemoveUpstreamOptions extends UpstreamWrite { readonly name: string }
export interface UpdateUpstreamsOptions extends UpstreamWrite {
  readonly name?: string; readonly auto?: boolean; readonly commit?: string; readonly from?: string; readonly allowRewind?: boolean; readonly acceptRules?: boolean;
  readonly check?: boolean;
}
export type StartOnUpstreamOptions = Pick<AddUpstreamOptions, 'from' | 'log' | 'commit' | 'operationId' | 'author'> & { readonly name?: string; readonly title?: string; readonly config?: string };
export type PinnedEntry = Pick<UpstreamEntry, 'from' | 'log' | 'pin' | 'tree'>;
