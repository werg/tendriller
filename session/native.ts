import { lstat, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { serialize } from 'node:v8';
import { CHRONOLOG_PROTOCOL, type ApplicationDefinition } from '@chronolog/peer-session';
import { RESOURCE_LIMITS } from '../contract/limits.ts';
import { createNativeFrames as frames } from './native-transport.ts';
import { transportCauseSummary } from './transport-causes.ts';
import { connectLocalIpc, ensurePrivateDirectory, isWindows, listenLocalIpc, readPrivateJson, writePrivateJsonAtomic, type LocalIpcListener } from './ipc.ts';
import { retainPublicationBlobs } from './publication-blobs.ts';
import type { Caught } from './log-primitives.ts';
import type { PublicationAsset } from './publication.ts';
import type { TunnelDataStream, TunnelPeerHandle, TunnelPeers } from './tunnel.ts';
import type { LogOwnerPort, connectLogApplication } from '@chronolog/peer-session/log-service';
import type { LocalIpcDescriptor } from './ipc.ts';
import type { BlobCapableSession } from './publication-blobs.ts';

export type NativeCapability = 'commands' | 'queries' | 'events' | 'content' | 'signals' | 'operations' | 'diagnostics' | 'admission' | 'extensions' | 'publish' | 'replication';
/** What a binding's clients may do on the owner they attach to. */
export interface NativeAttachmentPolicy {
  readonly capabilities?: readonly NativeCapability[];
  readonly commands?: readonly string[];
  readonly queries?: readonly string[];
  readonly identity?: { readonly principalId?: string; readonly agentBindingId?: string; readonly deviceProfileId?: string };
  readonly context?: { readonly viewId?: string; readonly documentPath?: string; readonly publicationId?: string; readonly runId?: string };
  readonly contextEvidence?: 'caller-asserted' | 'owner-validated';
  readonly maxRequests?: number;
  readonly maxViews?: number;
  readonly rawSubmit?: boolean;
  readonly rawSql?: boolean;
  /** Keep the client's operation IDs as they are instead of scoping them to the binding. */
  readonly preserveOperationId?: boolean;
}
/** The port the log owner protocol runs over. */
export type NativeEndpoint = LogOwnerPort;
/** Publishing through the owner's process. */
export interface NativeControlProxy {
  definition(): Promise<unknown>;
  publication(): Promise<unknown>;
  preparePublication(input: unknown): Promise<unknown>;
  publish(publication: unknown, assets: readonly PublicationAsset[]): Promise<unknown>;
}
/** The one process that holds the page's signer, as the supervisor serves it. */
export interface NativeSessionOwner {
  readonly session: BlobCapableSession & {
    readonly applicationId: string;
    readonly identity: { readonly publicKey: string };
    readonly signal?: AbortSignal;
    /** Looks a retained operation up by its fact id. */
    readonly operations?: { get?(id: string): Promise<{ readonly operationId?: string } | null | undefined> };
  };
  readonly control?: NativeControlProxy;
  readonly rtc?: TunnelPeers;
  attach(endpoint: NativeEndpoint, policy?: NativeAttachmentPolicy): () => void;
  close(): Promise<void>;
}
export interface NativeBinding { readonly id: string; revision: number; active: boolean; readonly policy: NativeAttachmentPolicy }
/** A binding as `bindings.json` keeps it: `hash` is its token's SHA-256. */
export interface NativeBindingRecord extends NativeBinding { hash: string }
/** A binding given at startup: a name, its token (`createNativeAttachmentKey`) and what it may do. */
export interface NativeBindingInput { readonly id: string; readonly token: string; readonly policy?: NativeAttachmentPolicy }
/** A binding's credential, shown once. */
export interface NativeBindingCredential { readonly id: string; readonly token: string; readonly revision: number }
/** The signer and application a profile is pinned to. */
export interface NativeProfile { readonly version: 1; readonly profileId: string; readonly applicationId: string; readonly publicKey: string }

/** What both kinds of supervisor offer. */
export interface NativeSupervisorBase {
  readonly socketPath: string;
  readonly endpoint: Readonly<LocalIpcDescriptor>;
  readonly activeClients: number;
  /** Close once the last client has detached (now, when there is none). */
  markCloseWhenIdle(): Promise<void> | undefined;
  close(): Promise<void>;
  bindings(): NativeBinding[];
  createBinding(options?: { readonly id?: string; readonly policy?: NativeAttachmentPolicy }): Promise<NativeBindingCredential>;
  rotateBinding(id: string, token?: string): Promise<NativeBindingCredential>;
  revokeBinding(id: string): Promise<void>;
}
export interface NativeSessionSupervisor extends NativeSupervisorBase {
  readonly profile: NativeProfile;
}
export interface NativeWorkspaceSupervisor extends NativeSupervisorBase {
  readonly workspaceId: string;
  /** Admit an opened page owner; its profile pins signer and application. */
  addPage(pageId: string, owner: NativeSessionOwner): Promise<NativeProfile>;
  removePage(pageId: string): Promise<boolean>;
  pages(): { page: string; profile: NativeProfile }[];
}
export interface NativeSupervisorLimits {
  readonly bindings?: readonly NativeBindingInput[];
  readonly maxClients?: number;
  readonly maxClientsPerBinding?: number;
  readonly maxBindings?: number;
  readonly handshakeTimeoutMs?: number;
  readonly preferredTransport?: 'auto' | 'loopback-tcp';
  readonly signal?: AbortSignal;
}
/** Opens the page's owner, once the profile's fence is held. */
export type OpenNativeOwner = (options: { readonly signal?: AbortSignal; readonly profileId: string }) => NativeSessionOwner | Promise<NativeSessionOwner>;
export interface NativeSessionSupervisorOptions extends NativeSupervisorLimits {
  readonly directory: string;
  readonly profileId: string;
  readonly openOwner: OpenNativeOwner;
}
export interface NativeWorkspaceSupervisorOptions extends NativeSupervisorLimits {
  readonly directory: string;
  readonly workspaceId: string;
}

/** What attaching needs of the session `connect` opens: `connectPageOwner`'s, or a caller's own. */
export interface NativeAttachedSession {
  readonly applicationId: string;
  readonly signal: AbortSignal;
  close(): unknown;
}
/** Stable authenticated binding namespace; the supervisor separately enforces it. */
export interface NativeOperationScope { readonly scopeOperationId: (localOperationId: string) => string }
/** How to reach the owner at `endpoint` (default `connectPageOwner`: the page's session). */
export type ConnectNativeOwner<Session> = (endpoint: NativeEndpoint, options: { readonly applicationId: string; readonly context?: NativeAttachmentPolicy['context'] }) => Promise<Session>;
export interface NativeAttachOptions<Session> {
  readonly directory: string;
  readonly token: string;
  readonly connect?: ConnectNativeOwner<Session>;
  readonly applicationId: string;
  /** Required for a workspace supervisor; omitted for a single-profile supervisor. */
  readonly page?: string;
  readonly context?: NativeAttachmentPolicy['context'];
  readonly preserveOperationId?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}
export interface NativeAttachment<Session> {
  readonly session: Session & NativeOperationScope;
  readonly control: NativeControlProxy;
  readonly rtc?: TunnelPeers;
  readonly mode: 'attach';
  readonly transport: LocalIpcDescriptor['transport'];
  detach(): Promise<void>;
}
export interface NativeConnectOptions<Session> {
  readonly directory: string;
  readonly profileId: string;
  readonly openOwner: OpenNativeOwner;
  readonly connect?: ConnectNativeOwner<Session>;
  readonly applicationId: string;
  /** Open the owner in this process under the fence, with no socket. */
  readonly bounded?: boolean;
  readonly preferredTransport?: 'auto' | 'loopback-tcp';
  readonly context?: NativeAttachmentPolicy['context'];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}
/** A connection to the page's owner: attached to one already running, to one started here, or the owner itself (`bounded`). */
export interface NativeConnection<Session> {
  readonly session: Session;
  readonly mode: 'attach' | 'shared-owner' | 'bounded';
  readonly control?: NativeControlProxy;
  readonly transport?: LocalIpcDescriptor['transport'];
  readonly startedSupervisor?: boolean;
  readonly supervisor?: NativeSessionSupervisor;
  readonly owner?: NativeSessionOwner;
  detach(): Promise<void>;
  close(): Promise<void>;
}
export type ConnectOwnerOptions = { readonly applicationId?: string } & Pick<NonNullable<Parameters<typeof connectLogApplication>[1]>, 'timeoutMs'>;

/** A frame a client sends, its fields read one by one: `attach` first, then `frame` and `control`. */
export interface SupervisorFrame {
  readonly type?: unknown;
  readonly protocol?: unknown;
  readonly token?: unknown;
  readonly page?: unknown;
  readonly loopbackToken?: unknown;
  readonly applicationId?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly args?: unknown;
  readonly value?: unknown;
  readonly peerId?: unknown;
  readonly streamId?: unknown;
  readonly label?: unknown;
  readonly ordered?: unknown;
  readonly data?: unknown;
}
/** A `control` frame, once checked. */
export interface ControlFrame { readonly id: number; readonly method: string; readonly args: readonly unknown[] }
/** A request of the log owner protocol, once checked. */
export interface OwnerFrame { readonly protocol: string; readonly id: number; readonly method: string; readonly args: readonly unknown[] }
/** An owner's failed control request, as the supervisor's reply carries it. */
export interface ControlError {
  readonly name?: string;
  readonly message?: string;
  readonly code?: string;
  readonly status?: number;
  readonly outcome?: unknown;
  readonly phase?: unknown;
  readonly receipt?: unknown;
  readonly operationId?: string;
  readonly publicationId?: string;
}
/** A frame the supervisor answers with. */
export interface SupervisorReply {
  readonly type?: string;
  readonly code?: string;
  readonly bindingId?: string;
  readonly rtcAvailable?: boolean;
  readonly id?: number;
  readonly error?: ControlError;
  readonly value?: unknown;
  readonly event?: 'connected' | 'disconnected';
  readonly peerId?: string;
  readonly streamId?: string;
  readonly label?: string;
  readonly data?: Uint8Array | string;
}


/** The session `connectPageOwner` opens. */
export type PageOwnerSession = Awaited<ReturnType<typeof connectPageOwner>>;

/** A page the supervisor serves: `key` is its id in a workspace, null for a single profile. */
interface OwnerEntry {
  readonly key: string | null;
  readonly owner: NativeSessionOwner;
  readonly profile: Readonly<NativeProfile>;
  readonly aborted: () => void;
}

/** A release being sent in slices (`publishStage`): its assets by hash, and the characters staged. */
interface PublicationStage {
  readonly assets: Map<string, { readonly parts: string[]; done: boolean }>;
  bytes: number;
}

/** A connected client: before it authenticates it has no binding and no page. */
interface SupervisedClient {
  readonly socket: Socket;
  bindingId: string | null;
  revision: number | null;
  entry?: OwnerEntry;
  detach?: () => void;
  rtcCleanup?: () => void;
  endpoint?: EventTarget;
  pendingFrames: number;
  failed: boolean;
  readonly stagedAssets: Map<string, PublicationStage>;
  stagedBytes: number;
  controlRequests: number;
}

const MAX_PUBLICATION_FILES = RESOURCE_LIMITS.files_per_publication;
// Attached terminals speak the log owner protocol (`serveLogApplication` / `connectLogApplication`)
const OWNER_PROTOCOL = `chronolog/log-owner/${CHRONOLOG_PROTOCOL}`;
const PROTOCOL = 'tendriller.native-owner.v1';
const KEY = /^td_n_[a-f0-9]{64}$/u;
const RTC_LABEL = /^[A-Za-z0-9_.:/-]{1,128}$/u;
const CLIENT_RTC_STREAM_ID = /^c-[1-9]\d{0,15}$/u;
const MAX_PROXIED_RTC_STREAMS = 32;
const MAX_RTC_DATA_BYTES = 1024 * 1024;
const MAX_CLIENT_RTC_QUEUE_ITEMS = 256;
const MAX_CLIENT_RTC_QUEUE_BYTES = 16 * 1024 * 1024;
const PUBLICATION_SLICE = 512 * 1024;
// A whole release staged in the owner process (the contract's publish then pages it to the host).
const PUBLICATION_STAGE_BYTES = RESOURCE_LIMITS.page_bytes;
const CONTROL_TIMEOUT_MS = 30_000;

const publicationAsset = (hash: unknown, bytes: unknown): boolean =>
  typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash) &&
  typeof bytes === 'string' && bytes.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/u.test(bytes);

