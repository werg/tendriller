import { readLogAnswer } from './log-edge';
import { CHRONOLOG_PROTOCOL, admitKeyringAs, assertionOf, createAuthorityEntry, decodeEntry, principalOfSubject, readEntry } from './log-authority';
import { NotarySignalRoom } from './notary-signals';
import { HELD_DEVICES_MAX, mirrorObjectAuthority, openStatelessLogHost, type PageLogHost, serviceIdentityForPage, setSignalLease, notaryPageState, setNotaryPageState, invalidateNotaryPage, relayAuthorityMark } from './notary-log';
import { anchorDutyDue, handleFinalitySetting, hostAnchorsLog, hostInterval, noteAnchorDue, pageFinality, recordLogFinality, refuseSettlement, runAnchorDutyIfDue, testSettlementWindows } from './log-anchors';
import { createPureR2LogStore, createReadOnlyR2LogStore, notaryLogBytes } from './log-r2-store';
import type { BytesStore } from '@chronolog/peer-session/kernel';
import { forSignalSocket } from '../../contract/signal-delivery.ts';
import { findSourceCommit } from '../../contract/source-commits.ts';
// Page-owner, attestation and ephemeral relay operations beside the Worker/R2 log service.

import {
  createLog,
  createLogIdentity,
  createLogServiceHandler,
  decodeCompactContentQuery,
  encodeCompactContentQuery,
  capable,
  groupAdmits,
  LogSession,
  sealGroupLockbox,
  decodeLogValue,
  decodeLogWire,
  deviceSubjectOf,
  encodeLogValue,
  encodeLogWire,
  LOG_SERVICE_MAX_BODY_BYTES,
  LOG_SERVICE_METHODS,
  LOG_SIGNAL_PROTOCOL,
  LOG_WIRE_TYPE,
  openLogServiceHost,
  type AuthorityAssertion,
  type DomainLogGenesis,
  type LogPrincipalIdentity,
  type RelayedSignal,
  type LogServiceApi,
  type LogServiceHost,
  type LogServiceMethod,
} from '@chronolog/peer-session/log-service';
import { knownPageBuiltins, pageBuiltins } from './log-builtins';
import { accountActive, authenticateLocalPage, currentPrincipal, isLinkGatedRoom, isTransitoryRoom, requireNotRemoved, type PagePrincipal, type Principal } from './access';
import { ephemeralExpiry } from './lifetime';
import type { RoomStyle, RoomVisibility } from './owner-pages';
import { HttpError, json, readJson } from './http';
import { cachedAccountEntitlements } from './billing/entitlements';
import { PLANS } from './billing/plans';
import { requireWritesOpen } from './service-state';
import { agentLogUrls } from './agent-log-route';
import { logServiceOriginRule, publicBase } from './urls';
import { hexToBytes } from '../../contract/codec.ts';
import { HOME_KEYRING_ROLE, HOME_KEYRING_SCOPE, homeInboxId, keyringIdentity } from '../../contract/keyring.ts';
import { noteEventWrite } from './mcp-events';
import { notifyPageLogWrite, openWaits } from './mcp-wait-hold';
import type { Tendril } from './tendril';
import { DEFAULT_BRANCH, type LogBranchState } from './branch-delivery';
import type { BranchPolicyLike } from '@chronolog/peer-session/kernel';
import { admitPageTraffic } from './traffic-budget';
import { isLogAdministrator } from './branch-delivery';
import { accountVerifiedGroups, GROUP_ID_RE, endedVisit, endedVisitError, handleDepartures, invitedAccounts, namedOrgGroups, noteLetIn, type GroupRole, type PageGroupRule } from './groups/org-groups';
import { endedMemberships, noteInvited } from './groups/org-members';

/** Organization groups one join attestation names at most (Chronolog's `MAX_ATTESTED_GROUPS`). */
const ATTESTED_GROUPS_MAX = 64;
import { agentLogAccounts } from './agent-grants';
import { assistantLogAccounts } from './assistant-access';
import { agentNameInfo, handlePageName, pageNameInfo } from './page-names';
import { handleDefinition, statedDefinitionDigest } from './log-definition';
import { noteTeamHomeLog } from './home-tendrils';
import { HOME_SETUP_KEY } from '../../contract/home-setup.ts';
import { deviceBrowsers, holdOwnerDevices, noteDeviceBrowser } from './device-browsers';
import { removedAccountsOf } from './removed-accounts';
import { handleBootstrapRelease, handleLogAssets, noteLogAuthorityChange, servePageLogReleases } from './log-publications';
import { accountPrincipal } from './shared-files';
import { CENTRAL_KEYRING_ROLE, CENTRAL_KEYRING_SCOPE, centralAccessOffer, centralAccessStatus, centralKeysForJoin, forgetCentralKey, handleCentralAccess, noteCentralAuthority, prepareCentralKeys, type CentralOffer } from './central-access';
import { knownPageOwner, pageOwner } from './host-keys';
import { catchUpTeamRoster, delegatedAccounts, delegationSummary, handleDelegationSourceLog, homeOfPage, noteHomeDelegation, rosterLogIdOfPage, scheduleHomeDelegationPush } from './home-delegation';
import { ROSTER_PAGE_ROLE, TEAM_ROSTER_ALIAS, teamRosterLogId, type RosterRole } from './team-roster';
import { noteGuardianRequests } from './home-guardians';
import { AGENTS_GROUP, inviteSignsIn, LEVEL, OWNERS_GROUP, PAGE, SIGNED_IN, accountSubject, accountOfDevice, accountPageRole, administers, cachedGenesis, knownGenesis, memberAccountIds, reconcileMembershipStatements, registersParanoid, openReads, openRolesOf, openWrites, groupsNamedBy, orgGroupGrantsOf, ownerGrantOf, pageGrantsTo, pageMembers, strongestRole, type AuthorityRegisters } from './log-authority';

/** What this tier runs: every Log Service rule, on the page's own Durable Object. */
export function logServiceCapabilities() {
  return {
    v: 2,
    tier: 'worker' as const,
    methods: [...LOG_SERVICE_METHODS],
    hosting: 'persistent' as const,
  };
}

/** Calls that put a log on the page: its signed-in owner's alone, while the page has none. */
const OWNER_METHODS: ReadonlySet<string> = new Set<LogServiceMethod>([
  'openLog',
]);
const LOG_KEY = 'log_service_log';
/** A log an administrator deleted from the page (`deleteLog`): no device restores it. */
const DELETED_LOG_KEY = (logId: string) => `log_deleted:${logId}`;
const LAST_DELETED_LOG_KEY = 'log_deleted_last';
/** Calls that give the page back a log its host lost, from a device holding its history (Chronolog `restoreLog`). */
const RESTORE_METHODS: ReadonlySet<string> = new Set<LogServiceMethod>(['giveCopy']);
const LOG_ID_RE = /^[0-9a-f]{64}$/u;

/**
 * The page log its host lost, which a device that kept its whole history restores
 * (`LogApplicationSession.restoreHost`): the log the page's tombstone names after its host copy
 * was deleted (page-archive.ts), while the page has no log. Null when there is none to restore.
 */
export function pageLogToRestore(tendril: Tendril): string | null {
  if (tendril.db.get<string | null>(LOG_KEY, null) !== null) return null;
  const lost = tendril.db.get<{ log_id?: string | null } | null>('tombstone', null)?.log_id ?? null;
  return lost !== null && !tendril.db.get<boolean>(DELETED_LOG_KEY(lost), false) ? lost : null;
}

/**
 * Set aside the log the host lost, for good (its owner starts the page over): it is treated as a
 * log its administrators deleted, so no device restores it and `log/page` names it as
 * `deletedLogId` (a device that kept it opens a new log instead). Returns its id, or null when
 * there is none to restore.
 */
export function abandonLostLog(tendril: Tendril): string | null {
  const lost = pageLogToRestore(tendril);
  if (lost === null) return null;
  tendril.db.set(DELETED_LOG_KEY(lost), true);
  tendril.db.set(LAST_DELETED_LOG_KEY, lost);
  forgetCentralKey(tendril);
  return lost;
}

/**
 * Why restoring `logId` onto this page is refused, or null. A page has one log: a restore brings
 * back the one it lost (its tombstone's, or the log it still names when its store lost the log),
 * never a log its administrators deleted, and never a second log beside the page's own. Chronolog
 * checks the rest: the history is the log's own (its genesis hashes to the log id, every fact and
 * anchor statement verifies), and only an owner or administrator of the restored log opens it
 * (`completeRestore`).
 */
function refuseRestore(tendril: Tendril, logId: string): string | null {
  const current = tendril.db.get<string | null>(LOG_KEY, null);
  if (current !== null && current !== logId) return 'this page has another log';
  if (tendril.db.get<boolean>(DELETED_LOG_KEY(logId), false)) return "the page's administrators deleted this log";
  const lost = pageLogToRestore(tendril);
  if (current === null && lost !== null && lost !== logId) return 'this page lost another log';
  if (current === null && opening.has(tendril)) return 'the page log is busy; retry';
  return null;
}

/** A restore call's request, once the log it restores may come back to this page (`refuseRestore`). */
async function checkRestoreCall(tendril: Tendril, req: Request, method: LogServiceMethod): Promise<{ request: Request; logId: string; lastStep: boolean } | Response> {
  const bytes = await readBoundedBytes(req, LOG_SERVICE_MAX_BODY_BYTES);
  if (bytes === null) return wire(413, { error: 'LOG_BODY_TOO_LARGE' });
  let args: unknown;
  try { args = decodeLogValue(bytes); } catch { return wire(400, { error: 'LOG_WIRE_MALFORMED: the body cannot be read' }); }
  if (!Array.isArray(args)) return wire(400, { error: `LOG_WIRE_MALFORMED: ${method} takes an argument list` });
  const logId = args[0];
  if (typeof logId !== 'string' || !LOG_ID_RE.test(logId)) return wire(400, { error: 'LOG_WIRE_MALFORMED: a restore names its log' });
  const refused = refuseRestore(tendril, logId);
  if (refused !== null) return wire(409, { error: `RESTORE_REFUSED: ${refused}` });
  const lastStep = (args[2] as { body?: { end?: string } } | undefined)?.body?.end === 'log';
  return { request: new Request(req.url, { method: 'POST', headers: { 'content-type': LOG_WIRE_TYPE }, body: bytes as BodyInit }), logId, lastStep };
}

/** A restored log is the page's again: its releases are served once their files are stored, and its members mirrored. */
async function noteRestoredLog(tendril: Tendril, logId: string): Promise<void> {
  tendril.db.set(LOG_KEY, logId);
  const service = logServiceHost(tendril).service;
  const [regs, genesis] = await Promise.all([service.authorityRegisters(logId), cachedGenesis(service, logId)]);
  noteLogAuthorityChange(tendril, { releases: new Map(), routes: new Map() }, regs);
  noteMemberAccounts(tendril, genesis, regs);
  noteOpenRoles(tendril, openRolesOf(regs));
  noteOrgGroupRules(tendril, regs);
  noteCentralAuthority(tendril, regs);
  await noteTeamHomeLog(tendril.env, tendril.tid, tendril.db.get(HOME_SETUP_KEY, null), logId);
}


const signalRooms=new WeakMap<Tendril,NotarySignalRoom>();
function signalRoom(t:Tendril) { let r=signalRooms.get(t); if(!r)signalRooms.set(t,r=new NotarySignalRoom()); return r; }
/** The signals on `topic` that the page's relay still holds for `signerId`, for a session inside the page's object. */
export async function heldSignals(t: Tendril, signerId: string, topic: string): Promise<{ ring: string; cursor: number; signals: readonly RelayedSignal[] }> {
  const held = await signalRoom(t).read(signerId, null, async () => null);
  return { ...held, signals: held.signals.filter(signal => signal.topic === topic) };
}
const hosts = new WeakMap<Tendril, PageLogHost>();
const opening = new WeakSet<Tendril>();

// ── The relay, served from the page object's memory without a log transaction per call ──

/** How long the relay host trusts its copy of the log's head before reading it again from R2: less than the grace its files keep once replaced (Chronolog, 10 minutes). */
const SIGNAL_HEAD_TTL_MS = 8 * 60_000;
interface SignalHost { host: LogServiceHost; loadedAt: number; mark: string | undefined; appended: WeakMap<Uint8Array, RelayedSignal>; removed?: ReadonlySet<string> }
const signalHosts = new WeakMap<Tendril, SignalHost>();
/** The latest authority mark the Worker named (`relayAuthorityMark`): a relay host loaded under another is stale. */
const authorityMarks = new WeakMap<Tendril, string>();

/** The accounts a Worker request last named whose membership of an organization ended, with nothing left on the page. */
const endedAccounts = new WeakMap<Tendril, ReadonlySet<string>>();
/** Whom the relay serves nothing: accounts named so, and accounts an administrator removed (`SignalHost.removed`). */
const outOfRelay = (tendril: Tendril, relay: SignalHost, accountId: string | undefined): boolean =>
  accountId !== undefined && (endedAccounts.get(tendril)?.has(accountId) === true || relay.removed?.has(accountId) === true);

/** A Worker request or notice named the authority it last committed, and the accounts the relay serves no more (`relayAuthorityMark`). */
export function noteAuthorityMark(tendril: Tendril, named: string | null): void {
  if (named === null) return;
  const [mark = '', ...ended] = named.split(' ');
  endedAccounts.set(tendril, new Set(ended));
  if (mark === '' || authorityMarks.get(tendril) === mark) return;
  authorityMarks.set(tendril, mark);
  const held = signalHosts.get(tendril);
  if (held !== undefined && held.mark !== mark) signalHosts.delete(tendril);
}

/**
 * A read-through copy of the R2 log store in the object's memory, for the relay's calls only: they
 * read the log's head (genesis, authority) to authorise a frame or a reader, and write nothing.
 */
function cachedHeadStore(inner: BytesStore, cache: Map<string, Uint8Array | null>): BytesStore {
  const refuse = (): never => { throw new Error('SIGNAL_HOST_READ_ONLY'); };
  return {
    async get(key) {
      if (!cache.has(key)) cache.set(key, (await inner.get(key))?.slice() ?? null);
      return cache.get(key)?.slice() ?? null;
    },
    async getMany(keys) {
      const missing = keys.filter(k => !cache.has(k));
      if (missing.length > 0) {
        const got = await inner.getMany!(missing);
        missing.forEach((k, i) => cache.set(k, got[i]?.slice() ?? null));
      }
      return keys.map(k => cache.get(k)?.slice() ?? null);
    },
    put: refuse,
    compareAndSwap: refuse,
    delete: refuse,
    async putMany(entries) { if (entries.length > 0) refuse(); },
    async deleteMany(keys) { if (keys.length > 0) refuse(); },
    async conditionalBatch(_condition, changes) { if (changes.length > 0) refuse(); return true; },
    keys: prefix => inner.keys!(prefix),
    iteratePrefix: (prefix, options) => inner.iteratePrefix!(prefix, options),
  };
}

function heldSignalHost(tendril: Tendril): SignalHost | null {
  const held = signalHosts.get(tendril);
  return held !== undefined && tendril.now() - held.loadedAt < SIGNAL_HEAD_TTL_MS ? held : null;
}

/**
 * The host behind the page's signal sockets (the frames they relay, the `$log` notices they push): Chronolog's service over a
 * memory copy of the log's head, so it checks frames, readers and listeners without a log
 * transaction. It reads R2 once per wake, not once per frame, and again after `SIGNAL_HEAD_TTL_MS`,
 * when a Worker request names another authority mark (`noteAuthorityMark`), or when the object
 * itself writes an authority change (`dropSignalHost`). Accepted frames go to the page's ring.
 */
async function signalHost(tendril: Tendril, logId: string): Promise<SignalHost> {
  const relay = heldSignalHost(tendril) ?? openSignalHost(tendril);
  relay.removed ??= removedAccountsOf(await relay.host.service.authorityRegisters(logId));
  return relay;
}
function openSignalHost(tendril: Tendril): SignalHost {
  const cache = new Map<string, Uint8Array | null>();
  const host = openLogServiceHost({
    identity: serviceIdentityForPage(tendril.env, tendril.tid),
    origins: logServiceOriginRule(tendril.env),
    // One snapshot of the log for this host's life, so its keys cost one read of the manifest, not one each
    store: cachedHeadStore(createReadOnlyR2LogStore(tendril.env, tendril.tid), cache),
    now: () => tendril.now(),
    autoVote: false,
    suspendedAccount: (_logId, accountId) => isUngrantedAccount(tendril, accountId) || outOfRelay(tendril, next, accountId),
  });
  const next: SignalHost = { host, loadedAt: tendril.now(), mark: authorityMarks.get(tendril), appended: new WeakMap() };
  host.service.signalListener = (logId, signal) => {
    const item = signalRoom(tendril).append(signal);
    const frame = (signal.payload as { f?: unknown } | null)?.f;
    if (frame instanceof Uint8Array) next.appended.set(frame, item);
    void pushSignal(tendril, logId, item);
  };
  signalHosts.set(tendril, next);
  return next;
}

/** Whether a socket's relayed frame can skip refreshing the object's projections from R2: its host's copy of the head is fresh. */
export function signalHostWarm(tendril: Tendril): boolean {
  return heldSignalHost(tendril) !== null;
}

/** The object wrote an authority change: the relay reads the log's head again before it relays or pushes more. */
export function dropSignalHost(tendril: Tendril): void {
  signalHosts.delete(tendril);
}

/** Drop the cached host for a destroyed Durable Object so a recreated DO never reuses stale state. */
export function evictLogServiceHost(tendril: Tendril): void {
  hosts.delete(tendril);
  signalRooms.delete(tendril);
  signalHosts.delete(tendril);
  authorityMarks.delete(tendril);
  opening.delete(tendril);
}

function wire(status: number, body: unknown): Response {
  return new Response(encodeLogValue(body) as BodyInit, { status, headers: { 'content-type': LOG_WIRE_TYPE, 'cache-control': 'no-store' } });
}

/** The log service's wire codec and answers, for host code that relays log calls (home-delegation.ts). */
export const logWire = { encode: encodeLogWire, decode: decodeLogWire, encodeValue: encodeLogValue, decodeValue: decodeLogValue, wireType: LOG_WIRE_TYPE, decodeCompactContentQuery, response: wire };
export type { LogServiceMethod };

