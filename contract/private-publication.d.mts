export declare const PRIVATE_BUNDLE_FORMAT = 'tendriller-enc-bundle/v1';
export declare const PRIVATE_RELEASE_FORMAT = 'tendriller-encrypted-release/v1';
export declare const PRIVATE_PUBLICATIONS_FORMAT = 'tendriller-private-publications/v1';
export declare const DEFAULT_INLINE_BLOB_LIMIT: number;
export declare const MIN_PADDING_BUCKET: number;

export interface EncryptedBundleFileMeta {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly type: string;
}

export interface EncryptedBlobMeta {
  readonly cipherHash: string;
  readonly cipherSize: number;
  readonly plainHash: string;
  readonly plainSize: number;
  readonly type: string;
  readonly nonce: string;
  readonly epoch: number;
  readonly group: string;
}

export interface EncryptedRelease {
  readonly format: 'tendriller-encrypted-release/v1';
  readonly entry: string;
  readonly css?: readonly string[];
  readonly params?: Readonly<Record<string, unknown>>;
  readonly bundle: {
    readonly cipherHash: string;
    readonly cipherSize: number;
    readonly plainRootHash: string;
    readonly nonce: string;
    readonly epoch: number;
    readonly group: string;
  };
  readonly files: readonly EncryptedBundleFileMeta[];
  readonly blobs?: Readonly<Record<string, EncryptedBlobMeta>>;
  readonly commitSha?: string;
  readonly message?: string;
}

export declare function sha256Hex(bytes: Uint8Array | ArrayBuffer): Promise<string>;
export declare function paddedBucketSize(size: number, minBucket?: number): number;

export declare function packEncryptedBundle(
  entries: readonly { readonly path: string; readonly bytes: Uint8Array | ArrayBuffer; readonly type?: string }[],
  options?: { readonly minBucket?: number },
): Promise<{
  readonly bytes: Uint8Array;
  readonly plainRootHash: string;
  readonly files: readonly EncryptedBundleFileMeta[];
}>;

export declare function unpackEncryptedBundle(
  bytes: Uint8Array | ArrayBuffer,
  options?: { readonly expectedRootHash?: string },
): Promise<{
  readonly plainRootHash: string;
  readonly files: Map<string, { readonly bytes: Uint8Array; readonly type: string; readonly sha256: string }>;
}>;

export declare function encryptPrivateBlob(options: {
  readonly bytes: Uint8Array | ArrayBuffer;
  readonly epochKey: Uint8Array;
  readonly logId: string;
  readonly group?: string;
  readonly epoch?: number;
  readonly plainHash?: string;
  readonly nonce?: Uint8Array | string;
  readonly padBucket?: number;
}): Promise<{
  readonly ciphertext: Uint8Array;
  readonly cipherHash: string;
  readonly cipherSize: number;
  readonly plainHash: string;
  readonly plainSize: number;
  readonly nonce: string;
  readonly epoch: number;
  readonly group: string;
}>;

export declare function decryptPrivateBlob(options: {
  readonly ciphertext: Uint8Array | ArrayBuffer;
  readonly epochKey: Uint8Array;
  readonly logId: string;
  readonly group?: string;
  readonly epoch?: number;
  readonly plainHash?: string;
  readonly cipherHash?: string;
  readonly nonce: Uint8Array | string;
  readonly padded?: boolean;
}): Promise<Uint8Array>;

/** Verified plaintext of one external release asset (ciphertext hash, AEAD, plaintext hash and size). */
export declare function openPrivateBlob(options: {
  readonly ciphertext: Uint8Array | ArrayBuffer;
  readonly epochKey: Uint8Array;
  readonly logId: string;
  readonly meta: EncryptedBlobMeta;
}): Promise<Uint8Array>;

export declare function prepareEncryptedRelease(options: {
  readonly files: readonly { readonly path: string; readonly bytes: Uint8Array | ArrayBuffer; readonly type?: string }[];
  readonly externalBlobs?: readonly { readonly path: string; readonly bytes: Uint8Array | ArrayBuffer; readonly type?: string }[];
  readonly entry?: string;
  readonly css?: readonly string[];
  readonly params?: Readonly<Record<string, unknown>>;
  readonly logId: string;
  readonly group?: string;
  readonly epoch?: number;
  readonly epochKey: Uint8Array;
  readonly commitSha?: string;
  readonly message?: string;
  readonly inlineLimit?: number;
  readonly minBucket?: number;
}): Promise<{
  readonly release: EncryptedRelease;
  readonly uploads: readonly { readonly cipherHash: string; readonly bytes: Uint8Array }[];
  readonly plainRootHash: string;
}>;

export declare function openEncryptedRelease(options: {
  readonly release: EncryptedRelease;
  readonly fetchBlob: (cipherHash: string) => Promise<Uint8Array | null>;
  readonly logId: string;
  readonly epochKey: Uint8Array;
}): Promise<{
  readonly plainRootHash: string;
  readonly entry: string;
  readonly css: readonly string[];
  readonly params: Readonly<Record<string, unknown>>;
  readonly files: Map<string, { readonly bytes: Uint8Array; readonly type: string; readonly sha256: string }>;
  readonly blobs: Readonly<Record<string, EncryptedBlobMeta>>;
  readonly readBlob: (path: string) => Promise<{ readonly bytes: Uint8Array; readonly type: string; readonly sha256: string } | null>;
}>;

export declare function resolveEncryptedBranch(options: {
  readonly publicationsByGroup: Readonly<Record<string, unknown>>;
  readonly selfPublicKey?: string;
  readonly fragmentBranch?: string | null;
}): {
  readonly group: string;
  readonly branch: string;
  readonly isDefaultGroup: boolean;
  readonly isDefaultBranch: boolean;
  readonly record: { readonly opId: string; readonly revision: number; readonly author: string; readonly authorTimestampMs?: number; readonly release: EncryptedRelease };
  readonly available: readonly { readonly group: string; readonly branch: string }[];
} | null;