const failure = (code: string, message: string = code): Error & { code: string } =>
  Object.assign(new Error(message), { code });

/** Whether `assets` is a release's files, each its hash and base64 bytes. */
const publicationAssets = (assets: unknown): assets is PublicationAsset[] =>
  Array.isArray(assets) && assets.length <= MAX_PUBLICATION_FILES &&
  assets.every(asset => publicationAsset(asset?.hash, asset?.bytes));

const digest = (token: string): string => createHash('sha256').update(token).digest('hex');

const bounded = (value: number | undefined, fallback: number, maximum: number): number => {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > maximum) throw failure('SUPERVISOR_LIMIT_INVALID');
  return result;
};

const identity = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(value)) throw failure('SUPERVISOR_ID_INVALID');
  return value;
};

export const createNativeAttachmentKey = (): string => 'td_n_' + randomBytes(32).toString('hex');

async function privatePath(path: string, kind: 'directory' | 'socket' | 'file', mode: number) {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || (kind === 'directory' ? !stat.isDirectory() : kind === 'socket' ? !stat.isSocket() : !stat.isFile()) ||
      (!isWindows() && ((process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o777) !== mode)))
    throw failure('SUPERVISOR_PRIVATE_PATH_REQUIRED', `Use an owned ${kind} with mode ${mode.toString(8)}: ${path}`);
  return stat;
}

async function directory(path: string, create: boolean = false): Promise<string> {
  return ensurePrivateDirectory(path, create);
}

