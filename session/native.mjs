import { lstat, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { serialize } from 'node:v8';
import { RESOURCE_LIMITS } from '../contract/limits.mjs';
import { CHRONOLOG_PROTOCOL } from '@chronolog/peer-session';
const MAX_PUBLICATION_FILES = RESOURCE_LIMITS.files_per_publication;
// Attached terminals speak the log owner protocol (`serveLogApplication` / `connectLogApplication`)
const OWNER_PROTOCOL = `chronolog/log-owner/${CHRONOLOG_PROTOCOL}`;
import { createNativeFrames as frames } from './native-transport.mjs';
import { transportCauseSummary } from './transport-causes.mjs';
import { connectLocalIpc, ensurePrivateDirectory, isWindows, listenLocalIpc, readPrivateJson, writePrivateJsonAtomic } from './ipc.mjs';
import { retainPublicationBlobs } from './publication-blobs.mjs';

/** @typedef {import('./native-types.mjs').NativeCapability} NativeCapability */
/** @typedef {import('./native-types.mjs').NativeAttachmentPolicy} NativeAttachmentPolicy */
/** @typedef {import('./native-types.mjs').NativeEndpoint} NativeEndpoint */
/** @typedef {import('./native-types.mjs').NativeControlProxy} NativeControlProxy */
/** @typedef {import('./native-types.mjs').NativeSessionOwner} NativeSessionOwner */
/** @typedef {import('./native-types.mjs').NativeBinding} NativeBinding */
/** @typedef {import('./native-types.mjs').NativeBindingRecord} NativeBindingRecord */
/** @typedef {import('./native-types.mjs').NativeProfile} NativeProfile */
/** @typedef {import('./native-types.mjs').NativeSessionSupervisor} NativeSessionSupervisor */
/** @typedef {import('./native-types.mjs').NativeWorkspaceSupervisor} NativeWorkspaceSupervisor */
/** @typedef {import('./native-types.mjs').NativeSessionSupervisorOptions} NativeSessionSupervisorOptions */
/** @typedef {import('./native-types.mjs').NativeWorkspaceSupervisorOptions} NativeWorkspaceSupervisorOptions */
/** @typedef {import('./native-types.mjs').NativeAttachedSession} NativeAttachedSession */
/** @typedef {import('./native-types.mjs').NativeOperationScope} NativeOperationScope */
/** @typedef {import('./native-types.mjs').ConnectOwnerOptions} ConnectOwnerOptions */
/** @typedef {import('./native-types.mjs').SupervisorFrame} SupervisorFrame */
/** @typedef {import('./native-types.mjs').ControlFrame} ControlFrame */
/** @typedef {import('./native-types.mjs').OwnerFrame} OwnerFrame */
/** @typedef {import('./native-types.mjs').ControlError} ControlError */
/** @typedef {import('./native-types.mjs').SupervisorReply} SupervisorReply */
/** @typedef {import('./publication.mjs').PublicationAsset} PublicationAsset */
/** @typedef {import('./tunnel-types.mjs').TunnelDataStream} TunnelDataStream */
/** @typedef {import('./tunnel-types.mjs').TunnelPeerHandle} TunnelPeerHandle */
/** @typedef {import('./tunnel-types.mjs').TunnelPeers} TunnelPeers */
/** @typedef {import('./log-primitives.mjs').Caught} Caught */
/** @template Session @typedef {import('./native-types.mjs').NativeAttachOptions<Session>} NativeAttachOptions */
/** @template Session @typedef {import('./native-types.mjs').NativeAttachment<Session>} NativeAttachment */
/** @template Session @typedef {import('./native-types.mjs').NativeConnectOptions<Session>} NativeConnectOptions */
/** @template Session @typedef {import('./native-types.mjs').NativeConnection<Session>} NativeConnection */
/** @template Session @typedef {import('./native-types.mjs').ConnectNativeOwner<Session>} ConnectNativeOwner */
/** The session `connectPageOwner` opens. @typedef {Awaited<ReturnType<typeof connectPageOwner>>} PageOwnerSession */
/** A page the supervisor serves: `key` is its id in a workspace, null for a single profile. @typedef {{ readonly key: string | null, readonly owner: NativeSessionOwner, readonly profile: Readonly<NativeProfile>, readonly aborted: () => void }} OwnerEntry */
/** A release being sent in slices (`publishStage`): its assets by hash, and the characters staged. @typedef {{ readonly assets: Map<string, { readonly parts: string[], done: boolean }>, bytes: number }} PublicationStage */
/**
 * A connected client: before it authenticates it has no binding and no page.
 * @typedef {{
 *   readonly socket: import('node:net').Socket,
 *   bindingId: string | null,
 *   revision: number | null,
 *   entry?: OwnerEntry,
 *   detach?: () => void,
 *   rtcCleanup?: () => void,
 *   endpoint?: EventTarget,
 *   pendingFrames: number,
 *   failed: boolean,
 *   readonly stagedAssets: Map<string, PublicationStage>,
 *   stagedBytes: number,
 *   controlRequests: number,
 * }} SupervisedClient
 */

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
const publicationAsset = (/** @type {unknown} */ hash, /** @type {unknown} */ bytes) => typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash) &&
  typeof bytes === 'string' && bytes.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/u.test(bytes);
const failure = (/** @type {string} */ code, message = code) => Object.assign(new Error(message), { code });
/** Whether `assets` is a release's files, each its hash and base64 bytes. @param {unknown} assets @returns {assets is PublicationAsset[]} */
const publicationAssets = assets => Array.isArray(assets) && assets.length <= MAX_PUBLICATION_FILES &&
  assets.every(asset => publicationAsset(asset?.hash, asset?.bytes));
const digest = (/** @type {string} */ token) => createHash('sha256').update(token).digest('hex');
const bounded = (/** @type {number | undefined} */ value, /** @type {number} */ fallback, /** @type {number} */ maximum) => {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > maximum) throw failure('SUPERVISOR_LIMIT_INVALID');
  return result;
};
const identity = (/** @type {unknown} */ value) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(value)) throw failure('SUPERVISOR_ID_INVALID');
  return value;
};
export const createNativeAttachmentKey = () => 'td_n_' + randomBytes(32).toString('hex');

