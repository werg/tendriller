// Chronolog v2 page genesis and host-attested device admission.
// The creator (a browser or native agent) creates the v2 LogGenesis and epoch 0 key;
// every later device or agent proves its key to the host, receives a host-signed
// Ed25519 attestation (`signHostAttestationV2`), and an online administrator admits it
// atomically via `session.admitMember(...)` (which updates `$permissions` AND seals
// HPKE lockboxes into `$keys` in one public-control operation).
import {
  bytesToHex, createLogGenesis, decodeLogGenesis, decodeRecord,
  decodeSignedOperation, encodeRecord, genesisLogId, hexToBytes, operationIdDigest, signRecord,
  verifyHostAttestationV2, verifyRecord, verifySignedOperation,
} from '@chronolog/peer-session';
import { authorityRecord, authorityRecordBytes } from '../contract/authority.mjs';
import { createHostRevisionTracker } from '../contract/discovery-watch.mjs';

function decodeCasLinks(encoded) {
  const decoded = decodeRecord(encoded);
  if (!Array.isArray(decoded) || decoded.length !== 2 || !Array.isArray(decoded[1])) return [];
  const links = [];
  for (const item of decoded[1]) {
    if (item instanceof Uint8Array && item.length === 32) links.push(bytesToHex(item));
  }
  return links;
}

const GENESIS = applicationId => `tendriller/admission/genesis/${applicationId}`;
const INVITE = applicationId => `tendriller/admission/invite/${applicationId}`;
const ENROLLMENT_REQUEST_DOMAIN = 'chronolog/enrollment-request/v2';
const HEX = /^[0-9a-f]{64}$/u;
const failure = (code, message = code, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const decode = value => decodeRecord(authorityRecordBytes(value));
const record = value => authorityRecord(encodeRecord(value));
const codeOf = error => String(error?.code ?? error?.message ?? 'ADMISSION_FAILED');
const randomHex = bytes => bytesToHex(crypto.getRandomValues(new Uint8Array(bytes)));
const sha256Hex = async bytes => bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
const conflict = error => error?.status === 409 || /CONFLICT|initialized/iu.test(codeOf(error));

export const DEFAULT_OWNER_GRANT = Object.freeze({ reader: true, writer: true, administrator: true });
const ROLE_GRANTS = Object.freeze({
  reader: { reader: true, writer: false, administrator: false },
  writer: { reader: true, writer: true, administrator: false },
  admin: DEFAULT_OWNER_GRANT,
});

function policyGrant(input) {
  const value = typeof input === 'string' ? ROLE_GRANTS[input] : input;
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3 ||
      !['reader', 'writer', 'administrator'].every(key => typeof value[key] === 'boolean') ||
      !value.reader && (value.writer || value.administrator)) {
    throw failure('ADMISSION_GRANT_INVALID', 'The owner-device grant is reader, writer or admin (or exactly {reader,writer,administrator} booleans).');
  }
  return { reader: value.reader, writer: value.writer, administrator: value.administrator };
}

function buildAuthorityTopic(authority, identity, wrapKey) {
  if (!authority || authority.mode === 'attested') return null;
  if (authority.mode === 'multisig') {
    const rawSigners = Array.isArray(authority.signers) ? authority.signers : [];
    const signers = [...new Set([identity.publicKey, ...rawSigners])];
    for (const s of signers) {
      if (!HEX.test(s ?? '')) throw failure('AUTHORITY_SIGNER_INVALID', `Invalid multisig signer key: ${s}`);
    }
    const threshold = authority.threshold ?? Math.min(2, signers.length);
    if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > signers.length) {
      throw failure('AUTHORITY_THRESHOLD_INVALID', `Multisig threshold must be between 1 and ${signers.length}.`);
    }
    return {
      topic: {
        module: 'chronolog/admission',
        export: 'multisigAdmission',
        initialState: {
          signers,
          threshold,
          members: {
            [identity.publicKey]: {
              wrapKey,
              reader: true,
              writer: true,
              publisher: true,
              finalizer: true,
            },
          },
          proposals: {},
        },
      },
      privateLogDefault: true,
    };
  }
  if (authority.mode === 'open') {
    return {
      topic: {
        module: 'chronolog/admission',
        export: 'openAdmission',
        initialState: {
          admins: [identity.publicKey],
          members: [],
          openRead: authority.openRead !== false,
          openWrite: authority.openWrite !== false,
          admission: null,
        },
      },
      privateLogDefault: false,
    };
  }
  throw failure('AUTHORITY_MODE_INVALID', 'Choose authority mode attested, multisig, or open.');
}

/**
 * Create a Chronolog v2 LogGenesis for a Tendriller page.
 * By default pins the host attestation key, owner admission accounts, and default owner-device
 * grant inside `$permissions.admission`. Pass `authority: { mode: 'multisig' | 'open', ... }`,
 * `admission: null`, or a custom `topics.$permissions` reducer to opt out of host-attested
 * admission completely.
 */
export async function createPageGenesis({
  identity, wrapKey, pqWrapKey, hostKey, accounts = [], mode = 'attested', ownerGrant = DEFAULT_OWNER_GRANT,
  subject = 'device', authority = undefined, admission = undefined, privateLog = undefined,
  imports, privateImports, packages, bundle, enableMounts, builders, topics, admissionSchedule, seals, keysPolicy, frozenReducers, salt,
}) {
  if (!HEX.test(identity?.publicKey ?? '') || !HEX.test(wrapKey ?? '')) {
    throw failure('GENESIS_INPUT_INVALID');
  }
  const builtAuthority = buildAuthorityTopic(authority, identity, wrapKey);
  const resolvedTopics = builtAuthority && !(topics && Object.hasOwn(topics, '$admission'))
    ? { ...(topics ?? {}), $admission: builtAuthority.topic }
    : topics;
  const resolvedPrivateLog = privateLog ?? builtAuthority?.privateLogDefault ?? true;
  const customPerms = Boolean(resolvedTopics && Object.hasOwn(resolvedTopics, '$admission'));
  const hostAttested = admission !== null && !customPerms;
  if (hostAttested && !HEX.test(hostKey ?? '')) {
    throw failure('GENESIS_INPUT_INVALID');
  }
  const grant = hostAttested ? policyGrant(ownerGrant) : null;
  const created = await createLogGenesis({
    creator: {
      publicKey: identity.publicKey,
      wrapKey,
      ...(pqWrapKey ? { pqWrapKey } : {}),
      ...(subject ? { subject } : {}),
      reader: true,
      writer: true,
      administrator: true,
      publisher: true,
      finalizer: true,
    },
    privateLog: resolvedPrivateLog,
    ...(hostAttested
      ? { admission: { hostKey, mode, accounts: [...accounts], grant, invites: [] } }
      : {}),
    ...(imports === undefined ? {} : { imports }),
    ...(privateImports === undefined ? {} : { privateImports }),
    ...(packages === undefined ? {} : { packages }),
    ...(bundle === undefined ? {} : { bundle }),
    ...(enableMounts === undefined ? {} : { enableMounts }),
    ...(builders === undefined ? {} : { builders }),
    ...(resolvedTopics === undefined ? {} : { topics: resolvedTopics }),
    ...(admissionSchedule === undefined ? {} : { admissionSchedule }),
    ...(seals === undefined ? {} : { seals }),
    ...(keysPolicy === undefined ? {} : { keysPolicy }),
    ...(frozenReducers === undefined ? {} : { frozenReducers }),
    ...(salt === undefined ? {} : { salt }),
  });
  return {
    logId: created.logId,
    genesis: created.genesis,
    genesisBytes: created.genesisBytes,
    casNodes: created.casNodes,
    epoch0Key: created.epoch0Key,
  };
}

