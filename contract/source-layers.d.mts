/** One file of a source tree. */
export interface SourceFile { readonly mode: string; readonly bytes: Uint8Array }
export type SourceFiles = Map<string, SourceFile>;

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
  readonly update: 'auto' | 'ask';
  /** Authority fields taken from its tendril.json. */
  readonly inherit: readonly string[];
  /** Files of it this page leaves out. */
  readonly omit: readonly string[];
}
export interface ComposedLayer extends UpstreamEntry {
  readonly files: number;
  /** Paths an upstream may not supply. */
  readonly withheld: readonly string[];
  /** Authority fields it has and this page does not take. */
  readonly offers: readonly string[];
}
export interface Composed { readonly files: SourceFiles; readonly manifest: any; readonly layers: readonly ComposedLayer[] }
export interface MergeConflict { readonly path: string; readonly kind: 'content' | 'binary' | 'deleted-upstream'; readonly hunks?: number }
export type LoadLayer = (entry: UpstreamEntry) => SourceFiles | Promise<SourceFiles>;

export declare const UPSTREAM_DIR: 'upstreams';
export declare const UPSTREAM_LIMITS: Readonly<Record<'entries' | 'total' | 'depth' | 'files' | 'bytes' | 'nodes' | 'commitBytes' | 'omit', number>>;
export declare const INHERITABLE_FIELDS: readonly string[];
export declare const sameBytes: (a: Uint8Array | null | undefined, b: Uint8Array | null | undefined) => boolean;
export declare function parseManifest(bytes: Uint8Array, what?: string): any;
export declare function normalizeUpstreamAddress(raw: unknown): string;
export declare function upstreamLayers(manifest: unknown): UpstreamEntry[];
export declare function withheldUpstreamPath(path: string): boolean;
export declare function layersUnder(manifest: unknown, load: LoadLayer): Promise<{ readonly files: SourceFiles; readonly fields: Record<string, unknown>; readonly mounts: any; readonly layers: readonly ComposedLayer[] }>;
export declare function composeLayers(own: SourceFiles, load: LoadLayer, options?: { readonly allowConflicts?: boolean }): Promise<Composed>;
export declare function resolveLibraryExport(files: SourceFiles, mount: string, name: string, subpath: string): string;
export declare function mergeText(base: string, ours: string, theirs: string, labels?: { readonly oursLabel?: string; readonly baseLabel?: string; readonly theirsLabel?: string }): { readonly text: string; readonly conflicts: number };
export declare function hasConflictMarkers(bytes: Uint8Array): boolean;
export declare function planLayerUpdate(options: { readonly own: SourceFiles; readonly before: SourceFiles; readonly after: SourceFiles; readonly labels?: Record<string, string> }): {
  readonly patch: Record<string, Uint8Array | null>; readonly merged: string[]; readonly dropped: string[]; readonly shadowed: string[]; readonly conflicts: MergeConflict[] };
export declare function changedRules(before: Pick<Composed, 'files' | 'manifest'>, after: Pick<Composed, 'files' | 'manifest'>): { readonly fields: string[]; readonly files: string[]; readonly changed: boolean };
