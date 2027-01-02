// A page's application session over its log service (`/_tendril/log/*` on the page origin): the
// Worker-side opener every browser page, native owner and agent uses. It finds the page's log
// (or, as the page's signed-in owner, creates it), keeps the device's state in its store, joins
// with the host's sign-in attestation when the device is not a member yet, and binds the app's
// topics to its pinned modules on-log.
import {
  ContentAddressedStore,
  DEFAULT_SETTLEMENT,
  LogApplicationSession,
  LogSession,
  connectLogService,
  createLog,
  createLogIdentity,
  decodeLogWire,
  encodeLogWire,
  generateEpochKey,
  groupEpoch,
  notaryPolicy,
  seedStandardModules,
  standardProgramStanding,
} from '@chronolog/peer-session/log-service';
import type {
  AuthorityAssertion,
  LogServiceApi,
  OpenLogApplicationOptions,
  SettlementPolicy,
} from '@chronolog/peer-session/log-service';
import { createAuthorityEntry, decodeEntry, deviceSubjectOf, preloadMLDSA65, preloadRights, preloadStateTree, principalOfSubject, readEntry, signHostRequest } from '@chronolog/peer-session';
import type { BytesStore } from '@chronolog/peer-session';
import { allPublic, publicParts, ROOT, somePublic } from './log-primitives.ts';
import type { AuthorityRegisters, Caught, DomainLogGenesis, LogPrincipalIdentity } from './log-primitives.ts';
import { gatherWrites } from '../contract/content-batch.ts';
import { classifyLimitError, goneInAnswer, parseQuotaWarning, QUOTA_WARNING_HEADER, reportPlatformLimit, reportQuotaWarning } from '../contract/limits.ts';
import { PAGE_CHECKPOINTS } from './log-page-checkpoints.ts';
import { PAGE_HOST_SETTLEMENT } from '../contract/page-log-defaults.ts';
import { declaredGroups, groupPolicyAssertions, logGroupPolicy } from './log-groups.ts';
import type { GroupDeclaration, KeyGroupPolicy } from './log-groups.ts';
import type { ForkSeed } from './log-forks.ts';
import { firstHomeKeyring, linkPageToHome } from './log-home-keyring.ts';
import type { HomeSeal, HomeSealRef, HomeSealRoute } from './log-home-keyring.ts';
import { homeDelegationSource, rosterDelegationSource } from './log-home-delegation.ts';
import { answerFirstPresence, firstCentralAccess, syncCentralAccess } from './log-central-access.ts';
import { AGENTS_GROUP, confirmPublishers, publishingGrants } from './log-assistants.ts';
import { givesPublishing, publishingRights } from '../contract/assistant-publishing.ts';
import { firstLockboxes } from './log-member-keys.ts';
import { retireInviteKeyrings } from './log-invite-keyring.ts';
import { pageNames, pageNameTarget } from './log-names.ts';
import type { PageNameChoiceInput, PageNameInfo } from './log-names.ts';
import { createIcePolicy, pageIceFetch } from './ice-policy.ts';
import { createPageFetch } from './page-fetch.ts';
import { joinAgainWithoutKeys } from './log-rejoin.ts';
import { mark } from './timeline.ts';
import { OWNERS_GROUP, PAGE, accountRoleOf, accountRoles, accountSubject, addOwnerAccount, grantsTo, guestWritesOf, liveGrants, nameInvitedAccounts, orgGroupRolesOf, registersOf, submitAssertions } from './log-grants.ts';
import type { FetchDepartures, InviteEmail } from './log-admission.ts';
import type { CentralAccessOffer } from './log-central-access.ts';
import type { ForkIdentity } from './log-forks.ts';
import type { PageNames } from './log-names.ts';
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


/** A topic's binding as the log's authority holds it. */
type BindRegister = AuthorityRegisters['bindings'] extends ReadonlyMap<string, infer B> ? B : never;
/** What the last open learned. */
interface KeptPage {
  readonly page: PageLogInfo;
  readonly genesis: DomainLogGenesis;
}
interface HostError {
  readonly code?: string;
  readonly message?: string;
}
interface PageTopicOptions {
  readonly cas: ContentAddressedStore;
  readonly imports?: Readonly<Record<string, string>>;
  readonly topics?: PageTopics;
  readonly superseded?: Superseded;
}

const IDENTITY_KEY = 'tendriller/log-identity';
const PAGE_GROUP_KEY = 'tendriller/log-page-group';
/** What the last open learned (the host's page info and the log's genesis), to open offline. */
const PAGE_OPENED_KEY = 'tendriller/log-page-opened';
const textEncoder = new TextEncoder();

/**
 * The device's log identity in its store: made once, kept with the device's other state. It is the
 * device's keys alone; the account it signs in as is the page's (`openLogPage`'s `accountId`).
 */
export async function deviceLogIdentity(store: BytesStore): Promise<LogPrincipalIdentity> {
  const stored = await store.get(IDENTITY_KEY);
  if (stored) {
    // A device that kept an account with its keys (an earlier build) keeps only the keys
    const { id, publicKey, publicKeyHex, signingSeed, wrapPublicKey, wrapSecretKey } = decodeLogWire(new TextDecoder().decode(stored)) as LogPrincipalIdentity;
    return { id: id ?? principalOfSubject(deviceSubjectOf(publicKeyHex)), publicKey, publicKeyHex, signingSeed, wrapPublicKey, wrapSecretKey };
  }
  const identity = createLogIdentity();
  await store.put(IDENTITY_KEY, textEncoder.encode(encodeLogWire(identity)));
  return identity;
}

/** A fetch that never reached the host (offline, DNS, reset), as opposed to a host's refusal. */
const unreachable = (error: (Caught & { readonly name?: string; readonly status?: number }) | null | undefined): boolean => error?.name === 'TypeError' || error?.name === 'NetworkError' || error?.code === 'host_timeout'
  || /^LOG_SERVICE_UNREACHABLE/u.test(String(error?.message ?? '')) || [502, 503, 504].includes(error?.status ?? 0)
  || (typeof navigator !== 'undefined' && navigator.onLine === false);

/** The host answered that it does not hold the log (its copy deleted, or its store lost). */
const hostLost = (error: Caught | null | undefined): boolean => /^LOG_NOT_FOUND/u.test(String(error?.message ?? ''));
/** A caught error's code and message, bounded. */
const failureOf = (error: unknown, fallback: string) => {
  const { code, message } = (error ?? {}) as NonNullable<Caught>;
  return { code: String(code ?? message ?? fallback).split(':')[0]?.slice(0, 80) ?? fallback, message: String(message ?? error).slice(0, 300) };
};
/** A sync error that is a write waiting for the page's new access keys: Chronolog keeps it and sends it once they exist. */
const KEYS_UPDATING = /^(?:EPOCH_EXPIRED|EPOCH_ROTATION_REQUIRED)\b/u;

/** Whether a session can link peers: a link factory was given, or the realm has WebRTC. */
const meshes = (peers: OpenLogPageOptions['peers']): boolean => peers !== false && Boolean(peers?.endpoint || peers?.createPeerConnection || typeof globalThis.RTCPeerConnection === 'function');

/** The timing knobs of a settlement policy a caller may set (`openLogPage({ settlement })`). */
const SETTLEMENT_TIMING = ['quietMs', 'intervalMs', 'maxFutureSkewMs'] as const;
const settlementWindows = (given: SettlementTiming | null | undefined, takes: (value: unknown) => boolean): SettlementTiming =>
  Object.fromEntries(SETTLEMENT_TIMING.filter(k => takes(given?.[k])).map(k => [k, given?.[k]]));

/**
 * Who anchors a log the page creates, as the host's page setting says (`finality` in `log/page`,
 * server/src/log-anchors.ts): the page's host alone by default (`notaryPolicy` over its service
 * key, windows `PAGE_HOST_SETTLEMENT`), or, on a page whose owners keep the host out (`owners`),
 * its owner and admin devices (`DEFAULT_SETTLEMENT`, a majority). `timing` changes only the
 * windows (`quietMs`, `intervalMs`, `maxFutureSkewMs`), never who signs. A page whose app brings
 * its own policy (Chronolog OS's `osSettlement`) passes `timing` as a function of the page info:
 * on an `owners` page it gets the info without the host's anchor key, so it never names the host.
 * A test host names shorter windows of its own (`settlementWindows`, server/src/log-anchors.ts
 * `testSettlementWindows`); a deployed host names none, and `timing` still overrides them.
 */
export function pageSettlement(page: Partial<PageLogInfo>, timing: OpenLogPageOptions['settlement'] = {}): SettlementPolicy {
  if (typeof timing === 'function') {
    const { anchorKeyHex: _anchorKeyHex, ...withoutHost } = page ?? {};
    return timing(page?.finality === 'owners' ? withoutHost : page);
  }
  const windows = settlementWindows(timing, value => value !== undefined);
  if (page?.finality === 'owners') return { ...DEFAULT_SETTLEMENT, ...windows };
  if (typeof page?.anchorKeyHex !== 'string') throw Object.assign(Error("This page's host named no anchoring key, so its log has no signer"), { code: 'PAGE_FINALITY_KEY_MISSING' });
  const host = settlementWindows(page.settlementWindows, Number.isSafeInteger);
  return notaryPolicy(page.anchorKeyHex, { ...PAGE_HOST_SETTLEMENT, ...host, ...windows });
}

/** The page waits for a device that holds its log's whole history to give the host its log back. */
const awaitingRestore = (logId: string | undefined) => Object.assign(
  Error("This page's host lost its log. It is waiting for a device or agent of an administrator that holds the page's history to open it and restore it."),
  { code: 'PAGE_LOG_AWAITING_RESTORE', logId });

/** Settles once the first round with the log service is over and `app` shows what it brought. */
async function firstAnswerShown(app: Pick<LogApplicationSession, 'onStatus' | 'status' | 'session'>): Promise<void> {
  await new Promise<void>(resolve => {
    const stop = app.onStatus(() => look());
    const look = (): void => { if (app.status.lastSyncAtMs !== null || app.status.phase === 'closed') { stop(); resolve(); } };
    look();
  });
  await app.session.foldsHeld();
}

/**
 * Take the session off the network once the host says the page or its log was deleted: nothing it
 * could ask for comes back. What the device holds stays readable; `app.network.resume()` asks again.
 */
export function stopWhenGone(app: Pick<LogApplicationSession, 'onStatus' | 'network'>) {
  return app.onStatus(status => {
    if (status.network !== 'paused' && goneInAnswer(status.syncError)) void app.network.pause().catch(() => {});
  });
}

/** A host answer's JSON, or its refusal thrown with a code. */
async function readJson(response: Response): Promise<unknown> {
  const warningHeader = response.headers?.get?.(QUOTA_WARNING_HEADER);
  if (warningHeader) {
    const warning = parseQuotaWarning(warningHeader);
    if (warning) reportQuotaWarning(warning);
  }
  const text = await response.text();
  let body: (HostError & { readonly error?: HostError | string }) | null;
  try { body = JSON.parse(text); } catch { body = null; }
  if (!response.ok) {
    const nested = body?.error && typeof body.error === 'object' ? body.error : null;
    const classified = classifyLimitError(body, { status: response.status, headers: response.headers });
    const code = classified?.code ?? nested?.code ?? body?.code ?? (response.status >= 500 ? 'host_unavailable' : `http_${response.status}`);
    const message = classified?.message ?? nested?.message ?? body?.message ?? (typeof body?.error === 'string' ? body.error : null) ?? `The page host answered ${response.status}`;
    const retryAfter = Number(response.headers?.get?.('Retry-After'));
    const retryAfterMs = classified?.retryAfterMs ?? (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null);
    if (classified?.kind === 'hard-quota') reportPlatformLimit(classified);
    const error = Object.assign(Error(message), {
      code,
      status: response.status,
      ...(retryAfterMs ? { retryAfterMs } : {}),
      ...(classified ? { limit: classified, transient: classified.transient } : {}),
    });
    throw error;
  }
  return body;
}


