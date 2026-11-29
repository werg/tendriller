import type {
  ApplicationSession, ApplicationDevice, SigningIdentity, ApplicationOwnerExtensions,
  LogGenesis, SessionCasNode, CreateLogGenesisOptions,
} from '@chronolog/peer-session';
/** Signed `$admission` history evidence (structurally the Chronolog authority record). */
export interface AdmissionEvidence { readonly kind: string; readonly payload: unknown; readonly data: unknown }
import type { AuthorityClient, AuthorityRecord, HostApplication } from '../contract/authority.mjs';
import type { PeersClient } from '../contract/peers.mjs';

export type BytesStore = ApplicationDevice['store'];
export interface DeviceWrapKey { readonly publicKey: string; readonly privateKey: CryptoKey }
export interface OwnerGrant { readonly reader: boolean; readonly writer: boolean; readonly administrator: boolean; readonly publisher?: boolean }
export declare const DEFAULT_OWNER_GRANT: Required<OwnerGrant>;
/** The on-log `agentGrant` a genesis pins: attested owner agents are admitted as publishing writers. */
export declare const DEFAULT_AGENT_GRANT: Required<OwnerGrant>;

/** Managed signal presets: `writers` (default), `readers` or `open`. */
export type SignalPolicyPreset = 'writers' | 'readers' | 'open';
export declare const SIGNAL_POLICIES: readonly SignalPolicyPreset[];
/** A Chronolog `$admission` signal rule (first match by topic among the rules whose authors hold decides). */
export interface SignalRule {
  readonly topicPattern: string;
  readonly effect: 'allow' | 'deny';
  /** `'*'`, a 64-hex key, a capability (`reader`, `writer`, `agent`, `scope:<name>`, ...), or an array that must all hold. */
  readonly authors: readonly (string | readonly string[])[];
  readonly maxTtlMs: number;
  readonly allowRelay: boolean;
}
/** The fixed role rules of a preset: `agent/*` only from agent members (viewers may ping), then the preset's role. */
export declare function signalRules(preset: SignalPolicyPreset): SignalRule[];
/** The preset a `$admission.signals` rule list equals, or null for a custom or absent rule list. */
export declare function signalPolicyPreset(signals: unknown): SignalPolicyPreset | null;
/**
 * `$admission.snapshotTrust`: whose snapshot bundles a new replica adopts without replaying the
 * ops they cover. `verify` (default) adopts provisionally and verifies by background replay;
 * `administrators` trusts a bundle an administrator sealed (fast cold start; trusts administrators
 * not to forge state, including content attributed to others); `none` never adopts another
 * device's bundle.
 */
export type SnapshotTrustMode = 'verify' | 'administrators' | 'none';
export declare const SNAPSHOT_TRUST_MODES: readonly SnapshotTrustMode[];
/** The mode a `$admission` state holds (`verify` when unset). */
export declare function snapshotTrustOf(admission: unknown): SnapshotTrustMode;
export { deriveHistory, HISTORY_STATES, roundConverged, trackHistory } from './history.mjs';
export type { HistoryState, HistoryTracker } from './history.mjs';
/** On-log email invite binding: `i1:` + HMAC-SHA256(invite secret, normalized email). */
export declare function inviteEmailDigest(secret: Uint8Array, email: string): Promise<string>;

export interface CreatedPageGenesis {
  readonly logId: string;
  readonly genesis: LogGenesis;
  readonly genesisBytes: Uint8Array;
  readonly casNodes: readonly SessionCasNode[];
  readonly epoch0Key?: Uint8Array;
}

export type PageAuthorityConfig =
  | { readonly mode: 'attested' }
  | { readonly mode: 'multisig'; readonly signers?: readonly string[]; readonly threshold?: number }
  | { readonly mode: 'open'; readonly openRead?: boolean; readonly openWrite?: boolean };