/** @param {string} path @param {'directory' | 'socket' | 'file'} kind @param {number} mode */
async function privatePath(path, kind, mode) {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || (kind === 'directory' ? !stat.isDirectory() : kind === 'socket' ? !stat.isSocket() : !stat.isFile()) ||
      (!isWindows() && (process.getuid && stat.uid !== process.getuid() || (stat.mode & 0o777) !== mode)))
    throw failure('SUPERVISOR_PRIVATE_PATH_REQUIRED', `Use an owned ${kind} with mode ${mode.toString(8)}: ${path}`);
  return stat;
}
async function directory(/** @type {string} */ path, create = false) {
  return ensurePrivateDirectory(path, create);
}
/** @param {string} root @param {string} name @returns {Promise<unknown>} */
async function retainedJSON(root, name, maximum = 131072) {
  const path = join(root, name);
  try {
    const info = await privatePath(path, 'file', 0o600);
    if (info.size > maximum) throw failure('SUPERVISOR_METADATA_LIMIT');
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) { if (/** @type {Caught} */ (error)?.code === 'ENOENT') return null; throw error; }
}

/** The single owner fence: Chronolog's OS-level exclusive SQLite lock on `owner.sqlite`. The kernel
 * releases it when the process dies, so there is no lockfile, stale-lock recovery or PID-reuse hazard. */
async function ownerFence(/** @type {string} */ root) {
  const path = join(root, 'owner.sqlite');
  try { const file = await open(path, 'wx', 0o600); await file.close(); }
  catch (error) { if (/** @type {Caught} */ (error)?.code !== 'EEXIST') throw error; }
  await privatePath(path, 'file', 0o600);
  const { openExclusiveSqliteFence } = await import('@chronolog/peer-session/native');
  try { return openExclusiveSqliteFence(path); }
  catch (error) {
    const { code, message } = /** @type {NonNullable<Caught>} */ (error ?? {});
    if (code === 'OWNER_BUSY' || /locked|busy/iu.test(message ?? '')) throw failure('OWNER_BUSY', 'This retained profile already has a live supervisor. Attach to it.');
    throw error;
  }
}

/** @param {unknown} [given] @returns {NativeAttachmentPolicy} */
function checkedPolicy(given = {}) {
  if (!given || typeof given !== 'object' || Array.isArray(given)) throw failure('SUPERVISOR_POLICY_INVALID');
  const value = /** @type {NativeAttachmentPolicy} */ (given); // Every field is checked below
  if (Object.keys(value).some(key => !['capabilities', 'commands', 'queries', 'context', 'contextEvidence', 'identity', 'maxRequests', 'maxViews', 'rawSubmit', 'rawSql', 'preserveOperationId'].includes(key)))
    throw failure('SUPERVISOR_POLICY_INVALID');
  if (serialize(value).length > 16384) throw failure('SUPERVISOR_POLICY_LIMIT');
  const capabilities = ['commands', 'queries', 'events', 'content', 'signals', 'operations', 'diagnostics', 'admission', 'extensions', 'publish', 'replication'];
  if (value.capabilities !== undefined && (!Array.isArray(value.capabilities) || value.capabilities.some(item => !capabilities.includes(item))) ||
      [value.commands, value.queries].some(items => items !== undefined && (!Array.isArray(items) || items.length > 128 ||
        items.some(item => typeof item !== 'string' || !item.length || item.length > 128))) ||
      value.contextEvidence !== undefined && !['caller-asserted', 'owner-validated'].includes(value.contextEvidence) ||
      value.preserveOperationId !== undefined && typeof value.preserveOperationId !== 'boolean' ||
      [value.rawSubmit, value.rawSql].some(flag => flag !== undefined && typeof flag !== 'boolean'))
    throw failure('SUPERVISOR_POLICY_INVALID');
  for (const [field, keys] of /** @type {['context' | 'identity', string[]][]} */ ([['context', ['viewId', 'documentPath', 'publicationId', 'runId']], ['identity', ['principalId', 'agentBindingId', 'deviceProfileId']]])) {
    const fields = value[field];
    if (fields !== undefined && (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.entries(fields).some(([key, item]) =>
      !keys.includes(key) || typeof item !== 'string' || !item.length || item.length > (key === 'documentPath' ? 1024 : 128) || /[\u0000-\u001f]/u.test(item))))
      throw failure('SUPERVISOR_POLICY_INVALID');
  }
  bounded(value.maxRequests, 16, 64); bounded(value.maxViews, 8, 32);
  return structuredClone(value);
}