/** One log service call on this page's log, among `methods` only (a trusted contact's route, home-guardians.ts). */
export async function servePageLogCall(tendril: Tendril, method: LogServiceMethod, args: readonly unknown[], methods: readonly LogServiceMethod[], accept: string | null = null): Promise<Response> {
  const handler = createLogServiceHandler(logServiceHost(tendril), { prefix: '/log', methods: [...methods] });
  if (method === 'getContent') {
    const qs = encodeCompactContentQuery(
      String(args[0] ?? ''),
      Array.isArray(args[1]) ? (args[1] as string[]) : [],
      args[2] as { encodings?: readonly string[]; closure?: boolean } | undefined,
    );
    const res = await handler(new Request(`https://tendril.internal/log/getContent?protocol=${CHRONOLOG_PROTOCOL}&${qs}`, {
      method: 'GET',
      headers: accept ? { accept } : {},
    }));
    return res ?? wire(404, { error: `LOG_METHOD_UNKNOWN: ${method}` });
  }
  const headers = { 'content-type': LOG_WIRE_TYPE, ...(accept ? { accept } : {}) };
  const res = await handler(new Request(`https://tendril.internal/log/${method}?protocol=${CHRONOLOG_PROTOCOL}`, { method: 'POST', headers, body: encodeLogValue(args) as BodyInit }));
  return res ?? wire(404, { error: `LOG_METHOD_UNKNOWN: ${method}` });
}

async function readBoundedBytes(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  const declaredHeader = req.headers.get('content-length');
  if (declaredHeader !== null) {
    const declared = Number(declaredHeader);
    if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) return null;
  }
  const body = req.body;
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

// ── Live signals: hibernating WebSockets the page pushes relayed signals to ──

const SIGNAL_TAG = 'log-signals';
/** Signal listeners one page holds at most. */
const MAX_SIGNAL_SOCKETS = 256;
/** How long a signal socket may stay open without its signed request before it gives way to others. */
const SIGNAL_AUTH_GRACE_MS = 10_000;
/** A signal socket's listener: its whole key (for `signalFor`) and its key id (`signalKeyId`: what pushed signals name). */
interface SignalSocketState { kind: typeof SIGNAL_TAG; logId: string; signerHex: string; signerId: string; ring: string }

export const isLogSignalSocket = (ws: WebSocket): boolean => ws.deserializeAttachment()?.kind === SIGNAL_TAG;

function signalSocketState(tendril: Tendril, ws: WebSocket): SignalSocketState | null {
  const value = ws.deserializeAttachment() as SignalSocketState | null;
  return value?.kind === SIGNAL_TAG && typeof value.signerHex === 'string' ? value : null;
}

/**
 * How long a page's D1 row says it has listeners (the Worker pushes it `$log` notices meanwhile), and
 * how long before its end the object renews it. The last listener to leave does not end it: a page
 * opened many times a day would write it each time. The first notice nobody hears does (`pushSignal`).
 */
export const SIGNAL_LEASE_MS = 12 * 60 * 60_000;
const SIGNAL_LEASE_RENEW_MS = 2 * 60 * 60_000;

const SIGNAL_LEASE_KEY = 'signal_lease_until';

/**
 * Keep the page's listener lease (one D1 write per `SIGNAL_LEASE_MS - SIGNAL_LEASE_RENEW_MS` at most:
 * the object stores when it ends, so one that slept between two listeners does not write it again).
 */
export async function holdSignalLease(tendril: Tendril): Promise<void> {
  const now = Date.now();
  if (tendril.db.get<number>(SIGNAL_LEASE_KEY, 0) > now + SIGNAL_LEASE_RENEW_MS) return;
  const until = now + SIGNAL_LEASE_MS;
  await setSignalLease(tendril.env, tendril.tid, until);
  tendril.db.set(SIGNAL_LEASE_KEY, until);
}

/** A notice found nobody listening: writers stop sending them until someone listens again. */
async function endSignalLease(tendril: Tendril): Promise<void> {
  if (openWaits(tendril) || tendril.ctx.getWebSockets(SIGNAL_TAG).length) return;
  const until = tendril.db.get<number>(SIGNAL_LEASE_KEY, 0);
  if (!until) return; // no lease: a push to a page nobody listens to costs D1 nothing
  tendril.db.del(SIGNAL_LEASE_KEY);
  // Only the lease seen here: one a new listener takes meanwhile ends later
  await tendril.env.ACCOUNTS.prepare('UPDATE tendrils SET signal_listeners_until=NULL WHERE id=? AND signal_listeners_until<=?').bind(tendril.tid, until).run();
}

/** When the object next renews its listener lease while sockets are open. */
export const signalLeaseRenewAt = (tendril: Tendril, now: number): number =>
  Math.max(now + 60_000, tendril.db.get<number>(SIGNAL_LEASE_KEY, 0) - SIGNAL_LEASE_RENEW_MS);

type SignalReader = Pick<LogServiceHost['service'], 'signalForMany'>;

/** Recheck all intended listeners against one authority snapshot per push. */
export async function signalViews(service: SignalReader, logId: string, principals: string[], item: RelayedSignal) {
  const views = await service.signalForMany(logId, principals.map(p => principalOfSubject(deviceSubjectOf(p))), item).catch(() => null);
  // Never pair a notice with a different listener if the reply is incomplete.
  return views?.length === principals.length ? views : principals.map(() => null);
}

/** How many authority changes one push rechecks through before it leaves delivery to the ring. */
const PUSH_RECHECKS = 3;

/** Push a relayed frame or a `$log` notice to the page's signal sockets it is for (a `$log` notice joins the ring, which a reconnecting socket catches up from). */
export async function pushSignal(tendril: Tendril, logId: string, signal: RelayedSignal): Promise<void> {
  if (signal.topic === '$log') { notifyPageLogWrite(tendril); noteEventWrite(tendril); }
  const room = signalRoom(tendril);
  const item = signal.topic === '$log' ? room.append(signal) : signal;
  let listeners: { ws: WebSocket; key: string }[] = [];
  let views: Awaited<ReturnType<typeof signalViews>> | null = null;
  // The authority changed while checking this push: check again under the new authority (a
  // listener it removed is refused there), rather than drop the frame for every listener
  for (let attempt = 0; attempt < PUSH_RECHECKS && views === null; attempt++) {
    listeners = [];
    for (const ws of tendril.ctx.getWebSockets(SIGNAL_TAG)) {
      if (ws.readyState !== WebSocket.READY_STATE_OPEN) continue;
      const state = signalSocketState(tendril, ws);
      if (state && state.logId === logId && forSignalSocket(item, state.signerId)) listeners.push({ ws, key: state.signerHex });
    }
    if (!listeners.length) {
      if (signal.topic === '$log') await endSignalLease(tendril).catch(() => undefined);
      return;
    }
    const relay = await signalHost(tendril, logId).catch(() => null);
    if (relay === null) { views = listeners.map(() => null); break; } // The log is gone
    const checked = await signalViews(relay.host.service, logId, listeners.map(listener => listener.key), item);
    // An account whose membership ended still reads by the log: the host stops telling it anything.
    // Skip loading authorityRegisters when no account on this page is ended or removed.
    const checkRevoked = (endedAccounts.get(tendril)?.size ?? 0) > 0 || (relay.removed?.size ?? 0) > 0;
    const regs = checkRevoked ? await relay.host.service.authorityRegisters(logId) : null;
    if (signalHosts.get(tendril) === relay) {
      views = regs === null
        ? checked
        : checked.map((view, i) => outOfRelay(tendril, relay, accountOfDevice(regs, listeners[i]!.key)) ? null : view);
    }
  }
  if (views === null) return; // the authority kept changing: listeners catch up from the ring on their next read
  // Share an encoding only for identical views returned by the authority check.
  const encoded = new Map<RelayedSignal, string>();
  for (const [index, { ws }] of listeners.entries()) {
    if (ws.readyState !== WebSocket.READY_STATE_OPEN) continue;
    const seen = views[index];
    try {
      if (!seen) closeLogSignalSocket(tendril, ws, 4003, 'Signal access revoked');
      else {
        let wire = encoded.get(seen);
        if (wire === undefined) {
          wire = encodeLogWire({ ring: room.id, cursor: item.seq, signals: [seen] });
          encoded.set(seen, wire);
        }
        ws.send(wire);
      }
    } catch { /* a closing socket cannot block delivery to the remaining listeners */ }
  }
}

/** Close the signal sockets of accounts whose membership of an organization ended, with nothing left on the page. */
export async function closeEndedSignals(tendril: Tendril): Promise<void> {
  noteAuthorityMark(tendril, await relayAuthorityMark(tendril.env, tendril.tid));
  const ended = endedAccounts.get(tendril), logId = pageLogId(tendril);
  const sockets = tendril.ctx.getWebSockets(SIGNAL_TAG);
  if (!ended?.size || logId === null || !sockets.length) return;
  const regs = await (await signalHost(tendril, logId)).host.service.authorityRegisters(logId);
  for (const ws of sockets) {
    const signer = signalSocketState(tendril, ws)?.signerHex;
    if (signer !== undefined && ended.has(accountOfDevice(regs, signer) ?? '')) closeLogSignalSocket(tendril, ws, 4003, 'Organization membership ended');
  }
}

const ROOM_REJOIN_GRACE_MS = 30 * 60_000;
const ROOM_RECENT_SIGNERS_KEY = 'room_recent_signers';
const ROOM_RECENT_SIGNERS_MAX = 64;

/** Unique active signal participants and soft cap for a room page. */
export function roomParticipantInfo(tendril: Tendril, exclude?: WebSocket): {
  participants: number;
  participantCap: number | null;
  activeSigners: Set<string>;
} {
  const activeSigners = new Set<string>();
  for (const ws of tendril.ctx.getWebSockets(SIGNAL_TAG)) {
    if (ws === exclude || ws.readyState !== WebSocket.READY_STATE_OPEN) continue;
    const state = signalSocketState(tendril, ws);
    if (state?.signerId) activeSigners.add(state.signerId);
  }
  const participantCap = tendril.db.get<number | null>('participant_cap', null);
  return { participants: activeSigners.size, participantCap, activeSigners };
}

