// Hosted MCP's session on the page log: for one authenticated call, the connection's signing key
// and the OAuth token's ML-KEM wrap key are unsealed in RAM, and a `LogApplicationSession` opens
// against the page's own log service in this Durable Object (no network hop). The hosted identity
// joins attested as account `mcp:<grant>` (the log's default self-admit role) and reads private
// data once a member's device has sealed it the page key. Its device state (folded topics, SQLite
// pages, pending writes) is kept between calls sealed under its signing seed in `mcp_store`, so
// each call catches up instead of replaying the page. Host-trusted, as every hosted MCP call is.
import './quickjs';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import type { BytesStore } from '@chronolog/peer-session';
import type { LogPrincipalIdentity } from '@chronolog/peer-session/log-service';
import {
  LogApplicationSession,
  MemoryBytesStore,
  createBuiltinRuntime,
  createLogIdentity,
  sqliteProvider,
} from '@chronolog/peer-session/log-service';
import { QuickJsSandbox, createWorkerReducerHost } from '@chronolog/peer-session/sandbox';
import { cachedGenesis } from './log-authority';
import { centralKeysForJoin } from './central-access';
import { finishHostedPageLog } from './hosted-page-log';
import { HttpError } from './http';
import { asBytes } from './bytes';
import { bytesToHex, hexToBytes as parseHex, normalizeSigningSeedHex, sealHostedKeys, sealHostedRequests, unsealHostedKeys, unsealHostedRequests } from './mcp-crypto';
import { type heldSignals, pageLogId, logServiceHost } from './log-service';
import type { Tendril } from './tendril';
import { shellRunLane } from './shell/lane';
import { withStops } from '../../contract/page-stops.ts';

/**
 * A command's result as the device that sent it signed it, as every device of a page takes it
 * (`pageDerive('submitters')`): a Worker cannot run a page's programs to find out (mcp-programs.ts).
 */
export const SIGNED_RESULTS = { mode: 'trust', trustedSigners: '*', threshold: 1 } as const;

/** The account a hosted MCP connection's device joins the page log as. */
export const MCP_ACCOUNT_PREFIX = 'mcp:';

/** Where the page keeps one hosted device's state: its rows in `mcp_store`, and the count of its saves. */
export interface DeviceRows { readonly prefix: string; readonly revKey: string }
export const connectionDevice = (grant: string): DeviceRows => ({ prefix: `device/${grant}/`, revKey: `mcp_store_rev:${grant}` });
const cloudAgentDevice = (agentId: string): DeviceRows => ({ prefix: `cloud_device/${agentId}/`, revKey: `mcp_store_rev:cloud:${agentId}` });

/** A device's state as it is stored: every value sealed under the device's signing seed. */
export interface SealedRow { readonly key: string; readonly sealed: Uint8Array }
export interface SealedChanges { readonly writes: readonly SealedRow[]; readonly removals: readonly string[] }
/** A device's state in RAM, for one call. */
export interface OpenDevice {
  readonly store: MemoryBytesStore;
  /** What of it is stored, by the digest of each value. */
  readonly saved: ReadonlyMap<string, string>;
  /** What the call changed, sealed again. */
  changes(): Promise<SealedChanges>;
}

/** Unseal a hosted device's state. A row that doesn't open (another log's, or another key's) is as if it were not there. */
export async function openDevice(rows: readonly SealedRow[], signingSeedHex: string, context: (key: string) => string): Promise<OpenDevice> {
  const store = new MemoryBytesStore(), saved = new Map<string, string>();
  const opened = await Promise.all(rows.map(async ({ key, sealed }) => {
    const plain = await unsealHostedRequests(signingSeedHex, context(key), sealed);
    return plain === null ? null : { key, plain, digest: await digestHex(plain) };
  }));
  for (const item of opened) {
    if (item === null) continue;
    await store.put(item.key, item.plain);
    saved.set(item.key, item.digest);
  }
  return {
    store, saved,
    async changes() {
      const now: { key: string; value: Uint8Array }[] = [];
      for await (const entry of store.iteratePrefix('')) now.push(entry);
      const kept = new Set(now.map(({ key }) => key));
      const writes = await Promise.all(now.map(async ({ key, value }): Promise<SealedRow | null> =>
        saved.get(key) === await digestHex(value) ? null : { key, sealed: await sealHostedRequests(signingSeedHex, context(key), value) }));
      return { writes: writes.filter(row => row !== null), removals: [...saved.keys()].filter(key => !kept.has(key)) };
    },
  };
}

