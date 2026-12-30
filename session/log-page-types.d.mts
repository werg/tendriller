// The types of session/log-page.ts, which exports each of them under the same name.
import type { BytesStore } from '@chronolog/peer-session';
import type { LogApplicationSession, LogPrincipalIdentity, LogServiceApi, OpenLogApplicationOptions, SettlementPolicy, connectLogService, createLog, notaryPolicy } from '@chronolog/peer-session/log-service';
import type { FetchDepartures, InviteEmail } from './log-admission.ts';
import type { CentralAccessOffer } from './log-central-access.ts';
import type { ForkIdentity, ForkSeed } from './log-forks.ts';
import type { HomeSealRef, HomeSealRoute } from './log-home-keyring.ts';
import type { PageNameChoiceInput, PageNameInfo, PageNames } from './log-names.ts';
import type { IcePolicy } from './ice-policy.ts';

/** The windows of a settlement policy (`slackMs`, `intervalMs`, `maxFutureSkewMs`): never who signs. */
export type SettlementTiming = NonNullable<Parameters<typeof notaryPolicy>[1]>;

/** What a topic sets for itself and all below it as a log begins: who reads it, who orders it, its limits. */
export type TopicSettings = NonNullable<Parameters<typeof createLog>[1]['settings']>[string];

/** What the page host tells a device about the page's log (`_tendril/log/page`, server/src/log-service.ts). */
export interface PageLogInfo {
  /** Service time for dating the first log, from the fresh page response. */
  readonly nowMs?: number;
  /** The service accepts the creator's own wrap key and display name in the first signed fact. */
  readonly creatorProfile?: boolean;
  /** The page is a Home, whose log is still to be made. */
  readonly home?: boolean;
  readonly logId: string | null;
  /** The log's genesis on the wire, so opening asks for it no second time. */
  readonly genesisWire?: string;
  /** The log the host lost: a device that holds its history restores it. */
  restoreLogId?: string;
  /** The log its administrators deleted last: no device brings it back. */
  readonly deletedLogId?: string;
  /** The host's sign-in attestation key: a log the page creates trusts it as an issuer. */
  readonly issuerPublicKeyHex: string;
  /** The host's anchoring key (the same service key): the signer of a page log by default. */
  readonly anchorKeyHex: string;
  /** Who anchors the page's log: its host (default) or, chosen before the log exists, its owners' devices. */
  readonly finality?: 'owners' | 'host';
  /** A test host's own shorter windows (server/src/log-anchors.ts). */
  readonly settlementWindows?: SettlementTiming;
  readonly accountId: string | null;
  readonly role: string | null;
  readonly mayCreate?: boolean;
  readonly owner?: string | null;
  /** Where the service takes the page's invitations, up to the invite's id. */
  readonly invitesAt?: string;
  /** The invite a guest came through, redeemed on the log. */
  readonly invite?: unknown;
  /** Set on a shared room. */
  readonly room?: { readonly participants?: number; readonly participantCap?: number | null; readonly visibility?: 'open' | 'closed'; readonly transitory?: boolean };
  /** For an admin device: the page's granted agent accounts (`agent:<id>`). */
  readonly agents?: readonly { readonly accountId: string; readonly role: 'admin' | 'courier' | 'writer' }[];
  /** For an admin device: the page's hosted MCP accounts and their roles, and which may publish the page. */
  readonly hosted?: readonly { readonly accountId: string; readonly role: 'writer' | 'reader'; readonly publishes?: boolean }[];
  /** The signed-in person's name for the page (server/src/page-names.ts); an agent's is its handle. */
  readonly name?: PageNameInfo | null;
  /** The owner's Home: its inbox key (hex), its log, and the seal the host holds for the page. */
  readonly homeInbox?: string | null;
  readonly homeLogId?: string | null;
  readonly homeSeal?: HomeSealRef | null;
  /** The owner's Home has no inbox key yet but is being set up: the page asks again while it stays open. */
  readonly homeComing?: boolean;
  /** The team's roster log, on a team's page or its Home. */
  readonly rosterLogId?: string | null;
  readonly ownerTeamId?: string | null;
  /** The host's central-access keyring (null: off, Paranoid, a public page or no log yet). */
  readonly centralAccess?: CentralAccessOffer | null;
  /** The digest of the application definition the host holds. */
  readonly definitionDigest?: string | null;
}