/** @param {string} applicationId @param {string} bindingId @param {unknown} value */
function scopedOperationId(applicationId, bindingId, value, publication = false) {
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
/** @type {Readonly<Record<string, number>>} */
export const OWNER_OPERATION_OPTIONS = Object.freeze({ submit: 0 });
/**
 * @param {unknown} request @param {string} applicationId @param {string} bindingId
 * @param {NativeSessionOwner['session']} ownerSession @param {NativeAttachmentPolicy} policy
 */
async function scopedOperations(request, applicationId, bindingId, ownerSession, policy) {
  const frame = /** @type {OwnerFrame | null | undefined} */ (request); // Checked here
  if (!frame || frame.protocol !== OWNER_PROTOCOL || !Number.isSafeInteger(frame.id) || frame.id < 1) throw failure('SUPERVISOR_PROTOCOL_INVALID');
  if (!Array.isArray(frame.args) || typeof frame.method !== 'string') throw failure('SUPERVISOR_PROTOCOL_INVALID');
  if (policy.preserveOperationId === true) return frame;
  const operation = (/** @type {unknown} */ value) => scopedOperationId(applicationId, bindingId, value ?? randomUUID());
  const args = [...frame.args];
  if (Object.hasOwn(OWNER_OPERATION_OPTIONS, frame.method)) {
    const index = OWNER_OPERATION_OPTIONS[frame.method];
    const options = /** @type {{ readonly operationId?: unknown } | null | undefined} */ (args[index]);
    args[index] = { ...options, operationId: operation(options?.operationId) };
  }
  else if (frame.method.startsWith('operation.')) {
    if (typeof args[0] !== 'string') throw failure('OPERATION_ID_INVALID');
    if (/^[a-f0-9]{64}$/u.test(args[0])) {
      const retained = await ownerSession.operations?.get?.(args[0]);
      if (!retained || operation(retained.operationId) !== retained.operationId) throw failure('OPERATION_BINDING_MISMATCH');
    } else args[0] = operation(args[0]);
  }
  // Default: an operationId any other method is given is scoped the same way.
  else for (const [index, arg] of args.entries())
    if (arg && typeof arg === 'object' && !Array.isArray(arg) && 'operationId' in arg && Object.hasOwn(arg, 'operationId') && typeof arg.operationId === 'string')
      args[index] = { ...arg, operationId: operation(arg.operationId) };
  return { ...frame, args };
}

/** One process owns the signer; independently authenticated clients only attach.
 * openOwner runs AFTER the exclusive profile fence has been acquired.
 * Supports Unix sockets (Linux/macOS), Windows named pipes, and loopback TCP fallback.
 * @param {NativeSessionSupervisorOptions} options
 * @returns {Promise<NativeSessionSupervisor>}
 */
export async function createNativeSessionSupervisor(options) {
  if (typeof options?.openOwner !== 'function') throw failure('SUPERVISOR_OWNER_FACTORY_REQUIRED');
  return /** @type {NativeSessionSupervisor} */ (await supervise(options, false));
}

/** One local attach socket for every page an agent workspace owns. Clients name a
 * page in their handshake; each page keeps its own owner, device store and profile.
 * @param {NativeWorkspaceSupervisorOptions} options
 * @returns {Promise<NativeWorkspaceSupervisor>}
 */
export async function createNativeWorkspaceSupervisor({ directory, workspaceId, ...options }) {
  return /** @type {NativeWorkspaceSupervisor} */ (await supervise({ ...options, directory, profileId: workspaceId }, true));
}

/**
 * @param {Omit<NativeSessionSupervisorOptions, 'openOwner'> & Partial<Pick<NativeSessionSupervisorOptions, 'openOwner'>>} options
 *   `openOwner` for a single profile.
 * @param {boolean} multi Serve a workspace's pages.
 * @returns {Promise<NativeSessionSupervisor | NativeWorkspaceSupervisor>}
 */
async function supervise({ directory: path, profileId, openOwner, bindings = [], maxClients = 64,
  maxClientsPerBinding = 32, maxBindings = 64, handshakeTimeoutMs = 3000, preferredTransport = 'auto', signal }, multi) {
  signal?.throwIfAborted(); identity(profileId);
  // One workspace serves many concurrent coding sessions through its one `local-terminal` binding
  // (each `session wait`, hub waiter, MCP stdio server and CLI command holds an attachment), so a binding
  // admits 32 live attachments by default, not 4.
  maxClients = bounded(maxClients, 64, 256); maxBindings = bounded(maxBindings, 64, 256);
  maxClientsPerBinding = bounded(maxClientsPerBinding, 32, 128);
  handshakeTimeoutMs = bounded(handshakeTimeoutMs, 3000, 30000);
  const root = await directory(path, true), fence = await ownerFence(root);
  const clients = /** @type {Set<SupervisedClient>} */ (new Set());
  let closeWhenIdle = false;
  const entries = /** @type {Map<string | null, OwnerEntry>} */ (new Map()), admissions = /** @type {Set<string>} */ (new Set());
  let /** @type {Awaited<ReturnType<typeof listenLocalIpc>> | undefined} */ listener, records = /** @type {Map<string, NativeBindingRecord>} */ (new Map()), stopped = false,
    /** @type {Promise<void> | undefined} */ closing, /** @type {Promise<unknown>} */ changes = Promise.resolve();
  const terminateClient = (/** @type {SupervisedClient} */ client) => {
    client.rtcCleanup?.(); client.rtcCleanup = undefined;
    client.detach?.(); client.detach = undefined;
    client.socket.destroy();
  };
  const close = () => closing ??= (async () => {
    stopped = true; signal?.removeEventListener('abort', abort);
    for (const entry of entries.values()) entry.owner.session?.signal?.removeEventListener('abort', entry.aborted);
    for (const client of clients) terminateClient(client);
    await changes.catch(() => {});
    if (listener) await listener.close().catch(() => {});
    const owners = [...entries.values()].map(entry => entry.owner); entries.clear();
    try {
      const results = await Promise.allSettled(owners.map(owner => owner.close()));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    }
    finally { fence.close(); }
  })();
  const abort = () => { void close().catch(() => {}); };
  const persist = (/** @type {Map<string, NativeBindingRecord>} */ next) => writePrivateJsonAtomic(root, 'bindings.json', { version: 1, profileId, bindings: [...next.values()] });
  /** @template T @param {(next: Map<string, NativeBindingRecord>) => T} work @returns {Promise<T>} */
  const mutate = work => {
    const pending = changes.then(async () => {
      if (stopped) throw failure('OWNER_UNREACHABLE');
      const next = new Map([...records].map(([id, row]) => [id, structuredClone(row)]));
      const result = work(next); await persist(next); records = next;
      for (const client of clients) {
        const row = client.bindingId ? records.get(client.bindingId) : undefined;
        if (client.bindingId && (!row?.active || row.revision !== client.revision)) terminateClient(client);
      }
      return result;
    });
    changes = pending.catch(() => {}); return pending;
  };
  try {
    const retained = /** @type {{ readonly version?: number, readonly profileId?: string, readonly bindings: readonly NativeBindingRecord[] } | null} */ (await retainedJSON(root, 'bindings.json')); // Checked below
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
      const row = { id: value.id, hash: digest(value.token), active: true, revision: 1, policy: checkedPolicy(value.policy) }, prior = records.get(value.id);
      if (prior && (prior.hash !== row.hash || JSON.stringify(prior.policy) !== JSON.stringify(row.policy) || !prior.active))
        throw failure('SUPERVISOR_BINDING_CHANGED', 'Use the retained binding configuration; startup never silently reauthorizes revoked credentials.');
      if (!prior) records.set(row.id, row);
    }
    if (records.size > maxBindings) throw failure('SUPERVISOR_BINDING_LIMIT');
    await persist(records);
    // A page profile pins its signer and application, not application schema or API version.
    const admit = async (/** @type {string | null} */ key, /** @type {NativeSessionOwner} */ owner, /** @type {() => void} */ aborted) => {
      if (!owner?.session || typeof owner.attach !== 'function' || typeof owner.close !== 'function') throw failure('SUPERVISOR_OWNER_INVALID');
      owner.session.signal?.throwIfAborted();
      const profile = { version: /** @type {const} */ (1), profileId: key ?? profileId, applicationId: owner.session.applicationId, publicKey: owner.session.identity.publicKey };
      const file = multi ? `profile-${key}.json` : 'profile.json';
      const previous = await retainedJSON(root, file, 4096);
      if (previous && JSON.stringify(previous) !== JSON.stringify(profile)) throw failure('SUPERVISOR_PROFILE_CHANGED', 'Resume the original signing profile; enroll another device explicitly.');
      if (!previous) await writePrivateJsonAtomic(root, file, profile);
      // Profile IO must not admit a late owner after shutdown or caller cleanup.
      if (stopped) throw failure('OWNER_UNREACHABLE');
      owner.session.signal?.throwIfAborted();
      const entry = { key, owner, profile: Object.freeze(profile), aborted };
      owner.session.signal?.addEventListener('abort', aborted, { once: true });
      entries.set(key, entry);
      return entry;
    };
    const removeEntry = async (/** @type {string} */ key) => {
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
    const onConnection = (/** @type {import('node:net').Socket} */ socket) => {
      if (stopped || clients.size >= maxClients) { socket.destroy(); return; }
      /** @type {SupervisedClient} */
      const client = { socket, bindingId: null, revision: null, detach: undefined, endpoint: undefined, pendingFrames: 0, failed: false, stagedAssets: new Map(), stagedBytes: 0, controlRequests: 0 };
      clients.add(client);
      const timer = setTimeout(() => terminateClient(client), handshakeTimeoutMs);
      const controlAllowed = (/** @type {NativeBindingRecord} */ binding) => binding.policy.capabilities?.includes('publish');
      const signalsAllowed = (/** @type {NativeBindingRecord} */ binding) => !binding.policy.capabilities || binding.policy.capabilities.includes('signals');
      /** @type {Map<string, { readonly stream: TunnelDataStream, readonly ownedByClient: boolean, readonly abort: AbortController }>} */
      const rtcStreams = new Map();
      /** @type {Map<string, TunnelDataStream>} */
      const pendingIncomingRtc = new Map();
      /** @type {Map<TunnelPeerHandle, () => void>} */
      const watchedRtcPeers = new Map();
      /** @type {Map<string, number>} */
      const peerRefCounts = new Map();
      /** @type {Set<() => void>} */
      const rtcListeners = new Set();
      let rtcWatching = false;
      let rtcSeq = 0;
      const sendRtc = (/** @type {Record<string, unknown>} */ payload) => {
        if (!client.failed && !socket.destroyed) {
          try { transport.send(payload); } catch { terminateClient(client); }
        }
      };
      const cleanupRtc = () => {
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
      const pumpRtcStream = (/** @type {string} */ streamId, /** @type {TunnelDataStream} */ stream, /** @type {boolean} */ ownedByClient) => {
        const pumpAbort = new AbortController();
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
      const unwatchRtcPeer = (/** @type {TunnelPeerHandle} */ peerHandle) => {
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
      const watchRtcPeer = (/** @type {TunnelPeerHandle} */ peerHandle) => {
        if (watchedRtcPeers.has(peerHandle) || peerHandle.signal?.aborted) return;
        const prev = peerRefCounts.get(peerHandle.peerId) ?? 0;
        peerRefCounts.set(peerHandle.peerId, prev + 1);
        if (prev === 0) sendRtc({ type: 'rtc-peer', event: 'connected', peerId: peerHandle.peerId });
        const cleanups = /** @type {(() => void)[]} */ ([]);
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
        const onAbort = () => unwatchRtcPeer(peerHandle);
        peerHandle.signal?.addEventListener('abort', onAbort, { once: true });
        cleanups.push(() => peerHandle.signal?.removeEventListener('abort', onAbort));
        watchedRtcPeers.set(peerHandle, () => {
          for (const fn of cleanups) { try { fn(); } catch {} }
        });
      };
      const handleRtcFrame = (/** @type {SupervisorFrame} */ frame, /** @type {NativeBindingRecord} */ binding, /** @type {OwnerEntry} */ entry) => {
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
            void (async () => {
              const deadline = Date.now() + 5_000;
              while (String(opened.readyState) === 'connecting' && !opened.signal?.aborted && !client.failed && !socket.destroyed && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 10));
              }
              if (String(opened.readyState) !== 'open' || opened.signal?.aborted || client.failed || socket.destroyed) {
                try { opened.close(); } catch {}
                sendRtc({ type: 'rtc-stream-close', streamId });
                return;
              }
              sendRtc({ type: 'rtc-stream-open-ack', streamId });
              pumpRtcStream(streamId, opened, true);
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
      const discardStage = (/** @type {unknown} */ id) => {
        const stageId = /** @type {string} */ (id), stage = client.stagedAssets.get(stageId);
        if (stage) { client.stagedBytes -= stage.bytes; client.stagedAssets.delete(stageId); }
        return stage;
      };
      const handleControl = async (/** @type {ControlFrame} */ frame, /** @type {NativeBindingRecord} */ binding, /** @type {OwnerEntry} */ entry) => {
        const sendReply = (/** @type {{ readonly value?: unknown, readonly error?: object }} */ reply) => {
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
          const operation = (/** @type {unknown} */ value) => binding.policy.preserveOperationId === true ? value :
            scopedOperationId(profile.applicationId, binding.id, value, true);
          // A prepared release carries the operation id this binding scoped (`preparePublication`)
          const checkedPublication = async (/** @type {unknown} */ publication) => {
            const operationId = /** @type {{ readonly payload?: { readonly operationId?: unknown } } | null | undefined} */ (publication)?.payload?.operationId;
            if (operation(operationId) !== operationId) throw failure('OPERATION_BINDING_MISMATCH');
            return publication;
          };
          let /** @type {unknown} */ value;
          if (method === 'definition') value = await control.definition();
          else if (method === 'publication') value = await control.publication();
          else if (method === 'preparePublication') value = await control.preparePublication({ .../** @type {object | undefined} */ (args[0]), operationId: operation(/** @type {{ readonly operationId?: unknown } | null | undefined} */ (args[0])?.operationId) });
          else if (method === 'publish') {
            const publication = await checkedPublication(args[0]), assets = args[1];
            if (!publicationAssets(assets)) throw failure('SUPERVISOR_PROTOCOL_INVALID');
            value = await control.publish(publication, assets);
            void retainPublicationBlobs(owner.session, assets).catch(() => {});
          } else if (method === 'publishStage') {
            const [stageId, hash, slice, done] = /** @type {readonly [string, string, string, boolean]} */ (args); // Checked here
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
            asset.parts.push(slice); asset.done = done;
            stage.bytes += slice.length; client.stagedBytes += slice.length;
            value = { staged: true, done };
          } else if (method === 'publishCommit') {
            const [stageId, publication] = args, stage = discardStage(stageId);
            if (!stage || [...stage.assets.values()].some(asset => !asset.done)) throw failure('SUPERVISOR_PROTOCOL_INVALID');
            const assets = [...stage.assets.entries()].map(([hash, asset]) => ({ hash, bytes: asset.parts.join('') }));
            value = await control.publish(await checkedPublication(publication), assets);
            void retainPublicationBlobs(owner.session, assets).catch(() => {});
          } else if (method === 'publishAbort') {
            discardStage(args[0]); value = { aborted: true };
          } else throw failure('SUPERVISOR_CONTROL_METHOD_UNKNOWN');
          sendReply({ value });
        } catch (caught) {
          const error = /** @type {ControlError | null | undefined} */ (caught);
          if (frame.method === 'publishStage' || frame.method === 'publishCommit') discardStage(frame.args[0]);
          sendReply({ error: {
            name: error?.name ?? 'Error', message: error?.message ?? String(caught),
            code: error?.code, status: error?.status, outcome: error?.outcome, phase: error?.phase, receipt: error?.receipt,
            operationId: error?.operationId, publicationId: error?.publicationId,
            transportCauses: transportCauseSummary(error),
          } });
        } finally { --client.controlRequests; }
      };
      const transport = frames(socket, message => {
        const frame = /** @type {SupervisorFrame} */ (message);
        if (!frame || typeof frame !== 'object') throw failure('SUPERVISOR_PROTOCOL_INVALID');
        if (!client.bindingId) {
          if (frame.type !== 'attach' || frame.protocol !== PROTOCOL || typeof frame.token !== 'string' || !KEY.test(frame.token) ||
              serialize(frame).length > 16384) throw failure('SUPERVISOR_AUTHENTICATION_REQUIRED');
          if (multi ? typeof frame.page !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(frame.page) : frame.page !== undefined)
            throw failure('SUPERVISOR_PAGE_REQUIRED', multi ? 'Name the page to attach to.' : 'This supervisor owns one profile.');
          if (listener && !listener.verifyLoopbackToken(frame.loopbackToken)) throw failure('SUPERVISOR_AUTHENTICATION_REQUIRED');
          const hash = Buffer.from(digest(frame.token), 'hex');
          const binding = [...records.values()].find(row => row.active && timingSafeEqual(Buffer.from(row.hash, 'hex'), hash));
          if (!binding) throw failure('SUPERVISOR_BINDING_REVOKED');
          if ([...clients].filter(value => value.bindingId === binding.id).length >= maxClientsPerBinding) throw failure('SUPERVISOR_BINDING_CAPACITY');
          const entry = entries.get(typeof frame.page === 'string' ? frame.page : null);
          if (!entry) throw failure('SUPERVISOR_PAGE_UNAVAILABLE', 'The agent program is not running this page.');
          client.entry = entry;
          client.bindingId = binding.id; client.revision = binding.revision; clearTimeout(timer);
          if (frame.applicationId !== entry.profile.applicationId) throw failure('SUPERVISOR_PROTOCOL_INVALID');
          const endpoint = Object.assign(new EventTarget(), { postMessage(/** @type {unknown} */ value) {
            if (!client.failed) try { transport.send({ type: 'frame', value }); } catch { terminateClient(client); }
          } });
          client.endpoint = endpoint;
          // Host-derived binding identity is independent of caller-asserted view context.
          const applicationPolicy = { ...binding.policy,
            ...(binding.policy.capabilities ? { capabilities: binding.policy.capabilities.filter(value => value !== 'publish') } : {}) };
          client.detach = entry.owner.attach(/** @type {NativeEndpoint} */ (/** @type {unknown} */ (endpoint)), { ...applicationPolicy, identity: {
            ...binding.policy.identity, deviceProfileId: entry.profile.profileId, agentBindingId: binding.id,
          } });
          transport.send({ type: 'attached', bindingId: binding.id, profileId: entry.profile.profileId, rtcAvailable: Boolean(entry.owner.rtc && signalsAllowed(binding)) });
        } else {
          const current = records.get(client.bindingId), { entry, endpoint } = client;
          if (!entry || !endpoint || !current?.active || current.revision !== client.revision) throw failure('SUPERVISOR_BINDING_REVOKED');
          if (frame.type === 'control') {
            const { id, method, args } = frame;
            if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof method !== 'string' || !Array.isArray(args)) throw failure('SUPERVISOR_PROTOCOL_INVALID');
            void handleControl({ id, method, args }, current, entry); return;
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
            const value = /** @type {{ readonly id?: unknown } | null | undefined} */ (frame.value);
            if (typeof value?.id === 'number' && Number.isSafeInteger(value.id) && value.id > 0) transport.send({ type: 'frame', value: { protocol: OWNER_PROTOCOL, id: value.id, ok: false, code: error.code ?? 'SUPERVISOR_PROTOCOL_INVALID', message: error.message ?? 'Refused' } });
            else terminateClient(client);
          }).catch(() => terminateClient(client)).finally(() => { client.pendingFrames--; });
        }
      }, error => {
        client.failed = true; clearTimeout(timer); cleanupRtc(); client.detach?.(); client.detach = undefined;
        return { type: 'error', code: /** @type {Caught} */ (error)?.code ?? 'SUPERVISOR_PROTOCOL_INVALID' };
      });
      socket.on('close', () => { clearTimeout(timer); cleanupRtc(); transport.close(); client.stagedAssets.clear(); client.stagedBytes = 0; client.detach?.(); clients.delete(client); if (closeWhenIdle && clients.size === 0) void close(); });
    };
    listener = await listenLocalIpc(root, onConnection, { preferredTransport, fence });
    listener.server.on('error', () => { abort(); });
    signal?.addEventListener('abort', abort, { once: true }); signal?.throwIfAborted();
    const shared = {
      socketPath: listener.descriptor.address ?? `127.0.0.1:${listener.descriptor.port}`,
      endpoint: listener.descriptor,
      get activeClients() { return clients.size; },
      markCloseWhenIdle() { closeWhenIdle = true; if (clients.size === 0) return close(); },
      close,
      bindings: () => [...records.values()].map(({ hash, ...value }) => structuredClone(value)),
      async createBinding(/** @type {{ readonly id?: string, readonly policy?: NativeAttachmentPolicy }} */ { id = randomUUID(), policy = {} } = {}) {
        identity(id); const token = createNativeAttachmentKey(), approved = checkedPolicy(policy);
        await mutate(next => {
          if (next.has(id)) throw failure('SUPERVISOR_BINDING_EXISTS');
          if (next.size >= maxBindings) throw failure('SUPERVISOR_BINDING_LIMIT');
          next.set(id, { id, hash: digest(token), active: true, revision: 1, policy: approved });
        });
        return { id, token, revision: 1 };
      },
      async rotateBinding(/** @type {string} */ id, token = createNativeAttachmentKey()) {
        identity(id); if (!KEY.test(token)) throw failure('SUPERVISOR_CREDENTIAL_INVALID');
        const revision = await mutate(next => {
          const row = next.get(id); if (!row?.active) throw failure('SUPERVISOR_BINDING_REVOKED');
          row.hash = digest(token); return ++row.revision;
        });
        return { id, token, revision };
      },
      revokeBinding: (/** @type {string} */ id) => mutate(next => { const row = next.get(identity(id)); if (!row) throw failure('SUPERVISOR_BINDING_UNKNOWN'); row.active = false; row.revision++; }),
    };
    if (!multi) {
      const { profile } = /** @type {OwnerEntry} */ (entries.get(null)); // Admitted above
      return Object.assign(shared, { profile });
    }
    return Object.assign(shared, {
      workspaceId: profileId,
      /** Admit an opened page owner. The supervisor closes it on removePage or close. */
      async addPage(/** @type {string} */ pageId, /** @type {NativeSessionOwner} */ owner) {
        identity(pageId);
        if (stopped) throw failure('OWNER_UNREACHABLE');
        if (entries.has(pageId) || admissions.has(pageId)) throw failure('SUPERVISOR_PAGE_EXISTS');
        admissions.add(pageId);
        try {
          const entry = await admit(pageId, owner, () => { void removeEntry(pageId).catch(() => {}); });
          return entry.profile;
        } finally { admissions.delete(pageId); }
      },
      removePage: (/** @type {string} */ pageId) => removeEntry(identity(pageId)),
      pages: () => [...entries.values()].map(entry => ({ page: /** @type {string} */ (entry.key), profile: entry.profile })),
    });
  } catch (error) { await close(); throw error; }
}

/** Attach to the running owner's page session over the cross-platform local IPC endpoint: the
 * log owner protocol, opened with `connect(port, { applicationId, context })` (default
 * `connectPageOwner`: the page's session with its definition bound). No signing store is opened
 * and close/detach never shuts down the supervisor.
 * @template {NativeAttachedSession} [Session=PageOwnerSession]
 * @param {NativeAttachOptions<Session>} options
 * @returns {Promise<NativeAttachment<Session>>}
 */
export async function attachNativeSession({ directory: path, token, connect = /** @type {ConnectNativeOwner<Session>} */ (/** @type {unknown} */ (connectPageOwner)), applicationId,
  page, context, preserveOperationId = false, timeoutMs = 5000, signal }) {
  if (!KEY.test(token)) throw failure('SUPERVISOR_CREDENTIAL_INVALID');
  signal?.throwIfAborted();
  const { socket, descriptor } = await connectLocalIpc(path), lifetime = new AbortController();
  let /** @type {(EventTarget & { postMessage(frame: unknown): void }) | undefined} */ endpoint, /** @type {Session | undefined} */ session,
    /** @type {ReturnType<typeof setTimeout> | undefined} */ helloTimer, closed = false, controlSeq = 0, /** @type {string | undefined} */ bindingId, rtcAvailable = false;
  let attachedResolve = (/** @type {SupervisorReply | null} */ _reply) => {};
  const attachedReply = /** @type {Promise<SupervisorReply | null>} */ (new Promise(done => { attachedResolve = done; }));
  /** @type {Map<number, { resolve(value: unknown): void, reject(error: unknown): void, readonly timer: ReturnType<typeof setTimeout> }>} */
  const controlWaiters = new Map();

  // Optional multiplexed `rtc` peer-stream proxy (lazy-started on first `rtc.peers()` / `rtc.onPeer()` call).
  let rtcWatched = false;
  let clientStreamSeq = 0;
  /** @typedef {{ readonly push: (data: Uint8Array | string) => void, readonly markOpen: () => void, readonly closeLocal: () => void, readonly stream: TunnelDataStream }} ClientRtcStream */
  /** @typedef {{ readonly handle: TunnelPeerHandle, readonly abort: AbortController, readonly onStream: Set<(stream: TunnelDataStream) => void> }} ClientRtcPeer */
  /** @type {Map<string, ClientRtcPeer>} */
  const rtcPeers = new Map();
  /** @type {Map<string, ClientRtcStream>} */
  const clientRtcStreams = new Map();
  /** @type {Set<(event: { readonly type: 'connected' | 'disconnected', readonly peer: TunnelPeerHandle }) => void>} */
  const rtcPeerListeners = new Set();

  const cleanupClientRtc = (/** @type {unknown} */ reason = undefined) => {
    for (const s of [...clientRtcStreams.values()]) s.closeLocal();
    clientRtcStreams.clear();
    for (const p of [...rtcPeers.values()]) { if (!p.abort.signal.aborted) p.abort.abort(reason); }
    rtcPeers.clear();
    rtcPeerListeners.clear();
  };

  const ensureRtcWatch = () => {
    if (rtcWatched || !rtcAvailable || closed) return;
    rtcWatched = true;
    try { transport.send({ type: 'rtc-watch' }); } catch { /* closing */ }
  };

  /** @param {string} streamId @param {string} label @param {{ readonly incoming?: boolean }} [opts] @returns {ClientRtcStream} */
  const createClientRtcStream = (streamId, label, { incoming = false } = {}) => {
    const abort = new AbortController();
    /** @type {(Uint8Array | string)[]} */
    const queue = [];
    let queuedBytes = 0;
    /** @type {((result: IteratorResult<Uint8Array | string>) => void)[]} */
    const waiters = [];
    let state = incoming ? 'open' : 'connecting';
    let accepted = !incoming;
    const ensureAccepted = () => {
      if (accepted || state === 'closed' || closed) return;
      accepted = true;
      try { transport.send({ type: 'rtc-stream-accept', streamId }); } catch {}
    };
    const byteSize = (/** @type {Uint8Array | string} */ data) => typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
    const push = (/** @type {Uint8Array | string} */ data) => {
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
    const markOpen = () => {
      if (state === 'connecting') state = 'open';
    };
    const closeLocal = () => {
      if (state === 'closed') return;
      state = 'closed';
      clientRtcStreams.delete(streamId);
      queue.length = 0;
      queuedBytes = 0;
      if (!abort.signal.aborted) abort.abort();
      while (waiters.length) waiters.shift()?.({ value: undefined, done: true });
    };
    /** @type {TunnelDataStream} */
    const stream = {
      label,
      get readyState() { return state; },
      bufferedAmount: 0,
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
                  const value = /** @type {Uint8Array | string} */ (queue.shift());
                  queuedBytes = Math.max(0, queuedBytes - byteSize(value));
                  return Promise.resolve({ value, done: false });
                }
                if (state === 'closed' || sig?.aborted) return Promise.resolve({ value: undefined, done: true });
                return new Promise(resolve => {
                  const onAbort = () => {
                    const idx = waiters.indexOf(done);
                    if (idx >= 0) waiters.splice(idx, 1);
                    resolve({ value: undefined, done: true });
                  };
                  const done = (/** @type {IteratorResult<Uint8Array | string>} */ res) => {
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
    const entry = { push, markOpen, closeLocal, stream };
    clientRtcStreams.set(streamId, entry);
    return entry;
  };

  /** @param {string} peerId @returns {ClientRtcPeer} */
  const upsertRtcPeer = peerId => {
    const existing = rtcPeers.get(peerId);
    if (existing) return existing;
    const peerAbort = new AbortController();
    /** @type {Set<(stream: TunnelDataStream) => void>} */
    const onStream = new Set();
    /** @type {TunnelPeerHandle} */
    const handle = Object.freeze({
      peerId,
      signal: peerAbort.signal,
      streams: Object.freeze({
        available: true,
        /** @param {string} label @param {{ readonly ordered?: boolean }} [options] */
        open(label, options) {
          if (closed || peerAbort.signal.aborted) throw failure('OWNER_UNREACHABLE', 'Peer is disconnected.');
          const streamId = `c-${++clientStreamSeq}`;
          const created = createClientRtcStream(streamId, label);
          transport.send({ type: 'rtc-stream-open', peerId, label, streamId, ordered: options?.ordered !== false });
          return created.stream;
        },
        /** @param {(stream: TunnelDataStream) => void} listener */
        onStream(listener) {
          onStream.add(listener);
          return () => { onStream.delete(listener); };
        },
      }),
    });
    const entry = { handle, abort: peerAbort, onStream };
    rtcPeers.set(peerId, entry);
    return entry;
  };

  /** @type {TunnelPeers} */
  const rtcProxy = Object.freeze({
    peers() {
      ensureRtcWatch();
      return [...rtcPeers.values()].map(p => p.handle);
    },
    /** @param {(event: { readonly type: 'connected' | 'disconnected', readonly peer: TunnelPeerHandle }) => void} listener */
    onPeer(listener) {
      ensureRtcWatch();
      rtcPeerListeners.add(listener);
      return () => { rtcPeerListeners.delete(listener); };
    },
  });

  const end = (/** @type {unknown} */ cause = undefined) => {
    if (closed) return; closed = true;
    const reason = cause ?? failure('OWNER_UNREACHABLE');
    lifetime.abort(reason);
    for (const waiter of controlWaiters.values()) { clearTimeout(waiter.timer); waiter.reject(reason); }
    controlWaiters.clear();
    cleanupClientRtc(reason);
    attachedResolve(null);
    socket.destroy();
    const open = session;
    if (open && !open.signal.aborted) void Promise.resolve().then(() => open.close()).catch(() => {});
  };
  const transport = frames(socket, message => {
    const frame = /** @type {SupervisorReply | null | undefined} */ (message);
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
      const id = frame.id ?? 0, waiter = controlWaiters.get(id);
      if (!waiter) return;
      controlWaiters.delete(id); clearTimeout(waiter.timer);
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
  /** @param {string} method @param {readonly unknown[]} [args] @returns {Promise<unknown>} */
  const callControl = (method, args = [], timeoutMs = CONTROL_TIMEOUT_MS) => new Promise((resolve, reject) => {
    if (closed) { reject(failure('OWNER_UNREACHABLE')); return; }
    if (controlWaiters.size >= 64) { reject(failure('APPLICATION_ATTACHMENT_REQUEST_LIMIT')); return; }
    const id = ++controlSeq;
    const timer = setTimeout(() => {
      controlWaiters.delete(id);
      reject(failure('CONTROL_REQUEST_TIMEOUT', 'The control reply deadline elapsed. Preserve the publication operation and inspect its receipt before retrying.'));
    }, timeoutMs);
    controlWaiters.set(id, { resolve, reject, timer });
    try { transport.send({ type: 'control', id, method, args }); }
    catch (error) { clearTimeout(timer); controlWaiters.delete(id); reject(error); }
  });
  const control = Object.freeze({
    definition: () => callControl('definition'),
    publication: () => callControl('publication'),
    preparePublication: (/** @type {unknown} */ input) => callControl('preparePublication', [input]),
    async publish(/** @type {unknown} */ publication, /** @type {readonly PublicationAsset[]} */ assets) {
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
  const abort = () => end(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await new Promise((/** @type {(value: void) => void} */ resolve, reject) => {
      const timer = setTimeout(() => { end(failure('OWNER_UNREACHABLE')); reject(failure('OWNER_UNREACHABLE')); }, timeoutMs);
      socket.once('connect', () => { clearTimeout(timer); resolve(); });
      socket.once('error', error => { clearTimeout(timer); reject(error); });
      socket.once('close', () => { clearTimeout(timer); reject(failure('OWNER_UNREACHABLE')); });
    });
    endpoint = Object.assign(new EventTarget(), {
      postMessage(/** @type {unknown} */ frame) {
        if (closed) throw failure('OWNER_UNREACHABLE');
        transport.send({ type: 'frame', value: frame });
      },
    });
    helloTimer = setTimeout(() => end(failure('OWNER_UNREACHABLE')), timeoutMs);
    transport.send({ type: 'attach', protocol: PROTOCOL, token, applicationId,
      ...(page === undefined ? {} : { page }),
      ...(descriptor.token ? { loopbackToken: descriptor.token } : {}) });
    if (!await attachedReply) throw lifetime.signal.reason ?? failure('OWNER_UNREACHABLE');
    const opened = session = await connect(/** @type {NativeEndpoint} */ (/** @type {unknown} */ (endpoint)), { applicationId, ...(context === undefined ? {} : { context }) });
    clearTimeout(helloTimer); helloTimer = undefined;
    if (session.applicationId !== applicationId || typeof bindingId !== 'string' || !bindingId)
      throw failure('SUPERVISOR_BINDING_REQUIRED', 'The authenticated attachment must identify its approved operation namespace.');
    // Page and application proxies bind methods. An immutable data property
    // would require both proxies to return the original, unbound function.
    const boundTo = bindingId;
    const scopeOperationId = Object.freeze((/** @type {string} */ value) => preserveOperationId ? value : scopedOperationId(applicationId, boundTo, value));
    Object.defineProperty(session, 'scopeOperationId', { get: () => scopeOperationId, configurable: false });
    const detach = async () => {
      cleanupClientRtc();
      try { await opened.close(); } finally { signal?.removeEventListener('abort', abort); transport.close(); socket.end(); }
    };
    session.signal.addEventListener('abort', () => { cleanupClientRtc(session?.signal.reason); signal?.removeEventListener('abort', abort); transport.close(); socket.end(); }, { once: true });
    return { session: /** @type {Session & NativeOperationScope} */ (session), control, ...(rtcAvailable ? { rtc: rtcProxy } : {}), mode: 'attach', transport: descriptor.transport, detach };
  } catch (error) { clearTimeout(helloTimer); signal?.removeEventListener('abort', abort); end(error); throw lifetime.signal.reason ?? error; }
}

const TRUSTED_LOCAL_BINDING_FILE = 'local-caller.json';
const sleep = (/** @type {number} */ ms, /** @type {AbortSignal | undefined} */ signal) => new Promise((/** @type {(value: void) => void} */ resolvePromise, reject) => {
  const timer = setTimeout(resolvePromise, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

/**
 * Automatic connect-or-start (W2):
 * - `bounded: true`: direct in-process execution under the exclusive SQLite owner fence with ZERO sockets/pipes.
 * - Default shared mode: attaches automatically to an active local instance or starts one with
 *   a trusted-local binding (preserving operationId verbatim), resolving concurrent startup races
 *   with bounded jitter backoff (50ms -> 500ms, max 5s). Never silently mints a new device identity.
 * @template {NativeAttachedSession} [Session=PageOwnerSession]
 * @param {NativeConnectOptions<Session>} options
 * @returns {Promise<NativeConnection<Session>>}
 */
export async function connectOrStartNativeSession({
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
}) {
  signal?.throwIfAborted();
  const root = await ensurePrivateDirectory(path, true);
  if (boundedMode) {
    const fence = await ownerFence(root);
    let /** @type {NativeSessionOwner | undefined} */ owner;
    try {
      const opened = owner = await openOwner({ signal, profileId });
      if (!opened?.session) throw failure('SUPERVISOR_OWNER_INVALID');
      signal?.throwIfAborted();
      let /** @type {Promise<void> | undefined} */ closing;
      const close = () => closing ??= (async () => {
        try { await opened.close(); } finally { fence.close(); }
      })();
      // The caller's owner serves its own session here, with no port between them
      return { session: /** @type {Session} */ (/** @type {unknown} */ (opened.session)), mode: 'bounded', owner: opened, close, detach: close };
    } catch (error) {
      try { await owner?.close(); } catch {}
      fence.close();
      throw error;
    }
  }

  // Ensure a stable private trusted-local binding credential for automatic local attachment.
  const readBinding = async () => /** @type {import('./native-types.mjs').NativeBindingInput | null} */ (await readPrivateJson(root, TRUSTED_LOCAL_BINDING_FILE));
  let localBinding = await readBinding();
  if (!localBinding || !KEY.test(localBinding.token)) {
    /** @type {import('./native-types.mjs').NativeBindingInput} */
    const candidate = {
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
      if (/** @type {Caught} */ (error)?.code !== 'EEXIST') throw error;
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
      if (!['ENOENT', 'ECONNREFUSED', 'OWNER_UNREACHABLE'].includes(/** @type {Caught} */ (attachError)?.code ?? '')) throw attachError;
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
      if (/** @type {Caught} */ (startError)?.code !== 'OWNER_BUSY' || Date.now() >= deadline) throw startError;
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
 * @param {NativeEndpoint} port @param {ConnectOwnerOptions} [options]
 */
export async function connectPageOwner(port, { applicationId, timeoutMs } = {}) {
  const [{ connectLogApplication }, { bindApplicationSession }, { pageSession }] = await Promise.all([
    import('@chronolog/peer-session/log-service'), import('@chronolog/peer-session/browser'), import('./page-session.mjs')]);
  const remote = await connectLogApplication(port, timeoutMs === undefined ? {} : { timeoutMs });
  const definition = /** @type {import('@chronolog/peer-session').ApplicationDefinition | null} */ (await remote.extensions?.call?.('app.definition').catch(() => null));
  const session = pageSession(remote, { ...(applicationId ? { applicationId } : {}), definition });
  return definition ? bindApplicationSession(session, definition) : session;
}
