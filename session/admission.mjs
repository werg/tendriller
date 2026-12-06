import { pagePublicationBinding } from './publication.mjs';
import { composeHomeGovernance } from './home-governance.mjs';
import { attachAttachments } from './attachments.mjs';
import { homeRecoveryActions, setHomeRecoveryKey } from './home-recovery.mjs';
import { removeHomeDevice } from './home-device-removal.mjs';
import { pendingAuthorityProposals } from './authority-proposals.mjs';
import { HOME_INITIALIZATION_DOMAIN, homeAuthorityPolicy, homeInitializationPayload, validHomeAuthorityPolicy, validHomeOutbox } from '../contract/home-setup.mjs';
// Page genesis and host-attested device admission.
// The creator (a browser or native agent) creates the LogGenesis and epoch 0 key;
// every later device or agent proves its key to the host, receives a host-signed
// ML-DSA-65 attestation (`signHostAttestationV2`), and an online administrator admits it
// atomically via `session.admitMember(...)` (which updates `$admission` AND seals
// HPKE lockboxes into `$keys` in one public-control operation).
import { declareLabeledGroup, groupDuties, groupRequests, groupStatus, normalizeGroupDeclaration } from './groups.mjs';
import {
  authorityCommandId, authorityPolicyOf, outboxPolicyOf, bytesToHex, createLogGenesis, decodeLogGenesis, decodeRecord,
  decodeSignedOperation, encodeRecord, genesisLogId, hexToBytes, isValidSemver, operationIdDigest,
  keyedMapEntries, privateReducersTopic, signRecord, verifyHostAttestationV2, verifyRecord, verifySignedOperation,
} from '@chronolog/peer-session';
import { authorityRecord, authorityRecordBytes } from '../contract/authority.mjs';
import { createHostRevisionTracker } from '../contract/discovery-watch.mjs';
import { mark, markOnce, measure, now as timelineNow, span } from './timeline.mjs';
import { synchronizeHost, syncRevisions } from './host-sync.mjs';
import { readinessOf, reads } from './readiness.mjs';
import { awaitingFallbackDelay, schedulerOf } from './sync-scheduler.mjs';
import { onlinePeersOf } from './overlay.mjs';
import { deriveKeyringKeys, isKeyringMember, keyringMemberRecord, keyringScope, keyringScopeOf, sessionCasReader, signKeyringAdmission } from './keyring.mjs';
export { deriveHistory, HISTORY_STATES, roundConverged, trackHistory } from './history.mjs';
export { synchronizeHost } from './host-sync.mjs';
export {
  deriveKeyringKeys, isKeyringMember, KEYRING_LABEL, KEYRING_SCOPES, KEYRING_SUBJECT, keyringMemberRecord, keyringPrfSalt, keyringScopeOf,
  openKeyringBoxes, signKeyringAdmission,
} from './keyring.mjs';

const PENDING_REDUCERS = logId => `tendriller/admission/initial-reducers/${logId}`;
const GENESIS = applicationId => `tendriller/admission/genesis/${applicationId}`;
const INVITE = applicationId => `tendriller/admission/invite/${applicationId}`;
const ENROLLMENT_REQUEST_DOMAIN = 'chronolog/enrollment-request/v2';
const SIGNING = /^[0-9a-f]{3904}$/u;
const WRAP = /^[0-9a-f]{2368}$/u;
const HEX = /^[0-9a-f]{64}$/u;
const failure = (code, message = code, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const decode = value => decodeRecord(authorityRecordBytes(value));
const record = value => authorityRecord(encodeRecord(value));

/**
 * The bundle's CAS nodes the genesis itself needs (the reducer modules it names, and what they
 * link), for the genesis cache. The rest of a control bundle (lockbox sets and grant nodes, the
 * control ops and snapshot) grows with members and rotations; the session stores it with its
 * other facts on open, so the cache need not copy it (at 400 members it outgrew a browser record).
 */
function genesisCasNodes(genesis, nodes) {
  const byHash = new Map(nodes.map(node => [node.hash, node]));
  const named = JSON.stringify(genesis, (_key, value) => value instanceof Uint8Array ? null : value).match(/(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gu) ?? [];
  const queue = named.filter(hash => byHash.has(hash)), kept = new Set();
  while (queue.length > 0) {
    const hash = queue.pop();
    if (kept.has(hash)) continue;
    kept.add(hash);
    // A node's links are 32-byte CBOR byte strings (0x58 0x20 + hash).
    const bytes = byHash.get(hash).bytes;
    for (let i = 0; i + 34 <= bytes.length; i++) {
      if (bytes[i] !== 0x58 || bytes[i + 1] !== 0x20) continue;
      const link = bytesToHex(bytes.subarray(i + 2, i + 34));
      if (byHash.has(link) && !kept.has(link)) queue.push(link);
    }
  }
  return nodes.filter(node => kept.has(node.hash));
}
const codeOf = error => String(error?.code ?? error?.message ?? 'ADMISSION_FAILED');
const randomHex = bytes => bytesToHex(crypto.getRandomValues(new Uint8Array(bytes)));
const sha256Hex = async bytes => bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
const conflict = error => error?.status === 409 || /CONFLICT|initialized/iu.test(codeOf(error));

// Every grant names each flag explicitly: the kernel's non-admin admission check compares the
// member record with the pre-authorized policy grant field for field.
export const DEFAULT_OWNER_GRANT = Object.freeze({ reader: true, writer: true, administrator: true, publisher: true });
const ROLE_GRANTS = Object.freeze({
  reader: Object.freeze({ reader: true, writer: false, administrator: false, publisher: false }),
  writer: Object.freeze({ reader: true, writer: true, administrator: false, publisher: false }),
  admin: DEFAULT_OWNER_GRANT,
});
/** Agents attested for an owner account are admitted as non-admin publishing writers by any reader. */
export const DEFAULT_AGENT_GRANT = Object.freeze({ reader: true, writer: true, administrator: false, publisher: true });
// The kernel's defaults for unset policy-grant flags (`chronolog/admission` normalizeGrant).
const KERNEL_AGENT_DEFAULT = Object.freeze({ reader: true, writer: true, administrator: false });

function policyGrant(input) {
  const value = typeof input === 'string' ? ROLE_GRANTS[input] : input;
  const keys = value && typeof value === 'object' ? Object.keys(value) : [];
  if (!value || typeof value !== 'object' || keys.some(key => !['reader', 'writer', 'administrator', 'publisher'].includes(key)) ||
      !['reader', 'writer', 'administrator'].every(key => typeof value[key] === 'boolean') ||
      (value.publisher !== undefined && typeof value.publisher !== 'boolean') ||
      !value.reader && (value.writer || value.administrator)) {
    throw failure('ADMISSION_GRANT_INVALID', 'A grant is reader, writer or admin (or {reader,writer,administrator[,publisher]} booleans).');
  }
  return { reader: value.reader, writer: value.writer, administrator: value.administrator, publisher: value.publisher ?? value.administrator };
}

/** An on-log policy grant as the kernel reads it (unset flags take `defaults`; `publisher` follows `administrator`). */
function onLogGrant(grant, defaults = DEFAULT_OWNER_GRANT) {
  const value = grant && typeof grant === 'object' ? grant : {};
  const flag = key => typeof value[key] === 'boolean' ? value[key] : defaults[key];
  const scopes = Array.isArray(value.scopes) ? [...new Set(value.scopes.filter(item => typeof item === 'string' && item))].sort() : [];
  return {
    reader: flag('reader'), writer: flag('writer'), administrator: flag('administrator'),
    publisher: typeof value.publisher === 'boolean' ? value.publisher : flag('administrator'),
    ...(scopes.length ? { scopes } : {}),
  };
}

// ---- signal policy -------------------------------------------------------------------------
// A preset is a fixed list of Chronolog role rules (first match decides, unmatched is denied).
// Rules name capabilities, not keys, so they hold as membership changes without rewrites.
export const SIGNAL_POLICIES = Object.freeze(['writers', 'readers', 'open']);
const SIGNAL_TTL_MS = 30_000;
const REMOVAL_CONFIRMATIONS = 2;
/**
 * An authenticated host refusal that agrees this device is no longer a member: the host
 * refused its mailbox scope with 403 `participant_member_required` (no key of this principal
 * reads the log). Control syncs are never refused for a removed device; a transient failure
 * (offline, 429, 5xx, a truncated reply) never qualifies.
 */
const hostRefusedAsRemoved = error => error?.hostRefusal?.scope === 'mailbox' && error.hostRefusal.status === 403
  && error.hostRefusal.code === 'participant_member_required';
// `agent/*` signals a viewer sends to agents (`agent-requests.mjs` presence ping, `signal-request.mjs` RPC).
const VIEWER_AGENT_TOPICS = Object.freeze(['agent/presence/ping', 'agent/rpc/req']);
const PRESET_AUTHORS = Object.freeze({ writers: 'writer', readers: 'reader', open: '*' });

function signalPreset(value) {
  const preset = value ?? 'writers';
  if (!SIGNAL_POLICIES.includes(preset)) throw failure('SIGNAL_POLICY_INVALID', `Choose a signal policy: ${SIGNAL_POLICIES.join(', ')}.`);
  return preset;
}

/**
 * Signal rules for a preset: `writers` (default) lets members who can write publish presence
 * and live frames, `readers` any reader, `open` anyone (public pages). Agent topics (`agent/*`:
 * streams, presence, RPC replies) are accepted only from agent members, except the two that
 * viewers send to agents: the presence ping and an RPC request.
 */
export function signalRules(preset) {
  const authors = [PRESET_AUTHORS[signalPreset(preset)]];
  return [
    ...VIEWER_AGENT_TOPICS.map(topicPattern => ({ topicPattern, effect: 'allow', authors, maxTtlMs: SIGNAL_TTL_MS, allowRelay: true })),
    { topicPattern: 'agent/*', effect: 'allow', authors: ['agent'], maxTtlMs: SIGNAL_TTL_MS, allowRelay: true },
    { topicPattern: 'agent/*', effect: 'deny', authors: ['*'], maxTtlMs: SIGNAL_TTL_MS, allowRelay: true },
    { topicPattern: '*', effect: 'allow', authors, maxTtlMs: SIGNAL_TTL_MS, allowRelay: true },
  ];
}

// Stored control state is canonically encoded (sorted keys); compare rules by their fields.
const ruleKey = rule => JSON.stringify([rule?.topicPattern, rule?.effect, rule?.authors, rule?.maxTtlMs, rule?.allowRelay]);

/** The preset a `$admission.signals` rule list equals, or null for a custom (or absent) list. */
export function signalPolicyPreset(signals) {
  const stored = Array.isArray(signals?.rules) ? signals.rules.map(ruleKey).join('\n') : null;
  return stored === null ? null : SIGNAL_POLICIES.find(name => signalRules(name).map(ruleKey).join('\n') === stored) ?? null;
}

// ---- fuel tier ------------------------------------------------------------------------------
// `createLogGenesis({ fuel })` for a new page. `metered` (the Tendriller default): every binding
// runs under genesis `limits.maxFuel` (a safety net: a runaway reducer call is rejected the same way
// on every replica). `trusted` (explicit opt-in): std control bindings unmetered (native jets) and
// the page's own pinned code on `$reducers.unmetered`; unmetered code keeps memory and stack limits,
// and a local watchdog reports a hang as `status.stuck` for an administrator to `session.quarantine(opId)`.
export const FUEL_MODES = Object.freeze(['trusted', 'metered']);


// ---- paranoid mode ---------------------------------------------------------------------------
// One per-page switch that turns off every optimization trading security for speed
// (docs/design/PARANOID_MODE.md). On the log it is the std `$admission` policy mode
// `'paranoid'`. Computation verification is mandatory in every mode. Only an owner
// device leaves it: an administrator whose recorded host attestation (`member.attested`) names an
// account in `accounts` with subject `device` (otherwise `paranoid_downgrade_forbidden`).
export const PARANOID_ON_LOG = 'paranoid';

/**
 * Whether an `$admission` topic value (or its `admission` policy) is in paranoid mode. Like the
 * std reducer, a stored `'strict'` (no longer accepted by `setMode`) reads as paranoid: fail safe.
 */
export function paranoidOf(admissionTopic) {
  const policy = admissionTopic && typeof admissionTopic === 'object' && 'admission' in admissionTopic ? admissionTopic.admission : admissionTopic;
  return policy?.mode === PARANOID_ON_LOG || policy?.mode === 'strict';
}

/** `status.stuck` (the op an unmetered reducer hung at on this replica) as plain data, or null. */
const stuckOf = status => status?.stuck
  ? Object.freeze({ opId: status.stuck.opId, topic: status.stuck.topic, method: status.stuck.method, authorTimestampMs: status.stuck.authorTimestampMs })
  : null;

/** Advisory minimum Chronolog outer-shell SemVer declared on `$admission.minClientVersion`, or null. */
export function minClientVersionOf(admission) {
  return isValidSemver(admission?.minClientVersion) ? admission.minClientVersion : null;
}

function validateMinClientVersion(value) {
  if (value === null || value === '' || value === 'clear') return null;
  if (!isValidSemver(value)) throw failure('MIN_CLIENT_VERSION_INVALID', 'Provide a SemVer 2.0.0 version (e.g. 0.1.0) or clear.');
  return value;
}

// ---- email digests -------------------------------------------------------------------------
// Public `$admission` never holds a plaintext email. The host attests owner accounts with a
// salted digest only it can compute (`email:h1:<hex>` in `accounts`, `h1:<hex>` in the
// attestation). An email-bound invite stores `i1:<hex>` = HMAC(invite secret, email): only
// the inviter, the invitee's link and the host at redemption can compute or check it.
const INVITE_EMAIL_DOMAIN = 'tendriller/invite-email/v1:';
export async function inviteEmailDigest(secretBytes, email) {
  const key = await crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(INVITE_EMAIL_DOMAIN + String(email).trim().toLowerCase()));
  return `i1:${bytesToHex(new Uint8Array(mac))}`;
}

function buildAuthorityTopic(authority, identity, wrapKey, hostKey) {
  if (!authority || authority.mode === 'attested') return null;
  if (authority.mode === 'multisig') {
    const rawSigners = Array.isArray(authority.signers) ? authority.signers : [];
    const signers = [...new Set([identity.publicKey, ...rawSigners])];
    for (const s of signers) {
      if (!SIGNING.test(s ?? '')) throw failure('AUTHORITY_SIGNER_INVALID', `Invalid multisig signer key: ${s}`);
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
          members: {},
          openRead: authority.openRead !== false,
          openWrite: authority.openWrite !== false,
          // Host passes (`passes: { capabilities: ['writer'], maxAgeMs? }`) are signed by the host key.
          admission: authority.passes ? { hostKey, passes: authority.passes } : null,
          ...(authority.antiSpam ? { antiSpam: authority.antiSpam } : {}),
        },
      },
      privateLogDefault: false,
    };
  }
  throw failure('AUTHORITY_MODE_INVALID', 'Choose authority mode attested, multisig, or open.');
}

/**
 * Create a LogGenesis for a Tendriller page.
 * By default pins the host attestation key, owner admission accounts, and default owner-device
 * grant in the `$admission` roster's `admission` policy. Pass `authority: { mode: 'multisig' | 'open', ... }`,
 * `admission: null`, or a custom `topics.$admission` reducer to opt out of host-attested
 * admission completely. `signalPolicy` (`writers` by default, `readers` or `open`) sets who may
 * publish presence/live signals; the genesis also pins `agentGrant` so any member can admit an
 * attested owner agent. Every device independently verifies state before using it.
 * `paranoid: true` turns off every optimization that trades security for speed: each admission
 * needs an administrator, snapshot trust is `none` and fuel is `metered` (docs/design/PARANOID_MODE.md).
 * `fuel` (`metered` by default, or `trusted`; `FUEL_MODES`) sets the page's fuel tier: `metered`
 * meters every binding at `limits.maxFuel`; `trusted` (opt-in, never on paranoid pages) runs the
 * standard control bindings unmetered (as native jets) and puts the page's own pinned reducer
 * modules and packages on `$reducers.unmetered`, so only code added later or referenced by a
 * direct hash stays metered.
 */