async function retainedJSON(root: string, name: string, maximum: number = 131072): Promise<unknown> {
  const path = join(root, name);
  try {
    const info = await privatePath(path, 'file', 0o600);
    if (info.size > maximum) throw failure('SUPERVISOR_METADATA_LIMIT');
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as Caught)?.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * The single owner fence: Chronolog's OS-level exclusive SQLite lock on `owner.sqlite`. The kernel
 * releases it when the process dies, so there is no lockfile, stale-lock recovery or PID-reuse hazard.
 */
async function ownerFence(root: string) {
  const path = join(root, 'owner.sqlite');
  try { const file = await open(path, 'wx', 0o600); await file.close(); }
  catch (error) { if ((error as Caught)?.code !== 'EEXIST') throw error; }
  await privatePath(path, 'file', 0o600);
  const { openExclusiveSqliteFence } = await import('@chronolog/peer-session/native');
  try { return openExclusiveSqliteFence(path); }
  catch (error) {
    const { code, message } = (error ?? {}) as NonNullable<Caught>;
    if (code === 'OWNER_BUSY' || /locked|busy/iu.test(message ?? '')) throw failure('OWNER_BUSY', 'This retained profile already has a live supervisor. Attach to it.');
    throw error;
  }
}

function checkedPolicy(given: unknown = {}): NativeAttachmentPolicy {
  if (!given || typeof given !== 'object' || Array.isArray(given)) throw failure('SUPERVISOR_POLICY_INVALID');
  const value = given as NativeAttachmentPolicy; // Every field is checked below
  if (Object.keys(value).some(key => !['capabilities', 'commands', 'queries', 'context', 'contextEvidence', 'identity', 'maxRequests', 'maxViews', 'rawSubmit', 'rawSql', 'preserveOperationId'].includes(key)))
    throw failure('SUPERVISOR_POLICY_INVALID');
  if (serialize(value).length > 16384) throw failure('SUPERVISOR_POLICY_LIMIT');
  const capabilities: readonly string[] = ['commands', 'queries', 'events', 'content', 'signals', 'operations', 'diagnostics', 'admission', 'extensions', 'publish', 'replication'];
  if ((value.capabilities !== undefined && (!Array.isArray(value.capabilities) || value.capabilities.some(item => !capabilities.includes(item)))) ||
      [value.commands, value.queries].some(items => items !== undefined && (!Array.isArray(items) || items.length > 128 ||
        items.some(item => typeof item !== 'string' || !item.length || item.length > 128))) ||
      (value.contextEvidence !== undefined && !['caller-asserted', 'owner-validated'].includes(value.contextEvidence)) ||
      (value.preserveOperationId !== undefined && typeof value.preserveOperationId !== 'boolean') ||
      [value.rawSubmit, value.rawSql].some(flag => flag !== undefined && typeof flag !== 'boolean'))
    throw failure('SUPERVISOR_POLICY_INVALID');
  for (const [field, keys] of [['context', ['viewId', 'documentPath', 'publicationId', 'runId']], ['identity', ['principalId', 'agentBindingId', 'deviceProfileId']]] as ['context' | 'identity', string[]][]) {
    const fields = value[field];
    if (fields !== undefined && (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.entries(fields).some(([key, item]) =>
      !keys.includes(key) || typeof item !== 'string' || !item.length || item.length > (key === 'documentPath' ? 1024 : 128) || /[\u0000-\u001f]/u.test(item))))
      throw failure('SUPERVISOR_POLICY_INVALID');
  }
  bounded(value.maxRequests, 16, 64);
  bounded(value.maxViews, 8, 32);
  return structuredClone(value);
}

function scopedOperationId(applicationId: string, bindingId: string, value: unknown, publication: boolean = false): string {
  // Operation identities have a 128-character wire limit: a binding's scope is 32 hex digits of
  // its digest, publications get a distinct deterministic scope.
  const binding = digest(applicationId + ':' + bindingId).slice(0, 32);
  const prefix = (publication ? 'np_' : 'n_') + binding + '_';
  if (typeof value !== 'string' || value.length < 1 || value.length > 256) throw failure('OPERATION_ID_INVALID');
  if (value.startsWith(prefix) && /^[a-f0-9]{64}$/u.test(value.slice(prefix.length))) return value;
  if (/^np?_[a-f0-9]{32}_[a-f0-9]{64}$/u.test(value)) throw failure('OPERATION_BINDING_MISMATCH');
  return prefix + digest(value);
}

// The log owner protocol's methods (`serveLogApplication` in @chronolog/peer-session) that author an
// operation under a caller-chosen ID, by the index of the options argument carrying it. Only
// `submit` does: authority changes (`admitMember`, `removeMember`, invites, releases, routes) carry
// no operation ID. The supervisor scopes the ID per binding: an attached client chooses plain IDs,
// the owner stores the binding-scoped one, and `operation.*` (get, retry, inspect) through the same
// binding finds it; another binding's ID is refused (OPERATION_BINDING_MISMATCH). Any other
// method's `operationId` option (an owner extension's) is scoped too, wherever it appears.
export const OWNER_OPERATION_OPTIONS: Readonly<Record<string, number>> = Object.freeze({ submit: 0 });

async function scopedOperations(
  request: unknown,
  applicationId: string,
  bindingId: string,
  ownerSession: NativeSessionOwner['session'],
  policy: NativeAttachmentPolicy,
): Promise<OwnerFrame> {
  const frame = request as OwnerFrame | null | undefined; // Checked here
  if (!frame || frame.protocol !== OWNER_PROTOCOL || !Number.isSafeInteger(frame.id) || frame.id < 1) throw failure('SUPERVISOR_PROTOCOL_INVALID');
  if (!Array.isArray(frame.args) || typeof frame.method !== 'string') throw failure('SUPERVISOR_PROTOCOL_INVALID');
  if (policy.preserveOperationId === true) return frame;
  const operation = (value: unknown): string => scopedOperationId(applicationId, bindingId, value ?? randomUUID());
  const args = [...frame.args];
  if (Object.hasOwn(OWNER_OPERATION_OPTIONS, frame.method)) {
    const index = OWNER_OPERATION_OPTIONS[frame.method];
    if (index === undefined) throw failure('SUPERVISOR_PROTOCOL_INVALID');
    const options = args[index] as { readonly operationId?: unknown } | null | undefined;
    args[index] = { ...options, operationId: operation(options?.operationId) };
  } else if (frame.method.startsWith('operation.')) {
    if (typeof args[0] !== 'string') throw failure('OPERATION_ID_INVALID');
    if (/^[a-f0-9]{64}$/u.test(args[0])) {
      const retained = await ownerSession.operations?.get?.(args[0]);
      if (!retained || operation(retained.operationId) !== retained.operationId) throw failure('OPERATION_BINDING_MISMATCH');
    } else args[0] = operation(args[0]);
  } else {
    // Default: an operationId any other method is given is scoped the same way.
    for (const [index, arg] of args.entries())
      if (arg && typeof arg === 'object' && !Array.isArray(arg) && 'operationId' in arg && Object.hasOwn(arg, 'operationId') && typeof (arg as { operationId?: unknown }).operationId === 'string')
        args[index] = { ...arg, operationId: operation((arg as { operationId: string }).operationId) };
    // So are those of a batch of commands, which `tendril.write` takes as its operation's arguments
    const batch = frame.method === 'ext:tendril.write' ? args[1] as { readonly commands?: unknown } | null | undefined : null;
    if (Array.isArray(batch?.commands)) {
      args[1] = { ...batch, commands: batch.commands.map((command: { readonly operationId?: unknown } | null) =>
        command && typeof command === 'object' ? { ...command, operationId: operation(command.operationId) } : command) };
    }
  }
  return { ...frame, args };
}

/**
 * One process owns the signer; independently authenticated clients only attach.
 * openOwner runs AFTER the exclusive profile fence has been acquired.
 * Supports Unix sockets (Linux/macOS), Windows named pipes, and loopback TCP fallback.
 */
export async function createNativeSessionSupervisor(options: NativeSessionSupervisorOptions): Promise<NativeSessionSupervisor> {
  if (typeof options?.openOwner !== 'function') throw failure('SUPERVISOR_OWNER_FACTORY_REQUIRED');
  return (await supervise(options, false)) as NativeSessionSupervisor;
}

/**
 * One local attach socket for every page an agent workspace owns. Clients name a
 * page in their handshake; each page keeps its own owner, device store and profile.
 */
export async function createNativeWorkspaceSupervisor({ directory: dir, workspaceId, ...options }: NativeWorkspaceSupervisorOptions): Promise<NativeWorkspaceSupervisor> {
  return (await supervise({ ...options, directory: dir, profileId: workspaceId }, true)) as NativeWorkspaceSupervisor;
}

async function supervise(
  {
    directory: path,
    profileId,
    openOwner,
    bindings = [],
    maxClients = 64,
    maxClientsPerBinding = 32,
    maxBindings = 64,
    handshakeTimeoutMs = 3000,
    preferredTransport = 'auto',
    signal,
  }: Omit<NativeSessionSupervisorOptions, 'openOwner'> & Partial<Pick<NativeSessionSupervisorOptions, 'openOwner'>>,
  multi: boolean,
): Promise<NativeSessionSupervisor | NativeWorkspaceSupervisor> {
  signal?.throwIfAborted();
  identity(profileId);
  // One workspace serves many concurrent coding sessions through its one `local-terminal` binding
  // (each `session wait`, hub waiter, MCP stdio server and CLI command holds an attachment), so a binding
  // admits 32 live attachments by default, not 4.
  maxClients = bounded(maxClients, 64, 256);
  maxBindings = bounded(maxBindings, 64, 256);
  maxClientsPerBinding = bounded(maxClientsPerBinding, 32, 128);
  handshakeTimeoutMs = bounded(handshakeTimeoutMs, 3000, 30000);
  const root = await directory(path, true);
  const fence = await ownerFence(root);
  const clients = new Set<SupervisedClient>();
  let closeWhenIdle = false;
  const entries = new Map<string | null, OwnerEntry>();
  const admissions = new Set<string>();
  let listener: Readonly<LocalIpcListener> | undefined;
  let records = new Map<string, NativeBindingRecord>();
  let stopped = false;
  let closing: Promise<void> | undefined;
  let changes: Promise<unknown> = Promise.resolve();
  const terminateClient = (client: SupervisedClient): void => {
    client.rtcCleanup?.();
    client.rtcCleanup = undefined;
    client.detach?.();
    client.detach = undefined;
    client.socket.destroy();
  };
  const close = (): Promise<void> => closing ??= (async () => {
    stopped = true;
    signal?.removeEventListener('abort', abort);
    for (const entry of entries.values()) entry.owner.session?.signal?.removeEventListener('abort', entry.aborted);
    for (const client of clients) terminateClient(client);
    await changes.catch(() => {});
    if (listener) await listener.close().catch(() => {});
    const owners = [...entries.values()].map(entry => entry.owner);
    entries.clear();
    try {
      const results = await Promise.allSettled(owners.map(owner => owner.close()));
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      fence.close();
    }
  })();
  const abort = (): void => { void close().catch(() => {}); };
  const persist = (next: Map<string, NativeBindingRecord>): Promise<void> =>
    writePrivateJsonAtomic(root, 'bindings.json', { version: 1, profileId, bindings: [...next.values()] });
  const mutate = <T>(work: (next: Map<string, NativeBindingRecord>) => T): Promise<T> => {
    const pending = changes.then(async () => {
      if (stopped) throw failure('OWNER_UNREACHABLE');
      const next = new Map([...records].map(([id, row]) => [id, structuredClone(row)]));
      const result = work(next);
      await persist(next);
      records = next;
      for (const client of clients) {
        const row = client.bindingId ? records.get(client.bindingId) : undefined;
        if (client.bindingId && (!row?.active || row.revision !== client.revision)) terminateClient(client);
      }
      return result;
    });
    changes = pending.catch(() => {});
    return pending;
  };
  try {
    const retained = (await retainedJSON(root, 'bindings.json')) as { readonly version?: number; readonly profileId?: string; readonly bindings: readonly NativeBindingRecord[] } | null; // Checked below
    if (retained && (retained.version !== 1 || retained.profileId !== profileId || !Array.isArray(retained.bindings) || retained.bindings.length > maxBindings))
      throw failure('SUPERVISOR_BINDINGS_INVALID');
    for (const row of retained?.bindings ?? []) {
      identity(row.id);
      if (!/^[a-f0-9]{64}$/u.test(row.hash) || typeof row.active !== 'boolean' || !Number.isSafeInteger(row.revision) || row.revision < 1 || records.has(row.id))
        throw failure('SUPERVISOR_BINDINGS_INVALID');
      records.set(row.id, { ...row, policy: checkedPolicy(row.policy) });
    }
    for (const value of bindings) {
      identity(value.id);
      if (!KEY.test(value.token)) throw failure('SUPERVISOR_CREDENTIAL_INVALID');
      const row: NativeBindingRecord = { id: value.id, hash: digest(value.token), active: true, revision: 1, policy: checkedPolicy(value.policy) };
      const prior = records.get(value.id);
      if (prior && (prior.hash !== row.hash || JSON.stringify(prior.policy) !== JSON.stringify(row.policy) || !prior.active))
        throw failure('SUPERVISOR_BINDING_CHANGED', 'Use the retained binding configuration; startup never silently reauthorizes revoked credentials.');
      if (!prior) records.set(value.id, row);
    }
    if (records.size > maxBindings) throw failure('SUPERVISOR_BINDING_LIMIT');
    await persist(records);
    // A page profile pins its signer and application, not application schema or API version.
    const admit = async (key: string | null, owner: NativeSessionOwner, aborted: () => void): Promise<OwnerEntry> => {
      if (!owner?.session || typeof owner.attach !== 'function' || typeof owner.close !== 'function') throw failure('SUPERVISOR_OWNER_INVALID');
      owner.session.signal?.throwIfAborted();
      const profile: NativeProfile = { version: 1, profileId: key ?? profileId, applicationId: owner.session.applicationId, publicKey: owner.session.identity.publicKey };
      const file = multi ? `profile-${key}.json` : 'profile.json';
      const previous = await retainedJSON(root, file, 4096);
      if (previous && JSON.stringify(previous) !== JSON.stringify(profile)) throw failure('SUPERVISOR_PROFILE_CHANGED', 'Resume the original signing profile; enroll another device explicitly.');
      if (!previous) await writePrivateJsonAtomic(root, file, profile);
      // Profile IO must not admit a late owner after shutdown or caller cleanup.
      if (stopped) throw failure('OWNER_UNREACHABLE');
      owner.session.signal?.throwIfAborted();
      const entry: OwnerEntry = { key, owner, profile: Object.freeze(profile), aborted };
      owner.session.signal?.addEventListener('abort', aborted, { once: true });
      entries.set(key, entry);
      return entry;
    };
    const removeEntry = async (key: string): Promise<boolean> => {
      const entry = entries.get(key);
      if (!entry) return false;
      entries.delete(key);
      entry.owner.session?.signal?.removeEventListener('abort', entry.aborted);
      for (const client of clients) if (client.entry === entry) terminateClient(client);
      await entry.owner.close();
      return true;
    };
    if (!multi && openOwner) {
      const owner = await openOwner({ signal, profileId });
      try { await admit(null, owner, abort); }
      catch (error) { try { await owner?.close?.(); } catch {} throw error; }
    }
    const onConnection = (socket: Socket): void => {
      if (stopped || clients.size >= maxClients) { socket.destroy(); return; }
      const client: SupervisedClient = { socket, bindingId: null, revision: null, detach: undefined, endpoint: undefined, pendingFrames: 0, failed: false, stagedAssets: new Map(), stagedBytes: 0, controlRequests: 0 };
      clients.add(client);
      const timer = setTimeout(() => terminateClient(client), handshakeTimeoutMs);
      const controlAllowed = (binding: NativeBindingRecord): boolean => Boolean(binding.policy.capabilities?.includes('publish'));
      const signalsAllowed = (binding: NativeBindingRecord): boolean => !binding.policy.capabilities || binding.policy.capabilities.includes('signals');
      const rtcStreams = new Map<string, { readonly stream: TunnelDataStream; readonly ownedByClient: boolean; readonly abort: AbortController }>();
      const pendingIncomingRtc = new Map<string, TunnelDataStream>();
      const watchedRtcPeers = new Map<TunnelPeerHandle, () => void>();
      const peerRefCounts = new Map<string, number>();
      const rtcListeners = new Set<() => void>();
      let rtcWatching = false;
      let rtcSeq = 0;
      const sendRtc = (payload: Record<string, unknown>): void => {
        if (!client.failed && !socket.destroyed) {
          try { transport.send(payload); } catch { terminateClient(client); }
        }
      };
      const cleanupRtc = (): void => {
        rtcWatching = false;
        for (const off of [...watchedRtcPeers.values()]) { try { off(); } catch {} }
        watchedRtcPeers.clear();
        peerRefCounts.clear();
        for (const off of [...rtcListeners]) { try { off(); } catch {} }
        rtcListeners.clear();
        pendingIncomingRtc.clear();
        for (const entry of [...rtcStreams.values()]) {
          try { entry.abort.abort(); } catch {}
          if (entry.ownedByClient) { try { entry.stream.close(); } catch {} }
        }
        rtcStreams.clear();
      };
      client.rtcCleanup = cleanupRtc;
      const pumpRtcStream = (streamId: string, stream: TunnelDataStream, ownedByClient: boolean, pumpAbort = new AbortController()): void => {
        rtcStreams.set(streamId, { stream, ownedByClient, abort: pumpAbort });
        void (async () => {
          try {
            for await (const data of stream.messages(pumpAbort.signal)) {
              if (!rtcStreams.has(streamId) || client.failed || socket.destroyed) break;
              sendRtc({ type: 'rtc-stream-data', streamId, data });
            }
          } catch { /* closed */ } finally {
            if (rtcStreams.delete(streamId)) sendRtc({ type: 'rtc-stream-close', streamId });
          }
        })();
      };
      const unwatchRtcPeer = (peerHandle: TunnelPeerHandle): void => {
        const off = watchedRtcPeers.get(peerHandle);
        if (!off) return;
        watchedRtcPeers.delete(peerHandle);
        try { off(); } catch {}
        const prev = peerRefCounts.get(peerHandle.peerId) ?? 0;
        if (prev <= 1) {
          peerRefCounts.delete(peerHandle.peerId);
          sendRtc({ type: 'rtc-peer', event: 'disconnected', peerId: peerHandle.peerId });
        } else {
          peerRefCounts.set(peerHandle.peerId, prev - 1);
        }
      };
      const watchRtcPeer = (peerHandle: TunnelPeerHandle): void => {
        if (watchedRtcPeers.has(peerHandle) || peerHandle.signal?.aborted) return;
        const prev = peerRefCounts.get(peerHandle.peerId) ?? 0;
        peerRefCounts.set(peerHandle.peerId, prev + 1);
        if (prev === 0) sendRtc({ type: 'rtc-peer', event: 'connected', peerId: peerHandle.peerId });
        const cleanups: (() => void)[] = [];
        if (peerHandle.streams && typeof peerHandle.streams.onStream === 'function') {
          cleanups.push(peerHandle.streams.onStream(stream => {
            if (!rtcWatching || client.failed || socket.destroyed) return;
            if (rtcStreams.size + pendingIncomingRtc.size >= MAX_PROXIED_RTC_STREAMS) return;
            const streamId = `s-${++rtcSeq}`;
            pendingIncomingRtc.set(streamId, stream);
            stream.signal?.addEventListener('abort', () => {
              if (pendingIncomingRtc.delete(streamId)) sendRtc({ type: 'rtc-stream-close', streamId });
            }, { once: true });
            sendRtc({ type: 'rtc-stream-incoming', peerId: peerHandle.peerId, label: stream.label, streamId });
          }));
        }
        const onAbort = (): void => unwatchRtcPeer(peerHandle);
        peerHandle.signal?.addEventListener('abort', onAbort, { once: true });
        cleanups.push(() => peerHandle.signal?.removeEventListener('abort', onAbort));
        watchedRtcPeers.set(peerHandle, () => {
          for (const fn of cleanups) { try { fn(); } catch {} }
        });
      };
      const handleRtcFrame = (frame: SupervisorFrame, binding: NativeBindingRecord, entry: OwnerEntry): void => {
        const rtc = entry.owner.rtc;
        if (!rtc || !signalsAllowed(binding)) throw failure('APPLICATION_ATTACHMENT_CAPABILITY_REQUIRED');
        if (frame.type === 'rtc-watch') {
          if (rtcWatching) return;
          rtcWatching = true;
          for (const peerHandle of rtc.peers()) watchRtcPeer(peerHandle);
          if (typeof rtc.onPeer === 'function') {
            const off = rtc.onPeer(event => {
              if (!rtcWatching) return;
              if (event.type === 'connected') watchRtcPeer(event.peer);
              else if (event.type === 'disconnected') unwatchRtcPeer(event.peer);
            });
            rtcListeners.add(off);
          }
          return;
        }
        if (frame.type === 'rtc-stream-accept') {
          const { streamId } = frame;
          if (typeof streamId !== 'string') throw failure('SUPERVISOR_PROTOCOL_INVALID');
          const pending = pendingIncomingRtc.get(streamId);
          if (!pending) return;
          pendingIncomingRtc.delete(streamId);
          if (pending.readyState === 'closed' || pending.signal?.aborted) {
            sendRtc({ type: 'rtc-stream-close', streamId });
            return;
          }
          pumpRtcStream(streamId, pending, false);
          return;
        }
        if (frame.type === 'rtc-stream-open') {
          const { peerId, label, streamId, ordered } = frame;
          if (typeof peerId !== 'string' || typeof label !== 'string' || !RTC_LABEL.test(label)
            || typeof streamId !== 'string' || !CLIENT_RTC_STREAM_ID.test(streamId) || rtcStreams.has(streamId)) {
            throw failure('SUPERVISOR_PROTOCOL_INVALID');
          }
          if (rtcStreams.size >= MAX_PROXIED_RTC_STREAMS) {
            sendRtc({ type: 'rtc-stream-close', streamId });
            return;
          }
          const handle = rtc.peers().find(p => p.peerId === peerId && p.streams && p.streams.available !== false && !p.signal?.aborted);
          if (!handle?.streams) {
            sendRtc({ type: 'rtc-stream-close', streamId });
            return;
          }
          try {
            const opened = handle.streams.open(label, { ordered: ordered !== false });
            // Listed while it connects: it counts against the limit, and the client's close or disconnect reaches it
            const abort = new AbortController();
            rtcStreams.set(streamId, { stream: opened, ownedByClient: true, abort });
            void (async () => {
              const deadline = Date.now() + 5_000;
              while (String(opened.readyState) === 'connecting' && !opened.signal?.aborted && !abort.signal.aborted && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 10));
              }
              if (abort.signal.aborted) return; // Whoever aborted it closed the stream
              if (String(opened.readyState) !== 'open' || opened.signal?.aborted) {
                rtcStreams.delete(streamId);
                try { opened.close(); } catch {}
                sendRtc({ type: 'rtc-stream-close', streamId });
                return;
              }
              sendRtc({ type: 'rtc-stream-open-ack', streamId });
              pumpRtcStream(streamId, opened, true, abort);
            })();
          } catch {
            sendRtc({ type: 'rtc-stream-close', streamId });
          }
          return;
        }
        if (frame.type === 'rtc-stream-data') {
          const { streamId, data } = frame;
          if (typeof streamId !== 'string' || !(data instanceof Uint8Array || typeof data === 'string')) {
            throw failure('SUPERVISOR_PROTOCOL_INVALID');
          }
          const dataBytes = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
          if (dataBytes > MAX_RTC_DATA_BYTES) throw failure('SUPERVISOR_PROTOCOL_INVALID');
          let rec = rtcStreams.get(streamId);
          if (!rec) {
            const pending = pendingIncomingRtc.get(streamId);
            if (!pending) return;
            pendingIncomingRtc.delete(streamId);
            pumpRtcStream(streamId, pending, false);
            rec = rtcStreams.get(streamId);
            if (!rec) return;
          }
          try { rec.stream.send(data); }
          catch {
            rtcStreams.delete(streamId);
            try { rec.abort.abort(); } catch {}
            if (rec.ownedByClient) { try { rec.stream.close(); } catch {} }
            sendRtc({ type: 'rtc-stream-close', streamId });
          }
          return;
        }
        if (frame.type === 'rtc-stream-close') {
          const { streamId } = frame;
          if (typeof streamId !== 'string') throw failure('SUPERVISOR_PROTOCOL_INVALID');
          pendingIncomingRtc.delete(streamId);
          const rec = rtcStreams.get(streamId);
          if (rec) {
            rtcStreams.delete(streamId);
            try { rec.abort.abort(); } catch {}
            if (rec.ownedByClient) { try { rec.stream.close(); } catch {} }
          }
          return;
        }
        throw failure('SUPERVISOR_PROTOCOL_INVALID');
      };
      const discardStage = (id: unknown): PublicationStage | undefined => {
        const stageId = id as string;
        const stage = client.stagedAssets.get(stageId);
        if (stage) { client.stagedBytes -= stage.bytes; client.stagedAssets.delete(stageId); }
        return stage;
      };
      const handleControl = async (frame: ControlFrame, binding: NativeBindingRecord, entry: OwnerEntry): Promise<void> => {
        const sendReply = (reply: { readonly value?: unknown; readonly error?: object }): void => {
          if (!client.failed && !socket.destroyed) {
            try { transport.send({ type: 'control-reply', id: frame.id, ...reply }); }
            catch { terminateClient(client); }
          }
        };
        if (client.controlRequests >= (binding.policy.maxRequests ?? 16)) {
          sendReply({ error: { code: 'APPLICATION_ATTACHMENT_REQUEST_LIMIT', message: 'Too many outstanding control requests' } });
          return;
        }
        ++client.controlRequests;
        try {
          if (!controlAllowed(binding)) throw failure('APPLICATION_ATTACHMENT_CAPABILITY_REQUIRED',
            'This native binding needs explicit publish capability. The owner can create a scoped publication binding; retained bindings are never silently elevated.');
          const { owner, profile } = entry;
          const control = owner.control;
          const { method, args = [] } = frame;
          if (!control || typeof control.publish !== 'function')
            throw failure('CONTROL_PARTICIPANT_UNAVAILABLE', 'This running owner did not expose a control participant for attached publishing.');
          const operation = (value: unknown): unknown => binding.policy.preserveOperationId === true ? value :
            scopedOperationId(profile.applicationId, binding.id, value, true);
          // A prepared release carries the operation id this binding scoped (`preparePublication`)
          const checkedPublication = async (publication: unknown): Promise<unknown> => {
            const operationId = (publication as { readonly payload?: { readonly operationId?: unknown } } | null | undefined)?.payload?.operationId;
            if (operation(operationId) !== operationId) throw failure('OPERATION_BINDING_MISMATCH');
            return publication;
          };
          let value: unknown;
          if (method === 'definition') value = await control.definition();
          else if (method === 'publication') value = await control.publication();
          else if (method === 'preparePublication') {
            const input = args[0] as { readonly operationId?: unknown } | undefined;
            value = await control.preparePublication({ ...input, operationId: operation(input?.operationId) });
          } else if (method === 'publish') {
            const publication = await checkedPublication(args[0]);
            const assets = args[1];
            if (!publicationAssets(assets)) throw failure('SUPERVISOR_PROTOCOL_INVALID');
            value = await control.publish(publication, assets);
            void retainPublicationBlobs(owner.session, assets).catch(() => {});
          } else if (method === 'publishStage') {
            const [stageId, hash, slice, done] = args as readonly [string, string, string, boolean]; // Checked here
            if (typeof stageId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(stageId) ||
                !publicationAsset(hash, slice) || typeof done !== 'boolean' ||
                slice.length > PUBLICATION_SLICE || (!done && (slice.length !== PUBLICATION_SLICE || slice.includes('='))))
              throw failure('SUPERVISOR_PROTOCOL_INVALID');
            let stage = client.stagedAssets.get(stageId);
            if (!stage) {
              if (client.stagedAssets.size >= 4) throw failure('APPLICATION_ATTACHMENT_REQUEST_LIMIT');
              client.stagedAssets.set(stageId, stage = { assets: new Map(), bytes: 0 });
            }
            let asset = stage.assets.get(hash);
            if (asset?.done || (!asset && stage.assets.size >= MAX_PUBLICATION_FILES))
              throw failure('SUPERVISOR_PROTOCOL_INVALID');
            if (client.stagedBytes + slice.length > PUBLICATION_STAGE_BYTES) throw failure('PEER_PUBLICATION_TOO_LARGE');
            if (!asset) stage.assets.set(hash, asset = { parts: [], done: false });
            asset.parts.push(slice);
            asset.done = done;
            stage.bytes += slice.length;
            client.stagedBytes += slice.length;
            value = { staged: true, done };
          } else if (method === 'publishCommit') {
            const [stageId, publication] = args;
            const stage = discardStage(stageId);
            if (!stage || [...stage.assets.values()].some(asset => !asset.done)) throw failure('SUPERVISOR_PROTOCOL_INVALID');
            const assets = [...stage.assets.entries()].map(([hash, asset]) => ({ hash, bytes: asset.parts.join('') }));
            value = await control.publish(await checkedPublication(publication), assets);
            void retainPublicationBlobs(owner.session, assets).catch(() => {});
          } else if (method === 'publishAbort') {
            discardStage(args[0]);
            value = { aborted: true };
          } else throw failure('SUPERVISOR_CONTROL_METHOD_UNKNOWN');
          sendReply({ value });
        } catch (caught) {
          const error = caught as ControlError | null | undefined;
          if (frame.method === 'publishStage' || frame.method === 'publishCommit') discardStage(frame.args[0]);
          sendReply({ error: {
            name: error?.name ?? 'Error',
            message: error?.message ?? String(caught),
            code: error?.code,
            status: error?.status,
            outcome: error?.outcome,
            phase: error?.phase,
            receipt: error?.receipt,
            operationId: error?.operationId,
            publicationId: error?.publicationId,
            transportCauses: transportCauseSummary(error),
          } });
        } finally { --client.controlRequests; }
      };
      const transport = frames(socket, message => {
        const frame = message as SupervisorFrame;
        if (!frame || typeof frame !== 'object') throw failure('SUPERVISOR_PROTOCOL_INVALID');
        if (!client.bindingId) {
          if (frame.type !== 'attach' || frame.protocol !== PROTOCOL || typeof frame.token !== 'string' || !KEY.test(frame.token) ||
              serialize(frame).length > 16384) throw failure('SUPERVISOR_AUTHENTICATION_REQUIRED');
          if (multi ? (typeof frame.page !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(frame.page)) : frame.page !== undefined)
            throw failure('SUPERVISOR_PAGE_REQUIRED', multi ? 'Name the page to attach to.' : 'This supervisor owns one profile.');
          if (listener && !listener.verifyLoopbackToken(frame.loopbackToken)) throw failure('SUPERVISOR_AUTHENTICATION_REQUIRED');
          const hash = Buffer.from(digest(frame.token), 'hex');
          const binding = [...records.values()].find(row => row.active && timingSafeEqual(Buffer.from(row.hash, 'hex'), hash));
          if (!binding) throw failure('SUPERVISOR_BINDING_REVOKED');
          if ([...clients].filter(value => value.bindingId === binding.id).length >= maxClientsPerBinding) throw failure('SUPERVISOR_BINDING_CAPACITY');
          const entry = entries.get(typeof frame.page === 'string' ? frame.page : null);
          if (!entry) throw failure('SUPERVISOR_PAGE_UNAVAILABLE', 'The agent program is not running this page.');
          client.entry = entry;
          client.bindingId = binding.id;
          client.revision = binding.revision;
          clearTimeout(timer);
          if (frame.applicationId !== entry.profile.applicationId) throw failure('SUPERVISOR_PROTOCOL_INVALID');
          const endpoint = Object.assign(new EventTarget(), {
            postMessage(value: unknown) {
              if (!client.failed) try { transport.send({ type: 'frame', value }); } catch { terminateClient(client); }
            },
          });
          client.endpoint = endpoint;
          // Host-derived binding identity is independent of caller-asserted view context.
          const applicationPolicy: NativeAttachmentPolicy = {
            ...binding.policy,
            ...(binding.policy.capabilities ? { capabilities: binding.policy.capabilities.filter(value => value !== 'publish') } : {}),
          };
          client.detach = entry.owner.attach(endpoint as unknown as NativeEndpoint, {
            ...applicationPolicy,
            identity: {
              ...binding.policy.identity,
              deviceProfileId: entry.profile.profileId,
              agentBindingId: binding.id,
            },
          });
          transport.send({
            type: 'attached',
            bindingId: binding.id,
            profileId: entry.profile.profileId,
            rtcAvailable: Boolean(entry.owner.rtc && signalsAllowed(binding)),
          });
        } else {
          const current = records.get(client.bindingId);
          const { entry, endpoint } = client;
          if (!entry || !endpoint || !current?.active || current.revision !== client.revision) throw failure('SUPERVISOR_BINDING_REVOKED');
          if (frame.type === 'control') {
            const { id, method, args } = frame;
            if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof method !== 'string' || !Array.isArray(args)) throw failure('SUPERVISOR_PROTOCOL_INVALID');
            void handleControl({ id, method, args }, current, entry);
            return;
          }
          if (typeof frame.type === 'string' && frame.type.startsWith('rtc-')) {
            handleRtcFrame(frame, current, entry); return;
          }
          if (frame.type !== 'frame') throw failure('SUPERVISOR_PROTOCOL_INVALID');
          if (client.pendingFrames >= 64) throw failure('SUPERVISOR_REQUEST_LIMIT');
          client.pendingFrames++;
          void scopedOperations(frame.value, entry.profile.applicationId, current.id, entry.owner.session, current.policy).then(scoped => {
            const latest = records.get(current.id);
            if (!client.failed && latest?.active && latest.revision === client.revision) endpoint.dispatchEvent(new MessageEvent('message', { data: scoped }));
          }, error => {
            const value = frame.value as { readonly id?: unknown } | null | undefined;
            if (typeof value?.id === 'number' && Number.isSafeInteger(value.id) && value.id > 0)
              transport.send({ type: 'frame', value: { protocol: OWNER_PROTOCOL, id: value.id, ok: false, code: error.code ?? 'SUPERVISOR_PROTOCOL_INVALID', message: error.message ?? 'Refused' } });
            else terminateClient(client);
          }).catch(() => terminateClient(client)).finally(() => { client.pendingFrames--; });
        }
      }, error => {
        client.failed = true;
        clearTimeout(timer);
        cleanupRtc();
        client.detach?.();
        client.detach = undefined;
        return { type: 'error', code: (error as Caught)?.code ?? 'SUPERVISOR_PROTOCOL_INVALID' };
      });
      socket.on('close', () => {
        clearTimeout(timer);
        cleanupRtc();
        transport.close();
        client.stagedAssets.clear();
        client.stagedBytes = 0;
        client.detach?.();
        clients.delete(client);
        if (closeWhenIdle && clients.size === 0) void close();
      });
    };
    listener = await listenLocalIpc(root, onConnection, { preferredTransport, fence });
    listener.server.on('error', () => { abort(); });
    signal?.addEventListener('abort', abort, { once: true });
    signal?.throwIfAborted();
    const shared = {
      socketPath: listener.descriptor.address ?? `127.0.0.1:${listener.descriptor.port}`,
      endpoint: listener.descriptor,
      get activeClients() { return clients.size; },
      markCloseWhenIdle() { closeWhenIdle = true; if (clients.size === 0) return close(); return undefined; },
      close,
      bindings: (): NativeBinding[] => [...records.values()].map(({ hash: _hash, ...value }) => structuredClone(value)),
      async createBinding({ id = randomUUID(), policy = {} }: { readonly id?: string; readonly policy?: NativeAttachmentPolicy } = {}) {
        identity(id);
        const token = createNativeAttachmentKey();
        const approved = checkedPolicy(policy);
        await mutate(next => {
          if (next.has(id)) throw failure('SUPERVISOR_BINDING_EXISTS');
          if (next.size >= maxBindings) throw failure('SUPERVISOR_BINDING_LIMIT');
          next.set(id, { id, hash: digest(token), active: true, revision: 1, policy: approved });
        });
        return { id, token, revision: 1 };
      },
      async rotateBinding(id: string, token: string = createNativeAttachmentKey()) {
        identity(id);
        if (!KEY.test(token)) throw failure('SUPERVISOR_CREDENTIAL_INVALID');
        const revision = await mutate(next => {
          const row = next.get(id);
          if (!row?.active) throw failure('SUPERVISOR_BINDING_REVOKED');
          row.hash = digest(token);
          return ++row.revision;
        });
        return { id, token, revision };
      },
      revokeBinding: (id: string) => mutate(next => {
        const row = next.get(identity(id));
        if (!row) throw failure('SUPERVISOR_BINDING_UNKNOWN');
        row.active = false;
        row.revision++;
      }),
    };
    if (!multi) {
      const { profile } = entries.get(null)!; // Admitted above
      return Object.assign(shared, { profile });
    }
    return Object.assign(shared, {
      workspaceId: profileId,
      /** Admit an opened page owner. The supervisor closes it on removePage or close. */
      async addPage(pageId: string, owner: NativeSessionOwner) {
        identity(pageId);
        if (stopped) throw failure('OWNER_UNREACHABLE');
        if (entries.has(pageId) || admissions.has(pageId)) throw failure('SUPERVISOR_PAGE_EXISTS');
        admissions.add(pageId);
        try {
          const entry = await admit(pageId, owner, () => { void removeEntry(pageId).catch(() => {}); });
          return entry.profile;
        } finally { admissions.delete(pageId); }
      },
      removePage: (pageId: string) => removeEntry(identity(pageId)),
      pages: () => [...entries.values()].map(entry => ({ page: entry.key as string, profile: entry.profile })),
    });
  } catch (error) { await close(); throw error; }
}