/** Push this transitory room's live metadata and participant count to its parent page directory. */
export async function syncForkStatusToParent(
  tendril: Tendril,
  overrides: Partial<{
    name: string;
    description: string | null;
    style: RoomStyle | null;
    visibility: RoomVisibility;
    participants: number;
    deleted: boolean;
  }> = {},
): Promise<void> {
  const parentId = tendril.db.get<string | null>('parent_id', null);
  // A socket that closes while the room is deleted must not list it again
  if (!parentId || !tendril.tid || tendril.deleting) return;
  // As the room's own metadata reports it (page.ts `handleRoomMeta`): a page nobody may read
  // anonymously is closed, whether or not it ever set a room visibility (an ordinary private copy)
  const visibility: RoomVisibility = overrides.visibility
    ?? (isLinkGatedRoom(tendril) || !tendril.db.get<boolean>('open_readers', false) ? 'closed' : 'open');
  const { participants, participantCap } = roomParticipantInfo(tendril);
  const name = overrides.name ?? tendril.db.get<string>('name', 'Shared Room');
  const description = overrides.description !== undefined
    ? overrides.description
    : tendril.db.get<string | null>('description', null);
  const style = overrides.style !== undefined
    ? overrides.style
    : tendril.db.get<RoomStyle | null>('room_style', null);
  const payload: {
    id: string;
    deleted?: true;
    name?: string;
    description?: string;
    style?: RoomStyle | null;
    visibility?: string;
    publicRead?: boolean;
    participants?: number;
    participantCap?: number;
    expiresAt?: number | null;
    transitory?: boolean;
  } = {
    id: tendril.tid,
    ...(overrides.deleted ? { deleted: true } : {
      name,
      description: description ?? '',
      ...(style ? { style } : { style: null }),
      visibility,
      publicRead: visibility === 'open',
      participants: overrides.participants ?? participants,
      ...(participantCap !== null ? { participantCap } : {}),
      expiresAt: ephemeralExpiry(tendril),
      transitory: isTransitoryRoom(tendril),
    }),
  };
  try {
    const res = await tendril.env.TENDRIL.get(tendril.env.TENDRIL.idFromName(parentId)).fetch(
      new Request('https://tendril.internal/fork-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    );
    await res.body?.cancel();
  } catch { /* parent notification is best-effort and must not disrupt room traffic */ }
}

export function closeLogSignalSocket(tendril: Tendril, ws: WebSocket, code = 1000, reason = 'closed'): void {
  const prev = signalSocketState(tendril, ws);
  ws.serializeAttachment(null);
  if (prev?.signerId && tendril.db.get<string | null>('parent_id', null)) {
    const { activeSigners } = roomParticipantInfo(tendril, ws);
    if (!activeSigners.has(prev.signerId)) {
      tendril.ctx.waitUntil(syncForkStatusToParent(tendril, { participants: activeSigners.size }));
    }
  }
  try { ws.close(code, reason); } catch { /* gone */ }
}

/**
 * A signal socket's inbound frames: first the listener's signed `signal_poll` request; then the
 * session's relayed frames (`{ relay, args }`, answered `{ relayed, result | error }`), each checked
 * as a `relaySignalFrame` request is (`relayOverSocket`).
 */
const HELD_LISTENERS_KEY = 'held_listeners';
/** Close the signal sockets of devices held at the door (device-browsers.ts), and open none for them. */
export function closeHeldSockets(tendril: Tendril, held: readonly string[]): void {
  tendril.db.set(HELD_LISTENERS_KEY, [...new Set([...tendril.db.get<readonly string[]>(HELD_LISTENERS_KEY, []), ...held])].slice(-HELD_DEVICES_MAX));
  for (const ws of tendril.ctx.getWebSockets(SIGNAL_TAG)) {
    const state = signalSocketState(tendril, ws);
    if (state && held.includes(state.signerHex)) closeLogSignalSocket(tendril, ws, 1008, 'PRINCIPAL_SUSPENDED');
  }
}

/** Sockets past the participant cap check whose watch is not attached yet, by signer. */
const joiningSigners = new WeakMap<Tendril, Map<WebSocket, string>>();

export async function handleLogSignalMessage(tendril: Tendril, ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
  if (signalSocketState(tendril, ws) !== null) { await relayOverSocket(tendril, ws, message); return; }
  try {
    const request = decodeLogWire(typeof message === 'string' ? message : new TextDecoder().decode(message)) as Parameters<LogServiceHost['service']['authorizeSignalWatch']>[0];
    if (request.logId!==pageLogId(tendril)) throw Error('SIGNAL_UNAUTHORIZED');
    // The router named the ended memberships when it opened the socket; an object that slept since asks again
    if (!endedAccounts.has(tendril)) noteAuthorityMark(tendril, await relayAuthorityMark(tendril.env, tendril.tid));
    const { service } = (await signalHost(tendril, request.logId)).host;
    const { signerHex } = await service.authorizeSignalWatch(request);
    const signerId = signerHex;
    if (tendril.db.get<readonly string[]>(HELD_LISTENERS_KEY, []).includes(signerHex)) throw Error('PRINCIPAL_SUSPENDED');
    // Soft simultaneous participant cap: returning signers within the rejoin grace window
    // and additional tabs of an already-connected signer are always admitted.
    // Joiners still reading the room (below) count too: simultaneous joins cannot overrun the cap
    const { activeSigners: attached, participantCap } = roomParticipantInfo(tendril, ws);
    const joining = joiningSigners.get(tendril) ?? new Map<WebSocket, string>();
    joiningSigners.set(tendril, joining);
    const activeSigners = new Set([...attached, ...[...joining].filter(([other]) => other !== ws).map(([, id]) => id)]);
    const alreadyActive = activeSigners.has(signerId);
    if (participantCap !== null && participantCap > 0) {
      const now = tendril.now();
      const rawRecent = tendril.db.get<Record<string, number>>(ROOM_RECENT_SIGNERS_KEY, {});
      const recent: Record<string, number> = {};
      for (const [id, ts] of Object.entries(rawRecent)) {
        if (typeof ts === 'number' && now - ts <= ROOM_REJOIN_GRACE_MS) recent[id] = ts;
      }
      const returning = Object.prototype.hasOwnProperty.call(recent, signerId);
      if (!alreadyActive && !returning && activeSigners.size >= participantCap) {
        try { ws.send(encodeLogWire({ error: 'ROOM_FULL', participants: activeSigners.size, cap: participantCap })); } catch { /* gone */ }
        closeLogSignalSocket(tendril, ws, 4009, 'Room is full');
        return;
      }
      recent[signerId] = now;
      const entries = Object.entries(recent).sort((a, b) => b[1] - a[1]).slice(0, ROOM_RECENT_SIGNERS_MAX);
      tendril.db.set(ROOM_RECENT_SIGNERS_KEY, Object.fromEntries(entries));
    }
    joining.set(ws, signerId);
    const answer = await signalRoom(tendril).read(signerId, request.body, item => service.signalFor(request.logId, signerHex, item))
      .finally(() => joining.delete(ws));
    ws.serializeAttachment({ kind: SIGNAL_TAG, logId: request.logId, signerHex, signerId, ring: answer.ring } satisfies SignalSocketState);
    ws.send(encodeLogWire({ ring: answer.ring, cursor: answer.cursor, signals: answer.signals }));
    if (!alreadyActive && tendril.db.get<string | null>('parent_id', null)) {
      tendril.ctx.waitUntil(syncForkStatusToParent(tendril, { participants: activeSigners.size + 1 }));
    }
  } catch (err) {
    try { ws.send(encodeLogWire({ error: err instanceof Error ? err.message : String(err) })); } catch { /* gone */ }
    closeLogSignalSocket(tendril, ws, 1008, 'Signal watch refused');
  }
}

const inFlightAuthorityMarks = new WeakMap<Tendril, Promise<string>>();

/** Coalesce concurrent in-flight D1 authority-mark reads for the same page Durable Object. */
function readAuthorityMarkCoalesced(tendril: Tendril): Promise<string> {
  const existing = inFlightAuthorityMarks.get(tendril);
  if (existing !== undefined) return existing;
  const pending = relayAuthorityMark(tendril.env, tendril.tid).finally(() => {
    if (inFlightAuthorityMarks.get(tendril) === pending) inFlightAuthorityMarks.delete(tendril);
  });
  inFlightAuthorityMarks.set(tendril, pending);
  return pending;
}

/**
 * A relayed frame from a listening signal socket, authorized as a `relaySignalFrame` request: the
 * page's traffic budget and the service's write switch, then the authority mark the Worker last
 * committed (read here, as the router reads it for a request), so a member removed since the
 * socket connected is refused on its next frame. Anything else on the socket closes it.
 */
async function relayOverSocket(tendril: Tendril, ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
  let relay: unknown;
  try {
    const decoded = decodeLogWire(typeof message === 'string' ? message : new TextDecoder().decode(message)) as { relay?: unknown; args?: unknown };
    relay = decoded.relay;
    if (typeof relay !== 'number' || !Number.isSafeInteger(relay) || !Array.isArray(decoded.args)) throw Error('not a relay');
    const args = decoded.args as unknown[];
    const [, , mark] = await Promise.all([
      admitPageTraffic(tendril.env, tendril.tid, null),
      requireWritesOpen(tendril.env),
      readAuthorityMarkCoalesced(tendril),
    ]);
    noteAuthorityMark(tendril, mark);
    if (!signalHostWarm(tendril)) await refreshNotaryProjection(tendril);
    const result = await relayFrame(tendril, args);
    ws.send(encodeLogWire({ relayed: relay, result }));
  } catch (err) {
    if (typeof relay !== 'number') { closeLogSignalSocket(tendril, ws, 1008, 'Signal sockets take relayed frames only'); return; }
    const error = err instanceof HttpError ? `LOG_SERVICE_${err.code.toUpperCase()}: ${err.message}` : err instanceof Error ? err.message : String(err);
    try { ws.send(encodeLogWire({ relayed: relay, error })); } catch { /* closing */ }
  }
}

/** A frame a signal socket relays, by the relay host: it goes to the page's ring and the sockets it is for. */
async function relayFrame(tendril: Tendril, args: readonly unknown[]): Promise<{ ring: string; seq: number }> {
  const logId = pageLogId(tendril);
  if (logId === null || args[0] !== logId) throw new Error('SIGNAL_UNAUTHORIZED: not the page log');
  const { host, appended } = await signalHost(tendril, logId);
  const frame = args[1];
  await host.call('relaySignalFrame', args);
  const item = frame instanceof Uint8Array ? appended.get(frame) : undefined;
  if (item === undefined) throw new Error('SIGNAL_RELAY_FAILED');
  return { ring: signalRoom(tendril).id, seq: item.seq };
}

async function acceptLogSignalSocket(tendril: Tendril, req: Request): Promise<Response> {
  if (req.method !== 'GET' || req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') throw new HttpError(426, 'upgrade_required');
  if (!(req.headers.get('Sec-WebSocket-Protocol') ?? '').split(',').map(p => p.trim()).includes(LOG_SIGNAL_PROTOCOL)) {
    throw new HttpError(400, 'bad_request', 'Signal sockets require their versioned WebSocket protocol');
  }
  await admitPageTraffic(tendril.env, tendril.tid, null);
  let sockets = tendril.ctx.getWebSockets(SIGNAL_TAG);
  if (sockets.length >= MAX_SIGNAL_SOCKETS) {
    // Sockets that never sent their signed request hold no listener: close those past their
    // grace, so anyone with the page URL cannot fill the page's sockets and push every tab to polling
    const cutoff = tendril.now() - SIGNAL_AUTH_GRACE_MS;
    for (const ws of sockets) {
      const opened = (ws.deserializeAttachment() as { acceptedAtMs?: unknown } | null)?.acceptedAtMs;
      if (signalSocketState(tendril, ws) === null && (typeof opened !== 'number' || opened < cutoff)) closeLogSignalSocket(tendril, ws, 1008, 'Signal watch never authorized');
    }
    sockets = tendril.ctx.getWebSockets(SIGNAL_TAG).filter(ws => ws.readyState === WebSocket.READY_STATE_OPEN || ws.readyState === WebSocket.READY_STATE_CONNECTING);
    if (sockets.length >= MAX_SIGNAL_SOCKETS) throw new HttpError(429, 'rate_limited', 'Too many signal listeners on this page');
  }
  const [client, server] = Object.values(new WebSocketPair());
  if (!client || !server) throw new HttpError(500, 'websocket_pair_failed', 'Could not create WebSocket pair');
  tendril.ctx.acceptWebSocket(server, [SIGNAL_TAG]);
  // Until its signed request arrives the socket is nobody's
  server.serializeAttachment({ kind: SIGNAL_TAG, acceptedAtMs: tendril.now() });
  await holdSignalLease(tendril);
  tendril.scheduleAlarm();
  return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': LOG_SIGNAL_PROTOCOL } });
}

/**
 * Open or adopt the page's log as `accountId` (the signed-in owner, or the granted agent that
 * prepares a page before anyone claims it): one log per page, opened once.
 */
/** Authority relations an agent may state in a new page log's first facts: keying its groups and their policies, its own profile, and its programs. */
// What an agent's first facts may state: its key groups' epochs and pseudonyms, the admission mode,
// its own wrap key, display name and seat secret (all scoped to the signer), and who holds each key group (a declared group's policy: `target_policy` and `grant` on `keys:<g>`,
// session/log-groups.mjs groupPolicyAssertions), and the programs of the page's topics, which come along
// where the agent made the page's first data before it opened the log (session/log-page.ts `gather`).
// An agent that may publish also brings the page's first release (`FirstFactOf.publish`).
// Grants on the page come only in the genesis, but for what `FirstFactOf` names.
const AGENT_GENESIS_RELATIONS = new Set(['group_epoch', 'group_pseudonyms', 'admission_mode', 'wrap_key', 'display_name', 'seat_secret', 'bind']);
/** The same statement gives the same text, whatever the order its keys were written in. */
const canonicalAssertion = ({ kind: _, ...a }: Record<string, unknown>): string => JSON.stringify(a, (_key, value: unknown) =>
  value instanceof Uint8Array ? hexOf(value)
    : value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([x], [y]) => (x < y ? -1 : 1)))
      : value);
const agentMayState = (part: Record<string, unknown>, besides: ReadonlySet<string>, homeKeyring?: string | null): boolean => {
  const relation = String(part.relation);
  if (AGENT_GENESIS_RELATIONS.has(relation) || besides.has(canonicalAssertion(part))) return true;
  // Only its secret, sealed to Home, tells which wrap key it has
  if (relation === 'member_wrap_key' && homeKeyring) return part.principalHex === principalOfSubject(deviceSubjectOf(homeKeyring));
  if (relation === 'target_policy' || relation === 'grant') {
    return typeof part.target === 'string' && part.target.startsWith('keys:');
  }
  return false;
};
/** What the page itself lets an agent's first facts state besides, word for word. */
interface FirstFactOf {
  /** The host's own keyring, as the host offers it (session/log-central-access.mjs `firstCentralAccess`). */
  readonly central?: CentralOffer | null;
  /** The keyring sealed to the Home of the page's owner (session/log-home-keyring.mjs `firstHomeKeyring`). */
  readonly homeKeyring?: string | null;
  /** The page's owner, to whom the agent hands the page over (session/log-page.mjs `handover`). */
  readonly owner?: string | null;
  /** The logs the page goes by for people's roles: its owner's Home and its team's roster (session/log-home-delegation.ts). */
  readonly follows?: { readonly home?: string | null; readonly roster?: string | null };
  /** Whether this page is a Home (starts with its creator's key on `signers.list`; other pages start with none). */
  readonly home?: boolean;
  /** Whether the agent may publish the page (`publication:write`): its first release may come along, which it could state in its next request. */
  readonly publish?: boolean;
}
const admissionOf = (keyring: string, role: string, scope: string, hostHeld?: false): readonly AuthorityAssertion[] =>
  admitKeyringAs(principalOfSubject(deviceSubjectOf(keyring)), role, scope, hostHeld);
const handoverTo = (owner: string, agent: string): readonly AuthorityAssertion[] => [
  { relation: 'group_member', group: OWNERS_GROUP, member: accountSubject(owner) },
  { relation: 'grant', subject: OWNERS_GROUP, role: 'owner', target: PAGE },
  { relation: 'group_member', group: AGENTS_GROUP, member: accountSubject(agent) },
  { relation: 'grant', subject: accountSubject(agent), role: 'admin', target: PAGE },
  { relation: 'revoke_grant', subject: accountSubject(agent), role: 'owner', target: PAGE },
];
/** What makes a page go by another log for people's roles: the log, the role each of its people has here, and no more role for just signing in. */
const followingOf = (alias: string, logId: string): readonly Record<string, unknown>[] => [
  { relation: 'source', name: alias, rule: { of: [hexToBytes(logId), 'authority'], at: [['seats'], ['audience'], ['registers']], need: null, who: null, sample: null, old: null, age: null, stronger: 'follow', from: null } },
  ...Object.entries({ owner: 'admin', admin: 'admin', writer: 'writer', reader: 'reader' }).map(([audience, role]) => ({ relation: 'grant', subject: `from:${alias}/${audience}`, role, target: PAGE })),
  ...['writer', 'reader'].map(role => ({ relation: 'revoke_grant', subject: SIGNED_IN, role, target: PAGE })),
];
/** Whether the page is a Home, personal or a team's. */
const isHome = (tendril: Tendril): boolean => tendril.db.get(HOME_SETUP_KEY, null) !== null;
/** The longest sign-in attestation a page log may accept (a day). */
const MAX_PAGE_ATTESTATION_SKEW_MS = 24 * 60 * 60 * 1000;

interface OpenLogParam {
  readonly genesis?: Record<string, unknown>;
  readonly entries?: readonly { readonly domain?: unknown; readonly entry?: unknown }[];
  readonly facts?: readonly { readonly parts?: readonly Record<string, unknown>[] }[];
}
/** What the authority entries that come with a new log state. Throws where one can't be read. */
function* statedAtOpening(p: OpenLogParam | null): Generator<Record<string, unknown>> {
  for (const item of p?.entries ?? []) {
    if (item?.domain !== 'authority' || !(item.entry instanceof Uint8Array)) continue;
    for (const s of readEntry(decodeEntry(item.entry)).says) {
      const stated = assertionOf(s as Parameters<typeof assertionOf>[0]);
      if (stated) yield stated as Record<string, unknown>;
    }
  }
  for (const fact of p?.facts ?? []) for (const part of fact.parts ?? []) if (part.kind === 'assertion') yield part;
}

/**
 * Why a page may not open this log, or null. The page's log trusts sign-ins this page's service
 * attests and no one else's (another issuer could attest anyone as the owner's account), and a
 * log an agent opens starts with its own profile, key groups and their policies, the programs
 * of its topics, its own place among the page's agents, its first release where it may publish,
 * and what the page itself lets it state (`besides`). A Home (`home`) starts with its creator's key on its list,
 * which a person's device is; any other page has no list.
 */
export function refuseOpenLog(param: unknown, accountId: string, serviceKeyHex: string, finality: 'owners' | 'host', { central, homeKeyring, owner, follows = {}, home = false, publish = false }: FirstFactOf = {}): string | null {
  const p = param as OpenLogParam | null;
  const genesis = p?.genesis;
  if (genesis === undefined || genesis === null) return null; // openLog refuses it itself
  if (genesis.creatorAccountId !== undefined && genesis.creatorAccountId !== accountId) return 'genesis.creatorAccountId must match the account opening the log';
  const issuers = genesis.trustedIssuers;
  if (!Array.isArray(issuers) || issuers.some(k => k !== serviceKeyHex)) return "a page log trusts sign-ins from this page's service only";
  if (typeof genesis.maxAttestationSkewMs === 'number' && genesis.maxAttestationSkewMs > MAX_PAGE_ATTESTATION_SKEW_MS) return 'sign-in attestations may last a day at most';
  // A page whose owners keep the host out of finality gets no log the host would sign for (log-anchors.ts)
  const settlement = refuseSettlement(genesis as Parameters<typeof refuseSettlement>[0], serviceKeyHex, finality);
  if (settlement !== null) return settlement;
  const agent = accountId.startsWith(AGENT_ACCOUNT_PREFIX);
  if (home && (agent || accountId.startsWith('mcp:'))) return "a Home is opened by one of its owner's devices, never by an agent";
  const devices = (genesis.signers as Partial<DomainLogGenesis['signers']> | undefined)?.devices;
  if (home && (!Array.isArray(devices) || !devices.includes(genesis.creator as never))) {
    return "a Home's signers start with the device that opens it";
  }
  if (agent) {
    const besides = new Set([
      { relation: 'group_member', group: AGENTS_GROUP, member: accountSubject(accountId) },
      ...(central ? [...admissionOf(central.keyring, CENTRAL_KEYRING_ROLE, CENTRAL_KEYRING_SCOPE), { relation: 'member_wrap_key', principalHex: principalOfSubject(deviceSubjectOf(central.keyring)), wrapKeyHex: central.wrapKey }] : []),
      ...(homeKeyring ? admissionOf(homeKeyring, HOME_KEYRING_ROLE, HOME_KEYRING_SCOPE, false) : []),
      ...(owner ? handoverTo(owner, accountId) : []),
      ...Object.entries(follows).flatMap(([alias, logId]) => (logId ? followingOf(alias, logId) : [])),
    ].map(stated => canonicalAssertion(stated as Record<string, unknown>)));
    try {
      for (const part of statedAtOpening(p)) {
        if (agentMayState(part, besides, homeKeyring) || (publish && part.relation === 'release')) continue;
        return `an agent opening a page log may not state ${String(part.relation)}${part.relation === 'grant' || part.relation === 'target_policy' ? ' outside its key groups' : ''}`;
      }
    } catch { return 'an agent opening a page log sent an unreadable authority entry'; }
  }
  return null;
}

async function ownerLogCall(tendril: Tendril, req: Request, method: LogServiceMethod, accountId: string, { principal = null, publish = false }: { principal?: PagePrincipal | null; publish?: boolean } = {}): Promise<Response> {
  await requireWritesOpen(tendril.env);
  await checkLogStorageBudget(tendril);
  if (tendril.db.get<string | null>(LOG_KEY, null) !== null || opening.has(tendril)) {
    throw new HttpError(409, 'conflict', opening.has(tendril) ? 'The page log is busy; retry' : 'This page already has a log');
  }
  // The host lost the page's log: a device holding its history restores it, rather than a new log replacing it
  if (method === 'openLog' && pageLogToRestore(tendril) !== null) {
    return wire(409, { error: "PAGE_LOG_RESTORING: this page's log is waiting to be restored from a device that holds its history" });
  }
  // Claim the per-page lock synchronously before any await, so two owner calls never interleave.
  opening.add(tendril);
  try {
    const bytes = await readBoundedBytes(req, LOG_SERVICE_MAX_BODY_BYTES);
    if (bytes === null) return wire(413, { error: 'LOG_BODY_TOO_LARGE' });
    let sentArgs: unknown;
    try { sentArgs = bytes.byteLength === 0 ? [] : decodeLogValue(bytes); } catch { return wire(400, { error: 'LOG_WIRE_MALFORMED' }); }
    if (!Array.isArray(sentArgs)) return wire(400, { error: `LOG_WIRE_MALFORMED: ${method} takes an argument list` });
    let args: readonly unknown[] = sentArgs;
    // The page's Home seal comes with the request that makes its log (session/log-home-keyring.mjs `firstHomeKeyring`)
    let homeSeal: HomeSeal | null = null;
    if (method === 'openLog') {
      const { homeSeal: sent, ...params } = (args[0] ?? {}) as Record<string, unknown>;
      if (sent !== undefined && (homeSeal = homeSealOf(sent)) === null) return wire(400, { error: 'HOME_SEAL_INVALID' });
      args = [params];
      const about = await pageOwner(tendril), inbox = homeSeal && about.homeInbox;
      // (Known from the `log/page` answer that let the agent begin its log)
      const followed = accountId.startsWith(AGENT_ACCOUNT_PREFIX) ? await homeOfPage(tendril).catch(() => null) : null;
      const refused = refuseOpenLog(params, accountId, serviceIdentityForPage(tendril.env, tendril.tid).publicKeyHex, pageFinality(tendril), {
        central: await centralAccessOffer(tendril, { owner: about }) ?? null, owner: tendril.db.get<string | null>('owner_account', null),
        homeKeyring: homeSeal && inbox && homeSeal.inbox === await homeInboxId(inbox) ? homeSeal.keyring : null,
        follows: { home: followed?.logId ?? null, roster: followed?.rosterLogId ?? null },
        home: isHome(tendril), publish,
      });
      if (refused !== null) return wire(403, { error: `FORBIDDEN: ${refused}` });
    }
    const host = logServiceHost(tendril);
    const result = await host.call(method, args);
    // The page's log is the one it opened, or the one an adoption completed
    if (method === 'openLog') {
      tendril.db.set(LOG_KEY, (result as { readonly logId: string }).logId);
      tendril.db.set(HOME_SEAL_KEY, homeSeal);
      // The page's first release, where it came along. Marked with the log itself: should what follows fail,
      // a later request serves it
      const released = publish && [...statedAtOpening(args[0] as OpenLogParam)].some(stated => stated.relation === 'release');
      if (released) tendril.db.set('log_releases_dirty', true);
      const { genesis } = args[0] as { readonly genesis: DomainLogGenesis };
      recordLogFinality(tendril, genesis, serviceKeys(tendril).anchorKeyHex);
      if (principal) noteDeviceBrowser(tendril, principal, genesis.creator);
      await setNotaryPageState(tendril.env,tendril.tid,{logId:pageLogId(tendril)});
      await tendril.env.ACCOUNTS.prepare('UPDATE tendrils SET log_id=? WHERE id=?').bind(pageLogId(tendril),tendril.tid).run();
      invalidateNotaryPage(tendril.tid);
      await noteTeamHomeLog(tendril.env, tendril.tid, tendril.db.get(HOME_SETUP_KEY, null), pageLogId(tendril));
      tendril.ctx.waitUntil(pageBuiltins(tendril).catch(() => {}));
      // That release is served before its publisher hears back
      if (released) await serveSettledReleases(tendril).catch(error => { console.error('first release', tendril.tid, error); });
    }
    return wire(200, { result });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    return wire(400, { error: err instanceof Error ? err.message : String(err) });
  } finally {
    opening.delete(tendril);
  }
}

/**
 * Open the page's log for one of its own hosted connections (hosted-page-log.ts), under every check
 * the owner's device passes: `params` is what `createLog` hands its host, with the page's Home seal.
 */
export async function openLogForConnection(tendril: Tendril, params: object, accountId: string): Promise<{ readonly logId: string }> {
  const res = await ownerLogCall(tendril, new Request('https://tendril.internal/log/openLog', { method: 'POST', body: encodeLogValue([params]) as BodyInit }), 'openLog', accountId);
  const answer = decodeLogValue(new Uint8Array(await res.arrayBuffer())) as { readonly result?: { readonly logId: string }; readonly error?: string };
  if (!res.ok || !answer.result) throw new HttpError(res.ok ? 500 : res.status, 'log_refused', answer.error ?? 'The page log was refused.');
  return answer.result;
}

/** What a log made for a page of this host names: its service key, who anchors it, and a test host's windows. */
export const pageLogTerms = (tendril: Tendril) => ({ ...serviceKeys(tendril), ...settlementWindows(tendril), home: isHome(tendril), restoring: pageLogToRestore(tendril) !== null });

/** The public key of the keyring a 32-byte secret derives on a log (contract/keyring.mjs): Home's recovery code. */
export async function keyringPublicKey(secret: Uint8Array, logId: string): Promise<string> {
  const identity = keyringIdentity(secret, logId);
  try { return identity.publicKeyHex; } finally { wipeIdentity(identity); }
}

const hexOf = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
export async function keyringOf(secretHex: string, logId: string): Promise<LogPrincipalIdentity> {
  const secret = Uint8Array.from(secretHex.match(/../gu) ?? [], b => parseInt(b, 16));
  try { return keyringIdentity(secret, logId); } finally { secret.fill(0); }
}
export const wipeIdentity = (identity: LogPrincipalIdentity) => { identity.signingSeed.fill(0); identity.wrapSecretKey.fill(0); };

/** A keyring the host keeps the secret of (central-access.ts): its keys derive from the secret and a salt, 32 bytes each. */
export interface HostKeyring { readonly secretHex: string; readonly saltHex: string }

/** The public keys of the keyring a secret derives (contract/keyring.mjs): what an admitter admits. */
export async function keyringPublicKeys({ secretHex, saltHex }: HostKeyring): Promise<{ publicKeyHex: string; wrapKeyHex: string }> {
  const identity = await keyringOf(secretHex, saltHex);
  try { return { publicKeyHex: identity.publicKeyHex, wrapKeyHex: hexOf(identity.wrapPublicKey) }; } finally { wipeIdentity(identity); }
}

/** Lockboxes looked at in one delivery run at most (a few presence requests): a run never holds the object for long. */
const DELIVERY_CHECKS_MAX = 65_536;

/**
 * The keyring's session on the page log, kept while the object runs: booted once, each later use
 * only catches up with what the log gained since (a fresh boot replays the log's whole authority).
 */
const keyringSessions = new WeakMap<Tendril, { readonly key: string; readonly secretHex: string; readonly host: LogServiceHost; readonly session: LogSession; readonly identity: LogPrincipalIdentity }>();

async function keyringSession(tendril: Tendril, logId: string, of: HostKeyring): Promise<LogSession> {
  // Check the cached session before deriving ML-DSA-65 / ML-KEM-768 keys from `(secretHex, saltHex)`.
  const key = `${logId}:${of.saltHex}`;
  const host = logServiceHost(tendril);
  const kept = keyringSessions.get(tendril);
  if (kept?.key === key && kept.secretHex === of.secretHex && kept.host === host) return kept.session;
  // A keyring acts for no account (it is admitted under its scope)
  const keyring = await keyringOf(of.secretHex, of.saltHex);
  if (kept) wipeIdentity(kept.identity);
  const session = new LogSession({ logId, identity: keyring, host, genesis: await cachedGenesis(host.service, logId), now: () => tendril.now() });
  keyringSessions.set(tendril, { key, secretHex: of.secretHex, host, session, identity: keyring });
  return session;
}
/** The secret is forgotten: so is what this object still holds of it in memory. */
export function forgetKeyringSession(tendril: Tendril): void {
  const kept = keyringSessions.get(tendril);
  if (kept) wipeIdentity(kept.identity);
  keyringSessions.delete(tendril);
}

/**
 * The group keys a keyring whose secret the host keeps (central access) holds, for mcp-events.ts:
 * one group epoch's key, or null when the keyring was not sealed it.
 */
export async function keyringGroupKeys(tendril: Tendril, logId: string, of: HostKeyring): Promise<(group: string, epoch: string) => Promise<Uint8Array | null>> {
  const session = await keyringSession(tendril, logId, of);
  await session.bootFromHost();
  let adopted = false;
  return async (group, epoch) => {
    const held = () => { const key = session.getGroupKey(group, epoch); return key?.epoch === epoch ? key.key : null; };
    if (!held() && !adopted) { adopted = true; await session.adoptGroupKeys(session.identity); }
    return held();
  };
}

/** Per keyring session: its keys on their way (`takeKeyringKeys`). */
const keysComing = new WeakMap<LogSession, Promise<void>>();
/** Have the kept keyring's session read the log and take every key sealed to it; asked twice at once, it does so once. */
function takeKeyringKeys(session: LogSession): Promise<void> {
  let coming = keysComing.get(session);
  if (!coming) {
    coming = (async () => { await session.bootFromHost(); await session.adoptGroupKeys(session.identity); })()
      .finally(() => keysComing.delete(session));
    keysComing.set(session, coming);
  }
  return coming;
}

/**
 * Take the keys sealed to a keyring whose secret the host keeps, ahead of the join that needs them
 * (a device just asked for the attestation it joins with). A session that has read the log already
 * keeps what it holds: a key it still lacks is taken at the join (`sealKeysForJoin`).
 */
export async function warmKeyring(tendril: Tendril, of: HostKeyring): Promise<void> {
  const logId = pageLogId(tendril);
  if (logId === null) return;
  const session = await keyringSession(tendril, logId, of);
  if (!session.authority) await takeKeyringKeys(session);
}

/**
 * As that keyring: the page keys sealed to one device that just joined, judged by `regs`, the
 * registers its join left. They are not stored yet (`storeKeyringLockboxes`), so the join's answer
 * need not wait for that. Who gets which key is as in `sealKeyringKeys`; a new member holds none.
 */
export async function sealKeysForJoin(tendril: Tendril, of: HostKeyring, regs: AuthorityRegisters, deviceHex: string): Promise<GroupLockbox[]> {
  const logId = pageLogId(tendril);
  if (logId === null) return [];
  const [genesis, session] = await Promise.all([cachedGenesis(logServiceHost(tendril).service, logId), keyringSession(tendril, logId, of)]);
  const id = principalOfSubject(deviceSubjectOf(deviceHex)), wrapKey = regs.wrapKeys.get(id);
  const member = pageMembers(genesis, regs).find(m => principalOfSubject(deviceSubjectOf(m.publicKey)) === id);
  if (!member || member.keyringScope !== null || !wrapKey || !capable(genesis, regs, id, 'read')) return [];
  const wanted = [...regs.groups].filter(([group]) => groupAdmits(genesis, regs, group, id)).flatMap(([group, g]) => [...g.epochs.keys()]
    .filter(epoch => member.role === 'reader' || epoch !== g.currentEpoch || !g.pseudonyms.get(epoch)?.size)
    .map(epoch => ({ group, epoch }))).slice(0, DELIVERY_CHECKS_MAX);
  const held = (group: string, epoch: string) => { const key = session.getGroupKey(group, epoch); return key?.epoch === epoch ? key.key : null; };
  if (wanted.some(({ group, epoch }) => !held(group, epoch))) await takeKeyringKeys(session);
  const recipientWrapPublicKey = Uint8Array.from(wrapKey.match(/../gu)!, b => parseInt(b, 16));
  const lockboxes: GroupLockbox[] = [];
  for (const { group, epoch } of wanted) {
    const epochKey = held(group, epoch);
    if (epochKey) lockboxes.push(await sealGroupLockbox({ logId, group, epochKey, recipientHex: id, recipientWrapPublicKey }));
  }
  return lockboxes;
}

/** Store what `sealKeysForJoin` sealed, as the keyring that sealed it. */
export async function storeKeyringLockboxes(tendril: Tendril, of: HostKeyring, lockboxes: readonly GroupLockbox[]): Promise<void> {
  const logId = pageLogId(tendril);
  if (logId === null) return;
  const session = await keyringSession(tendril, logId, of);
  for (let i = 0; i < lockboxes.length; i += 64) await session.storeLockboxes(lockboxes.slice(i, i + 64));
}

/** A group epoch's key sealed to one member (Chronolog's `GroupLockbox`). */
export type GroupLockbox = Awaited<ReturnType<typeof sealGroupLockbox>>;

/**
 * As a keyring whose secret the host keeps (central access): seal each group epoch to every current
 * member with a wrap key that the group's policy admits and that has no lockbox for it yet (keyrings
 * aside: they are sealed by whoever admits them). Which ones lack a lockbox is asked in batched
 * presence requests (`lockboxPresence`), so a run with nothing missing makes no other call; only
 * then does the keyring take the keys sealed to it. A writer in a hidden-sender group's current
 * epoch needs a pseudonym an administrator's device lists with its lockbox: it waits for one.
 * Returns the lockboxes it sealed and stored (a join's answer carries the joiner's, central-access.ts).
 */
export async function sealKeyringKeys(tendril: Tendril, of: HostKeyring, prefetchedRegs?: AuthorityRegisters): Promise<GroupLockbox[]> {
  const logId = pageLogId(tendril);
  if (logId === null) return [];
  const host = logServiceHost(tendril);
  const [regs, genesis, session] = await Promise.all([
    prefetchedRegs ? Promise.resolve(prefetchedRegs) : host.service.authorityRegisters(logId),
    cachedGenesis(host.service, logId),
    keyringSession(tendril, logId, of),
  ]);
  await session.bootFromHost();
  const view=session.authority;
  if (!view) return [];
  // Keys go out as soon as an admission is seen and valid, provisionally: a new member never waits
  // for finality. Should the log later refuse the admission (late), the member is not one at the
  // final cut and the next key rotation leaves it out (docs/TIME_AND_FINALITY.md).
  const keyringId = session.identity.id;
  // Every member (devices a delegation, Home's list, lets in among them) but keyrings, which their
  // admitter seals
  const members = pageMembers(genesis, regs)
    .map(m => ({ ...m, id: principalOfSubject(deviceSubjectOf(m.publicKey)) }))
    .filter(m => m.id !== keyringId && m.keyringScope === null && regs.wrapKeys.has(m.id));
  if (!members.length) return [];
  const wanted: { group: string; epoch: string; recipientHex: ReturnType<typeof principalOfSubject> }[] = [];
  for (const [group, g] of regs.groups) {
    const admitted = members.filter(m => groupAdmits(genesis, regs, group, m.id) && view.can(m.id, 'read', logId, view.latestTimeMs));
    for (const epoch of g.epochs.keys()) {
      if (wanted.length >= DELIVERY_CHECKS_MAX) break;
      const hidden = epoch === g.currentEpoch && (g.pseudonyms.get(epoch)?.size ?? 0) > 0;
      for (const { id: pk, role } of admitted) {
        if (wanted.length >= DELIVERY_CHECKS_MAX) break;
        if (hidden && role !== 'reader') continue;
        wanted.push({ group, epoch, recipientHex: pk });
      }
    }
  }
  const held = await session.lockboxPresence(wanted);
  const missing = wanted.filter(w => !held.has(`${w.group}@${w.epoch}:${w.recipientHex}`));
  if (!missing.length) return [];
  // Earlier epochs' keys too: a member reads in order, so one it lacks stops it before later facts.
  // Skip fetching & decapsulating our own lockboxes when the cached session already holds every needed epoch key.
  const needsAdopt = missing.some(({ group, epoch }) => {
    const key = session.getGroupKey(group, epoch);
    return key === null || key.epoch !== epoch;
  });
  if (needsAdopt) await session.adoptGroupKeys(session.identity);
  const lockboxes: GroupLockbox[] = [];
  for (const { group, epoch, recipientHex } of missing) {
    const key = session.getGroupKey(group, epoch);
    if (key === null || key.epoch !== epoch) continue;
    lockboxes.push(await sealGroupLockbox({
      logId, group, epochKey: key.key, recipientHex,
      recipientWrapPublicKey: Uint8Array.from(regs.wrapKeys.get(recipientHex)!.match(/../gu)!, b => parseInt(b, 16)),
    }));
  }
  for (let i = 0; i < lockboxes.length; i += 64) await session.storeLockboxes(lockboxes.slice(i, i + 64));
  return lockboxes;
}

/**
 * Whether this member holds every key of the page's groups it may read, so it opens the page with
 * nobody else online: asked as the keyring whose secret the host keeps (central access).
 */
export async function holdsPageKeys(tendril: Tendril, logId: string, of: HostKeyring, publicKey: string): Promise<boolean> {
  const { service } = logServiceHost(tendril);
  const [regs, genesis] = await Promise.all([service.authorityRegisters(logId), cachedGenesis(service, logId)]);
  const id = principalOfSubject(deviceSubjectOf(publicKey));
  if (!regs.wrapKeys.has(id)) return false;
  const wanted = [...regs.groups].filter(([group]) => groupAdmits(genesis, regs, group, id))
    .flatMap(([group, g]) => [...g.epochs.keys()].map(epoch => ({ group, epoch, recipientHex: id })));
  const session = await keyringSession(tendril, logId, of);
  await session.bootFromHost();
  for (let i = 0; i < wanted.length; i += DELIVERY_CHECKS_MAX) {
    const part = wanted.slice(i, i + DELIVERY_CHECKS_MAX), held = await session.lockboxPresence(part);
    if (part.some(w => !held.has(`${w.group}@${w.epoch}:${w.recipientHex}`))) return false;
  }
  return wanted.length > 0;
}

/** What a page reaches its Home's log with (home-delegation.ts): the calls an authority source needs. */
export type DelegationSource = Pick<LogServiceApi, 'genesisOf' | 'boot' | 'pullAfter' | 'getLatestCheckpoint' | 'certificatesAfter'>;

/** Placeholder for carried source changes (0.4.0 authority sources sync via `hearFrom` / `tell`). */
export interface DelegationChanges { readonly since?: number; readonly cutTimeMs?: number | null }

/**
 * As a keyring whose secret the host keeps (central access): relay the latest signed authority news
 * from source `alias` (Home's log or the team's roster) into the page's log via `LogSession.hearFrom`.
 * Returns the source's latest heard timestamp, or null when the page has no such source.
 */
export async function advanceDelegationAsKeyring(tendril: Tendril, of: HostKeyring, alias: string, source: DelegationSource, pushed?: DelegationChanges): Promise<number | null> {
  const logId = pageLogId(tendril);
  if (logId === null) return null;
  const host = logServiceHost(tendril);
  const regs = await host.service.authorityRegisters(logId);
  const declared = regs.sources.get(alias);
  if (!declared) return null;
  const record = declared.record as { readonly rule?: { readonly of?: readonly string[] }; readonly roots?: readonly { readonly throughMs: number }[] } | undefined;
  const sourceLogId = record?.rule?.of?.[0];
  if (typeof sourceLogId !== 'string') return null;
  // In seat-based delegation (Chronolog 0.4+), a central keyring holds no seat in the source log
  // and `hearFrom` only writes entries to revoke existing `from:<alias>/*` seats on this page.
  // When no member is seated on this page via `alias`, nothing on the page can be invalidated, so
  // skip the callback to Home and report the pushed cut as reached.
  const prefix = `from:${alias}/`;
  let hasSeated = false;
  for (const gm of regs.groupMembers.values()) {
    if (gm.group.startsWith(prefix)) { hasSeated = true; break; }
  }
  if (!hasSeated) {
    return pushed?.cutTimeMs ?? record?.roots?.[0]?.throughMs ?? null;
  }
  const keyring = await keyringOf(of.secretHex, of.saltHex);
  try {
    const pageSession = new LogSession({ logId, identity: keyring, host: host.service, genesis: await cachedGenesis(host.service, logId), now: () => tendril.now() });
    const sourceSession = new LogSession({ logId: sourceLogId, identity: keyring, host: source as unknown as LogServiceApi, genesis: await (source as unknown as LogServiceApi).genesisOf(sourceLogId), now: () => tendril.now() });
    await Promise.all([pageSession.bootFromHost(), sourceSession.bootFromHost()]);
    const entries = await pageSession.hearFrom(sourceSession);
    const updated = pageSession.authority?.latest().registers.sources.get(alias);
    const updatedRec = updated?.record as { readonly roots?: readonly { readonly throughMs: number }[] } | undefined;
    const heardMs = updatedRec?.roots?.[0]?.throughMs ?? record?.roots?.[0]?.throughMs ?? 0;
    if (entries === 0 && pushed?.cutTimeMs !== undefined && pushed.cutTimeMs !== null) {
      return Math.max(heardMs, pushed.cutTimeMs);
    }
    return heardMs;
  } finally { wipeIdentity(keyring); }
}

/**
 * A log on this object's service whose only member is a keyring the host keeps (`secretHex` derives
 * it over `saltHex`, contract/keyring.mjs): its creator, an owner. All of it is public; no
 * one joins (the host issues sign-in attestations only for the page's own log). Returns its id.
 */
export async function createKeyringLog(tendril: Tendril, secretHex: string, saltHex: string, accountId: string): Promise<string> {
  const identity = await keyringOf(secretHex, saltHex);
  try {
    const genesis = await createLog(logServiceHost(tendril).service, {
      creator: identity, creatorAccountId: accountId,
      finality: 'none',
      signers: { devices: [identity.id] },
      grants: [{ subject: SIGNED_IN, role: 'reader', target: PAGE }],
    });
    return genesis.logId;
  } finally { wipeIdentity(identity); }
}

/**
 * As the keyring that owns a `createKeyringLog` log (e.g. a team's roster log): update the log's
 * authority grants to match `grants` (`acct:<accountId>` -> role), and tell the service to vote
 * its authority root so following pages can verify seats and departures.
 */
export async function publishDelegationAsKeyring(
  tendril: Tendril,
  log: { logId: string; secretHex: string; saltHex: string; viewName: string },
  grants: readonly { accountId: string; role: 'admin' | 'writer' | 'reader'; expiresAtMs?: number }[],
): Promise<{ cutTimeMs: number; published: boolean; since: number | null }> {
  const host = logServiceHost(tendril);
  const regs = await host.service.authorityRegisters(log.logId);
  const since = regs.timeMs > 0 ? regs.timeMs : null;
  const wanted = new Map(grants.map(g => [accountSubject(g.accountId), g]));
  const existing = new Map<string, { role: string; expiresAtMs?: number }>();
  for (const g of regs.grants.values()) {
    if (g.target === PAGE && g.subject.startsWith('acct:') && g.role !== 'owner') {
      existing.set(g.subject, { role: g.role, ...(g.untilMs !== undefined ? { expiresAtMs: g.untilMs } : {}) });
    }
  }
  const assertions: AuthorityAssertion[] = [];
  for (const [subject, cur] of existing) {
    const next = wanted.get(subject);
    if (!next || next.role !== cur.role || next.expiresAtMs !== cur.expiresAtMs) {
      assertions.push({ relation: 'revoke_grant', subject, role: cur.role, target: PAGE });
    }
  }
  for (const [subject, next] of wanted) {
    const cur = existing.get(subject);
    if (!cur || cur.role !== next.role || cur.expiresAtMs !== next.expiresAtMs) {
      assertions.push({ relation: 'grant', subject, role: next.role, target: PAGE, ...(next.expiresAtMs !== undefined ? { untilMs: next.expiresAtMs } : {}) });
    }
  }
  if (assertions.length === 0) return { cutTimeMs: regs.timeMs, published: false, since };
  const identity = await keyringOf(log.secretHex, log.saltHex);
  try {
    const now = Math.max(tendril.now(), regs.timeMs + 1);
    const { entry, keys } = createAuthorityEntry({ logId: log.logId, author: identity, authorTimeMs: now, assertions });
    const [submitted] = await host.service.submitEntries(log.logId, { domain: 'authority', items: [{ entry, keys }] });
    if (submitted && !submitted.ok) throw new Error(`ROSTER_PUBLISH_REJECTED: ${submitted.code}`);
    await host.service.vote(log.logId).catch(() => {});
    return { cutTimeMs: now, published: true, since };
  } finally { wipeIdentity(identity); }
}

/** Whether `accountId` holds a role on this log's authority registers (Home's list). */
export async function delegationViewLists(tendril: Tendril, logId: string, accountId: string): Promise<boolean> {
  try {
    const regs = await logServiceHost(tendril).service.authorityRegisters(logId);
    return accountPageRole(regs, accountId) !== null;
  } catch { return false; }
}

/** The page's log, once it has one. */
export function pageLogId(tendril: Tendril): string | null {
  return tendril.db.get<string | null>(LOG_KEY, null);
}

/**
 * The page log's branches as branch policy reads them: each released branch with its read policy
 * (`branch_policy`; none: everyone reads it), the participant routes, the `default` route's branch,
 * and the log's members (administrators and owners administer every branch). Null before the page
 * has a log.
 */
export async function logBranchState(tendril: Tendril): Promise<LogBranchState | null> {
  const regs = await pageLogRegisters(tendril);
  if (regs === null) return null;
  const policies: ReadonlyMap<string, BranchPolicyLike> = (regs as { branchPolicies?: ReadonlyMap<string, BranchPolicyLike> }).branchPolicies ?? new Map();
  const branches: Record<string, { policy?: BranchPolicyLike }> = {};
  // Every branch the log released or set a policy for, and those the host serves (a bootstrap release)
  const served = tendril.db.all<{ branch: string }>('SELECT DISTINCT branch FROM branch_versions').map(row => row.branch || 'main');
  for (const name of new Set([...regs.releases.keys(), ...policies.keys(), ...served])) branches[name] = policies.has(name) ? { policy: policies.get(name) } : {};
  const routes: Record<string, string> = {};
  for (const [key, branch] of regs.routes) if (key !== 'default') routes[key] = branch;
  const genesis = await cachedGenesis(logServiceHost(tendril).service, pageLogId(tendril)!);
  // The log's own members and their page roles, from its grants: the account's, `@signed-in`'s, an
  // organization group's, an open page's `@anyone`, and what delegations (Home's list) give
  const roles = new Map(pageMembers(genesis, regs).map(m => [m.publicKey, m.role]));
  // What an account whose membership ended no longer gets from it (groups/org-members.ts)
  const ended = new Map((namedOrgGroups(tendril).length ? await endedMemberships(tendril.env.ACCOUNTS, tendril.tid, tendril.now()) : []).map(m => [m.accountId, m]));
  const isAdministrator = (key: string) => administers(roles.get(key)) && (ended.get(accountOfDevice(regs, key) ?? '')?.holds ?? LEVEL.administer) === LEVEL.administer;
  // A member's record carries the organization groups its join attestation named (`joinGroups`,
  // verified against the host key when the log recorded the join): a branch read rule by group
  // (`read.groups`, `branchAttestedGroups`) reads them there
  const record = (key: string) => {
    const accountId = accountOfDevice(regs, key), over = ended.get(accountId ?? '')?.groups;
    const groups = ((accountId ? regs.joinGroups?.get(accountId) : undefined) ?? regs.joinGroups?.get(key) ?? []).filter(group => !over?.includes(group));
    return { id: key, administrator: isAdministrator(key), ...(accountId ? { accountId } : {}), ...(groups.length > 0 ? { groups } : {}) };
  };
  const members = () => [...roles.keys()];
  return {
    kind: 'log',
    pub: { defaultBranch: regs.routes.get('default') ?? DEFAULT_BRANCH, branches, routes },
    admission: {
      isAdministrator,
      member: key => (roles.has(key) ? record(key) : undefined),
      visit: visit => { for (const key of members()) if (visit(record(key))) return; },
    },
    accountKeys: accountId => members().filter(key => accountOfDevice(regs, key) === accountId),
  };
}

/**
 * Keep the page's `open_readers` / `open_writers` settings, here and in the account index (which serves
 * the page's public assets and tells Home), equal to the log's open roles.
 */
function noteOpenRoles(tendril: Tendril, openRoles: readonly string[]): void {
  // Link-gated rooms (`room_visibility === 'closed'`) keep @anyone reader on the log so /s/<key>/
  // link holders can sync, while the host enforces the link gate via open_readers = false.
  const readers = isLinkGatedRoom(tendril) ? false : openReads(openRoles);
  const writers = openWrites(openRoles);
  if (tendril.db.get<boolean>('open_readers', false) === readers && tendril.db.get<boolean>('open_writers', false) === writers) return;
  tendril.db.set('open_readers', readers);
  tendril.db.set('open_writers', writers);
  tendril.ctx.waitUntil(tendril.env.ACCOUNTS.prepare('UPDATE tendrils SET open_readers = ?, open_writers = ? WHERE id = ?').bind(+readers, +writers, tendril.tid).run()
    .then(() => undefined, () => undefined));
}

/**
 * Keep the page's org group rules (`onlog_group_rules`, read by host access) equal to the log's
 * grants to `org:<group>` on the page, and the groups the log names at all (`onlog_org_groups`: also
 * on a topic, in a group of the log or in a branch's read rule), whose ended memberships the host
 * looks up (groups/org-members.ts).
 */
function noteOrgGroupRules(tendril: Tendril, regs: AuthorityRegisters): void {
  const next: PageGroupRule[] = [...orgGroupGrantsOf(regs)].filter(([group]) => !group.startsWith('team:')).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([group, role]) => ({
    ruleId: group.replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+/u, '').slice(0, 64) || 'group',
    group,
    // The host serves each role by what it gives on the page: an owner's as an administrator's, a
    // key courier's (`read` and `courier`, no `write`) as a reader's
    role: (role === 'owner' || role === 'admin' ? 'admin' : role === 'writer' ? 'writer' : 'reader') as GroupRole,
  }));
  const named = [...groupsNamedBy(regs)].filter(group => !group.startsWith('team:')).sort();
  if (JSON.stringify(named) !== JSON.stringify(namedOrgGroups(tendril))) tendril.db.set('onlog_org_groups', named);
  if (JSON.stringify(next) === JSON.stringify(tendril.db.get<PageGroupRule[] | null>('onlog_group_rules', null) ?? [])) return;
  tendril.db.set('onlog_group_rules', next);
  // A member a new rule names may be here on an invitation of its own, which only this object knows
  const invited = next.length && tendril.env.ACCOUNTS ? invitedAccounts(tendril) : [];
  if (invited.length) tendril.ctx.waitUntil(noteInvited(tendril.env.ACCOUNTS, tendril.tid, invited).catch(err => console.error('invited members mirror failed', tendril.tid, err)));
}