/** Exact first-device proposal. Controllers endorse this same value; quorum is never bypassed. */
export function homeInitialDeviceCommand(genesis) {
  const policy = authorityPolicyOf(genesis);
  const members = genesis.initialTopics?.$admission?.members;
  const rows = keyedMapEntries(members ?? {});
  if (!policy || rows.length !== 1) throw failure('HOME_AUTHORITY_POLICY_INVALID');
  const member = rows[0][1];
  if (!policy.controllers.includes(member.publicKey)) throw failure('HOME_AUTHORITY_POLICY_INVALID');
  return { action: 'issue', epoch: 'root', grant: {
    nonce: bytesToHex(genesis.salt), publicKey: member.publicKey, wrapKey: member.wrapKey,
    capabilities: ['member'], audiences: 'any',
    outbox: ['invitations', 'messages'].map(channel => ({ channel, sources: 'self', destinations: 'any' })),
  } };
}

/** Retried with one persistent operation identity, including after an uncertain initialization reply. */
export async function initializeHomeAuthority(session) {
  const genesis = decodeLogGenesis(session.genesisBytes);
  if (!authorityPolicyOf(genesis) || outboxPolicyOf(genesis)?.authority !== 'self') return null;
  const command = homeInitialDeviceCommand(genesis);
  if (command.grant.publicKey !== session.identity.publicKey) return null;
  const id = authorityCommandId(session.logId, command);
  const view = await session.authority.view();
  const controllers = await session.authority.query({kind:'controllers'});
  if (controllers?.epoch === 'root' && !view?.votes?.[id]?.includes(session.identity.publicKey)) {
    const operationId = `home-initial-authority-${id}`;
    await session.device.store.put(`tendriller/home/initial-authority/${session.logId}`, encodeRecord({ operationId, command }));
    const result = await session.authority.endorse({ operationId, command });
    const outcome = await result.operation.materialized();
    if (outcome.outcome !== 'accepted') throw failure('HOME_AUTHORITY_ENDORSEMENT_REJECTED', outcome.rejectionCode);
  }
  return { generation: id, command, authorized: (await session.authority.query({ kind:'authorized', generation:id,
    publicKey:command.grant.publicKey, wrapKey:command.grant.wrapKey, target:session.logId, capability:'member' })) === true };
}

export async function createPageGenesis({
  identity, wrapKey, hostKey, accounts = [], paranoid = false, ownerGrant = DEFAULT_OWNER_GRANT,
  agentGrant = DEFAULT_AGENT_GRANT, subject = 'device', authority = undefined, authorityPolicy = undefined, outbox = undefined, groupPolicy = undefined, admission = undefined, privateLog = undefined, privateReducers = false,
  signalPolicy = 'writers', minClientVersion = undefined,
  privateReducerSeed: suppliedPrivateSeed, homeGovernance,
  fuel = undefined, limits = undefined, runtime, interpretation, executionEnvironment, consensus, wasmModule, imports, privateImports, packages, bundle, enableMounts, enableBranches = true, builders, topics, admissionSchedule, seals, keysPolicy, frozenReducers, salt,
}) {
  if (!SIGNING.test(identity?.publicKey ?? '') || !WRAP.test(wrapKey ?? '')) {
    throw failure('GENESIS_INPUT_INVALID');
  }
  if (typeof paranoid !== 'boolean') throw failure('GENESIS_INPUT_INVALID', 'paranoid takes true or false.');
  if (fuel !== undefined && !FUEL_MODES.includes(fuel)) throw failure('GENESIS_INPUT_INVALID', `fuel takes ${FUEL_MODES.join(' or ')}.`);
  if (paranoid && fuel === 'trusted') throw failure('GENESIS_INPUT_INVALID', 'A paranoid page meters every reducer: leave fuel unset or use metered.');
  if (paranoid && authority?.mode === 'open') throw failure('PARANOID_OPEN_PAGE', 'An open page admits anyone, so it cannot be paranoid.');
  // Every page is metered unless it opts into `trusted`; an open-write page should not (anyone's op
  // runs its code on every visitor's device).
  const fuelTier = fuel ?? 'metered';
  const mode = paranoid ? PARANOID_ON_LOG : 'attested';
  const builtAuthority = buildAuthorityTopic(authority, identity, wrapKey, hostKey);
  // A Tendriller-managed signal preset applies to attested and open pages; multisig pages and
  // custom `$admission` reducers keep their own signal rules.
  const callerAdmission = Boolean(topics && Object.hasOwn(topics, '$admission'));
  const minClient = minClientVersion === undefined ? undefined : validateMinClientVersion(minClientVersion);
  const signals = authority?.mode === 'multisig' || callerAdmission ? undefined : { rules: signalRules(signalPolicy) };
  // The built `$admission` state replaces Chronolog's seed, so it carries the history-admission
  // schedule itself (a signed-frontier closing policy on open-write pages, LOCAL_FIRST.md).
  const schedule = admissionSchedule?.map(entry => ({ effectiveAfterMs: Number(entry.effectiveAfterMs), policy: entry.policy }));
  const authorityState = builtAuthority?.topic.initialState
    ? { ...builtAuthority.topic.initialState, ...(paranoid ? { admission: { ...builtAuthority.topic.initialState.admission, mode: PARANOID_ON_LOG } } : {}), ...(signals ? { signals } : {}), ...(minClient ? { minClientVersion: minClient } : {}), ...(schedule ? { schedule } : {}) }
    : undefined;
  // The SQL-backed `source` repository is bound on first use (`createSourceRepo().init()`), so a
  // page that never stores source never needs SQLite to open.
  const baseTopics = { ...topics, $publications: pagePublicationBinding(topics?.$publications) };
  const resolvedTopics = builtAuthority && !callerAdmission
    ? { ...(baseTopics ?? {}), $admission: authorityState ? { ...builtAuthority.topic, initialState: authorityState } : builtAuthority.topic }
    : baseTopics;
  const resolvedPrivateLog = privateLog ?? builtAuthority?.privateLogDefault ?? true;
  const usePrivateReducers = Boolean(privateReducers && resolvedPrivateLog);
  let publicImports = imports;
  let publicPrivateImports = privateImports;
  let publicPackages = packages;
  let publicBundle = bundle;
  let publicTopics = resolvedTopics;
  let publicSeals = seals;
  if (suppliedPrivateSeed && (!resolvedPrivateLog || usePrivateReducers)) throw failure('GENESIS_INPUT_INVALID', 'A compiled private program seed requires a private log and cannot be combined with privateReducers.');
  let privateReducerSeed = suppliedPrivateSeed;
  if (usePrivateReducers) {
    const pubTop = {};
    const privTop = {};
    const isPublicEffectTopic = seed =>
      Boolean(seed && typeof seed === 'object' && seed.export === 'effects' && seed.closedImports === true &&
        typeof seed.module === 'string' && seed.module.startsWith('cas:'));
    for (const [name, seed] of Object.entries(resolvedTopics ?? {})) {
      if (name.startsWith('$') || isPublicEffectTopic(seed)) pubTop[name] = seed;
      else privTop[name] = seed;
    }
    // Keep any import or package referenced (directly or transitively) by a public `$*` control
    // topic in the public genesis partition so custom `$admission` / `$publications` overlays resolve.
    const {publicProgramClosure}=await import('./public-programs.mjs');
    const publicClosure=await publicProgramClosure({imports,packages,bundle,runtime,wasmModule,
      roots:[...Object.values(pubTop).map(seed=>seed?.module),interpretation?.module,consensus?.verifier?.module],
      resources:[...Object.values(pubTop).map(seed=>seed?.config),interpretation?.config,consensus?.config]});
    const publicControlSpecs=publicClosure.specs;
    const pubImp = {};
    const privImp = {};
    for (const [spec, src] of Object.entries(imports ?? {})) {
      if (spec.startsWith('chronolog/') || publicControlSpecs.has(spec)) pubImp[spec] = src;
      else privImp[spec] = src;
    }
    for (const [spec, src] of Object.entries(privateImports ?? {})) privImp[spec] = src;
    const pubPkg = {};
    const privPkg = {};
    for (const [spec, pkg] of Object.entries(packages ?? {})) {
      if (spec.startsWith('chronolog/') || publicControlSpecs.has(spec)) pubPkg[spec] = pkg;
      else privPkg[spec] = pkg;
    }
    let privSeals = undefined;
    if (seals) {
      const pubRed = (seals.reducers ?? []).filter(t => t.startsWith('$') || Object.hasOwn(pubTop, t));
      const privRed = (seals.reducers ?? []).filter(t => !t.startsWith('$') && !Object.hasOwn(pubTop, t));
      const pubPath = (seals.paths ?? []).filter(p => p.topic?.startsWith('$'));
      const privPath = (seals.paths ?? []).filter(p => !p.topic?.startsWith('$'));
      publicSeals = pubRed.length || pubPath.length ? { ...(pubRed.length ? { reducers: pubRed } : {}), ...(pubPath.length ? { paths: pubPath } : {}) } : undefined;
      if (privRed.length || privPath.length) privSeals = { ...(privRed.length ? { reducers: privRed } : {}), ...(privPath.length ? { paths: privPath } : {}) };
    }
    publicImports = Object.keys(pubImp).length ? pubImp : undefined;
    publicPrivateImports = undefined;
    publicPackages = Object.keys(pubPkg).length ? pubPkg : undefined;
    publicBundle = publicClosure.bundle;
    publicTopics = Object.keys(pubTop).length ? pubTop : undefined;
    if (Object.keys(privImp).length || Object.keys(privTop).length || Object.keys(privPkg).length || bundle !== undefined || privSeals !== undefined) {
      privateReducerSeed = {
        ...(Object.keys(privImp).length ? { imports: privImp } : {}),
        ...(Object.keys(privTop).length ? { topics: privTop } : {}),
        ...(Object.keys(privPkg).length ? { packages: privPkg } : {}),
        ...(bundle !== undefined ? { bundle } : {}),
        ...(privSeals !== undefined ? { seals: privSeals } : {}),
      };
    }
  }
  const governance = homeGovernance === undefined ? null : composeHomeGovernance({
    declaration:homeGovernance, authority:authorityPolicy, outbox, topics:publicTopics, imports:publicImports, interpretation, seals:publicSeals,
  });
  if (governance) {
    publicTopics = governance.topics;
    publicSeals = governance.seals;
    interpretation = governance.interpretation;
  }
  const customPerms = Boolean(publicTopics && Object.hasOwn(publicTopics, '$admission'));
  const customReplacesState = Boolean(customPerms && publicTopics.$admission?.initialState !== undefined);
  // A composable `$admission` overlay (`createAdmission({ base: attestedAdmission, ... })`) leaves
  // `initialState` unset and keeps host-attested policy whenever `hostKey` is present and `admission !== null`.
  const hostAttested = admission !== null && !customReplacesState && (!customPerms || SIGNING.test(hostKey ?? ''));
  if (hostAttested && !SIGNING.test(hostKey ?? '')) {
    throw failure('GENESIS_INPUT_INVALID');
  }
  const grant = hostAttested ? policyGrant(ownerGrant) : null;
  const resolvedAgentGrant = agentGrant ? { ...DEFAULT_AGENT_GRANT, ...agentGrant } : { ...DEFAULT_AGENT_GRANT };
  const created = await createLogGenesis({
    creator: {
      publicKey: identity.publicKey,
      wrapKey,
      ...(subject ? { subject } : {}),
      reader: true,
      writer: true,
      administrator: true,
      publisher: true,
    },
    privateLog: resolvedPrivateLog,
    ...(runtime === undefined ? {} : { runtime }),
    ...(interpretation === undefined ? {} : { interpretation }),
    ...(executionEnvironment === undefined ? {} : { executionEnvironment }),
    ...(consensus === undefined ? {} : { consensus }),
    ...(governance || authorityPolicy === undefined ? {} : {authority:authorityPolicy}),
    ...(governance || outbox === undefined ? {} : {outbox}),
    enableBranches,
    fuel: fuelTier,
    ...(limits === undefined ? {} : { limits }),
    ...(hostAttested
      ? { admission: { hostKey, mode, accounts: [...accounts], grant, agentGrant: resolvedAgentGrant, invites: [], ...(groupPolicy ? {groupPolicy} : {}) } }
      : {}),
    ...(signals === undefined || builtAuthority ? {} : { signalPolicy: signals }),
    ...(minClient === undefined || minClient === null || builtAuthority ? {} : { minClientVersion: minClient }),
    ...(publicImports === undefined ? {} : { imports: publicImports }),
    ...(publicPrivateImports === undefined ? {} : { privateImports: publicPrivateImports }),
    ...(publicPackages === undefined ? {} : { packages: publicPackages }),
    ...(publicBundle === undefined ? {} : { bundle: publicBundle }),
    ...(enableMounts === undefined ? {} : { enableMounts }),
    ...(builders === undefined ? {} : { builders }),
    ...(publicTopics === undefined ? {} : { topics: publicTopics }),
    ...(admissionSchedule === undefined ? {} : { admissionSchedule }),
    ...(publicSeals === undefined ? {} : { seals: publicSeals }),
    ...(keysPolicy === undefined ? {} : { keysPolicy }),
    ...(frozenReducers === undefined ? {} : { frozenReducers }),
    ...(salt === undefined ? {} : { salt }),
  });
  if (governance) {
    authorityPolicyOf(created.genesis);
    outboxPolicyOf(created.genesis);
  }
  return {
    logId: created.logId,
    genesis: created.genesis,
    genesisBytes: created.genesisBytes,
    casNodes: created.casNodes,
    epoch0Key: created.epoch0Key,
    ...(privateReducerSeed ? { privateReducerSeed } : {}),
  };
}

/**
 * Open or initialize a page's genesis on the host.
 * Every local record is keyed by the page's `applicationId`. The generated genesis and
 * epoch 0 key are retained locally BEFORE posting to the host so retries after an uncertain
 * network reply resend the exact same bytes. Only a genesis the host has confirmed opens
 * locally without the host; an unconfirmed creation intent never opens as a live log.
 */