type PageGenesisOptions = Pick<CreateLogGenesisOptions,
  'imports' | 'privateImports' | 'packages' | 'bundle' | 'enableMounts' | 'builders' | 'topics' |
  'privateLog' | 'admissionSchedule' | 'seals' | 'keysPolicy' | 'frozenReducers' | 'salt'> & {
  readonly identity: SigningIdentity;
  readonly pqWrapKey?: string;
  readonly subject?: 'device' | 'agent';
  readonly ownerGrant?: OwnerGrant | 'reader' | 'writer' | 'admin';
  readonly authority?: PageAuthorityConfig;
  /** Who may publish presence/live signals (default `writers`); ignored for multisig and custom `$admission`. */
  readonly signalPolicy?: SignalPolicyPreset;
  /** Whose snapshot bundles a new device adopts without replay (default `verify`). */
  readonly snapshotTrust?: SnapshotTrustMode;
};

export declare function createPageGenesis(options: PageGenesisOptions & {
  readonly wrapKey: string;
  readonly hostKey?: string;
  readonly accounts?: readonly string[];
  readonly mode?: 'attested' | 'strict';
  readonly admission?: null;
}): Promise<CreatedPageGenesis>;

export declare function openPageGenesis(options: PageGenesisOptions & {
  readonly store?: BytesStore;
  readonly wrapKey: DeviceWrapKey;
  readonly peers: AuthorityClient;
  readonly applicationId: string;
  readonly create?: boolean;
  readonly signal?: AbortSignal;
}): Promise<CreatedPageGenesis & {
  readonly publicOps: readonly Uint8Array[];
  readonly checkpoints?: readonly AdmissionEvidence[];
  readonly controlRevision?: string;
  /** The host's member-sealed control bundle (`session.importControlSnapshot`), when it has one. */
  readonly controlSnapshot?: Uint8Array;
  /** Control ops `controlSnapshot` covers. */
  readonly controlSnapshotOps?: number;
  readonly created: boolean;
  readonly fromCache?: boolean;
  readonly seededVersion?: HostApplication['seededVersion'];
}>;

export type AdmissionPhase = 'admitted' | 'waiting-admission' | 'waiting-approval' | 'waiting-keys' | 'removed' | 'closed';
export interface AdmissionMember {
  readonly publicKey: string;
  readonly self: boolean;
  readonly reader: boolean;
  readonly writer: boolean;
  readonly administrator: boolean;
  readonly publisher: boolean;
  readonly wrapKey?: string;
  readonly pqWrapKey?: string;
}
export interface AdmissionPending {
  readonly publicKey: string;
  readonly subject: 'device' | 'agent';
  readonly label: string;
  readonly accountId: string;
  readonly inviteId: string | null;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly reason: string | null;
}
/**
 * A device-view notice. Kinds: `new-device`, `pending`, `rejected`, `removed`, `error`,
 * `org-admitted`, `org-offboarded`, and `snapshot-rejected` (a snapshot bundle `publicKey`
 * sealed did not match the page's history and was discarded; carries `label`, `trusted`,
 * `frontier`).
 */