/** A device's rows, and the save they are from. */
export function readDevice(t: Tendril, { prefix, revKey }: DeviceRows): { readonly rows: readonly SealedRow[]; readonly rev: number } {
  return {
    rows: t.db.all<{ k: string; v: ArrayBuffer | Uint8Array }>('SELECT k, v FROM mcp_store WHERE k >= ? AND k < ?', prefix, prefixUpperBound(prefix))
      .map(row => ({ key: row.k.slice(prefix.length), sealed: asBytes(row.v) })),
    rev: t.db.get<number>(revKey, 0),
  };
}

/**
 * Save what a call changed of the device it read at `rev`. False where another call saved in between:
 * its state stands whole, and this one's, which the log has anyway, is read again by the next call.
 * `current` refuses a device that was taken off the page meanwhile.
 */
export async function saveDevice(t: Tendril, { prefix, revKey }: DeviceRows, rev: number, { writes, removals }: SealedChanges,
  { storeRoom, current = () => {} }: { readonly storeRoom: (bytes: number) => Promise<void>; readonly current?: () => void }): Promise<boolean> {
  if (writes.length > 0) await storeRoom(writes.reduce((sum, { sealed }) => sum + sealed.byteLength, 0));
  // Nothing waits between these looks and the writes
  current();
  if (writes.length === 0 && removals.length === 0) return true;
  if (t.db.get<number>(revKey, 0) !== rev) return false;
  t.transaction(() => {
    for (const { key, sealed } of writes) t.db.run('INSERT OR REPLACE INTO mcp_store(k, v) VALUES(?, ?)', prefix + key, sealed.slice().buffer);
    for (const key of removals) t.db.run('DELETE FROM mcp_store WHERE k = ?', prefix + key);
    t.db.set(revKey, rev + 1);
  });
  return true;
}

function forgetDevice(t: Tendril, { prefix, revKey }: DeviceRows): void {
  t.transaction(() => {
    t.db.run('DELETE FROM mcp_store WHERE k >= ? AND k < ?', prefix, prefixUpperBound(prefix));
    // A call that still runs saves nothing
    t.db.set(revKey, t.db.get<number>(revKey, 0) + 1);
  });
}

export interface HostedConnection {
  readonly grant_id: string;
  readonly public_key: string;
  readonly wrapped_keys: ArrayBuffer | Uint8Array;
}

/** What an assistant is told of a page that has no log. */
export const NO_LOG = 'Nothing was put on this page yet. An assistant begins a page that an assistant made with its first commit: tendril source commit, with its tendril.json. Any other page begins when its owner opens it once.';

/** Storage key of the in-flight hosted run marker (`enterHostedRun`). */
export const HOSTED_RUN_KEY = 'hosted_run';
/** A run marker older than this, still present, means its isolate was ended (CPU limit) mid-run. */
export const HOSTED_RUN_STALE_MS = 60_000;
/** An exhausted page is tried again after this (a run may also have ended for an eviction or a deploy). */
export const HOSTED_EXHAUSTED_RETRY_MS = 60 * 60_000;

/**
 * Mark a hosted run on `inputs` (the log and the device state it starts from) durably before it
 * starts. A marker left by an earlier run on the same inputs means that run's isolate was ended by
 * the Worker CPU limit (a long reducer): the call then fails with `hosted_cpu_budget` until the
 * inputs change or an hour passes, instead of ending the isolate on every call.
 */
async function enterHostedRun(t: Tendril, inputs: string): Promise<void> {
  const marker = t.db.get<{ inputs: string; startedAt: number; exhaustedAt?: number } | null>(HOSTED_RUN_KEY, null);
  const now = t.now();
  if (marker && marker.inputs === inputs && (marker.exhaustedAt !== undefined ? now - marker.exhaustedAt < HOSTED_EXHAUSTED_RETRY_MS : now - marker.startedAt > HOSTED_RUN_STALE_MS)) {
    if (marker.exhaustedAt === undefined) t.db.set(HOSTED_RUN_KEY, { ...marker, exhaustedAt: now });
    throw new HttpError(503, 'hosted_cpu_budget',
      'Materializing this page exceeded the hosted CPU budget. Hosted MCP stops for this page until it changes (or an hour passes); run it on a local peer (tendril mcp-stdio).');
  }
  t.db.set(HOSTED_RUN_KEY, { inputs, startedAt: now });
  // Durable before the run: an isolate ended mid-run must leave the marker behind
  await t.ctx.storage.sync();
}

