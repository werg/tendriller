// A page's application session over its log service (see log-page.mjs).
import type { BytesStore } from '@chronolog/peer-session';
import type {
  ContentAddressedStore,
  LogApplicationSession,
  LogPrincipalIdentity,
} from '@chronolog/peer-session/log-service';

/** What the page host tells a device about the page's log. */
export interface PageLogInfo {
  /** Service time for dating the first log, from the fresh page response. */
  readonly nowMs?: number;
  /** The service accepts the creator's own wrap key and display name in the first signed fact. */
  readonly creatorProfile?: boolean;
  readonly logId: string | null;
  /** The host's sign-in attestation key: a log the page creates trusts it as an issuer. */
  readonly issuerPublicKeyHex: string;
  /** The host's anchoring key (the same service key): the signer of a page log by default. */
  readonly anchorKeyHex: string;
  /** Who anchors the page's log: its host (default) or, chosen before the log exists, its owners' devices. */
  readonly finality?: 'owners' | 'host';
  readonly accountId: string | null;
  readonly role: string | null;
  readonly mayCreate?: boolean;
  readonly owner?: string;
  /** For an admin device: the page's granted agent accounts (`agent:<id>`). */
  readonly agents?: readonly (string | { readonly accountId: string; readonly role: 'admin' | 'key-courier' | 'writer' })[];
  /** For an admin device: the page's hosted MCP accounts and their roles. */
  readonly hosted?: readonly { readonly accountId: string; readonly role: 'writer' | 'reader' }[];
  /** The signed-in person's name for the page (server/src/page-names.ts); an agent's is its handle. */
  readonly name?: import('./log-names.mjs').PageNameInfo | null;
}

export interface PageTopicBinding {
  readonly module: string;
  readonly export?: string;
  readonly initialState?: unknown;
}

