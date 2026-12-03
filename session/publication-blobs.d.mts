export interface PublicationFileDescriptor {
  readonly path: string;
  readonly hash: string;
  readonly size: number;
  readonly type: string;
}

/** A `$publications` release record: files named by SHA-256, `treeRoot` naming their CAS blobs. */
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
  topic?(name: string): unknown;
  readCasPayload?(hash: string, partition?: 'public' | 'private' | 'any'): Promise<{ readonly payload: Uint8Array } | null>;
  readEvents?(options?: { readonly limit?: number }): Promise<{ readonly events?: readonly { readonly payload: unknown }[] }>;
  onChange?(listener: () => void): () => void;
  onPeerLink?(listener: (event: { readonly type: string }) => void): () => void;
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

/** Where a workspace keeps the files it published without a live session, by SHA-256. */
export interface ReleaseBlobSpool {
  read(sha256: string): Promise<Uint8Array | null>;
  remove?(sha256: string): Promise<void>;
}

/**
 * Keep every release `$publications` retains (each branch's current and history) recoverable
 * from this peer: its files as pinned public CAS blobs and its `treeRoot` tree node in the local
 * CAS. Bytes come from local content, else `spool`; a release is retained only when they rebuild
 * its signed `treeRoot`.
 */
export function attachReleaseRetainer(
  session: BlobCapableSession | null | undefined,
  options?: { readonly spool?: ReleaseBlobSpool; readonly mirror?: { fetchNode(hash: string): Promise<{ hash: string; bytes: Uint8Array } | null> }; readonly signal?: AbortSignal; readonly fileTimeoutMs?: number },
): Readonly<{ retainNow(): Promise<{ readonly retained: number; readonly pending: number }>; close(): void }>;