/**
 * How this device runs derivations, added to whom it believes (`pageDerive`): a run lane stops an
 * aborted one-shot run at once (`createBrowserWasiRunLane` in a Worker, `createNodeWasiRunLane` in
 * Node), and `processProofs` checks process proofs (the verifier loads with
 * the first proof, never at open).
 */
export function pageRunOptions(derive: DeriveOptions | null | undefined, { runLane, processProofs }: PageRunSetting = {}): DeriveOptions | null | undefined {
  if (!runLane && !processProofs) return derive;
  return { ...(derive ?? { policy: { mode: 'execute' } }), ...(runLane ? { runLane } : {}), ...(processProofs ? { processProofs } : {}) };
}

/**
 * Whom a page device believes about derivations (machine runs, `chronolog:derive`), as
 * `LogApplicationSession.open({ derive })` takes it:
 * - `'execute'` (and when unset): it runs every derivation itself.
 * - `'submitters'`: the device that submits a command runs it, and signs the result where others need it; every device
 *   takes a result some signer claimed, and runs it itself when none did or two disagree (a
 *   dispute). A false claim only stands when a command's own submitter lies about it, so it reaches
 *   no further than what that person may write anyway: the topics' own rules still check every
 *   write. Nothing has to stay on: no device runs commands for others.
 * Anything else is passed on as Chronolog's own `{ policy }`.
 */
export function pageDerive(derive: PageDeriveSetting): DeriveOptions | null {
  if (derive === undefined || derive === null || derive === 'execute') return null;
  if (derive === 'submitters') return { policy: { mode: 'trust', trustedSigners: '*', threshold: 1 } };
  if (typeof derive === 'object' && derive.policy && typeof derive.policy.mode === 'string') return derive;
  throw Object.assign(Error(`derive must be 'execute', 'submitters' or { policy }, not ${JSON.stringify(derive)}`), { code: 'PAGE_LOG_DERIVE_INVALID' });
}

/**
 * The page's log as its host knows it, and who the caller is to the page.
 */
export async function fetchPageLog(base: string | URL, { fetch: doFetch = fetch, signal }: { readonly fetch?: typeof fetch; readonly signal?: AbortSignal } = {}): Promise<PageLogInfo> {
  return (await readJson(await createPageFetch({ fetch: doFetch, signal })(new URL('_tendril/log/page', base), { credentials: 'same-origin', cache: 'no-store' }))) as PageLogInfo;
}

// The standard builders program: no writer supplies a replay verdict (Chronolog's has no `prove`).
// Proofs are checked locally and disputes settle by its independently signed verifier quorum.
const PAGE_BUILDERS_PROGRAM = `import { attestedBuilders } from 'chronolog/builders';
export default attestedBuilders;`;

/**
 * Only a final policy under the standard governance binding may authorize
 * a public cache hit. Check the live policy again before using a restored tree.
 */
export async function readPageBuilderPolicy(app: LogApplicationSession): Promise<PageBuilderPolicy> {
  if (!allPublic(app.genesis)) throw new Error('PAGE_COMPUTE_PRIVATE');
  // The policy is read from the domain's final state: a new device's checkpoint included
  await app.caughtUp();
  const topic = '$builders';
  const imports = await contentImports(app.cas, { 'page/builders': PAGE_BUILDERS_PROGRAM });
  const binding = app.session.authority?.latest().registers.bindings.get(topic);
  if (!binding || binding.module !== imports['page/builders'] || binding.exportName !== 'default' ||
      !sameStringMap(imports, binding.imports) || !sameStringMap({}, binding.builtins)) throw new Error('PAGE_BUILDERS_BINDING');
  const result = await app.session.queryFinal(topic, {});
  if (result.kind !== 'final') throw new Error('PAGE_BUILDERS_UNSETTLED');
  if (result.binding.programHash !== binding.programHash) throw new Error('PAGE_BUILDERS_BINDING');
  const { builders, auditors, threshold, distrusted, claims: said, challenges, requireAudit, quorum } = result.value as {
    readonly builders: readonly string[];
    readonly auditors: readonly string[];
    readonly threshold: number;
    readonly distrusted: Readonly<Record<string, unknown>>;
    readonly claims: Readonly<Record<string, Omit<PageBuildClaim, 'id'>>>;
    readonly challenges: Readonly<Record<string, { readonly status: string; readonly drvRef: string }>>;
    readonly requireAudit: boolean;
    readonly quorum: number;
  };
  const eligible = (key: string): boolean => !Object.hasOwn(distrusted, key);
  const trustedSigners = new Set(builders.filter(eligible));
  const trustedAuditors = new Set(auditors.filter(eligible));
  const disputed = new Set(Object.keys(challenges).filter(id => challenges[id]?.status !== 'claim-upheld'));
  const disputedDerivations = new Set([...disputed].flatMap(id => {
    const entry = challenges[id];
    return entry ? [entry.drvRef] : [];
  }));
  const claims = Object.entries(said).map(([id, { signer, kind, drvRef, outputRef, runtime }]) => ({ id, signer, kind, drvRef, outputRef, runtime }));
  return { claims, trustedSigners, trustedAuditors, disputed, disputedDerivations, threshold, requireAudit, quorum };
}

/** The page log's Git source topic (contract/source.ts `SOURCE_TOPIC`). */
export const PAGE_SOURCE_TOPIC = 'source';

/**
 * What the topics of a new page log set (`createLog`): the app's are encrypted under one key group
 * unless the page is public, and those of each declared group (`<label>` and all below it) under
 * the group's own (`groupIds[label]`), public page or not. A topic may set more for itself and
 * what is below it, such as an order of its own (`settings` in its spec).
 */
export function pageLogSettings({ topics, privateLog, group, groups = {}, groupIds = {} }: {
  readonly topics?: Readonly<Record<string, Pick<PageTopicBinding, 'settings'> & { readonly module?: unknown }>>;
  readonly privateLog: boolean;
  readonly group?: string;
  readonly groups?: Readonly<Record<string, GroupDeclaration>>;
  readonly groupIds?: Readonly<Record<string, string>>;
}): Record<string, TopicSettings> {
  if (Object.keys(topics ?? {}).length === 0) throw Object.assign(Error('A page log needs at least one topic'), { code: 'PAGE_LOG_NO_TOPICS' });
  const settings: Record<string, TopicSettings> = { [ROOT]: { readers: privateLog ? { group: group as string } : 'public' } };
  for (const [name, spec] of Object.entries(topics ?? {})) if (spec.settings) settings[name] = spec.settings;
  for (const label of Object.keys(groups)) {
    const groupId = groupIds[label];
    if (groupId === undefined) throw Object.assign(Error(`groups.${label} is missing its key group id`), { code: 'PAGE_LOG_GROUP_ID_MISSING' });
    settings[label] = { ...settings[label], readers: { group: groupId } };
  }
  return settings;
}

/**
 * Put the app's module sources and the standard modules into the content store and return the
 * import map (specifier -> `cas:sha256-…`) its bindings resolve through.
 */