/**
 * Keep `member_account_ids` (read by `accountIsPageMember`) equal to the signed-in accounts whose
 * devices are members of the page log now (a device whose grants stopped, such as one whose account
 * Home's list dropped on a page that grants `@signed-in` nothing, counts for nothing), plus the
 * accounts its delegations list or its grants name, which may sign in before their first device joins. That is the
 * account's host access by the page's plain URL.
 */
function noteMemberAccounts(tendril: Tendril, genesis: DomainLogGenesis, regs: AuthorityRegisters): void {
  const accounts = new Set<string>();
  const listed = noteHomeDelegation(tendril, regs);
  for (const { accountId } of pageMembers(genesis, regs)) {
    // Agents and hosted connections are not browser accounts (keyrings have none)
    if (accountId !== null && !accountId.includes(':')) accounts.add(accountId);
  }
  for (const account of listed) if (!account.includes(':')) accounts.add(account);
  // An account the page gives a role by name may sign in before its first device joins
  for (const g of regs.grants.values()) {
    const account = g.target === 'page' && g.subject.startsWith('acct:') ? g.subject.slice('acct:'.length) : '';
    if (account && !account.includes(':') && accountPageRole(regs, account) !== null) accounts.add(account);
  }
  const next = [...accounts].sort();
  if (JSON.stringify(next) !== JSON.stringify(tendril.db.get<string[]>('member_account_ids', []))) tendril.db.set('member_account_ids', next);
  // Whom an administrator removed (session/log-removal.mjs), who stays out whatever else would let them in
  const removed = [...removedAccountsOf(regs)].sort();
  if (JSON.stringify(removed) !== JSON.stringify(tendril.db.get<string[]>('removed_account_ids', []))) tendril.db.set('removed_account_ids', removed);
}