export async function openPageGenesis({
  store, identity, wrapKey, peers, applicationId, create = true, prepareInitialReducers, subject = 'device', ownerGrant, agentGrant, authority,
  imports, privateImports, packages, bundle, runtime, interpretation, executionEnvironment, consensus, wasmModule, enableMounts, builders, topics, privateLog, privateReducers = false, privateReducerSeed,
  admissionSchedule, seals, keysPolicy, signalPolicy, minClientVersion, fuel, limits, paranoid, frozenReducers, salt, signal, authorityPolicy, homeAuthority, homeGovernance, outbox, groupPolicy,
}) {
  if (typeof applicationId !== 'string' || applicationId.length === 0) {
    throw failure('GENESIS_INPUT_INVALID', 'openPageGenesis requires the page applicationId.');
  }
  const readCached = async () => {
    const raw = await store?.get(GENESIS(applicationId));
    if (!raw) return null;
    const parsed = decodeRecord(raw);
    return parsed?.genesisBytes instanceof Uint8Array ? parsed : null;
  };

  // Local-first reopen: if this device already verified and cached an initialized genesis
  // for this application, open locally IMMEDIATELY without blocking on host network RTT.
  // Background participation / admission sync will catch up control ops asynchronously.
  const cached = await readCached();
  if (cached?.initialized === true) {
    const pending = await store.get(PENDING_REDUCERS(cached.logId));
    return {
      ...(pending?.length ? {privateReducerSeed:decodeRecord(pending)} : {}),
      logId: cached.logId,
      genesis: decodeLogGenesis(cached.genesisBytes),
      genesisBytes: cached.genesisBytes,
      casNodes: cached.casNodes ?? [],
      publicOps: cached.publicOps ?? [],
      checkpoints: cached.checkpoints ?? [],
      ...(cached.controlRevision ? { controlRevision: cached.controlRevision } : {}),
      // A store that never held history (the session decides) starts from this bundle.
      ...(cached.controlSnapshot instanceof Uint8Array ? { controlSnapshot: cached.controlSnapshot } : {}),
      epoch0Key: cached.epoch0Key,
      ...(cached.groupEpochKeys ? { groupEpochKeys: cached.groupEpochKeys } : {}),
      created: false,
      fromCache: true,
    };
  }

  let metadata = await peers.application({ bootstrap: true, signal });

  const sanitizeCas = (nodes = []) => nodes.map(n => ({
    hash: n.hash,
    bytes: n.bytes,
    ...(n.partition ? { partition: n.partition } : {}),
  }));

  // The genesis, the nodes it needs, the history evidence and the epoch 0 key: not the control ops,
  // snapshot or lockbox nodes, which grow with members and rotations. The session stores those with
  // its other facts on open; a cached reopen catches up whatever it lacks.
  const persistCached = async record => {
    const clean = {
      initialized: Boolean(record.initialized),
      logId: record.logId,
      genesisBytes: record.genesisBytes,
      casNodes: sanitizeCas(record.genesis ? genesisCasNodes(record.genesis, record.casNodes ?? []) : record.casNodes),
      checkpoints: record.checkpoints ?? [],
      ...(record.controlRevision ? { controlRevision: record.controlRevision } : {}),
      ...(record.epoch0Key instanceof Uint8Array ? { epoch0Key: record.epoch0Key } : {}),
      ...(record.groupEpochKeys ? { groupEpochKeys: record.groupEpochKeys } : {}),
    };
    const encoded = encodeRecord(clean);
    await store?.put(GENESIS(applicationId), encoded);
    // Once initialized the page may be addressed by its log id; that record is this log's own.
    if (clean.logId !== applicationId) await store?.put(GENESIS(clean.logId), encoded);
  };

  const openHostedGenesis = async (hosted, retained) => {
    const genesisBytes = authorityRecordBytes(hosted.genesis, 1024 * 1024);
    const genesis = decodeLogGenesis(genesisBytes);
    const logId = bytesToHex(genesisLogId(genesisBytes));
    if (hosted.homeSetup) {
      const proof = decode(hosted.initializationProof);
      await verifyRecord(HOME_INITIALIZATION_DOMAIN, proof);
      const expected = homeInitializationPayload(hosted.homeSetup, logId);
      if (hosted.homeSetup.applicationId !== applicationId || Object.keys(proof.payload).sort().join(',') !== 'applicationId,logId,pageId,scope' ||
          Object.entries(expected).some(([key,value]) => proof.payload[key] !== value) ||
          (!validHomeOutbox(outboxPolicyOf(genesis)) || !validHomeAuthorityPolicy(hosted.homeSetup, authorityPolicyOf(genesis), proof.signer))) throw failure('HOME_INITIALIZATION_CONFLICT');
    }
    const synced = hosted.control;
    if (!synced) throw failure('BOOTSTRAP_CONTROL_MISSING', 'The host returned genesis without its public control bundle.');
    const casNodes = (synced.casNodes ?? []).map(n => ({ hash: n.hash, bytes: hexToBytes(n.bytes), partition: 'public' }));
    const publicOps = (synced.publicOps ?? []).map(r => authorityRecordBytes(r, 256 * 1024));
    const checkpoints = (synced.checkpoints ?? []).map(r => decodeRecord(authorityRecordBytes(r, 256 * 1024)));
    const controlRevision = typeof synced.revision === 'string' ? synced.revision : undefined;
    // A member-sealed control candidate: the session verifies the covered original history
    // before using any candidate state.
    const controlSnapshot = synced.snapshot?.bundle ? authorityRecordBytes(synced.snapshot.bundle, 8 * 1024 * 1024) : undefined;
    const privateReducerSeed = retained?.logId === logId && retained.privateReducerSeed;
    if (privateReducerSeed) await store?.put(PENDING_REDUCERS(logId), encodeRecord(privateReducerSeed));
    const opened = {
      ...(privateReducerSeed ? {privateReducerSeed} : {}),
      logId, genesis, genesisBytes, casNodes, publicOps, checkpoints,
      ...(controlRevision ? { controlRevision } : {}),
      ...(controlSnapshot ? { controlSnapshot, controlSnapshotOps: Number(synced.snapshot.opCount) || 0 } : {}),
      epoch0Key: retained?.logId === logId ? retained.epoch0Key : undefined,
      ...(retained?.logId === logId && retained.groupEpochKeys ? { groupEpochKeys: retained.groupEpochKeys } : {}),
      created: false,
    };
    await persistCached({ ...opened, initialized: true });
    return opened;
  };

  if (metadata.genesis !== null) return openHostedGenesis(metadata, cached);

  if (!create) throw failure('PAGE_UNINITIALIZED', 'The page creator has not initialized its data yet.');
  let intent = cached;
  if (!intent) {
    intent = await createPageGenesis({
      identity,
      wrapKey: wrapKey.publicKey,
      hostKey: metadata.hostAttestationKey,
      accounts: metadata.admissionAccounts,
      ownerGrant,
      ...(agentGrant === undefined ? {} : { agentGrant }),
      subject,
      authority,
      homeGovernance,
      authorityPolicy: metadata.homeSetup ? homeAuthorityPolicy(metadata.homeSetup,identity.publicKey,homeAuthority) : authorityPolicy,
      outbox: metadata.homeSetup ? {format:'chronolog-outbox/v1',authority:'self',channels:['invitations','messages']} : outbox,
      groupPolicy: metadata.homeSetup?.organizationGroup ? {rules:[{group:metadata.homeSetup.organizationGroup,role:'writer'}]} : groupPolicy,
      imports,
      privateImports,
      packages,
      bundle,
      runtime,
      interpretation,
      executionEnvironment,
      consensus,
      wasmModule,
      enableMounts,
      builders,
      topics,
      privateLog,
      privateReducers,
      privateReducerSeed,
      ...(prepareInitialReducers ? await prepareInitialReducers() : {}),
      admissionSchedule,
      seals,
      keysPolicy,
      ...(signalPolicy === undefined ? {} : { signalPolicy }),
      ...(minClientVersion === undefined ? {} : { minClientVersion }),
      ...(fuel === undefined ? {} : { fuel }),
      ...(limits === undefined ? {} : { limits }),
      // Unset: the owner account's default for new pages, which the host also enforces.
      ...(paranoid !== undefined ? { paranoid } : metadata.paranoidRequired === true ? { paranoid: true } : {}),
      frozenReducers,
      salt,
    });
    await store?.put(GENESIS(applicationId), encodeRecord({
      initialized: false,
      logId: intent.logId,
      genesisBytes: intent.genesisBytes,
      casNodes: sanitizeCas(intent.casNodes),
      ...(intent.epoch0Key instanceof Uint8Array ? { epoch0Key: intent.epoch0Key } : {}),
      ...(intent.privateReducerSeed ? { privateReducerSeed: intent.privateReducerSeed } : {}),
    }));
  }
  const setup=metadata.homeSetup;
  if (setup) {
    const expected=homeAuthorityPolicy(setup,identity.publicKey,homeAuthority);
    const actual=authorityPolicyOf(intent.genesis ?? decodeLogGenesis(intent.genesisBytes));
    if (actual?.format!==expected.format || actual.threshold!==expected.threshold || !Array.isArray(actual.controllers) || actual.controllers.length!==expected.controllers.length || actual.controllers.some((key,index)=>key!==expected.controllers[index])) throw failure('HOME_AUTHORITY_RUNTIME_REQUIRED','This Home requires its explicitly selected controller authority and pinned governance composition.');
  }
  if (setup && !intent.initializationProof) {
    intent.initializationProof=record(await signRecord(HOME_INITIALIZATION_DOMAIN,homeInitializationPayload(setup,intent.logId),identity));
    await store?.put(GENESIS(applicationId),encodeRecord({initialized:false,logId:intent.logId,genesisBytes:intent.genesisBytes,casNodes:sanitizeCas(intent.casNodes),
      ...(intent.epoch0Key ? {epoch0Key:intent.epoch0Key}:{}),...(intent.privateReducerSeed ? {privateReducerSeed:intent.privateReducerSeed}:{}),initializationProof:intent.initializationProof}));
  }
  const initializationProof=intent.initializationProof;
  try {
    metadata = await peers.initialize({
      ...(initializationProof ? {initializationProof} : {}),
      genesis: authorityRecord(intent.genesisBytes),
      // Genesis is public, but its accompanying CAS may contain private reducer
      // sources or forked application data. Those travel only over encrypted sync.
      casNodes: intent.casNodes.filter(n => n.partition !== 'private').map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    });
  } catch (error) {
    if (!conflict(error)) throw error;
    metadata = await peers.application({ bootstrap: true, signal });
  }
  const genesisBytes = authorityRecordBytes(metadata.genesis, 1024 * 1024);
  const genesis = decodeLogGenesis(genesisBytes);
  const logId = bytesToHex(genesisLogId(genesisBytes));
  const created = logId === intent.logId;
  if (!created && setup) throw failure('HOME_INITIALIZATION_CONFLICT','Another device initialized this Home with a different genesis. Reload to review its established controllers.');
  if (!created) return openHostedGenesis(metadata, cached);
  if (intent.privateReducerSeed) await store?.put(PENDING_REDUCERS(logId), encodeRecord(intent.privateReducerSeed));
  await persistCached({
    initialized: true,
    logId,
    genesisBytes,
    genesis,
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
    ...(intent.privateReducerSeed ? { privateReducerSeed: intent.privateReducerSeed } : {}),
    ...(metadata.seededVersion ? { seededVersion: metadata.seededVersion } : {}),
  };
}

/**
 * Install encrypted application reducers (and optional private seals) into `chronolog.reducers.<group>`
 * on a private page, keeping all app schemas, topic names, and reducer code out of public `$reducers`
 * and `control_cas`. Safe to retry (idempotent via `operationId`).
 */
export async function installPrivateReducers(session, seed, { group = 'default', operationId = 'init-private-reducers', peers, signal } = {}) {
  if (!seed || !session) return { installed: false };
  const { planPrivateReducerSync } = await import('@chronolog/peer-session/kernel');
  const topic = privateReducersTopic(group);
  const current = await Promise.resolve(session.topic?.(topic));
  const cleanTopics = {};
  for (const [name, binding] of Object.entries(seed.topics ?? {})) {
    const { initialState: _ignored, ...rest } = binding ?? {};
    cleanTopics[name] = rest;
  }
  const plan = await planPrivateReducerSync({
    current: current ?? null,
    imports: seed.imports,
    packages: seed.packages,
    bundle: seed.bundle,
    topics: cleanTopics,
  });
  const unmetered = seed.unmetered?.filter(ref => !(current?.unmetered ?? []).includes(ref)) ?? [];
  const input = unmetered.length ? { ...plan.input, unmetered: { add: unmetered } } : plan.input;
  let installed = false;
  if (input !== null) {
    if (typeof session.currentEpoch === 'function' && (await Promise.resolve(session.currentEpoch(group))) < 0 && typeof session.rotateEpoch === 'function') {
      await session.rotateEpoch();
    }
    const op = await session.submit({
      operationId,
      awaitMaterialized: true,
      updates: [{ topic, input }],
    });
    const outcome = await op.materialized();
    if (outcome.outcome !== 'accepted') {
      throw failure('PRIVATE_REDUCERS_INSTALL_FAILED', `Installing private reducers failed (${outcome.rejectionCode ?? outcome.outcome})`);
    }
    installed = true;
  }
  if (seed.seals && typeof session.seal === 'function') {
    const sealOp = await session.seal({ ...seed.seals, operationId: `${operationId}:seals` });
    const outcome = await sealOp.materialized();
    if (outcome.outcome !== 'accepted') {
      throw failure('PRIVATE_REDUCERS_SEAL_FAILED', `Protecting private reducers failed (${outcome.rejectionCode ?? outcome.outcome})`);
    }
  }
  if (peers) {
    // The local commit is durable. The shared sync link can upload it when the host returns.
    await synchronizeHost(session, peers).catch(() => {});
  }
  if (group === 'default' && operationId === 'init-private-reducers' && session.device?.store) {
    const store = session.device.store, key = PENDING_REDUCERS(session.logId);
    if (store.delete) await store.delete(key);
    else await store.put(key, new Uint8Array());
  }
  return { installed, changedImports: plan.changedImports, changedTopics: plan.changedTopics };
}

/** Whether this device store never opened the page `applicationId` (no initialized genesis cached). */
export async function isFirstVisit({ store, applicationId }) {
  const cached = await store?.get(GENESIS(applicationId));
  return !(cached && decodeRecord(cached)?.initialized === true);
}

/** A fresh, single-use enrollment proof: this device's keys, signed by its own identity. */
const enrollmentProof = ({ pageId, identity, wrapKey, now = () => Date.now() }) => signRecord(ENROLLMENT_REQUEST_DOMAIN, {
  applicationId: pageId,
  publicKey: identity.publicKey,
  wrapKey,
  issuedAt: now(),
  nonce: randomHex(16),
}, identity);

/**
 * Enroll a never-opened browser device at the very start of its first boot, in parallel with
 * the Worker start, the genesis bootstrap and the control-log merge. The proof needs only the
 * device's identity and wrap keys and the page id from its configuration (`applicationId`, the
 * host's selection id), not control state. Resolves to the host's answer (`{ attestation }`), or
 * null when this device already opened the page (its genesis is cached: a warm visit, whose
 * admission controller decides whether to attest) or the request failed. Pass the promise to
 * `createAdmission({ enrollment })`, which verifies the attestation once genesis pins the host
 * key and otherwise enrolls as usual. Never rejects.
 */
export async function enrollEarly({ store, identity, wrapKey, peers, applicationId, now } = {}) {
  try {
    if (!await isFirstVisit({ store, applicationId })) return null;
    mark('admission:enroll-early');
    const proof = await enrollmentProof({ pageId: applicationId, identity, wrapKey, now });
    const result = await span('admission:enroll-early:request', () => peers.enroll(record(proof)));
    return result?.attestation ? { attestation: result.attestation } : null;
  } catch { return null; }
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

/** Match Chronolog's device pre-authorization rule when an account delegates to a source log. */
function observationRequired(admission, payload) {
  return payload.subject !== 'agent' && Object.values(admission?.observationSources ?? {})
    .some(policy => policy?.accountId === payload.accountId);
}

/**
 * The role an account already holds through its admitted devices (Chronolog's std admission
 * pre-authorizes exactly this for another device of the account), or null: the grant of its
 * highest-ranked member device (administrator > writer > reader, then publisher, then public key).
 * Only devices whose recorded host attestation names the account count; an account whose devices
 * were all removed holds none.
 */
const grantRoleName = grant => grant.administrator ? 'admin' : grant.writer ? 'writer' : 'reader';
/** A device key as people compare it on two screens: the first 16 hex digits in groups of four. */
export const deviceFingerprint = publicKey => (publicKey.slice(0, 16).match(/.{4}/g) ?? []).join(' ');

function accountDeviceGrant(members, accountId) {
  if (typeof accountId !== 'string' || !accountId) return null;
  const rank = m => (m.administrator ? 3 : m.writer ? 2 : m.reader ? 1 : 0);
  let best = null;
  for (const m of members ?? []) {
    const rec = m?.attested;
    if (!m.reader || rec?.accountId !== accountId || rec.subject !== 'device' || (m.subject || 'device') !== 'device' ||
        rec.attestation?.payload?.publicKey !== m.publicKey) continue;
    if (!best || rank(m) > rank(best) || (rank(m) === rank(best) &&
        (Boolean(m.publisher) > Boolean(best.publisher) || (Boolean(m.publisher) === Boolean(best.publisher) && m.publicKey < best.publicKey)))) best = m;
  }
  return best ? {
    reader: true, writer: Boolean(best.writer), administrator: Boolean(best.administrator), publisher: Boolean(best.publisher),
    ...(Array.isArray(best.scopes) && best.scopes.length ? { scopes: [...best.scopes].sort() } : {}),
  } : null;
}

const GROUP_RULE_RANK = Object.freeze({ reader: 1, writer: 2, admin: 3 });

/**
 * The best on-log `groupPolicy` rule an attestation's host-attested `groups` match (highest role),
 * or null. Groups come only from the signed attestation, never from the newcomer.
 */
function attestedGroupRule(admission, payload) {
  const rules = Array.isArray(admission?.groupPolicy?.rules) ? admission.groupPolicy.rules : [];
  const held = new Set(Array.isArray(payload?.groups) ? payload.groups.filter(g => typeof g === 'string') : []);
  let best = null;
  for (const rule of rules) {
    if (!rule || typeof rule.group !== 'string' || !held.has(rule.group.toLowerCase()) || !GROUP_RULE_RANK[rule.role]) continue;
    if (!best || GROUP_RULE_RANK[rule.role] > GROUP_RULE_RANK[best.role]) best = rule;
  }
  return best;
}

/** How long each admitter ranked below the first waits, per rank, before admitting an arrival itself. */
export const ADMISSION_STANDBY_MS = 400;

/**
 * This member's place among the online members that could admit `arrivingKey` (0: it admits at
 * once). Every member computes the same order, without a message: ascending SHA-256 of the
 * arriving key followed by the member's key (hex text), so each arrival has its own, uniformly
 * drawn first admitter. The others wait `rank * ADMISSION_STANDBY_MS` and stand down when the
 * admission has appeared meanwhile; a first admitter that is offline or slow only delays.
 */
export async function admissionRank(arrivingKey, self, candidates = []) {
  const ids = [...new Set([...candidates, self])].filter(id => id !== arrivingKey);
  if (ids.length < 2) return 0;
  const encoder = new TextEncoder();
  const scored = await Promise.all(ids.map(async id => {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(`${arrivingKey}${id}`)));
    return [id, Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')];
  }));
  scored.sort((a, b) => a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return scored.findIndex(([id]) => id === self);
}

/**
 * Unified admission controller for one open session (browser device or native agent).
 * Syncs public-control ops (`$admission`, `$keys`, `$seals`, `$publications`) with the
 * blind host, submits host-attested enrollment requests when not yet admitted, and lets
 * administrators admit/remove/rotate members atomically via `session.admitMember` / `session.removeMember`.
 */
export function createAdmission(session, {
  peers, wrapKey = session.device?.wrapKey, store, subject = 'device', now = () => Date.now(),
  // When this controller contacts the host is the session's sync scheduler's (`sync-scheduler.mjs`):
  // it owns the `control` and `admissions` scopes. A waiting device's rounds are the scheduler's
  // bounded `awaiting` fallback (1 s doubling to 5 s for two minutes, then once a minute, after 15 minutes every 5 min;
  // `awaitingFallbackDelay`), shared with participation's. `waitingIntervalMs` (and, once a host
  // push was observed, `pushedWaitingIntervalMs`) replace that schedule by a fixed one (tests;
  // 0: none). Members never poll: an idle page makes no host requests (`memberIntervalMs` > 0 is
  // a test-only member fallback). They re-read on host pushes and whenever the discovery socket
  // (re)connects. A push a member silently missed is covered by the waiting device (which is not
  // idle): it re-presents its attestation at `nudgeIntervalMs` (doubling to
  // `maxNudgeIntervalMs`), which bumps the host's admissions revision and pushes members again.
  memberIntervalMs = 0, waitingIntervalMs, pushedWaitingIntervalMs,
  nudgeIntervalMs = 15_000, maxNudgeIntervalMs = 120_000, onEvent = () => {}, onEpochRotated = null,
  initialControlRevision = null,
  // `enrollEarly(...)`'s promise: the attestation this device requested at boot, used by its first pass.
  enrollment = null,
  // Once the verified log shows this device removed, the confirming control syncs run this
  // soon (not at the next scheduled poll), doubling to `maxRemovalConfirmDelayMs` while the
  // host fails, and never sooner than a host Retry-After (a scheduler `control` mark at that time).
  removalConfirmDelayMs = 250, maxRemovalConfirmDelayMs = 4_000,
  // Delay of the background admission-metadata index after a member's host sync (a scheduler task).
  indexDelayMs = 1_000,
} = {}) {
  const identity = session.device.identity;
  const applicationId = session.logId ?? session.applicationId;
  const hasControllerAuthority = Boolean(session.genesis?.initialTopics?.$reducers?.topics?.$authority);
  const readControllerAuthority = () => hasControllerAuthority ? session.authority.view() : Promise.resolve(null);
  // Access and settledness of this device, from Chronolog's status and revision only.
  const readiness = readinessOf(session);
  const listeners = new Set();
  const lifetime = new AbortController();
  const scheduler = schedulerOf(session);
  let attestation = null, invite = null, inviteLoaded = false, ticking = false, closed = false;
  // The host's Retry-After on the last failed pass (ms), and the next removal-confirmation delay.
  // The last failed pass's error (its `retryAfterMs` backs the scheduler off) and the pending
  // removal confirmation's due time.
  let retryAfterMs = 0, removalConfirmDelay = removalConfirmDelayMs, lastFailure = null, confirmDueAt = Infinity;
  let pushed = false, deferredNotification, adminReadCapable = false;
  const revisions = createHostRevisionTracker();
  // One roster snapshot per materialized revision: every read inside a pass shares it,
  // and the next revision (including this controller's own writes) re-evaluates it.
  let rosterMemo = null, rosterRevision = null;
  const roster = () => {
    const revision = session.revision?.() ?? null;
    if (rosterMemo === null || revision === null || revision !== rosterRevision) {
      rosterMemo = session.admission.roster();
      rosterRevision = revision;
    }
    return rosterMemo;
  };
  // A confirmed removal is on-log: an administrator-signed `removeMember` records the key in
  // `$admission.admission.removed`, and readmission clears it. Never inferred from a host reply.
  const removedOnLog = () => !session.isMember(identity.publicKey) &&
    (roster().admission?.removed ?? []).includes(identity.publicKey);
  let wasMember = session.isMember(identity.publicKey) || removedOnLog();
  // Completed host control syncs in a row after which the verified log still showed this
  // device removed. One is not enough: the sync that delivered the removal may not yet
  // have delivered a later readmission.
  let removalSyncs = 0;
  let mailboxRefusedAsRemoved = false;
  let known = new Set((roster().members ?? []).filter(m => m.reader || m.writer || m.administrator).map(m => m.publicKey));
  // Membership notices ("new device signed in", "removed") compare against a baseline. A device
  // that opens as a member has one (its stored roster). A device that is not a member yet (a new
  // browser, or the same browser at the page's other origin) learns the existing members only as
  // it catches up: announcing them would greet every sign-in with "new device" notices for the
  // owner's own devices and agent. Its baseline is taken silently from the first completed
  // control sync after which it is a member.
  let membershipBaselined = wasMember && !removedOnLog();
  let seenPending = new Set();
  let seenRejected = new Set();
  // Genesis `$admission.members` is a map keyed (and canonically sorted) by public key, so
  // key order never names the creator. A Tendriller genesis seeds only the creator; a genesis
  // with several members names no creator.
  const genesisMembers = Object.keys(session.genesis?.initialTopics?.$admission?.members ?? {});
  const creatorKey = genesisMembers.length === 1 ? genesisMembers[0] : null;
  const admittedMeta = new Map();
  const seenMetaOps = new Set();
  // Public facts arrived since admission metadata was last indexed (host sync or peers).
  let metaDirty = true;
  const stopFactsWatch = typeof session.onFacts === 'function' ? session.onFacts(() => { metaDirty = true; }) : () => {};
  let notices = [], pending = [], lastError = null, lastReportedError = null;
  let state = snapshot();

  async function indexPublicOpsMeta(rawOps) {
    if (!Array.isArray(rawOps) || !rawOps.length) return false;
    const hostKey = roster().admission?.hostKey;
    let updated = false;
    for (const raw of rawOps) {
      if (!(raw instanceof Uint8Array)) continue;
      // Every sync passes all public ops; only verify (ML-DSA-65) ops not indexed yet.
      let decoded, opId, verified;
      try { decoded = decodeSignedOperation(raw); opId = bytesToHex(operationIdDigest(decoded.coreBytes)); } catch { continue; }
      if (seenMetaOps.has(opId)) continue;
      try { verified = await verifySignedOperation(decoded); } catch { continue; }
      seenMetaOps.add(opId);
      const activation = Number(verified.core.authorTimestampMs);
      for (const upd of verified.core.updates ?? []) {
        if (upd?.topic !== '$admission' || upd?.input?.action !== 'setMember') continue;
        const att = upd.input.attestation;
        const payload = att?.payload;
        if (!payload || typeof payload.publicKey !== 'string') continue;
        if (hostKey) {
          if (!await verifyHostAttestationV2(att, hostKey, { logId: applicationId, atMs: activation })) continue;
        }
        admittedMeta.set(payload.publicKey, {
          ...(typeof payload.accountId === 'string' ? { accountId: payload.accountId } : {}),
          ...(typeof payload.inviteId === 'string' ? { inviteId: payload.inviteId } : {}),
          via: payload.inviteId ? 'invite' : 'attested',
          ...(Number.isFinite(activation) && activation > 0 ? { activation } : {}),
        });
        updated = true;
      }
    }
    return updated;
  }

  // Invite redemptions are derived from the signed admissions on the log (accounts whose
  // admitting attestation named the invite), never from a mutable counter in `$admission`.
  function inviteRedemptions(inviteId) {
    const accounts = new Set();
    for (const meta of admittedMeta.values()) if (meta.inviteId === inviteId && meta.accountId) accounts.add(meta.accountId);
    return accounts;
  }

  function snapshot() {
    const perms = roster();
    const epoch = session.currentEpoch();
    const admission = perms.admission ?? {};
    const authorityMode = perms.mode ?? 'attested';
    const rawMembers = (Array.isArray(perms.members) ? perms.members : [])
      .filter(m => m.reader || m.writer || m.administrator);
    const members = rawMembers.map(m => {
      const meta = admittedMeta.get(m.publicKey);
      const isCreator = m.publicKey === creatorKey;
      return Object.freeze({
        ...m,
        ...(meta?.accountId ? { accountId: meta.accountId } : {}),
        ...(meta?.inviteId ? { inviteId: meta.inviteId } : {}),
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
    const canRead = me !== null ? me.reader === true : reads(readiness.value.access);
    const canWrite = me !== null ? (me.writer === true || me.administrator === true) : session.isWriter(identity.publicKey);
    const isAdmin = me !== null ? me.administrator === true : session.isAdministrator(identity.publicKey);
    const hasKey = !isPrivate || (epoch < 0 ? isAdmin && genesisMembers.includes(identity.publicKey) : session.hasEpochKey(epoch));
    const phase = closed ? 'closed'
      : (!isPrivate && canRead) ? 'admitted'
      : !canRead && !canWrite && !isAdmin ? (wasMember ? 'removed' : paranoidOf(admission) ? 'waiting-approval' : 'waiting-admission')
        : !hasKey ? 'waiting-keys' : 'admitted';
    const invites = (admission.invites ?? []).map(item => Object.freeze({
      ...item,
      redemptions: inviteRedemptions(item.inviteId).size,
      expired: now() >= item.expiresAtMs,
    }));
    // Confirmed removal: phase `removed`, this key on the verified on-log removed list, and the
    // host agreeing: two consecutive completed control syncs, or a host refusal of this
    // principal's mailbox as a non-reader (`hostRefusedAsRemoved`). Pages wipe local data only on this.
    const selfRemoved = phase === 'removed' && removedOnLog() && (removalSyncs >= REMOVAL_CONFIRMATIONS || mailboxRefusedAsRemoved);
    const blockedAuthors = Object.freeze(Array.isArray(perms.blockedAuthors) ? [...perms.blockedAuthors] : []);
    // Passkey keyrings (reader-only members whose keys a passkey derives), and whether this
    // waiting device may self-admit through one: an attested private page outside paranoid mode.
    const keyrings = Object.freeze(members.filter(isKeyringMember).map(m => Object.freeze({ publicKey: m.publicKey, scope: keyringScopeOf(m) })));
    const keyringPolicy = isPrivate && authorityMode === 'attested' && Boolean(admission.hostKey) && !paranoidOf(admission);
    // A waiting device of an account that is already a member joins at that account's role: by
    // any online member, or (paranoid) by one administrator approval.
    const sharingSources=Object.values(admission.observationSources ?? {});
    const sharingAccount=sharingSources.length>0 && (!attestation?.payload?.accountId || sharingSources.some(p=>p.accountId===attestation.payload.accountId));
    const ownAccountGrant = me === null ? accountDeviceGrant(rawMembers, attestation?.payload?.accountId) : null;
    return Object.freeze({
      phase,
      logId: applicationId,
      /** This device's key as people compare it before approving (groups of four hex digits). */
      fingerprint: deviceFingerprint(identity.publicKey),
      /** While waiting: the role this device's account already holds here (`reader`/`writer`/`admin`), or null. */
      accountRole: ownAccountGrant ? grantRoleName(ownAccountGrant) : null,
      /** An administrator declined (removed) this device before it was ever admitted. */
      denied: me === null && !wasMember && removedOnLog(),
      keyrings,
      /** A passkey this page knows (a keyring member) could let this waiting device in now. */
      homeRecoveryEnabled: hasControllerAuthority && rawMembers.some(m => isKeyringMember(m) && m.reader && keyringScopeOf(m) === 'recovery'),
      keyringUnlock: keyringPolicy && keyrings.some(k => k.scope !== 'recovery') && phase === 'waiting-admission',
      passkeyUnlock: keyringPolicy && !sharingAccount && keyrings.some(k=>k.scope!=='recovery') && phase==='waiting-admission',
      canConnectHome: phase === 'admitted' && isAdmin && isPrivate && authorityMode === 'attested' &&
        !paranoidOf(admission) && Boolean(admission.accounts?.length) && session.keysPolicy?.()?.history !== 'from-join',
      /** Configured receive route; its current source proof is still checked at unlock. */
      homeSharing: sharingSources.length>0 && Object.values(session.topic('$keys')?.receiveBridges ?? {}).some(row=>!row.revoked && admission.observationSources?.[row.bridge.source]),
      /** This administrator device can set up passkey unlock (attested private page, not paranoid, flat keys). */
      keyringEnroll: keyringPolicy && isAdmin && hasKey && session.keysPolicy?.()?.distribution !== 'tree',
      authorityMode,
      privateLog: isPrivate,
      openRead,
      openWrite,
      canRead,
      canWrite,
      blockedAuthors,
      publicKey: identity.publicKey,
      wrapKey: wrapKey.publicKey,
      /** This device's own key is in the verified on-log `$admission.admission.removed` list. */
      selfRemoved,
      subject,
      /** Paranoid mode (docs/design/PARANOID_MODE.md): every admission needs an administrator, no snapshot is trusted. */
      paranoid: paranoidOf(admission),
      accounts: [...(admission.accounts ?? [])],
      ownerGrant: Object.freeze({ ...(admission.grant ?? DEFAULT_OWNER_GRANT) }),
      agentGrant: Object.freeze(onLogGrant(admission.agentGrant, KERNEL_AGENT_DEFAULT)),
      signalPolicy: signalPolicyPreset(session.topic?.('$admission')?.signals),
      minClientVersion: minClientVersionOf(session.topic?.('$admission')),
      clientUpgradeRecommended: session.status?.clientUpgradeRecommended ?? null,
      /**
       * The op this replica's materialization halted at (an unmetered reducer ran past the local
       * watchdog; later ops wait), or null. An administrator skips it with `admission.quarantine`.
       */
      stuck: stuckOf(session.status),
      epoch,
      administrator: isAdmin,
      canAdmit: isAdmin && hasKey,
      members,
      pending: [...pending],
      invites,
      notices: [...notices],
      attestationExpiresAt: attestation?.payload.expiresAtMs ?? null,
      error: lastError,
    });
  }

  const emit = () => {
    state = snapshot();
    // First-time phase milestones of this device (boot timeline).
    if (state.phase !== 'closed') markOnce(`admission:phase:${state.phase}`);
    if (state.canWrite && state.phase === 'admitted') markOnce('admission:can-write');
    for (const listener of listeners) { try { listener(state); } catch {} }
  };
  const notice = value => {
    // One device is announced once: the admitting device's notice (with label and route) and
    // membership observation of the same admission merge, keeping the richer one in place.
    if (value.kind === 'new-device') {
      const index = notices.findIndex(n => n.kind === 'new-device' && n.publicKey === value.publicKey && now() - n.at < 60_000);
      if (index >= 0) {
        if (value.label === undefined && value.via === undefined) return;
        const merged = Object.freeze({ ...notices[index], ...value });
        notices = notices.map((n, i) => i === index ? merged : n);
        onEvent(merged);
        return;
      }
    }
    const entry = Object.freeze({ id: randomHex(8), at: now(), ...value });
    notices = [...notices, entry].slice(-20);
    onEvent(entry);
  };
  // `status.stuck` changes re-emit the admission state.
  let stuckSeen = null;
  function observeStuck(status) {
    const next = status?.stuck?.opId ?? null;
    if (next === stuckSeen) return false;
    stuckSeen = next;
    if (next !== null) mark('admission:stuck', { topic: status.stuck.topic, method: status.stuck.method });
    return true;
  }
  // A snapshot bundle a replay (or an audit) disproved: one notice per bundle, with a stable id
  // so a dismissed notice stays dismissed across reloads. The session already discarded it.
  const rejectedSnapshots = new Set();
  function observeSnapshotRejections(status) {
    let added = false;
    for (const rejection of status?.snapshotRejections ?? []) {
      const key = `${rejection.sealer}:${rejection.frontier?.stateRoot}:${rejection.frontier?.historyDigest}`;
      if (rejectedSnapshots.has(key)) continue;
      rejectedSnapshots.add(key);
      const sealer = String(rejection.sealer ?? '');
      // The devices view's label for the member (`snapshot()` fills in defaults), if it is one.
      const label = (state?.members ?? []).find(m => m.publicKey === sealer)?.label ?? null;
      notice({
        id: `snapshot-${sealer.slice(0, 16)}-${String(rejection.frontier?.stateRoot ?? '').slice(0, 16)}`,
        kind: 'snapshot-rejected', publicKey: sealer, label, reason: rejection.reason, trusted: rejection.trusted === true,
        frontier: { opCount: rejection.frontier?.opCount ?? null, stateRoot: rejection.frontier?.stateRoot ?? null },
      });
      mark('admission:snapshot-rejected', { trusted: rejection.trusted === true });
      added = true;
    }
    return added;
  }

  async function loadInvite() {
    if (inviteLoaded) return;
    inviteLoaded = true;
    const saved = await store?.get(INVITE(applicationId));
    if (saved) invite = decodeRecord(saved);
  }

  // Public control facts move only over the session's shared sync-v3 link (`host-sync.mjs`). A
  // round's first control sync is shared with every owner of the round (`ctx.once`); a critical
  // sync never waits for a running round's mailbox (a control pass instead).
  const syncWithHost = ctx => span('admission:control-sync', () => syncWithHostOnce(ctx));
  async function syncWithHostOnce(ctx) {
    const request = () => synchronizeHost(session, peers, { critical: true });
    let result;
    try { result = await span('admission:control-sync:request', () => ctx ? ctx.once('host-round', request) : request()); }
    catch (error) {
      // The host refused this principal's mailbox as a non-reader: remember the definitive refusal
      // even if the removal control op is still finishing background materialization.
      if (hostRefusedAsRemoved(error)) {
        mailboxRefusedAsRemoved = true;
        if (removedOnLog()) { removalSyncs = REMOVAL_CONFIRMATIONS; return; }
      }
      throw error;
    }
    if (!removedOnLog()) mailboxRefusedAsRemoved = false;
    removalSyncs = removedOnLog() ? removalSyncs + 1 : 0;
    const seen = syncRevisions(result);
    if (typeof seen.control === 'string') revisions.observe('control', seen.control);
    // Admission metadata (devices list, invite redemptions) is indexed off the sync path: it
    // costs two ML-DSA-65 verifications per public op, which a device awaiting admission (a first
    // visit) would otherwise pay before it can see that it was admitted.
    if (session.isMember(identity.publicKey)) scheduleIndexMeta();
  }

  // The index runs `indexDelayMs` after a sync, not at once: right after admission it would
  // compete with the first mailbox round on the Worker thread and delay first data. Syncs
  // meanwhile share the one pending task (so frequent syncs cannot postpone it forever), and
  // the next sync after it ran arms it again. `adminDuties()` awaits `indexMeta()` itself.
  let indexTask = null;
  function scheduleIndexMeta() {
    if (closed || indexTask) return;
    indexTask = scheduler.dirty('admissions', { at: Date.now() + indexDelayMs, reason: 'index', task: () => {
      indexTask = null;
      return indexMeta().catch(() => {});
    } });
  }

  /** Index admission metadata from the session's public control facts once they changed (one pass at a time). */
  let indexing = null;
  function indexMeta() {
    if (indexing) return indexing;
    if (!metaDirty || closed) return Promise.resolve(false);
    metaDirty = false;
    indexing = (async () => {
      const facts = await span('admission:control-sync:export', () => session.exportPublicControlFacts());
      const updated = await span('admission:control-sync:index', () => indexPublicOpsMeta(facts.publicOps), { ops: facts.publicOps.length });
      if (updated && !closed) emit();
      return updated;
    })().finally(() => { indexing = null; });
    return indexing;
  }

  // Re-presenting a still-valid attestation replaces the host's one pending row for this key
  // and notifies members (`admissions` revision), so a member whose push was lost hears again.
  let nextNudgeAt = 0, nudgeDelay = nudgeIntervalMs;
  const attest = () => span('admission:attest', attestOnce);
  async function attestOnce() {
    if (attestation !== null) {
      const { issuedAt, expiresAtMs } = attestation.payload;
      const fresh = now() < issuedAt + (expiresAtMs - issuedAt) / 2;
      const nudge = nudgeIntervalMs > 0 && now() >= nextNudgeAt;
      if (fresh && !nudge) return;
      if (fresh) { mark('admission:nudge', { delayMs: nudgeDelay }); nudgeDelay = Math.min(maxNudgeIntervalMs, nudgeDelay * 2); }
    }
    nextNudgeAt = now() + nudgeDelay;
    await loadInvite();
    // An invite presented while this request is in flight supersedes its result: the
    // attestation must carry the invite, or no member can admit this device by it.
    const presented = invite;
    // The attestation enrolled at boot (`enrollEarly`) serves the first pass when it verifies and no
    // invite has been presented since; otherwise this pass enrolls as usual.
    const early = enrollment;
    enrollment = null;
    const earlyResult = early && !presented ? await early : null;
    if (earlyResult) {
      const value = await verifiedAttestation(earlyResult).catch(() => null);
      if (value && invite === presented) { mark('admission:enroll-early:used'); return adopt(value, presented); }
    }
    let result;
    if (subject === 'agent') {
      result = await peers.enrollAgent();
    } else {
      const inviteArg = presented ? { inviteId: presented.inviteId, secret: presented.secret } : undefined;
      const directProof = await enrollmentProof({ pageId: session.applicationId ?? applicationId, identity, wrapKey: wrapKey.publicKey, now });
      result = await peers.enroll(record(directProof), inviteArg);
    }
    const next = await verifiedAttestation(result);
    if (invite !== presented) return attestOnce();
    adopt(next, presented);
  }
  async function verifiedAttestation(result) {
    const next = decode(result.attestation);
    const hostKey = roster().admission?.hostKey;
    if (!hostKey || next?.payload?.publicKey !== identity.publicKey ||
        !await verifyHostAttestationV2(next, hostKey, { logId: applicationId, atMs: now() })) {
      throw failure('ATTESTATION_SIGNATURE_INVALID');
    }
    return next;
  }
  function adopt(next, presented) {
    attestation = next;
    if (typeof attestation?.payload?.accountId === 'string') {
      admittedMeta.set(identity.publicKey, {
        accountId: attestation.payload.accountId,
        ...(typeof attestation.payload.inviteId === 'string' ? { inviteId: attestation.payload.inviteId } : {}),
        via: presented ? 'invite' : 'attested',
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
    const perms = roster();
    const hostKey = perms.admission?.hostKey;
    if (!hostKey) {
      return reportRejected ? { rejected: true, reason: 'host_key_missing', publicKey: pk, label, subject: subj } : null;
    }
    if (!payload || payload.logId !== applicationId) {
      return reportRejected ? { rejected: true, reason: 'application_id_mismatch', publicKey: pk, label, subject: subj } : null;
    }
    if (now() >= payload.expiresAtMs) {
      return reportRejected ? { rejected: true, reason: 'attestation_expired', publicKey: pk, label, subject: subj } : null;
    }
    if (!await verifyHostAttestationV2(value, hostKey, { logId: applicationId, atMs: now() })) {
      return reportRejected ? { rejected: true, reason: 'attestation_signature_invalid', publicKey: pk, label, subject: subj } : null;
    }
    if (perms.members.some(m => m.publicKey === payload.publicKey)) return null;
    const removed = perms.admission?.removed ?? [];
    if (removed.includes(payload.publicKey)) {
      return { attestation: value, payload, via: null, reason: 'previously_removed', invite: null };
    }
    let via = null, reason = null;
    const invites = perms.admission?.invites ?? [];
    const matchedInvite = payload.inviteId ? invites.find(i => i.inviteId === payload.inviteId) : null;
    // The kernel's pre-authorization order: owner account, then an account that is already a
    // member (another device of it, at that account's role), then an invite.
    const accountGrant = subj === 'device' ? accountDeviceGrant(perms.members, payload.accountId) : null;
    if (attestedAccountAuthorized(perms.admission, payload)) {
      via = 'attested';
    } else if (accountGrant) {
      via = 'account';
    } else if (matchedInvite) {
      // The kernel counts each member admitted by an invite (`uses`) and refuses a non-administrator
      // admission past `maxUses`.
      const exhausted = Number.isSafeInteger(matchedInvite.maxUses) && (matchedInvite.uses ?? 0) >= matchedInvite.maxUses;
      if (matchedInvite.revoked) reason = 'invite_revoked';
      // The kernel also rejects a non-administrator admission authored at or after `expiresAtMs`.
      else if (now() >= matchedInvite.expiresAtMs) reason = 'invite_expired';
      else if (exhausted) reason = 'invite_exhausted';
      else if (matchedInvite.binding?.kind === 'email' && payload.email !== matchedInvite.binding.email) reason = 'invite_email_mismatch';
      else via = 'invited';
    }
    // Org-group admission: the host attested the account's verified groups in this same record;
    // an administrator admits it with the role of the best on-log `groupPolicy` rule it matches.
    const groupRule = via === null && !matchedInvite ? attestedGroupRule(perms.admission, payload) : null;
    if (groupRule) {
      if (session.isAdministrator(identity.publicKey)) via = 'group';
      else reason = 'group_admin_required';
    } else if (via === null && !matchedInvite) reason = 'account_not_authorized';
    // Administrator-authored setMember is an explicit grant in the kernel. Automatic duties
    // must still honor source-based device admission instead of bypassing it with that power.
    if (observationRequired(perms.admission, payload)) { reason = 'observation_required'; via = null; }
    // Paranoid mode admits nobody by policy: an administrator approves each device (the account's
    // known role is still offered as the approval's role).
    if (paranoidOf(perms.admission) && via !== null) { reason = 'paranoid_mode'; via = null; }
    // A Home relationship admits this account's devices through maintained source evidence.
    // Administrators can explicitly grant independent membership, so their automatic duties
    // must not turn a host attestation into that permanent override.
    if (subj === 'device' && Object.values(perms.admission?.observationSources ?? {}).some(source => source.accountId === payload.accountId)) {
      reason = 'observation_required'; via = null;
    }
    return { attestation: value, payload, via, reason, invite: matchedInvite, groupRule, accountGrant };
  }

  /**
   * Start the host reads an administrative pass acts on: pending admissions and, for an
   * administrator, org groups (independent, so both at once). A pass that also synchronizes
   * control starts them before that sync, so the newcomer waits for the slower of the two
   * instead of their sum (`tick`); what they return is classified against the synced roster.
   */
  function readPending() {
    const groups = session.isAdministrator(identity.publicKey) && typeof peers.groups === 'function'
      ? peers.groups({ signal: lifetime.signal }).catch(() => null) : null;
    const admissions = span('admission:pending-read', () => peers.admissions({ signal: lifetime.signal }));
    admissions.catch(() => {});
    return { groups, admissions };
  }

  // Arrivals this member is standing by for (another online member ranks first): public key ->
  // the time it admits them itself if they are still pending (`admissionRank`).
  const standbys = new Map();
  /** True while this member waits for a better-ranked online member to admit `publicKey`. */
  /**
   * Run a device duty that writes the log (admitting a pending device) in one tab of this device at
   * a time. Every tab networks for itself under the shared device key (docs/MULTI_TAB.md), so its
   * tabs rank the same and would all admit; under the lock each first reads what its siblings
   * stored, and a device a sibling admitted is a member by then and skipped.
   */
  async function asDeviceDuty(work) {
    const locks = globalThis.navigator?.locks;
    const storageId = session.device?.storageId, logId = session.logId;
    if (typeof locks?.request !== 'function' || typeof storageId !== 'string' || typeof logId !== 'string') return work();
    return locks.request(`tendriller:duty:${storageId}:${logId}`, async () => {
      try { await session.syncFromStore?.(); } catch {}
      return work();
    });
  }

  async function standingBy(publicKey) {
    const t = now();
    for (const [key, until] of standbys) if (until < t - 300_000) standbys.delete(key);
    if (standbys.has(publicKey)) return standbys.get(publicKey) > t;
    // Online members (participation's last directory read) that could admit it, as this member can.
    const online = onlinePeersOf(session);
    const candidates = (online ?? []).filter(id => id !== identity.publicKey && id !== publicKey &&
      (session.isAdministrator(id) || session.isReader(id)));
    const rank = candidates.length ? await admissionRank(publicKey, identity.publicKey, candidates) : 0;
    if (rank <= 0) return false;
    const until = t + rank * ADMISSION_STANDBY_MS;
    standbys.set(publicKey, until);
    markOnce('admission:standby', { rank });
    // One admissions round when the wait ends: the host lists it no more once it was admitted.
    // A task that marks then, not a mark at `until`: a mark merges into any earlier pending one.
    scheduler.dirty('admissions', { at: until, reason: 'admission-standby',
      task: () => { scheduler.dirty('admissions', { urgency: 'urgent', reason: 'admission-standby' }); } });
    return true;
  }

  async function adminDuties(reads = readPending()) {
    // Invite redemptions come from the indexed admission metadata, indexed while the host reads.
    const [, result] = await Promise.all([indexMeta().catch(() => {}), reads.admissions]);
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
      fingerprint: deviceFingerprint(e.payload.publicKey),
      /** Another device of an account that is already a member: approving admits it at this role. */
      accountRole: e.accountGrant ? grantRoleName(e.accountGrant) : null,
      subject: e.payload.subject,
      label: e.payload.label,
      accountId: e.payload.accountId,
      inviteId: e.payload.inviteId,
      issuedAt: e.payload.issuedAt,
      expiresAt: e.payload.expiresAtMs,
      reason: e.reason,
    }));
    for (const item of pending) {
      if (!seenPending.has(item.publicKey)) {
        seenPending.add(item.publicKey);
        notice({ kind: 'pending', publicKey: item.publicKey, label: item.label, subject: item.subject, reason: item.reason });
      }
    }
    let changed = false;
    const policy = roster().admission ?? {};
    const grantDefault = onLogGrant(policy.grant);
    const admitting = classified.filter(e => e.via !== null && !session.isMember(e.payload.publicKey));
    for (const entry of classified) if (entry.via !== null && session.isMember(entry.payload.publicKey)) standbys.delete(entry.payload.publicKey);
    if (admitting.length) await asDeviceDuty(async () => {
      for (const entry of admitting) {
        if (session.isMember(entry.payload.publicKey)) { standbys.delete(entry.payload.publicKey); continue; }
        // Several online members: the first-ranked admits, the others wait their turn.
        if (await standingBy(entry.payload.publicKey)) continue;
        // The policy may have changed while attestations or the device-duty lock were awaited.
        if (observationRequired(roster().admission, entry.payload)) { standbys.delete(entry.payload.publicKey); continue; }
        const roleGrant = entry.via === 'group'
          ? ROLE_GRANTS[entry.groupRule.role] ?? ROLE_GRANTS.reader
          : entry.via === 'account' ? entry.accountGrant
          : entry.via === 'invited'
            ? inviteGrant(entry.invite)
            : entry.payload.subject === 'agent' ? agentGrant(policy) : grantDefault;
        // `requestedMs`: since the host attested the request (host clock), for attributing a slow admission.
        await span('admission:admit-member', () => session.admitMember({
          publicKey: entry.payload.publicKey,
          wrapKey: entry.payload.wrapKey,
          label: entry.payload.label,
          subject: entry.payload.subject,
          ...roleGrant,
          attestation: entry.attestation,
        }), { subject: entry.payload.subject,
          ...(Number.isFinite(entry.payload.issuedAt) ? { requestedMs: Math.round(now() - entry.payload.issuedAt) } : {}) });
        admittedMeta.set(entry.payload.publicKey, {
          ...(typeof entry.payload.accountId === 'string' ? { accountId: entry.payload.accountId } : {}),
          ...(typeof entry.payload.inviteId === 'string' ? { inviteId: entry.payload.inviteId } : {}),
          via: entry.via,
          activation: now(),
      });
      notice({ kind: 'new-device', publicKey: entry.payload.publicKey, label: entry.payload.label, subject: entry.payload.subject, via: entry.via });
      changed = true;
    }
    });
    // Deliver these admissions now: the waiting devices need only this upload, not the org-group read below.
    const delivering = changed ? span('admission:deliver', syncWithHost) : null;
    delivering?.catch(() => {});
    changed = false;

    // Org-group freshness and departure automation (administrators only). Group admission itself
    // is the pending-admission path above (`via: 'group'`). The host supplies newer attestations
    // for members whose verified groups changed (`refreshes`) and signed departures.
    // Paranoid mode admits nobody automatically, host-attested org groups included.
    if (session.isAdministrator(identity.publicKey) && typeof peers.groups === 'function' && !paranoidOf(roster().admission)) {
      const groupsData = await (reads.groups ?? peers.groups({ signal: lifetime.signal }).catch(() => null));
      const hostKey = roster().admission?.hostKey;
      // One tab of this device at a time; each reads what its siblings already stored first.
      if (hostKey) await asDeviceDuty(async () => {
        const permsNow = roster();
        for (const refresh of groupsData?.refreshes ?? []) {
          const rp = refresh?.payload;
          const member = rp ? permsNow.members.find(m => m.publicKey === rp.publicKey) : null;
          const recorded = member?.attested?.attestation?.payload;
          // Only a strictly newer attestation for the same account changes anything on-log.
          if (!member || !recorded || recorded.accountId !== rp.accountId || !(rp.issuedAt > recorded.issuedAt)) continue;
          if (!await verifyHostAttestationV2(refresh, hostKey, { logId: applicationId, atMs: now() })) continue;
          await session.submit({ visibility: 'public', updates: [{ topic: '$admission', input: { action: 'refreshAttestation', attestation: refresh } }] });
          notice({ kind: 'groups-refreshed', publicKey: rp.publicKey, groups: Array.isArray(rp.groups) ? rp.groups : [] });
          changed = true;
        }
        for (const dep of groupsData?.departures ?? []) {
          try {
            await verifyRecord('tendriller-org-departure-v1', dep, hostKey);
          } catch { continue; }
          const dp = dep.payload;
          if (!dp || dp.applicationId !== applicationId) continue;
          const curPerms = roster();
          const member = curPerms.members.find(m => m.publicKey === dp.publicKey);
          // Guardrail: never auto-revoke self, an administrator, or an owner account.
          if (dp.publicKey === identity.publicKey || member?.administrator === true ||
              attestedAccountAuthorized(curPerms.admission, { accountId: dp.accountId })) {
            continue;
          }
          if (member) {
            await session.removeMember(dp.publicKey, { rotateEpoch: session.genesis.privateLog });
            const epoch = session.currentEpoch();
            notice({ kind: 'org-offboarded', publicKey: dp.publicKey, group: dp.group });
            if (typeof onEpochRotated === 'function') {
              try { await onEpochRotated({ epoch, reason: 'org-offboarded', publicKey: dp.publicKey }); } catch {}
            }
            changed = true;
          }
          await peers.ackDeparture?.(dp.publicKey, { signal: lifetime.signal }).catch(() => {});
        }
      });
    }
    await Promise.all([delivering, changed ? syncWithHost() : undefined]);
  }

  function observeMembership({ controlSynced = false } = {}) {
    const list = (roster().members ?? []).filter(m => m.reader || m.writer || m.administrator);
    const current = new Set(list.map(m => m.publicKey));
    if (!membershipBaselined) {
      known = current;
      if (current.has(identity.publicKey)) { wasMember = true; if (controlSynced) membershipBaselined = true; }
      return;
    }
    for (const m of list) if (!known.has(m.publicKey) && m.publicKey !== identity.publicKey) {
      // A passkey keyring is not a device: its notice says passkey unlock was set up.
      notice(isKeyringMember(m) ? { kind: 'passkey-added', publicKey: m.publicKey } : { kind: 'new-device', publicKey: m.publicKey });
    }
    for (const pk of known) if (!current.has(pk)) notice({ kind: 'removed', publicKey: pk, self: pk === identity.publicKey });
    known = current;
    if (current.has(identity.publicKey)) wasMember = true;
  }

  async function tick(scopes, ctx) {
    try {
      const hasHostAdmission = Boolean(roster().admission?.hostKey);
      // A device that is not (and never was) a member proves its key to the host in
      // parallel with the control sync instead of after it. A sync showing it was
      // admitted meanwhile only makes that attestation redundant.
      const attesting = !session.isMember(identity.publicKey) && !wasMember && hasHostAdmission ? attest() : null;
      // A member that will act on pending requests reads them while it synchronizes control,
      // not after: when a notification finds both scopes stale (a control change it has not
      // pulled yet, or a restarted host object's new revision nonce), the newcomer would
      // otherwise wait for a whole sync round first. A pass that turns out unable to act drops them.
      const pendingReads = scopes.has('control') && hasHostAdmission && session.isMember(identity.publicKey) &&
        (scopes.has('admissions') || !adminReadCapable) &&
        (session.isAdministrator(identity.publicKey) || session.isReader(identity.publicKey)) ? readPending() : null;
      const [synced, attested] = await Promise.allSettled([
        scopes.has('control') ? syncWithHost(ctx) : undefined,
        attesting ?? undefined,
      ]);
      if (synced.status === 'rejected') throw synced.reason;
      observeMembership({ controlSynced: scopes.has('control') });
      const me = session.isMember(identity.publicKey);
      if (!me && attested.status === 'rejected') throw attested.reason;
      const hasCurrentKey = !session.genesis.privateLog || session.currentEpoch() < 0 || session.hasEpochKey(session.currentEpoch());
      if (!me) {
        if (!wasMember && hasHostAdmission && !attesting) await attest();
      } else {
        const capable = hasHostAdmission && hasCurrentKey && (session.isAdministrator(identity.publicKey) || session.isReader(identity.publicKey));
        // Pending requests are re-read when the host says they changed, or when this
        // device has just become able to act on them.
        if (capable && (scopes.has('admissions') || !adminReadCapable)) {
          await adminDuties(pendingReads ?? undefined);
          adminReadCapable = true;
        }
        if (!capable) adminReadCapable = false;
        // Any admitted key holder proactively heals missing HPKE lockboxes for members
        // (e.g. after multisig admission, delayed wrap keys, or concurrent epoch rotation)
        // and runs declared key-group duties (reconcile policies, re-seal or materialize
        // pending `agents: false` group requests after admissions land).
        if (hasCurrentKey && session.genesis.privateLog) {
          const sealed = scopes.has('control') && typeof session.backfillMissingEpochBoxes === 'function'
            ? await session.backfillMissingEpochBoxes().catch(() => 0)
            : 0;
          const grouped = await groupDuties(session).catch(() => 0);
          if (sealed > 0 || grouped > 0) await syncWithHost().catch(() => {});

        }
      }
      lastError = null;
      lastReportedError = null;
      retryAfterMs = 0;
      lastFailure = null;
    } catch (error) {
      if (!lifetime.signal.aborted) {
        lastFailure = error;
        lastError = codeOf(error);
        retryAfterMs = Number.isFinite(error?.retryAfterMs) ? Math.min(300_000, Math.max(0, error.retryAfterMs)) : 0;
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

  // The verified log shows this device removed, but fewer than REMOVAL_CONFIRMATIONS completed
  // host syncs have agreed yet. The confirming control rounds run at once, not at the next poll.
  const confirmingRemoval = () => !closed && state.phase === 'removed' && removedOnLog() && removalSyncs < REMOVAL_CONFIRMATIONS && !mailboxRefusedAsRemoved;
  function confirmAt(delay) {
    const at = Date.now() + delay;
    if (confirmDueAt <= at) return;
    confirmDueAt = at;
    scheduler.dirty('control', { at, reason: 'removal-confirmation' });
  }
  /** Schedule the next confirming control round after a pass; failures back off (Retry-After first). */
  function scheduleRemovalConfirmation() {
    const delay = lastError ? Math.max(removalConfirmDelay, retryAfterMs) : removalConfirmDelayMs;
    removalConfirmDelay = lastError ? Math.min(maxRemovalConfirmDelayMs, removalConfirmDelay * 2) : removalConfirmDelayMs;
    confirmAt(delay);
  }
  /** Peer facts just showed the removal: confirm soon unless a pass or an earlier mark covers it. */
  function confirmRemovalSoon() {
    if (ticking || !confirmingRemoval()) return;
    confirmAt(removalConfirmDelayMs);
  }

  const ALL_SCOPES = Object.freeze(['control', 'admissions']);
  // Bounded fallbacks (the scheduler's): a waiting device's rounds, shared with participation's
  // (`awaiting`), and the test-only member poll.
  const waitingPhase = () => !closed && state.phase !== 'admitted' && state.phase !== 'removed' && state.phase !== 'closed';
  const waitingDelay = waitingIntervalMs === undefined ? awaitingFallbackDelay
    : () => pushed && pushedWaitingIntervalMs !== undefined ? pushedWaitingIntervalMs : waitingIntervalMs;
  const waitingFallback = waitingIntervalMs === 0 ? null
    : scheduler.fallback('awaiting', { scopes: ALL_SCOPES, delay: waitingDelay, active: waitingPhase });
  const memberFallback = memberIntervalMs > 0
    ? scheduler.fallback('member-poll', { scopes: ALL_SCOPES, delay: () => memberIntervalMs, active: () => !closed && state.phase === 'admitted' }) : null;
  function settleFallbacks() {
    if (waitingFallback) { if (waitingPhase() && !confirmingRemoval()) waitingFallback.arm(); else waitingFallback.disarm(); }
    if (memberFallback) { if (!closed && state.phase === 'admitted') memberFallback.arm(); else memberFallback.disarm(); }
  }

  // The scheduler runs this controller's scopes; a failed pass backs them off (its own
  // Retry-After first), except a removal confirmation, which keeps its own schedule.
  const stopOwning = scheduler.own(ALL_SCOPES, async (scopes, reasons, ctx) => {
    if (closed) return;
    mark('admission:refresh', { scopes: [...scopes].join(',') });
    ticking = true;
    confirmDueAt = Infinity;
    try { await tick(scopes, ctx); } finally { ticking = false; }
    if (confirmingRemoval()) scheduleRemovalConfirmation();
    else removalConfirmDelay = removalConfirmDelayMs;
    settleFallbacks();
    evaluateNotification();
    if (lastFailure && !confirmingRemoval() && !closed) throw lastFailure;
  });
  /** Re-read the given host scopes (default both): one scheduler round; resolves with the state after it. */
  function refresh(scopes = ALL_SCOPES) {
    if (closed) return Promise.resolve(state);
    return Promise.all([...scopes].map(scope => scheduler.dirty(scope, { reason: 'refresh', urgency: 'urgent' }).done)).then(() => state);
  }

  // A host discovery notification costs requests only for the scopes it changed
  // since this controller last read them. One arriving during a pass (the first
  // ready while the boot pass is in flight) is judged after that pass.
  function evaluateNotification() {
    if (ticking || closed || !deferredNotification) return;
    const notification = deferredNotification;
    deferredNotification = undefined;
    const stale = revisions.stale(notification, ALL_SCOPES);
    if (stale.length) void refresh(stale);
  }
  const upstreamHintListeners = new Set();
  function notify(notification) {
    if (closed) return;
    pushed = true;
    // The discovery socket (re)connected: pushes may have been missed while it was down.
    if (notification?.type === 'ready') { void refresh(); return; }
    if (notification?.type === 'admitted') { void applyAdmittedPush(notification); return; }
    if (notification?.type === 'upstream_hint') {
      // Paranoid Mode invariant: strictly ignore host-pushed upstream wake-up hints.
      if (state?.paranoid || !notification.hint) return;
      for (const listener of [...upstreamHintListeners]) {
        try { listener({ topic: 'upstream_hint', hint: notification.hint }); } catch {}
      }
      return;
    }
    deferredNotification = notification;
    evaluateNotification();
  }

  // The host pushed the control commit that admitted this device (`admitted`): merge its public
  // ops (with this device's sealed lockboxes) at once instead of a control round trip after the
  // invalidation. When they make this device a member, control counts as read at the pushed
  // revision; the next host round (the mailbox one) reconciles control as well, so a fact the
  // push did not carry still arrives. Otherwise the vector is judged as an ordinary `changed`.
  let pushQueue = Promise.resolve();
  function applyAdmittedPush(notification) {
    pushQueue = pushQueue.then(async () => {
      if (closed) return;
      const startedAt = timelineNow();
      try {
        await session.mergeFacts({
          publicOps: notification.publicOps.map(op => hexToBytes(op)),
          casNodes: notification.casNodes.map(node => ({ hash: node.hash, bytes: hexToBytes(node.bytes), partition: 'public' })),
          encryptedEnvelopes: [], retentions: [], evidence: [],
        });
      } catch { /* The control round the invalidation asks for covers it. */ }
      const member = session.isMember(identity.publicKey);
      measure('admission:pushed-merge', startedAt, { ops: notification.publicOps.length, member });
      if (member) {
        const [nonce, control] = notification.rev.split('.');
        revisions.observe('control', `${nonce}.${control}`);
      }
      observeMembership();
      emit();
      settleFallbacks();
      if (closed) return;
      deferredNotification = notification;
      evaluateNotification();
    });
    return pushQueue;
  }

  // An attested agent is admitted with exactly the on-log `agentGrant`, which the kernel checks
  // for a non-administrator admitter. The agent that created the page is its genesis administrator.
  const agentGrant = (policy = roster().admission ?? {}) => onLogGrant(policy.agentGrant, KERNEL_AGENT_DEFAULT);
  // The grant an invite's role gives, as the kernel's invite check expects it.
  const inviteGrant = invite => ({ ...(ROLE_GRANTS[invite.role] ?? ROLE_GRANTS.writer), ...(invite.publisher === undefined ? {} : { publisher: invite.publisher === true }) });

  /** Sign one item-level `$admission` policy action (last writer wins per field in canonical order). */
  async function setPolicy(input) {
    const op = await session.submit({ visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$admission', input }] });
    return acceptedAccessChange(op);
  }

  async function acceptedAccessChange(op) {
    const outcome = await op.materialized();
    if (outcome.outcome !== 'accepted') {
      throw failure('ADMISSION_POLICY_REJECTED', `The page refused this access change (${outcome.rejectionCode ?? 'rejected'}).`, { rejectionCode: outcome.rejectionCode });
    }
    return op;
  }

  const requireAdmin = () => {
    if (!session.isAdministrator(identity.publicKey)) {
      const me = roster().members?.find(m => m.publicKey === identity.publicKey);
      const role = !me ? 'not a member' : me.writer ? 'a writer' : 'a reader';
      throw failure('ADMINISTRATOR_REQUIRED', `Only a page administrator can do this; this ${subject} is ${role}. ` +
        'The page creator is an administrator, and an administrator can promote others (page approve --admin). ' +
        'An agent is an administrator when it created the page, or when the page\u2019s agent grant (page agent-grant admin) makes agents administrators.');
    }
  };

  // ---- passkey keyrings (keyring.mjs) -----------------------------------------------------
  /** A copy of a keyring secret given as bytes or 64-hex (CLI and Worker RPC); the caller zeroes it. */
  function secretBytes(secret) {
    if (secret instanceof Uint8Array && secret.byteLength === 32) return secret.slice();
    if (typeof secret === 'string' && HEX.test(secret)) return hexToBytes(secret);
    throw failure('KEYRING_SECRET_INVALID', 'The passkey returned no usable secret.');
  }

  // The effective roster omits a disabled recovery credential. Its membership record and
  // old boxes still need removal and rotation when replacing or disabling the credential.
  const recordedKeyrings = () => keyedMapEntries(session.topic('$admission')?.members ?? {})
    .map(([publicKey, member]) => ({ ...member, publicKey })).filter(isKeyringMember);

  async function removeKeyrings(scope = null, publicKey = null) {
    if (publicKey !== null) {
      if (!SIGNING.test(publicKey)) throw failure('MEMBER_KEY_INVALID');
      const current = recordedKeyrings().find(member => member.publicKey === publicKey);
      if (!current && roster().admission?.removed?.includes(publicKey)) return [publicKey];
      if (!current || !isKeyringMember(current) || (scope !== null && keyringScopeOf(current) !== scope)) {
        throw failure('KEYRING_NO_MATCH', 'The recorded keyring is missing from this page.');
      }
    }
    const removed = [];
    for (const member of recordedKeyrings()) {
      if ((publicKey !== null && member.publicKey !== publicKey) || (scope !== null && keyringScopeOf(member) !== scope)) continue;
      if ((await readControllerAuthority())?.recovery?.key === member.publicKey) await setHomeRecoveryKey(session, null);
      await acceptedAccessChange(await session.removeMember(member.publicKey, { rotateEpoch: session.genesis.privateLog }));
      removed.push(member.publicKey);
    }
    if (removed.length && typeof onEpochRotated === 'function') {
      try { await onEpochRotated({ epoch: session.currentEpoch(), reason: 'keyring-removed', publicKey: removed[0] }); } catch {}
    }
    return removed;
  }

  /** Seal a flat group only when its encrypted membership policy selects the keyring. */
  async function addKeyringToGroups(publicKey) {
    const groups = session.topic?.('$keys')?.groups ?? {};
    for (const [group, entry] of Object.entries(groups)) {
      if (group === 'default' || entry?.distribution === 'tree') continue;
      if (!session.hasEpochKey(session.currentEpoch(group), group)) continue;
      const plan = session.groups?.plan?.(group);
      if (!plan?.desired.includes(publicKey)) continue;
      await session.groups?.addMember(group, publicKey).catch(() => {});
    }
  }

  async function unlockWithKeyring(bytes) {
    if (session.isMember(identity.publicKey)) return state;
    if (subject === 'agent') throw failure('KEYRING_OWNER_ONLY', 'A passkey lets in only your own devices on your own account.');
    mark('admission:keyring-unlock');
    const keys = await deriveKeyringKeys(bytes, applicationId);
    try {
      let keyring = roster().members.find(m => m.publicKey === keys.publicKey && isKeyringMember(m));
      // The keyring's member record and boxes are public control state; catch up once if missing.
      if (!keyring) { await syncWithHost().catch(() => {}); keyring = roster().members.find(m => m.publicKey === keys.publicKey && isKeyringMember(m)); }
      if (session.isMember(identity.publicKey)) return state;
      if (!keyring) throw failure('KEYRING_NO_MATCH', 'This passkey does not unlock this page. Use the passkey you set up for it, or wait for your agent or another device.');
      if (keyringScopeOf(keyring) === 'recovery') throw failure('KEYRING_RECOVERY_FLOW_REQUIRED', 'Use Home recovery to restore this browser.');
      const policy = roster().admission ?? {};
      if (paranoidOf(policy)) throw failure('KEYRING_PARANOID', 'This page is in paranoid mode: an administrator approves each device.');
      if ((policy.removed ?? []).includes(identity.publicKey)) throw failure('KEYRING_REMOVED', 'This browser was removed from the page.');
      if (attestation === null || now() >= attestation.payload.expiresAtMs) { attestation = null; await attest(); }
      const payload = attestation?.payload;
      // v1 limits keyring-signed admissions to this account's own devices (the reducer admits any
      // attested newcomer a reader may admit; agents and invitees keep their usual path).
      if (!payload || payload.subject === 'agent' || typeof payload.inviteId === 'string' || !attestedAccountAuthorized(policy, payload)) {
        throw failure('KEYRING_OWNER_ONLY', 'A passkey lets in only your own devices on your own account.');
      }
      const built = await span('admission:keyring-sign', () => signKeyringAdmission({
        logId: applicationId, keys, keysState: session.topic?.('$keys') ?? {}, attestation,
        // Large groups keep lockboxes in public CAS (lockbox sets, grant nodes).
        getCas: sessionCasReader(session),
        device: { publicKey: identity.publicKey, wrapKey: payload.wrapKey, label: payload.label, subject: payload.subject },
        grant: onLogGrant(policy.grant), now: now(),
      }));
      try {
        if (!built.opBytes) throw failure('KEYRING_ADMISSION_REJECTED');
        await session.mergeFacts({ publicOps: [built.opBytes], casNodes: [], encryptedEnvelopes: [], retentions: [], evidence: [] });
        if (!session.isMember(identity.publicKey)) {
          const opId = bytesToHex(operationIdDigest(decodeSignedOperation(built.opBytes).coreBytes));
          const code = (await session.inspectOperation?.(opId))?.materialized?.rejectionCode ?? 'rejected';
          throw failure('KEYRING_ADMISSION_REJECTED', `The page refused the passkey admission (${code}).`);
        }
        for (const item of built.keys) if (!session.hasEpochKey(item.epoch, item.group)) await session.installEpochKey(item.epoch, item.key, item.group);
      } finally { for (const item of built.keys) item.key.fill(0); }
      mark('admission:keyring-admitted');
      observeMembership();
      emit();
      // Upload the admission (the host replays it blind) and start the first mailbox round.
      await syncWithHost().catch(() => {});
      observeMembership();
      emit();
      return state;
    } finally { keys.wipe(); }
  }

  // The std reducer lets only an owner device leave paranoid mode: an administrator whose
  // recorded host attestation (`member.attested`, subject `device`) names an account in
  // `accounts`. A device admitted without one (the creator of a browser-first page) records its
  // own: a fresh host attestation in a self `setMember`, sent in the paranoid op itself. Entering
  // paranoid mode, a device matched only by its email digest also adds its account id, which the
  // reducer would refuse once the mode is on. Agents never record one. Offline it adds nothing.
  async function ownerDeviceUpdates(entering) {
    if (subject !== 'device' || typeof peers.enroll !== 'function') return [];
    const perms = roster();
    const policy = perms.admission ?? {};
    const self = (perms.members ?? []).find(m => m.publicKey === identity.publicKey);
    if (!self?.administrator || !policy.hostKey) return [];
    const accounts = policy.accounts ?? [];
    if (self.attested?.subject === 'device' && accounts.includes(self.attested.accountId)) return [];
    let fresh;
    try {
      const proof = await enrollmentProof({ pageId: session.applicationId ?? applicationId, identity, wrapKey: wrapKey.publicKey, now });
      fresh = await verifiedAttestation(await peers.enroll(record(proof)));
    } catch { return []; }
    const p = fresh.payload;
    if ((p.subject ?? 'device') !== 'device' || typeof p.inviteId === 'string' || !attestedAccountAuthorized(policy, p)) return [];
    const member = {
      publicKey: identity.publicKey,
      wrapKey: p.wrapKey,
      ...(self.label ? { label: self.label } : {}),
      subject: 'device',
      ...(self.scopes?.length ? { scopes: self.scopes } : {}),
      ...(Number.isSafeInteger(self.expiresAtMs) ? { expiresAtMs: self.expiresAtMs } : {}),
      reader: self.reader, writer: self.writer, administrator: self.administrator,
    };
    return [
      { topic: '$admission', input: { action: 'setMember', member, attestation: fresh } },
      ...(entering && !accounts.includes(p.accountId) ? [{ topic: '$admission', input: { action: 'addAccount', account: p.accountId } }] : []),
    ];
  }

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
    ...(session.genesis.privateLog && peers.syncEndpoint && store?.keys
      ? attachAttachments(session, { endpoint: peers.syncEndpoint, sync: syncWithHost, signal: lifetime.signal }) : {}),
    ...homeRecoveryActions(session, {
      recordedKeyrings, backup: peers.recoveryBackup,
      ownerAttestation: async () => {
        if (subject !== 'device') throw failure('KEYRING_OWNER_ONLY');
        const proof = await enrollmentProof({pageId: session.applicationId ?? applicationId, identity, wrapKey: wrapKey.publicKey, now});
        return verifiedAttestation(await peers.enroll(record(proof)));
      },
      enroll: bytes => actions['admission.keyring.enroll'](bytes, { scope: 'recovery' }),
      remove: publicKey => removeKeyrings('recovery', publicKey),
      sync: () => synchronizeHost(session, peers),
    }),
    /**
     * Declare a key group by label (`session/groups.mjs`): create or reconcile it, or, when this
     * device may not hold it, leave a sealed request that materializes on the owner's next visit.
     * `options`: `{ bindings, imports, apply }`.
     */
    async 'groups.declare'(decl, options = {}) {
      return administer(async () => declareLabeledGroup(session, store, normalizeGroupDeclaration(decl?.label, decl), options ?? {}));
    },
    'groups.status': async () => groupStatus(session, store),
    'admission.state': async () => state,
    'admission.refresh': async () => refresh(),
    async 'admission.approve'(publicKey, flags = {}) {
      return administer(async () => {
        const { pending: list } = await peers.admissions({ signal: lifetime.signal });
        const perms = roster();
        for (const item of list ?? []) {
          const entry = await classify(item).catch(() => null);
          if (entry?.payload.publicKey !== publicKey) continue;
          // Another device of an account that is already a member keeps that account's role
          // (one approval on a paranoid page); an owner account its grant; anyone else writer.
          const defaultGrant = entry.accountGrant ?? (attestedAccountAuthorized(perms.admission, entry.payload)
            ? onLogGrant(perms.admission?.grant)
            : ROLE_GRANTS.writer);
          const administrator = flags.administrator ?? defaultGrant.administrator;
          await session.admitMember({
            publicKey,
            wrapKey: entry.payload.wrapKey,
            ...(entry.payload.label ? { label: entry.payload.label } : {}),
            ...(entry.payload.subject ? { subject: entry.payload.subject } : {}),
            reader: true,
            writer: flags.writer ?? defaultGrant.writer,
            administrator,
            publisher: flags.publisher ?? (administrator || defaultGrant.publisher),
            attestation: entry.attestation,
          });
          return { approved: publicKey };
        }
        throw failure('ADMISSION_REQUEST_UNKNOWN', 'That device has no fresh, verified sign-in request; ask it to reload.');
      });
    },
    async 'admission.removeHomeDevice'(publicKey) {
      requireAdmin();
      return removeHomeDevice(session, publicKey, key => actions['admission.remove'](key));
    },
    async 'admission.remove'(publicKey) {
      return administer(async () => {
        if (publicKey === identity.publicKey) throw failure('ADMISSION_SELF_REMOVAL', 'Remove this device from another administrator device.');
        await acceptedAccessChange(await session.removeMember(publicKey, { rotateEpoch: session.genesis.privateLog }));
        const pendingRotations = Object.entries(session.keysState().groups)
          .filter(([, group]) => group.minimumWriteEpoch > group.currentEpoch).map(([id]) => id);
        const epoch = session.currentEpoch();
        if (typeof onEpochRotated === 'function') {
          try { await onEpochRotated({ epoch, reason: 'removed', publicKey }); } catch {}
        }
        return { removed: publicKey, epoch, pendingRotations };
      });
    },
    /**
     * Remove every device of one account (members whose recorded host attestation names it, agents
     * excluded). An account's role lasts while any of its devices is a member, so this is how an
     * administrator ends it: a new device of the account is then no longer pre-authorized. On a
     * private page each removal rotates the keys in its own op (the kernel requires it).
     */
    async 'admission.removeAccount'(accountId) {
      if (typeof accountId !== 'string' || !accountId) throw failure('ACCOUNT_INVALID', 'Name the account whose devices to remove.');
      return administer(async () => {
        const devices = (roster().members ?? []).filter(m => m?.attested?.accountId === accountId && m.attested.subject === 'device' &&
          (m.subject || 'device') === 'device').map(m => m.publicKey);
        if (devices.includes(identity.publicKey)) throw failure('ADMISSION_SELF_REMOVAL', 'Remove your own account\'s devices from another administrator\'s device.');
        if (!devices.length) throw failure('ACCOUNT_UNKNOWN', 'No device of that account is a member of this page.');
        for (const publicKey of devices) {
          await acceptedAccessChange(await session.removeMember(publicKey, { rotateEpoch: session.genesis.privateLog }));
        }
        const epoch = session.currentEpoch();
        if (typeof onEpochRotated === 'function') {
          try { await onEpochRotated({ epoch, reason: 'removed', publicKey: devices.at(-1) }); } catch {}
        }
        return { accountId, removed: devices, epoch };
      });
    },
    /**
     * Paranoid mode on or off (`true`/`false`; no value answers the current state). On: one op
     * sets the std policy mode and clears `$reducers.unmetered` (sent
     * without that update when `$seals` freezes it); passkey keyrings are removed. It applies from
     * the op onward: members admitted before stay. Off: mode attested;
     * the unmetered list is not restored. Every replica accepts off only from an
     * owner device (`ownerDeviceUpdates`), so an agent's attempt is `paranoid_downgrade_forbidden`.
     */
    async 'admission.paranoid'(on) {
      if (on === undefined || on === null) return { paranoid: paranoidOf(roster().admission) };
      if (typeof on !== 'boolean') throw failure('PARANOID_INPUT_INVALID', 'Paranoid mode takes on or off.');
      return administer(async () => {
        if (on && paranoidOf(roster().admission)) return { paranoid: true };
        if (on && (roster().mode ?? 'attested') === 'open') throw failure('PARANOID_OPEN_PAGE', 'An open page admits anyone, so it cannot be paranoid.');
        const recovery = on && (await readControllerAuthority())?.recovery;
        // Retire the existing credential before committing the stricter mode. An interruption
        // can then be retried without leaving an old account-held code active on a strict Home.
        const retirement = recovery ? await actions['homeRecovery.disable']() : null;
        const updates = on
          ? [{ topic: '$admission', input: { action: 'setMode', mode: PARANOID_ON_LOG } }]
          : [{ topic: '$admission', input: { action: 'setMode', mode: 'attested' } }];
        updates.unshift(...await ownerDeviceUpdates(on));
        const unmetered = on ? [...(session.topic?.('$reducers')?.unmetered ?? [])].filter(ref => typeof ref === 'string') : [];
        const submit = async list => {
          const op = await session.submit({ visibility: 'public', awaitMaterialized: true, updates: list });
          const outcome = await op.materialized();
          return outcome.outcome === 'accepted' ? null : outcome.rejectionCode ?? 'rejected';
        };
        let fuel = unmetered.length ? 'metered' : undefined;
        let refused = await submit(unmetered.length ? [...updates, { topic: '$reducers', input: { unmetered: { remove: unmetered } } }] : updates);
        // A sealed `$reducers.unmetered` refuses the whole op: switch without metering.
        if (refused && unmetered.length) { fuel = 'unmetered (sealed)'; refused = await submit(updates); }
        if (refused === 'paranoid_downgrade_forbidden') {
          throw failure('ADMISSION_POLICY_REJECTED', 'Only one of the page owner\'s own signed-in devices can turn paranoid mode off, never an agent (paranoid_downgrade_forbidden).', { rejectionCode: refused });
        }
        if (refused) throw failure('ADMISSION_POLICY_REJECTED', `The page refused this access change (${refused}).`, { rejectionCode: refused });
        const removed = on ? await removeKeyrings() : [];
        if (recovery) removed.push(recovery.key);
        return {
          paranoid: on,
          ...(fuel ? { fuel } : {}),
          ...(removed.length ? { keyringsRemoved: removed } : {}),
          ...(retirement?.pendingRotations?.length ? { pendingRotations: retirement.pendingRotations } : {}),
          ...(on ? { note: 'Members admitted before stay; review them with tendril page devices.' } : { note: 'Unmetered reducers stay metered.' }),
        };
      });
    },
    async 'admission.ownerGrant'(input) {
      const grant = policyGrant(input);
      return administer(async () => {
        await setPolicy({ action: 'setOwnerGrant', grant });
        return { ownerGrant: grant };
      });
    },
    async 'admission.agentGrant'(input) {
      // An agent `writer` publishes too (the genesis default); `admin` makes attested agents administrators.
      const grant = input === 'writer' ? { ...DEFAULT_AGENT_GRANT } : policyGrant(input);
      return administer(async () => {
        await setPolicy({ action: 'setAgentGrant', grant });
        return { agentGrant: grant };
      });
    },
    async 'admission.pinHostKey'() {
      return administer(async () => {
        const metadata = await peers.application({ signal: lifetime.signal });
        if (!SIGNING.test(metadata.hostAttestationKey ?? '')) throw failure('attestation_unconfigured');
        await setPolicy({ action: 'pinHostKey', hostKey: metadata.hostAttestationKey });
        return { hostKey: metadata.hostAttestationKey };
      });
    },
    async 'admission.grant'(publicKey, flags = {}) {
      return administer(async () => {
        const existing = roster().members.find(m => m.publicKey === publicKey);
        if (!existing) throw failure('MEMBER_UNKNOWN');
        const administrator = flags.administrator ?? existing.administrator;
        const writer = flags.writer ?? existing.writer;
        const publisher = flags.publisher ?? (flags.administrator === true ? true : existing.publisher === true);
        await session.submit({
          visibility: 'public',
          awaitMaterialized: true,
          updates: [{ topic: '$admission', input: { action: 'setMember', member: { ...existing, writer, administrator, publisher } } }],
        });
        return { publicKey, writer, administrator, publisher };
      });
    },
    async 'admission.addKey'(publicKey, memberWrapKey = null, flags = {}) {
      if (!SIGNING.test(publicKey ?? '') || (memberWrapKey !== null && !WRAP.test(memberWrapKey))) throw failure('MEMBER_KEY_INVALID');
      return administer(async () => {
        await session.admitMember({
          publicKey,
          ...(memberWrapKey ? { wrapKey: memberWrapKey } : {}),
          ...(typeof flags.label === 'string' && flags.label ? { label: flags.label.slice(0, 80) } : {}),
          ...(flags.subject === 'agent' || flags.subject === 'device' ? { subject: flags.subject } : {}),
          reader: true,
          writer: flags.writer !== false,
          administrator: flags.administrator === true,
          publisher: flags.publisher ?? flags.administrator === true,
        });
        return { publicKey };
      });
    },
    async 'admission.invite'({ binding, role, expiresInMs = 7 * 86_400_000 } = {}) {
      if (!['reader', 'writer', 'admin'].includes(role ?? (role = binding?.kind === 'public' ? 'reader' : 'writer'))) throw failure('INVITE_INVALID');
      const email = binding?.kind === 'email' ? String(binding.email ?? '').trim().toLowerCase() : null;
      if (binding?.kind === 'email' && !/^[^\s@]+@[^\s@]+$/u.test(email)) throw failure('INVITE_INVALID', 'An email invite needs the invitee address.');
      const max = binding?.kind === 'public' ? (binding.max ?? null) : null;
      if (max !== null && (!Number.isSafeInteger(max) || max < 1)) throw failure('INVITE_INVALID');
      const kind = ['email', 'open', 'public'].includes(binding?.kind) ? binding.kind : null;
      if (!kind || !Number.isSafeInteger(expiresInMs) || expiresInMs < 60_000 || expiresInMs > 90 * 86_400_000) throw failure('INVITE_INVALID');
      return administer(async () => {
        const secret = crypto.getRandomValues(new Uint8Array(32));
        const inviteId = randomHex(16);
        // The on-log binding names the invitee only by an HMAC under the link secret.
        const normalized = kind === 'email' ? { kind, email: await inviteEmailDigest(secret, email) } : kind === 'open' ? { kind } : { kind, max };
        // Email and open invites admit one member; a public invite admits up to `max` (kernel-enforced).
        const maxUses = kind === 'public' ? max : 1;
        const entry = {
          inviteId, role, binding: normalized, expiresAtMs: now() + expiresInMs, secretDigest: await sha256Hex(secret),
          ...(maxUses === null ? {} : { maxUses }),
        };
        await setPolicy({ action: 'createInvite', invite: entry });
        const fragment = `invite=${inviteId}.${bytesToHex(secret)}`;
        // The shareable link is the host's dedicated invite route, never the owner page link.
        const inviteBase = await peers.application({ signal: lifetime.signal }).then(meta => meta?.inviteBase ?? null, () => null);
        return {
          inviteId, role, binding: kind === 'email' ? { kind, email } : normalized, expiresAtMs: entry.expiresAtMs, fragment,
          ...(typeof inviteBase === 'string' ? { link: `${inviteBase}${inviteId}#${fragment}` } : {}),
        };
      });
    },
    async 'admission.revokeInvite'(inviteId) {
      return administer(async () => {
        if (!(roster().admission?.invites ?? []).some(i => i.inviteId === inviteId)) throw failure('INVITE_UNKNOWN');
        await session.submit({
          visibility: 'public',
          awaitMaterialized: true,
          updates: [{ topic: '$admission', input: { action: 'revokeInvite', inviteId } }],
        });
        return { revoked: inviteId };
      });
    },
    async 'admission.setGroupPolicy'(_pageId, rules) {
      return administer(async () => {
        const groupPolicy = { revision: (roster().admission?.groupPolicy?.revision ?? -1) + 1, rules };
        // Org-group policy lives on-log in `$admission`; the host mirrors it from there.
        await session.submit({
          visibility: 'public',
          awaitMaterialized: true,
          updates: [{ topic: '$admission', input: { action: 'setGroupPolicy', groupPolicy } }],
        });
        return { groupPolicy };
      });
    },
    async 'admission.groups'() {
      if (typeof peers.groups !== 'function') return { rules: [], refreshes: [], departures: [] };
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
    async 'admission.signalPolicy'(preset) {
      if (preset === undefined || preset === null) return { signalPolicy: signalPolicyPreset(session.topic?.('$admission')?.signals) };
      const name = signalPreset(preset);
      return administer(async () => {
        const rules = signalRules(name);
        await session.submit({ visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$admission', input: { action: 'setSignalPolicy', rules } }] });
        return { signalPolicy: name };
      });
    },
    async 'admission.minClientVersion'(version) {
      if (version === undefined || version === null) {
        return {
          minClientVersion: minClientVersionOf(session.topic?.('$admission')),
          clientUpgradeRecommended: session.status?.clientUpgradeRecommended ?? null,
        };
      }
      const next = validateMinClientVersion(version);
      return administer(async () => {
        await session.submit({ visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$admission', input: { action: 'setMinClientVersion', version: next } }] });
        return {
          minClientVersion: minClientVersionOf(session.topic?.('$admission')),
          clientUpgradeRecommended: session.status?.clientUpgradeRecommended ?? null,
        };
      });
    },
    /**
     * Skip the op materialization is stuck at (administrators): `session.quarantine(opId)` records
     * it as `quarantined` on every replica, and later ops resume. `opId` defaults to `status.stuck`.
     */
    async 'admission.quarantine'(opId) {
      const target = opId ?? session.status?.stuck?.opId;
      if (typeof target !== 'string' || !/^[0-9a-f]{64}$/u.test(target)) throw failure('QUARANTINE_INPUT_INVALID', 'Name the stuck update to skip.');
      return administer(async () => {
        await session.quarantine(target);
        return { quarantined: target, stuck: stuckOf(session.status) };
      });
    },
    // Sharing verifies source computation separately from possession of a decryption credential.
    'admission.authority.proposals': () => pendingAuthorityProposals(session),
    'admission.sharing.identity': async () => ({logId:applicationId,publicKey:identity.publicKey,wrapKey:wrapKey.publicKey}),
    async 'admission.sharing.configure'({source,accountId:requestedAccount}) {
      return administer(async () => {
        const policy=roster().admission ?? {};
        const me=roster().members.find(m=>m.publicKey===identity.publicKey);
        let accountId = requestedAccount || me?.attested?.accountId || me?.accountId || attestation?.payload?.accountId;
        if (!policy.accounts?.includes(accountId)) {
          // A pre-claim genesis can name the intended owner's email digest. Bind its
          // matching signed device attestation to the concrete account used for Home grants.
          await attest();
          const owner = attestation?.payload;
          if (!owner || owner.subject !== 'device' || owner.inviteId || (requestedAccount && requestedAccount !== owner.accountId) ||
              !attestedAccountAuthorized(policy, owner)) throw failure('SHARING_ACCOUNT_REQUIRED', 'Sign in as an owner of this Tendril to connect Home.');
          accountId = owner.accountId;
        }
        const replaceDevices=roster().members.filter(m=>!m.observation && (m.subject || 'device')==='device' &&
          m.publicKey!==identity.publicKey && (accountId && (m.attested?.accountId===accountId || m.accountId===accountId))).map(m=>m.publicKey);
        const {writer,administrator,publisher,scopes}=onLogGrant(policy.grant);
        await acceptedAccessChange(await session.authority.trust({source,replaceDevices,writer,administrator,publisher,...(scopes?{scopes}:{}),...(accountId ? {accountId} : {})}));
        return {source};
      });
    },
    async 'admission.sharing.enroll'({id,source,sourceGroup,packet,groups = ['default']}) {
      if (!Array.isArray(groups) || !groups.includes('default') || groups.length > 8 ||
          new Set(groups).size !== groups.length || groups.some(group =>
            typeof group !== 'string' || (group !== 'default' && (!/^[0-9a-f]{64}$/u.test(group) ||
              !session.groups.hasKey(group, session.groups.currentEpoch(group)))) ||
            session.keysPolicy(group).history === 'from-join')) {
        throw failure('SHARING_GROUP_UNAVAILABLE', 'Select up to seven private groups with shared history that this device can unlock.');
      }
      await actions['admission.sharing.configure']({source});
      return administer(async()=>{
        const existing=session.topic('$keys')?.receiveBridges || {};
        for(const row of Object.values(existing))if(!row.revoked && row.bridge.id!==id && row.bridge.source===source && (row.bridge.sourceRecipient.enrollment ? 'recovery' : row.bridge.sourceRecipient.group)===sourceGroup)
          await acceptedAccessChange(await session.revokeReceiveBridge(row.bridge.id));
        const debt=await session.keysNeedsRotation();
        for (const group of debt.staleGroups ?? []) {
          if (session.groups.hasKey(group)) await acceptedAccessChange((await session.rotateEpoch({group})).operation);
        }
        await session.prepareReceiveBridge({id,source,sourceGroup,packet,groups});
        await syncWithHost().catch(()=>{});
        return {bridgeId:id};
      });
    },
    async 'admission.sharing.verifyStep'(packet, options) {
      const result=await session.observations.verifyStep(packet, options);
      return result.status==='verified'?{status:'verified',verification:result.verification}:result;
    },
    'admission.sharing.cancelVerification': token=>session.observations.cancelVerification(token),
    'admission.sharing.releasePrepared': transfer=>session.observations.releasePrepared(transfer),
    'admission.sharing.readNodes': hashes => session.observations.readNodes(hashes),
    async 'admission.sharing.bridge'({id}) {
      try { return await session.exportReceiveBridge(id); }
      catch (error) {
        const code = error?.code ?? error?.message;
        // A joining device may have received a contributor's control operations
        // before the independent Home evidence that admits that contributor.
        if (code !== 'RECEIVE_BRIDGE_EPOCH_CHANGED' && code !== 'OBSERVATION_CONTRIBUTOR_NOT_ADMITTED') throw error;
        await syncWithHost();
        return session.exportReceiveBridge(id);
      }
    },
    async 'admission.sharing.unlock'({capsule,sourcePacket,source,generation,packet,requestId}) {
      // A newer authority packet may retract the grant while the encrypted capsule is in flight.
      if(packet)await session.observations.receive(packet);
      if(sourcePacket)await session.observations.receive(sourcePacket);
      if(capsule)await acceptedAccessChange(await session.acceptReceiveBridge(capsule));
      else {
        if(session.genesis.privateLog!==false)throw failure('SHARING_BRIDGE_REQUIRED','Home must supply a verified group receive bridge.');
        if(!/^[0-9a-f]{32}$/u.test(requestId??''))throw failure('SHARING_REQUEST_REQUIRED','Reconnect Home to authorize this device.');
        await acceptedAccessChange(await session.authority.join({operationId:'home-join-'+requestId,packet,source,generation}));
      }
      await session.observations.reconcile();
      const member=roster().members.find(m=>m.publicKey===identity.publicKey);
      if(!member || !(member.reader || member.writer || member.administrator))throw failure('SHARING_ADMISSION_REJECTED');
      observeMembership();emit();
      await syncWithHost().catch(()=>{});
      return state;
    },
    async 'admission.sharing.receive'(packet,sourcePacket) {
      await session.observations.receive(packet);
      if(sourcePacket)await session.observations.receive(sourcePacket);
      await session.observations.reconcile();
      observeMembership();emit();
      return {received:true};
    },
    'admission.keyring.status': async () => ({ keyrings: state.keyrings, enroll: state.keyringEnroll, unlock: state.keyringUnlock }),
    /**
     * Register a passkey keyring (administrators): derive its keys from the passkey's per-page
     * secret and admit it as a reader-only member, which seals every retained epoch to it. Later
     * rotations seal to its public keys, with no passkey prompt.
     */
    async 'admission.keyring.enroll'(secret, { scope } = {}) {
      const which = keyringScope(scope), bytes = secretBytes(secret);
      try {
        const keys=await deriveKeyringKeys(bytes,applicationId);
        try {
          const existing=roster().members.find(member=>member.publicKey===keys.publicKey);
          if(existing) {
            if(!isKeyringMember(existing) || keyringScopeOf(existing)!==which)throw failure('KEYRING_SCOPE_MISMATCH');
            if (which === 'recovery') await addKeyringToGroups(keys.publicKey);
            return {keyring:keys.publicKey,scope:which,created:false};
          }
          // A recovery kit is enrolled by a native Home manager. It does not use host-attested
          // passkey admission, so a private Home may keep a user-held code in Paranoid Mode.
          const nativeRecovery = which === 'recovery' && state.privateLog && state.administrator &&
            (await readControllerAuthority())?.recovery?.key === keys.publicKey;
          if(!state.keyringEnroll && !nativeRecovery) {
            requireAdmin();
            throw failure('KEYRING_UNAVAILABLE','Passkey unlock needs an attested private page outside paranoid mode, with flat key distribution.');
          }
          return await administer(async()=>{
            await acceptedAccessChange(await session.admitMember(keyringMemberRecord(keys,which)));
            await addKeyringToGroups(keys.publicKey);
            return {keyring:keys.publicKey,scope:which,created:true};
          });
        } finally {keys.wipe();}
      } finally {bytes.fill(0);}
    },
    /**
     * Let this waiting device in with a passkey: rebuild the keyring keys, open its lockboxes and
     * sign one operation as the keyring that admits this device (host attestation, owner grant)
     * and seals the page keys to it. Only this account's own devices, never agents or invitees.
     */
    async 'admission.keyring.unlock'(secret) {
      const bytes = secretBytes(secret);
      try { return await unlockWithKeyring(bytes); } finally { bytes.fill(0); }
    },
    /** Remove passkey keyrings (all, or one scope's); each removal rotates the page keys. */
    async 'admission.keyring.remove'({ scope, publicKey = null } = {}) {
      const which = scope === undefined || scope === null ? null : keyringScope(scope);
      return administer(async () => ({ removed: await removeKeyrings(which, publicKey) }));
    },
    async 'admission.blockAuthor'(publicKey, reason) {
      if (!SIGNING.test(publicKey ?? '')) throw failure('MEMBER_KEY_INVALID');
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
      if (!SIGNING.test(publicKey ?? '')) throw failure('MEMBER_KEY_INVALID');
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
        const id = proposal?.id;
        const op = await session.submit({
          visibility: 'public',
          updates: [{ topic: '$admission', input: { action: 'propose', ...(proposal ?? {}) } }],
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

  let lastGroupRequests = '';
  const maybeScheduleGroupRequests = () => {
    if (closed || !session.genesis?.privateLog || !session.isAdministrator(identity.publicKey)) return;
    const reqs = groupRequests(session);
    const sig = Object.keys(reqs).length ? JSON.stringify(reqs) : '';
    if (sig === lastGroupRequests) return;
    lastGroupRequests = sig;
    if (sig) scheduler.dirty('control', { at: Date.now(), reason: 'group-requests' });
  };
  const stopChanges = session.onChange(() => { observeMembership(); emit(); confirmRemovalSoon(); settleFallbacks(); maybeScheduleGroupRequests(); });
  // A provisional control bundle (`readiness.control`, adopted at boot) answers reads only:
  // membership and keys come from this replica's own control replay, and its completion is a
  // status notice, not a change. Re-judge membership then, or an admission that arrived (pushed
  // or synced) while the replay ran would wait for the next poll.
  const stopControl = readiness.subscribe(() => { rosterMemo = null; observeMembership(); emit(); }, { fields: ['control'] });
  const stopStatusNotices = session.onStatus?.(status => { if (observeSnapshotRejections(status) | observeStuck(status)) emit(); }) ?? (() => {});
  const stopStatus = () => { stopControl(); stopStatusNotices(); };
  // If openPageGenesis already fetched fresh control state in its bootstrap RTT, record its
  // revision so the initial admission pass avoids a redundant second control synchronization.
  if (typeof initialControlRevision === 'string' && initialControlRevision.length > 0) {
    revisions.observe('control', initialControlRevision);
    void refresh(['admissions']);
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
      subscribe(listener) {
        const wrapped = value => listener({ topic: 'admission', state: value });
        listeners.add(wrapped);
        upstreamHintListeners.add(listener);
        return () => { listeners.delete(wrapped); upstreamHintListeners.delete(listener); };
      },
    }),
    call: (name, ...args) => actions[name] ? actions[name](...args) : Promise.reject(failure('EXTENSION_UNKNOWN')),
    /** True while a background admission-metadata index is scheduled (diagnostics and tests). */
    get indexPending() { return indexTask !== null; },
    close() {
      if (closed) return; closed = true;
      indexTask?.cancel(); indexTask = null;
      stopOwning(); waitingFallback?.release(); memberFallback?.release();
      stopChanges(); stopStatus(); stopFactsWatch(); lifetime.abort(failure('ADMISSION_CLOSED')); listeners.clear(); upstreamHintListeners.clear();
    },
  });
}
