import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { serialize } from 'node:v8';
import { canonicalJson, decodeSignedOperation, verifySignedOperation } from '@chronolog/peer-session';
import { authorityRecordBytes } from '../contract/authority.mjs';
import { RESOURCE_LIMITS } from '../contract/limits.mjs';
const MAX_PUBLICATION_FILES = RESOURCE_LIMITS.files_per_publication;
const identifier = value => { if (typeof value !== 'string' || !value.length || value.length > 512 || /[\u0000-\u001f]/u.test(value)) throw Error('INVALID_IDENTIFIER'); return value; };
const OWNER_PROTOCOL = 'chronolog/authored-session/owner/v1';
import { createNativeFrames as frames } from './native-transport.mjs';
import { transportCauseSummary } from './transport-causes.mjs';
import { connectLocalIpc, ensurePrivateDirectory, isWindows, listenLocalIpc, readPrivateJson, writePrivateJsonAtomic } from './ipc.mjs';
import { retainPublicationBlobs } from './publication-blobs.mjs';

const PROTOCOL = 'tendriller.native-owner.v1';
const KEY = /^td_n_[a-f0-9]{64}$/u;
const PUBLICATION_SLICE = 512 * 1024;
// A whole release staged in the owner process (the contract's publish then pages it to the host).
const PUBLICATION_STAGE_BYTES = RESOURCE_LIMITS.page_bytes;
const CONTROL_TIMEOUT_MS = 30_000, DERIVATION_TIMEOUT_MS = 15 * 60_000;
const publicationAsset = (hash, bytes) => typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash) &&
  typeof bytes === 'string' && bytes.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/u.test(bytes);
const failure = (code, message = code) => Object.assign(new Error(message), { code });
const digest = token => createHash('sha256').update(token).digest('hex');
const bounded = (value, fallback, maximum) => {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > maximum) throw failure('SUPERVISOR_LIMIT_INVALID');
  return result;
};
const identity = value => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(value)) throw failure('SUPERVISOR_ID_INVALID');
  return value;
};
export const createNativeAttachmentKey = () => 'td_n_' + randomBytes(32).toString('hex');

