import type { HomeAuthorityChoice, HomeAuthorityPolicy } from '../contract/home-setup.mjs';
import type {
  ApplicationSession, ApplicationDevice, SigningIdentity, ApplicationOwnerExtensions,
  LogGenesis, SessionCasNode, CreateLogGenesisOptions, MemberRecord,
} from '@chronolog/peer-session';
/** Signed `$admission` history evidence (structurally the Chronolog authority record). */
export interface AdmissionEvidence { readonly kind: string; readonly payload: unknown; readonly data: unknown }
import type { AuthorityClient, AuthorityRecord, HostApplication } from '../contract/authority.mjs';
import type { PeersClient } from '../contract/peers.mjs';

export type BytesStore = ApplicationDevice['store'];
export interface DeviceWrapKey { readonly publicKey: string; readonly privateKey: Uint8Array }
export interface OwnerGrant { readonly reader: boolean; readonly writer: boolean; readonly administrator: boolean; readonly publisher?: boolean }
export declare const DEFAULT_OWNER_GRANT: Required<OwnerGrant>;
/** The on-log `agentGrant` a genesis pins: attested owner agents are admitted as publishing writers. */
export declare const DEFAULT_AGENT_GRANT: Required<OwnerGrant>;

/** Deterministic execution budget policies. */
export type PageFuelMode = 'metered' | 'trusted';
export declare const FUEL_MODES: readonly PageFuelMode[];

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
/** Advisory minimum Chronolog outer-shell SemVer declared on `$admission.minClientVersion`, or null. */
export declare function minClientVersionOf(admission: unknown): string | null;
export { deriveHistory, HISTORY_STATES, roundConverged, trackHistory } from './history.mjs';
export type { HistoryState, HistoryTracker } from './history.mjs';
/** On-log email invite binding: `i1:` + HMAC-SHA256(invite secret, normalized email). */
export declare function inviteEmailDigest(secret: Uint8Array, email: string): Promise<string>;
/** A device key as people compare it on two screens: the first 16 hex digits in groups of four. */
export declare function deviceFingerprint(publicKey: string): string;

export interface PrivateReducerSeed {
  readonly imports?: CreateLogGenesisOptions['imports'];
  readonly topics?: CreateLogGenesisOptions['topics'];
  readonly packages?: CreateLogGenesisOptions['packages'];
  readonly bundle?: CreateLogGenesisOptions['bundle'];
  readonly seals?: CreateLogGenesisOptions['seals'];
  readonly unmetered?: readonly string[];
}

export interface CreatedPageGenesis {
  readonly logId: string;
  readonly genesis: LogGenesis;
  readonly genesisBytes: Uint8Array;
  readonly casNodes: readonly SessionCasNode[];
  readonly epoch0Key?: Uint8Array;
  /** Application reducers/seals kept out of public genesis when `privateReducers: true` on a private log. */
  readonly privateReducerSeed?: PrivateReducerSeed;
}

export type PageAuthorityConfig =
  | { readonly mode: 'attested' }
  | { readonly mode: 'multisig'; readonly signers?: readonly string[]; readonly threshold?: number }
  | { readonly mode: 'open'; readonly openRead?: boolean; readonly openWrite?: boolean };

type PageGenesisOptions = Pick<CreateLogGenesisOptions,
  'imports' | 'privateImports' | 'packages' | 'bundle' | 'enableMounts' | 'enableBranches' | 'builders' | 'topics' |
  'outbox' | 'runtime' | 'interpretation' | 'executionEnvironment' | 'consensus' | 'privateLog' | 'admissionSchedule' | 'seals' | 'keysPolicy' | 'frozenReducers' | 'salt'> & {
  readonly identity: Pick<SigningIdentity, 'publicKey'>;
  readonly subject?: 'device' | 'agent';
  readonly ownerGrant?: OwnerGrant | 'reader' | 'writer' | 'admin';
  readonly agentGrant?: Partial<OwnerGrant>;
  readonly authority?: PageAuthorityConfig;
  readonly authorityPolicy?: HomeAuthorityPolicy;
  /** Optional already compiled parser/runtime used only for public source closure during creation. */
  readonly wasmModule?: WebAssembly.Module;
  /** Home's explicitly composed admission program, also declared in topics.$admission. */
  readonly homeGovernance?: { readonly admission: { readonly module: string; readonly export?: string } };
  readonly groupPolicy?: { readonly rules: readonly { readonly group: string; readonly role: 'reader' | 'writer' | 'admin' }[] };
  /** Explicit additional organization controller keys and threshold; this device is included automatically. */
  readonly homeAuthority?: HomeAuthorityChoice;
  /** Who may publish presence/live signals (default `writers`); ignored for multisig and custom `$admission`. */
  readonly signalPolicy?: SignalPolicyPreset;
  /** Optional advisory minimum Chronolog outer-shell SemVer (`$admission.minClientVersion`). */
  readonly minClientVersion?: string;
  /** Keep application topics, imports, and reducer seals out of public genesis (`chronolog.reducers.default`). */
  readonly privateReducers?: boolean;
  /** Compiled default-group programs, installed through the same encrypted initialization path. */
  readonly privateReducerSeed?: PrivateReducerSeed;
  /** Paranoid mode from genesis: standard policy mode `paranoid`, replay-verified reads and metered fuel. */
  readonly paranoid?: boolean;
  /** Deterministic execution budget policy; defaults to metered. */
  readonly fuel?: PageFuelMode;
  /** Genesis limits (Chronolog `GenesisLimits`); omitted fields take Chronolog's defaults. */
  readonly limits?: CreateLogGenesisOptions['limits'];
};