/** The page log's authority registers (members, roles, releases, routes, admission mode), or null before the page has a log. */
export async function pageLogRegisters(tendril: Tendril) {
  const logId = pageLogId(tendril);
  return logId === null ? null : logServiceHost(tendril).service.authorityRegisters(logId);
}

/** Paranoid mode on the page log: signed-in devices wait for approval (`admission_mode` `approval`). */
export async function pageLogParanoid(tendril: Tendril): Promise<boolean> {
  const regs = await pageLogRegisters(tendril);
  return regs !== null && registersParanoid(regs);
}

/** A granted agent's account on the page log: its devices join attested as it. */
export const AGENT_ACCOUNT_PREFIX = 'agent:';

const INVITE_ID_RE = /^[0-9a-f]{64}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{1,63}$/u;

/** The host-side email binding of a log invite (`invite_email:<inviteId>`), when it has one. */
export function inviteEmail(tendril: Tendril, inviteId: string): string | null {
  return tendril.db.get<string | null>(`invite_email:${inviteId}`, null);
}

/**
 * The invite this visit joins the page's log with, or null: the one its link was made for, unless
 * that is used up, withdrawn or over and the account is a member. Its next device then joins as the
 * account's, like any other, also when the person opens the invitation again. `deviceHex`: the
 * device that asks; one the invitation let in may still say whose it is.
 */
async function inviteToJoinWith(tendril: Tendril, principal: { readonly role: string; readonly accountId: string | null; readonly linkId: string | null } | null, deviceHex: string | null = null): Promise<{ readonly inviteId: string; readonly signsIn: boolean } | null> {
  const inviteId = principal?.role === 'guest' ? inviteOfLink(tendril, principal.linkId) : null, logId = pageLogId(tendril);
  if (inviteId === null || logId === null) return null;
  const { service } = logServiceHost(tendril), [genesis, regs] = await Promise.all([cachedGenesis(service, logId), service.authorityRegisters(logId)]), invite = regs.invites.get(inviteId);
  const usable = invite !== undefined && !invite.revoked && invite.uses < invite.maxUses && invite.expiresAtMs > tendril.now();
  if (!usable && principal!.accountId !== null && memberAccountIds(genesis, regs).has(principal!.accountId)) return null;
  const deviceId = deviceHex !== null ? principalOfSubject(deviceSubjectOf(deviceHex)) : null;
  const accepted = invite !== undefined && deviceId !== null && invite.redeemers.includes(deviceId) && !regs.revoked.has(deviceId);
  return { inviteId, signsIn: (usable || accepted) && inviteSignsIn(genesis, regs, invite.role) };
}

/** The log invite a guest page link was made for (`claimInvite`), when it was. */
export function inviteOfLink(tendril: Tendril, linkId: string | null | undefined): string | null {
  return linkId ? tendril.db.get<string | null>(`link_invite:${linkId}`, null) : null;
}

/**
 * Check a page log invite presented to the service's invite route: the token is the invite's
 * secret seed (its public key hashes to `inviteId`), the invite is on the log, not withdrawn,
 * expired or used up (unless `redeemed`: this account already came through it), and an
 * email-bound invite meets an account with that address. The log itself enforces the same when
 * the device redeems it; this decides whether to hand out the page.
 */
export async function checkLogInvite(tendril: Tendril, inviteId: string, token: string, emails: readonly string[], redeemed = false): Promise<{ role: string; expiresAtMs: number; branch: string | null }> {
  const logId = tendril.db.get<string | null>(LOG_KEY, null);
  if (logId === null) throw new HttpError(404, 'invite_unknown', 'This page has no log yet');
  const seed = Uint8Array.from(token.match(/../gu) ?? [], b => parseInt(b, 16));
  const id = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', createLogIdentity({ signingSeed: seed }).publicKey)), b => b.toString(16).padStart(2, '0')).join('');
  seed.fill(0);
  if (id !== inviteId) throw new HttpError(400, 'invite_link_invalid', 'This invite link is incomplete; ask for a new one.');
  const registers = await logServiceHost(tendril).service.authorityRegisters(logId);
  const invite = registers.invites.get(inviteId);
  if (!invite) throw new HttpError(404, 'invite_unknown', 'This invitation is not on the page yet.');
  if (invite.revoked) throw new HttpError(410, 'invite_revoked', 'This invitation was withdrawn.');
  if (invite.expiresAtMs <= tendril.now()) throw new HttpError(410, 'invite_expired', 'This invitation has expired.');
  // The account that used it may open the page through it again
  if (invite.uses >= invite.maxUses && !redeemed) throw new HttpError(410, 'invite_exhausted', 'This invitation was already used.');
  const bound = inviteEmail(tendril, inviteId);
  if (bound !== null && !emails.some(e => e.trim().toLowerCase() === bound)) {
    throw new HttpError(403, 'invite_email_mismatch', 'This invitation was sent to another email address. Sign in with that account.');
  }
  return { role: invite.role, expiresAtMs: invite.expiresAtMs, branch: registers.routes.get(`invite:${inviteId}`) ?? null };
}

/** The service's address for the page's invitations: signing in there with one gets somebody to a page that isn't open to everybody (accounts/page.ts `routeInvite`). */
const invitesAt = (tendril: Tendril): string => `${publicBase(tendril.env)}/invite/${tendril.tid}/`;

/**
 * Bind a log invite to an email address (the page owner or a managing agent): the service's invite
 * route then hands the page link only to a signed-in account with that address. It only narrows
 * who can use the invite; the log still decides the role, uses and expiry. Returns the invite's
 * URL on the service origin (`/invite/<page>/<inviteId>`), without the secret fragment.
 */
async function handleInviteEmail(tendril: Tendril, req: Request): Promise<Response> {
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  const body = await readJson<{ inviteId?: unknown; email?: unknown }>(req, 4096);
  const inviteId = typeof body.inviteId === 'string' && INVITE_ID_RE.test(body.inviteId) ? body.inviteId : null;
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!inviteId || email.length > 254 || !EMAIL_RE.test(email)) throw new HttpError(400, 'bad_request', 'An invite id and a valid email address are required');
  const logId = tendril.db.get<string | null>(LOG_KEY, null);
  if (logId === null) throw new HttpError(404, 'not_found', 'This page has no log yet');
  const invite = (await logServiceHost(tendril).service.authorityRegisters(logId)).invites.get(inviteId);
  if (!invite || invite.revoked) throw new HttpError(404, 'invite_unknown', 'That invite is not on the page log');
  const existing = inviteEmail(tendril, inviteId);
  if (existing !== null && existing !== email) throw new HttpError(409, 'invite_bound', 'That invite is bound to another address');
  tendril.db.set(`invite_email:${inviteId}`, email);
  return json({ inviteId, email, link: `${invitesAt(tendril)}${inviteId}` });
}

/**
 * A granted agent's `log/page`, `log/attest` and `log/openLog` (through `/api/agent/pages/<id>/`):
 * what its page opener needs, the host's sign-in attestation for its device as account
 * `agent:<id>`, and, for an agent that manages the page, opening the page's log before anyone
 * claims it. The owner's device gives the agent's account its role on-log (until then it joins
 * as the log's default self-admit role); an agent that opened the log gives the page's owner
 * account the owner role once someone claims the page. `log/home/<method>` reaches the Home log
 * the page follows (home-delegation.ts), for an agent that manages the page or while it follows.
 */