export async function contentImports(cas: ContentAddressedStore, imports?: Readonly<Record<string, string>>): Promise<Record<string, string>> {
  const map: Record<string, string> = { ...(await seedStandardModules(cas)) };
  for (const [specifier, source] of Object.entries(imports ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (typeof source !== 'string') throw Object.assign(Error(`Import ${specifier} must be module source text`), { code: 'PAGE_LOG_IMPORT_INVALID' });
    map[specifier] = source.startsWith('cas:sha256-') ? source : `cas:sha256-${await cas.put(textEncoder.encode(source), [], 'public')}`;
  }
  return map;
}

/**
 * Two string maps hold the same entries, whatever their key order (the log's register keeps its own order).
 */
export function sameStringMap(a: Readonly<Record<string, string>> | null | undefined, b: Readonly<Record<string, string>> | null | undefined): boolean {
  const entries = (r: Readonly<Record<string, string>> | null | undefined) => Object.entries(r ?? {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  const left = entries(a), right = entries(b);
  return left.length === right.length && left.every(([k, v], i) => {
    const r = right[i];
    return r !== undefined && r[0] === k && r[1] === v;
  });
}

/** JSON text with object keys sorted: equal configs, equal text. */
const configText = (value: unknown): string => JSON.stringify(value ?? null, (_key, v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v);

/**
 * The rebinds that bring bound topics to this build's standard programs (`std`: specifier ->
 * ref, as `seedStandardModules` gives them). A binding moves only off refs this build knows were
 * replaced (`superseded(specifier, ref)`, Chronolog's history of its standard programs): each such
 * import takes this build's ref, and a program that is such an import (a topic bound to
 * `chronolog/source` itself) runs the new one. A binding with any `chronolog/*` ref this build does
 * not know (a newer build's) is left whole, so an older build never moves a page back. Its program,
 * export, builtins, config, interpreter and state stay (a rebind). Topics `declared(topic)` are
 * bound from the app's own map, and `$` topics by their own owners. Nothing when every binding is
 * current, so a second device that opens with the same build, or after the first one's rebind,
 * writes nothing.
 */
export function standardUpgrades(
  bindings: ReadonlyMap<string, Partial<BindRegister>> | null | undefined,
  std: Readonly<Record<string, string>>,
  declared: (topic: string) => boolean = () => false,
  superseded: Superseded = () => false,
): PageBinding[] {
  const out: PageBinding[] = [];
  for (const [topic, have] of [...(bindings ?? [])].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (declared(topic) || topic.startsWith('$') || !have?.module) continue;
    const stale = Object.entries(have.imports ?? {}).filter(([specifier, ref]) =>
      specifier.startsWith('chronolog/') && typeof std[specifier] === 'string' && std[specifier] !== ref);
    if (stale.length === 0 || !stale.every(([specifier, ref]) => superseded(specifier, ref))) continue;
    const imports = { ...have.imports };
    let module = have.module;
    for (const [specifier, ref] of stale) {
      const nextRef = std[specifier];
      if (nextRef === undefined) continue;
      imports[specifier] = nextRef;
      if (have.module === ref) module = nextRef;
    }
    out.push({ topic, module, exportName: have.exportName ?? 'default', imports,
      ...(Object.keys(have.builtins ?? {}).length ? { builtins: { ...have.builtins } } : {}), ...(have.config != null ? { config: have.config } : {}),
      ...(have.interpreter && have.interpreter !== 'quickjs' ? { interpreter: have.interpreter } : {}) });
  }
  return out;
}

/**
 * Bind every app topic whose on-log binding differs from what this build pins (the owner's or an
 * admin's device does this; others read the bindings from the log). A binding with the same
 * module, export, imports, builtins and config is left alone, so opening the page again writes
 * nothing. A topic's `config` is signed into its binding and is its program's `ctx.config`.
 */
export async function bindPageTopics(app: LogApplicationSession, options: PageTopicOptions): Promise<number> {
  const binds = await pageTopicBindings(app, options);
  if (!binds.length) return 0;
  const results = await app.session.bindTopics(binds);
  for (const [i, res] of results.entries()) {
    if (res.ok !== true) throw Object.assign(Error(`Binding ${binds[i]?.topic ?? ''} was refused: ${res.code}`), { code: res.code });
  }
  return binds.length;
}

async function pageTopicBindings(app: LogApplicationSession, { cas, imports, topics, superseded }: PageTopicOptions): Promise<PageBinding[]> {
  const map = await contentImports(cas, imports);
  const registers = app.session.authority?.latest().registers;
  const current = registers?.bindings ?? new Map();
  let checkSuperseded = superseded;
  if (!checkSuperseded) {
    const older = new Set<string>();
    const seen = new Set<string>();
    for (const have of current.values()) {
      for (const [specifier, ref] of Object.entries(have.imports ?? {})) {
        if (!specifier.startsWith('chronolog/') || typeof map[specifier] !== 'string' || typeof ref !== 'string' || map[specifier] === ref) continue;
        const pair = `${specifier}\0${ref}`;
        if (seen.has(pair)) continue;
        seen.add(pair);
        if (await standardProgramStanding({ cas, session: app.session }, specifier, ref) === 'older') older.add(pair);
      }
    }
    checkSuperseded = (specifier, ref) => older.has(`${specifier}\0${ref}`);
  }
  const sealed = (topic: string): boolean => registers?.isSealed?.('bind', topic) === true;
  const binds: PageBinding[] = [];
  for (const [topic, spec] of Object.entries(topics ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    // One that is bound later, by whoever brings its program
    if (spec.module === null) continue;
    const module = map[spec.module];
    if (!module) throw Object.assign(Error(`Topic ${topic} names module ${spec.module}, which the page does not import`), { code: 'PAGE_LOG_MODULE_MISSING' });
    const exportName = spec.export ?? 'default';
    const topicBuiltins = spec.builtins ?? {};
    const have = current.get(topic);
    if (have && have.module === module && have.exportName === exportName && sameStringMap(have.imports, map) && sameStringMap(have.builtins, topicBuiltins) &&
      configText(have.config) === configText(spec.config)) continue;
    binds.push({ topic, module, exportName, imports: map,
      ...(Object.keys(topicBuiltins).length ? { builtins: { ...topicBuiltins } } : {}),
      ...(spec.initialState !== undefined ? { initialState: spec.initialState } : {}), ...(spec.config != null ? { config: spec.config } : {}) });
  }
  // Topics this app does not declare (a process tree, an OS, a repository a setup bound) move to this
  // build's standard programs, keeping their own program and config: a rebind each, which names the
  // program it replaces, so two owner devices doing this at once leave one effective rebind
  binds.push(...standardUpgrades(current, map, topic => sealed(topic) || topic in (topics ?? {}),checkSuperseded));
  return binds;
}

const AGENT_ACCOUNT = /^agent:/u;
const HOSTED_ACCOUNT = /^mcp:/u;

/**
 * Give the page's owner account the owner grant on a log an agent opened before anyone claimed
 * the page (the host names the owner to the agent once someone claims it): it joins `grp:owners`.
 */
export async function syncOwnerRole(app: LogApplicationSession, owner: string | null | undefined): Promise<boolean> {
  if (typeof owner !== 'string' || !owner || !app.can('admin')) return false;
  if (accountRoleOf(registersOf(app), owner) !== null && owner === app.genesis.creatorAccountId) return false;
  const before = JSON.stringify([...(registersOf(app)?.grants?.keys() ?? []), ...(registersOf(app)?.groupMembers.keys() ?? [])]);
  // The owner account holds the owner grant as a member of `grp:owners`
  await addOwnerAccount(app, owner);
  return JSON.stringify([...(registersOf(app)?.grants?.keys() ?? []), ...(registersOf(app)?.groupMembers.keys() ?? [])]) !== before;
}

/**
 * An agent (or hosted connection) that created the page for its owner owns the log until the
 * owner claims it. Once the owner's account holds the owner grant, the creator device gives up its
 * own (only it may): its account keeps `admin` until the owner's devices give it the role its host
 * grant names (`syncAgentRoles`). It does so after linking the page to Home: following Home's list
 * is governance (`setDelegation`), which only an owner sets. Owning, it would govern, and so read every key group, those
 * declared `agents: false` too.
 */
export async function giveAwayAgentCreation(app: LogApplicationSession, owner: string | null | undefined): Promise<void> {
  if (typeof owner !== 'string' || !owner) return;
  const creator = app.genesis.creatorAccountId;
  if (!creator || owner === creator || app.id !== app.genesis.creator) return;
  if (!AGENT_ACCOUNT.test(creator) && !HOSTED_ACCOUNT.test(creator)) return;
  const regs = registersOf(app), subject = accountSubject(creator);
  if (!grantsTo(regs, subject).includes('owner') || accountRoleOf(regs, owner) !== 'owner') return;
  const hasConfirmedOwner = [...(regs?.accounts ?? [])].some(([id, acct]) => acct === owner && !regs?.revoked.has(id) && regs?.settledJoins.get(id) !== false);
  const claimingDevice = hasConfirmedOwner ? null : [...(regs?.accounts ?? [])].find(([id, acct]) => acct === owner && !regs?.revoked.has(id) && regs?.settledJoins.get(id) === false)?.[0] ?? null;
  const res = await app.session.submitAuthority([
    ...(claimingDevice ? [{ relation: 'admit' as const, principalHex: claimingDevice, accountId: owner }] : []),
    ...(grantsTo(regs, subject).includes('admin') ? [] : [{ relation: 'grant' as const, subject, role: 'admin', target: PAGE }]),
    { relation: 'revoke_grant', subject, role: 'owner', target: PAGE },
  ]);
  if (res.ok !== true) throw Object.assign(Error(`Giving the page to its owner was refused: ${res.code}`), { code: res.code });
}

/**
 * Keep the page's agents' log roles in step with the host's grants (an admin's device does
 * this). An agent's role follows its scopes: `host:manage` makes it an admin, any other grant a
 * writer and courier (it writes, and its always-on device delivers page keys to new members when
 * no person's device is online); a member's own (sponsored) agent is a writer only. A hosted MCP connection's account is a writer or a reader,
 * and a writer publishes the page's branches where the host says so. Devices
 * of an agent or connection that is gone are removed (the host no longer attests them, so they
 * cannot come back) — except the log's creator, which only the creator can remove.
 */
export async function syncAgentRoles(
  app: LogApplicationSession,
  agents: PageLogInfo['agents'],
  hosted: PageLogInfo['hosted'] = [],
): Promise<{ readonly granted: number; readonly removed: number }> {
  if (!Array.isArray(agents) || !app.can('admit')) return { granted: 0, removed: 0 };
  const want = new Map<string, string[]>();
  for (const a of agents) {
    // `{ accountId, role }` from the host: a member's own (sponsored) agent is a writer
    if (typeof a?.accountId === 'string' && AGENT_ACCOUNT.test(a.accountId)) {
      if (a.role === 'admin') want.set(a.accountId, ['admin']);
      else if (a.role === 'courier') want.set(a.accountId, ['courier', 'writer']);
      else if (a.role === 'writer') want.set(a.accountId, ['writer']);
    }
  }
  for (const h of Array.isArray(hosted) ? hosted : []) {
    if (typeof h?.accountId === 'string' && HOSTED_ACCOUNT.test(h.accountId) && (h.role === 'writer' || h.role === 'reader')) want.set(h.accountId, [h.role]);
  }
  const regs = registersOf(app);
  // An agent that created the log keeps the owner grant its genesis gave it, until it gives the
  // page to its owner (`giveAwayAgentCreation`); only the creator may change that grant
  const owning = (accountId: string): boolean => accountId === app.genesis.creatorAccountId && grantsTo(regs, accountSubject(accountId)).includes('owner');
  const assertions: AuthorityAssertion[] = [];
  // Under a quorum that covers administrators, an agent's change to or from that role is proposed
  const proposed: AuthorityAssertion[][] = [];
  const publishing = regs === null || !givesPublishing(regs) ? [] : (hosted ?? []).filter(h => h?.publishes === true && want.get(h.accountId)?.includes('writer')), publishers = new Set(publishing.map(h => accountSubject(h.accountId)));
  assertions.push(...await publishingGrants(app, publishing));
  // What it may publish was just seen to
  const pageRoles = (subject: string): string[] => {
    const publishes = regs && subject.startsWith(accountSubject('mcp:')) ? publishingRights(regs, subject).held.filter(({ target }) => target === PAGE).map(({ role }) => role) : [];
    return grantsTo(regs, subject).filter(role => !publishes.includes(role));
  };
  const change = (changes: AuthorityAssertion[]): void => {
    if (changes.length === 0) return;
    if (app.quorum?.gated.includes('anchor') && changes.some(a => 'role' in a && a.role === 'admin')) proposed.push(changes);
    else assertions.push(...changes);
  };
  // One that may not publish any more, or is gone, or where several people confirm who administers the page by now
  const others = new Set(liveGrants(regs).map(g => g.subject).filter(subject => subject.startsWith(accountSubject('mcp:')) && !publishers.has(subject)));
  if (regs) for (const subject of [...others].sort()) change(publishingRights(regs, subject).held.map(right => ({ relation: 'revoke_grant' as const, subject, ...right })));
  for (const [accountId, roles] of [...want].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (owning(accountId)) continue;
    const subject = accountSubject(accountId), held = pageRoles(subject);
    change([
      ...roles.filter(role => !held.includes(role)).map(role => ({ relation: 'grant' as const, subject, role, target: PAGE })),
      ...held.filter(role => !roles.includes(role)).map(role => ({ relation: 'revoke_grant' as const, subject, role, target: PAGE })),
    ]);
  }
  // An agent or connection the host no longer grants: its account's grants go (its devices below)
  const gone = new Set(liveGrants(regs).filter(g => g.target === PAGE && g.subject.startsWith('acct:')).map(g => g.subject.slice('acct:'.length))
    .filter(accountId => (AGENT_ACCOUNT.test(accountId) || HOSTED_ACCOUNT.test(accountId)) && !want.has(accountId) && !owning(accountId)));
  for (const accountId of [...gone].sort()) {
    change(pageRoles(accountSubject(accountId)).map(role => ({ relation: 'revoke_grant' as const, subject: accountSubject(accountId), role, target: PAGE })));
  }
  // The page's agents group (`grp:agents`: a key group declared for `agents` reads through it)
  const agentsGroup = new Set([...(regs?.groupMembers.values() ?? [])].filter(m => m.group === AGENTS_GROUP).map(m => m.member));
  for (const accountId of [...want.keys()].sort()) {
    if (!agentsGroup.has(accountSubject(accountId))) assertions.push({ relation: 'group_member', group: AGENTS_GROUP, member: accountSubject(accountId) });
  }
  for (const member of [...agentsGroup].sort()) {
    const accountId = member.startsWith('acct:') ? member.slice('acct:'.length) : null;
    if (accountId !== null && !want.has(accountId) && (AGENT_ACCOUNT.test(accountId) || HOSTED_ACCOUNT.test(accountId))) assertions.push({ relation: 'group_member', group: AGENTS_GROUP, member, remove: true });
  }
  if (assertions.length > 0) {
    const res = await app.session.submitAuthority(assertions);
    if (res.ok !== true) throw Object.assign(Error(`Giving the page's agents their role was refused: ${res.code}`), { code: res.code });
  }
  // Once each: every opening asks this, and the approvers may take their time
  const roleChanges = (list: readonly AuthorityAssertion[]): string => list.map(a => ('role' in a && 'subject' in a ? `${a.relation} ${a.subject} ${a.role}` : a.relation)).sort().join('\n');
  const waiting = new Set(proposed.length ? app.proposals().map(p => roleChanges(p.assertions)) : []);
  for (const changes of proposed) if (!waiting.has(roleChanges(changes))) await app.propose(changes);
  // Confirm already-joined devices of host-approved managing/courier agents when no admin quorum gates them,
  // so Chronolog's sign-in cap does not withhold `admit`/`bind`/`courier` after the owner grants access.
  const currentRegs = registersOf(app);
  if (!app.quorum?.gated.includes('anchor')) {
    for (const member of app.members()) {
      if (!member.accountId || !AGENT_ACCOUNT.test(member.accountId)) continue;
      const wantRoles = want.get(member.accountId);
      if (!wantRoles?.includes('admin') && !wantRoles?.includes('courier')) continue;
      if (currentRegs?.settledJoins.get(member.principalHex) === false) {
        await app.confirmDevice(member.principalHex).catch(() => {});
      }
    }
  }
  await confirmPublishers(app).catch(() => {});
  let removed = 0;
  for (const member of app.members()) {
    if (!member.accountId || want.has(member.accountId) || member.accountId === app.genesis.creatorAccountId) continue;
    if (!AGENT_ACCOUNT.test(member.accountId) && !HOSTED_ACCOUNT.test(member.accountId)) continue;
    // One removal the log refuses (say, a device of a higher role) does not stop the others
    await app.removeDevice(member.principalHex).then(() => { removed += 1; }, () => {});
  }
  return { granted: assertions.length, removed };
}

/**
 * Keep account roles in step while the page runs (an admin's device does this): when a member's
 * account has no on-log role yet (a newly granted agent, or the owner of a page that was just
 * claimed), ask the host again (`refreshRoles`). Returns a stop function.
 */
export function watchAccountRoles(
  app: LogApplicationSession,
  refreshRoles: () => unknown,
  { delayMs = 2_000, onError = () => {} }: { readonly delayMs?: number; readonly onError?: (error: unknown) => void } = {},
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null, stopped = false;
  // Each account without a role is asked about once; agents already granted admin/courier are confirmed right away
  const asked = new Set<string>();
  const confirmed = new Set<string>();
  const confirmAgents = async (): Promise<void> => {
    if (stopped || !app.can('admit') || app.quorum?.gated.includes('anchor')) return;
    const regs = registersOf(app);
    await confirmPublishers(app);
    for (const m of app.members()) {
      if (!m.accountId || !AGENT_ACCOUNT.test(m.accountId) || confirmed.has(m.principalHex)) continue;
      if (regs?.settledJoins.get(m.principalHex) !== false) continue;
      const grants = grantsTo(regs, accountSubject(m.accountId));
      if (!grants.includes('admin') && !grants.includes('courier')) continue;
      confirmed.add(m.principalHex);
      await app.confirmDevice(m.principalHex).catch(() => { confirmed.delete(m.principalHex); });
    }
  };
  const unroled = async (): Promise<boolean> => {
    const regs = registersOf(app);
    const roles = accountRoles(regs);
    const fresh = app.members().filter(m => m.accountId && !roles.has(m.accountId) && !asked.has(m.accountId));
    for (const m of fresh) if (m.accountId) asked.add(m.accountId);
    return fresh.length > 0;
  };
  const schedule = (): void => {
    if (stopped || !app.can('admit')) return;
    void confirmAgents().catch(onError);
    if (timer) return;
    timer = setTimeout(() => {
      void unroled().then(some => (some && !stopped ? refreshRoles() : undefined)).catch(onError).finally(() => { timer = null; });
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
  };
  const stopChange = app.onChange(schedule);
  const stopStatus = app.onStatus(schedule);
  schedule();
  return () => { stopped = true; if (timer) clearTimeout(timer); stopChange(); stopStatus(); };
}


/**
 * Open the page's application session.
 *
 * - `base`: the page's own URL (its `_tendril/` routes are relative to it).
 * - `store`: the device's durable `BytesStore` (IndexedDB in a browser, files natively).
 * - `imports`, `topics`: the app's pinned modules and topic bindings (`domain.mjs`).
 * - `privateLog`: encrypt the app's domain under a key group (default true).
 * - `settlement`: the windows of the log's settlement policy when this device creates the log
 *   (`{ quietMs, intervalMs, maxFutureSkewMs }`, Chronolog's defaults otherwise). Who anchors it
 *   comes from the page's finality setting (`pageSettlement`). Or a function of the page info that
 *   returns the whole policy, for an app that brings its own (a Chronolog OS page: `osSettlement`).
 * - `identity`: the device's log identity (default: one kept in `store`); an agent passes the one
 *   it derives from its shared signing and wrap keys.
 * - `pageInfo`, `attest`, `openLog`: how to ask the host for the page's log, for this device's
 *   sign-in attestation, and to open the page's log (default: the page origin's
 *   `_tendril/log/page`, `_tendril/log/attest` and the log service's `openLog`; an agent uses its
 *   page API, and opens the log of a page it prepares before anyone claims it).
 *
 * - `definition`, `stateDefinition`: the app's commands and queries, which the owner's device (or
 *   an agent that manages the page) states to the host for hosted MCP (default route: the page
 *   origin's `_tendril/log/definition`).
 * - `homeSeal(body?)`: reads (no body) or replaces the page's Home seal (`{ keyring, inbox, box,
 *   replaces }`, answering `{ stored, seal }`; session/log-home-keyring.ts; default route: the
 *   page origin's `_tendril/log/home-seal`). An administrator links a private
 *   page to the owner's Home with it when the host names the Home's inbox key (`homeInbox`).
 * - `homeSource`: the route to the Home log whose list of people the page follows (`homeLogId` in
 *   `log/page`; default: the page origin's `_tendril/log/home/*`; an agent passes its page API's
 *   `log/home/*`). An administrator's device (or a managing agent) sets following up.
 * - `rosterSource`: the route to the team's roster log a team's page (or the team's Home) follows
 *   (`rosterLogId` in `log/page`; default: the page origin's `_tendril/log/roster/*`; an agent
 *   passes its page API's `log/roster/*`), set up the same way.
 *
 * - Central access: when the host offers its keyring (`centralAccess` in `log/page`), an
 *   administrator admits it as a key courier (session/log-central-access.ts); `null` removes it.
 *
 * - Names: `log/page` names the signed-in person's name for the page (`name`, server/src/page-names.ts);
 *   the join carries it, a member's device puts a changed choice on the log once per change, and a
 *   guest's writes carry it once kept (session/log-names.ts; `names` in the result, `fetchName`
 *   overrides the `_tendril/log/name` route).
 *
 * - Peers: the session runs Chronolog's peer mesh (direct links carry facts and signed signals,
 *   docs/PEER_CONNECTIONS.md). `peers` adds the link factory: `{ endpoint }` in a page Worker (the
 *   tab holds the connections), `{ createPeerConnection }` natively; `peers: false` keeps the
 *   session on the log service alone. Every dial takes the page's one ICE policy (`ice` in the
 *   result; `fetchIce` overrides the page origin's `_tendril/peers/ice`). `presenceTtlMs` sets how
 *   long a published presence lives (`app.presence`).
 *
 * Returns `{ app, ice, created, joined, identity, accountId, page, bindTopics, names, background }`: `identity` is the
 * device's keys, `accountId` the account the host signs it in as on the page (null for a visitor). A signed-in device that is not a member yet
 * joins with the host's sign-in attestation (and its name); a visitor without an account opens outside the log
 * (`app.isMember()` false) and joins by redeeming an invite. A member device that kept the page's log
 * opens from its store with no log service round trip and catches up in the background. Keeping the
 * log in step with the host's record (roles, Home, central access, invite keyrings, the stated
 * definition) runs after the open returns; `background` resolves with the steps that failed.
 *
 * - Host loss: when the host no longer holds the page's log (its host copy was deleted, so `log/page`
 *   names it as `restoreLogId`, or it answers `LOG_NOT_FOUND`), the page never starts another log.
 *   A device that kept the log opens it from its store; a device of the owner
 *   holding the whole verified history gives the host its log back (`app.restoreHost()`, then
 *   `restored` in the result). Any other device that kept it opens offline with `awaitingRestore`
 *   (and `restoreError` when its restore failed); one that did not throws `PAGE_LOG_AWAITING_RESTORE`.
 */
export async function openLogPage({
  base, store, imports, topics, privateLog = true, builtins, prefetch, idlePrefetch, residentTopics, fetch: doFetch = fetch, signal, syncIntervalMs, settlement,
  identity: givenIdentity, pageInfo, attest, openLog, signals, definition, stateDefinition, inviteEmail: givenInviteEmail, departures: givenDepartures, homeSeal: givenHomeSeal,
  homeSource: givenHomeSource, rosterSource: givenRosterSource, groups: givenGroups, forkSeed, fetchName: givenFetchName, derive: givenDerive, builders, compute, checkpoints, onPictures,
  deferInitialBindings = false, bindLater = false, deferHandover = false, gather = false, beforeOpen, peers = {}, fetchIce, presenceTtlMs, topicAffinity, now, runLane, processProofs, casMaxCacheBytes,
}: OpenLogPageOptions): Promise<OpenedLogPage> {
  // Whom this device believes about machine runs (`chronolog:derive`)
  // An auditor recomputes, and trusts no checkpoint.
  if (compute !== undefined && (givenDerive !== undefined || compute !== 'audit'))
    throw Object.assign(Error('Choose compute audit or an explicit derive policy.'), { code: 'PAGE_COMPUTE_INVALID' });
  const isBuilderKey = (key: unknown): key is string => typeof key === 'string' && /^(?:[0-9a-f]{64}|[0-9a-f]{3904})$/u.test(key);
  const normalizeBuilderKeys = (keys: readonly string[] | undefined) => keys?.map(k => principalOfSubject(deviceSubjectOf(k)));
  if (builders !== undefined && (!Array.isArray(builders?.builders) || !builders.builders.length ||
      Object.keys(builders).some(key => !['builders', 'verifiers', 'auditors', 'threshold', 'requireAudit'].includes(key)) ||
      ![builders.builders, builders.verifiers ?? [], builders.auditors ?? []].every(keys =>
        Array.isArray(keys) && keys.every(isBuilderKey)) ||
      (builders.requireAudit !== undefined && typeof builders.requireAudit !== 'boolean') ||
      !Number.isSafeInteger(builders.threshold ?? 1) || (builders.threshold ?? 1) < 1 ||
      (builders.threshold ?? 1) > new Set(normalizeBuilderKeys(builders.builders)).size))
    throw Object.assign(Error('Choose a quorum of distinct builder signing keys.'), { code: 'PAGE_BUILDERS_INVALID' });
  const normalizedBuilders = builders === undefined ? undefined : {
    ...builders,
    builders: normalizeBuilderKeys(builders.builders),
    ...(builders.verifiers !== undefined ? { verifiers: normalizeBuilderKeys(builders.verifiers) } : {}),
    ...(builders.auditors !== undefined ? { auditors: normalizeBuilderKeys(builders.auditors) } : {}),
  };
  const policy: DeriveOptions | null = compute === undefined ? pageDerive(givenDerive) :
    { policy: { mode: 'execute' } };
  const derive = pageRunOptions(policy, { runLane, processProofs });
  // Declared key groups (`tendril.json` "groups"): fixed when the log is created
  const groups = givenGroups ? declaredGroups({ groups: givenGroups }) : {};
  // Chronolog marks hash-addressed public content GETs cacheable.
  const asking = createPageFetch({ fetch: doFetch, signal });
  const pageFetch: typeof fetch = (input, init = {}) => asking(input, { credentials: 'same-origin', cache: 'no-store', ...init });
  // Bind a log invite to an email address on the host (`admission.invite` with an email binding)
  const inviteEmail: InviteEmail = givenInviteEmail ?? (async (body: Parameters<InviteEmail>[0]) => (await readJson(await pageFetch(new URL('_tendril/log/invite-email', base), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))) as { readonly link: string });
  // Whose membership of an organization ended (`admission.state`'s `departures`), for administrators
  const departures: FetchDepartures = givenDepartures ?? (async () => (await readJson(await pageFetch(new URL('_tendril/log/departures', base)))) as Awaited<ReturnType<FetchDepartures>>);
  // Public pulls go as GETs the page's router answers from its edge cache (server/src/log-edge.ts)
  const host = connectLogService(new URL('_tendril/log', base).href, { fetch: pageFetch, ...(signals !== undefined ? { signals } : {}) });
  // The page's one ICE policy (`_tendril/peers/ice`, cached under its credentials' lifetime): every
  // link the mesh dials takes its configuration, call media links included
  const ice = createIcePolicy({ fetchIce: fetchIce ?? pageIceFetch(base, pageFetch) });
  const openSessionInstance = (targetGenesis: DomainLogGenesis, targetIdentity: LogPrincipalIdentity, anonCold: boolean, deferSync = false, begins: OpenLogApplicationOptions['begins'] | null = null) => LogApplicationSession.open({
    genesis: targetGenesis, identity: targetIdentity, host, store,
    ...(casMaxCacheBytes !== undefined && Number.isSafeInteger(casMaxCacheBytes) && casMaxCacheBytes > 0 ? { cas: new ContentAddressedStore({ store, maxCacheBytes: casMaxCacheBytes }) } : {}),
    ...(anonCold ? { bootAuthenticated: false } : {}),
    ...(deferSync ? { deferSync: true } : {}),
    ...(begins ? { begins } : {}),
    // Public writes target the page's fork family: its copies can follow it and merge back
    writeTarget: 'family',
    // The peer mesh: facts and signed signals between members over direct links, the log service
    // storing and relaying what no link reaches. A Worker passes the tab's RTC `endpoint`, Node
    // a `createPeerConnection` (Werift), a window has RTCPeerConnection; a process with none of
    // them has no way to link, and `peers: false` keeps a session on the service alone
    ...(meshes(peers) ? { peers: { ...(peers as Exclude<OpenLogPageOptions['peers'], false>), ice: ice.ice } } : {}),
    ...(presenceTtlMs !== undefined ? { presence: { ttlMs: presenceTtlMs } } : {}),
    ...(topicAffinity !== undefined ? { topicAffinity } : {}),
    ...(builtins ? { builtins } : {}),
    ...(prefetch !== undefined ? { prefetch } : {}),
    ...(residentTopics !== undefined && { residentTopics }),
    ...(idlePrefetch !== undefined ? { idlePrefetch } : {}),
    ...(onPictures ? { onPictures } : {}),
    ...(derive ? { derive } : {}),
    ...(compute === 'audit'
      ? { checkpoints: { trust: 'none' as const, publishEvery: 0 } }
      : checkpoints
        ? { checkpoints: checkpoints.publishEvery === undefined && checkpoints.minIntervalMs === undefined ? { ...PAGE_CHECKPOINTS, ...checkpoints } : checkpoints }
        : { checkpoints: PAGE_CHECKPOINTS }),
    ...(syncIntervalMs !== undefined ? { syncIntervalMs } : {}),
    // The device's clock for author times (Chronolog's default is Date.now)
    ...(now !== undefined ? { now } : {}),
  });
  // Start the network page lookup immediately while reading retained state + identity from IndexedDB.
  const pageLookup = (pageInfo ? pageInfo() : fetchPageLog(base, { fetch: doFetch, signal }));
  pageLookup.catch(() => {});
  const keptAtOpen: Promise<KeptPage | null> = store.get(PAGE_OPENED_KEY).then(kept => kept ? (decodeLogWire(new TextDecoder().decode(kept)) as KeptPage) : null).catch(() => null);
  const retained = () => keptAtOpen;
  const deviceIdentity = givenIdentity ? Promise.resolve(givenIdentity) : deviceLogIdentity(store);
  deviceIdentity.catch(() => {});
  // The device's identity: its keys alone. The account it signs in as is the page's, which the
  // host names in its answer (`page.accountId`); the session never needs it to open.
  const [kept, identity] = await Promise.all([keptAtOpen, deviceIdentity]);
  // A new device has the app's programs in the code it runs: they go into its store while the host
  // is asked for the page, so the log is asked only for programs this build does not carry
  const programs = kept || !imports ? null : contentImports(new ContentAddressedStore({ store }), imports);
  programs?.catch(() => {});
  // The warm open: a device that kept the page's log opens it from its store (IndexedDB restore,
  // fold snapshot install) while the host is asked for the page (`GET _tendril/log/page`), so the
  // two overlap. The session depends on nothing else the host says, so it is the page's one session
  // unless the host names another log: the page's log was replaced since this device kept it.
  let warming: { logId: string; opening: Promise<LogApplicationSession> } | null = null;
  if (kept?.genesis?.logId && !forkSeed && !((compute || builders) && !allPublic(kept.genesis))) {
    const opening = openSessionInstance(kept.genesis, identity, false);
    opening.catch(() => {});
    warming = { logId: kept.genesis.logId, opening };
  }
  const dropWarm = async (): Promise<void> => {
    const opening = warming?.opening;
    warming = null;
    await opening?.then(a => a.close().catch(() => {}), () => {});
  };
  // `accountId`: the account the host signs this device in as on the page, if any
  let page: PageLogInfo, accountId: string | null = null, offlineGenesis: DomainLogGenesis | null = null;
  // What the creator writes first stays here until `handIn` (a copy's seed is sent as it is made): the
  // log begins on this device, with these entries
  let gathers = false, unopened = false, begins: NonNullable<OpenLogApplicationOptions['begins']> | null = null;
  let gathered: (() => readonly string[]) | null = null, toHandIn: readonly string[] | null = null;
  let createdKeys: { readonly group: string; readonly key: Uint8Array }[] = [];
  let genesis: DomainLogGenesis | undefined, created = false, joined = false, seed: ForkSeed | null = null, restoring = false,
    /** Home's seal, when the log this device made carries it. */
    firstSeal: HomeSealRef | null = null;
  let restored: OpenedLogPage['restored'] | null = null, restoreError: OpenedLogPage['restoreError'] | null = null;
  // The host's fresh sign-in attestation of this device for the signed-in account (a join, or a
  // guardian recovery request, session/log-recovery.ts). Declared before `openSessionInstance` so
  // a cold signed-in device starts its attestation in parallel with loading the session runtime.
  const signIn = async () => (attest ? attest(identity.publicKeyHex) : (await readJson(await pageFetch(new URL('_tendril/log/attest', base), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceHex: identity.publicKeyHex }),
  }))) as Awaited<ReturnType<SignIn>>);
  let early: ReturnType<SignIn> | null = null;
  const startEarlyAttest = (): void => {
    if (early === null) {
      early = signIn();
      early.catch(() => {});
    }
  };
  try {
  try {
    page = await pageLookup;
  } catch (error) {
    if (!unreachable(error as Caught) || !kept) throw error;
    ({ page, genesis: offlineGenesis } = kept);
  }
  accountId = page.accountId || null;
  // On a cold signed-in open of an existing log, start fetching the host's sign-in attestation now
  // so it completes while `openSessionInstance` loads Chronolog's runtime modules.
  if (!offlineGenesis && page.logId && accountId && !page.invite && kept?.genesis?.logId !== page.logId) {
    startEarlyAttest();
  }
  // `restoring`: the host lost the page's log (its host copy deleted, or its store lost) and this
  // device kept it: an administrator's device that holds the whole history gives it back
  // The log this device kept for the page, if it trusts this page's host for its sign-ins
  const keptLog = async (logId: string | undefined = undefined) => {
    const keptEntry = (await retained())?.genesis ?? null;
    return keptEntry && (logId === undefined || keptEntry.logId === logId) && keptEntry.logId !== page.deletedLogId
      && keptEntry.trustedIssuers?.includes(page.issuerPublicKeyHex) ? keptEntry : null;
  };
  if (offlineGenesis) {
    genesis = offlineGenesis;
  } else if (page.logId) {
    const knownLogId = page.logId;
    if (typeof page.genesisWire === 'string' && page.genesisWire.length > 0) {
      try {
        const inline = decodeLogWire(page.genesisWire) as DomainLogGenesis | null;
        if (inline && typeof inline === 'object' && inline.logId === knownLogId) genesis = inline;
      } catch { /* fall back to genesisOf RPC */ }
    }
    if (!genesis) {
      const readOpts = host.address ? { reader: signHostRequest({ action: 'read', to: host.address, logId: knownLogId, body: null, issuedAtMs: Date.now(), signer: identity }) } : undefined;
      try { genesis = await host.genesisOf(knownLogId, readOpts).catch(err => readOpts ? host.genesisOf(knownLogId) : Promise.reject(err)); } catch (error) {
        const lost = hostLost(error as Caught);
        const keptEntry = unreachable(error as Caught) || lost ? await retained() : null;
        if (keptEntry?.genesis?.logId !== knownLogId) throw lost ? awaitingRestore(knownLogId) : error;
        genesis = keptEntry.genesis;
        if (lost) restoring = true;
        else offlineGenesis = genesis;
      }
    }
  } else if (page.restoreLogId || await keptLog()) {
    // The host's page record lost its log (a deleted host copy names it as `restoreLogId`): never
    // start another log over it. A log this device kept is restored when the host holds none.
    const keptEntry = await keptLog(page.restoreLogId);
    if (!keptEntry) throw awaitingRestore(page.restoreLogId);
    try {
      const readOpts = host.address ? { reader: signHostRequest({ action: 'read', to: host.address, logId: keptEntry.logId, body: null, issuedAtMs: Date.now(), signer: identity }) } : undefined;
      genesis = await host.genesisOf(keptEntry.logId, readOpts).catch(err => readOpts ? host.genesisOf(keptEntry.logId) : Promise.reject(err));
    } catch (error) {
      if (!hostLost(error as Caught)) throw error;
      genesis = keptEntry;
      restoring = true;
    }
    if (!genesis) throw awaitingRestore(keptEntry.logId);
    page = { ...page, logId: genesis.logId };
  } else {
    if (page.role !== 'owner' && page.mayCreate !== true) throw Object.assign(Error('This page has no log yet; its owner opens it first'), { code: 'PAGE_LOG_MISSING' });
    // A copy of another page (session/log-forks.ts): its data arrives before the log exists
    seed = forkSeed ? await forkSeed({ identity }) : null;
    gathers = gather && seed === null && !builders && !compute;
    const forksMod = (seed || page.room?.transitory === true) ? await import('./log-forks.ts') : null;
    const group = bytesHex(crypto.getRandomValues(new Uint8Array(32)));
    // A copy of a private page opened by its shell, which knows no topics: the parent's layout
    const layout = seed?.layout && Object.keys(topics ?? {}).length === 0
      ? forksMod!.layoutSettings(seed.layout, { group, privateLog, newGroup: () => bytesHex(crypto.getRandomValues(new Uint8Array(32))) }) : null;
    const groupIds = Object.fromEntries(Object.keys(groups).map(label => [label, bytesHex(crypto.getRandomValues(new Uint8Array(32)))]));
    // What the page grants from its start besides its owner's grant: any account the host attests
    // (its own sign-ins, `trustedIssuers`) writes. A declared group's readers by role are named
    // from these grants (session/log-groups.ts).
    const grants = [{ subject: '@signed-in', role: 'writer', target: 'page' }];
    const isAgentCreator = Boolean(accountId && (AGENT_ACCOUNT.test(accountId) || HOSTED_ACCOUNT.test(accountId)));
    const hasAgentExcludedGroup = !layout && Object.values(groups).some(decl => decl.agents === false);
    // When an agent creates a page for an already-known owner and the page declares `agents: false`
    // key groups, hand over `owner` to `page.owner` inside the genesis fact itself (keeping `admin`
    // for the agent) and omit every group the agent will not hold from `initialGroups`. The agent
    // never generates, sees or caches an epoch key for those groups; Chronolog's `#rotateStale` on
    // the owner's first open mints epoch 1 locally.
    const handover = isAgentCreator && accountId && hasAgentExcludedGroup && !deferHandover && typeof page.owner === 'string' && page.owner && page.owner !== accountId
      ? { owner: page.owner, agent: accountId } : null;
    const immediateHandover = handover !== null;
    // Home's list carries the signature of whoever makes it from its first cut on, and that is a person's device
    if (page.home === true && isAgentCreator) throw Object.assign(Error("An agent can't start a Home: one of its owner's devices opens it first"), { code: 'HOME_BY_AGENT' });
    const pageGrants = [
      ...grants,
      ...(handover
        ? [{ subject: OWNERS_GROUP, role: 'owner', target: 'page' }, { subject: accountSubject(handover.agent), role: 'admin', target: 'page' }]
        : (accountId ? [{ subject: accountSubject(accountId), role: 'owner', target: 'page' }] : [])),
    ];
    const policies = layout
      ? layout.policies
      : Object.values(groups).map(decl => {
          const id = groupIds[decl.label];
          if (id === undefined) throw Object.assign(Error(`Missing group id for ${decl.label}`), { code: 'PAGE_GROUP_MISSING' });
          return { group: id, agents: decl.agents, policy: logGroupPolicy(decl, { pageGrants }) };
        });
    const agentHoldsPolicy = (p: { readonly agents?: boolean; readonly policy: KeyGroupPolicy }): boolean => {
      if (p.agents === false) return false;
      if (p.policy === null) return true;
      return p.policy.some(g => g.subject === AGENTS_GROUP || (accountId !== null && g.subject === accountSubject(accountId)));
    };
    // The creator governs the page, so it keys the page's group and every declared group it holds.
    // With `immediateHandover`, the agent drops `owner` in the genesis fact itself and leaves every
    // excluded group unkeyed (epoch 0) for the owner's device to mint locally. Otherwise, an agent
    // that creates an unclaimed page gives it away once the owner claims it (`syncOwnerRole`).
    const keys = [
      ...(privateLog ? [{ group, key: generateEpochKey() }] : []),
      ...policies.filter(p => !immediateHandover || agentHoldsPolicy(p)).map(p => ({ group: p.group, key: generateEpochKey() })),
    ];
    if (privateLog && (compute || builders)) throw Object.assign(Error('Compute pools require public domains.'), { code: 'PAGE_COMPUTE_PRIVATE' });
    // Use the service's clock from the fresh page lookup for both browser and agent opens.
    const info = () => Number.isSafeInteger(page.nowMs) && page.issuerPublicKeyHex
      ? Promise.resolve({ nowMs: page.nowMs, issuerPublicKeyHex: page.issuerPublicKeyHex })
      : host.info();
    const { openLog: hostOpen } = host, open = openLog ?? ((params: Parameters<typeof host.openLog>[0]) => hostOpen.call(host, params));
    // `createLog` asks the service for its clock and to open the log, nothing else. The log's first
    // fact is signed here, once its id is known, which Home's keyring derives from: the host's
    // keyring and Home's are on the log from the start and get the keys as it opens. A new device
    // of the owner then never depends on this one, not even if this one closes right away
    const opener = {
      info, openLog: async (params: Parameters<typeof host.openLog>[0]) => {
        const { logId, createdAtMs } = params.genesis;
        const home = keys.length ? await firstHomeKeyring(page.homeInbox, logId) : null;
        const keyrings = [keys.length ? firstCentralAccess(page.centralAccess) : null, home].filter(k => k !== null);
        // The keyrings first: whoever hands the page over in this fact names no owner after that
        await Promise.all([preloadMLDSA65(), preloadStateTree(), preloadRights()]);
        const assertions: AuthorityAssertion[] = [...keyrings.flatMap(k => k.assertions), ...initialAuthority, ...keys.map(k => ({ relation: 'group_epoch' as const, ...groupEpoch(k.group, k.key) }))];
        const first = assertions.length ? createAuthorityEntry({ logId, author: identity, authorTimeMs: createdAtMs, assertions }) : null;
        const authorityEntries = [
          ...(params.entries ?? []).filter(e => e.domain === 'authority').map(e => readEntry(decodeEntry(e.entry))),
          ...(first ? [first.said] : []),
        ];
        const lockboxes = await firstLockboxes({ genesis: params.genesis, entries: authorityEntries }, keyrings, keys);
        const entries = [
          ...(params.entries ?? []),
          ...(first ? [{ domain: 'authority', entry: first.entry, keys: first.keys, ...(lockboxes.length ? { lockboxes } : {}) }] : []),
        ];
        if (home) firstSeal = { keyring: home.seal.keyring, inbox: home.seal.inbox };
        // The host keeps the seal beside the log it opens
        const seal = home ? { homeSeal: home.seal } : {};
        if (!gathers) {
          await beforeOpen?.();
          const opened = await open({ ...params, entries, ...seal });
          await answerFirstPresence(host, lockboxes);
          return opened;
        }
        // Nothing of the log is at the host until `handIn` opens it there. What the host holds for every page it says without a log
        await answerFirstPresence(host, lockboxes);
        unopened = true;
        begins = entries.map(({ domain: _domain, ...given }) => given) as NonNullable<OpenLogApplicationOptions['begins']>;
        const { holdsContent, getContent, keys: keysOf, storeLockboxes } = host;
        // Of the log itself it could only say that there is none, a round trip later
        const notThere = () => Promise.reject(Object.assign(Error("The log is not at its host yet"), { code: 'LOG_NOT_OPENED' }));
        Object.assign(host, {
          openLog: later => open({ ...later, ...seal }),
          holdsContent: (id, hashes) => holdsContent(unopened ? null : id, hashes),
          getContent: (id, hashes, options) => getContent(unopened ? null : id, hashes, options),
          keys: (...asked) => unopened ? notThere() : keysOf(...asked),
          storeLockboxes: (...stored) => unopened ? notThere() : storeLockboxes(...stored),
        } satisfies Partial<LogServiceApi>);
        return params.genesis;
      } } as unknown as LogServiceApi;
    // A limit of its own is kept where the topic orders itself: one that sets neither an order nor
    // readers is ordered as the page is
    const settings = Object.fromEntries(Object.entries<TopicSettings>(
      layout ? layout.settings : pageLogSettings({ topics, privateLog, group, groups, groupIds }),
    ).map(([topic, set]) => [topic,
      topic !== ROOT && set.limits && !set.order && set.readers === undefined ? { ...set, order: pageSettlement(page, settlement) } : set]));
    const initialPublicAccess = seed?.publicAccess
      ? forksMod!.publicAccessAssertions({
          openRead: seed.publicAccess.openRead === true,
          anyoneWrites: seed.publicAccess.anyoneWrites === true,
          open: publicParts({ settings }),
          includeDeciderGrant: false,
        })
      : page.room?.transitory === true
        ? forksMod!.publicAccessAssertions({ openRead: true, anyoneWrites: true, open: publicParts({ settings }), includeDeciderGrant: false })
        : [];
    const initialAuthority: AuthorityAssertion[] = [
      ...policies.flatMap(p => groupPolicyAssertions(p.group, p.policy)),
      ...initialPublicAccess,
      ...(handover ? [
        { relation: 'group_member', group: OWNERS_GROUP, member: accountSubject(handover.owner) },
        { relation: 'grant', subject: OWNERS_GROUP, role: 'owner', target: PAGE },
        { relation: 'group_member', group: AGENTS_GROUP, member: accountSubject(handover.agent) },
        { relation: 'grant', subject: accountSubject(handover.agent), role: 'admin', target: PAGE },
        { relation: 'revoke_grant', subject: accountSubject(handover.agent), role: 'owner', target: PAGE },
      ] satisfies AuthorityAssertion[] : []),
    ];
    // Include the creator's wrap key in genesis `initialAuthority` so boot never submits a
    // separate `wrap_key` authority fact + 3 follow-up `pullAfter` calls on a newly created log.
    if (identity.wrapPublicKey) {
      initialAuthority.push({ relation: 'wrap_key', wrapKeyHex: bytesHex(identity.wrapPublicKey) });
    }
    if (keys.length && page.creatorProfile === true) {
      const { chosen, name } = pageNameTarget(page.name);
      if (chosen && name !== null) initialAuthority.push({ relation: 'display_name', displayName: name });
    }
    genesis = await createLog(opener, {
      creator: identity,
      ...(accountId ? { creatorAccountId: accountId } : {}),
      // Who anchors it: the page's host, or the owner's devices on a page that keeps the host out
      finality: pageSettlement(page, settlement),
      settings,
      trustedIssuers: [page.issuerPublicKeyHex],
      grants,
      ...(seed ? { origin: await forksMod!.forkOrigin(seed) } : {}),
    });
    if (keys.length) await store.put(`${PAGE_GROUP_KEY}/${genesis.logId}`, textEncoder.encode(encodeLogWire(keys)));
    createdKeys = keys;
    // Where the parent stood when it was copied: a copy that follows takes what came after
    if (seed?.familyPlace) await forksMod!.keepFollowPlace(store, genesis.logId, seed.familyPlace);
    created = true;
  }
  if (!genesis) throw Object.assign(Error('Page log genesis could not be loaded'), { code: 'PAGE_LOG_MISSING' });
  if ((compute || builders) && !allPublic(genesis)) {
    throw Object.assign(Error('Compute pools require public domains.'), { code: 'PAGE_COMPUTE_PRIVATE' });
  }
  } catch (error) {
    await dropWarm();
    throw error;
  }
  const anonymousColdBoot = !created && !restoring && seed === null && !page.accountId && !page.invite
    && identity.id !== genesis.creator && kept?.genesis?.logId !== genesis.logId;
  // A cold signed-in open of a private log waits with its first sync until `app.join()` has admitted
  // this device: before that the service refuses `boot`, and the open would spend two requests on it.
  const deferColdPrivateJoin = !created && !restoring && !offlineGenesis && seed === null && Boolean(page.accountId) && !page.invite
    && identity.id !== genesis.creator && kept?.genesis?.logId !== genesis.logId && !somePublic(genesis);
  let app: LogApplicationSession;
  if (warming?.logId === genesis.logId) {
    app = await warming.opening;
    warming = null;
  } else {
    await dropWarm();
    await programs;
    app = await openSessionInstance(genesis, identity, anonymousColdBoot, deferColdPrivateJoin || gathers, begins);
    if (gathers) { app.setOnline(false); gathered = gatherWrites(app); }
  }
  stopWhenGone(app);
  try {
    // open() schedules boot immediately. Install the keys we just persisted
    // before yielding to a storage read, so boot never asks for our own keys.
    for (const { group, key } of createdKeys) app.session.setGroupKey(group, key);
    if (restoring) {
      // Only a device that governs the page may: an agent that gave it to its owner waits for one of theirs
      if (app.status.canRestoreHost && app.isAdministrator()) {
        try {
          await app.addHost();
          restored = true;
          page = { ...page, logId: genesis.logId };
          delete page.restoreLogId;
        } catch (error) {
          // The device keeps the page; the next open tries again
          restoreError = failureOf(error, 'restore_failed');
          offlineGenesis = genesis;
        }
      } else {
        offlineGenesis = genesis;
      }
    }
    // The name this person shows here (session/log-names.ts): joins carry it, guests keep it
    const fetchName = givenFetchName ?? (async (body?: PageNameChoiceInput) => (await readJson(await pageFetch(new URL('_tendril/log/name', base), body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))) as PageNameInfo);
    let renewGuest = async () => {};
    const names = pageNames({ app, page, store, fetchName, renewGuest: () => renewGuest() });
    if (offlineGenesis) {
      // Opened from the device: its state is here; the background sync catches up once online
      await app.sync().catch(() => {});
      const noop = async () => {};
      return { app, ice, created, joined, identity, accountId, page, offline: true, ...(restoring ? { awaitingRestore: true, ...(restoreError ? { restoreError } : {}) } : {}),
        bindTopics: noop, bound: Promise.resolve(), refreshRoles: noop, inviteEmail, departures, names, background: Promise.resolve({ failures: [] }) };
    }
    // A device that kept this very log opens from its own store, with no round trip to the log
    // service before the page shows (AGENTS.md rule 8): syncing catches up in the background. That
    // holds for a member, and for a visitor with no account or invitation, who has nothing to join
    // with. Anyone else syncs first, since they join on what the log holds.
    const warm = !created && !restoring && seed === null && kept?.genesis?.logId === genesis.logId
      && (app.isMember() || (!page.accountId && !page.invite));
    const keepOpened = () => store.put(PAGE_OPENED_KEY, textEncoder.encode(encodeLogWire({ page, genesis })));
    const catchUp = async () => {
      // This device made all there is, and keeps the log once the host has it (`handIn`)
      if (gathers) return;
      await app.sync();
      await keepOpened();
    };
    // What an invitation's join carries beside its token: the account, as the host attests it, so that
    // the log knows whose device this is and lets in the person's other ones. Nobody is signed in: null.
    // So too where the host says that the sign-in would give more than the invitation.
    const inviteSignIn = async () => {
      if (!page.accountId) return null;
      try { return { accountId: page.accountId, attestation: await signIn() }; } catch (error) {
        if ((error as Caught)?.code === 'invite_without_account') return null;
        throw error;
      }
    };
    // A signed-in device that is no member yet asks for its attestation while it syncs: its join
    // (or its first guest write) takes it. On a private log (no public domains) where the device is
    // not a member yet, `app.sync()` before joining would always fail `boot` (400 unauthorized) +
    // `standing`: skip the doomed pre-join sync and join directly once attested.
    const skipPreJoinSync = !warm && !created && Boolean(page.accountId) && !page.invite && !app.isMember()
      && !somePublic(genesis);
    if (!warm && !created && page.accountId && !page.invite && !app.isMember()) startEarlyAttest();
    const attestation = () => { const given = early ?? signIn(); early = null; return given; };
    // A person who signs in for the first time waits for their Home to be made. This device wrote all
    // that the new log holds, so it binds the topics beside the first sync, and only that is waited for
    const newHome = bindLater && created && page.home === true && seed === null && app.can('bind');
    let firstSync: Promise<void> | null = null;
    // Somebody without an account has nothing to join with: they see the page as the log's first
    // answer has it, and what came in since follows in the background
    let following: Promise<void> | null = null;
    if (warm) await store.put(PAGE_OPENED_KEY, textEncoder.encode(encodeLogWire({ page, genesis })));
    else if (newHome) firstSync = catchUp();
    else if (anonymousColdBoot) {
      following = catchUp();
      following.catch(() => {}); // told by the `sync` step
      await Promise.race([following, firstAnswerShown(app)]);
    }
    else if (!skipPreJoinSync) await catchUp();
    // A visitor without an account stays outside until it redeems an invite (`admission.redeem`)
    // A guest who came through an invite redeems it on the log instead (`admission.redeem`): its role holds
    // On a page that takes guest writes (`write`, `write-anonymous` access), a signed-in visitor the
    // page names nowhere writes as a guest under its account and never joins: no device record on the
    // log per visitor. Its credential is the host's short-lived sign-in attestation, renewed while open.
    // The page's owner is never a guest: the host names it (`role: 'owner'`) even before the log does
    // (a page claimed while its agent runs). It joins, and an administrator's device seeing a member
    // without an account role gives the owner its role (`watchAccountRoles`).
    let guestRenewal: ReturnType<typeof setTimeout> | undefined;
    const writesAsGuest = (): boolean => {
      const regs = registersOf(app);
      return page.role !== 'owner' && guestWritesOf(regs) !== null && accountRoleOf(regs, page.accountId) === null && orgGroupRolesOf(regs).size === 0;
    };
    renewGuest = async () => {
      if (app.status.phase === 'closed' || !page.accountId || app.isMember() || !writesAsGuest()) return;
      const renewIn = (ms: number): void => {
        clearTimeout(guestRenewal);
        guestRenewal = setTimeout(() => { void renewGuest().catch(() => {}); }, ms);
        (guestRenewal as { unref?: () => void }).unref?.();
      };
      let signedIn: Awaited<ReturnType<typeof attestation>>;
      try { signedIn = await attestation(); } catch (error) {
        // Offline as the last one ran out: without another, the writes of this visit would be refused from then on
        if (unreachable(error as Caught)) renewIn(30_000);
        return;
      }
      if (!signedIn) return;
      // A guest's writes carry a name only once it kept one here; otherwise it writes anonymously
      const displayName = await names.guestName();
      app.writeAsGuest({ accountId: page.accountId, attestation: signedIn, ...(displayName !== undefined ? { displayName } : {}) });
      renewIn(Math.max(30_000, signedIn.expiresAtMs - Date.now() - 120_000));
    };
    const account = page.accountId;
    if (!app.isMember() && account && !page.invite) {
      if (!skipPreJoinSync && writesAsGuest()) {
        await renewGuest();
        // A guest whose account an administrator gives a role (say, the page's agent, for something
        // only members reach) joins at once, as its next open would: live signals and tunnels
        // carry members only
        let joining = false;
        let stopNamed = () => {};
        const joinOnceNamed = (): void => {
          if (app.status.phase === 'closed') { stopNamed(); clearTimeout(guestRenewal); return; }
          if (joining || app.isMember() || writesAsGuest()) return;
          joining = true;
          void (async () => {
            const displayName = await names.joinName();
            await app.join({ accountId: account, attestation: await signIn(), ...(displayName !== undefined ? { displayName } : {}) });
          })().catch(() => {}).finally(() => { joining = false; if (app.isMember() || app.status.phase === 'closed') { stopNamed(); clearTimeout(guestRenewal); } });
        };
        const stopChange = app.onChange(joinOnceNamed), stopStatus = app.onStatus(joinOnceNamed);
        stopNamed = () => { stopChange(); stopStatus(); };
        // The role may have arrived while the guest sign-in was under way, before the subscription
        joinOnceNamed();
      } else {
        // The join carries the name this person shows here (none when they stay anonymous)
        const displayName = await names.joinName();
        // Somebody an administrator removed joins no more; on an open page they read like anyone
        const signedIn = await attestation().catch((error: { code?: string }) => { if (error?.code === 'account_removed') return null; throw error; });
        if (signedIn) {
          try {
            await app.join({ accountId: account, attestation: signedIn, ...(displayName !== undefined ? { displayName } : {}) });
            if (skipPreJoinSync) {
              if (app.isMember()) await store.put(PAGE_OPENED_KEY, textEncoder.encode(encodeLogWire({ page, genesis })));
              else await catchUp();
            }
          } catch (error) {
            if (!skipPreJoinSync) throw error;
            // If this identity was already admitted on the log (e.g. reused store) or join was refused,
            // fall back to the standard sync path so status/standing reflect the log accurately.
            await catchUp();
            if (!app.isMember()) throw error;
          }
        } else if (skipPreJoinSync) {
          await catchUp();
        }
        // A page that requires approval keeps the device as a join request until an admitter lets it in
        joined = app.isMember();
      }
    }
    // `superseded`: which standard program refs count as replaced (a test's history; default this
    // Chronolog's)
    const bindTopics = async (options: { readonly superseded?: Superseded } = {}) => {
      if (!app.can('bind')) return;
      if (builders && Object.hasOwn(topics ?? {}, '$builders')) throw new Error('PAGE_BUILDERS_RESERVED');
      const superseded = typeof options?.superseded === 'function' ? options.superseded : undefined;
      await bindPageTopics(app, { cas: app.cas, imports, topics, ...(superseded ? { superseded } : {}) });
      // Keep an existing policy and sanctions. Resolve the governance program
      // exclusively from the shipped standard library, never page imports.
      if (normalizedBuilders && !app.session.authority?.latest().registers.bindings.has('$builders')) {
        await bindPageTopics(app, { cas: app.cas, imports: { 'page/builders': PAGE_BUILDERS_PROGRAM }, topics: {
          $builders: { module: 'page/builders', initialState: normalizedBuilders },
        } });
      }
    };
    // Seed a copy (or finish seeding one) before the app's own programs are bound. Passing the
    // page's target topic bindings lets `seedForkLog` bind public topics directly to the current
    // modules (preserving seeded state/config) in one authority fact, avoiding a follow-up rebind pass.
    const hasPageTopics = Object.keys(topics ?? {}).length > 0;
    const forkTargetBindings = seed && hasPageTopics && app.can('bind')
      ? await pageTopicBindings(app, { cas: app.cas, imports, topics }) : null;
    const pendingForkSeed = seed !== null || (app.can('bind') && Boolean(await store.get(`tendriller/fork-seed/${genesis.logId}`)));
    const seeding = pendingForkSeed && app.can('bind')
      ? await (await import('./log-forks.ts')).seedForkLog(app, store, seed, { contentImports, bindLayout: !hasPageTopics, targetBindings: forkTargetBindings }) : null;
    // A fresh template can submit these bindings with its OS. Copies need
    // their seed layout first. A retry opens an existing log and binds normally.
    const initialBindings = deferInitialBindings && created && !seed && !builders && app.can('bind')
      ? await pageTopicBindings(app, { cas: app.cas, imports, topics }) : undefined;
    const bound = initialBindings ? Promise.resolve() : bindTopics();
    if (newHome) {
      bound.catch(error => { mark('log-page:background-failed', { step: 'bind-topics', ...failureOf(error, 'failed') }); });
      await Promise.race([firstSync, untilSeated(app, accountId)]);
    } else await bound;
    await seeding?.finish?.();
    // An unowned transitory shared room opened without a fork seed (e.g. direct navigation on a
    // clean room) still needs open guest reads & writes on its public domains (normally already in
    // `initialAuthority` at genesis; this batched fallback covers resumed opens).
    if (created && !seed && page.room?.transitory === true && app.can?.('admin')) {
      const { publicAccessAssertions: pubAssertions } = await import('./log-forks.ts');
      const needed = pubAssertions({
        openRead: app.openRole === null,
        anyoneWrites: true,
        open: publicParts(app.genesis),
        existingRoles: app.roles(),
        existingGrants: app.grants(),
      });
      if (needed.length > 0) await submitAssertions(app, needed);
    }
    // Link a private page to the owner's Home, so a new device of the account opens it through Home.
    // The host's `log/page` answer names the stored seal's keyring and inbox (`homeSeal`): when the
    // log agrees with it, linking needs no request of its own
    const homeSeal = givenHomeSeal ?? (async (body?: HomeSeal & { readonly replaces: string | null }) => {
      const res = await pageFetch(new URL('_tendril/log/home-seal', base), body === undefined ? {} : {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!res.ok) throw Object.assign(Error(`The page's Home seal failed (${res.status})`), { code: 'PAGE_HOME_SEAL_FAILED' });
      const answer = await res.json() as { seal?: HomeSeal | null } & Record<string, unknown>;
      return body === undefined ? answer.seal ?? null : answer;
    }) as HomeSealRoute;
    // The owner's Home log through the page's host (`_tendril/log/home/*`; an agent's own route to
    // it, `homeSource`): the page follows its list. A team's page and the team's Home follow the
    // team's roster log too (`_tendril/log/roster/*`, `rosterSource`)
    const homeSource = givenHomeSource ?? homeDelegationSource(base, pageFetch);
    const rosterSource = givenRosterSource ?? rosterDelegationSource(base, pageFetch);
    const closed = () => app.status.phase === 'closed';
    const askPage = () => (pageInfo ? pageInfo() : fetchPageLog(base, { fetch: doFetch, signal }));
    /** Link the page to Home and its team's roster. Answers whether that waits for something. */
    const linkWaits = async (info: PageLogInfo): Promise<boolean> => {
      // The owner's Home may be made, or publish its inbox key, only after this page opened
      const coming = Boolean(info?.homeComing);
      if (!info?.homeInbox && !info?.homeLogId && !info?.rosterLogId) return coming;
      const home = info.homeLogId ? { logId: info.homeLogId, source: homeSource } : null;
      const roster = info.rosterLogId ? { logId: info.rosterLogId, source: rosterSource, ...(info.ownerTeamId ? { teamId: info.ownerTeamId } : {}) } : null;
      // Home's keyrings are owners: only a device that governs the page links it. The owner's devices
      // wait to govern; an agent links only the page it created, until it gives it to its owner
      const out = await linkPageToHome(app, { homeInbox: info.homeInbox, seal: homeSeal, sealHint: info.homeSeal, home, roster, expectAdmin: info.role === 'owner' });
      // Also while Home (or the team's roster) has not published its list yet, as in the moment after Home is made
      return coming || [out, out?.delegation, out?.roster].some(part => part?.pending === true);
    };
    // What the host offers now. One it keeps only until Home opens the page ends as soon as Home does;
    // answers whether that is a moment away: Home's keyring is on the log, its keys still on their way
    const keepCentral = async (info: PageLogInfo): Promise<boolean> => {
      const linked = info.centralAccess?.untilLinked === true && app.keyrings({ scope: 'home' }).length > 0;
      const { centralAccess } = linked ? await askPage() : info;
      await syncCentralAccess(app, centralAccess);
      return linked && centralAccess?.untilLinked === true;
    };
    // A device that joined a moment ago links once its own keys arrive (it seals them to Home's keyring)
    let linkRetry: Promise<void> | null = null;
    const linkLater = (info: PageLogInfo): void => {
      linkRetry ??= (async () => {
        let latest = info, central = info.centralAccess?.untilLinked === true;
        // Exponential backoff (3 s -> 6 s -> 12 s -> 24 s -> 48 s -> 60 s cap) instead of 200 fixed 3 s polls.
        const maxAttempts = 20;
        for (let tries = 0; tries < maxAttempts && !closed(); tries++) {
          // A Home on its way is one a person is setting up now: look again sooner than for the rest
          const delayMs = Math.min(latest.homeComing ? 15_000 : 60_000, 3_000 * (2 ** Math.min(tries, 5)));
          await new Promise(resolve => { (setTimeout(resolve, delayMs) as { unref?: () => void }).unref?.(); });
          if (closed()) break;
          // What the host said before Home had its inbox key never gets it: ask again
          if (latest.homeComing) latest = await askPage().catch(() => latest);
          const waits = await linkWaits(latest).catch(() => false);
          if (central && app.keyrings({ scope: 'home' }).length) await step('central-access', async () => { central = await keepCentral(latest); });
          else if (!waits) break;
          if (!waits && !central) break;
        }
        linkRetry = null;
      })();
    };
    const linkHome = async (info: PageLogInfo): Promise<void> => { if (await linkWaits(info)) linkLater(info); };
    // Keeping the log in step with the host's page record is housekeeping, done once the device is
    // open: the agents' and the owner's roles (a refusal, say a role only the creator may change,
    // never keeps the page from opening; the next open, or `refreshRoles`, tries again), the Home
    // link and the Home and roster cuts, central access, and invites that were withdrawn, expired
    // or used up (they no longer carry the page keys). These write the page's authority one after
    // another; stating the app's definition to the host runs beside them. A step that fails is
    // reported (`background`, and a `log-page:background-failed` timeline mark), never thrown.
    const failures: PageStepFailure[] = [];
    const step = async (name: string, run: () => unknown): Promise<void> => {
      try { await run(); } catch (error) {
        if (app.status.phase === 'closed') return;
        const failure = { step: name, ...failureOf(error, 'failed') };
        failures.push(failure);
        mark('log-page:background-failed', failure);
      }
    };
    let handoverDeferred = Boolean(deferHandover);
    const keepInStep = async (info: PageLogInfo): Promise<void> => {
      if (info.agents) await step('agent-roles', () => syncAgentRoles(app, info.agents, info.hosted));
      if (info.owner) await step('owner-role', () => syncOwnerRole(app, info.owner));
      await step('invited-accounts', () => nameInvitedAccounts(app));
      await step('home-link', () => linkHome(info));
      if (info.owner && !handoverDeferred) await step('owner-handover', () => giveAwayAgentCreation(app, info.owner));
      // Central access: admit the host's keyring the owner is offered (or remove a withdrawn one)
      await step('central-access', async () => { if (await keepCentral(info)) linkLater(info); });
      await step('invite-keyrings', () => retireInviteKeyrings(app));
    };
    const stateIt = async (): Promise<void> => {
      if (!definition || (page.role !== 'owner' && page.role !== 'agent')) return;
      // Best effort: an agent without the manage scope is refused, and hosted MCP then has none.
      // The host names the digest of the definition it holds (`definitionDigest`): the same one is not sent again
      const plain = interfaceOf(definition);
      const state = stateDefinition ?? (async (body: { readonly definition: PageInterface }) => {
        const res = await pageFetch(new URL('_tendril/log/definition', base), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        if (!res.ok) throw Object.assign(Error(`Stating the application definition failed (${res.status})`), { code: 'PAGE_DEFINITION_REFUSED' });
      });
      if (!page.definitionDigest || page.definitionDigest !== await definitionDigest(plain)) await state({ definition: plain });
    };
    const background = Promise.all([
      step('definition', stateIt),
      (async () => {
        // (Chronolog's sync never throws: it keeps what failed as `status.syncError` and retries)
        // A write waiting for new access keys (`EPOCH_EXPIRED`, `EPOCH_ROTATION_REQUIRED`) is pending, not a failure
        if (warm || following) await step('sync', async () => { await (following ?? catchUp()); if (app.status.syncError && !KEYS_UPDATING.test(app.status.syncError)) throw Error(app.status.syncError); });
        // A member whose chosen name changed (here, on another page, in Home) puts it on the log, once per change
        await step('name', () => names.sync());
        await keepInStep(firstSeal ? { ...page, homeSeal: firstSeal } : page);
      })(),
    ]).then(() => ({ failures: failures.slice() }));
    // A join that others never counted leaves this device in without a key: it joins again
    if (account && !page.invite && !allPublic(genesis)) void step('join-again', () => joinAgainWithoutKeys(app, async () => {
      const displayName = await names.joinName();
      await app.join({ accountId: account, attestation: await signIn(), ...(displayName !== undefined ? { displayName } : {}) });
    }));
    let handoverDone: Promise<void> | null = null;
    const finishHandover = async () => {
      handoverDeferred = false;
      return handoverDone ??= (async () => {
        await background;
        if (app.status.phase === 'closed' || !page.owner) return;
        await step('owner-handover', () => giveAwayAgentCreation(app, page.owner));
      })();
    };
    // Ask the host again whom the page's roles belong to (after a claim, or a change of grants)
    const refreshRoles = async () => {
      await background;
      if (!app.can('admit')) return;
      const now = await askPage();
      if (now.agents) await syncAgentRoles(app, now.agents, now.hosted);
      if (now.owner) await syncOwnerRole(app, now.owner);
      await nameInvitedAccounts(app);
      await linkHome(now).catch(() => null);
      await app.sync(); // Hears what Home and the team's roster say now
      if (now.owner && !handoverDeferred) await giveAwayAgentCreation(app, now.owner);
      if (await keepCentral(now).catch(() => false)) linkLater(now);
      await retireInviteKeyrings(app).catch(() => {});
    };
    /** Open the log at the host with what was written here (`gather`): all of it, or an error that says what the host refused. `closes`: the session closes after it. */
    const handIn = async ({ closes = false }: { readonly closes?: boolean } = {}): Promise<void> => {
      if (gathered === null) return;
      await background;
      // Until all of it is there, another call goes on with what is left
      const content = toHandIn ??= gathered();
      app.session.setOnline(true);
      const together = await (app.session as LogSession & { publishTogether(also: { readonly content: readonly string[] }): Promise<number> }).publishTogether({ content });
      // The host has all of it. A session that closes now has nothing to ask it any more
      if (together > 0 && closes) { gathered = null; return keepOpened(); }
      app.setOnline(true);
      // Too much for one request, or refused: the log opens with its first facts, and the rest goes by itself
      if (together === 0) {
        if (unopened) await host.openLog({ genesis: app.genesis, entries: begins!.map(given => ({ domain: 'authority', ...given })) } as Parameters<typeof host.openLog>[0]);
        unopened = false;
        await app.sync();
        if (content.length > 0) await app.session.publishContent(content);
      }
      unopened = false;
      for (let tries = 1; app.session.pendingCount > 0; tries++) {
        const { rejected: [refusal] } = await app.session.publishPending();
        if (refusal && (tries === 3 || app.session.pendingCount === 0)) {
          throw Object.assign(Error(`The page's log did not take its first data (${refusal.code}${refusal.reason ? `: ${refusal.reason}` : ''})`), { code: 'PAGE_LOG_SETUP_REFUSED' });
        }
      }
      gathered = null;
      await keepOpened();
    };
    return { app, ice, created, joined, identity, accountId, page, ...(gathers ? { handIn } : {}), ...(initialBindings ? { initialBindings } : {}), ...(restored ? { restored } : {}), bindTopics, bound, refreshRoles, finishHandover, inviteEmail, inviteSignIn, departures, names, background, ...(page.accountId ? { signIn } : {}) };
  } catch (error) {
    await app.close().catch(() => {});
    throw error;
  }
}

/** Until the log has the secret this device made for its person's seat: its first write on a log it created, which the next ones follow. */
function untilSeated(app: LogApplicationSession, accountId: string | null): Promise<void> {
  return new Promise(resolve => {
    let stopChange = () => {}, stopStatus = () => {};
    const look = (): void => {
      if (app.status.phase !== 'closed' && app.session.authority?.latest().registers.seats.get(accountSubject(accountId ?? ''))?.changing === undefined) return;
      stopChange(); stopStatus();
      resolve();
    };
    stopChange = app.onChange(look); stopStatus = app.onStatus(look);
    look();
  });
}

/**
 * The digest the host keeps of a stated definition (server/src/log-definition.ts): SHA-256 of its
 * JSON, in hex, as the device sends it.
 */
async function definitionDigest(plain: PageInterface): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', textEncoder.encode(JSON.stringify(plain))));
  return bytesHex(bytes);
}

/**
 * The serializable interface of an application definition: its id, version, commands and queries.
 */
export function interfaceOf(definition: unknown): PageInterface {
  const { id, version, commands, queries } = definition as PageInterface;
  return JSON.parse(JSON.stringify({ id, version, commands, queries }));
}

function bytesHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export { PAGE_CHECKPOINTS, PAGE_HOST_SETTLEMENT };
