// The types of session/publication-blobs.mjs, which exports each of them under the same name.
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { CasMirrorClient } from '@chronolog/peer-session/mirror';
import type { PublicationFile } from './publication.mjs';

/** One file of a release, named by the SHA-256 of its bytes. */
export type PublicationFileDescriptor = PublicationFile;

/** A release record: files named by SHA-256, `treeRoot` naming their CAS blobs. */
export interface PublicationReleaseLike {
  readonly opId?: string;
  readonly files: readonly PublicationFileDescriptor[];
  readonly treeRoot?: string;
}

/** The host's CAS mirror (`createCasMirrorClient` from `@chronolog/peer-session/mirror`). */
export type PublicationTreeMirror = Pick<CasMirrorClient, 'fetchNode'>;

type Content = LogApplicationSession['content'];
type ContentStore = Awaited<ReturnType<Content['store']>>;

/** What retention and recovery use of a page log's session: whichever of its parts it has. */
export interface BlobCapableSession {
  readonly content?: Partial<Pick<Content, 'put' | 'get' | 'pin' | 'unpin'> & { readonly store: Pick<ContentStore, 'pruneCache'> | (() => Promise<Pick<ContentStore, 'pruneCache'>>) }>;
  /** The page log's CAS (`LogApplicationSession.cas`): where a release's tree node is read. */
  readonly cas?: { get(hash: string, partition?: 'public'): Promise<{ readonly bytes: Uint8Array } | null> };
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

export type RecoveredPublicationFile = PublicationFileDescriptor & RecoveredPublicationAsset;

export interface RecoverPublicationResult {
  readonly complete: boolean;
  readonly assets: ReadonlyMap<string, Uint8Array>;
  readonly files: readonly RecoveredPublicationFile[];
  readonly missing: readonly PublicationFileDescriptor[];
  readonly fromHost: number;
  readonly fromPeers: number;
}

/** A content reference held in a topic's state: private authored content, or a public blob. */
export type PinnableContentRef = Parameters<Content['pin']>[0];