export async function handleAgentLog(tendril: Tendril, req: Request, rest: string, agent: { agentId: string; manage: boolean; publish: boolean }): Promise<Response> {
  const logId = tendril.db.get<string | null>(LOG_KEY, null);
  const accountId = `${AGENT_ACCOUNT_PREFIX}${agent.agentId}`;
  if (rest === 'log/page') {
    if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
    const owner = tendril.db.get<string | null>('owner_account', null);
    const toRestore = pageLogToRestore(tendril);
    // A team's page or Home: catch up with a roster change its Home did not take yet
    catchUpTeamRoster(tendril);
    let genesisWire: string | null = null;
    if (logId !== null) {
      const cached = cachedGenesisWire.get(tendril);
      if (cached && cached.logId === logId) {
        genesisWire = cached.wire;
      } else {
        try {
          genesisWire = encodeLogWire(await cachedGenesis(logServiceHost(tendril).service, logId));
          cachedGenesisWire.set(tendril, { logId, wire: genesisWire });
        } catch { /* restoreLogId / missing store handled downstream */ }
      }
    }
    // Each of these is a round trip or more, so they are asked together
    const asked = owner || agent.manage ? knownPageOwner(tendril) : null;
    const followed = owner && agent.manage ? homeOfPage(tendril).catch(() => null) : null;
    const [about, home, rosterLogId, centralAccess] = await Promise.all([
      asked, followed,
      agent.manage ? rosterLogIdOfPage(tendril, followed ?? undefined).catch(() => null) : null,
      agent.manage ? centralAccessOffer(tendril, { owner: asked }) : undefined,
    ]);
    return json({
      logId, ...(genesisWire ? { genesisWire } : {}), ...serviceKeys(tendril), ...settlementWindows(tendril), accountId, role: 'agent', invitesAt: invitesAt(tendril), creatorProfile: true, ...(logId === null ? { nowMs: Date.now() } : {}),
      // Where this agent reaches the log when its network does not reach the page's own host
      agentLogUrls: agentLogUrls(tendril.env, tendril.tid),
      // An agent appears under its handle on the page, with no prompt
      name: agentNameInfo(tendril, agent.agentId),
      // A lost log is restored from a device that holds it, never replaced by a new one
      mayCreate: logId === null && agent.manage && toRestore === null,
      ...(toRestore !== null ? { restoreLogId: toRestore } : {}),
      ...(logId === null && tendril.db.get<string | null>(LAST_DELETED_LOG_KEY, null) ? { deletedLogId: tendril.db.get<string>(LAST_DELETED_LOG_KEY, '') } : {}),
      ...(owner ? { owner } : {}),
      ...await agentsOfPage(tendril),
      ...(owner ? { homeInbox: about?.homeInbox ?? null } : {}),
      // The Home log whose list the page follows: an agent that manages the page sets following up
      // (it reaches Home's log through `log/home/<method>`), with no owner device needed
      ...(owner && agent.manage ? { homeLogId: home?.logId ?? null } : {}),
      // The team's roster log (team-roster.ts) on a team's page or Home: followed the same way
      ...(agent.manage ? { rosterLogId } : {}),
      // The host's central-access keyring, which an administrator admits as a key courier
      ...(agent.manage ? { centralAccess } : {}),
      ...(agent.manage ? openerHints(tendril) : {}),
    });
  }
  if (rest.startsWith('log/home/') || rest.startsWith('log/roster/')) {
    await admitPageTraffic(tendril.env, tendril.tid, null);
    const [, which, method = ''] = rest.split('/');
    return handleDelegationSourceLog(tendril, req, which as 'home' | 'roster', method, { role: 'agent', accountId, manage: agent.manage });
  }
  if (rest === 'log/home-seal') {
    if (req.method === 'GET') return json({ seal: tendril.db.get<HomeSeal | null>(HOME_SEAL_KEY, null) });
    if (req.method !== 'PUT') throw new HttpError(405, 'method_not_allowed');
    if (!agent.manage) throw new HttpError(403, 'forbidden', "Storing the page's Home seal needs the host:manage scope");
    return storeHomeSeal(tendril, req);
  }
  if (rest === 'log/definition') {
    if (!agent.manage) throw new HttpError(403, 'forbidden', 'Stating the application definition needs the host:manage scope');
    return handleDefinition(tendril, req);
  }
  if (rest === 'log/finality') {
    if (req.method !== 'GET' && !agent.manage) throw new HttpError(403, 'forbidden', "Choosing who anchors the page log needs the host:manage scope");
    if (req.method !== 'GET') await requireWritesOpen(tendril.env);
    return handleFinalitySetting(tendril, req, logId !== null);
  }
  if (rest === 'log/departures') {
    if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
    if (!agent.manage) throw new HttpError(403, 'forbidden', 'Seeing whose membership ended needs the host:manage scope');
    return handleDepartures(tendril);
  }
  if (rest === 'log/invite-email') {
    if (!agent.manage) throw new HttpError(403, 'forbidden', 'Email invites need the host:manage scope');
    await requireWritesOpen(tendril.env);
    return handleInviteEmail(tendril, req);
  }
  if (rest === 'log/assets') {
    if (!agent.publish) throw new HttpError(403, 'forbidden', 'Uploading release files needs the publication:write scope');
    await requireWritesOpen(tendril.env);
    // The agent's account once one claimed it: what that account's pages hold, it may take unsent
    const claimed = await tendril.env.ACCOUNTS.prepare('SELECT account_id FROM agents WHERE id = ?').bind(agent.agentId).first<{ account_id: string | null }>();
    const res = await handleLogAssets(tendril, req, claimed?.account_id ? accountPrincipal(claimed.account_id) : `agent:${agent.agentId}`);
    // A release waiting for these files (a restored log's, say) is served now
    await serveSettledReleases(tendril);
    return res;
  }
  if (rest === 'log/bootstrap-release') {
    if (!agent.publish) throw new HttpError(403, 'forbidden', 'Publishing needs the publication:write scope');
    await requireWritesOpen(tendril.env);
    return handleBootstrapRelease(tendril, req, `agent:${agent.agentId}`, logId !== null);
  }
  if (rest === 'log/openLog') {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    if (!agent.manage) throw new HttpError(403, 'forbidden', 'Opening the page log needs the host:manage scope');
    await admitPageTraffic(tendril.env, tendril.tid, null);
    return ownerLogCall(tendril, req, 'openLog', accountId, { publish: agent.publish });
  }
  if (rest === 'log/attest') {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    await requireWritesOpen(tendril.env);
    const body = await readJson<{ deviceHex?: unknown }>(req, 8192);
    if (typeof body.deviceHex !== 'string' || !/^[0-9a-f]{3904}$/.test(body.deviceHex)) {
      throw new HttpError(400, 'bad_request', 'deviceHex must be an ML-DSA-65 public key in hex');
    }
    if (logId === null) throw new HttpError(404, 'not_found', 'This page has no log yet');
    return json(logServiceHost(tendril).service.issueJoinAttestation(logId, { deviceHex: body.deviceHex, accountId, issuedAtMs: tendril.now() }));
  }
  throw new HttpError(404, 'not_found');
}

/** Whether `accountId` is a page agent (`agent:<id>`) or hosted connection (`mcp:<grant>`) the page no longer grants. */
export function isUngrantedAccount(tendril: Tendril, accountId: string): boolean {
  if (accountId.startsWith(AGENT_ACCOUNT_PREFIX)) {
    return tendril.db.all<{ one: number }>('SELECT 1 AS one FROM agent_grants WHERE agent_id=? LIMIT 1', accountId.slice(AGENT_ACCOUNT_PREFIX.length)).length === 0;
  }
  if (accountId.startsWith('mcp:')) {
    return tendril.db.all<{ one: number }>('SELECT 1 AS one FROM mcp_connections WHERE grant_id=? LIMIT 1', accountId.slice('mcp:'.length)).length === 0;
  }
  return false;
}

/** The page's hosted service over its store; the log's head records load on first use after a wake. */
export function logServiceHost(tendril: Tendril): PageLogHost {
  let host = hosts.get(tendril);
  if (host === undefined) {
    host = openStatelessLogHost(tendril.env, tendril.tid, {
      origins: logServiceOriginRule(tendril.env, ['https://tendril.internal']),
      now: () => tendril.now(),
      // A write through the object to a log the host anchors (host finality): its duty is due
      onAnchorDue: genesis => { const { anchorKeyHex } = serviceKeys(tendril); if (hostAnchorsLog(genesis, anchorKeyHex)) noteAnchorDue(tendril, hostInterval(genesis, anchorKeyHex)); },
      // An agent or hosted connection whose grant is gone (revoked, or removed from the page) is
      // refused at once, before an owner device removes its keys on the log. (An account Home's list
      // dropped needs nothing here: on a page that follows Home it holds no role on the log itself.)
      suspendedAccount: (_logId, accountId) => isUngrantedAccount(tendril, accountId) || endedAccounts.get(tendril)?.has(accountId) === true,
      noSignIn: accountId => isUngrantedAccount(tendril, accountId),
      // What this object commits itself reaches D1 as what the Worker commits does (notary-log.ts)
      onAuthority: async (logId, change) => {
        if (logId !== pageLogId(tendril) || !tendril.env.ACCOUNTS) return;
        try { await mirrorObjectAuthority(tendril.env, tendril.tid, await cachedGenesis(host!.service, logId), change); } catch (err) { console.error('page members mirror failed', tendril.tid, err); }
      },
      // The heavy builtins the page's programs use (log-builtins.ts): devices load them beside the boot
      prefetch: () => [...knownPageBuiltins(tendril)],
    });
    // Relayed signals go straight to the page's hibernating signal sockets
    host.service.signalListener = (logId, signal) => { void pushSignal(tendril, logId, signal); };
    // An authority fact that changes a branch's release: served before the call returns
    host.service.authorityListener = (logId, change) => {
      if (logId !== tendril.db.get<string | null>(LOG_KEY, null)) return;
      dropSignalHost(tendril);
      noteLogAuthorityChange(tendril, change.before, change.after);
      noteOpenRoles(tendril, openRolesOf(change.after));
      noteOrgGroupRules(tendril, change.after);
      // Members need the genesis (the page's roles and rules): read once per isolate
      const genesis = knownGenesis(logId);
      if (genesis) noteMemberAccounts(tendril, genesis, change.after);
      else tendril.ctx.waitUntil(cachedGenesis(host!.service, logId).then(g => noteMemberAccounts(tendril, g, change.after), () => undefined));
      // Central access: forget a removed keyring's secret, or seal keys to devices that joined without them
      noteCentralAuthority(tendril, change.after, change.before);
      // A Personal Home's new recovery request: its trusted contacts get a notice
      noteGuardianRequests(tendril, change.before, change.after);
    };
    hosts.set(tendril, host);
  }
  return host;
}

export const HOME_SEAL_KEY = 'home_seal';
const HOME_KEYRING_KEY = /^[0-9a-f]{3904}$/u;
export interface HomeSeal { keyring: string; inbox: string; box: Record<string, unknown> }

/**
 * What an opening owner (or managing agent) would otherwise ask for on every open: the keyring and
 * inbox of the page's Home seal (session/log-home-keyring.mjs checks only those) and the digest of
 * the stated application definition (the same one is not stated again).
 */
function openerHints(tendril: Tendril): { homeSeal: { keyring: string; inbox: string } | null; definitionDigest: string | null } {
  const seal = tendril.db.get<HomeSeal | null>(HOME_SEAL_KEY, null);
  return { homeSeal: seal ? { keyring: seal.keyring, inbox: seal.inbox } : null, definitionDigest: statedDefinitionDigest(tendril) };
}

/**
 * Replace the page's Home seal. The seal decides the page's one Home keyring, so a device replaces
 * it only while it still names the keyring the device saw (`replaces`: its keyring, or null for
 * none); two administrator devices linking at once then agree on one keyring (the loser adopts the
 * winner's, session/log-home-keyring.mjs). Answers `{ stored, seal }`: whether it was stored, and
 * the keyring and inbox of the seal the host holds now.
 */
async function storeHomeSeal(tendril: Tendril, req: Request): Promise<Response> {
  await requireWritesOpen(tendril.env);
  const body = await readJson<{ keyring?: unknown; inbox?: unknown; box?: unknown; replaces?: unknown }>(req, 16 * 1024);
  const seal = homeSealOf(body);
  if (seal === null || !(body.replaces === null || (typeof body.replaces === 'string' && HOME_KEYRING_KEY.test(body.replaces)))) {
    throw new HttpError(400, 'bad_request', 'keyring (ML-DSA-65 key), inbox (sha256 of the inbox key), box (a key envelope) and replaces (the keyring it replaces, or null) are required');
  }
  const current = tendril.db.get<HomeSeal | null>(HOME_SEAL_KEY, null);
  if ((current?.keyring ?? null) !== body.replaces) return json({ stored: false, seal: current ? { keyring: current.keyring, inbox: current.inbox } : null });
  tendril.db.set(HOME_SEAL_KEY, seal);
  return json({ stored: true, seal: { keyring: seal.keyring, inbox: seal.inbox } });
}

/** A Home seal a device sent, or null if it is none. */
function homeSealOf(value: unknown): HomeSeal | null {
  const s = value as { keyring?: unknown; inbox?: unknown; box?: unknown } | null | undefined;
  return typeof s?.keyring === 'string' && HOME_KEYRING_KEY.test(s.keyring) && typeof s.inbox === 'string' && /^[0-9a-f]{64}$/u.test(s.inbox)
    && s.box && typeof s.box === 'object' && !Array.isArray(s.box) && JSON.stringify(s.box).length <= 8192
    ? { keyring: s.keyring, inbox: s.inbox, box: s.box as Record<string, unknown> } : null;
}

export async function requirePageLink(tendril: Tendril, req: Request) {
  const bare = req.headers.get('x-tendril-bare') === '1';
  const link = bare ? tendril.mainLink() : await tendril.linkForKey(req.headers.get('x-tendril-key') ?? '');
  if (!link) throw new HttpError(404, 'not_found', 'Unknown or expired link');
  return { bare, link };
}

export async function pagePrincipal(tendril: Tendril, req: Request) {
  const { bare, link } = await requirePageLink(tendril, req);
  const { principal } = await authenticateLocalPage(tendril, req, link, { bare });
  const policy = await tendril.checkPagePolicy(principal.accountId, principal.sessionHash);
  if (policy === 'page') throw new HttpError(403, 'disabled', 'This tendril is unavailable');
  if (policy === 'visitor') throw new HttpError(401, 'unauthorized', 'Page sign-in required');
  if (principal.role === 'guest' && principal.accountId && !(await accountActive(tendril, principal.accountId))) {
    throw new HttpError(401, 'unauthorized', 'Page sign-in required');
  }
  const effectiveKey = bare ? undefined : (req.headers.get('x-tendril-key') ?? '');
  if (!currentPrincipal(tendril, principal, effectiveKey)) {
    throw new HttpError(401, 'unauthorized', 'Page sign-in required');
  }
  if (principal.role === 'owner' && principal.accountId && !(await tendril.env.ACCOUNT_RATE.limit({key: principal.accountId})).success) {
    throw new HttpError(429,'account_rate_limited','This account is receiving too many page requests.',undefined,{'Retry-After':'5'});
  }
  return principal;
}

const LOG_SERVICE_ALLOWED = new Set<string>(LOG_SERVICE_METHODS);
/**
 * Whether `rest` (what follows `/api/agent/pages/<id>/`) is a page-log call this Worker answers a
 * granted agent itself (agent-log-route.ts). `openLog` opens the log through the page's object, as
 * `log/page` reads from it.
 */
export function isAgentLogCall(rest: string): boolean {
  const method = rest.startsWith('log/') ? rest.slice('log/'.length) : '';
  return method === 'capabilities' || method === 'getBlob' || (method !== 'openLog' && LOG_SERVICE_ALLOWED.has(method));
}
export const LOG_SERVICE_READ_ONLY = new Set<LogServiceMethod>([
  'info',
  'boot',
  'fetchLockbox',
  'listLockboxes',
  'lockboxPresence',
  'standing',
  'getLatestCheckpoint',
  'askClosing',
  'pullAfter',
  'newsSince',
  'certificatesAfter',
  'compareCopies',
  'entriesNamed',
  'keys',
  'genesisOf',
  'copySize',
  'getContent',
  'holdsContent',
  'contentSize',
]);

const LOG_BYTES_CACHE_TTL_MS = 30_000;
const cachedLogBytes = new WeakMap<Tendril, { bytes: number; expiresAt: number }>();

async function checkLogStorageBudget(tendril: Tendril): Promise<void> {
  const owner = tendril.db.get<string | null>('owner_account', null);
  const ent = owner ? await cachedAccountEntitlements(tendril.env, owner).catch(() => null) : null;
  if (ent?.unlimitedHost) return;
  const pageLimit = ent?.quotas.pageStorageBytes ?? PLANS.free.quotas.pageStorageBytes;
  let sqlBytes = 0;
  try { sqlBytes = tendril.ctx.storage.sql.databaseSize; } catch { return; }
  const now = Date.now();
  const cached = cachedLogBytes.get(tendril);
  let logBytes: number;
  if (cached && cached.expiresAt > now && sqlBytes + cached.bytes < pageLimit * 0.8) {
    logBytes = cached.bytes;
  } else {
    logBytes = await notaryLogBytes(tendril.env, tendril.tid);
    cachedLogBytes.set(tendril, { bytes: logBytes, expiresAt: now + LOG_BYTES_CACHE_TTL_MS });
  }
  if (sqlBytes + logBytes >= pageLimit) {
    cachedLogBytes.delete(tendril);
    throw new HttpError(413, 'quota', 'Page storage limit reached');
  }
}

/**
 * `GET _tendril/log/source-commit?sha=`: one Git commit object of a public page's source, for a page
 * that pins it (contract/source-upstreams.mjs), so it need not open this page's log. Its trees and
 * files are public content (`getContent`). A page that is not open to every reader answers as if it
 * had none; 202 while the host still reads the log for commits.
 */
async function handleSourceCommit(tendril: Tendril, sha: string): Promise<Response> {
  if (!/^[0-9a-f]{40}$/u.test(sha)) throw new HttpError(400, 'bad_request', 'Expected ?sha=<40 hex>.');
  const logId = pageLogId(tendril);
  if (logId === null || !tendril.db.get<boolean>('open_readers', false)) throw new HttpError(404, 'not_found');
  const { service } = logServiceHost(tendril);
  const { began } = await service.authorityRegisters(logId);
  const found = await findSourceCommit({
    sha,
    domains: began.records.filter(domain => domain.privacy.content === 'public').map(domain => domain.domain),
    pull: (domain, cursor, limit) => service.pullAfter(logId, domain, cursor, { limit }),
    entry: async (domain, factId) => (await service.entriesNamed(logId, domain, [factId])).entries[0],
    state: { get: key => tendril.db.get(key, null), set: (key, value) => tendril.db.set(key, value) },
  });
  // Named by its hash, so it may be cached (`json` never is)
  if (found.status === 'found') return Response.json({ logId, sha, raw: found.raw }, { headers: { 'Cache-Control': 'public, max-age=3600' } });
  if (found.status === 'reading') return json({ status: 'reading' }, 202);
  throw new HttpError(404, 'not_found');
}

/**
 * The page's agents and connected assistants with their roles, for a device that governs the page to
 * keep its log in step. Neither when the assistants can't be asked now: a list without them would
 * have the device take them off the log.
 */
const agentsOfPage = (t: Tendril) => assistantLogAccounts(t).then(hosted => ({ agents: agentLogAccounts(t, AGENT_ACCOUNT_PREFIX), hosted }), error => {
  console.error('The page opens without its list of agents; the next opening asks again', error);
  return {};
});

const cachedGenesisWire = new WeakMap<Tendril, { readonly logId: string; readonly wire: string }>();

