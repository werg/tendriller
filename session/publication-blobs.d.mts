export interface PublicationFileDescriptor {
  readonly path: string;
  readonly hash: string;
  readonly size: number;
  readonly type: string;
}

/** A release record: files named by SHA-256, `treeRoot` naming their CAS blobs. */
export interface PublicationReleaseLike {
  readonly opId?: string;
  readonly files: readonly PublicationFileDescriptor[];
  readonly treeRoot?: string;
}

/** The host's CAS mirror (`createCasMirrorClient` from `@chronolog/peer-session/mirror`). */
export interface PublicationTreeMirror {
  fetchNode(hash: string): Promise<{ readonly hash: string; readonly bytes: Uint8Array } | null>;
}

export interface BlobCapableSession {
  readonly content?: {
    put?(bytes: Uint8Array, options?: {
      readonly visibility?: 'public' | 'private';
      readonly mediaType?: string;
      readonly deduplicate?: boolean;
      readonly signal?: AbortSignal;
    }): Promise<{ readonly hash?: string; readonly id?: string; readonly bytes: number }>;
    get?(target: string | Record<string, unknown>, options?: {
      readonly expectedBytes?: number;
      readonly maxBytes?: number;
      readonly localOnly?: boolean;
      readonly cache?: boolean;
      readonly signal?: AbortSignal;
    }): Promise<Uint8Array | null>;
    pin?(target: string | Record<string, unknown>): Promise<void>;
    pruneCache?(options: { readonly maxBytes: number }): Promise<{ readonly evictedCount: number; readonly evictedBytes: number }>;
  };
  /** The page log's CAS (`LogApplicationSession.cas`): where a release's tree node is read. */
  readonly cas?: { get(hash: string, partition?: 'public' | 'private'): Promise<{ readonly bytes: Uint8Array } | null> };
  /** One captured view of the page log, released after each scan. */
  readView?(): Promise<{ readonly topics: readonly string[]; topic(name: string): unknown; release(): void | Promise<void> }>;
  onChange?(listener: (change: { readonly changedTopics?: readonly string[] }) => void): () => void;
  readonly status?: { readonly online?: boolean };
  onStatus?(listener: (status: { readonly online?: boolean }) => void): () => void;
}

export interface RetainPublicationBlobsResult {
  readonly supported: boolean;
  readonly retained: number;
  readonly skipped: number;
}

export interface RecoverPublicationAssetOptions {
  readonly fetchHost?: (file: PublicationFileDescriptor, options: { readonly signal?: AbortSignal }) => Promise<Response | Uint8Array | ArrayBuffer | string | null | undefined>;
  readonly cache?: boolean;
  readonly seedFromHost?: boolean;
  readonly signal?: AbortSignal;
  /** The file's CAS blob ref (from the release treeRoot): without it, no peer recovery. */
  readonly blob?: string;
}

export interface RecoveredPublicationAsset {
  readonly source: 'host' | 'peer';
  readonly bytes: Uint8Array;
}

export interface RecoveredPublicationFile extends PublicationFileDescriptor {
  readonly source: 'host' | 'peer';
  readonly bytes: Uint8Array;
}

export interface RecoverPublicationResult {
  readonly complete: boolean;
  readonly assets: ReadonlyMap<string, Uint8Array>;
  readonly files: readonly RecoveredPublicationFile[];
  readonly missing: readonly PublicationFileDescriptor[];
  readonly fromHost: number;
  readonly fromPeers: number;
}

export function retainPublicationBlobs(
  session: BlobCapableSession | null | undefined,
  assets: readonly { readonly hash: string; readonly bytes: Uint8Array | ArrayBuffer | string; readonly type?: string }[],
  options?: { readonly pin?: boolean; readonly signal?: AbortSignal },
): Promise<RetainPublicationBlobsResult>;

export function recoverPublicationAsset(
  session: BlobCapableSession | null | undefined,
  file: PublicationFileDescriptor,
  options?: RecoverPublicationAssetOptions,
): Promise<RecoveredPublicationAsset | null>;

export function recoverPublication(
  session: BlobCapableSession | null | undefined,
  release: PublicationReleaseLike,
  options?: Omit<RecoverPublicationAssetOptions, 'blob'> & { readonly mirror?: PublicationTreeMirror },
): Promise<RecoverPublicationResult>;

/** Each path's CAS blob ref in a release, from its treeRoot (local CAS, else `mirror`); empty when unknown. */
export function releaseBlobRefs(
  session: BlobCapableSession | null | undefined,
  release: PublicationReleaseLike,
  options?: { readonly mirror?: PublicationTreeMirror },
): Promise<Map<string, string>>;

export function attachAgentContentPinner(
  session: BlobCapableSession | null | undefined,
  options?: { readonly maxBytes?: number; readonly maxRefsPerScan?: number; readonly signal?: AbortSignal },
): Readonly<{ scanNow(): Promise<{ readonly pinned: number; readonly unpinned: number }>; close(): void }>;