/**
 * Attach to the running owner's page session over the cross-platform local IPC endpoint: the
 * log owner protocol, opened with `connect(port, { applicationId, context })` (default
 * `connectPageOwner`: the page's session with its definition bound). No signing store is opened
 * and close/detach never shuts down the supervisor.
 */
export async function attachNativeSession<Session extends NativeAttachedSession = PageOwnerSession>({
  directory: path,
  token,
  connect = connectPageOwner as unknown as ConnectNativeOwner<Session>,
  applicationId,
  page,
  context,
  preserveOperationId = false,
  timeoutMs = 5000,
  signal,
}: NativeAttachOptions<Session>): Promise<NativeAttachment<Session>> {
  if (!KEY.test(token)) throw failure('SUPERVISOR_CREDENTIAL_INVALID');
  signal?.throwIfAborted();
  const { socket, descriptor } = await connectLocalIpc(path);
  const lifetime = new AbortController();
  let endpoint: (EventTarget & { postMessage(frame: unknown): void }) | undefined;
  let session: Session | undefined;
  let helloTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let controlSeq = 0;
  let bindingId: string | undefined;
  let rtcAvailable = false;
  let attachedResolve: (reply: SupervisorReply | null) => void = () => {};
  const attachedReply = new Promise<SupervisorReply | null>(done => { attachedResolve = done; });
  const controlWaiters = new Map<number, { resolve(value: unknown): void; reject(error: unknown): void; readonly timer: ReturnType<typeof setTimeout> }>();

  // Optional multiplexed `rtc` peer-stream proxy (lazy-started on first `rtc.peers()` / `rtc.onPeer()` call).
  let rtcWatched = false;
  let clientStreamSeq = 0;
  interface ClientRtcStream {
    readonly push: (data: Uint8Array | string) => void;
    readonly markOpen: () => void;
    readonly closeLocal: () => void;
    readonly stream: TunnelDataStream;
  }
  interface ClientRtcPeer {
    readonly handle: TunnelPeerHandle;
    readonly abort: AbortController;
    readonly onStream: Set<(stream: TunnelDataStream) => void>;
  }
  const rtcPeers = new Map<string, ClientRtcPeer>();
  const clientRtcStreams = new Map<string, ClientRtcStream>();
  const rtcPeerListeners = new Set<(event: { readonly type: 'connected' | 'disconnected'; readonly peer: TunnelPeerHandle }) => void>();

  const cleanupClientRtc = (reason: unknown = undefined): void => {
    for (const s of [...clientRtcStreams.values()]) s.closeLocal();
    clientRtcStreams.clear();
    for (const p of [...rtcPeers.values()]) { if (!p.abort.signal.aborted) p.abort.abort(reason); }
    rtcPeers.clear();
    rtcPeerListeners.clear();
  };

  const ensureRtcWatch = (): void => {
    if (rtcWatched || !rtcAvailable || closed) return;
    rtcWatched = true;
    try { transport.send({ type: 'rtc-watch' }); } catch { /* closing */ }
  };

  const createClientRtcStream = (streamId: string, label: string, { incoming = false }: { readonly incoming?: boolean } = {}): ClientRtcStream => {
    const abort = new AbortController();
    const queue: (Uint8Array | string)[] = [];
    let queuedBytes = 0;
    const waiters: ((result: IteratorResult<Uint8Array | string>) => void)[] = [];
    let state = incoming ? 'open' : 'connecting';
    let accepted = !incoming;
    const ensureAccepted = (): void => {
      if (accepted || state === 'closed' || closed) return;
      accepted = true;
      try { transport.send({ type: 'rtc-stream-accept', streamId }); } catch {}
    };
    const byteSize = (data: Uint8Array | string): number => typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
    const push = (data: Uint8Array | string): void => {
      if (state === 'closed') return;
      const waiter = waiters.shift();
      if (waiter) { waiter({ value: data, done: false }); return; }
      const size = byteSize(data);
      if (queue.length >= MAX_CLIENT_RTC_QUEUE_ITEMS || queuedBytes + size > MAX_CLIENT_RTC_QUEUE_BYTES) {
        closeLocal();
        if (!closed) { try { transport.send({ type: 'rtc-stream-close', streamId }); } catch {} }
        return;
      }
      queue.push(data);
      queuedBytes += size;
    };
    const markOpen = (): void => {
      if (state === 'connecting') state = 'open';
    };
    const closeLocal = (): void => {
      if (state === 'closed') return;
      state = 'closed';
      clientRtcStreams.delete(streamId);
      queue.length = 0;
      queuedBytes = 0;
      if (!abort.signal.aborted) abort.abort();
      while (waiters.length) waiters.shift()?.({ value: undefined, done: true });
    };
    const stream: TunnelDataStream = {
      label,
      get readyState() { return state; },
      get bufferedAmount() { return socket.writableLength; },
      signal: abort.signal,
      send(data) {
        if (state !== 'open' || closed) throw failure('OWNER_UNREACHABLE', 'Direct peer stream is not open.');
        ensureAccepted();
        transport.send({ type: 'rtc-stream-data', streamId, data });
      },
      messages(sig) {
        ensureAccepted();
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                if (queue.length) {
                  const value = queue.shift()!;
                  queuedBytes = Math.max(0, queuedBytes - byteSize(value));
                  return Promise.resolve({ value, done: false });
                }
                if (state === 'closed' || sig?.aborted) return Promise.resolve({ value: undefined, done: true });
                return new Promise(resolve => {
                  const onAbort = (): void => {
                    const idx = waiters.indexOf(done);
                    if (idx >= 0) waiters.splice(idx, 1);
                    resolve({ value: undefined, done: true });
                  };
                  const done = (res: IteratorResult<Uint8Array | string>): void => {
                    sig?.removeEventListener('abort', onAbort);
                    resolve(res);
                  };
                  waiters.push(done);
                  sig?.addEventListener('abort', onAbort, { once: true });
                });
              },
            };
          },
        };
      },
      close() {
        if (state === 'closed') return;
        closeLocal();
        if (!closed) { try { transport.send({ type: 'rtc-stream-close', streamId }); } catch {} }
      },
    };
    const entry: ClientRtcStream = { push, markOpen, closeLocal, stream };
    clientRtcStreams.set(streamId, entry);
    return entry;
  };

  const upsertRtcPeer = (peerId: string): ClientRtcPeer => {
    const existing = rtcPeers.get(peerId);
    if (existing) return existing;
    const peerAbort = new AbortController();
    const onStream = new Set<(stream: TunnelDataStream) => void>();
    const handle: TunnelPeerHandle = Object.freeze({
      peerId,
      signal: peerAbort.signal,
      streams: Object.freeze({
        available: true,
        open(label: string, options?: { readonly ordered?: boolean }) {
          if (closed || peerAbort.signal.aborted) throw failure('OWNER_UNREACHABLE', 'Peer is disconnected.');
          const streamId = `c-${++clientStreamSeq}`;
          const created = createClientRtcStream(streamId, label);
          transport.send({ type: 'rtc-stream-open', peerId, label, streamId, ordered: options?.ordered !== false });
          return created.stream;
        },
        onStream(listener: (stream: TunnelDataStream) => void) {
          onStream.add(listener);
          return () => { onStream.delete(listener); };
        },
      }),
    });
    const entry: ClientRtcPeer = { handle, abort: peerAbort, onStream };
    rtcPeers.set(peerId, entry);
    return entry;
  };

  const rtcProxy: TunnelPeers = Object.freeze({
    peers() {
      ensureRtcWatch();
      return [...rtcPeers.values()].map(p => p.handle);
    },
    onPeer(listener: (event: { readonly type: 'connected' | 'disconnected'; readonly peer: TunnelPeerHandle }) => void) {
      ensureRtcWatch();
      rtcPeerListeners.add(listener);
      return () => { rtcPeerListeners.delete(listener); };
    },
  });

  const end = (cause: unknown = undefined): void => {
    if (closed) return;
    closed = true;
    const reason = cause ?? failure('OWNER_UNREACHABLE');
    lifetime.abort(reason);
    for (const waiter of controlWaiters.values()) { clearTimeout(waiter.timer); waiter.reject(reason); }
    controlWaiters.clear();
    cleanupClientRtc(reason);
    attachedResolve(null);
    socket.destroy();
    const openSession = session;
    if (openSession && !openSession.signal.aborted) void Promise.resolve().then(() => openSession.close()).catch(() => {});
  };
  const transport = frames(socket, message => {
    const frame = message as SupervisorReply | null | undefined;
    if (frame?.type === 'error') { end(failure(frame.code ?? 'SUPERVISOR_PROTOCOL_INVALID')); return; }
    if (frame?.type === 'attached') { bindingId = frame.bindingId; rtcAvailable = frame.rtcAvailable === true; attachedResolve(frame); return; }
    if (frame?.type === 'rtc-peer' && typeof frame.peerId === 'string') {
      if (frame.event === 'connected') {
        const existed = rtcPeers.has(frame.peerId);
        const peer = upsertRtcPeer(frame.peerId);
        if (!existed) {
          for (const fn of [...rtcPeerListeners]) { try { fn({ type: 'connected', peer: peer.handle }); } catch {} }
        }
      } else if (frame.event === 'disconnected') {
        const peer = rtcPeers.get(frame.peerId);
        if (peer) {
          rtcPeers.delete(frame.peerId);
          if (!peer.abort.signal.aborted) peer.abort.abort();
          for (const fn of [...rtcPeerListeners]) { try { fn({ type: 'disconnected', peer: peer.handle }); } catch {} }
        }
      }
      return;
    }
    if (frame?.type === 'rtc-stream-incoming' && typeof frame.peerId === 'string' && typeof frame.streamId === 'string' && typeof frame.label === 'string') {
      const peer = upsertRtcPeer(frame.peerId);
      const created = createClientRtcStream(frame.streamId, frame.label, { incoming: true });
      for (const fn of [...peer.onStream]) { try { fn(created.stream); } catch {} }
      return;
    }
    if (frame?.type === 'rtc-stream-open-ack' && typeof frame.streamId === 'string') {
      clientRtcStreams.get(frame.streamId)?.markOpen();
      return;
    }
    if (frame?.type === 'rtc-stream-data' && typeof frame.streamId === 'string' && (frame.data instanceof Uint8Array || typeof frame.data === 'string')) {
      clientRtcStreams.get(frame.streamId)?.push(frame.data);
      return;
    }
    if (frame?.type === 'rtc-stream-close' && typeof frame.streamId === 'string') {
      clientRtcStreams.get(frame.streamId)?.closeLocal();
      return;
    }
    if (frame?.type === 'control-reply') {
      const id = frame.id ?? 0;
      const waiter = controlWaiters.get(id);
      if (!waiter) return;
      controlWaiters.delete(id);
      clearTimeout(waiter.timer);
      if (frame.error) {
        const transportCauses = transportCauseSummary(frame.error);
        const err = Object.assign(new Error(frame.error.message ?? 'Control request failed'), {
          name: frame.error.name ?? 'Error',
          ...(frame.error.code ? { code: frame.error.code } : {}),
          ...(frame.error.status !== undefined ? { status: frame.error.status } : {}),
          ...(frame.error.outcome !== undefined ? { outcome: frame.error.outcome } : {}),
          ...(frame.error.phase !== undefined ? { phase: frame.error.phase } : {}),
          ...(frame.error.receipt !== undefined ? { receipt: frame.error.receipt } : {}),
          ...(frame.error.operationId !== undefined ? { operationId: frame.error.operationId } : {}),
          ...(frame.error.publicationId !== undefined ? { publicationId: frame.error.publicationId } : {}),
          ...(transportCauses ? { transportCauses } : {}),
        });
        waiter.reject(err);
      } else waiter.resolve(frame.value);
      return;
    }
    if (frame?.type !== 'frame' || !endpoint) throw failure('SUPERVISOR_PROTOCOL_INVALID');
    endpoint.dispatchEvent(new MessageEvent('message', { data: frame.value }));
  }, end);
  const callControl = (method: string, args: readonly unknown[] = [], deadlineMs: number = CONTROL_TIMEOUT_MS): Promise<unknown> => new Promise((resolve, reject) => {
    if (closed) { reject(failure('OWNER_UNREACHABLE')); return; }
    if (controlWaiters.size >= 64) { reject(failure('APPLICATION_ATTACHMENT_REQUEST_LIMIT')); return; }
    const id = ++controlSeq;
    const timer = setTimeout(() => {
      controlWaiters.delete(id);
      reject(failure('CONTROL_REQUEST_TIMEOUT', 'The control reply deadline elapsed. Preserve the publication operation and inspect its receipt before retrying.'));
    }, deadlineMs);
    controlWaiters.set(id, { resolve, reject, timer });
    try { transport.send({ type: 'control', id, method, args }); }
    catch (error) { clearTimeout(timer); controlWaiters.delete(id); reject(error); }
  });
  const control: NativeControlProxy = Object.freeze({
    definition: () => callControl('definition'),
    publication: () => callControl('publication'),
    preparePublication: (input: unknown) => callControl('preparePublication', [input]),
    async publish(publication: unknown, assets: readonly PublicationAsset[]) {
      if (!publicationAssets(assets)) throw failure('SUPERVISOR_PROTOCOL_INVALID');
      const payloadBytes = assets.reduce((sum, item) => sum + item.bytes.length, 0);
      if (payloadBytes > PUBLICATION_STAGE_BYTES) throw failure('PEER_PUBLICATION_TOO_LARGE');
      if (payloadBytes <= 650_000) return callControl('publish', [publication, assets]);
      const stageId = randomUUID();
      try {
        for (const asset of assets) {
          for (let offset = 0; offset < asset.bytes.length || (offset === 0 && asset.bytes.length === 0); offset += PUBLICATION_SLICE) {
            const slice = asset.bytes.slice(offset, offset + PUBLICATION_SLICE);
            const done = offset + PUBLICATION_SLICE >= asset.bytes.length;
            await callControl('publishStage', [stageId, asset.hash, slice, done]);
          }
        }
        return await callControl('publishCommit', [stageId, publication]);
      } catch (error) {
        void callControl('publishAbort', [stageId]).catch(() => {});
        throw error;
      }
    },
  });
  socket.once('close', () => end());
  const abort = (): void => end(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { end(failure('OWNER_UNREACHABLE')); reject(failure('OWNER_UNREACHABLE')); }, timeoutMs);
      socket.once('connect', () => { clearTimeout(timer); resolve(); });
      socket.once('error', error => { clearTimeout(timer); reject(error); });
      socket.once('close', () => { clearTimeout(timer); reject(failure('OWNER_UNREACHABLE')); });
    });
    endpoint = Object.assign(new EventTarget(), {
      postMessage(frame: unknown) {
        if (closed) throw failure('OWNER_UNREACHABLE');
        transport.send({ type: 'frame', value: frame });
      },
    });
    helloTimer = setTimeout(() => end(failure('OWNER_UNREACHABLE')), timeoutMs);
    transport.send({
      type: 'attach',
      protocol: PROTOCOL,
      token,
      applicationId,
      ...(page === undefined ? {} : { page }),
      ...(descriptor.token ? { loopbackToken: descriptor.token } : {}),
    });
    if (!await attachedReply) throw lifetime.signal.reason ?? failure('OWNER_UNREACHABLE');
    const opened = session = await connect(endpoint as unknown as NativeEndpoint, { applicationId, ...(context === undefined ? {} : { context }) });
    clearTimeout(helloTimer);
    helloTimer = undefined;
    if (session.applicationId !== applicationId || typeof bindingId !== 'string' || !bindingId)
      throw failure('SUPERVISOR_BINDING_REQUIRED', 'The authenticated attachment must identify its approved operation namespace.');
    // Page and application proxies bind methods. An immutable data property
    // would require both proxies to return the original, unbound function.
    const boundTo = bindingId;
    const scopeOperationId = Object.freeze((value: string): string => preserveOperationId ? value : scopedOperationId(applicationId, boundTo, value));
    Object.defineProperty(session, 'scopeOperationId', { get: () => scopeOperationId, configurable: false });
    const detach = async (): Promise<void> => {
      cleanupClientRtc();
      try { await opened.close(); } finally { signal?.removeEventListener('abort', abort); transport.close(); socket.end(); }
    };
    session.signal.addEventListener('abort', () => { cleanupClientRtc(session?.signal.reason); signal?.removeEventListener('abort', abort); transport.close(); socket.end(); }, { once: true });
    return {
      session: session as Session & NativeOperationScope,
      control,
      ...(rtcAvailable ? { rtc: rtcProxy } : {}),
      mode: 'attach',
      transport: descriptor.transport,
      detach,
    };
  } catch (error) { clearTimeout(helloTimer); signal?.removeEventListener('abort', abort); end(error); throw lifetime.signal.reason ?? error; }
}