/** Sign, as the page's sign-in service, that the device a request names is `accountId`'s. `visitor`: who asks on the page itself (not from their Home). */
async function attestDevice(tendril: Tendril, req: Request, accountId: string, visitor: PagePrincipal | null = null): Promise<Response> {
  requireNotRemoved(tendril, accountId);
  const left = await endedVisit(tendril, accountId);
  if (left) throw endedVisitError(left);
  const { deviceHex } = await readJson<{ deviceHex?: unknown }>(req, 4096);
  const logId = tendril.db.get<string | null>(LOG_KEY, null);
  if (typeof deviceHex !== 'string' || !HOME_KEYRING_KEY.test(deviceHex)) throw new HttpError(400, 'bad_request', 'deviceHex must be an ML-DSA-65 public key in hex');
  if (logId === null) throw new HttpError(404, 'not_found', 'This page has no log yet');
  const invite = await inviteToJoinWith(tendril, visitor, deviceHex);
  if (invite?.signsIn === false && !tendril.db.get<boolean>('open_readers', false)) throw new HttpError(403, 'invite_without_account', 'This invitation is joined without an account');
  // The join comes next: the page keys the host's keyring seals this device are taken meanwhile
  prepareCentralKeys(tendril);
  // The account's verified organization groups ride along: the log's org group rules read them.
  // So does an active team membership on a team-owned page, so team members can join alone
  const [verified, teamRow] = await Promise.all([
    accountVerifiedGroups(tendril.env, accountId).catch(() => [] as string[]),
    tendril.env.ACCOUNTS?.prepare(
      `SELECT t.owner_team_id AS team_id, tm.role AS role
       FROM tendrils t JOIN team_members tm ON tm.team_id = t.owner_team_id AND tm.account_id = ?
       WHERE t.id = ? AND t.owner_team_id IS NOT NULL AND (tm.expires_at IS NULL OR tm.expires_at > ?)`,
    ).bind(accountId, tendril.tid, tendril.now()).first<{ team_id: string; role: RosterRole }>().catch(() => null) ?? null,
  ]);
  const groups = verified.filter(group => GROUP_ID_RE.test(group)).sort().slice(0, ATTESTED_GROUPS_MAX);
  const pageRole = teamRow ? ROSTER_PAGE_ROLE[teamRow.role] : null;
  if (teamRow && pageRole && groups.length < ATTESTED_GROUPS_MAX) groups.push(`team:${teamRow.team_id}:${pageRole}`);
  await noteLetIn(tendril, accountId, groups.filter(group => !group.startsWith('team:')));
  if (visitor) noteDeviceBrowser(tendril, visitor, deviceHex);
  return json(logServiceHost(tendril).service.issueJoinAttestation(logId, { deviceHex, accountId, issuedAtMs: tendril.now(), groups }));
}

export async function handleLogService(tendril: Tendril, req: Request, url: URL): Promise<Response> {
  // Validate the page link before touching storage or servicing any log method (expired/revoked links get 404).
  await requirePageLink(tendril, req);
  // Closed (invite-only) transitory room: bare-URL log access is denied; visitors must use the /s/<key>/ invite link.
  if (isTransitoryRoom(tendril) && !tendril.db.get<boolean>('open_readers', false) && req.headers.get('x-tendril-bare') === '1') {
    await pagePrincipal(tendril, req);
  }
  const subPath = url.pathname.replace(/^\/log/, '') || '/';
  if (subPath === '/signals') return acceptLogSignalSocket(tendril, req);
  if (subPath === '/capabilities') {
    if (req.method !== 'GET') return wire(405, { error: 'LOG_METHOD_NOT_ALLOWED: use GET' });
    await admitPageTraffic(tendril.env, tendril.tid, null);
    return json(logServiceCapabilities());
  }

  // What a page's Worker needs to open its log: the log's id (null before the owner creates it),
  // the page's service key (the sign-in attestation issuer, and the anchoring key on a page with
  // host finality), who anchors a log the page creates, and who is asking.
  if (subPath === '/page') {
    if (req.method !== 'GET') return wire(405, { error: 'LOG_METHOD_NOT_ALLOWED: use GET' });
    await admitPageTraffic(tendril.env, tendril.tid, null);
    let principal: Awaited<ReturnType<typeof pagePrincipal>> | null = null;
    try { principal = await pagePrincipal(tendril, req); } catch (err) { if (!(err instanceof HttpError) || (err.status !== 401 && err.status !== 403)) throw err; }
    const logId = tendril.db.get<string | null>(LOG_KEY, null);
    const toRestore = pageLogToRestore(tendril);
    // A team's page or Home: catch up with a roster change its Home did not take yet
    if (principal?.accountId) catchUpTeamRoster(tendril);
    // Inline the log genesis directly into /page to save the separate genesisOf cold-boot round trip,
    // memoized per Durable Object + logId (a log's genesis is immutable) so warm reloads never hit R2.
    let genesisWire: string | null = null;
    if (logId !== null) {
      const cached = cachedGenesisWire.get(tendril);
      if (cached && cached.logId === logId) {
        genesisWire = cached.wire;
      } else {
        try {
          genesisWire = encodeLogWire(await cachedGenesis(logServiceHost(tendril).service, logId));
          cachedGenesisWire.set(tendril, { logId, wire: genesisWire });
        } catch { /* restoreLogId / missing store handled downstream */ }
      }
    }
    const owner = principal?.role === 'owner';
    const transitory = isTransitoryRoom(tendril);
    const roomInfo = roomParticipantInfo(tendril);
    const about = owner ? knownPageOwner(tendril) : null;
    const homePromise = owner ? homeOfPage(tendril).catch(() => null) : null;
    const [name, homeInbox, home, rosterLogId, ownerTeamId, centralAccess, invite, agents] = await Promise.all([
      principal?.accountId ? pageNameInfo(tendril, principal.accountId).catch(() => null) : null,
      about?.then(known => known?.homeInbox ?? null) ?? null,
      homePromise,
      owner ? (async () => (await rosterLogIdOfPage(tendril, homePromise ? await homePromise : undefined).catch(() => null)))() : null,
      owner && tendril.env.ACCOUNTS ? tendril.env.ACCOUNTS.prepare('SELECT owner_team_id FROM tendrils WHERE id = ?').bind(tendril.tid).first<string | null>('owner_team_id').catch(() => null) : null,
      about ? centralAccessOffer(tendril, { owner: about }) : null,
      inviteToJoinWith(tendril, principal),
      owner ? agentsOfPage(tendril) : null,
    ]);
    // Home is on its way (made after the page opened, say), or the accounts can't say now whether it
    // is: the open page asks again. Never Home itself
    const known = await about;
    const homeComing = owner && !isHome(tendril) && (known === null || known.homeComing);
    return json({
      logId,
      ...(genesisWire !== null ? { genesisWire } : {}),
      ...((owner || transitory) && logId === null ? { creatorProfile: true, nowMs: Date.now(), ...(transitory ? { mayCreate: true } : {}), ...(isHome(tendril) ? { home: true } : {}) } : {}),
      ...(roomInfo.participantCap !== null || transitory ? {
        room: {
          participants: roomInfo.participants,
          participantCap: roomInfo.participantCap,
          visibility: isLinkGatedRoom(tendril) ? 'closed' : 'open',
          transitory,
        },
      } : {}),
      // The log the host lost: a device that holds its history restores it (session/log-page.mjs)
      ...(toRestore !== null ? { restoreLogId: toRestore } : {}),
      // The log its administrators deleted last: a device that kept it does not bring it back
      ...(logId === null && tendril.db.get<string | null>(LAST_DELETED_LOG_KEY, null) ? { deletedLogId: tendril.db.get<string>(LAST_DELETED_LOG_KEY, '') } : {}),
      ...serviceKeys(tendril),
      ...settlementWindows(tendril),
      accountId: principal?.accountId ?? null,
      role: principal?.role ?? null,
      ...(principal?.accountId ? { invitesAt: invitesAt(tendril) } : {}),
      // The name the signed-in person shows here (page-names.ts): joins carry it, the name line offers it
      ...(principal?.accountId ? { name } : {}),
      // A guest who came through an invite redeems it on the log (its role), not the sign-in check
      ...(invite !== null ? { invite: invite.inviteId } : {}),
      // The page's granted agents, for the owner's device to keep their log roles in step
      ...agents,
      // The owner's Home inbox key: an administrator seals the page's Home keyring secret to it
      ...(principal?.role === 'owner' ? { homeInbox } : {}),
      ...(homeComing ? { homeComing } : {}),
      // The Home log whose list of people the page follows (session/log-home-delegation.mjs): the
      // owner's Personal Home, or for a team's page the team's Home
      ...(principal?.role === 'owner' ? { homeLogId: home?.logId ?? null } : {}),
      // The team's roster log (team-roster.ts), on a team's page or its Home: followed like Home's list
      ...(principal?.role === 'owner' ? { rosterLogId, ...(ownerTeamId ? { ownerTeamId } : {}) } : {}),
      // The host's central-access keyring (null: off, paranoid or a public page), which the owner's
      // device admits: in the first fact of the log it makes, or later
      ...(principal?.role === 'owner' ? { centralAccess } : {}),
      ...(principal?.role === 'owner' ? openerHints(tendril) : {}),
    });
  }

  if (subPath === '/source-commit') {
    if (req.method !== 'GET') return wire(405, { error: 'LOG_METHOD_NOT_ALLOWED: use GET' });
    await admitPageTraffic(tendril.env, tendril.tid, null);
    return handleSourceCommit(tendril, url.searchParams.get('sha') ?? '');
  }

  // Who anchors the page log (log-anchors.ts): the page owner chooses before the log exists
  if (subPath === '/finality') {
    if (req.method === 'GET') { await admitPageTraffic(tendril.env, tendril.tid, null); return handleFinalitySetting(tendril, req, pageLogId(tendril) !== null); }
    const principal = await pagePrincipal(tendril, req);
    if (principal.role !== 'owner' || !principal.accountId) throw new HttpError(403, 'forbidden', "Only the page's owner chooses who anchors its log");
    await requireWritesOpen(tendril.env);
    return handleFinalitySetting(tendril, req, pageLogId(tendril) !== null);
  }

  // Central access (central-access.ts): its status, and the owner turning it off or on again
  if (subPath === '/central-access') {
    const principal = await pagePrincipal(tendril, req);
    if (principal.role !== 'owner' || !principal.accountId) throw new HttpError(403, 'forbidden', "Only the page's owner changes central access");
    return handleCentralAccess(tendril, req);
  }

  // The page's Home keyring secret sealed to the owner's Home inbox key: public ciphertext Home
  // fetches (from its own origin) to open the page on a new device of the account
  if (subPath === '/home-seal') {
    await admitPageTraffic(tendril.env, tendril.tid, null);
    if (req.method === 'GET') return json({ seal: tendril.db.get<HomeSeal | null>(HOME_SEAL_KEY, null) }, 200, { 'Cache-Control': 'no-store' });
    if (req.method !== 'PUT') return wire(405, { error: 'LOG_METHOD_NOT_ALLOWED: use GET or PUT' });
    const principal = await pagePrincipal(tendril, req);
    if (principal.role !== 'owner') throw new HttpError(403, 'forbidden', "Only the page's owner (or its agent) stores its Home seal");
    return storeHomeSeal(tendril, req);
  }

  // The page's application definition (its commands and queries, routed to topics), which the
  // owner's device states for hosted MCP to bind its session to
  if (subPath === '/definition') {
    const principal = await pagePrincipal(tendril, req);
    if (principal.role !== 'owner' || !principal.accountId) throw new HttpError(403, 'forbidden', 'Only the page owner states its application definition');
    return handleDefinition(tendril, req);
  }

  // The host's sign-in attestation: the signed-in account vouches that `deviceHex` acts for it on
  // the page's log, which the log trusts when it names this service among its trusted issuers.
  if (subPath === '/assets') {
    // The page owner stores a release's files ahead of publishing it on the log
    const principal = await pagePrincipal(tendril, req);
    if (principal.role !== 'owner' || !principal.accountId) throw new HttpError(403, 'forbidden', 'Only the page owner uploads release files here');
    await requireWritesOpen(tendril.env);
    const res = await handleLogAssets(tendril, req, accountPrincipal(principal.accountId));
    await serveSettledReleases(tendril);
    return res;
  }
  if (subPath === '/invite-email') {
    const principal = await pagePrincipal(tendril, req);
    if (principal.role !== 'owner' || !principal.accountId) throw new HttpError(403, 'forbidden', 'Only the page owner sends email invites from the page');
    await requireWritesOpen(tendril.env);
    return handleInviteEmail(tendril, req);
  }
  // Members whose organization membership ended (groups/org-groups.ts), for an administrator's device
  if (subPath === '/departures') {
    if (req.method !== 'GET') return wire(405, { error: 'LOG_METHOD_NOT_ALLOWED: use GET' });
    const principal = await pagePrincipal(tendril, req);
    if (principal.role !== 'owner' && !isLogAdministrator(tendril, await logBranchState(tendril), principal)) throw new HttpError(403, 'forbidden', 'Only administrators see whose membership ended');
    return handleDepartures(tendril);
  }
  // The name the signed-in person shows on this page, and their choice (page-names.ts)
  if (subPath === '/name') {
    const principal = await pagePrincipal(tendril, req);
    if (!principal.accountId) throw new HttpError(401, 'unauthorized', 'Sign in to choose a name');
    if (req.method !== 'GET') await requireWritesOpen(tendril.env);
    return handlePageName(tendril, req, principal.accountId);
  }
  if (subPath === '/attest') {
    if (req.method !== 'POST') return wire(405, { error: 'LOG_METHOD_NOT_ALLOWED: use POST' });
    const principal = await pagePrincipal(tendril, req);
    if (!principal.accountId) throw new HttpError(401, 'unauthorized', 'Sign in to join this log');
    // Owner requests already paid at pagePrincipal; preserve the signed-in guest attestation charge.
    await admitPageTraffic(tendril.env, tendril.tid, principal.role === 'owner' ? null : tendril.db.get<string | null>('owner_account', null));
    await requireWritesOpen(tendril.env);
    return attestDevice(tendril, req, principal.accountId, principal);
  }

  // The Home log and the team roster log the page follows, as its devices reach them (home-delegation.ts)
  if (subPath.startsWith('/home/') || subPath.startsWith('/roster/')) {
    await admitPageTraffic(tendril.env, tendril.tid, null);
    const [, which, method = ''] = subPath.split('/');
    return handleDelegationSourceLog(tendril, req, which as 'home' | 'roster', method, await pagePrincipal(tendril, req));
  }

  const method = subPath.slice(1) as LogServiceMethod;
  const isBlob = subPath === '/getBlob';
  // Validate route & HTTP method BEFORE calling logServiceHost() so bogus requests never allocate an identity row.
  if (!isBlob && !LOG_SERVICE_ALLOWED.has(method)) return wire(404, { error: `LOG_METHOD_UNKNOWN: ${method}` });
  if (method === 'getContent' || isBlob) {
    if (req.method !== 'GET') return wire(405, { error: `LOG_METHOD_NOT_ALLOWED: ${isBlob ? 'getBlob' : 'getContent'} uses GET` });
  } else if (req.method !== 'POST' && !(req.method === 'GET' && method === 'pullAfter')) {
    return wire(405, { error: 'LOG_METHOD_NOT_ALLOWED: use POST' });
  }

  if (OWNER_METHODS.has(method)) {
    // A page has one log, which its signed-in owner opens (or the first visitor on an unowned
    // transitory shared room when its log does not exist yet).
    const principal = await pagePrincipal(tendril, req);
    const transitoryOpen = method === 'openLog' && isTransitoryRoom(tendril) && pageLogId(tendril) === null;
    if (!transitoryOpen && (principal.role !== 'owner' || !principal.accountId)) {
      throw new HttpError(403, 'forbidden', 'Only the page owner opens or adopts its log');
    }
    await admitPageTraffic(tendril.env, tendril.tid, null);
    return ownerLogCall(tendril, req, method, principal.accountId ?? '', { principal });
  }
  // On private bare-URL pages, block unauthenticated CAS existence probing (`holdsContent`) while
  // keeping signature-carrying Chronolog device flows (`boot`, `submitEntries`, `pullAfter`, etc.) working.
  if (method === 'holdsContent' && req.headers.get('x-tendril-bare') === '1' && !tendril.db.get<boolean>('open_readers', false)) {
    await pagePrincipal(tendril, req);
  }
  // Visitor/device-signed log calls charge only the page's public budget, never the owner's account budget.
  await admitPageTraffic(tendril.env, tendril.tid, null);
  if (!isBlob && !LOG_SERVICE_READ_ONLY.has(method)) {
    await requireWritesOpen(tendril.env);
    if (method !== 'deleteLog') await checkLogStorageBudget(tendril);
  }
  const host = logServiceHost(tendril);
  // The boot answer names the builtins the page's current bindings use (scanned once per change)
  if (method === 'boot') await pageBuiltins(tendril).catch(() => {});
  const rosterId = teamRosterLogId(tendril);
  let rosterDenied: Response | null = null;
  const guardedHost = rosterId === null ? host : {
    async call(m: LogServiceMethod, args: readonly unknown[]) {
      const first = args[0] as { logId?: unknown; genesis?: { logId?: unknown } } | string | undefined;
      const named = typeof first === 'string' ? first : (first?.logId ?? first?.genesis?.logId);
      if (named === rosterId) {
        rosterDenied = wire(403, { error: "FORBIDDEN: the team's roster is read through _tendril/log/roster" });
        return null;
      }
      return host.call(m, args);
    },
  };
  const handler = createLogServiceHandler(guardedHost, {
    prefix: '/log',
    methods: LOG_SERVICE_METHODS.filter(m => !OWNER_METHODS.has(m)),
  });
  let request = req, restoring: string | null = null, lastRestoreStep = false;
  if (RESTORE_METHODS.has(method)) {
    const checked = await checkRestoreCall(tendril, req, method);
    if (checked instanceof Response) return checked;
    ({ request, logId: restoring, lastStep: lastRestoreStep } = checked);
  }
  const res = await handler(request);
  if (rosterDenied !== null) return rosterDenied;
  if (res === null) throw new HttpError(404, 'not_found');
  if (method === 'giveCopy' && res.ok && restoring !== null && lastRestoreStep) await noteRestoredLog(tendril, restoring);
  if (method === 'deleteLog' && res.ok) {
    const deleted = (await readLogAnswer(res.clone()) as { result?: { deletedLogId?: unknown } }).result?.deletedLogId;
    if (typeof deleted === 'string') { tendril.db.set(DELETED_LOG_KEY(deleted), true); tendril.db.set(LAST_DELETED_LOG_KEY, deleted); forgetCentralKey(tendril); }
    tendril.db.set(LOG_KEY, null);
    await noteTeamHomeLog(tendril.env, tendril.tid, tendril.db.get(HOME_SETUP_KEY, null), null);
  }
  // A published release is served before its publisher hears back
  await serveSettledReleases(tendril);
  return res;
}

/** The page's service key, as a page opens or creates its log: issuer and (with host finality) anchoring key. */
function serviceKeys(tendril: Tendril): { issuerPublicKeyHex: string; anchorKeyHex: string; finality: 'owners' | 'host' } {
  const key = serviceIdentityForPage(tendril.env, tendril.tid).publicKeyHex;
  return { issuerPublicKeyHex: key, anchorKeyHex: key, finality: pageFinality(tendril) };
}