export interface PageTopicBinding {
  /** The import that holds the topic's program; `null` reserves the topic for a program bound later. */
  readonly module: string | null;
  readonly export?: string;
  readonly initialState?: unknown;
  /** Signed into the binding: the program's `ctx.config`. */
  readonly config?: unknown;
  /** Builtin capabilities granted to the topic's program (for example `{ 'chronolog:crypto': 'crypto@6' }`). */
  readonly builtins?: Readonly<Record<string, string>>;
  /** What the topic sets for itself and all below it as the log begins, such as an `order` of its own or more fuel (`limits`), as a ledger needs. */
  readonly settings?: TopicSettings;
}
export type PageTopics = Readonly<Record<string, PageTopicBinding>>;

type DeriveOptions = NonNullable<OpenLogApplicationOptions['derive']>;
/** Whom a device believes about derivations: a mode by name, or Chronolog's own `{ policy }`. */
export type PageDeriveSetting = 'execute' | 'submitters' | DeriveOptions | null | undefined;
/** Where a device runs derivations, and its check of process proofs. */
export type PageRunSetting = Pick<DeriveOptions, 'runLane' | 'processProofs'>;

/** The host's signed statement that a device belongs to the account it signs in as. */
export type JoinAttestation = NonNullable<Parameters<LogApplicationSession['writeAsGuest']>[0]>['attestation'];
/** Asks the host for this device's sign-in attestation. */
export type SignIn = (deviceHex: string) => Promise<JoinAttestation>;

