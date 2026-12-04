/** Bind the page host's reserved publication routes, preserving the selected module and other configuration. */
export declare function pagePublicationBinding(binding?: { readonly module: string; readonly [key: string]: unknown }): {
  readonly module: string; readonly [key: string]: unknown;
};
/** The media type a publication serves `path` with. */
export declare function publicationType(path: string): string;
/** SHA-256 of `bytes` as lowercase hex: a publication file's `hash`. */
export declare function publicationFileHash(bytes: Uint8Array): Promise<string>;
export type PublicationFile = { readonly path: string; readonly hash: string; readonly size: number; readonly type: string };
/** A release's files: `hash` is the SHA-256 of the bytes; `treeRoot` the chronolog-tree/v1 of their CAS blobs. */
export declare function preparePublication(entries: readonly { readonly path: string; readonly bytes: Uint8Array; readonly type?: string }[]): Promise<{
  readonly files: PublicationFile[];
  readonly assets: { readonly hash: string; readonly bytes: string }[];
  readonly tree: { readonly bytes: Uint8Array; readonly links: readonly string[] };
  readonly blobs: Uint8Array[];
  readonly treeRoot: string;
}>;

/** Sign a host-seeded version on-log as a release with the treeRoot the host kept for it. */
export declare function publishSeededRelease(
  session: { publishRelease(options: Record<string, unknown>): Promise<{ materialized(): Promise<{ outcome: string; rejectionCode?: string | null }> }> },
  seeded: { readonly version?: number; readonly entry?: string; readonly files: readonly PublicationFile[]; readonly treeRoot?: string },
  options?: { readonly operationId?: string },
): Promise<{ materialized(): Promise<{ outcome: string; rejectionCode?: string | null }> }>;