const TRUSTED_LOCAL_BINDING_FILE = 'local-caller.json';
const sleep = (ms: number, signal: AbortSignal | undefined): Promise<void> => new Promise<void>((resolvePromise, reject) => {
  const aborted = (): void => { clearTimeout(timer); reject(signal?.reason); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', aborted); resolvePromise(); }, ms);
  signal?.addEventListener('abort', aborted, { once: true });
});

/**
 * Automatic connect-or-start (W2):
 * - `bounded: true`: direct in-process execution under the exclusive SQLite owner fence with ZERO sockets/pipes.
 * - Default shared mode: attaches automatically to an active local instance or starts one with
 *   a trusted-local binding (preserving operationId verbatim), resolving concurrent startup races
 *   with bounded jitter backoff (50ms -> 500ms, max 5s). Never silently mints a new device identity.
 */
export async function connectOrStartNativeSession<Session extends NativeAttachedSession = PageOwnerSession>({
  directory: path,
  profileId,
  openOwner,
  connect,
  applicationId,
  bounded: boundedMode = false,
  preferredTransport = 'auto',
  context,
  timeoutMs = 5000,
  signal,
}: NativeConnectOptions<Session>): Promise<NativeConnection<Session>> {
  signal?.throwIfAborted();
  const root = await ensurePrivateDirectory(path, true);
  if (boundedMode) {
    const fence = await ownerFence(root);
    let owner: NativeSessionOwner | undefined;
    try {
      const opened = owner = await openOwner({ signal, profileId });
      if (!opened?.session) throw failure('SUPERVISOR_OWNER_INVALID');
      signal?.throwIfAborted();
      let closing: Promise<void> | undefined;
      const close = (): Promise<void> => closing ??= (async () => {
        try { await opened.close(); } finally { fence.close(); }
      })();
      // The caller's owner serves its own session here, with no port between them
      return { session: opened.session as unknown as Session, mode: 'bounded', owner: opened, close, detach: close };
    } catch (error) {
      try { await owner?.close(); } catch {}
      fence.close();
      throw error;
    }
  }

  // Ensure a stable private trusted-local binding credential for automatic local attachment.
  const readBinding = async (): Promise<NativeBindingInput | null> =>
    (await readPrivateJson(root, TRUSTED_LOCAL_BINDING_FILE)) as NativeBindingInput | null;
  let localBinding = await readBinding();
  if (!localBinding || !KEY.test(localBinding.token)) {
    const candidate: NativeBindingInput = {
      id: 'trusted-local',
      token: createNativeAttachmentKey(),
      policy: {
        capabilities: ['commands', 'queries', 'events', 'content', 'signals', 'operations', 'diagnostics', 'admission', 'extensions', 'publish', 'replication'],
        preserveOperationId: true,
      },
    };
    try {
      const fd = await open(join(root, TRUSTED_LOCAL_BINDING_FILE), 'wx', 0o600);
      try { await fd.writeFile(JSON.stringify(candidate)); await fd.sync(); } finally { await fd.close(); }
      localBinding = candidate;
    } catch (error) {
      if ((error as Caught)?.code !== 'EEXIST') throw error;
      localBinding = await readBinding();
    }
  }

  if (!localBinding) throw failure('SUPERVISOR_CREDENTIAL_INVALID');
  const deadline = Date.now() + Math.max(5000, timeoutMs);
  let delayMs = 50;
  for (;;) {
    signal?.throwIfAborted();
    // 1. Try attaching to an already-running instance.
    try {
      const attached = await attachNativeSession({
        directory: root,
        token: localBinding.token,
        connect,
        applicationId,
        context,
        preserveOperationId: true,
        timeoutMs: Math.min(timeoutMs, 2500),
        signal,
      });
      return { ...attached, startedSupervisor: false, close: attached.detach };
    } catch (attachError) {
      signal?.throwIfAborted();
      if (!['ENOENT', 'ECONNREFUSED', 'OWNER_UNREACHABLE'].includes((attachError as Caught)?.code ?? '')) throw attachError;
    }

    // 2. No live instance answered; try starting the shared supervisor atomically.
    try {
      const supervisor = await createNativeSessionSupervisor({
        directory: root,
        profileId,
        openOwner,
        bindings: [localBinding],
        preferredTransport,
        signal,
      });
      // Attach as a local caller so caller disconnect never kills an instance still serving other callers.
      try {
        const attached = await attachNativeSession({
          directory: root,
          token: localBinding.token,
          connect,
          applicationId,
          context,
          preserveOperationId: true,
          timeoutMs,
          signal,
        });
        return {
          ...attached,
          mode: 'shared-owner',
          startedSupervisor: true,
          supervisor,
          async detach() {
            await attached.detach();
            await supervisor.markCloseWhenIdle();
          },
          close: () => supervisor.close(),
        };
      } catch (error) {
        await supervisor.close();
        throw error;
      }
    } catch (startError) {
      // OWNER_BUSY: another process holds the fence (it is starting or serving); retry attaching.
      if ((startError as Caught)?.code !== 'OWNER_BUSY' || Date.now() >= deadline) throw startError;
      const jitter = Math.floor(Math.random() * 40);
      await sleep(Math.min(500, delayMs) + jitter, signal);
      delayMs = Math.min(500, delayMs * 2);
      // Re-read winning caller's local-caller.json if another concurrent process wrote it first.
      const refreshed = await readBinding().catch(() => null);
      if (refreshed && KEY.test(refreshed.token)) localBinding = refreshed;
    }
  }
}

/**
 * The page session an attached terminal (or any other owner-port client) uses: the log owner
 * client, as the page's session (`pageSession`), with the definition the owner serves bound so
 * `session.command(name, input)` and `session.query(name, input)` follow its routes.
 */
export async function connectPageOwner(port: NativeEndpoint, { applicationId, timeoutMs }: ConnectOwnerOptions = {}) {
  const [{ connectLogApplication }, { bindApplicationSession }, { pageSession }] = await Promise.all([
    import('@chronolog/peer-session/log-service'),
    import('@chronolog/peer-session/browser'),
    import('./page-session.ts'),
  ]);
  const remote = await connectLogApplication(port, timeoutMs === undefined ? {} : { timeoutMs });
  const definition = (await remote.extensions?.call?.('app.definition').catch(() => null)) as ApplicationDefinition | null;
  const session = pageSession(remote, { ...(applicationId ? { applicationId } : {}), definition });
  return definition ? bindApplicationSession(session, definition) : session;
}