/**
 * Open or initialize a page's Chronolog v2 genesis on the host.
 * Retains the generated genesis and epoch 0 key locally BEFORE posting to the host so
 * retries after an uncertain network reply resend the exact same bytes.
 */
export async function openPageGenesis({
  store, identity, wrapKey, pqWrapKey, peers, applicationId, create = true, subject = 'device', ownerGrant, authority, imports, topics, privateLog, admissionSchedule, seals, keysPolicy, signal,
}) {
  const readCachedIntent = async (...keys) => {
    for (const k of keys) {
      if (!k) continue;
      const raw = await store?.get(GENESIS(k));
      if (raw) {
        const parsed = decodeRecord(raw);
        if (parsed?.genesisBytes instanceof Uint8Array) return parsed;
      }
    }
    return null;
  };

  // Local-first reopen: if this device already verified and cached an initialized genesis
  // for this application, open locally IMMEDIATELY without blocking on host network RTT.
  // Background participation / admission sync will catch up control ops asynchronously.
  const cachedReady = await readCachedIntent(applicationId);
  if (cachedReady?.initialized === true && cachedReady.genesisBytes instanceof Uint8Array) {
    return {
      logId: cachedReady.logId,
      genesis: decodeLogGenesis(cachedReady.genesisBytes),
      genesisBytes: cachedReady.genesisBytes,
      casNodes: cachedReady.casNodes ?? [],
      publicOps: cachedReady.publicOps ?? [],
      epoch0Key: cachedReady.epoch0Key,
      created: false,
      fromCache: true,
    };
  }

  let metadata;
  try {
    metadata = await peers.application({ bootstrap: true, signal });
  } catch (error) {
    const cached = cachedReady ?? await readCachedIntent(applicationId, 'pending');
    if (cached) {
      return {
        logId: cached.logId,
        genesis: decodeLogGenesis(cached.genesisBytes),
        genesisBytes: cached.genesisBytes,
        casNodes: cached.casNodes ?? [],
        publicOps: cached.publicOps ?? [],
        epoch0Key: cached.epoch0Key,
        created: false,
        fromCache: true,
      };
    }
    throw error;
  }

  const sanitizeCas = (nodes = []) => nodes.map(n => ({
    hash: n.hash,
    bytes: n.bytes,
    ...(n.partition ? { partition: n.partition } : {}),
  }));

  const persistCached = async (logId, record) => {
    const clean = {
      initialized: Boolean(record.initialized),
      logId: record.logId,
      genesisBytes: record.genesisBytes,
      casNodes: sanitizeCas(record.casNodes),
      publicOps: record.publicOps ?? [],
      ...(record.epoch0Key instanceof Uint8Array ? { epoch0Key: record.epoch0Key } : {}),
    };
    const encoded = encodeRecord(clean);
    await store?.put(GENESIS(logId), encoded);
    if (applicationId && applicationId !== logId) {
      await store?.put(GENESIS(applicationId), encoded);
    }
  };

  if (metadata.genesis !== null) {
    const genesisBytes = authorityRecordBytes(metadata.genesis, 1024 * 1024);
    const genesis = decodeLogGenesis(genesisBytes);
    const logId = bytesToHex(genesisLogId(genesisBytes));
    // Single-RTT cold boot: prefer inlined control state from `application?bootstrap=1`, falling back to `syncControl`.
    const synced = metadata.control ?? await peers.syncControl({}, { signal });
    const casNodes = (synced.casNodes ?? []).map(n => ({ hash: n.hash, bytes: hexToBytes(n.bytes), partition: 'public' }));
    const publicOps = (synced.publicOps ?? []).map(r => authorityRecordBytes(r, 256 * 1024));
    const checkpoints = (synced.checkpoints ?? []).map(r => decodeRecord(authorityRecordBytes(r, 256 * 1024)));
    const controlRevision = typeof synced.revision === 'string' ? synced.revision : undefined;
    const intent = await readCachedIntent(logId, applicationId, 'pending');
    const epoch0Key = intent?.logId === logId ? intent.epoch0Key : undefined;
    await persistCached(logId, {
      initialized: true,
      logId,
      genesisBytes,
      casNodes,
      publicOps,
      ...(epoch0Key ? { epoch0Key } : {}),
    });
    return {
      logId,
      genesis,
      genesisBytes,
      casNodes,
      publicOps,
      checkpoints,
      ...(controlRevision ? { controlRevision } : {}),
      epoch0Key,
      created: false,
    };
  }

  if (!create) throw failure('PAGE_UNINITIALIZED', 'The page creator has not initialized its data yet.');
  const intentKey = GENESIS(applicationId ?? 'pending');
  let intent = await readCachedIntent(applicationId, 'pending');
  if (!intent) {
    intent = await createPageGenesis({
      identity,
      wrapKey: wrapKey.publicKey,
      ...(pqWrapKey ? { pqWrapKey } : {}),
      hostKey: metadata.hostAttestationKey,
      accounts: metadata.admissionAccounts,
      ownerGrant,
      subject,
      authority,
      imports,
      topics,
      privateLog,
      admissionSchedule,
      seals,
      keysPolicy,
    });
    await store?.put(intentKey, encodeRecord({
      initialized: false,
      logId: intent.logId,
      genesisBytes: intent.genesisBytes,
      casNodes: sanitizeCas(intent.casNodes),
      ...(intent.epoch0Key instanceof Uint8Array ? { epoch0Key: intent.epoch0Key } : {}),
    }));
  }
  try {
    metadata = await peers.initialize({
      genesis: authorityRecord(intent.genesisBytes),
      casNodes: intent.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    });
  } catch (error) {
    if (!conflict(error)) throw error;
    metadata = await peers.application({ signal });
  }
  const genesisBytes = authorityRecordBytes(metadata.genesis, 1024 * 1024);
  const genesis = decodeLogGenesis(genesisBytes);
  const logId = bytesToHex(genesisLogId(genesisBytes));
  const created = logId === intent.logId;
  if (!created) {
    const synced = await peers.syncControl({}, { signal }).catch(() => ({ casNodes: [], publicOps: [] }));
    const casNodes = (synced.casNodes ?? []).map(n => ({ hash: n.hash, bytes: hexToBytes(n.bytes), partition: 'public' }));
    const publicOps = (synced.publicOps ?? []).map(r => authorityRecordBytes(r, 256 * 1024));
    await persistCached(logId, { initialized: true, logId, genesisBytes, casNodes, publicOps });
    return { logId, genesis, genesisBytes, casNodes, publicOps, epoch0Key: undefined, created: false };
  }
  await persistCached(logId, {
    initialized: true,
    logId,
    genesisBytes,
    casNodes: intent.casNodes,
    publicOps: [],
    ...(intent.epoch0Key ? { epoch0Key: intent.epoch0Key } : {}),
  });
  return {
    logId,
    genesis,
    genesisBytes,
    casNodes: intent.casNodes,
    publicOps: [],
    epoch0Key: intent.epoch0Key,
    created: true,
    ...(metadata.seededVersion ? { seededVersion: metadata.seededVersion } : {}),
  };
}

