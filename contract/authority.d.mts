import type { HomeSetup } from './home-setup.mjs';
/** Base64 characters of asset bytes one publication request carries. */
export declare const PUBLICATION_PAGE_BASE64: number;
export interface AuthorityRecord { readonly record: string }
export interface PublicCasNodePayload { readonly hash: string; readonly bytes: string }

export interface HostAppConfig {
  readonly executionProfile?: string;
  readonly publisherKeys?: readonly string[];
  /** Explicit API/tool declarations; not database schema or grants. */
  readonly tools?: Readonly<Record<string, unknown>>;
}

export interface HostApplication {
  readonly homeSetup?: HomeSetup;
  readonly initializationProof?: AuthorityRecord | null;
  readonly selection: { readonly id: string };
  readonly configuration: HostAppConfig | null;
  /** Canonical Chronolog v2 LogGenesis record, or null before initialization. */
  readonly genesis: AuthorityRecord | null;
  /** Latest blind-host materialized public-control stateRoot, or null before initialization. */
  readonly stateRoot: string | null;
  readonly historyDigest: string | null;
  readonly currentEpoch: number;
  readonly closedThroughMs: string | null;
  /** The host's ML-DSA-65 attestation public key (hex) pinned in `$admission.admission.hostKey`. */
  readonly hostAttestationKey: string | null;
  /** Owner principals pinned in genesis: account ids and `email:h1:<hex>` salted digests (never plaintext). */
  readonly admissionAccounts: readonly string[];
  /** Service-origin prefix of this page's invite links: `<inviteBase><inviteId>#invite=<id>.<secret>`. */
  readonly inviteBase: string;
  /** Before genesis, when the owner account requires paranoid mode for new pages (`openPageGenesis` applies it). */
  readonly paranoidRequired?: boolean;
  /** Seeded v1 file manifest on browser-first pages prior to the first signed `$publications` op. */
  readonly seededVersion?: {
    readonly version: number;
    readonly entry: string;
    readonly files: readonly { readonly path: string; readonly hash: string; readonly size: number; readonly type: string }[];
    /** The bootstrap publication's signed `chronolog-tree/v1` of the files. */
    readonly treeRoot?: string;
  } | null;
  /**
   * With `application({ bootstrap: true })` after genesis: every stored control record, for a
   * one-request start, and the latest member-sealed control `snapshot` when there is one.
   */
  readonly control?: {
    readonly publicOps: readonly AuthorityRecord[];
    /**
     * A member-sealed Chronolog control bundle (`session.importControlSnapshot`) covering
     * `opCount` control ops. Untrusted host data: the device independently replays the covered original operations.
     */
    readonly snapshot?: { readonly bundle: AuthorityRecord; readonly opCount: number };
    readonly casNodes: readonly PublicCasNodePayload[];
    readonly checkpoints: readonly AuthorityRecord[];
    /** Host control revision these records were read at. */
    readonly revision: string;
  };
}

export interface HostEnrollment extends HostApplication { readonly attestation: AuthorityRecord }
export interface InviteRedemption { readonly inviteId: string; readonly secret: string }
export interface HostAdmissions {
  /** Fresh signed host attestations (`signHostAttestationV2`) for keys not yet `$admission` members. */
  readonly pending: readonly AuthorityRecord[];
  /** Host admissions revision this reply was read at. */
  readonly revision: string;
}
export interface AuthorityRequestOptions { readonly signal?: AbortSignal }

export interface HostJoinRequestEntry {
  readonly publicKey: string;
  readonly wrapKey: string;
  readonly label: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  readonly request: AuthorityRecord;
}

export interface HostNotaryCheckpointResponse {
  readonly checkpoint: AuthorityRecord;
  readonly closedThroughMs: string;
  readonly includedCount: number;
}

export interface AuthorityClient {
  application(options?: AuthorityRequestOptions): Promise<HostApplication>;
  prepare(configuration: HostAppConfig): Promise<HostApplication>;
  enroll(proof: AuthorityRecord, invite?: InviteRedemption): Promise<HostEnrollment>;
  enrollAgent(): Promise<HostEnrollment>;
  initialize(input: { readonly genesis: AuthorityRecord; readonly casNodes?: readonly PublicCasNodePayload[]; readonly publicOps?: readonly AuthorityRecord[]; readonly initializationProof?: AuthorityRecord }): Promise<HostApplication>;
  submitJoinRequest?(request: AuthorityRecord, options?: AuthorityRequestOptions): Promise<{ readonly accepted: boolean; readonly count: number }>;
  joinRequests?(options?: AuthorityRequestOptions): Promise<{ readonly requests: readonly HostJoinRequestEntry[] }>;
  admissions(options?: AuthorityRequestOptions): Promise<HostAdmissions>;
  publication(id?: string, options?: { readonly branch?: string }): Promise<{ readonly opId: string; readonly branch?: string; readonly revision: number; readonly version: number; readonly release: unknown; readonly finalized: boolean } | null>;
  /** Publishes a release; assets beyond one request are staged in pages first (action `stage`). */
  publish(op: AuthorityRecord, assets: readonly { readonly hash: string; readonly bytes: string }[]): Promise<unknown>;
  /**
   * On-log `$admission` group rules as the host mirrors them; for administrators also `refreshes`
   * (newer host attestations for members whose verified groups changed, to submit as `$admission`
   * `refreshAttestation`) and pending signed org departures.
   */
  groups?(options?: AuthorityRequestOptions): Promise<{ readonly rules: readonly unknown[]; readonly refreshes: readonly unknown[]; readonly departures: readonly unknown[] }>;
  ackDeparture?(publicKey: string, options?: AuthorityRequestOptions): Promise<{ readonly cleared: boolean }>;
  notarizeFrontier?(options?: AuthorityRequestOptions): Promise<HostNotaryCheckpointResponse>;
}

export declare function authorityRecord(bytes: Uint8Array): AuthorityRecord;
export declare function authorityRecordBytes(value: unknown, limit?: number): Uint8Array;
export declare function createAuthorityClient(request: (path: string, options?: { method?: string; body?: unknown; signal?: AbortSignal }) => Promise<any>, options?: { readonly applicationId?: string }): AuthorityClient;