async function privatePath(path, kind, mode) {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || (kind === 'directory' ? !stat.isDirectory() : kind === 'socket' ? !stat.isSocket() : !stat.isFile()) ||
      (!isWindows() && (process.getuid && stat.uid !== process.getuid() || (stat.mode & 0o777) !== mode)))
    throw failure('SUPERVISOR_PRIVATE_PATH_REQUIRED', `Use an owned ${kind} with mode ${mode.toString(8)}: ${path}`);
  return stat;
}
async function directory(path, create = false) {
  return ensurePrivateDirectory(path, create);
}
async function retainedJSON(root, name, maximum = 131072) {
  const path = join(root, name);
  try {
    const info = await privatePath(path, 'file', 0o600);
    if (info.size > maximum) throw failure('SUPERVISOR_METADATA_LIMIT');
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

/** The single owner fence: Chronolog's OS-level exclusive SQLite lock on `owner.sqlite`. The kernel
 * releases it when the process dies, so there is no lockfile, stale-lock recovery or PID-reuse hazard. */
async function ownerFence(root) {
  const path = join(root, 'owner.sqlite');
  try { const file = await open(path, 'wx', 0o600); await file.close(); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  await privatePath(path, 'file', 0o600);
  const { openExclusiveSqliteFence } = await import('@chronolog/peer-session/native');
  try { return openExclusiveSqliteFence(path); }
  catch (error) {
    if (error?.code === 'OWNER_BUSY' || /locked|busy/iu.test(error?.message ?? '')) throw failure('OWNER_BUSY', 'This retained profile already has a live supervisor. Attach to it.');
    throw error;
  }
}

function checkedPolicy(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw failure('SUPERVISOR_POLICY_INVALID');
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
  for (const [field, keys] of [['context', ['viewId', 'documentPath', 'publicationId', 'runId']], ['identity', ['principalId', 'agentBindingId', 'deviceProfileId']]]) {
    const fields = value[field];
    if (fields !== undefined && (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.entries(fields).some(([key, item]) =>
      !keys.includes(key) || typeof item !== 'string' || !item.length || item.length > (key === 'documentPath' ? 1024 : 128) || /[\u0000-\u001f]/u.test(item))))
      throw failure('SUPERVISOR_POLICY_INVALID');
  }
  bounded(value.maxRequests, 16, 64); bounded(value.maxViews, 8, 32);
  return structuredClone(value);
}

function scopedOperationId(applicationId, bindingId, value, publication = false) {
  // Publication identities have a 128-character wire limit. Preserve existing
  // command identities and give publications a distinct deterministic scope.
  const binding = digest(applicationId + ':' + bindingId);
  const prefix = publication ? 'nativepub_' + binding.slice(0, 32) + '_' : 'native_' + binding + '_';
  if (typeof value !== 'string' || value.length < 1 || value.length > 256) throw failure('OPERATION_ID_INVALID');
  if (value.startsWith(prefix) && /^[a-f0-9]{64}$/u.test(value.slice(prefix.length))) return value;
  if (value.startsWith('native_') || value.startsWith('nativepub_')) throw failure('OPERATION_BINDING_MISMATCH');
  return prefix + digest(value);
}
// Every forwarded owner method that authors an operation (Chronolog's `raw` OWNER_FORWARDED_METHODS),
// by the index of its options argument (null: it takes no options, so the owner picks the ID). The
// supervisor scopes their operation IDs exactly as it scopes command and submit: an attached client
// chooses plain IDs, the owner stores the binding-scoped one, and `operation.*` (wait, inspect,
// retry) through the same binding finds it. A method left unscoped authored an ID its own client
// could never wait on (OPERATION_BINDING_MISMATCH). collaboration/test/native.test.mjs fails when
// Chronolog adds an authoring method missing here; any other method's `operationId` option is
// scoped too (by default, wherever it appears).
export const OWNER_OPERATION_OPTIONS = Object.freeze({
  enableBranches: 0, setLogTargets: 1, registerBranch: 1, setBranchStatus: 1,
  initializeBranchKeys: 1, cherryPick: 1, mergeBranch: 1, includeHistory: 1,
  updateReducers: 0, updatePrivateReducers: 0, publishRelease: 0, installPackage: 1, mountLog: 2,
  seal: 0, setKeysPolicy: 1, quarantine: 1, rotateEpoch: 0, rotateTreeEpoch: 0, rotateWrapKey: 0,
  setupSocialRecovery: 0, requestSocialRecovery: 0, approveSocialRecovery: 1,
  admitMember: 0, removeMember: 1,
  prepareInvitation: null, acceptInvitation: null, revokeInvitation: null,
  prepareReceiveBridge: null, openReceiveBridge: null, acceptReceiveBridge: null, revokeReceiveBridge: null,
  'groups.create': 0, 'groups.rotate': 1, 'groups.addMember': 2, 'groups.removeMember': 2, 'groups.setPolicy': 2, 'groups.reconcile': 0,
  'admission.schedulePolicy': 0, 'admission.pinCheckpoint': 0,
  'authority.endorse': 0, 'authority.join': 0, 'authority.trust': null,
  'outbox.send': 0, 'outbox.sendToGroup': 0, 'outbox.retry': null,
  'observations.connect': null, 'observations.disconnect': null, 'observations.defineExport': null, 'observations.withdrawExport': null,
  backfillMissingEpochBoxes: 0, completeSocialRecovery: null,
});
async function scopedOperations(frame, applicationId, bindingId, ownerSession, policy) {
  if (!frame || frame.protocol !== OWNER_PROTOCOL || !Number.isSafeInteger(frame.id) || frame.id < 1) throw failure('SUPERVISOR_PROTOCOL_INVALID');
  if (frame.kind === 'cancel') return frame;
  if (frame.kind !== 'request' || !Array.isArray(frame.args) || typeof frame.method !== 'string') throw failure('SUPERVISOR_PROTOCOL_INVALID');
  if (policy.preserveOperationId === true) return frame;
  const operation = value => scopedOperationId(applicationId, bindingId, value ?? randomUUID());
  const args = [...frame.args];
  if (frame.method === 'command') args[2] = { ...args[2], operationId: operation(args[2]?.operationId) };
  else if (frame.method === 'submit') args[0] = { ...args[0], operationId: operation(args[0]?.operationId) };
  else if (Number.isSafeInteger(OWNER_OPERATION_OPTIONS[frame.method])) {
    if (['outbox.send', 'outbox.sendToGroup', 'authority.endorse', 'authority.join'].includes(frame.method) && typeof args[0]?.operationId !== 'string') throw failure('OPERATION_ID_REQUIRED');
    const index = OWNER_OPERATION_OPTIONS[frame.method];
    args[index] = { ...args[index], operationId: operation(args[index]?.operationId) };
  }
  else if (frame.method === 'outbox.retry') args[0] = operation(args[0]);
  else if (frame.method.startsWith('operation.')) {
    if (typeof args[0] !== 'string') throw failure('OPERATION_ID_INVALID');
    if (/^[a-f0-9]{64}$/u.test(args[0])) {
      const retained = await ownerSession.operations.get(args[0]);
      if (!retained || operation(retained.operationId) !== retained.operationId) throw failure('OPERATION_BINDING_MISMATCH');
    } else args[0] = operation(args[0]);
  }
  // Default: an operationId any other method is given is scoped the same way.
  else for (const [index, arg] of args.entries())
    if (arg && typeof arg === 'object' && !Array.isArray(arg) && Object.hasOwn(arg, 'operationId') && typeof arg.operationId === 'string')
      args[index] = { ...arg, operationId: operation(arg.operationId) };
  return { ...frame, args };
}

/** One process owns the signer; independently authenticated clients only attach.
 * openOwner runs AFTER the exclusive profile fence has been acquired.
 * Supports Unix sockets (Linux/macOS), Windows named pipes, and loopback TCP fallback. */
export async function createNativeSessionSupervisor(options = {}) {
  if (typeof options.openOwner !== 'function') throw failure('SUPERVISOR_OWNER_FACTORY_REQUIRED');
  return supervise(options, false);
}

/** One local attach socket for every page an agent workspace owns. Clients name a
 * page in their handshake; each page keeps its own owner, device store and profile. */
export async function createNativeWorkspaceSupervisor({ directory, workspaceId, ...options } = {}) {
  return supervise({ ...options, directory, profileId: workspaceId }, true);
}

async function supervise({ directory: path, profileId, openOwner, bindings = [], maxClients = 32,
  maxClientsPerBinding = 4, maxBindings = 32, handshakeTimeoutMs = 3000, preferredTransport = 'auto', signal } = {}, multi) {
  signal?.throwIfAborted(); identity(profileId);
  maxClients = bounded(maxClients, 32, 128); maxBindings = bounded(maxBindings, 32, 128);
  maxClientsPerBinding = bounded(maxClientsPerBinding, 4, 8);
  handshakeTimeoutMs = bounded(handshakeTimeoutMs, 3000, 30000);
  const root = await directory(path, true), fence = await ownerFence(root);
  const clients = new Set();
  let closeWhenIdle = false;
  const entries = new Map(), admissions = new Set();
  let listener, records = new Map(), stopped = false, closing, changes = Promise.resolve();
  const terminateClient = client => { client.detach?.(); client.detach = undefined; client.socket.destroy(); };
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
  const persist = next => writePrivateJsonAtomic(root, 'bindings.json', { version: 1, profileId, bindings: [...next.values()] });
  const mutate = work => {
    const pending = changes.then(async () => {
      if (stopped) throw failure('OWNER_UNREACHABLE');
      const next = new Map([...records].map(([id, row]) => [id, structuredClone(row)]));
      const result = work(next); await persist(next); records = next;
      for (const client of clients) {
        const row = client.bindingId && records.get(client.bindingId);
        if (client.bindingId && (!row?.active || row.revision !== client.revision)) terminateClient(client);
      }
      return result;
    });
    changes = pending.catch(() => {}); return pending;
  };
  try {
    const retained = await retainedJSON(root, 'bindings.json');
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
    const admit = async (key, owner, aborted) => {
      if (!owner?.session || typeof owner.attach !== 'function' || typeof owner.close !== 'function') throw failure('SUPERVISOR_OWNER_INVALID');
      owner.session.signal?.throwIfAborted();
      const profile = { version: 1, profileId: multi ? key : profileId, applicationId: owner.session.applicationId, publicKey: owner.session.identity.publicKey };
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
    const removeEntry = async key => {
      const entry = entries.get(key);
      if (!entry) return false;
      entries.delete(key);
      entry.owner.session?.signal?.removeEventListener('abort', entry.aborted);
      for (const client of clients) if (client.entry === entry) terminateClient(client);
      await entry.owner.close();
      return true;
    };
    if (!multi) {
      const owner = await openOwner({ signal, profileId });
      try { await admit(null, owner, abort); }
      catch (error) { try { await owner?.close?.(); } catch {} throw error; }
    }
    const onConnection = socket => {
      if (stopped || clients.size >= maxClients) { socket.destroy(); return; }
      const client = { socket, bindingId: null, revision: null, detach: undefined, endpoint: undefined, pendingFrames: 0, failed: false, stagedAssets: new Map(), stagedBytes: 0, controlRequests: 0 };
      clients.add(client);
      const timer = setTimeout(() => terminateClient(client), handshakeTimeoutMs);
      const controlAllowed = binding => binding.policy.capabilities?.includes('publish');
      const discardStage = stageId => {
        const stage = client.stagedAssets.get(stageId);
        if (stage) { client.stagedBytes -= stage.bytes; client.stagedAssets.delete(stageId); }
        return stage;
      };
      const handleControl = async (frame, binding) => {
        const sendReply = reply => {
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
          const { owner, profile } = client.entry;
          const control = owner.control;
          const { method, args = [] } = frame;
          if (!control || (method !== 'evaluateDerivation' && typeof control.publish !== 'function'))
            throw failure('CONTROL_PARTICIPANT_UNAVAILABLE', 'This running owner did not expose a control participant for attached publishing.');
          const operation = value => binding.policy.preserveOperationId === true ? value :
            scopedOperationId(profile.applicationId, binding.id, value, true);
          const checkedPublication = async publication => {
            let operationId;
            if (typeof publication?.record === 'string') {
              try {
                const { core } = await verifySignedOperation(decodeSignedOperation(authorityRecordBytes(publication, 512 * 1024)));
                operationId = core.operationId;
              } catch {
                throw failure('OPERATION_BINDING_MISMATCH');
              }
            } else {
              operationId = publication?.payload?.operationId;
            }
            if (operation(operationId) !== operationId) throw failure('OPERATION_BINDING_MISMATCH');
            return publication;
          };
          let value;
          if (method === 'definition') value = await control.definition();
          else if (method === 'publication') value = await control.publication();
          else if (method === 'publicationOperation') value = typeof control.publicationOperation === 'function' ? await control.publicationOperation(operation(args[0])) : (() => { throw failure('publication_inspection_unsupported', 'The installed Chronolog package cannot inspect retained publication receipts.'); })();
          else if (method === 'evaluateDerivation') {
            const target = args[0];
            if (!(typeof target === 'string' && target.length <= 256) && !(target && typeof target === 'object' && !Array.isArray(target) && serialize(target).length <= 65_536)) throw failure('SUPERVISOR_PROTOCOL_INVALID');
            if (typeof control.evaluateDerivation !== 'function') throw failure('SUPERVISOR_CONTROL_METHOD_UNKNOWN', 'This owner has no derivation builders. Start the page with the current tendril agent run.');
            value = await control.evaluateDerivation(target);
          } else if (method === 'preparePublication') value = await control.preparePublication({ ...args[0], operationId: operation(args[0]?.operationId) });
          else if (method === 'publish') {
            const publication = await checkedPublication(args[0]), assets = args[1];
            if (!Array.isArray(assets) || assets.length > MAX_PUBLICATION_FILES ||
                assets.some(asset => !publicationAsset(asset?.hash, asset?.bytes)))
              throw failure('SUPERVISOR_PROTOCOL_INVALID');
            value = await control.publish(publication, assets);
            void retainPublicationBlobs(owner.session, assets).catch(() => {});
          } else if (method === 'publishStage') {
            const [stageId, hash, slice, done] = args;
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
        } catch (error) {
          if (frame.method === 'publishStage' || frame.method === 'publishCommit') discardStage(frame.args[0]);
          sendReply({ error: {
            name: error?.name ?? 'Error', message: error?.message ?? String(error),
            code: error?.code, status: error?.status, outcome: error?.outcome, phase: error?.phase, receipt: error?.receipt,
            operationId: error?.operationId, publicationId: error?.publicationId,
            transportCauses: transportCauseSummary(error),
          } });
        } finally { --client.controlRequests; }
      };
      const transport = frames(socket, frame => {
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
          const entry = entries.get(multi ? frame.page : null);
          if (!entry) throw failure('SUPERVISOR_PAGE_UNAVAILABLE', 'The agent program is not running this page.');
          client.entry = entry;
          client.bindingId = binding.id; client.revision = binding.revision; clearTimeout(timer);
          const hello = frame.hello;
          if (!hello || hello.protocol !== OWNER_PROTOCOL || hello.kind !== 'request' || hello.method !== 'hello' || !Array.isArray(hello.args) || hello.args[0]?.applicationId !== entry.profile.applicationId) throw failure('SUPERVISOR_PROTOCOL_INVALID');
          const endpoint = Object.assign(new EventTarget(), { postMessage(value) {
            if (!client.failed) try { transport.send({ type: 'frame', value }); } catch { terminateClient(client); }
          } });
          client.endpoint = endpoint;
          // Host-derived binding identity is independent of caller-asserted view context.
          const applicationPolicy = { ...binding.policy,
            ...(binding.policy.capabilities ? { capabilities: binding.policy.capabilities.filter(value => value !== 'publish') } : {}) };
          client.detach = entry.owner.attach(endpoint, { ...applicationPolicy, identity: {
            ...binding.policy.identity, deviceProfileId: entry.profile.profileId, agentBindingId: binding.id,
          } });
          endpoint.dispatchEvent(new MessageEvent('message', { data: hello }));
        } else {
          const current = records.get(client.bindingId);
          if (!current?.active || current.revision !== client.revision) throw failure('SUPERVISOR_BINDING_REVOKED');
          if (frame.type === 'control') {
            if (!Number.isSafeInteger(frame.id) || frame.id < 1 || typeof frame.method !== 'string' || !Array.isArray(frame.args)) throw failure('SUPERVISOR_PROTOCOL_INVALID');
            void handleControl(frame, current); return;
          }
          if (frame.type !== 'frame') throw failure('SUPERVISOR_PROTOCOL_INVALID');
          if (client.pendingFrames >= 64) throw failure('SUPERVISOR_REQUEST_LIMIT');
          client.pendingFrames++;
          void scopedOperations(frame.value, client.entry.profile.applicationId, current.id, client.entry.owner.session, current.policy).then(scoped => {
            const latest = records.get(client.bindingId);
            if (!client.failed && latest?.active && latest.revision === client.revision) client.endpoint.dispatchEvent(new MessageEvent('message', { data: scoped }));
          }, error => {
            const value = frame.value;
            if (Number.isSafeInteger(value?.id) && value.id > 0) transport.send({ type: 'frame', value: { protocol: OWNER_PROTOCOL, attachment: value.attachment, kind: 'response', id: value.id, error: error.code ?? 'SUPERVISOR_PROTOCOL_INVALID' } });
            else terminateClient(client);
          }).catch(() => terminateClient(client)).finally(() => { client.pendingFrames--; });
        }
      }, error => {
        client.failed = true; clearTimeout(timer); client.detach?.(); client.detach = undefined;
        return { type: 'error', code: error.code ?? 'SUPERVISOR_PROTOCOL_INVALID' };
      });
      socket.on('close', () => { clearTimeout(timer); transport.close(); client.stagedAssets.clear(); client.stagedBytes = 0; client.detach?.(); clients.delete(client); if (closeWhenIdle && clients.size === 0) void close(); });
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
      async createBinding({ id = randomUUID(), policy = {} } = {}) {
        identity(id); const token = createNativeAttachmentKey(), approved = checkedPolicy(policy);
        await mutate(next => {
          if (next.has(id)) throw failure('SUPERVISOR_BINDING_EXISTS');
          if (next.size >= maxBindings) throw failure('SUPERVISOR_BINDING_LIMIT');
          next.set(id, { id, hash: digest(token), active: true, revision: 1, policy: approved });
        });
        return { id, token, revision: 1 };
      },
      async rotateBinding(id, token = createNativeAttachmentKey()) {
        identity(id); if (!KEY.test(token)) throw failure('SUPERVISOR_CREDENTIAL_INVALID');
        const revision = await mutate(next => {
          const row = next.get(id); if (!row?.active) throw failure('SUPERVISOR_BINDING_REVOKED');
          row.hash = digest(token); return ++row.revision;
        });
        return { id, token, revision };
      },
      revokeBinding: id => mutate(next => { const row = next.get(identity(id)); if (!row) throw failure('SUPERVISOR_BINDING_UNKNOWN'); row.active = false; row.revision++; }),
    };
    if (!multi) {
      const { owner, profile } = entries.get(null);
      return Object.assign(shared, { profile, ownerInstanceId: owner.ownerInstanceId, endpoints: () => owner.endpoints() });
    }
    return Object.assign(shared, {
      workspaceId: profileId,
      /** Admit an opened page owner. The supervisor closes it on removePage or close. */
      async addPage(pageId, owner) {
        identity(pageId);
        if (stopped) throw failure('OWNER_UNREACHABLE');
        if (entries.has(pageId) || admissions.has(pageId)) throw failure('SUPERVISOR_PAGE_EXISTS');
        admissions.add(pageId);
        try {
          const entry = await admit(pageId, owner, () => { void removeEntry(pageId).catch(() => {}); });
          return entry.profile;
        } finally { admissions.delete(pageId); }
      },
      removePage: pageId => removeEntry(identity(pageId)),
      pages: () => [...entries.values()].map(entry => ({ page: entry.key, profile: entry.profile, ownerInstanceId: entry.owner.ownerInstanceId })),
      endpoints: pageId => entries.get(identity(pageId))?.owner.endpoints() ?? [],
    });
  } catch (error) { await close(); throw error; }
}

/** Compose the public connectApplicationOwner facade with the cross-platform local IPC endpoint.
 * No signing store is opened and close/detach never shuts down the supervisor. */
export async function attachNativeSession({ directory: path, token, connect, applicationId,
  page, context, preserveOperationId = false, timeoutMs = 5000, signal } = {}) {
  if (!KEY.test(token)) throw failure('SUPERVISOR_CREDENTIAL_INVALID');
  if (typeof connect !== 'function') throw failure('SUPERVISOR_CONNECT_REQUIRED', 'Supply connectApplicationOwner from the public Chronolog browser facade.');
  signal?.throwIfAborted();
  const { socket, descriptor } = await connectLocalIpc(path), lifetime = new AbortController();
  let endpoint, session, attachmentId, helloTimer, attached = false, closed = false, controlSeq = 0;
  const controlWaiters = new Map();
  const end = cause => {
    if (closed) return; closed = true;
    const reason = cause ?? failure('OWNER_UNREACHABLE');
    lifetime.abort(reason);
    for (const waiter of controlWaiters.values()) { clearTimeout(waiter.timer); waiter.reject(reason); }
    controlWaiters.clear();
    try { endpoint?.dispatchEvent(new MessageEvent('message', { data: { protocol: OWNER_PROTOCOL, attachment: attachmentId, kind: 'notice', topic: 'closed', value: reason?.code ?? 'OWNER_UNREACHABLE' } })); } catch {}
    socket.destroy();
    if (session && !session.signal.aborted) void session.detach().catch(() => {});
  };
  const transport = frames(socket, frame => {
    if (frame?.type === 'error') { end(failure(frame.code)); return; }
    if (frame?.type === 'control-reply') {
      const waiter = controlWaiters.get(frame.id);
      if (!waiter) return;
      controlWaiters.delete(frame.id); clearTimeout(waiter.timer);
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
    publicationOperation: operationId => callControl('publicationOperation', [operationId]),
    preparePublication: input => callControl('preparePublication', [input]),
    // Re-derive a build with the agent program's pinned builders (the functions that run a derivation cannot cross this connection).
    evaluateDerivation: target => callControl('evaluateDerivation', [target], DERIVATION_TIMEOUT_MS),
    async publish(publication, assets) {
      if (!Array.isArray(assets) || assets.length > MAX_PUBLICATION_FILES ||
          assets.some(asset => !publicationAsset(asset?.hash, asset?.bytes))) throw failure('SUPERVISOR_PROTOCOL_INVALID');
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
  const abort = () => end(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { end(failure('OWNER_UNREACHABLE')); reject(failure('OWNER_UNREACHABLE')); }, timeoutMs);
      socket.once('connect', () => { clearTimeout(timer); resolve(); });
      socket.once('error', error => { clearTimeout(timer); reject(error); });
      socket.once('close', () => { clearTimeout(timer); reject(failure('OWNER_UNREACHABLE')); });
    });
    endpoint = Object.assign(new EventTarget(), {
      postMessage(frame) {
        if (closed) throw failure('OWNER_UNREACHABLE');
        if (!attached) {
          if (frame?.protocol !== OWNER_PROTOCOL || frame.kind !== 'request' || frame.method !== 'hello' || frame.args?.[0]?.applicationId !== applicationId) throw failure('SUPERVISOR_PROTOCOL_INVALID');
          attached = true; attachmentId = frame.attachment;
          transport.send({ type: 'attach', protocol: PROTOCOL, token, hello: frame,
            ...(page === undefined ? {} : { page }),
            ...(descriptor.token ? { loopbackToken: descriptor.token } : {}) });
        } else transport.send({ type: 'frame', value: frame });
      },
    });
    helloTimer = setTimeout(() => end(failure('OWNER_UNREACHABLE')), timeoutMs);
    session = await connect(endpoint, { applicationId, ...(context === undefined ? {} : { context }) });
    clearTimeout(helloTimer); helloTimer = undefined;
    const bindingId = session.endpoint?.identity?.agentBindingId;
    if (session.applicationId !== applicationId || typeof bindingId !== 'string' || !bindingId)
      throw failure('SUPERVISOR_BINDING_REQUIRED', 'The authenticated attachment must identify its approved operation namespace.');
    Object.defineProperty(session, 'scopeOperationId', {
      value: Object.freeze(value => preserveOperationId ? value : scopedOperationId(applicationId, bindingId, value)),
      writable: false, configurable: false,
    });
    const detach = async () => {
      try { await session.detach(); } finally { signal?.removeEventListener('abort', abort); transport.close(); socket.end(); }
    };
    session.signal.addEventListener('abort', () => { signal?.removeEventListener('abort', abort); transport.close(); socket.end(); }, { once: true });
    return { session, control, mode: 'attach', transport: descriptor.transport, detach };
  } catch (error) { clearTimeout(helloTimer); signal?.removeEventListener('abort', abort); end(error); throw lifetime.signal.reason ?? error; }
}

const TRUSTED_LOCAL_BINDING_FILE = 'local-caller.json';
const sleep = (ms, signal) => new Promise((resolvePromise, reject) => {
  const timer = setTimeout(resolvePromise, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

/**
 * Automatic connect-or-start (W2):
 * - `bounded: true`: direct in-process execution under the exclusive SQLite owner fence with ZERO sockets/pipes.
 * - Default shared mode: attaches automatically to an active local instance or starts one with
 *   a trusted-local binding (preserving operationId verbatim), resolving concurrent startup races
 *   with bounded jitter backoff (50ms -> 500ms, max 5s). Never silently mints a new device identity.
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
} = {}) {
  signal?.throwIfAborted();
  const root = await ensurePrivateDirectory(path, true);
  if (boundedMode) {
    const fence = await ownerFence(root);
    let owner;
    try {
      owner = await openOwner({ signal, profileId });
      if (!owner?.session) throw failure('SUPERVISOR_OWNER_INVALID');
      signal?.throwIfAborted();
      let closing;
      const close = () => closing ??= (async () => {
        try { await owner.close(); } finally { fence.close(); }
      })();
      return { session: owner.session, mode: 'bounded', owner, close, detach: close };
    } catch (error) {
      try { await owner?.close(); } catch {}
      fence.close();
      throw error;
    }
  }

  // Ensure a stable private trusted-local binding credential for automatic local attachment.
  let localBinding = await readPrivateJson(root, TRUSTED_LOCAL_BINDING_FILE);
  if (!localBinding || !KEY.test(localBinding.token)) {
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
      if (error.code !== 'EEXIST') throw error;
      localBinding = await readPrivateJson(root, TRUSTED_LOCAL_BINDING_FILE);
    }
  }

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
      if (!['ENOENT', 'ECONNREFUSED', 'OWNER_UNREACHABLE'].includes(attachError?.code)) throw attachError;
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
      if (startError?.code !== 'OWNER_BUSY' || Date.now() >= deadline) throw startError;
      const jitter = Math.floor(Math.random() * 40);
      await sleep(Math.min(500, delayMs) + jitter, signal);
      delayMs = Math.min(500, delayMs * 2);
      // Re-read winning caller's local-caller.json if another concurrent process wrote it first.
      const refreshed = await readPrivateJson(root, TRUSTED_LOCAL_BINDING_FILE).catch(() => null);
      if (refreshed && KEY.test(refreshed.token)) localBinding = refreshed;
    }
  }
}

/** Provider effect receipts are durable independently of recoverable application history.
 * A transaction never awaits network work, and retained uncertainty never causes replay. */
export async function createSqliteEffectJournal({ path, applicationId, providerId, maxRecords = 10_000, maxRecordBytes = 131_072 } = {}) {
  identifier(applicationId); identifier(providerId);
  maxRecords = bounded(maxRecords, 10_000, 1_000_000); maxRecordBytes = bounded(maxRecordBytes, 131_072, 1_048_576);
  const filename = resolve(path), root = dirname(filename);
  await mkdir(root, { recursive: true, mode: 0o700 }); await privatePath(root, 'directory', 0o700);
  try { const file = await open(filename, 'wx', 0o600); await file.close(); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  await privatePath(filename, 'file', 0o600);
  const { DatabaseSync } = await import('node:sqlite');
  const database = new DatabaseSync(filename), scope = canonicalJson({ applicationId, providerId, version: 1 });
  let closed = false;
  const held = () => { if (closed) throw failure('EFFECT_JOURNAL_CLOSED'); };
  const atomic = update => {
    held(); let begun = false;
    try {
      database.exec('BEGIN IMMEDIATE'); begun = true;
      const result = update(); database.exec('COMMIT'); return result;
    } catch (error) {
      if (begun) database.exec('ROLLBACK');
      if (/database is (?:locked|busy)/iu.test(error.message)) throw failure('EFFECT_JOURNAL_BUSY', 'Retry journal admission using the same effect identity.');
      throw error;
    }
  };
  const idempotencyKey = effectId => 'effect_' + digest(scope + ':' + identifier(effectId));
  try {
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    if (tables.some(row => !['effect_journal', 'effects'].includes(row.name))) throw failure('EFFECT_JOURNAL_SEPARATE_STORE_REQUIRED');
    database.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF');
    atomic(() => {
      database.exec('CREATE TABLE IF NOT EXISTS effect_journal(singleton INTEGER PRIMARY KEY CHECK(singleton=1),scope TEXT NOT NULL); CREATE TABLE IF NOT EXISTS effects(id TEXT PRIMARY KEY,record TEXT NOT NULL,revision INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)');
      const retained = database.prepare('SELECT scope FROM effect_journal WHERE singleton=1').get();
      if (retained && retained.scope !== scope) throw failure('EFFECT_JOURNAL_SCOPE_CHANGED');
      if (!retained) database.prepare('INSERT INTO effect_journal(singleton,scope) VALUES(1,?)').run(scope);
    });
    const parent = await open(root, 'r');
    try { await parent.sync(); } finally { await parent.close(); }
    return Object.freeze({
      applicationId, providerId, idempotencyKey,
      async transact(effectId, update) {
        identifier(effectId); if (typeof update !== 'function') throw failure('EFFECT_JOURNAL_UPDATE_REQUIRED');
        return atomic(() => {
          const retained = database.prepare('SELECT record FROM effects WHERE id=?').get(effectId);
          const previous = retained ? JSON.parse(retained.record) : undefined;
          const result = update(previous === undefined ? undefined : structuredClone(previous));
          if (result?.then) throw failure('EFFECT_JOURNAL_ASYNC_UPDATE', 'Finish provider I/O outside the journal transaction.');
          if (!result || typeof result !== 'object' || !result.record || result.record.effectId !== effectId ||
              !['dispatching', 'outcomeUnknown', 'completed'].includes(result.record.status)) throw failure('EFFECT_JOURNAL_RECORD_INVALID');
          const record = { ...result.record, idempotencyKey: idempotencyKey(effectId) };
          if (result.record.idempotencyKey !== undefined && result.record.idempotencyKey !== record.idempotencyKey)
            throw failure('EFFECT_ID_CONFLICT');
          if (previous && (previous.payload !== record.payload || canonicalJson(previous.fence) !== canonicalJson(record.fence)))
            throw failure('EFFECT_ID_CONFLICT');
          if (previous?.status === 'completed' && (record.status !== 'completed' || canonicalJson(previous.receipt) !== canonicalJson(record.receipt)))
            throw failure('EFFECT_RECEIPT_CONFLICT');
          const encoded = canonicalJson(record, maxRecordBytes), now = Date.now();
          if (!retained && Number(database.prepare('SELECT COUNT(*) AS count FROM effects').get().count) >= maxRecords)
            throw failure('EFFECT_JOURNAL_FULL', 'Retained effect identities cannot be silently evicted or dispatched again.');
          database.prepare('INSERT INTO effects(id,record,revision,created_at,updated_at) VALUES(?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record,revision=effects.revision+1,updated_at=excluded.updated_at')
            .run(effectId, encoded, now, now);
          return structuredClone(result.value);
        });
      },
      async inspect(effectId) {
        held(); const row = database.prepare('SELECT record,revision,created_at,updated_at FROM effects WHERE id=?').get(identifier(effectId));
        return row ? { ...JSON.parse(row.record), journalRevision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at } : null;
      },
      async list({ after = '', limit = 100, status } = {}) {
        held(); limit = bounded(limit, 100, 1000);
        if (typeof after !== 'string' || after.length > 200 || status !== undefined && !['dispatching', 'outcomeUnknown', 'completed'].includes(status)) throw failure('EFFECT_JOURNAL_CURSOR_INVALID');
        const rows = database.prepare('SELECT id,record FROM effects WHERE id>? ORDER BY id LIMIT ?').all(after, limit + 1);
        const page = rows.slice(0, limit);
        return { records: page.map(row => JSON.parse(row.record)).filter(record => status === undefined || record.status === status),
          next: page.at(-1)?.id ?? after, hasMore: rows.length > limit };
      },
      async close() { if (!closed) { closed = true; database.close(); } },
    });
  } catch (error) { database.close(); throw error; }
}