export interface OpenLogPageOptions {
  readonly base: string | URL;
  readonly store: BytesStore;
  readonly imports?: Readonly<Record<string, string>>;
  readonly topics?: PageTopics;
  readonly privateLog?: boolean;
  /** @deprecated Governed tracks were removed in Chronolog 0.4; ignored. */
  readonly track?: unknown;
  /** Public logs only. Seeds the builders topic when first bound by an administrator. */
  readonly builders?: { readonly builders: readonly string[]; readonly threshold?: number;
    readonly verifiers?: readonly string[]; readonly auditors?: readonly string[]; readonly requireAudit?: boolean };
  readonly compute?: 'audit';
  /** The device's heavy-builtin runtime (`createBuiltinRuntime`); default: the session's own. */
  readonly builtins?: OpenLogApplicationOptions['builtins'];
  /** The pictures published beside the log's checkpoints, as soon as the log's first answer brings them: the first screen. */
  readonly onPictures?: OpenLogApplicationOptions['onPictures'];
  /** Where this device runs reducer programs (a browser or Node WASI run lane); default: the session's own. */
  readonly runLane?: PageRunSetting['runLane'];
  /** The process-proof options the session's derive step takes. */
  readonly processProofs?: PageRunSetting['processProofs'];
  /** Builtins to prefetch at boot, or `false` to turn prefetch hints off. */
  readonly prefetch?: OpenLogApplicationOptions['prefetch'];
  /** Builtins to prefetch once the device is idle, or `false` for none. */
  readonly idlePrefetch?: OpenLogApplicationOptions['idlePrefetch'];
  /** Topics whose state stays resident in memory once read. */
  readonly residentTopics?: OpenLogApplicationOptions['residentTopics'];
  /** Per-topic read affinity (which topics load together). */
  readonly topicAffinity?: OpenLogApplicationOptions['topicAffinity'];
  /** The session's explicit derive policy (else `compute`, else the page default). */
  readonly derive?: PageDeriveSetting;
  /** Checkpoint cadence and trust (default: the page's own, `PAGE_CHECKPOINTS`). */
  readonly checkpoints?: OpenLogApplicationOptions['checkpoints'];
  /** Bind the page's topics after the open instead of before it (a creator with no seed or builders). */
  readonly deferInitialBindings?: boolean;
  /** A Home that this device makes opens before its topics are bound (`bound`): its person's choice does not wait for them. */
  readonly bindLater?: boolean;
  /** Hand the log over to the page's owner after the open instead of during it. */
  readonly deferHandover?: boolean;
  /**
   * What the creator writes first stays on this device until `handIn` gives it to the host together. Where each write is
   * handed in as it is made, the next one waits for the host's answer. Without effect on a log that exists.
   */
  readonly gather?: boolean;
  /** Runs before a log made here goes to the host as it is made, which is without `gather` or where that can't be. One that throws leaves the host without it. */
  readonly beforeOpen?: () => Promise<unknown>;
  /** Binds a log invite to an email address on the host (default: the page origin's `_tendril/log/invite-email`). */
  readonly inviteEmail?: InviteEmail;
  /** Whose membership of an organization ended, for administrators (default: the page origin's `_tendril/log/departures`). */
  readonly departures?: FetchDepartures;
  /** Reads or replaces the page's Home seal (default: the page origin's `_tendril/log/home-seal`). */
  readonly homeSeal?: HomeSealRoute;
  /** Where Home's delegation and the roster are read from (default: the page origin's routes). */
  readonly homeSource?: LogServiceApi;
  readonly rosterSource?: LogServiceApi;
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly syncIntervalMs?: number;
  /**
   * The settlement windows of a log this device creates (who anchors it comes from the page's
   * `finality`), or an app's own policy from the page info (Chronolog OS's `osSettlement`): on an
   * `owners` page the info comes without the host's anchor key. Reopening keeps the log's policy.
   */
  readonly settlement?: SettlementTiming | ((page: Partial<PageLogInfo>) => SettlementPolicy);
  /** The device clock for author times (Date.now by default). */
  readonly now?: () => number;
  readonly identity?: LogPrincipalIdentity;
  readonly pageInfo?: () => Promise<PageLogInfo>;
  readonly attest?: SignIn;
  readonly openLog?: LogServiceApi['openLog'];
  /** The signal stream (`connectLogService` `signals`): `false` syncs facts only, with no signals at all. */
  readonly signals?: NonNullable<Parameters<typeof connectLogService>[1]>['signals'];
  /** The app's definition, stated to the host for hosted MCP by the owner's device or a managing agent. */
  readonly definition?: unknown;
  readonly stateDefinition?: (body: { readonly definition: PageInterface }) => Promise<unknown>;
  /** Declared key groups (`tendril.json` "groups"), fixed when the log is created. */
  readonly groups?: Readonly<Record<string, unknown>> | null;
  /** A copy of another page: its seed (session/log-forks.ts), asked for once, before the log is created. */
  readonly forkSeed?: ((context: { readonly identity: ForkIdentity }) => Promise<ForkSeed | null>) | null;
  /** The host's `_tendril/log/name` route (GET without a body; POST a choice). */
  readonly fetchName?: (body?: PageNameChoiceInput) => Promise<PageNameInfo>;
  /**
   * The peer mesh's link factory: `{ endpoint }` in a page Worker (the tab holds the connections),
   * `{ createPeerConnection }` natively; `false` keeps the session on the log service alone. The
   * mesh runs whenever a factory (or the realm's RTCPeerConnection) is there.
   */
  readonly peers?: false | Omit<NonNullable<OpenLogApplicationOptions['peers']>, 'ice'>;
  /** The page's `peers/ice` answer (default: the page origin's `_tendril/peers/ice`). */
  readonly fetchIce?: () => Promise<unknown>;
  /** How long a published presence lives (`app.presence`, default 30 s). */
  readonly presenceTtlMs?: number;
  /** Bound on the in-memory CAS read cache (`ContentAddressedStore.maxCacheBytes`). */
  readonly casMaxCacheBytes?: number;
}

/** A housekeeping step that failed: its name, an error code and the message. */
export interface PageStepFailure { readonly step: string; readonly code: string; readonly message: string }