export interface OpenLogPageOptions {
  readonly base: string;
  readonly store: BytesStore;
  readonly imports?: Readonly<Record<string, string>>;
  readonly topics?: Readonly<Record<string, PageTopicBinding>>;
  readonly privateLog?: boolean;
  /** Initial governed main track. Reopening always uses the existing signed page policy. */
  readonly track?: 'none' | Parameters<typeof import('@chronolog/peer-session').defaultTrackRule>[0];
  /** Public logs only. Seeds the builders topic when first bound by an administrator. */
  readonly builders?: { readonly builders: readonly string[]; readonly threshold?: number;
    readonly verifiers?: readonly string[]; readonly auditors?: readonly string[]; readonly requireAudit?: boolean };
  readonly compute?: 'worker' | 'audit';
  /** The device's heavy-builtin runtime (`createBuiltinRuntime`); default: the session's own. */
  readonly builtins?: unknown;
  /** Where this device runs reducer programs (a browser or Node WASI run lane); default: the session's own. */
  readonly runLane?: unknown;
  /** The process-proof options the session's derive step takes. */
  readonly processProofs?: unknown;
  /** Builtins to prefetch at boot, or `false` to turn prefetch hints off. */
  readonly prefetch?: readonly string[] | false;
  /** Builtins to prefetch once the device is idle, or `false` for none. */
  readonly idlePrefetch?: readonly string[] | false;
  /** Topics whose state stays resident in memory once read. */
  readonly residentTopics?: readonly string[];
  /** Per-topic read affinity (which topics load together). */
  readonly topicAffinity?: unknown;
  /** Native jets for the session's reducers (`nativeJets()`). */
  readonly jetRegistry?: unknown;
  /** The session's explicit derive policy (else `compute`, else the page default). */
  readonly derive?: unknown;
  /** Checkpoint cadence and trust (default: the page's own, `PAGE_CHECKPOINTS`). */
  readonly checkpoints?: { readonly publishEvery?: number; readonly minIntervalMs?: number; readonly [key: string]: unknown };
  /** Bind the page's topics after the open instead of before it (a creator with no seed or builders). */
  readonly deferInitialBindings?: boolean;
  /** Hand the log over to the page's owner after the open instead of during it. */
  readonly deferHandover?: boolean;
  /** Binds a log invite to an email address on the host (default: the page origin's `_tendril/log/invite-email`). */
  readonly inviteEmail?: (body: unknown) => Promise<unknown>;
  /** Seals this device's Home keys to the host (default: the page origin's route). */
  readonly homeSeal?: (body: unknown) => Promise<unknown>;
  /** Where Home's delegation and the roster are read from (default: the page origin's routes). */
  readonly homeSource?: unknown;
  readonly rosterSource?: unknown;
  readonly sandbox?: unknown;
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly syncIntervalMs?: number;
  /**
   * The settlement windows of a log this device creates (who anchors it comes from the page's
   * `finality`). Reopening keeps the existing log's policy.
   */
  readonly settlement?: { readonly slackMs?: number; readonly intervalMs?: number; readonly maxFutureSkewMs?: number }
    // An app's own policy from the page info (Chronolog OS's `osSettlement`); on an `owners` page
    // the info comes without the host's anchor key
    | ((page: Partial<PageLogInfo>) => import('@chronolog/peer-session/log-service').SettlementPolicy);
  /** The device clock for author times (Date.now by default). */
  readonly now?: () => number;
  readonly identity?: LogPrincipalIdentity;
  readonly pageInfo?: () => Promise<PageLogInfo>;
  readonly attest?: (deviceHex: string) => Promise<unknown>;
  readonly openLog?: (param: unknown) => Promise<unknown>;
  /** The signal stream (`connectLogService` `signals`): `false` syncs facts only, with no signals at all. */
  readonly signals?: false | (new (url: string, protocols?: string | string[]) => WebSocket);
  /** The app's definition, stated to the host for hosted MCP by the owner's device or a managing agent. */
  readonly definition?: unknown;
  readonly stateDefinition?: (body: { readonly definition: unknown }) => Promise<unknown>;
  /** Declared key groups (`tendril.json` "groups"), fixed when the log is created. */
  readonly groups?: Readonly<Record<string, unknown>>;
  /** A copy of another page: its seed (session/log-forks.mjs), asked for once, before the log is created. */
  /** The host's `_tendril/log/name` route (GET without a body; POST a choice). */
  readonly fetchName?: (body?: { readonly choice: 'account' | 'page' | 'anonymous'; readonly name?: string }) => Promise<import('./log-names.mjs').PageNameInfo>;
  /**
   * The peer mesh's link factory: `{ endpoint }` in a page Worker (the tab holds the connections),
   * `{ createPeerConnection }` natively; `false` keeps the session on the log service alone. The
   * mesh runs whenever a factory (or the realm's RTCPeerConnection) is there.
   */
  readonly peers?: false | Omit<NonNullable<import('@chronolog/peer-session/log-service').OpenLogApplicationOptions['peers']>, 'ice'>;
  /** The page's `peers/ice` answer (default: the page origin's `_tendril/peers/ice`). */
  readonly fetchIce?: () => Promise<unknown>;
  /** How long a published presence lives (`app.presence`, default 30 s). */
  readonly presenceTtlMs?: number;
  /** Bound on the in-memory CAS read cache (`ContentAddressedStore.maxCacheBytes`). */
  readonly casMaxCacheBytes?: number;
  readonly forkSeed?: (context: { readonly identity: { readonly publicKeyHex: string; readonly wrapPublicKey: Uint8Array; readonly wrapSecretKey: Uint8Array } }) => Promise<import('./log-forks.mjs').ForkSeed | null>;
}

export interface OpenedLogPage {
  readonly app: LogApplicationSession;
  /** The page's one ICE policy: every link the mesh dials takes its configuration. */
  readonly ice: import('./ice-policy.mjs').IcePolicy;
  readonly created: boolean;
  readonly joined: boolean;
  /** The device's keys. */
  readonly identity: LogPrincipalIdentity;
  /** The account the host signs this device in as on the page (`page.accountId`); null for a visitor. */
  readonly accountId: string | null;
  readonly page: PageLogInfo;
  /** Opened from what the device kept, because the host was unreachable; syncs once it is back. */
  readonly offline?: boolean;
  /** `superseded`: which standard program refs count as replaced (a test's own history). */
  bindTopics(options?: { readonly superseded?: (specifier: string, ref: string) => boolean }): Promise<void>;
  refreshRoles(): Promise<void>;
  /** Binds a log invite to an email address on the host (`admission.invite` with an email binding). */
  inviteEmail(body: unknown): Promise<unknown>;
  /**
   * The housekeeping the open left running once the device was open: on a device that kept the
   * page, its catch-up sync; then its name, the agents' and owner's roles, the Home link and cuts,
   * central access, retired invite keyrings, and the app's definition stated to the host. Resolves
   * (never rejects) with the steps that failed; each is also a `log-page:background-failed`
   * timeline mark.
   */
  readonly background: Promise<{ readonly failures: readonly { readonly step: string; readonly code: string; readonly message: string }[] }>;
  /** The host's fresh sign-in attestation for this device and the page's account (signed-in pages only). */
  signIn?(): Promise<unknown>;
  /** The name this person shows on the page (session/log-names.mjs). */
  readonly names: import('./log-names.mjs').PageNames;
}