/**
 * The isolate's heavy builtins, shared by every hosted session it runs: SQLite-CAS from the Worker's
 * statically injected module (no fetch), set up only when a page's program first imports it.
 */
let hostedBuiltins: ReturnType<typeof createBuiltinRuntime> | undefined;
export const isolateBuiltins = () => (hostedBuiltins ??= createBuiltinRuntime({
  providers: [sqliteProvider({ module: sqliteCasWasm })],
  // Nothing to prefetch in a request's isolate: a hosted call loads what its programs need
  prefetch: false,
}));

/** A hosted session's own reducer host where its programs have a time limit, and Chronolog's default otherwise. */
export const hostedReducerHost = (watchdogMs?: number) => watchdogMs === undefined ? {} : { reducerHost: createWorkerReducerHost({ engine: { watchdogMs } }) };

/** Runs a program outside a session, with the builtins that hosted sessions give theirs. */
export function hostedReducerSandbox(watchdogMs?: number): QuickJsSandbox {
  return new QuickJsSandbox({
    builtins: isolateBuiltins(),
    ...(watchdogMs !== undefined ? { watchdogMs } : {}),
  });
}

function prefixUpperBound(prefix: string): string {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

/** Keep HTTP MCP presence frames alive for 2 minutes across stateless requests (Chronolog max TTL). */
export const MCP_PRESENCE_TTL_MS = 120_000;

export interface AgentPresenceState {
  label: string;
  phase?: string;
  path?: string;
  summary?: string;
}

/** What the page's relay holds for the listener `signerId` (`heldSignals`, log-service.ts). */
export type HeldSignals = (signerId: string) => ReturnType<typeof heldSignals>;

/**
 * Wrap the in-process LogService so closing a short-lived HTTP MCP session does not immediately
 * broadcast a signed `online: false` presence leave frame (unless `withdrawPresence` is true).
 * `admit` is asked before each thing the session states on the log or sends to the page.
 */
export function presenceAwareHost(
  service: ReturnType<typeof logServiceHost>['service'],
  suppressSignals: () => boolean,
  held: HeldSignals | null = null,
  admit: () => Promise<void> = async () => {},
): ReturnType<typeof logServiceHost>['service'] {
  return new Proxy(service, {
    get(target, prop, receiver) {
      if (prop === 'submitEntries' || prop === 'submitTogether' || prop === 'putContent' || prop === 'storeLockboxes' || prop === 'publishCheckpoint') {
        return async (...args: unknown[]) => {
          await admit();
          return (Reflect.get(target, prop, receiver) as (...given: unknown[]) => unknown).apply(target, args);
        };
      }
      // A session here has no socket: it hears what the page's relay still holds, and nothing after
      if (prop === 'watchSignals' && held !== null) {
        return async (request: Parameters<typeof target.watchSignals>[0], onSignals: Parameters<typeof target.watchSignals>[1], signal: AbortSignal) => {
          const { signerHex } = await target.authorizeSignalWatch(request);
          const batch = await held(signerHex);
          if (signal.aborted) return;
          onSignals(batch);
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        };
      }
      if (prop === 'relaySignalFrame') {
        return async (logId: string, frame: unknown, to: unknown = null, keys: unknown = undefined) => {
          if (suppressSignals()) return { ring: 'suppressed', seq: 0 };
          await admit();
          return target.relaySignalFrame(logId, frame as never, to as never, keys as never);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Publish a signed Chronolog presence frame for an HTTP MCP agent so browser tabs show its live
 * badge, resolve its display name in Room Chat, and clear the "No agent connected" banner.
 */
export async function publishAgentPresence(
  app: LogApplicationSession,
  state: AgentPresenceState,
): Promise<void> {
  const presence = (app as unknown as { presence?: { set?: (s: unknown) => Promise<void> } }).presence;
  if (typeof presence?.set !== 'function') return;
  const label = String(state.label || 'Agent').trim().slice(0, 64) || 'Agent';
  const phase = String(state.phase || 'listening').trim().slice(0, 32) || 'listening';
  const path = typeof state.path === 'string' && state.path.trim() ? state.path.trim().slice(0, 128) : undefined;
  const summary = String(state.summary || 'Connected').trim().slice(0, 120) || 'Connected';
  await presence.set({
    who: { label, kind: 'agent' },
    activity: { phase, ...(path ? { path } : {}), summary },
  });
}

/**
 * Run `work` with the hosted connection's session on the page log. `ensureCurrent` runs as the
 * device state is saved (the connection may have been revoked meanwhile). `admit` refuses where what
 * let the call in was taken back: before `work`, and before each thing the session states or sends,
 * however long `work` took to get there. A call it refused fails with that refusal.
 */
export async function withHostedLogSession<T>(
  t: Tendril,
  row: HostedConnection,
  wrapPublicKey: string,
  wrapPrivateKey: Uint8Array,
  applicationId: string,
  work: (app: LogApplicationSession, store: BytesStore) => Promise<T>,
  {
    ensureCurrent = () => {},
    admit = async () => {},
    storeRoom = async (_bytes: number) => {},
    withdrawPresence = false,
    watchdogMs,
    programs = false,
    held = null,
    start,
  }: { ensureCurrent?: () => void; admit?: () => Promise<void>; storeRoom?: (bytes: number) => Promise<void>; withdrawPresence?: boolean; watchdogMs?: number;
    /** Whether `work` runs programs of the page, which the shell runner does. */
    programs?: boolean;
    /** The signals `work` hears. Without it, none that were sent before it began. */
    held?: HeldSignals | null;
    /** Starts the page's log where it has none, as the connection's device (hosted-page-log.ts). */
    start?: ((identity: LogPrincipalIdentity, accountId: string) => Promise<void>) | undefined } = {},
): Promise<T> {
  if (pageLogId(t) === null && !start) throw new HttpError(409, 'application_uninitialized', NO_LOG);
  const aad = `${t.tid}:${applicationId}:${row.grant_id}`;
  const material = await unsealHostedKeys(wrapPrivateKey, wrapPublicKey, asBytes(row.wrapped_keys), aad);
  if (material.signingPublicKey !== row.public_key) {
    throw new HttpError(403, 'mcp_signer_mismatch', 'Unwrapped signing key does not match this hosted MCP connection.');
  }
  const accountId = `${MCP_ACCOUNT_PREFIX}${row.grant_id}`;
  const signingSeed = parseHex(normalizeSigningSeedHex(material.signingSeedHex));
  const identity = createLogIdentity({ signingSeed, wrapSeed: wrapPrivateKey.slice() });
  signingSeed.fill(0);
  if (start) {
    await admit();
    await start(identity, accountId);
  }
  const logId = pageLogId(t);
  if (logId === null) throw new HttpError(409, 'application_uninitialized', NO_LOG);
  const context = (key: string) => `${t.tid}:${logId}:${row.grant_id}:${row.public_key}:device:${key}`;

  const rows = connectionDevice(row.grant_id), kept = readDevice(t, rows);
  const device = await openDevice(kept.rows, material.signingSeedHex, context), { store, saved } = device;

  const service = logServiceHost(t).service;
  let closing = false;
  // Kept, as a session takes a host that throws for one it did not reach
  let refused: unknown;
  const admitted = async (): Promise<void> => {
    try { await admit(); }
    catch (error) { refused = error; throw error; }
  };
  await enterHostedRun(t, `${logId}:${row.grant_id}:${[...saved.values()].sort().join('').length}:${await digestHex(new TextEncoder().encode([...saved].sort().join()))}`);
  const lane = programs && t.env.SHELL_RUNNER ? shellRunLane(t.env.SHELL_RUNNER) : null;
  const app = await LogApplicationSession.open({
    genesis: await cachedGenesis(service, logId),
    identity,
    host: presenceAwareHost(service, () => closing && !withdrawPresence, held, admitted),
    store,
    builtins: isolateBuiltins(),
    ...hostedReducerHost(watchdogMs),
    derive: { policy: SIGNED_RESULTS, ...(lane ? { runLane: lane } : {}) },
    presence: { ttlMs: MCP_PRESENCE_TTL_MS },
    prefetch: false,
    syncIntervalMs: 0,
    // The device runs on the host: it dates its facts (and its join) with the host's clock, the
    // one its attestation and the service's future-skew check use
    now: () => t.now(),
    // As the page's devices write: public commands to the page's fork family
    writeTarget: 'family',
  }).catch(error => { t.db.del(HOSTED_RUN_KEY); lane?.close(); throw error; });
  try {
    await app.sync();
    if (!app.isMember()) {
      // Joined with the host's own attestation of this connection's account
      const attestation = service.issueJoinAttestation(logId, { deviceHex: identity.publicKeyHex, accountId, issuedAtMs: t.now() });
      await app.join({ accountId, attestation });
      // One that publishes does so once a device of the owner's confirmed it: their Home looks again (assistant-access.ts `assistantsWaiting`)
      await t.env.ACCOUNTS.prepare('UPDATE integration_oauth_grants SET access_at=? WHERE id=? AND \' \'||scope||\' \' LIKE \'% applications:write %\'').bind(t.now(), row.grant_id).run();
      // The keys central access seals it on joining, as a browser's device gets them with its join's answer
      const keys = await centralKeysForJoin(t, await service.authorityRegisters(logId), identity.publicKeyHex);
      await keys.store();
      if (keys.lockboxes.length > 0) await app.sync();
    }
    await finishHostedPageLog(t, app, accountId);
    // A tool reads the page's data: a new device's checkpoint, read in the background, included
    await app.caughtUp();
    await admitted();
    const value = await work(withStops(app), store);
    if (refused !== undefined) throw refused;
    await app.sync();
    if (refused !== undefined) throw refused;
    await saveDevice(t, rows, kept.rev, await device.changes(), { storeRoom, current: ensureCurrent });
    return value;
  } catch (error) {
    throw refused ?? error;
  } finally {
    closing = true;
    t.db.del(HOSTED_RUN_KEY);
    await app.close().catch(() => {});
    lane?.close();
    identity.signingSeed.fill(0);
    identity.wrapSecretKey.fill(0);
  }
}

/** A signing identity for a new connection, its seed sealed to the grant's key: from here on only a call with the grant's token can use it. */
export async function newHostedDevice(wrapPublicKey: string, context: string): Promise<{ readonly publicKeyHex: string; readonly sealed: Uint8Array }> {
  const identity = createLogIdentity();
  try {
    return { publicKeyHex: identity.publicKeyHex,
      sealed: await sealHostedKeys(wrapPublicKey, { signingSeedHex: bytesToHex(identity.signingSeed), signingPublicKey: identity.publicKeyHex }, context) };
  } finally {
    identity.signingSeed.fill(0);
    identity.wrapSecretKey.fill(0);
  }
}

/** Forget a disconnected connection's device state. */
export function deleteHostedDevice(t: Tendril, grantId: string): void {
  forgetDevice(t, connectionDevice(grantId));
}

/** Forget the device state of a Cloud Agent that left the page. */
export const deleteCloudAgentDevice = (t: Tendril, agentId: string): void => forgetDevice(t, cloudAgentDevice(agentId));

export const CLOUD_AGENT_ACCOUNT_PREFIX = 'cloud:';

export interface CloudAgentLogIdentity {
  readonly agentId: string;
  readonly signingSeedHex: string;
  readonly wrapSeedHex: string;
  readonly publicKey: string;
  readonly ephemeralGuest?: boolean;
}

/**
 * Run `work` inside the page's Durable Object as an attached account-owned Cloud Agent.
 * Seals device state per `(page, agentId)` in `mcp_store` under the agent's signing seed
 * so repeated tool calls catch up incrementally instead of replaying the log.
 */
export async function withCloudAgentLogSession<T>(
  t: Tendril,
  agent: CloudAgentLogIdentity,
  work: (app: LogApplicationSession, store: BytesStore) => Promise<T>,
  {
    storeRoom = async (_bytes: number) => {},
    withdrawPresence = false,
    watchdogMs = 2_000,
  }: { storeRoom?: (bytes: number) => Promise<void>; withdrawPresence?: boolean; watchdogMs?: number } = {},
): Promise<T> {
  const logId = pageLogId(t);
  if (logId === null) {
    throw new HttpError(409, 'application_uninitialized', 'This page has no log yet: its owner opens it first.');
  }
  const signingSeed = parseHex(normalizeSigningSeedHex(agent.signingSeedHex));
  const wrapSeed = parseHex(agent.wrapSeedHex);
  const identity = createLogIdentity({ signingSeed, wrapSeed });
  signingSeed.fill(0);
  wrapSeed.fill(0);

  const accountId = `${CLOUD_AGENT_ACCOUNT_PREFIX}${agent.agentId}`;
  const context = (key: string) => `${t.tid}:${logId}:cloud:${agent.agentId}:${identity.publicKeyHex}:device:${key}`;
  const rows = cloudAgentDevice(agent.agentId), kept = agent.ephemeralGuest ? { rows: [], rev: 0 } : readDevice(t, rows);
  const device = await openDevice(kept.rows, agent.signingSeedHex, context), { store, saved } = device;

  const service = logServiceHost(t).service;
  let closing = false;
  await enterHostedRun(t, `${logId}:cloud:${agent.agentId}:${saved.size}:${await digestHex(new TextEncoder().encode([...saved].sort().join()))}`);
  const app = await LogApplicationSession.open({
    genesis: await cachedGenesis(service, logId),
    identity,
    host: presenceAwareHost(service, () => closing && !withdrawPresence),
    store,
    ...(agent.ephemeralGuest ? { bootAuthenticated: false } : {}),
    builtins: isolateBuiltins(),
    ...hostedReducerHost(watchdogMs),
    derive: { policy: SIGNED_RESULTS },
    presence: { ttlMs: MCP_PRESENCE_TTL_MS },
    prefetch: false,
    syncIntervalMs: 0,
    now: () => t.now(),
    writeTarget: 'family',
  }).catch(error => { t.db.del(HOSTED_RUN_KEY); throw error; });

  try {
    await app.sync();
    if (!agent.ephemeralGuest && !app.isMember()) {
      const attestation = service.issueJoinAttestation(logId, { deviceHex: identity.publicKeyHex, accountId, issuedAtMs: t.now() });
      await app.join({ accountId, attestation });
    }
    await app.caughtUp();
    const value = await work(withStops(app), store);
    await app.sync();
    if (!agent.ephemeralGuest) {
      await saveDevice(t, rows, kept.rev, await device.changes(), { storeRoom });
    }
    return value;
  } finally {
    closing = true;
    t.db.del(HOSTED_RUN_KEY);
    await app.close().catch(() => {});
    identity.signingSeed.fill(0);
    identity.wrapSecretKey.fill(0);
  }
}

export interface PublicGuestIdentityMaterial {
  readonly signingSeed: Uint8Array;
  readonly wrapSeed: Uint8Array;
  readonly store: MemoryBytesStore;
}

/**
 * Run `work` as an ephemeral anonymous guest against an open-write (`write-anonymous`) page's
 * public Chronolog log inside the Durable Object — zero account, zero OAuth, zero disk secrets.
 * The caller caches `material` in RAM per `Mcp-Session-Id` so repeated tool calls share one
 * guest signing identity and warm device store.
 */
export async function withPublicGuestLogSession<T>(
  t: Tendril,
  material: PublicGuestIdentityMaterial,
  work: (app: LogApplicationSession, store: BytesStore) => Promise<T>,
  { withdrawPresence = false, watchdogMs = 1_000 }: { withdrawPresence?: boolean; watchdogMs?: number } = {},
): Promise<T> {
  const logId = pageLogId(t);
  if (logId === null) {
    throw new HttpError(409, 'application_uninitialized', 'This page has no log yet: open it once in a browser first.');
  }
  const service = logServiceHost(t).service;
  let closing = false;
  const identity = createLogIdentity({
    signingSeed: material.signingSeed.slice(),
    wrapSeed: material.wrapSeed.slice(),
  });
  const app = await LogApplicationSession.open({
    genesis: await cachedGenesis(service, logId),
    identity,
    host: presenceAwareHost(service, () => closing && !withdrawPresence),
    store: material.store,
    bootAuthenticated: false,
    builtins: isolateBuiltins(),
    ...hostedReducerHost(watchdogMs),
    derive: { policy: SIGNED_RESULTS },
    presence: { ttlMs: MCP_PRESENCE_TTL_MS },
    prefetch: false,
    syncIntervalMs: 0,
    now: () => t.now(),
    writeTarget: 'family',
  });
  try {
    await app.sync();
    await app.caughtUp();
    const value = await work(withStops(app), material.store);
    await app.sync();
    return value;
  } finally {
    closing = true;
    await app.close().catch(() => {});
    identity.signingSeed.fill(0);
    identity.wrapSecretKey.fill(0);
  }
}

export async function digestHex(bytes: Uint8Array): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

/** Public, read-only release log connection for the scheduled MCP notice refresh. */
export async function readMcpAdvisories(pin: { logId: string; logUrl: string; domain: string; viewName: string; expectedCadenceMs: number }, fetcher: typeof fetch) {
  const { readVerifiedReleaseChannel } = await import('../../contract/release-channel-read.ts');
  const signal = AbortSignal.timeout(20_000);
  return readVerifiedReleaseChannel(
    { logId: pin.logId, logUrl: pin.logUrl, domain: pin.domain, viewName: pin.viewName, authPolicy: 'quorum', expectedCadenceMs: pin.expectedCadenceMs },
    { keys: ['advisory/*'], fetcher: (input, init) => fetcher(input, { ...init, signal, redirect: 'manual' }), signal },
  );
}
