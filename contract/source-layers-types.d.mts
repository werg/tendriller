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
export interface Composed { readonly files: SourceFiles; readonly manifest: UpstreamManifest | null; readonly layers: readonly ComposedLayer[] }
export interface MergeConflict { readonly path: string; readonly kind: 'content' | 'binary' | 'deleted-upstream'; readonly hunks?: number }
export type LoadLayer = (entry: UpstreamEntry) => SourceFiles | Promise<SourceFiles>;