export declare function createPageGenesis(options: PageGenesisOptions & {
  readonly wrapKey: string;
  readonly hostKey?: string;
  readonly accounts?: readonly string[];
  readonly admission?: null;
}): Promise<CreatedPageGenesis>;

export declare function openPageGenesis(options: Omit<PageGenesisOptions, 'identity'> & {
  readonly identity: SigningIdentity;
  readonly store?: BytesStore;
  readonly wrapKey: DeviceWrapKey;
  readonly peers: AuthorityClient;
  readonly applicationId: string;
  readonly create?: boolean;
  readonly prepareInitialReducers?: () => Promise<Pick<PageGenesisOptions, 'topics' | 'imports' | 'privateReducers'>>;
  readonly signal?: AbortSignal;
}): Promise<CreatedPageGenesis & {
  /** Fresh private branch keys retained by the creating device; never host metadata. */
  readonly groupEpochKeys?: Readonly<Record<string, Uint8Array>>;
  /** Original signed open-branch history retained only in this device's private cache. */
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

export declare function installPrivateReducers(
  session: ApplicationSession,
  seed: PrivateReducerSeed | null | undefined,
  options?: {
    readonly group?: string;
    readonly operationId?: string;
    readonly peers?: AuthorityClient;
    readonly signal?: AbortSignal;
  },
): Promise<{
  readonly installed: boolean;
  readonly changedImports?: readonly string[];
  readonly changedTopics?: readonly string[];
}>;

export type AdmissionPhase = 'admitted' | 'waiting-admission' | 'waiting-approval' | 'waiting-keys' | 'removed' | 'closed';
export interface AdmissionMember {
  readonly publicKey: string;
  readonly self: boolean;
  readonly accountId?: string;
  readonly membershipId?: string;
  readonly observation?: MemberRecord['observation'];
  readonly reader: boolean;
  readonly writer: boolean;
  readonly administrator: boolean;
  readonly publisher: boolean;
  readonly wrapKey?: string;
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
  /** The device key in groups of four hex digits, to compare with the waiting device's screen. */
  readonly fingerprint: string;
  /** Another device of an account that is already a member: approving admits it at this role. */
  readonly accountRole: 'reader' | 'writer' | 'admin' | null;
}
/**
 * A device-view notice. Kinds: `new-device`, `passkey-added` (a passkey keyring joined), `pending`,
 * `rejected`, `removed`, `error`, `org-admitted`, `org-offboarded`, and `snapshot-rejected` (a snapshot bundle `publicKey`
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
/** A passkey keyring on the log (a reader-only member whose keys a passkey derives). */
export interface AdmissionKeyring { readonly publicKey: string; readonly scope: KeyringScope }
export interface AdmissionState {
  readonly phase: AdmissionPhase;
  /** The page's log id (the keyring derivation and the passkey broker bind to it). */
  readonly logId: string;
  /** This device's key in groups of four hex digits (what an approving administrator compares). */
  readonly fingerprint: string;
  /**
   * While this device waits: the role its account already holds on the page (another of its
   * devices is a member), which it joins with once a member admits it, or null.
   */
  readonly accountRole: 'reader' | 'writer' | 'admin' | null;
  /** An administrator declined (removed) this device before it was ever admitted. */
  readonly denied: boolean;
  /** Passkey keyrings on the log. */
  readonly keyrings: readonly AdmissionKeyring[];
  /** This waiting device can let itself in with a keyring's passkey (`admission.keyring.unlock`). */
  readonly keyringUnlock: boolean;
  readonly homeRecoveryEnabled: boolean;
  /** A receive bridge is configured; current source evidence is checked separately. */
  readonly homeSharing: boolean;
  readonly canConnectHome: boolean;
  /** Ordinary passkey admission is available for this account (Home-governed accounts use verified sharing). */
  readonly passkeyUnlock: boolean;
  /** This administrator device can register a passkey keyring (`admission.keyring.enroll`). */
  readonly keyringEnroll: boolean;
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
  /** Paranoid mode (std policy mode `paranoid`); only an owner device turns it off. */
  readonly paranoid: boolean;
  readonly accounts: readonly string[];
  readonly ownerGrant: OwnerGrant;
  /** The grant attested agents receive (`admission.agentGrant`), as the kernel applies it. */
  readonly agentGrant: Required<OwnerGrant> & { readonly scopes?: readonly string[] };
  /** Managed signal preset on the log, or null when the page uses custom signal rules. */
  readonly signalPolicy: SignalPolicyPreset | null;
  /** Advisory minimum Chronolog outer-shell SemVer (`$admission.minClientVersion`), or null. */
  readonly minClientVersion: string | null;
  /** Set when this client's Chronolog SemVer is older than `minClientVersion` (advisory only). */
  readonly clientUpgradeRecommended: { readonly current: string; readonly minimum: string } | null;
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
  readonly peers: Pick<AuthorityClient, 'enroll'>;
  readonly applicationId: string;
  readonly now?: () => number;
}): Promise<EarlyEnrollment | null>;
// ---- passkey keyrings (session/keyring.mjs) ----
/** `account`: service passkey broker; `page`: page-origin passkey. */
export type KeyringScope = 'account' | 'page' | 'recovery';
export declare const KEYRING_SCOPES: readonly KeyringScope[];
export declare const KEYRING_SUBJECT: 'keyring';
export declare const KEYRING_LABEL: string;
export interface KeyringKeys {
  readonly publicKey: string;
  readonly identity: SigningIdentity;
  readonly wrapKey: DeviceWrapKey;
  /** Zero the ML-KEM-768 seed. */
  wipe(): void;
}
/** PRF input of a page-scope passkey: SHA-256("tendriller/keyring/v1" ‖ logId). */
export declare function keyringPrfSalt(logId: string): Promise<Uint8Array>;
/** Derive a keyring's ML-DSA-65 and ML-KEM-768 keys from its 32-byte secret and the log id. */
export declare function deriveKeyringKeys(secret: Uint8Array, logId: string): Promise<KeyringKeys>;
export declare function isKeyringMember(member: unknown): boolean;
export declare function keyringScopeOf(member: unknown): KeyringScope;
/** The reader-only member record an administrator admits for a keyring. */
export declare function keyringMemberRecord(keys: KeyringKeys, scope?: KeyringScope): {
  readonly publicKey: string; readonly wrapKey: string; readonly subject: 'keyring'; readonly label: string;
  readonly scopes: readonly string[]; readonly reader: true; readonly writer: false; readonly administrator: false; readonly publisher: false;
};
/** Open the keyring's lockboxes in every flat envelope group, checked against each epoch's `keyCommitment`. */
export declare function openKeyringBoxes(keysState: unknown, keys: KeyringKeys, logId: string, getCas?: (hash: string) => Promise<Uint8Array | null>): Promise<{ readonly group: string; readonly epoch: number; readonly key: Uint8Array }[]>;
/** Sign ordinary attested admission + key delivery; with observed, deviceSigner signs only its own key receipt after verified self-admission. Null opBytes means every epoch box already exists. */
export declare function signKeyringAdmission(options: {
  readonly logId: string;
  readonly keys: KeyringKeys;
  readonly keysState: unknown;
  /** Public CAS bytes by hash (CAS lockbox sets and grant nodes of large groups); null when not held. */
  readonly getCas?: (hash: string) => Promise<Uint8Array | null>;
  readonly attestation?: unknown;
  readonly observed?: { readonly source: string; readonly generation: string };
  /** Required with observed; its public key must equal device.publicKey. */
  readonly deviceSigner?: SigningIdentity;
  readonly device: { readonly publicKey: string; readonly wrapKey?: string; readonly label?: string; readonly subject?: string };
  readonly grant: OwnerGrant & { readonly publisher: boolean; readonly scopes?: readonly string[] };
  readonly now?: number | bigint;
}): Promise<{ readonly opBytes: Uint8Array | null; readonly exposures: readonly AdmissionEvidence[]; readonly keys: { readonly group: string; readonly epoch: number; readonly key: Uint8Array }[] }>;
export declare function composeOwnerExtensions(...extensions: readonly ApplicationOwnerExtensions[]): ApplicationOwnerExtensions;

/** Exact first-device proposal for explicit endorsement by every required controller. */
export declare function homeInitialDeviceCommand(genesis: LogGenesis): import('@chronolog/peer-session').AuthorityCommand;
export declare function initializeHomeAuthority(session: ApplicationSession): Promise<{generation:string;command:import('@chronolog/peer-session').AuthorityCommand;authorized:boolean} | null>;