/** A test host's page-log windows (log-anchors.ts `testSettlementWindows`), which a log the page creates names. */
function settlementWindows(tendril: Tendril): { settlementWindows?: { quietMs: number; intervalMs: number } } {
  const windows = testSettlementWindows(tendril.env);
  return windows ? { settlementWindows: windows } : {};
}

/**
 * The host's anchoring duty for the page log, on the object's alarm (log-anchors.ts): only on a page
 * whose log names the service key, and only when a write made it due.
 */
export async function runPageAnchorDuty(tendril: Tendril): Promise<number> {
  return runAnchorDutyIfDue(tendril, pageLogId(tendril), logServiceHost(tendril).service, serviceKeys(tendril).anchorKeyHex);
}
export { anchorDutyDue };

/**
 * Who holds access to the page log, as its owner's Home lists it: members, join requests, invites, central access.
 * `noted`: what the host saw of the asking person's own devices (device-browsers.ts); nobody else is told.
 */
export async function pageAccessSummary(tendril: Tendril, noted: ReturnType<typeof deviceBrowsers> = new Map()) {
  const logId = pageLogId(tendril);
  const central = await centralAccessStatus(tendril);
  if (logId === null) return { logId: null, central };
  const service = logServiceHost(tendril).service;
  const [regs, genesis] = await Promise.all([service.authorityRegisters(logId), cachedGenesis(service, logId)]);
  const seal = tendril.db.get<HomeSeal | null>(HOME_SEAL_KEY, null);
  const homeListed = delegatedAccounts(regs, tendril.now());
  const members = pageMembers(genesis, regs).map(m => ({
    publicKey: m.publicKey, role: m.role, accountId: m.accountId,
    keyring: m.keyringScope === null ? null : m.keyringScope.replace(/^invite:.*/u, 'invite'),
    keyReady: regs.wrapKeys.has(principalOfSubject(deviceSubjectOf(m.publicKey))),
    /** The page gives its account a role by name, beside any list it follows. */
    ...(m.accountId !== null && accountPageRole(regs, m.accountId) !== null ? { named: true } : {}),
    ...(principalOfSubject(deviceSubjectOf(m.publicKey)) === genesis.creator ? { creator: true } : {}),
    ...(noted.has(m.publicKey) ? { ...noted.get(m.publicKey)! } : {}),
  }));
  // The role a signed-in account the page names no other way holds: the page's grant to `@signed-in`
  const signedInRole = strongestRole(pageGrantsTo(regs, SIGNED_IN));
  const accountRole = (accountId: string) => accountPageRole(regs, accountId);
  return {
    logId,
    private: regs.groups.size > 0,
    admissionMode: regs.admissionMode,
    approvalScope: regs.approvalScope,
    /** The role the owner account's devices hold (the owner grant, `grp:owners`'s on the page). */
    ownerGrant: ownerGrantOf(regs),
    /** The role a signed-in account the page names no other way gets (null: it asks to join). */
    defaultJoinRole: signedInRole,
    openRoles: openRolesOf(regs),
    members,
    requests: [...regs.joinRequests].map(([pk, r]) => {
      const named = r.accountId !== undefined ? accountRole(r.accountId) : null;
      const throughHome = r.accountId !== undefined && homeListed.has(r.accountId);
      return {
        publicKey: pk, accountId: r.accountId ?? null, requestedAtMs: r.requestedAtMs,
        ...(named !== null ? { accountRole: named } : {}),
        // An account the page's Home list names: approved, it inherits the role Home gives it
        ...(throughHome ? { throughHome: true } : {}),
        // The role it joins with as it asked (its invite's, its account's, else the role an
        // approval grants by default); null: nothing on the page names it, so its approver picks one
        role: r.role ?? named ?? regs.defaultRole ?? signedInRole,
      };
    }),
    invites: [...regs.invites].map(([inviteId, i]) => ({ inviteId, role: i.role, maxUses: i.maxUses, uses: i.uses, expiresAtMs: i.expiresAtMs, revoked: i.revoked, email: inviteEmail(tendril, inviteId) })),
    /** The page is linked to the owner's Home: Home holds its keyring (an owner) through the seal. */
    homeLinked: seal !== null && members.some(m => m.publicKey === principalOfSubject(deviceSubjectOf(seal.keyring))),
    homeSeal: seal && { keyring: seal.keyring, inbox: seal.inbox },
    /** The page follows a Home's list of people (`delegate` to its view), as of which cut. */
    homeDelegation: delegationSummary(regs, 'home'),
    /** The page follows its team's roster (`delegate` to the roster log's view, team-roster.ts), as of which cut. */
    rosterDelegation: delegationSummary(regs, TEAM_ROSTER_ALIAS),
    central,
  };
}

/** The largest body Home forwards to a page's log service. */
export const HOME_PROXY_MAX_BODY_BYTES = LOG_SERVICE_MAX_BODY_BYTES;

/** Log service methods the owner's Home may call on a page's log: its signed calls, never those that put, restore or delete a log. */
const HOME_PROXY_METHODS = LOG_SERVICE_METHODS.filter(m => !OWNER_METHODS.has(m) && m !== 'deleteLog' && !RESTORE_METHODS.has(m));

/**
 * The page log as its owner's Personal Home reaches it (`/_tendril/account/t/<page>/log/<sub>` on
 * Home's origin; `/account/log/<sub>` here, once Home's object checked the account owns the page):
 * who holds access (`access`), the Home seal, email invite binding, central access, and the log
 * service's signed calls, which Home makes as the page's Home keyring.
 */
export async function handleOwnerLogProxy(tendril: Tendril, req: Request, sub: string, accountId: string): Promise<Response> {
  if (tendril.db.get<string | null>('owner_account', null) !== accountId) throw new HttpError(403, 'forbidden', 'Not your page');
  if (sub === 'access') {
    if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
    return json(await pageAccessSummary(tendril, deviceBrowsers(tendril, accountId)), 200, { 'Cache-Control': 'no-store' });
  }
  // The owner's Home renews the page's Home keyring after one of their devices was removed
  if (sub === 'hold-devices') {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    const body = await readJson<{ browser?: unknown; keys?: unknown }>(req, 128 * 1024);
    const keys = Array.isArray(body.keys) ? body.keys.filter((key): key is string => typeof key === 'string' && HOME_KEYRING_KEY.test(key)).slice(0, HELD_DEVICES_MAX) : [];
    const held = await holdOwnerDevices(tendril, accountId, typeof body.browser === 'string' ? body.browser : null, keys, tendril.db.get<HomeSeal | null>(HOME_SEAL_KEY, null)?.keyring ?? null);
    return json({ held, access: await pageAccessSummary(tendril, deviceBrowsers(tendril, accountId)) }, 200, { 'Cache-Control': 'no-store' });
  }
  if (sub === 'home-seal') {
    // Home renews the key it opens the page with (session/log-home-keyring.mjs)
    if (req.method === 'PUT') return storeHomeSeal(tendril, req);
    if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
    return json({ seal: tendril.db.get<HomeSeal | null>(HOME_SEAL_KEY, null) }, 200, { 'Cache-Control': 'no-store' });
  }
  if (sub === 'invite-email') {
    await requireWritesOpen(tendril.env);
    return handleInviteEmail(tendril, req);
  }
  if (sub === 'central-access') return handleCentralAccess(tendril, req);
  // Home joins as a device of the owner where the page takes the sign-in service's word and Home has no keyring
  if (sub === 'attest') {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    await requireWritesOpen(tendril.env);
    return attestDevice(tendril, req, accountId);
  }
  const method = sub as LogServiceMethod;
  const isBlob = sub === 'getBlob';
  if (!isBlob && !HOME_PROXY_METHODS.includes(method)) return wire(404, { error: `LOG_METHOD_UNKNOWN: ${method}` });
  const isGet = req.method === 'GET' && (method === 'getContent' || isBlob || method === 'pullAfter');
  if ((method === 'getContent' || isBlob) && req.method !== 'GET') return wire(405, { error: `LOG_METHOD_NOT_ALLOWED: ${isBlob ? 'getBlob' : 'getContent'} uses GET` });
  if (!isGet && req.method !== 'POST') return wire(405, { error: 'LOG_METHOD_NOT_ALLOWED: use POST' });
  await admitPageTraffic(tendril.env, tendril.tid, null);
  if (!isBlob && !LOG_SERVICE_READ_ONLY.has(method)) {
    await requireWritesOpen(tendril.env);
    await checkLogStorageBudget(tendril);
  }
  const host = logServiceHost(tendril);
  const handler = createLogServiceHandler({ call: (m, args) => host.callFromHome(m, args) }, { prefix: '/log', methods: HOME_PROXY_METHODS });
  const reqUrl = new URL(req.url);
  const proxyHeaders: Record<string, string> = {};
  if (req.headers.get('accept')) proxyHeaders.accept = req.headers.get('accept')!;
  if (!isGet) proxyHeaders['content-type'] = req.headers.get('content-type') ?? 'application/json';
  const res = await handler(new Request(`https://tendril.internal/log/${method}${reqUrl.search}`, {
    method: req.method,
    headers: proxyHeaders,
    ...(!isGet ? { body: await req.arrayBuffer() } : {}),
  }));
  if (res === null) throw new HttpError(404, 'not_found');
  await serveSettledReleases(tendril);
  return res;
}

/** Serve the page log's releases if an authority fact changed them (see `log-publications.ts`). */
/** `known`: the log's registers, for a caller that has just read them. */
export async function serveSettledReleases(tendril: Tendril, known?: AuthorityRegisters): Promise<void> {
  const logId = tendril.db.get<string | null>(LOG_KEY, null);
  if (logId === null || !tendril.db.get<boolean>('log_releases_dirty', false)) return;
  const registers = known ?? await logServiceHost(tendril).service.authorityRegisters(logId);
  // A branch anyone may read: the log opens the page's reads (as its registers say now, whether or
  // not `open_readers` mirrors them yet), and the branch's policy reads as the page does
  const policies: ReadonlyMap<string, BranchPolicyLike> = (registers as { branchPolicies?: ReadonlyMap<string, BranchPolicyLike> }).branchPolicies ?? new Map();
  const openPage = openReads(openRolesOf(registers));
  const openBranch = (branch: string) => openPage && ((policies.get(branch) as { read?: { mode?: string } } | undefined)?.read?.mode ?? 'all') === 'all';
  await servePageLogReleases(tendril, registers.releases, registers.routes.get('default') ?? DEFAULT_BRANCH, openBranch);
}

/** Refresh DO-owned projections only when a consumer actually wakes the page. */
export async function refreshNotaryProjection(t: Tendril) {
  if (!pageLogId(t) && !pageLogToRestore(t)) return;
  const state = await notaryPageState(t.env,t.tid);
  if (!state) return;
  if (state.deleted && state.logId === null) {
    t.db.set(DELETED_LOG_KEY(state.deleted),true); t.db.set(LAST_DELETED_LOG_KEY,state.deleted); t.db.set(LOG_KEY,null); forgetCentralKey(t); return;
  }
  if (state.logId && state.logId !== pageLogId(t)) await noteRestoredLog(t,state.logId);
  if (!state.logId) return;
  const stale = !!state.authority && state.authority !== t.db.get('notary_projection','');
  // Once per log, the object reconciles D1's paranoid flag and "Shared with you" rows (pages from
  // before the Worker wrote them, and a log opened here, which no Worker authority change saw)
  const unmirrored = !!t.env.ACCOUNTS && t.db.get<string | null>(D1_MEMBERSHIP_KEY, null) !== state.logId;
  if (!stale && !unmirrored) return;
  // The mark first: registers read after it reflect every change committed before it
  const mark = unmirrored ? (await relayAuthorityMark(t.env, t.tid)).split(' ')[0]! : '';
  const service = logServiceHost(t).service;
  const [regs, genesis] = await Promise.all([service.authorityRegisters(state.logId), cachedGenesis(service, state.logId)]);
  if (stale) {
    noteOrgGroupRules(t,regs);
    noteMemberAccounts(t,genesis,regs); noteOpenRoles(t,openRolesOf(regs));
    t.db.set('notary_projection',state.authority);
  }
  if (unmirrored) {
    try {
      const db = t.env.ACCOUNTS!;
      await db.batch([...reconcileMembershipStatements(db, t.tid, mark, registersParanoid(regs), memberAccountIds(genesis, regs), t.now())]);
      t.db.set(D1_MEMBERSHIP_KEY, state.logId);
    } catch (err) {
      // The page still serves; the next request tries again
      console.error('page membership mirror failed', t.tid, err);
    }
  }
}

/** The page log whose paranoid flag and participants this object reconciled into D1. */
const D1_MEMBERSHIP_KEY = 'd1_membership_log';

/** Upload ids a window remembers, so a retried transaction's upload is counted once. */
const GUEST_UPLOADS_REMEMBERED = 2048;
type GuestUploadWindow = { bucket: number; windowMs: number; counts: Record<string, number>; seen: string[] };

/**
 * One guest upload against the page log's guest limits (notary-log.ts `guestUploadMeter`). The
 * page's object serves one request at a time and this reads and writes its storage with no await
 * between, so concurrent uploads cannot share a count; an upload id it has seen is not counted again.
 */
export interface GuestUploadBody {
  logId?: unknown;
  uploadId?: unknown;
  bucket?: unknown;
  windowMs?: unknown;
  subjects?: unknown;
}

export function countGuestUpload(t: Tendril, body: GuestUploadBody): { ok: true } | { ok: false; subject: string } {
  const { logId, uploadId, bucket, windowMs, subjects } = body;
  if (typeof logId !== 'string' || !/^[a-f0-9]{64}$/u.test(logId) || typeof uploadId !== 'string' || !/^[a-f0-9]{32,64}$/u.test(uploadId) ||
      !Number.isSafeInteger(bucket) || !Number.isSafeInteger(windowMs) || (windowMs as number) <= 0 || !Array.isArray(subjects) || subjects.length > 3 ||
      !subjects.every(s => Array.isArray(s) && typeof s[0] === 'string' && s[0].length <= 4200 && Number.isSafeInteger(s[1]) && s[1] >= 0))
    throw new HttpError(400, 'bad_request');
  const key = `guest_uploads:${logId}`;
  let w = t.db.get<GuestUploadWindow | null>(key, null);
  if (!w || w.bucket !== bucket || w.windowMs !== windowMs) w = { bucket: bucket as number, windowMs: windowMs as number, counts: {}, seen: [] };
  if (w.seen.includes(uploadId)) return { ok: true };
  for (const [subject, max] of subjects as [string, number][]) if ((w.counts[subject] ?? 0) >= max) return { ok: false, subject };
  for (const [subject] of subjects as [string, number][]) w.counts[subject] = (w.counts[subject] ?? 0) + 1;
  w.seen = [...w.seen.slice(-(GUEST_UPLOADS_REMEMBERED - 1)), uploadId];
  t.db.set(key, w);
  return { ok: true };
}

export async function handleNotaryControl(t: Tendril, req: Request, path: string) {
  if (path === '/log/check-link') { await requirePageLink(t,req); return new Response(null,{status:204}); }
  // The stateless Worker took a write to a log the host anchors (log-anchors.ts): run the duty on the alarm
  if (path === '/log/anchor-due') {
    const logId = pageLogId(t);
    if (logId !== null) {
      const genesis = await cachedGenesis(logServiceHost(t).service, logId);
      const { anchorKeyHex } = serviceKeys(t);
      if (hostAnchorsLog(genesis, anchorKeyHex)) noteAnchorDue(t, hostInterval(genesis, anchorKeyHex));
    }
    return json({ok:true});
  }
  if (path === '/log/guest-upload') return json(countGuestUpload(t, await readJson(req, 8192)));
  if (path === '/log/check-session') {
    const {view,logId} = await readJson<{view:boolean;logId:string}>(req,1024);
    const p = await pagePrincipal(t,req);
    if (view && p.role !== 'owner' && (!p.accountId || !await delegationViewLists(t,logId,p.accountId))) throw new HttpError(403,'forbidden');
    return json({ok:true});
  }
  const body = await req.json<{delegation?:boolean;previousRequests?:string[];keysFor?:string;bindingsChanged?:boolean}>();
  // A device that just joined (`selfAdmit`): the keys the central keyring seals it ride back with
  // its join's answer (notary-log.ts), so it reads with nobody else online and asks for no lockbox.
  // Only that is waited for: what the page notes of its members, and the copy of those keys the log
  // keeps, are written once the device has its answer
  if (typeof body.keysFor === 'string' && (/^[0-9a-f]{64}$/u.test(body.keysFor) || /^[0-9a-f]{3904}$/u.test(body.keysFor))) {
    if (pageLogId(t) === null) await refreshNotaryProjection(t);
    const regs = await pageLogRegisters(t);
    if (!regs) return wire(200, { ok: true, lockboxes: [] });
    const sealed = await centralKeysForJoin(t, regs, body.keysFor);
    t.ctx.waitUntil((async () => {
      await sealed.store();
      await refreshNotaryProjection(t);
      await noteAuthorityChange(t, regs, body);
    })().catch(error => { console.error('after a join', t.tid, error); }));
    return wire(200, { ok: true, lockboxes: sealed.lockboxes });
  }
  await refreshNotaryProjection(t);
  if (body.delegation) scheduleHomeDelegationPush(t);
  else {
    const regs = await pageLogRegisters(t);
    if (regs) await noteAuthorityChange(t, regs, body);
  }
  return json({ok:true});
}

/** What the page's object keeps of its log's authority, and does about it, after a change the Worker committed. */
async function noteAuthorityChange(t: Tendril, regs: AuthorityRegisters, change: { readonly previousRequests?: readonly string[]; readonly bindingsChanged?: boolean }): Promise<void> {
  t.db.set('log_releases_dirty',true); await serveSettledReleases(t, regs);
  noteMemberAccounts(t,await cachedGenesis(logServiceHost(t).service,pageLogId(t)!),regs);
  noteOpenRoles(t,openRolesOf(regs));
  noteOrgGroupRules(t,regs);
  noteCentralAuthority(t,regs);
  noteGuardianRequests(t,{recoveryRequests:new Map((change.previousRequests ?? []).map(k=>[k,true]))},regs);
  if (change.bindingsChanged) await pageBuiltins(t).catch(() => {});
  else if (t.db.get('log_builtins', null) === null && regs.bindings.size > 0) t.ctx.waitUntil(pageBuiltins(t).catch(() => {}));
}

/** The log service's process-wide counters (queue hold and wait), for a request's Server-Timing. */
export { perfCounters as logServicePerfCounters } from '@chronolog/peer-session/log-service';