/** Which standard program refs count as replaced (a test's own history; default Chronolog's). */
export type Superseded = (specifier: string, ref: string) => boolean;

export interface OpenedLogPage {
  readonly app: LogApplicationSession;
  /** The page's one ICE policy: every link the mesh dials takes its configuration. */
  readonly ice: IcePolicy;
  readonly created: boolean;
  readonly joined: boolean;
  /** The device's keys. */
  readonly identity: LogPrincipalIdentity;
  /** The account the host signs this device in as on the page (`page.accountId`); null for a visitor. */
  readonly accountId: string | null;
  readonly page: PageLogInfo;
  /** Opened from what the device kept, because the host was unreachable or lost the log; syncs once it is back. */
  readonly offline?: boolean;
  /** The host lost the log and this device could not give it back (`restoreError` when it tried). */
  readonly awaitingRestore?: true;
  readonly restoreError?: { readonly code: string; readonly message: string };
  /** What this device gave the host that had lost the log. */
  readonly restored?: boolean;
  /** With `deferInitialBindings`: the bindings left for the caller to submit. */
  readonly initialBindings?: readonly PageBinding[];
  bindTopics(options?: { readonly superseded?: Superseded }): Promise<void>;
  /** Once this device has bound the page's topics: at the open's return, except with `bindLater`. */
  readonly bound: Promise<void>;
  refreshRoles(): Promise<void>;
  /** Hands the log to the page's owner once `deferHandover` held it back (not on an offline open). */
  finishHandover?(): Promise<void>;
  /** With `gather`, on a log made just now: gives the host what was written here, all of it, or throws what it refused. */
  handIn?(options?: { readonly closes?: boolean }): Promise<void>;
  /** Binds a log invite to an email address on the host (`admission.invite` with an email binding). */
  readonly inviteEmail: InviteEmail;
  /** The sign-in an invitation is redeemed with (`pageOwnerExtensions` takes it); null: without an account. Not on an offline open. */
  inviteSignIn?(): Promise<{ readonly accountId: string; readonly attestation: JoinAttestation } | null>;
  /** Whose membership of an organization ended (`pageOwnerExtensions` takes it). */
  readonly departures: FetchDepartures;
  /**
   * The housekeeping the open left running once the device was open: on a device that kept the
   * page, its catch-up sync; then its name, the agents' and owner's roles, the Home link and cuts,
   * central access, retired invite keyrings, and the app's definition stated to the host. Resolves
   * (never rejects) with the steps that failed; each is also a `log-page:background-failed`
   * timeline mark.
   */
  readonly background: Promise<{ readonly failures: readonly PageStepFailure[] }>;
  /** The host's fresh sign-in attestation for this device and the page's account (signed-in pages only). */
  signIn?(): Promise<JoinAttestation>;
  /** The name this person shows on the page (session/log-names.ts). */
  readonly names: PageNames;
}

/** A topic binding as `LogSession.bindTopics` takes it. */
export type PageBinding = Parameters<LogApplicationSession['session']['bindTopics']>[0][number];

/** The serializable interface of an application definition. */
export interface PageInterface { readonly id: string; readonly version: string; readonly commands: unknown; readonly queries: unknown }

/** What a member said in `$builders`: that `drvRef` gives `outputRef`. `id` names it in a challenge. */
export interface PageBuildClaim {
  readonly id: string;
  readonly signer: string;
  readonly kind: string;
  readonly drvRef: string;
  readonly outputRef: string;
  readonly runtime: string;
}

/** The page's final builder policy: what was claimed, whose build claims count, and what is disputed. */
export interface PageBuilderPolicy {
  readonly claims: readonly PageBuildClaim[];
  readonly trustedSigners: ReadonlySet<string>;
  readonly trustedAuditors: ReadonlySet<string>;
  /** Claim ids under a challenge that was not settled for the claim, and the derivations they name. */
  readonly disputed: ReadonlySet<string>;
  readonly disputedDerivations: ReadonlySet<string>;
  readonly threshold: number;
  readonly requireAudit: boolean;
  readonly quorum: number;
}