/** Route owner extension calls by name across several extensions. */
export function composeOwnerExtensions(...extensions) {
  return Object.freeze({
    async call(name, args, context) {
      let last;
      for (const extension of extensions) {
        try { return await extension.call(name, args, context); }
        catch (error) { if (codeOf(error) !== 'EXTENSION_UNKNOWN') throw error; last = error; }
      }
      throw last ?? failure('EXTENSION_UNKNOWN');
    },
    subscribe(listener) {
      const stops = extensions.map(extension => extension.subscribe?.(listener) ?? (() => {}));
      return () => { for (const stop of stops) stop(); };
    },
  });
}

function attestedAccountAuthorized(admission, payload) {
  const accounts = admission?.accounts ?? [];
  if (!accounts.length) return false;
  if (accounts.includes(payload.accountId)) return true;
  if (payload.email && accounts.includes(`email:${payload.email.toLowerCase()}`)) return true;
  return false;
}

/**
 * Unified Chronolog v2 admission controller for one open session (browser device or native agent).
 * Syncs public-control ops (`$permissions`, `$keys`, `$finality`, `$publications`) with the
 * blind host, submits host-attested enrollment requests when not yet admitted, and lets
 * administrators admit/remove/rotate members atomically via `session.admitMember` / `session.removeMember`.
 */