export interface AdmissionNotice {
  readonly id: string;
  readonly at: number;
  readonly kind: string;
  readonly publicKey: string;
  readonly [key: string]: unknown;
}
export interface AdmissionState {
  readonly phase: AdmissionPhase;
  readonly authorityMode: 'attested' | 'open' | 'multisig' | 'custom';
  readonly privateLog: boolean;
  readonly openRead: boolean;
  readonly openWrite: boolean;
  readonly canRead: boolean;
  readonly canWrite: boolean;
  readonly blockedAuthors: readonly string[];
  readonly publicKey: string;
  readonly wrapKey: string;
  /**
   * Confirmed removal of this device: phase `removed`, this device's key is in the verified
   * on-log `$admission.admission.removed` list, and two consecutive completed host control
   * syncs agreed. Pages wipe this device's local data only when this is true.
   */
  readonly selfRemoved: boolean;
  readonly subject: 'device' | 'agent';
  readonly mode: 'attested' | 'strict';
  readonly accounts: readonly string[];
  readonly ownerGrant: OwnerGrant;
  /** The grant attested agents receive (`admission.agentGrant`), as the kernel applies it. */
  readonly agentGrant: Required<OwnerGrant> & { readonly scopes?: readonly string[] };
  /** Managed signal preset on the log, or null when the page uses custom signal rules. */
  readonly signalPolicy: SignalPolicyPreset | null;
  /** `$admission.snapshotTrust` on the log. */
  readonly snapshotTrust: SnapshotTrustMode;
  readonly epoch: number;
  readonly administrator: boolean;
  readonly canAdmit: boolean;
  readonly members: readonly AdmissionMember[];
  readonly pending: readonly AdmissionPending[];
  readonly invites: readonly Record<string, unknown>[];
  readonly notices: readonly AdmissionNotice[];
  readonly attestationExpiresAt: number | null;
  readonly error: string | null;
}
export interface PageAdmission {
  readonly state: AdmissionState;
  subscribe(listener: (state: AdmissionState) => void): () => void;
  /** Re-read host control state and, for capable members, pending admissions. */
  refresh(scopes?: readonly ('control' | 'admissions')[]): Promise<AdmissionState>;
  /**
   * Feed a discovery notification; only host scopes it changed since the last read are re-read.
   * An `admitted` push's public control facts are merged first: when they admit this device, its
   * control scope counts as read at the pushed revision.
   */
  notify(notification: Readonly<{ type: string; rev?: string; publicOps?: readonly string[]; casNodes?: readonly Readonly<{ hash: string; bytes: string }>[] }>): void;
  readonly extensions: ApplicationOwnerExtensions;
  call(name: string, ...args: unknown[]): Promise<unknown>;
  /** True while the background admission-metadata index is scheduled (`indexDelayMs` after a member's host sync). */
  readonly indexPending: boolean;
  close(): void;
}
export declare function createAdmission(session: ApplicationSession, options: {
  /** Host transport; public control facts sync over its `syncEndpoint` (sync-v3). */
  readonly peers: AuthorityClient & Pick<PeersClient, 'syncEndpoint'>;
  readonly wrapKey?: DeviceWrapKey;
  readonly store?: BytesStore;
  readonly subject?: 'device' | 'agent';
  readonly now?: () => number;
  /** Full re-read interval for members (default 0: members rely on host pushes). */
  readonly memberIntervalMs?: number;
  /**
   * While waiting with a still-valid attestation, re-present it this often (default the
   * pushed-waiting interval, doubling to `maxNudgeIntervalMs`, default 2 min; 0 disables). The
   * host replaces its pending row and pushes members again, covering a member's missed push.
   * Members never poll; they re-read at once when the discovery socket (re)connects.
   */
  readonly nudgeIntervalMs?: number;
  readonly maxNudgeIntervalMs?: number;
  /** Delay of the background admission-metadata index after a member's host sync (syncs meanwhile share the pending timer; default 1 s). */
  readonly indexDelayMs?: number;
  readonly waitingIntervalMs?: number;
  /** Fallback poll while waiting once host pushes have been observed. Defaults to 15 seconds. */
  readonly pushedWaitingIntervalMs?: number;
  readonly onEvent?: (notice: AdmissionNotice) => void;
  readonly onEpochRotated?: (info: { epoch: number; reason: string; publicKey: string }) => void | Promise<void>;
  /** Host control revision already read (e.g. by the genesis bootstrap); skips an initial redundant sync. */
  readonly initialControlRevision?: string | null;
  /** `enrollEarly(...)`'s promise: the first pass uses its attestation when it verifies against genesis. */
  readonly enrollment?: Promise<EarlyEnrollment | null> | null;
}): PageAdmission;
export interface EarlyEnrollment { readonly attestation: AuthorityRecord }
/** Whether this device store never opened the page (no initialized genesis cached for `applicationId`). */
export declare function isFirstVisit(options: { readonly store?: BytesStore; readonly applicationId: string }): Promise<boolean>;
/**
 * Enroll a never-opened browser device at the start of its first boot, beside the genesis
 * bootstrap: a fresh single-use proof over the device's identity and wrap keys, bound to the
 * page's selection id (`applicationId`). Resolves null on a warm visit (genesis already cached)
 * or a failed request; never rejects.
 */
export declare function enrollEarly(options: {
  readonly store?: BytesStore;
  readonly identity: SigningIdentity;
  readonly wrapKey: string;
  readonly pqWrapKey?: string;
  readonly peers: Pick<AuthorityClient, 'enroll'>;
  readonly applicationId: string;
  readonly now?: () => number;
}): Promise<EarlyEnrollment | null>;
export declare function composeOwnerExtensions(...extensions: readonly ApplicationOwnerExtensions[]): ApplicationOwnerExtensions;