/** The device's keys, made once and kept in `store`. */
export function deviceLogIdentity(store: BytesStore): Promise<LogPrincipalIdentity>;
export function fetchPageLog(base: string, options?: { readonly fetch?: typeof fetch; readonly signal?: AbortSignal }): Promise<PageLogInfo>;
export const PAGE_HOST_SETTLEMENT: { readonly slackMs: number; readonly intervalMs: number };
/** The checkpoint cadence of a page's owner devices (session/log-page-checkpoints.mjs). */
export const PAGE_CHECKPOINTS: { readonly publishEvery: number; readonly minIntervalMs: number };
export function pageSettlement(page: Pick<PageLogInfo, 'finality' | 'anchorKeyHex'>, timing?: OpenLogPageOptions['settlement']): import('@chronolog/peer-session/log-service').SettlementPolicy;
export function pageLogDomains(options: { readonly topics: Readonly<Record<string, unknown>>; readonly privateLog: boolean; readonly group: string }): unknown[];
export function contentImports(cas: ContentAddressedStore, imports?: Readonly<Record<string, string>>): Promise<Record<string, string>>;
export function bindPageTopics(app: LogApplicationSession, options: { readonly cas: ContentAddressedStore; readonly imports?: Readonly<Record<string, string>>; readonly topics?: Readonly<Record<string, PageTopicBinding>> }): Promise<number>;
export function syncOwnerRole(app: LogApplicationSession, owner: string): Promise<boolean>;
export function syncAgentRoles(app: LogApplicationSession, agents: NonNullable<PageLogInfo['agents']>, hosted?: PageLogInfo['hosted']): Promise<{ readonly granted: number; readonly removed: number }>;
export function watchAccountRoles(app: LogApplicationSession, refreshRoles: () => Promise<void>, options?: { readonly delayMs?: number; readonly onError?: (error: unknown) => void }): () => void;
export function openLogPage(options: OpenLogPageOptions): Promise<OpenedLogPage>;
/** The serializable interface of an application definition: its id, version, commands and queries. */
export function interfaceOf(definition: unknown): { readonly id: string; readonly version: string; readonly commands: unknown; readonly queries: unknown };

export function readPageBuilderPolicy(app: LogApplicationSession): Promise<{
  disputedDerivations: ReadonlySet<string>;
  trustedAuditors: ReadonlySet<string>; disputed: ReadonlySet<string>;
  trustedSigners: ReadonlySet<string>; threshold: number; requireAudit: boolean; quorum: number;
}>;
export function verifyPageBuilderStep(app: LogApplicationSession, input: { claim: unknown; proof: unknown }): Promise<{ status: string; reason?: string }>;
/** The topic a page's Git source lives in. */
export const PAGE_SOURCE_TOPIC: 'source';
/** `sandbox` lent to a session that may be thrown away: `dispose` does nothing until `keep()`. */
export function lendSandbox(sandbox: any): { sandbox: any; keep(): void };
export function giveAwayAgentCreation(app: LogApplicationSession, owner: string): Promise<void>;
export function standardUpgrades(bindings: ReadonlyMap<string, any> | null | undefined, std: Readonly<Record<string, string>>, declared?: (topic: string) => boolean, domainOf?: (topic: string) => string | null, superseded?: (specifier: string, ref: string) => boolean): any[];
export function pageDerive(derive: any): any;
export function pageRunOptions(derive: any, options?: { readonly runLane?: any; readonly processProofs?: any }): any;
export function sameStringMap(a: Readonly<Record<string, string>> | null | undefined, b: Readonly<Record<string, string>> | null | undefined): boolean;
