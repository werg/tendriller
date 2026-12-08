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

export declare const RELEASE_UPLOAD_BYTES: number;
export declare function releaseFileRecord(files: readonly PublicationFile[] | Record<string, { hash: string; size: number; type: string }> | null | undefined): Record<string, { hash: string; size: number; type: string }>;
/** The page's host route: `'/log/assets'`, `'/log/page'`, `'/log/bootstrap-release'` with `{ method, body }`, answering parsed JSON. */
export type PageHostRequest = (path: string, init?: { readonly method?: string; readonly body?: unknown }) => Promise<any>;
export declare function uploadReleaseAssets(request: PageHostRequest, files: readonly PublicationFile[], assets: readonly { readonly hash: string; readonly bytes: string }[]): Promise<number>;
export declare function publishPageRelease(input: {
  readonly request: PageHostRequest;
  readonly session?: { publishRelease(release: { branch: string; treeRoot: string; entry: string; files: Record<string, { hash: string; size: number; type: string }> }): unknown } | null;
  readonly files: readonly PublicationFile[];
  readonly assets: readonly { readonly hash: string; readonly bytes: string }[];
  readonly treeRoot: string;
  readonly entry?: string;
  readonly branch?: string;
}): Promise<{ branch: string; treeRoot: string; uploaded: number; version?: number; bootstrap?: true }>;
/** Sign a host-seeded version on-log as a release with the treeRoot the host kept for it. */
export declare function publishSeededRelease(
  session: { publishRelease(options: Record<string, unknown>): Promise<{ materialized(): Promise<{ outcome: string; rejectionCode?: string | null }> }> },
  seeded: { readonly version?: number; readonly entry?: string; readonly files: readonly PublicationFile[]; readonly treeRoot?: string },
  options?: { readonly operationId?: string },
): Promise<{ materialized(): Promise<{ outcome: string; rejectionCode?: string | null }> }>;

export interface LogBranchPolicy {
  readonly kind?: 'personal';
  readonly owner?: { readonly accountId?: string; readonly publicKey?: string };
  readonly read: { readonly mode: 'all' | 'members' | 'restricted'; readonly accounts?: readonly string[]; readonly keys?: readonly string[]; readonly links?: readonly string[]; readonly groups?: readonly string[]; readonly hidden?: boolean };
}
export declare function logBranchPolicy(policy: Record<string, unknown> | null): LogBranchPolicy | null;
export declare function readLogBranches(app: unknown): { defaultBranch: string; branches: { name: string; treeRoot?: string; policy: LogBranchPolicy }[]; routes: Record<string, string> };
/** A release a page log branch held: `revision` counts its releases, oldest first. */
export interface LogReleaseHistoryEntry {
  readonly revision: number;
  readonly treeRoot: string;
  readonly entry: string;
  readonly files: Readonly<Record<string, { readonly hash: string; readonly size: number; readonly type: string }>>;
  readonly author: string;
}
export declare function logReleaseHistory(app: unknown, branch?: string): LogReleaseHistoryEntry[];
export declare function branchExtensions(app: unknown): { readonly methods: Record<string, (...args: any[]) => unknown>; readonly access: Record<string, 'read' | 'write'> };