export function createAdmission(session, {
  peers, wrapKey = session.device?.wrapKey, pqWrapKey = session.device?.pqWrapKey?.publicKey, store, subject = 'device', now = () => Date.now(),
  // `waitingIntervalMs` is the poll while no host push has been observed; once the
  // discovery watch delivers notifications (`notify`), a waiting device only polls
  // every `pushedWaitingIntervalMs` as a fallback for a silently dead socket.
  memberIntervalMs = 0, waitingIntervalMs = 3_000, pushedWaitingIntervalMs = 15_000, onEvent = () => {}, onEpochRotated = null,
  initialControlRevision = null,
} = {}) {
  const identity = session.device.identity;
  const applicationId = session.logId ?? session.applicationId;
  const listeners = new Set();
  const lifetime = new AbortController();
  let attestation = null, invite = null, inviteLoaded = false, timer, running, closed = false;
  let pendingScopes = new Set(), pushed = false, deferredNotification, adminReadCapable = false;
  const revisions = createHostRevisionTracker();
  let wasMember = session.isMember(identity.publicKey);
  let known = new Set((session.permissions().members ?? []).map(m => m.publicKey));
  let seenPending = new Set();
  let seenRejected = new Set();
  const creatorKey = session.genesis?.initialTopics?.$admission?.members?.[0]?.publicKey ?? null;
  const admittedMeta = new Map();
  const seenMetaOps = new Set();
  const uploadedControlOps = new Set();
  const uploadedControlCas = new Set();
  let notices = [], pending = [], lastError = null, lastReportedError = null;
  let state = snapshot();

  async function indexPublicOpsMeta(rawOps) {
    if (!Array.isArray(rawOps) || !rawOps.length) return false;
    const hostKey = session.permissions().admission?.hostKey;
    let updated = false;
    for (const raw of rawOps) {
      if (!(raw instanceof Uint8Array)) continue;
      let verified;
      try { verified = await verifySignedOperation(decodeSignedOperation(raw)); } catch { continue; }
      const opId = bytesToHex(verified.opId);
      if (seenMetaOps.has(opId)) continue;
      seenMetaOps.add(opId);
      const activation = Number(verified.core.authorTimestampMs);
      for (const upd of verified.core.updates ?? []) {
        if (upd?.topic !== '$admission' || upd?.input?.action !== 'setMember') continue;
        const att = upd.input.attestation;
        const payload = att?.payload;
        if (!payload || typeof payload.publicKey !== 'string') continue;
        if (hostKey) {
          try { if (!await verifyHostAttestationV2(att, hostKey)) continue; } catch { continue; }
        }
        admittedMeta.set(payload.publicKey, {
          ...(typeof payload.accountId === 'string' ? { accountId: payload.accountId } : {}),
          ...(typeof payload.email === 'string' ? { email: payload.email } : {}),
          via: payload.inviteId ? 'invite' : 'attested',
          ...(Number.isFinite(activation) && activation > 0 ? { activation } : {}),
        });
        updated = true;
      }
    }
    return updated;
  }

  function snapshot() {
    const perms = session.permissions();
    const keys = session.keysState();
    const admission = perms.admission ?? {};
    const authorityMode = perms.mode ?? 'attested';
    const rawMembers = Array.isArray(perms.members) ? perms.members : [];
    const members = rawMembers.map(m => {
      const meta = admittedMeta.get(m.publicKey);
      const isCreator = m.publicKey === creatorKey;
      return Object.freeze({
        ...m,
        ...(meta?.accountId ? { accountId: meta.accountId } : {}),
        ...(meta?.email ? { email: meta.email } : {}),
        ...(meta?.activation ? { activation: meta.activation } : {}),
        via: isCreator ? 'creator' : (meta?.via ?? 'attested'),
        label: m.label ?? (isCreator ? 'Page creator' : m.subject === 'agent' ? 'Agent' : 'Browser device'),
        subject: isCreator ? 'creator' : (m.subject ?? 'device'),
        self: m.publicKey === identity.publicKey,
      });
    });
    const me = members.find(m => m.publicKey === identity.publicKey) ?? null;
    const isPrivate = session.genesis.privateLog !== false;
    const openRead = Boolean(perms.openReaders);
    const openWrite = Boolean(perms.openWriters);
    const canRead = me !== null ? me.reader === true : session.isReader(identity.publicKey);
    const canWrite = me !== null ? (me.writer === true || me.administrator === true) : session.isWriter(identity.publicKey);
    const isAdmin = me !== null ? me.administrator === true : session.isAdministrator(identity.publicKey);
    const hasKey = !isPrivate || keys.currentEpoch < 0 || session.hasEpochKey(keys.currentEpoch);
    const phase = closed ? 'closed'
      : (!isPrivate && canRead) ? 'admitted'
      : me === null ? (wasMember ? 'removed' : admission.mode === 'strict' ? 'waiting-approval' : 'waiting-admission')
        : !hasKey ? 'waiting-keys' : 'admitted';
    const invites = (admission.invites ?? []).map(item => Object.freeze({
      ...item,
      redemptions: item.redemptions ?? 0,
      expired: now() >= item.expiresAt,
    }));
    const blockedAuthors = Object.freeze(Array.isArray(perms.blockedAuthors) ? [...perms.blockedAuthors] : []);
    return Object.freeze({
      phase,
      authorityMode,
      privateLog: isPrivate,
      openRead,
      openWrite,
      canRead,
      canWrite,
      blockedAuthors,
      publicKey: identity.publicKey,
      wrapKey: wrapKey.publicKey,
      subject,
      mode: admission.mode ?? 'attested',
      accounts: [...(admission.accounts ?? [])],
      ownerGrant: Object.freeze({ ...(admission.grant ?? DEFAULT_OWNER_GRANT) }),
      epoch: keys.currentEpoch,
      administrator: isAdmin,
      canAdmit: isAdmin && hasKey,
      members,
      pending: [...pending],
      invites,
      notices: [...notices],
      attestationExpiresAt: attestation?.payload.expiresAt ?? null,
      error: lastError,
    });
  }

  const emit = () => { state = snapshot(); for (const listener of listeners) { try { listener(state); } catch {} } };
  const notice = value => {
    const entry = Object.freeze({ id: randomHex(8), at: now(), ...value });
    notices = [...notices, entry].slice(-20);
    onEvent(entry);
  };

  async function loadInvite() {
    if (inviteLoaded) return;
    inviteLoaded = true;
    const saved = await store?.get(INVITE(applicationId));
    if (saved) invite = decodeRecord(saved);
  }

  const CAS_URI_RE = /^cas:sha256-([0-9a-f]{64})$/u;
  const HEX64_RE = /^[0-9a-f]{64}$/u;

  function filterReferencedPublicCas(facts) {
    const allNodes = facts.casNodes ?? [];
    if (!allNodes.length) return [];
    const byHash = new Map(allNodes.map(n => [n.hash, n]));
    const roots = new Set();
    const scan = (val, depth = 0) => {
      if (depth > 32 || val === null || val === undefined) return;
      if (typeof val === 'string') {
        const m = CAS_URI_RE.exec(val);
        if (m) { roots.add(m[1]); return; }
        if (HEX64_RE.test(val) && byHash.has(val)) roots.add(val);
        return;
      }
      if (Array.isArray(val)) { for (const item of val) scan(item, depth + 1); return; }
      if (typeof val === 'object') { for (const v of Object.values(val)) scan(v, depth + 1); }
    };
    scan(session.genesis);
    for (const raw of facts.publicOps ?? []) {
      try {
        const decoded = decodeSignedOperation(raw);
        scan(decoded?.core?.updates);
      } catch {}
    }
    if (typeof session.topic === 'function') {
      for (const name of ['$reducers', '$admission', '$seals', '$keys', '$publications', '$mounts', '$builders']) {
        try { scan(session.topic(name)); } catch {}
      }
    }
    const kept = [];
    const visited = new Set();
    const queue = [...roots];
    while (queue.length > 0) {
      const hash = queue.pop();
      if (visited.has(hash)) continue;
      const node = byHash.get(hash);
      if (!node) continue;
      visited.add(hash);
      kept.push(node);
      try {
        for (const link of decodeCasLinks(node.bytes)) {
          if (!visited.has(link) && byHash.has(link)) queue.push(link);
        }
      } catch {}
    }
    return kept;
  }

  async function syncWithHost() {
    const facts = await session.exportPublicControlFacts();
    await indexPublicOpsMeta(facts.publicOps);
    const filteredCas = filterReferencedPublicCas(facts);
    const knownOpIds = [];
    const outgoingOps = [];
    for (const raw of facts.publicOps) {
      try {
        const opId = bytesToHex(operationIdDigest(decodeSignedOperation(raw).coreBytes));
        knownOpIds.push(opId);
        if (!uploadedControlOps.has(opId)) outgoingOps.push({ opId, record: authorityRecord(raw) });
      } catch {}
    }
    const knownCasHashes = filteredCas.map(n => n.hash);
    const outgoingCas = filteredCas
      .filter(n => !uploadedControlCas.has(n.hash))
      .map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) }));
    const synced = await peers.syncControl({
      ...(outgoingOps.length ? { publicOps: outgoingOps.map(o => o.record) } : {}),
      ...(outgoingCas.length ? { casNodes: outgoingCas } : {}),
      ...(facts.evidence.length ? { checkpoints: facts.evidence.map(cp => authorityRecord(encodeRecord(cp))) } : {}),
      knownOpIds,
      knownCasHashes,
    }, { signal: lifetime.signal });
    revisions.observe('control', synced.revision);
    for (const o of outgoingOps) uploadedControlOps.add(o.opId);
    for (const c of outgoingCas) uploadedControlCas.add(c.hash);
    const incomingOps = (synced.publicOps ?? []).map(r => authorityRecordBytes(r, 256 * 1024));
    const incomingCas = (synced.casNodes ?? []).map(n => ({ hash: n.hash, bytes: hexToBytes(n.bytes), partition: 'public' }));
    const incomingCps = (synced.checkpoints ?? []).map(r => decodeRecord(authorityRecordBytes(r, 256 * 1024)));
    for (const raw of incomingOps) {
      try { uploadedControlOps.add(bytesToHex(operationIdDigest(decodeSignedOperation(raw).coreBytes))); } catch {}
    }
    for (const node of incomingCas) uploadedControlCas.add(node.hash);
    if (incomingOps.length || incomingCas.length || incomingCps.length) {
      await session.mergeFacts({
        publicOps: incomingOps,
        encryptedEnvelopes: [],
        casNodes: incomingCas,
        retentions: [],
        evidence: incomingCps,
      });
      await indexPublicOpsMeta(incomingOps);
    }
  }

  async function attest() {
    if (attestation !== null) {
      const { issuedAt, expiresAt } = attestation.payload;
      if (now() < issuedAt + (expiresAt - issuedAt) / 2) return;
    }
    await loadInvite();
    let result;
    if (subject === 'agent') {
      result = await peers.enrollAgent();
    } else {
      const inviteArg = invite ? { inviteId: invite.inviteId, secret: invite.secret } : undefined;
      // Direct 1-RTT thin-participant enrollment: sign a fresh timestamped proof over the
      // browser's authenticated same-origin OAuth session; fall back to 2-RTT challenge only
      // if an older host rejects stateless proofs.
      const directProof = await signRecord(ENROLLMENT_REQUEST_DOMAIN, {
        applicationId,
        publicKey: identity.publicKey,
        wrapKey: wrapKey.publicKey,
        ...(pqWrapKey ? { pqWrapKey } : {}),
        issuedAt: now(),
        nonce: randomHex(16),
      }, identity);
      try {
        result = await peers.enroll(record(directProof), inviteArg);
      } catch (err) {
        if (codeOf(err) !== 'enrollment_challenge_invalid' && err?.status !== 403) throw err;
        const challenge = await peers.challenge(identity.publicKey);
        const proof = await signRecord(ENROLLMENT_REQUEST_DOMAIN, {
          applicationId,
          publicKey: identity.publicKey,
          wrapKey: wrapKey.publicKey,
          ...(pqWrapKey ? { pqWrapKey } : {}),
          challenge: challenge.challenge,
        }, identity);
        result = await peers.enroll(record(proof), inviteArg);
      }
    }
    attestation = decode(result.attestation);
    const hostKey = session.permissions().admission?.hostKey;
    if (hostKey && !await verifyHostAttestationV2(attestation, hostKey)) {
      throw failure('ATTESTATION_SIGNATURE_INVALID');
    }
    if (typeof attestation?.payload?.accountId === 'string') {
      admittedMeta.set(identity.publicKey, {
        accountId: attestation.payload.accountId,
        ...(typeof attestation.payload.email === 'string' ? { email: attestation.payload.email } : {}),
        via: invite ? 'invite' : 'attested',
        ...(Number.isFinite(attestation.payload.issuedAt) ? { activation: attestation.payload.issuedAt } : {}),
      });
    }
  }

  async function classify(item, { reportRejected = false } = {}) {
    let value;
    try { value = decode(item); } catch {
      return reportRejected ? { rejected: true, reason: 'attestation_malformed', publicKey: '', label: null, subject: 'device' } : null;
    }
    const payload = value?.payload;
    const pk = typeof payload?.publicKey === 'string' ? payload.publicKey : '';
    const label = typeof payload?.label === 'string' ? payload.label : null;
    const subj = payload?.subject === 'agent' ? 'agent' : 'device';
    const perms = session.permissions();
    const hostKey = perms.admission?.hostKey;
    if (!hostKey) {
      return reportRejected ? { rejected: true, reason: 'host_key_missing', publicKey: pk, label, subject: subj } : null;
    }
    if (!await verifyHostAttestationV2(value, hostKey)) {
      return reportRejected ? { rejected: true, reason: 'attestation_signature_invalid', publicKey: pk, label, subject: subj } : null;
    }
    if (!payload || payload.applicationId !== applicationId) {
      return reportRejected ? { rejected: true, reason: 'application_id_mismatch', publicKey: pk, label, subject: subj } : null;
    }
    if (now() >= payload.expiresAt) {
      return reportRejected ? { rejected: true, reason: 'attestation_expired', publicKey: pk, label, subject: subj } : null;
    }
    if (perms.members.some(m => m.publicKey === payload.publicKey)) return null;
    const removed = perms.admission?.removed ?? [];
    if (removed.includes(payload.publicKey)) {
      return { attestation: value, payload, via: null, reason: 'previously_removed', invite: null };
    }
    let via = null, reason = null;
    const invites = perms.admission?.invites ?? [];
    const matchedInvite = payload.inviteId ? invites.find(i => i.inviteId === payload.inviteId) : null;
    if (matchedInvite) {
      const maxRedemptions = matchedInvite.binding?.kind === 'open' ? 1
        : matchedInvite.binding?.kind === 'public' ? (matchedInvite.binding.max ?? Number.MAX_SAFE_INTEGER)
          : Number.MAX_SAFE_INTEGER;
      if (matchedInvite.revoked) reason = 'invite_revoked';
      else if (now() >= matchedInvite.expiresAt) reason = 'invite_expired';
      else if ((matchedInvite.redemptions ?? 0) >= maxRedemptions) reason = 'invite_already_redeemed';
      else if (matchedInvite.binding?.kind === 'email' && String(payload.email ?? '').toLowerCase() !== matchedInvite.binding.email) reason = 'invite_email_mismatch';
      else via = 'invited';
    } else if (attestedAccountAuthorized(perms.admission, payload)) {
      via = 'attested';
    } else {
      reason = 'account_not_authorized';
    }
    if ((perms.admission?.mode ?? 'attested') === 'strict' && via !== null) { reason = 'strict_mode'; via = null; }
    return { attestation: value, payload, via, reason, invite: matchedInvite };
  }

  async function adminDuties() {
    const administrator = session.isAdministrator(identity.publicKey) && typeof peers.groups === 'function';
    // The org-group read does not depend on pending admissions; fetch both at once.
    const groupsRead = administrator ? peers.groups({ signal: lifetime.signal }).catch(() => null) : null;
    const result = await peers.admissions({ signal: lifetime.signal });
    revisions.observe('admissions', result.revision);
    const classified = [];
    for (const item of result.pending ?? []) {
      const entry = await classify(item, { reportRejected: true }).catch(error => ({
        rejected: true, reason: codeOf(error), publicKey: '', label: null, subject: 'device',
      }));
      if (!entry) continue;
      if (entry.rejected) {
        const dedup = `${entry.publicKey}:${entry.reason}`;
        if (!seenRejected.has(dedup)) {
          seenRejected.add(dedup);
          notice({ kind: 'rejected', publicKey: entry.publicKey, label: entry.label, subject: entry.subject, reason: entry.reason });
        }
        continue;
      }
      classified.push(entry);
    }
    pending = classified.filter(e => e.via === null).map(e => Object.freeze({
      publicKey: e.payload.publicKey,
      subject: e.payload.subject,
      label: e.payload.label,
      accountId: e.payload.accountId,
      email: e.payload.email,
      inviteId: e.payload.inviteId,
      issuedAt: e.payload.issuedAt,
      expiresAt: e.payload.expiresAt,
      reason: e.reason,
    }));
    for (const item of pending) {
      if (!seenPending.has(item.publicKey)) {
        seenPending.add(item.publicKey);
        notice({ kind: 'pending', publicKey: item.publicKey, label: item.label, subject: item.subject, reason: item.reason });
      }
    }
    let changed = false;
    const policy = session.permissions().admission ?? {};
    const grantDefault = policy.grant ?? DEFAULT_OWNER_GRANT;
    for (const entry of classified.filter(e => e.via !== null)) {
      if (session.isMember(entry.payload.publicKey)) continue;
      const roleGrant = entry.invite
        ? (ROLE_GRANTS[entry.invite.role] ?? ROLE_GRANTS.writer)
        : (entry.payload.subject === 'agent' ? { reader: true, writer: true, administrator: false, publisher: true } : grantDefault);
      await session.admitMember({
        publicKey: entry.payload.publicKey,
        wrapKey: entry.payload.wrapKey,
        ...(entry.payload.pqWrapKey ? { pqWrapKey: entry.payload.pqWrapKey } : {}),
        label: entry.payload.label,
        subject: entry.payload.subject,
        ...roleGrant,
        attestation: entry.attestation,
      });
      admittedMeta.set(entry.payload.publicKey, {
        ...(typeof entry.payload.accountId === 'string' ? { accountId: entry.payload.accountId } : {}),
        ...(typeof entry.payload.email === 'string' ? { email: entry.payload.email } : {}),
        via: entry.via,
        activation: now(),
      });
      if (entry.invite && session.isAdministrator(identity.publicKey)) {
        const cur = session.permissions().admission ?? {};
        const nextInvites = (cur.invites ?? []).map(i =>
          i.inviteId === entry.invite.inviteId ? { ...i, redemptions: (i.redemptions ?? 0) + 1 } : i);
        await session.submit({
          updates: [{ topic: '$admission', input: { action: 'setAdmission', admission: { ...cur, invites: nextInvites } } }],
        });
      }
      notice({ kind: 'new-device', publicKey: entry.payload.publicKey, label: entry.payload.label, subject: entry.payload.subject, via: entry.via });
      changed = true;
    }

    // Org-group admission and departure automation (administrators only).
    // Canonical rules live on-log in `$admission.admission.groupPolicy.rules`, with graceful
    // fallback to verified host-stored `tendriller-group-policy-v1` for legacy pages.
    if (session.isAdministrator(identity.publicKey) && typeof peers.groups === 'function') {
      const groupsData = await (groupsRead ?? peers.groups({ signal: lifetime.signal }).catch(() => null));
      const permsNow = session.permissions();
      const hostKey = permsNow.admission?.hostKey;
      const onLogRules = permsNow.admission?.groupPolicy?.rules;
      let verifiedRules = Array.isArray(onLogRules) ? onLogRules : [];
      if (verifiedRules.length === 0) {
        const groupPolicy = groupsData?.policy;
        if (groupPolicy && hostKey) {
          const signerKey = groupPolicy.signer;
          const isSignerAdmin = permsNow.members.some(m => m.publicKey === signerKey && m.administrator);
          if (isSignerAdmin && groupPolicy.payload?.applicationId === applicationId) {
            try {
              await verifyRecord('tendriller-group-policy-v1', groupPolicy, signerKey);
              if (Array.isArray(groupPolicy.payload.rules)) verifiedRules = groupPolicy.payload.rules;
            } catch {}
          }
        }
      }
      if (hostKey && verifiedRules.length > 0) {
        const removedSet = new Set(permsNow.admission?.removed ?? []);
        for (const ga of groupsData?.group_attestations ?? []) {
          try {
            await verifyRecord('tendriller-group-attestation-v1', ga, hostKey);
          } catch { continue; }
          const gp = ga.payload;
          if (!gp || gp.applicationId !== applicationId || now() >= gp.expiresAt) continue;
          if (session.isMember(gp.publicKey) || removedSet.has(gp.publicKey)) continue;
          const rule = verifiedRules.find(r => r.ruleId === gp.ruleId && r.group === gp.group);
          if (!rule) continue;
          const roleGrant = ROLE_GRANTS[rule.role] ?? ROLE_GRANTS.writer;
          await session.admitMember({
            publicKey: gp.publicKey,
            wrapKey: gp.wrapKey,
            ...roleGrant,
          });
          notice({ kind: 'org-admitted', publicKey: gp.publicKey, group: gp.group, role: rule.role });
          changed = true;
        }
      }
      if (hostKey) {
        for (const dep of groupsData?.departures ?? []) {
          try {
            await verifyRecord('tendriller-org-departure-v1', dep, hostKey);
          } catch { continue; }
          const dp = dep.payload;
          if (!dp || dp.applicationId !== applicationId) continue;
          const curPerms = session.permissions();
          const member = curPerms.members.find(m => m.publicKey === dp.publicKey);
          // Guardrail: never auto-revoke self, an administrator, or an owner account.
          if (dp.publicKey === identity.publicKey || member?.administrator === true ||
              attestedAccountAuthorized(curPerms.admission, { accountId: dp.accountId })) {
            continue;
          }
          if (member) {
            await session.removeMember(dp.publicKey, { rotateEpoch: session.genesis.privateLog });
            const epoch = session.keysState().currentEpoch;
            notice({ kind: 'org-offboarded', publicKey: dp.publicKey, group: dp.group });
            if (typeof onEpochRotated === 'function') {
              try { await onEpochRotated({ epoch, reason: 'org-offboarded', publicKey: dp.publicKey }); } catch {}
            }
            changed = true;
          }
          await peers.ackDeparture?.(dp.publicKey, { signal: lifetime.signal }).catch(() => {});
        }
      }
    }
    if (changed) await syncWithHost();
  }

  function observeMembership() {
    const current = new Set((session.permissions().members ?? []).map(m => m.publicKey));
    for (const pk of current) if (!known.has(pk) && pk !== identity.publicKey) notice({ kind: 'new-device', publicKey: pk });
    for (const pk of known) if (!current.has(pk)) notice({ kind: 'removed', publicKey: pk, self: pk === identity.publicKey });
    known = current;
    if (current.has(identity.publicKey)) wasMember = true;
  }

  async function tick(scopes) {
    try {
      const hasHostAdmission = Boolean(session.permissions().admission?.hostKey);
      // A device that is not (and never was) a member proves its key to the host in
      // parallel with the control sync instead of after it. A sync showing it was
      // admitted meanwhile only makes that attestation redundant.
      const attesting = !session.isMember(identity.publicKey) && !wasMember && hasHostAdmission ? attest() : null;
      const [synced, attested] = await Promise.allSettled([
        scopes.has('control') ? syncWithHost() : undefined,
        attesting ?? undefined,
      ]);
      if (synced.status === 'rejected') throw synced.reason;
      observeMembership();
      const me = session.isMember(identity.publicKey);
      if (!me && attested.status === 'rejected') throw attested.reason;
      const hasCurrentKey = !session.genesis.privateLog || session.currentEpoch() < 0 || session.hasEpochKey(session.currentEpoch());
      if (!me) {
        if (!wasMember && hasHostAdmission && !attesting) await attest();
      } else {
        // Any admitted key holder proactively heals missing HPKE lockboxes for members
        // (e.g. after multisig admission, delayed wrap keys, or concurrent epoch rotation).
        if (scopes.has('control') && hasCurrentKey && session.genesis.privateLog && typeof session.backfillMissingEpochBoxes === 'function') {
          const sealed = await session.backfillMissingEpochBoxes().catch(() => 0);
          if (sealed > 0) await syncWithHost().catch(() => {});
        }
        const capable = hasHostAdmission && hasCurrentKey && (session.isAdministrator(identity.publicKey) || session.isReader(identity.publicKey));
        // Pending requests are re-read when the host says they changed, or when this
        // device has just become able to act on them.
        if (capable && (scopes.has('admissions') || !adminReadCapable)) {
          await adminDuties();
          adminReadCapable = true;
        }
        if (!capable) adminReadCapable = false;
      }
      lastError = null;
      lastReportedError = null;
    } catch (error) {
      if (!lifetime.signal.aborted) {
        lastError = codeOf(error);
        if (lastError !== lastReportedError) {
          lastReportedError = lastError;
          notice({ kind: 'error', publicKey: identity.publicKey, error: lastError });
        }
        // A failed pass leaves its scopes stale for the next notification or poll.
        for (const scope of scopes) revisions.forget(scope);
      }
    }
    observeMembership();
    emit();
  }

  function schedule(ms) {
    clearTimeout(timer);
    if (closed || !ms || ms <= 0) return;
    timer = setTimeout(() => { void refresh(); }, ms);
    timer.unref?.();
  }

  const ALL_SCOPES = Object.freeze(['control', 'admissions']);
  /** Re-read the given host scopes (default both). Calls during a pass coalesce into one more pass. */
  function refresh(scopes = ALL_SCOPES) {
    if (closed) return Promise.resolve(state);
    for (const scope of scopes) pendingScopes.add(scope);
    if (running) return running;
    running = (async () => {
      while (pendingScopes.size && !closed) {
        const want = pendingScopes;
        pendingScopes = new Set();
        await tick(want);
      }
      const waiting = state.phase !== 'admitted';
      schedule(lastError ? Math.min(30_000, waitingIntervalMs * 4) : waiting ? (pushed ? pushedWaitingIntervalMs : waitingIntervalMs) : memberIntervalMs);
      return state;
    })().finally(() => { running = undefined; evaluateNotification(); });
    return running;
  }

  // A host discovery notification costs requests only for the scopes it changed
  // since this controller last read them. One arriving during a pass (the first
  // ready while the boot pass is in flight) is judged after that pass.
  function evaluateNotification() {
    if (running || closed || !deferredNotification) return;
    const notification = deferredNotification;
    deferredNotification = undefined;
    const stale = revisions.stale(notification, ALL_SCOPES);
    if (stale.length) void refresh(stale);
  }
  function notify(notification) {
    if (closed) return;
    pushed = true;
    deferredNotification = notification;
    evaluateNotification();
  }

  const requireAdmin = () => {
    if (!session.isAdministrator(identity.publicKey)) {
      throw failure('ADMINISTRATOR_REQUIRED', 'Only an administrator device (or the owner’s agent) can do this.');
    }
  };

  async function administer(work) {
    requireAdmin();
    const res = await work();
    observeMembership();
    emit();
    // Propagate promptly when online without ever blocking a local admin RPC on a 20s timeout.
    const sync = syncWithHost().then(() => { observeMembership(); emit(); }).catch(() => {});
    let budgetTimer;
    await Promise.race([
      sync,
      new Promise(resolve => { budgetTimer = setTimeout(resolve, 1500); budgetTimer.unref?.(); }),
    ]);
    clearTimeout(budgetTimer);
    return res;
  }

  const actions = {
    'admission.state': async () => state,
    'admission.refresh': async () => refresh(),
    async 'admission.approve'(publicKey, flags = {}) {
      return administer(async () => {
        const { pending: list } = await peers.admissions({ signal: lifetime.signal });
        const perms = session.permissions();
        for (const item of list ?? []) {
          const entry = await classify(item).catch(() => null);
          if (entry?.payload.publicKey !== publicKey) continue;
          const defaultGrant = attestedAccountAuthorized(perms.admission, entry.payload)
            ? (perms.admission?.grant ?? DEFAULT_OWNER_GRANT)
            : ROLE_GRANTS.writer;
          await session.admitMember({
            publicKey,
            wrapKey: entry.payload.wrapKey,
            ...(entry.payload.pqWrapKey ? { pqWrapKey: entry.payload.pqWrapKey } : {}),
            reader: true,
            writer: flags.writer ?? defaultGrant.writer,
            administrator: flags.administrator ?? defaultGrant.administrator,
            attestation: entry.attestation,
          });
          return { approved: publicKey };
        }
        throw failure('ADMISSION_REQUEST_UNKNOWN', 'That device has no fresh, verified sign-in request; ask it to reload.');
      });
    },
    async 'admission.remove'(publicKey) {
      return administer(async () => {
        if (publicKey === identity.publicKey) throw failure('ADMISSION_SELF_REMOVAL', 'Remove this device from another administrator device.');
        await session.removeMember(publicKey, { rotateEpoch: session.genesis.privateLog });
        const cur = session.permissions().admission ?? {};
        const removed = [...new Set([...(cur.removed ?? []), publicKey])];
        await session.submit({
          awaitMaterialized: true,
          updates: [{ topic: '$admission', input: { action: 'setAdmission', admission: { ...cur, removed } } }],
        });
        const epoch = session.keysState().currentEpoch;
        if (typeof onEpochRotated === 'function') {
          try { await onEpochRotated({ epoch, reason: 'removed', publicKey }); } catch {}
        }
        return { removed: publicKey, epoch };
      });
    },
    async 'admission.mode'(mode) {
      if (mode !== 'attested' && mode !== 'strict') throw failure('ADMISSION_MODE_INVALID');
      return administer(async () => {
        const cur = session.permissions().admission ?? {};
        await session.submit({ awaitMaterialized: true, updates: [{ topic: '$admission', input: { action: 'setAdmission', admission: { ...cur, mode } } }] });
        return { mode };
      });
    },
    async 'admission.ownerGrant'(input) {
      const grant = policyGrant(input);
      return administer(async () => {
        const cur = session.permissions().admission ?? {};
        await session.submit({ awaitMaterialized: true, updates: [{ topic: '$admission', input: { action: 'setAdmission', admission: { ...cur, grant } } }] });
        return { ownerGrant: grant };
      });
    },
    async 'admission.pinHostKey'() {
      return administer(async () => {
        const metadata = await peers.application({ signal: lifetime.signal });
        if (!HEX.test(metadata.hostAttestationKey ?? '')) throw failure('attestation_unconfigured');
        const cur = session.permissions().admission ?? {};
        await session.submit({ awaitMaterialized: true, updates: [{ topic: '$admission', input: { action: 'setAdmission', admission: { ...cur, hostKey: metadata.hostAttestationKey } } }] });
        return { hostKey: metadata.hostAttestationKey };
      });
    },
    async 'admission.grant'(publicKey, flags = {}) {
      return administer(async () => {
        const existing = session.permissions().members.find(m => m.publicKey === publicKey);
        if (!existing) throw failure('MEMBER_UNKNOWN');
        await session.submit({
          awaitMaterialized: true,
          updates: [{
            topic: '$admission',
            input: {
              action: 'setMember',
              member: {
                ...existing,
                writer: flags.writer ?? existing.writer,
                administrator: flags.administrator ?? existing.administrator,
              },
            },
          }],
        });
        return { publicKey, writer: flags.writer ?? existing.writer, administrator: flags.administrator ?? existing.administrator };
      });
    },
    async 'admission.addKey'(publicKey, memberWrapKey = null, flags = {}) {
      if (!HEX.test(publicKey ?? '') || (memberWrapKey !== null && !HEX.test(memberWrapKey))) throw failure('MEMBER_KEY_INVALID');
      return administer(async () => {
        await session.admitMember({
          publicKey,
          ...(memberWrapKey ? { wrapKey: memberWrapKey } : {}),
          reader: true,
          writer: flags.writer !== false,
          administrator: flags.administrator === true,
        });
        return { publicKey };
      });
    },
    async 'admission.invite'({ binding, role, expiresInMs = 7 * 86_400_000 } = {}) {
      if (!['reader', 'writer', 'admin'].includes(role ?? (role = binding?.kind === 'public' ? 'reader' : 'writer'))) throw failure('INVITE_INVALID');
      const normalized = binding?.kind === 'email' ? { kind: 'email', email: String(binding.email ?? '').trim().toLowerCase() }
        : binding?.kind === 'open' ? { kind: 'open' } : binding?.kind === 'public' ? { kind: 'public', max: binding.max ?? null } : null;
      if (!normalized || !Number.isSafeInteger(expiresInMs) || expiresInMs < 60_000 || expiresInMs > 90 * 86_400_000) throw failure('INVITE_INVALID');
      return administer(async () => {
        const secret = crypto.getRandomValues(new Uint8Array(32));
        const inviteId = randomHex(16);
        const entry = { inviteId, role, binding: normalized, expiresAt: now() + expiresInMs, secretDigest: await sha256Hex(secret), revoked: false, redemptions: 0 };
        const cur = session.permissions().admission ?? {};
        await session.submit({
          awaitMaterialized: true,
          updates: [{ topic: '$admission', input: { action: 'setAdmission', admission: { ...cur, invites: [...(cur.invites ?? []), entry] } } }],
        });
        return { inviteId, role, binding: normalized, expiresAt: entry.expiresAt, fragment: `invite=${inviteId}.${bytesToHex(secret)}` };
      });
    },
    async 'admission.revokeInvite'(inviteId) {
      return administer(async () => {
        const cur = session.permissions().admission ?? {};
        const invites = cur.invites ?? [];
        if (!invites.some(i => i.inviteId === inviteId)) throw failure('INVITE_UNKNOWN');
        await session.submit({
          awaitMaterialized: true,
          updates: [{ topic: '$admission', input: { action: 'setAdmission', admission: { ...cur, invites: invites.map(i => i.inviteId === inviteId ? { ...i, revoked: true } : i) } } }],
        });
        return { revoked: inviteId };
      });
    },
    async 'admission.setGroupPolicy'(pageId, rules) {
      return administer(async () => {
        const currentOnLog = session.permissions().admission?.groupPolicy;
        const currentHost = typeof peers.groups === 'function'
          ? await peers.groups({ signal: lifetime.signal }).catch(() => null)
          : null;
        const nextRevision = Math.max(
          currentOnLog?.revision ?? -1,
          currentHost?.policy?.payload?.revision ?? -1,
        ) + 1;
        // Write canonical org-group policy directly on-log into `$admission`.
        await session.submit({
          visibility: 'public',
          awaitMaterialized: true,
          updates: [{
            topic: '$admission',
            input: {
              action: 'setGroupPolicy',
              groupPolicy: { revision: nextRevision, rules },
            },
          }],
        });
        let signed = null;
        if (typeof peers.setGroupPolicy === 'function') {
          signed = await signRecord('tendriller-group-policy-v1', {
            pageId,
            applicationId,
            revision: nextRevision,
            rules,
            updatedAt: now(),
          }, identity);
          await peers.setGroupPolicy(signed, { signal: lifetime.signal }).catch(() => {});
        }
        return { policy: signed, groupPolicy: { revision: nextRevision, rules } };
      });
    },
    async 'admission.groups'() {
      if (typeof peers.groups !== 'function') return { policy: null, group_attestations: [], departures: [] };
      return peers.groups({ signal: lifetime.signal });
    },
    async 'admission.setOpen'({ openRead, openWrite } = {}) {
      return administer(async () => {
        const input = {
          action: 'setOpen',
          ...(openRead === undefined ? {} : { openRead: Boolean(openRead) }),
          ...(openWrite === undefined ? {} : { openWrite: Boolean(openWrite) }),
        };
        await session.submit({ visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$admission', input }] });
        const raw = session.topic?.('$admission') ?? {};
        return { openRead: raw.openRead === true, openWrite: raw.openWrite === true };
      });
    },
    async 'admission.blockAuthor'(publicKey, reason) {
      if (!HEX.test(publicKey ?? '')) throw failure('MEMBER_KEY_INVALID');
      return administer(async () => {
        await session.submit({
          visibility: 'public',
          updates: [{
            topic: '$admission',
            input: {
              action: 'blockAuthor',
              publicKey,
              ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim().slice(0, 160) } : {}),
            },
          }],
        });
        return { blocked: publicKey };
      });
    },
    async 'admission.unblockAuthor'(publicKey) {
      if (!HEX.test(publicKey ?? '')) throw failure('MEMBER_KEY_INVALID');
      return administer(async () => {
        await session.submit({
          visibility: 'public',
          updates: [{ topic: '$admission', input: { action: 'unblockAuthor', publicKey } }],
        });
        return { unblocked: publicKey };
      });
    },
    async 'admission.multisigPropose'(proposal) {
      return administer(async () => {
        const { proposalId: legacyId, ...rest } = proposal ?? {};
        const id = rest.id ?? legacyId;
        const op = await session.submit({
          visibility: 'public',
          updates: [{ topic: '$admission', input: { action: 'propose', ...(id ? { id } : {}), ...rest } }],
        });
        return { id: id ?? op.id };
      });
    },
    async 'admission.multisigApprove'(id) {
      if (typeof id !== 'string' || !id) throw failure('PROPOSAL_ID_INVALID');
      return administer(async () => {
        await session.submit({
          visibility: 'public',
          updates: [{ topic: '$admission', input: { action: 'approve', id } }],
        });
        return { approved: id };
      });
    },
    async 'admission.multisigCancel'(id) {
      if (typeof id !== 'string' || !id) throw failure('PROPOSAL_ID_INVALID');
      return administer(async () => {
        await session.submit({
          visibility: 'public',
          updates: [{ topic: '$admission', input: { action: 'cancel', id } }],
        });
        return { cancelled: id };
      });
    },
    async 'admission.redeem'(fragment) {
      const match = /^(?:#?invite=)?([0-9a-f]{32})\.([0-9a-f]{64})$/u.exec(String(fragment ?? ''));
      if (!match) throw failure('INVITE_LINK_INVALID', 'This invite link is incomplete; ask for a new one.');
      invite = { inviteId: match[1], secret: match[2] };
      inviteLoaded = true;
      attestation = null;
      await store?.put(INVITE(applicationId), encodeRecord(invite));
      return refresh();
    },
  };

  const stopChanges = session.onChange(() => { observeMembership(); emit(); });
  // If openPageGenesis already fetched fresh control state in its bootstrap RTT, record its
  // revision so the initial admission pass avoids a redundant second `syncControl` round-trip.
  if (typeof initialControlRevision === 'string' && initialControlRevision.length > 0) {
    revisions.observe('control', initialControlRevision);
    void refresh(session.isMember(identity.publicKey) ? ['admissions'] : ALL_SCOPES);
  } else {
    void refresh();
  }
  return Object.freeze({
    get state() { return state; },
    subscribe(listener) { listeners.add(listener); try { listener(state); } catch {} return () => listeners.delete(listener); },
    refresh,
    notify,
    extensions: Object.freeze({
      async call(name, args) { const action = actions[name]; if (!action) throw failure('EXTENSION_UNKNOWN'); return action(...args); },
      subscribe(listener) { const wrapped = value => listener({ topic: 'admission', state: value }); listeners.add(wrapped); return () => listeners.delete(wrapped); },
    }),
    call: (name, ...args) => actions[name] ? actions[name](...args) : Promise.reject(failure('EXTENSION_UNKNOWN')),
    close() { if (closed) return; closed = true; clearTimeout(timer); stopChanges(); lifetime.abort(failure('ADMISSION_CLOSED')); listeners.clear(); },
  });
}
