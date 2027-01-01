import type { GitIdentity } from '@chronolog/peer-session';
import type { BuiltinRuntime } from '@chronolog/peer-session/log-service';

/** One file of a source tree. */
export interface SourceFile { readonly mode: string; readonly bytes: Uint8Array }
export type SourceFiles = Map<string, SourceFile>;

/** A parsed `tendril.json` (or `package.json`) of an upstream: untrusted, so each field is checked where it is read. */
export type UpstreamManifest = Record<string, unknown>;

/** An entry of `tendril.json`'s `upstream` list: a public page this one builds on, at one commit. */
export interface UpstreamEntry {
  /** The page's address: a hint, the log is the identity. */
  readonly from: string;
  readonly log: string;
  /** The Git commit, and its tree's `cas:sha256-<hex>`. */
  readonly pin: string;
  readonly tree: string;
  /** Imported by this name. Without it the page's files lie under this page's own. */
  readonly as?: string;
  /** The branch of the upstream to follow, where it is not its default one. */
  readonly branch?: string;
  readonly update: 'auto' | 'ask';
  /** Authority fields taken from its tendril.json. */
  readonly inherit: readonly string[];
  /** Files of it this page leaves out. */
  readonly omit: readonly string[];
}
/** A template as an older tendril.json names it (`templateUpstream` in source-layers.ts). */
export interface TemplateUpstream {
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
}
export interface ComposedLayer extends UpstreamEntry {
  readonly files: number;
  /** Paths an upstream may not supply. */
  readonly withheld: readonly string[];
  /** Authority fields it has and this page does not take. */
  readonly offers: readonly string[];
}
export interface Composed { readonly files: SourceFiles; readonly manifest: UpstreamManifest | null; readonly layers: readonly ComposedLayer[] }
export interface MergeConflict { readonly path: string; readonly kind: 'content' | 'binary' | 'deleted-upstream'; readonly hunks?: number }
export type LoadLayer = (entry: UpstreamEntry) => SourceFiles | Promise<SourceFiles>;

/** How the operations reach other pages, and run the `source` program of their logs. */
export interface UpstreamContext {
  /** Default: `fetch`. */
  readonly fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly builtins?: BuiltinRuntime;
  readonly signal?: AbortSignal;
  readonly openUpstream?: typeof import('./source-upstreams.ts').openUpstream;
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
  readonly name: string; readonly from: string; readonly log: string; readonly pin: string; readonly tree: string; readonly as?: string; readonly branch?: string; readonly update: 'auto' | 'ask';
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
  /** Said where the manifest names its upstream in the older form, which an update turns into a list. */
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
  /** The older manifest named the upstream as a template; the commit lists it. */
  readonly adopted?: true;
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
/** `left`: files of the page's own that covered some of a removed library's. */
export interface RemovedUpstream extends UpstreamWritten { readonly removed: Pick<UpstreamView, 'name' | 'from'> & Partial<UpstreamView>; readonly left?: readonly string[] }
export interface RemoveUpstreamOptions extends UpstreamWrite { readonly name: string }
export interface UpdateUpstreamsOptions extends UpstreamWrite {
  readonly name?: string; readonly auto?: boolean; readonly commit?: string; readonly from?: string; readonly allowRewind?: boolean; readonly acceptRules?: boolean;
  readonly check?: boolean;
}
export type StartOnUpstreamOptions = Pick<AddUpstreamOptions, 'from' | 'log' | 'commit' | 'operationId' | 'author'> & { readonly name?: string; readonly title?: string; readonly config?: string };
export type PinnedEntry = Pick<UpstreamEntry, 'from' | 'log' | 'pin' | 'tree'>;
