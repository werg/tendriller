import type { CasMirrorClient } from '@chronolog/peer-session/mirror';
import type { SignedClaim } from '@chronolog/peer-session/kernel';

interface ReleaseProvenanceOptions {
  readonly derivation?: string;
  readonly runtime?: string;
  readonly signer?: { readonly publicKey: string; readonly privateKey: import('@chronolog/authority').SigningPrivateKey };
}

export declare const PRIVATE_RELEASE_META: 'tendril-release.json';
export declare const PRIVATE_RELEASE_META_FORMAT: 'tendriller-private-release/v1';
export declare const EAGER_FILE_BYTES: number;

/** A Chronolog private content reference (`content.put(..., { visibility: 'private', group })`). */
export interface PrivateContentReference {
  readonly profile: 'authored-content-v1';
  readonly applicationId: string;
  readonly id: string;
  readonly epoch: number;
  readonly bytes: number;
  readonly mediaType: string;
  readonly group?: string;
}

export interface PrivateReleaseFile {
  readonly path: string;
  /** SHA-256 of the plaintext bytes. */
  readonly hash: string;
  readonly size: number;
  readonly type: string;
  readonly content: PrivateContentReference;
}

/** A `chronolog.publications.<group>` release record. */
export interface PrivateRelease {
  readonly revision?: number;
  readonly branch?: string;
  readonly opId?: string;
  readonly author?: string;
  readonly timestampMs?: number;
  readonly entry: string;
  readonly files: readonly PrivateReleaseFile[];
  readonly treeRoot: string;
  readonly derivation?: string;
  readonly claim?: SignedClaim<'publication'>;
}

export interface PrivateReleaseInputFile {
  readonly path: string;
  readonly bytes: Uint8Array | ArrayBuffer;
  readonly type?: string;
}

export declare function sha256Hex(bytes: Uint8Array | ArrayBuffer): Promise<string>;
export declare function privateReleaseTreeRoot(files: readonly PrivateReleaseFile[]): Promise<string>;
export declare function privateReleaseRoots(release: { readonly files?: readonly PrivateReleaseFile[] } | null | undefined): string[];

export declare function preparePrivateRelease(session: unknown, options: ReleaseProvenanceOptions & {
  readonly files: readonly PrivateReleaseInputFile[];
  readonly entry: string;
  readonly css?: readonly string[];
  readonly params?: Readonly<Record<string, unknown>>;
  readonly group?: string;
  readonly branch?: string;
  readonly retainKey?: string | null;
  readonly expectedRevision?: number;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly input: { readonly action: 'publish'; readonly branch?: string; readonly entry: string; readonly files: readonly PrivateReleaseFile[]; readonly treeRoot: string; readonly expectedRevision?: number; readonly derivation?: string; readonly claim?: SignedClaim<'publication'> };
  readonly retain: { readonly key: string; readonly roots: readonly string[] };
}>;

export declare function privateReleaseNodes(session: unknown, roots: readonly string[]): Promise<Array<{ hash: string; bytes: Uint8Array }>>;
export declare function uploadPrivateReleaseNodes(
  mirror: Pick<CasMirrorClient, 'pushSubgraph'>,
  nodes: readonly { readonly hash: string; readonly bytes: Uint8Array }[],
  options?: { readonly maxBatchBytes?: number; readonly maxBatchNodes?: number },
): Promise<void>;

export interface PublishedPrivateRelease {
  readonly opId: string;
  readonly retainOpId: string | null;
  readonly revision: number;
  readonly treeRoot: string;
  readonly retainKey: string;
  readonly roots: readonly string[];
  readonly group: string;
  readonly branch: string;
}

export declare function publishPrivateRelease(session: unknown, options: ReleaseProvenanceOptions & {
  readonly files: readonly PrivateReleaseInputFile[];
  readonly entry: string;
  readonly css?: readonly string[];
  readonly params?: Readonly<Record<string, unknown>>;
  readonly group?: string;
  readonly branch?: string;
  readonly mirror?: Pick<CasMirrorClient, 'pushSubgraph'>;
  readonly operationId?: string;
  /** Retain this opaque key with an exact first-publication intent for deterministic retries. */
  readonly retainKey?: string;
}): Promise<PublishedPrivateRelease>;

export declare function republishPrivateReleases(session: unknown, options?: {
  readonly group?: string;
  readonly mirror?: Pick<CasMirrorClient, 'pushSubgraph'>;
}): Promise<PublishedPrivateRelease[]>;

export interface OpenedPrivateRelease {
  readonly treeRoot: string;
  readonly group: string;
  readonly entry: string;
  readonly css: readonly string[];
  readonly params: Readonly<Record<string, unknown>>;
  readonly retainKey: string | null;
  readonly files: ReadonlyMap<string, { readonly bytes: Uint8Array; readonly type: string; readonly sha256: string }>;
  readonly lazy: readonly { readonly path: string; readonly size: number; readonly type: string }[];
  readFile(path: string): Promise<{ readonly bytes: Uint8Array; readonly type: string; readonly sha256: string } | null>;
}

export declare function openPrivateRelease(session: unknown, release: PrivateRelease, options?: { readonly signal?: AbortSignal; readonly eagerBytes?: number }): Promise<OpenedPrivateRelease>;

export interface ResolvedEncryptedBranch {
  readonly group: string;
  readonly branch: string;
  readonly isDefaultGroup: boolean;
  readonly isDefaultBranch: boolean;
  readonly record: PrivateRelease;
  readonly routes: Readonly<Record<string, string>>;
  readonly available: readonly { readonly group: string; readonly branch: string }[];
}

export declare function resolveEncryptedBranch(options: {
  readonly publicationsByGroup: Readonly<Record<string, unknown>>;
  readonly selfPublicKey?: string;
  readonly fragmentBranch?: string | null;
}): ResolvedEncryptedBranch | null;

export declare function attachPrivateReleaseKeeper(session: unknown, options?: {
  readonly mirror?: Pick<CasMirrorClient, 'pushSubgraph'>;
  readonly signal?: AbortSignal;
  readonly report?: (value: Record<string, unknown>) => void;
}): { keepNow(): Promise<{ pinned: number; unpinned: number; republished: number }>; close(): void };
