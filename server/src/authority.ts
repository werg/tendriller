/**
 * Chronolog v2 Blind Host Control Engine inside the Tendril Durable Object.
 *
 * The host stores ONLY:
 * - canonical LogGenesis (`v2_genesis`)
 * - verified public-control SignedOperations (`v2_public_ops`, strictly `$*` topics)
 * - verified public CAS nodes (`v2_public_cas`, e.g. `$reducers` ES Modules)
 * - verified finality checkpoints (`v2_checkpoints`)
 *
 * It runs `TopicKernel({ blindHostMode: true })` over ONLY public-control operations
 * to derive `$permissions`, `$keys`, `$finality`, and `$publications` — bit-for-bit
 * identical to full replicas, without ever seeing encrypted application data or epoch keys.
 */
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import {
  bytesToHex, computeAdmissionScopeId, computeIncludedSetDigest, decodeRecord, encodeRecord, evidenceDigest,
  hexToBytes, recordDigest, signAdmissionCheckpoint, validateApplicationDescription, applicationDescriptionDigest, verifyRecord,
  type AdmissionCheckpointPayload, type AdmissionEvidence, type AdmissionInclusion, type JsonValue, type Signed,
} from '@chronolog/authority';
import {
  ANONYMOUS_AUTHOR, collectControlReferencedCasHashes, computeCasHash, decodeCasNode, decodeEncryptedEnvelope, decodeLogGenesis,
  decodeOperationCore, decodeSignedOperation, encryptedEnvelopeDigest, envelopeMailboxSigningBytes, genesisLogId, hashCasNode, isControlTopic,
  operationIdDigest, replayBlindHostControl as chronologReplayBlindHostControl, verifyEd25519Sync, verifySignedOperation,
  type LogGenesis, type KernelOperationInput, type SignedOperation,
} from '@chronolog/peer-session/kernel';
import {
  authorityRecord, authorityRecordBytes, type AuthorityRecord, type HostAppConfig, type HostApplication,
} from '../../contract/authority.mjs';
import { currentPrincipal, freshPrincipal, pageAccessAllowed, localAgentGrant, requireAgentScope, type Principal } from './access';
import {
  admissionAccounts, agentKeyHex, attestDevice, issueAgentAttestation, pendingAdmissions,
  prunePendingAdmissions, type InviteRedemption,
} from './admissions';
import { closeDiscoveryHubStream, hostRevision, notifyDiscoveryWatchers, type DiscoveryState } from './discovery';
import { closeHubSubscriber, listHubSubscribers, type HubSubscriber } from './hub-streams';
import { closePeerHubStream, type PeerState } from './peers';
import { notifyMcpSyncWatchers } from './publication-watch';
import { hostAttestationKey, loadHostAttestationIdentity } from './host-attestation';
import { selectedApplication } from './application';
import { HttpError, json, readBody, readJson } from './http';
import { sha256Hex } from './ids';
import { etagMatches, immutableObject } from './immutable-cache';
import { pageHostForLabel, pageUrl } from './urls';
import { isActiveCustomDomainForPage } from './custom-domains';
import { isActiveSubdomainForPage } from './subdomains';
import type { Tendril } from './tendril';

const CONFIG = 'application_configuration';
const GENESIS_KEY = 'v2_genesis';
const CHALLENGES = 'application_enrollment_challenges';
const MAX_PUBLIC_OPS = 2048;
const MAX_PUBLIC_CAS_NODES = 1024;
const MAX_PUBLIC_CAS_BYTES = 512 * 1024;
const MAX_PUBLIC_CAS_TOTAL = 8 * 1024 * 1024;
const MAX_CHECKPOINTS = 256;
const MAX_MAILBOX_ITEMS = 4096;
const MAX_MAILBOX_ITEM_BYTES = 256 * 1024;
const MAX_MAILBOX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_MAILBOX_CAS_ITEMS = 2048;
const MAX_MAILBOX_CAS_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_META_KEY = 'v2_latest_snapshot';
const CONTROL_CACHE_KEY = 'v2_control_cache';

interface CachedControlPayload {
  fingerprint: string;
  stateRoot: string;
  historyDigest: string;
  permissions: {
    members: readonly ControlMember[];
    readers: string[];
    writers: string[];
    administrators: string[];
    publishers: string[];
    openReaders: boolean;
    openWriters: boolean;
    blockedAuthors: string[];
    admission: ControlAdmissionPolicy | null;
  };
  keys: MaterializedControlState['keys'];
  finality: MaterializedControlState['finality'];
  publications: MaterializedControlState['publications'];
  finalizedPublications: MaterializedControlState['finalizedPublications'];
  hasActiveFinality: boolean;
  closedThroughMs: string | null;
  everMembers: string[];
  referencedCasHashes: string[];
  mailboxVerifyKeys?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

function controlCacheFingerprint(t: Tendril, logId: string): string {
  const opMeta = t.db.one<{ n: number; last_id: string | null }>('SELECT COUNT(*) AS n, MAX(op_id) AS last_id FROM v2_public_ops');
  const casMeta = t.db.one<{ n: number; last_h: string | null }>('SELECT COUNT(*) AS n, MAX(hash) AS last_h FROM v2_public_cas');
  const cpMeta = t.db.one<{ n: number; max_ct: number | null }>('SELECT COUNT(*) AS n, MAX(closed_through) AS max_ct FROM v2_checkpoints');
  return `${logId}|o:${opMeta?.n ?? 0}:${opMeta?.last_id ?? ''}|c:${casMeta?.n ?? 0}:${casMeta?.last_h ?? ''}|p:${cpMeta?.n ?? 0}:${cpMeta?.max_ct ?? ''}`;
}

function hydrateCachedControl(genesisBytes: Uint8Array, logId: string, cached: CachedControlPayload): MaterializedControlState {
  return {
    logId,
    genesis: decodeLogGenesis(genesisBytes),
    genesisBytes,
    stateRoot: cached.stateRoot,
    historyDigest: cached.historyDigest,
    permissions: {
      members: cached.permissions.members,
      readers: new Set(cached.permissions.readers),
      writers: new Set(cached.permissions.writers),
      administrators: new Set(cached.permissions.administrators),
      publishers: new Set(cached.permissions.publishers),
      openReaders: cached.permissions.openReaders,
      openWriters: cached.permissions.openWriters,
      blockedAuthors: new Set(cached.permissions.blockedAuthors),
      admission: cached.permissions.admission,
    },
    keys: cached.keys,
    finality: cached.finality,
    publications: cached.publications,
    finalizedPublications: cached.finalizedPublications,
    hasActiveFinality: cached.hasActiveFinality,
    closedThroughMs: cached.closedThroughMs !== null ? BigInt(cached.closedThroughMs) : null,
    everMembers: new Set(cached.everMembers),
    referencedCasHashes: new Set(cached.referencedCasHashes),
    mailboxVerifyKeys: cached.mailboxVerifyKeys ?? { default: {} },
    verifiedEvidence: [],
    equivocations: [],
  };
}

function serializeCachedControl(fingerprint: string, state: MaterializedControlState): CachedControlPayload {
  return {
    fingerprint,
    stateRoot: state.stateRoot,
    historyDigest: state.historyDigest,
    permissions: {
      members: state.permissions.members,
      readers: [...state.permissions.readers],
      writers: [...state.permissions.writers],
      administrators: [...state.permissions.administrators],
      publishers: [...state.permissions.publishers],
      openReaders: state.permissions.openReaders,
      openWriters: state.permissions.openWriters,
      blockedAuthors: [...state.permissions.blockedAuthors],
      admission: state.permissions.admission,
    },
    keys: state.keys,
    finality: state.finality,
    publications: state.publications,
    finalizedPublications: state.finalizedPublications,
    hasActiveFinality: state.hasActiveFinality,
    closedThroughMs: state.closedThroughMs !== null ? state.closedThroughMs.toString() : null,
    everMembers: [...state.everMembers],
    referencedCasHashes: [...state.referencedCasHashes],
    mailboxVerifyKeys: state.mailboxVerifyKeys,
  };
}

export const ENROLLMENT_REQUEST_DOMAIN = 'chronolog/enrollment-request/v2';

export interface EnrollmentRequestPayload {
  readonly applicationId: string;
  readonly publicKey: string;
  readonly wrapKey: string;
  readonly pqWrapKey?: string;
  readonly challenge?: string;
  readonly issuedAt?: number;
  readonly nonce?: string;
}

export interface ControlMember {
  readonly publicKey: string;
  readonly wrapKey?: string;
  readonly reader: boolean;
  readonly writer: boolean;
  readonly administrator: boolean;
  readonly publisher: boolean;
  readonly finalizer: boolean;
}

export interface ControlInvite {
  readonly inviteId: string;
  readonly role: 'reader' | 'writer' | 'admin';
  readonly binding: { readonly kind: 'email'; readonly email: string } | { readonly kind: 'open' } | { readonly kind: 'public'; readonly max: number | null };
  readonly expiresAt: number;
  readonly secretDigest: string;
  readonly revoked: boolean;
}

export interface ControlGroupRule {
  readonly ruleId: string;
  readonly group: string;
  readonly role: 'reader' | 'writer' | 'admin';
  readonly label?: string;
}

export interface ControlAdmissionPolicy {
  readonly hostKey?: string;
  readonly mode?: 'attested' | 'strict';
  readonly accounts?: readonly string[];
  readonly grant?: { readonly reader: boolean; readonly writer: boolean; readonly administrator: boolean };
  readonly invites?: readonly ControlInvite[];
  readonly groupPolicy?: { readonly revision?: number; readonly rules: readonly ControlGroupRule[] } | null;
}

export interface ControlReleaseFile {
  readonly path: string;
  readonly hash: string;
  readonly size: number;
  readonly type: string;
}

export interface ControlRelease {
  readonly revision: number;
  readonly opId: string;
  readonly author: string;
  readonly timestampMs: number;
  readonly entry: string;
  readonly files: readonly ControlReleaseFile[];
}

export interface MaterializedControlState {
  readonly logId: string;
  readonly genesis: LogGenesis;
  readonly genesisBytes: Uint8Array;
  readonly stateRoot: string;
  readonly historyDigest: string;
  readonly permissions: {
    readonly members: readonly ControlMember[];
    readonly readers: ReadonlySet<string>;
    readonly writers: ReadonlySet<string>;
    readonly administrators: ReadonlySet<string>;
    readonly publishers: ReadonlySet<string>;
    readonly openReaders: boolean;
    readonly openWriters: boolean;
    readonly blockedAuthors: ReadonlySet<string>;
    readonly admission: ControlAdmissionPolicy | null;
  };
  readonly keys: {
    readonly currentEpoch: number;
    readonly epochs: Readonly<Record<string, {
      readonly epoch: number;
      readonly keyCommitment: string;
      readonly boxes: Readonly<Record<string, { readonly encapsulatedKey: string; readonly ciphertext: string }>>;
    }>>;
  };
  readonly finality: {
    readonly schedule: readonly { readonly effectiveAfterMs: number; readonly policy: JsonValue }[];
  };
  readonly publications: {
    readonly revision: number;
    readonly current: ControlRelease | null;
    readonly history: readonly { readonly revision: number; readonly opId: string; readonly author: string; readonly entry: string }[];
  };
  readonly finalizedPublications: {
    readonly revision: number;
    readonly current: ControlRelease | null;
  } | null;
  readonly hasActiveFinality: boolean;
  readonly closedThroughMs: bigint | null;
  readonly everMembers: ReadonlySet<string>;
  readonly referencedCasHashes: ReadonlySet<string>;
  readonly mailboxVerifyKeys: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly verifiedEvidence: readonly AdmissionEvidence[];
  readonly equivocations: readonly { readonly signer: string; readonly scopeId?: string; readonly reason: string; readonly detail?: string }[];
}

/**
 * Computes the exact set of public CAS hashes reachable from genesis, public control ops,
 * and materialized public control topic states (`$reducers`, `$mounts`, `$builders`, `$publications`,
 * including transitive `chronolog-pkg/v1` / `chronolog-tree/v1` / `chronolog-drv/v1` links).
 */
export async function collectReferencedPublicCasHashes(
  genesis: LogGenesis,
  publicOps: readonly KernelOperationInput[],
  topics: Record<string, unknown>,
  casMap: Map<string, Uint8Array>,
): Promise<Set<string>> {
  return collectControlReferencedCasHashes({
    genesis,
    topics: topics as Readonly<Record<string, any>>,
    publicOps: publicOps.map(op => op.core),
    casNodes: casMap,
  });
}

/** True once the page has either prepared configuration or an initialized v2 genesis. */
export const applicationPrepared = (t: Tendril): boolean =>
  t.db.get(CONFIG, null) !== null || t.db.get(GENESIS_KEY, null) !== null;

interface Challenge { applicationId: string; publicKey: string; accountId: string; challenge: string; expiresAt: number }
const tails = new WeakMap<Tendril, Promise<unknown>>();
const UNPREPARED = 'Prepare or initialize the application first. See /docs/BUILD_AN_APP.md.';

/** Serializes host control mutations, never application transactions or their order. */
export function withAuthorityMutation<T>(t: Tendril, work: () => Promise<T>): Promise<T> {
  const result = (tails.get(t) ?? Promise.resolve()).then(work);
  tails.set(t, result.catch(() => undefined));
  return result;
}

export function decodeRequestAuthorityRecord<T>(value: unknown, limit = 1024 * 1024): T {
  try {
    const record = decodeRecord<T>(authorityRecordBytes(value, limit));
    if (record === null || typeof record !== 'object' || Array.isArray(record) || record instanceof Uint8Array) {
      throw new HttpError(400, 'authority_record_invalid');
    }
    return record;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RangeError) throw new HttpError(400, 'authority_record_invalid');
    throw error;
  }
}

export function authorityError(error: unknown): never {
  if (error instanceof HttpError) throw error;
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : '';
  if (code) {
    throw new HttpError(/SIGNATURE|FORBIDDEN|REQUIRED|DENIED/.test(code) ? 403 : /CONFLICT|MISMATCH|CHANGED/.test(code) ? 409 : 400, code.toLowerCase());
  }
  throw error;
}

export function authorityAccount(t: Tendril, principal: Principal, ownerOnly = false): string {
  const current = currentPrincipal(t, principal), owner = t.db.get<string | null>('owner_account', null);
  if (!current) throw new HttpError(403, 'forbidden');
  if (current.kind === 'page' && current.openPublic === true) {
    if (ownerOnly || !t.db.get<boolean>('v2_open_readers', false)) throw new HttpError(403, 'forbidden');
    const expires = t.expiresAt();
    if (expires !== null && expires <= t.now()) throw new HttpError(410, 'expired');
    return `public:${current.linkId}`;
  }
  if (current.kind === 'page' && (current.role === 'display' || !current.accountId)) throw new HttpError(403, 'forbidden');
  const account = current.kind === 'agent' ? owner ?? `pending:${t.tid}` : current.accountId!;
  if (ownerOnly && current.kind === 'page' && account !== owner) throw new HttpError(403, 'owner_required');
  const expires = t.expiresAt();
  if (expires !== null && expires <= t.now()) throw new HttpError(410, 'expired');
  return account;
}

export async function freshAuthorityAccess(t: Tendril, principal: Principal): Promise<void> {
  const account = authorityAccount(t, principal);
  if (!await freshPrincipal(t, principal) || !await pageAccessAllowed(t) || authorityAccount(t, principal) !== account) {
    throw new HttpError(403, 'forbidden');
  }
}

export function withUnconfiguredApplication<T>(t: Tendril, work: () => Promise<T>): Promise<T> {
  return withAuthorityMutation(t, async () => {
    if (t.db.get(GENESIS_KEY, null)) throw new HttpError(409, 'application_authority_requires_owner');
    return work();
  });
}

function asBytes(value: ArrayBuffer | Uint8Array): Uint8Array {
  return value instanceof Uint8Array ? value.slice() : new Uint8Array(value).slice();
}

export function readStoredGenesisBytes(t: Tendril): Uint8Array | null {
  const rec = t.db.get<AuthorityRecord | null>(GENESIS_KEY, null);
  return rec ? authorityRecordBytes(rec, 1024 * 1024) : null;
}

/** Active Chronolog v2 logId once genesis is initialized, falling back to pre-genesis page application ID. */
export function activeLogId(t: Tendril): string {
  const genesisBytes = readStoredGenesisBytes(t);
  return genesisBytes ? bytesToHex(genesisLogId(genesisBytes)) : selectedApplication(t).id;
}

export function listPublicOpRows(t: Tendril): Array<{ op_id: string; author: string; author_ts: number; raw: Uint8Array }> {
  return t.db.all<{ op_id: string; author: string; author_ts: number; raw: ArrayBuffer | Uint8Array }>(
    'SELECT op_id, author, author_ts, raw FROM v2_public_ops ORDER BY author_ts, author, op_id',
  ).map(row => ({ ...row, raw: asBytes(row.raw) }));
}

/** Op identities only, in canonical order, for set reconciliation without reading signed bytes. */
export function listPublicOpIds(t: Tendril): string[] {
  return t.db.all<{ op_id: string }>('SELECT op_id FROM v2_public_ops ORDER BY author_ts, author, op_id').map(row => row.op_id);
}

/** Signed bytes for the stored public ops a peer does not have yet. */
export function missingPublicOpRecords(t: Tendril, known: ReadonlySet<string>): AuthorityRecord[] {
  const missing = listPublicOpIds(t).filter(id => !known.has(id));
  if (!missing.length) return [];
  // When the peer lacks most ops, one ordered scan beats per-row point reads.
  if (missing.length > 32) return listPublicOpRows(t).filter(row => !known.has(row.op_id)).map(row => authorityRecord(row.raw));
  return missing.map(id => {
    const row = t.db.one<{ raw: ArrayBuffer | Uint8Array }>('SELECT raw FROM v2_public_ops WHERE op_id = ?', id);
    return authorityRecord(asBytes(row!.raw));
  });
}

/** CAS nodes a peer does not have yet; hashes are compared before any bytes are read. */
export function missingPublicCasNodes(t: Tendril, known: ReadonlySet<string>): Array<{ hash: string; bytes: string }> {
  const missing = t.db.all<{ hash: string }>('SELECT hash FROM v2_public_cas ORDER BY hash').map(row => row.hash).filter(hash => !known.has(hash));
  if (!missing.length) return [];
  if (missing.length > 32) return listPublicCasRows(t).filter(row => !known.has(row.hash)).map(row => ({ hash: row.hash, bytes: bytesToHex(row.bytes) }));
  return missing.map(hash => {
    const row = t.db.one<{ bytes: ArrayBuffer | Uint8Array }>('SELECT bytes FROM v2_public_cas WHERE hash = ?', hash);
    return { hash, bytes: bytesToHex(asBytes(row!.bytes)) };
  });
}

/**
 * Decode a stored public-control op without repeating its signature check.
 * Every row of `v2_public_ops` is inserted only after `verifyPublicControlOp`
 * (sync, genesis initialization, peer publication), and only this Durable
 * Object writes its SQLite storage. The stored op ID is still recomputed and
 * compared, so a row can never be replayed under a different identity.
 */
export function storedKernelOp(row: { op_id: string; raw: Uint8Array }): KernelOperationInput {
  const signed = decodeSignedOperation(row.raw);
  const opId = operationIdDigest(signed.coreBytes);
  if (bytesToHex(opId) !== row.op_id) throw new HttpError(500, 'control_store_corrupt', 'A stored control operation does not match its identity');
  return { opId, core: decodeOperationCore(signed.coreBytes) };
}

export function listMailboxEnvelopeRows(t: Tendril): Array<{ digest: string; epoch: number; author: string; raw: Uint8Array }> {
  return t.db.all<{ digest: string; epoch: number; author: string; raw: ArrayBuffer }>(
    'SELECT digest, epoch, author, raw FROM v2_mailbox_envelopes ORDER BY stored_at ASC',
  ).map(r => ({ digest: r.digest, epoch: r.epoch, author: r.author, raw: new Uint8Array(r.raw) }));
}

export function listMailboxPublicOpRows(t: Tendril): Array<{ op_id: string; author: string; raw: Uint8Array }> {
  return t.db.all<{ op_id: string; author: string; raw: ArrayBuffer }>(
    'SELECT op_id, author, raw FROM v2_mailbox_ops ORDER BY author_ts ASC, op_id ASC',
  ).map(r => ({ op_id: r.op_id, author: r.author, raw: new Uint8Array(r.raw) }));
}

export function listMailboxPublicCasRows(t: Tendril): Array<{ hash: string; bytes: Uint8Array }> {
  return t.db.all<{ hash: string; bytes: ArrayBuffer }>(
    "SELECT hash, bytes FROM v2_mailbox_cas WHERE partition = 'public' ORDER BY stored_at ASC",
  ).map(r => ({ hash: r.hash, bytes: new Uint8Array(r.bytes) }));
}

export function listPublicCasRows(t: Tendril): Array<{ hash: string; bytes: Uint8Array }> {
  return t.db.all<{ hash: string; bytes: ArrayBuffer | Uint8Array }>(
    'SELECT hash, bytes FROM v2_public_cas ORDER BY hash',
  ).map(row => ({ hash: row.hash, bytes: asBytes(row.bytes) }));
}

export function listCheckpointRows(t: Tendril): Array<{ scope_id: string; closed_through: number; raw: Uint8Array }> {
  return t.db.all<{ scope_id: string; closed_through: number; raw: ArrayBuffer | Uint8Array }>(
    'SELECT scope_id, closed_through, raw FROM v2_checkpoints ORDER BY closed_through, scope_id',
  ).map(row => ({ ...row, raw: asBytes(row.raw) }));
}

/** Verify and parse a single public-control SignedOperation for `logId`. */
export async function verifyPublicControlOp(
  rawBytes: Uint8Array,
  expectedLogId: string,
): Promise<{ opId: string; author: string; authorTimestampMs: bigint; signed: SignedOperation; kernelInput: KernelOperationInput }> {
  const signed = decodeSignedOperation(rawBytes);
  const { core, opId } = await verifySignedOperation(signed);
  const logIdHex = bytesToHex(core.logId);
  if (logIdHex !== expectedLogId) throw new HttpError(400, 'operation_log_mismatch', 'Operation logId does not match this page');
  if (core.visibility !== 'public') throw new HttpError(400, 'public_control_required', 'Blind host only accepts public control operations');
  if (!core.updates.length || core.updates.some(u => !isControlTopic(u.topic))) {
    throw new HttpError(400, 'control_topic_required', 'Blind host only accepts operations targeting $* control topics');
  }
  const opIdHex = bytesToHex(opId);
  const authorHex = bytesToHex(core.author);
  return {
    opId: opIdHex,
    author: authorHex,
    authorTimestampMs: core.authorTimestampMs,
    signed,
    kernelInput: { opId, core },
  };
}

/**
 * Pure deterministic blind-host materialization powered by Chronolog's upstream
 * `replayBlindHostControl()` (`@chronolog/peer-session/kernel`).
 */
export async function replayBlindHostControl(input: {
  genesisBytes: Uint8Array;
  publicCas: readonly { hash: string; bytes: Uint8Array }[];
  publicOps: readonly KernelOperationInput[];
  checkpoints: readonly AdmissionEvidence[];
}): Promise<MaterializedControlState> {
  const genesis = decodeLogGenesis(input.genesisBytes);
  const logId = bytesToHex(genesisLogId(input.genesisBytes));
  const result = await chronologReplayBlindHostControl({
    genesis,
    publicOps: input.publicOps,
    publicCasNodes: input.publicCas,
    evidence: input.checkpoints,
    wasmModule: quickJsWasm,
  });

  const toMembers = (raw: readonly Record<string, unknown>[]): ControlMember[] =>
    raw
      .filter((m): m is Record<string, unknown> => m !== null && typeof m === 'object' && typeof m.publicKey === 'string')
      .map(m => ({
        publicKey: String(m.publicKey),
        ...(typeof m.wrapKey === 'string' ? { wrapKey: m.wrapKey } : {}),
        reader: Boolean(m.reader),
        writer: Boolean(m.writer),
        administrator: Boolean(m.administrator),
        publisher: Boolean(m.publisher),
        finalizer: Boolean(m.finalizer),
      }));

  const everMembers = new Set<string>();
  for (const pk of result.initialRoster.readers) everMembers.add(pk);
  for (const m of result.initialRoster.members) if (typeof m.publicKey === 'string') everMembers.add(m.publicKey);
  for (const pk of result.roster.readers) everMembers.add(pk);
  for (const m of result.roster.members) if (typeof m.publicKey === 'string') everMembers.add(m.publicKey);

  const permissions: MaterializedControlState['permissions'] = {
    members: toMembers(result.roster.members as readonly Record<string, unknown>[]),
    readers: new Set(result.roster.readers),
    writers: new Set(result.roster.writers),
    administrators: new Set(result.roster.administrators),
    publishers: new Set(result.roster.publishers),
    openReaders: result.roster.openRead,
    openWriters: result.roster.openWrite,
    blockedAuthors: new Set(result.roster.blockedAuthors),
    admission: (result.roster.admission !== null && typeof result.roster.admission === 'object' && !Array.isArray(result.roster.admission))
      ? result.roster.admission as unknown as ControlAdmissionPolicy
      : null,
  };

  const topics = result.topics as Record<string, any>;
  const keys = (topics.$keys ?? { currentEpoch: -1, epochs: {} }) as MaterializedControlState['keys'];
  const rawSchedule = Array.isArray(topics.$admission?.schedule)
    ? topics.$admission.schedule as readonly { readonly effectiveAfterMs: number; readonly policy: JsonValue }[]
    : [{ effectiveAfterMs: -1, policy: { kind: 'open' } }];
  const finality: MaterializedControlState['finality'] = { schedule: rawSchedule };
  const publications = (topics.$publications ?? { revision: 0, current: null, history: [] }) as MaterializedControlState['publications'];
  const hasActiveFinality = rawSchedule.some(entry => {
    const p = entry.policy;
    return p !== null && typeof p === 'object' && !Array.isArray(p) && (p as Record<string, unknown>).kind !== 'open';
  });
  const fPub = result.finalizedTopics ? (result.finalizedTopics as Record<string, any>).$publications : null;
  const finalizedPublications = fPub
    ? { revision: fPub.revision ?? 0, current: fPub.current ?? null }
    : null;

  return {
    logId,
    genesis,
    genesisBytes: input.genesisBytes,
    stateRoot: result.stateRoot,
    historyDigest: result.historyDigest,
    permissions,
    keys,
    finality,
    publications,
    finalizedPublications,
    hasActiveFinality,
    closedThroughMs: result.admission.closedThroughMs,
    everMembers,
    referencedCasHashes: new Set(result.referencedCasHashes),
    mailboxVerifyKeys: result.mailboxVerifyKeys,
    verifiedEvidence: result.admission.verifiedEvidence,
    equivocations: result.admission.equivocations,
  };
}

/** Read and materialize the current v2 blind-host control state (persisted across DO hibernation). */
export async function readControlState(t: Tendril): Promise<MaterializedControlState | null> {
  return t.db.cachedAsync('v2:control-state', async () => {
    const genesisBytes = readStoredGenesisBytes(t);
    if (!genesisBytes) return null;
    const logId = bytesToHex(genesisLogId(genesisBytes));
    const fingerprint = controlCacheFingerprint(t, logId);
    const persisted = t.db.get<CachedControlPayload | null>(CONTROL_CACHE_KEY, null);
    if (persisted && persisted.fingerprint === fingerprint) {
      return hydrateCachedControl(genesisBytes, logId, persisted);
    }
    const publicCas = listPublicCasRows(t);
    const opRows = listPublicOpRows(t);
    const publicOps: KernelOperationInput[] = [];
    for (const row of opRows) {
      const op = storedKernelOp(row);
      if (bytesToHex(op.core.logId) !== logId || op.core.visibility !== 'public') continue;
      publicOps.push(op);
    }
    const checkpoints = listCheckpointRows(t).map(row => decodeRecord<AdmissionEvidence>(row.raw));
    const computed = await replayBlindHostControl({ genesisBytes, publicCas, publicOps, checkpoints });
    try { t.db.set(CONTROL_CACHE_KEY, serializeCachedControl(fingerprint, computed)); } catch {}
    return computed;
  // The persisted copy (`v2_control_cache`) is derived from these inputs, so
  // writing it must not discard this memo; ordinary page traffic does not either.
  }, CONTROL_STATE_DEPS);
}

/** Every input of the materialized control state. */
const CONTROL_STATE_DEPS = ['v2_public_ops', 'v2_public_cas', 'v2_checkpoints', `meta:${GENESIS_KEY}`] as const;

/**
 * Reconcile host-side effects after any public-control state change:
 * 1. Immediately close discovery/relay/rendezvous WebSockets belonging to revoked members.
 * 2. Reconcile active served code release with `$publications` (rolling back / unpublishing
 *    if a late earlier revocation invalidates a provisional release; serving only finalized
 *    releases when `$finality` has an active finalizing policy).
 */
export function reconcileHostEffects(t: Tendril, state: MaterializedControlState): void {
  if (t.db.get<boolean>('v2_open_readers', false) !== state.permissions.openReaders) {
    t.db.set('v2_open_readers', state.permissions.openReaders);
  }
  if (t.db.get<boolean>('v2_open_writers', false) !== state.permissions.openWriters) {
    t.db.set('v2_open_writers', state.permissions.openWriters);
  }
  const previousReaders = new Set(t.db.get<string[]>('v2_known_readers', []));
  const activeReaders = state.permissions.readers;
  const revokedKeys = new Set<string>();
  if (!state.permissions.openReaders) {
    for (const pk of new Set([...previousReaders, ...state.everMembers])) {
      if (!activeReaders.has(pk)) revokedKeys.add(pk);
    }
  }
  const mergedKnown = [...new Set([...previousReaders, ...activeReaders, ...state.everMembers])].sort();
  if (mergedKnown.length !== previousReaders.size || mergedKnown.some(k => !previousReaders.has(k))) {
    t.db.set('v2_known_readers', mergedKnown);
  }

  for (const pk of state.permissions.blockedAuthors) revokedKeys.add(pk);
  if (state.permissions.blockedAuthors.size > 0) {
    for (const pk of state.permissions.blockedAuthors) {
      t.db.run('DELETE FROM v2_mailbox_ops WHERE author = ?', pk);
    }
  }
  if (revokedKeys.size > 0) {
    for (const ws of t.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as { peerId?: string; remotePeerId?: string } | null;
      if (!att) continue;
      if ((att.peerId && revokedKeys.has(att.peerId)) || (att.remotePeerId && revokedKeys.has(att.remotePeerId))) {
        try { ws.close(4003, 'Peer membership revoked'); } catch { /* already closed */ }
      }
    }
    for (const sub of listHubSubscribers<{ peerId?: string }>(t)) {
      if (sub.state?.peerId && revokedKeys.has(sub.state.peerId)) {
        closeHubSubscriber(t, sub, 4003, 'Peer membership revoked');
        if (sub.kind === 'peer-discovery') closeDiscoveryHubStream(t, sub as unknown as HubSubscriber<DiscoveryState>);
        else if (sub.kind === 'rendezvous') closePeerHubStream(t, sub as unknown as HubSubscriber<PeerState>);
      }
    }
  }

  // Reconcile served publication version.
  const effectiveRelease = state.hasActiveFinality
    ? (state.finalizedPublications?.current ?? null)
    : state.publications.current;
  const currentVersion = t.db.get<number>('current', 0);
  if (effectiveRelease === null) {
    if (currentVersion > 0 && t.db.get<boolean>('v2_publications_managed', false)) {
      t.db.set('current', 0);
    }
  } else {
    const mapped = t.db.get<number | null>(`v2_pub_version:${effectiveRelease.opId}`, null);
    if (mapped !== null && mapped !== currentVersion) {
      t.db.set('current', mapped);
    }
  }
  t.db.set('v2_control_summary', {
    stateRoot: state.stateRoot,
    historyDigest: state.historyDigest,
    closedThroughMs: state.closedThroughMs !== null ? state.closedThroughMs.toString() : null,
  });
  try {
    const fp = controlCacheFingerprint(t, state.logId);
    t.db.set(CONTROL_CACHE_KEY, serializeCachedControl(fp, state));
  } catch {}

  // Sync on-log `$admission.admission.groupPolicy` rules into local DO cache & D1 webhook index
  // so org-group admission & GitHub departure webhooks read the replicated on-log policy as SSOT.
  const onLogGroupPolicy = state.permissions.admission?.groupPolicy;
  if (onLogGroupPolicy && Array.isArray(onLogGroupPolicy.rules)) {
    const normalizedRules = onLogGroupPolicy.rules
      .filter(r => r && typeof r.ruleId === 'string' && typeof r.group === 'string' && (r.role === 'reader' || r.role === 'writer' || r.role === 'admin'))
      .map(r => ({
        ruleId: r.ruleId,
        group: r.group.toLowerCase(),
        role: r.role,
        ...(typeof r.label === 'string' && r.label ? { label: r.label } : {}),
      }));
    const prevSerialized = JSON.stringify(t.db.get('onlog_group_rules', null));
    const nextSerialized = JSON.stringify(normalizedRules);
    if (prevSerialized !== nextSerialized) {
      t.db.set('onlog_group_rules', normalizedRules);
      if (t.env.ACCOUNTS) {
        const nowMs = t.now();
        t.afterCommit(() =>
          t.env.ACCOUNTS.batch([
            t.env.ACCOUNTS.prepare('DELETE FROM page_group_rules WHERE page_id = ?').bind(t.tid),
            ...normalizedRules.map(rule =>
              t.env.ACCOUNTS.prepare('INSERT INTO page_group_rules (page_id, rule_id, group_id, role, created_at) VALUES (?, ?, ?, ?, ?)')
                .bind(t.tid, rule.ruleId, rule.group, rule.role, nowMs),
            ),
          ]).then(() => undefined, () => undefined),
        );
      }
    }
  } else if (onLogGroupPolicy === null && t.db.get('onlog_group_rules', null) !== null) {
    t.db.del('onlog_group_rules');
    if (t.env.ACCOUNTS) {
      t.afterCommit(() =>
        t.env.ACCOUNTS.prepare('DELETE FROM page_group_rules WHERE page_id = ?').bind(t.tid).run().then(() => undefined, () => undefined),
      );
    }
  }
}

export async function applicationMetadata(
  t: Tendril,
  options: { readonly includeControl?: boolean } = {},
): Promise<HostApplication & { readonly control?: { readonly publicOps: AuthorityRecord[]; readonly casNodes: Array<{ hash: string; bytes: string }>; readonly checkpoints: AuthorityRecord[]; readonly revision: string } }> {
  const state = await readControlState(t);
  const currentVersion = t.db.get<number>('current', 0);
  let seededVersion: { version: number; entry: string; files: ControlReleaseFile[] } | null = null;
  if (currentVersion > 0 && !t.db.get<boolean>('v2_publications_managed', false)) {
    const vRow = t.db.one<{ entry: string }>('SELECT entry FROM versions WHERE version = ?', currentVersion);
    if (vRow) {
      const files = t.db.all<ControlReleaseFile>('SELECT path, hash, size, type FROM version_files WHERE version = ? ORDER BY path', currentVersion);
      if (files.length > 0) seededVersion = { version: currentVersion, entry: vRow.entry, files };
    }
  }
  const genesisRec = t.db.get<AuthorityRecord | null>(GENESIS_KEY, null);
  const control = options.includeControl && genesisRec !== null
    ? {
        publicOps: listPublicOpRows(t).map(r => authorityRecord(r.raw)),
        casNodes: listPublicCasRows(t).map(r => ({ hash: r.hash, bytes: bytesToHex(r.bytes) })),
        checkpoints: listCheckpointRows(t).map(r => authorityRecord(r.raw)),
        revision: hostRevision(t, 'c'),
      }
    : undefined;
  return {
    selection: selectedApplication(t),
    configuration: t.db.get<HostAppConfig | null>(CONFIG, null),
    genesis: genesisRec,
    stateRoot: state?.stateRoot ?? null,
    historyDigest: state?.historyDigest ?? null,
    currentEpoch: state?.keys.currentEpoch ?? -1,
    closedThroughMs: state?.closedThroughMs !== null && state?.closedThroughMs !== undefined ? state.closedThroughMs.toString() : null,
    hostAttestationKey: hostAttestationKey(t.env),
    admissionAccounts: await admissionAccounts(t),
    ...(seededVersion ? { seededVersion } : {}),
    ...(control ? { control } : {}),
  };
}

function object(value: unknown, fields: readonly string[]): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) {
    throw new HttpError(400, 'bad_request');
  }
  return value as Record<string, any>;
}
const hex = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** Optional pre-genesis metadata preparation (publisher keys, optional tool descriptions). */
export async function prepareApplication(t: Tendril, principal: Principal, input: unknown): Promise<HostApplication> {
  authorityAccount(t, principal, true);
  if (principal.kind === 'agent') requireAgentScope(principal, 'control:write');
  return withAuthorityMutation(t, async () => {
    const value = object(input, ['publisherKeys', 'requestedFinality', 'tools', 'executionProfile']);
    if (value.publisherKeys !== undefined) {
      if (!Array.isArray(value.publisherKeys) || !value.publisherKeys.length || value.publisherKeys.length > 32 ||
        value.publisherKeys.some(key => !hex(key)) || new Set(value.publisherKeys).size !== value.publisherKeys.length) {
        throw new HttpError(400, 'application_configuration_invalid');
      }
    }
    if (value.executionProfile !== undefined && (typeof value.executionProfile !== 'string' || !/^[a-z0-9][a-z0-9_.:-]{0,127}$/.test(value.executionProfile))) {
      throw new HttpError(400, 'application_configuration_invalid');
    }
    if (value.tools !== undefined && (!value.tools || typeof value.tools !== 'object' || Array.isArray(value.tools))) {
      throw new HttpError(400, 'tool_declaration_invalid');
    }
    if (new TextEncoder().encode(JSON.stringify(value)).length > 256 * 1024) {
      throw new HttpError(413, 'application_configuration_too_large');
    }
    const toolDigest = value.tools === undefined ? undefined : await applicationDescriptionDigest(validateApplicationDescription(value.tools));
    const fingerprint = await recordDigest({ ...value, ...(toolDigest === undefined ? {} : { tools: toolDigest }) });
    const existing = t.db.get<string | null>('application_configuration_digest', null);
    await freshAuthorityAccess(t, principal);
    authorityAccount(t, principal, true);
    if (existing !== null && existing !== fingerprint) throw new HttpError(409, 'application_configuration_immutable');
    if (existing === null) {
      t.transaction(() => {
        authorityAccount(t, principal, true);
        t.db.set(CONFIG, value);
        t.db.set('application_configuration_digest', fingerprint);
      });
    }
    return applicationMetadata(t);
  }).catch(authorityError);
}

function parseCasNodesInput(raw: unknown): Array<{ hash: string; bytes: Uint8Array }> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 128) throw new HttpError(400, 'cas_nodes_invalid');
  const out: Array<{ hash: string; bytes: Uint8Array }> = [];
  for (const item of raw) {
    const obj = object(item, ['hash', 'bytes']);
    if (!hex(obj.hash) || typeof obj.bytes !== 'string') throw new HttpError(400, 'cas_nodes_invalid');
    let bytes: Uint8Array;
    if (/^(?:[0-9a-f]{2})*$/u.test(obj.bytes)) {
      bytes = obj.bytes.length ? Uint8Array.from(obj.bytes.match(/../g)!, b => parseInt(b, 16)) : new Uint8Array(0);
    } else {
      throw new HttpError(400, 'cas_nodes_invalid');
    }
    if (bytes.byteLength > MAX_PUBLIC_CAS_BYTES) throw new HttpError(413, 'cas_node_too_large');
    if (hashCasNode(bytes) === obj.hash) {
      try { decodeCasNode(bytes); } catch { throw new HttpError(400, 'cas_nodes_invalid'); }
    } else if (computeCasHash(bytes) !== obj.hash) {
      throw new HttpError(400, 'cas_hash_mismatch');
    }
    out.push({ hash: obj.hash, bytes });
  }
  return out;
}

/** Merge verified public-control ops, public CAS nodes, and checkpoints into the blind host. */
export async function syncControlState(
  t: Tendril,
  principal: Principal,
  input: {
    publicOps?: unknown[];
    casNodes?: unknown[];
    checkpoints?: unknown[];
    knownOpIds?: unknown[];
    knownCasHashes?: unknown[];
  },
): Promise<{
  genesis: AuthorityRecord;
  publicOps: AuthorityRecord[];
  casNodes: Array<{ hash: string; bytes: string }>;
  checkpoints: AuthorityRecord[];
  stateRoot: string;
  historyDigest: string;
  closedThroughMs: string | null;
  addedOps: number;
  addedCasNodes: number;
  addedCheckpoints: number;
  revision: string;
}> {
  const genesisBytes = readStoredGenesisBytes(t);
  if (!genesisBytes) throw new HttpError(409, 'application_uninitialized');
  const logId = bytesToHex(genesisLogId(genesisBytes));

  const incomingCas = parseCasNodesInput(input.casNodes);
  const incomingOpsRaw = Array.isArray(input.publicOps) ? input.publicOps : [];
  if (incomingOpsRaw.length > 256) throw new HttpError(400, 'too_many_operations');
  const incomingCheckpointsRaw = Array.isArray(input.checkpoints) ? input.checkpoints : [];
  if (incomingCheckpointsRaw.length > 64) throw new HttpError(400, 'too_many_checkpoints');

  const knownOps = new Set<string>(Array.isArray(input.knownOpIds) ? input.knownOpIds.filter((x): x is string => typeof x === 'string') : []);
  const knownCas = new Set<string>(Array.isArray(input.knownCasHashes) ? input.knownCasHashes.filter((x): x is string => typeof x === 'string') : []);

  // Read-only fast path: when no new control records are submitted, avoid re-verifying every stored
  // signature and booting QuickJS-NG WASM to replay unchanged state.
  if (incomingCas.length === 0 && incomingOpsRaw.length === 0 && incomingCheckpointsRaw.length === 0) {
    await freshAuthorityAccess(t, principal);
    let summary = t.db.get<{ stateRoot: string; historyDigest: string; closedThroughMs: string | null } | null>('v2_control_summary', null);
    if (!summary) {
      const state = await readControlState(t);
      if (!state) throw new HttpError(409, 'application_uninitialized');
      summary = {
        stateRoot: state.stateRoot,
        historyDigest: state.historyDigest,
        closedThroughMs: state.closedThroughMs !== null ? state.closedThroughMs.toString() : null,
      };
      t.db.set('v2_control_summary', summary);
    }
    const revision = hostRevision(t, 'c');
    const missingOps = missingPublicOpRecords(t, knownOps);
    const missingCas = missingPublicCasNodes(t, knownCas);
    const allCheckpoints = listCheckpointRows(t).map(r => authorityRecord(r.raw));
    return {
      revision,
      genesis: authorityRecord(genesisBytes),
      publicOps: missingOps,
      casNodes: missingCas,
      checkpoints: allCheckpoints,
      stateRoot: summary.stateRoot,
      historyDigest: summary.historyDigest,
      closedThroughMs: summary.closedThroughMs,
      addedOps: 0,
      addedCasNodes: 0,
      addedCheckpoints: 0,
    };
  }

  const verifiedOps: Array<{ opId: string; author: string; authorTimestampMs: bigint; raw: Uint8Array; kernelInput: KernelOperationInput }> = [];
  for (const item of incomingOpsRaw) {
    const raw = authorityRecordBytes(item, 256 * 1024);
    const parsed = await verifyPublicControlOp(raw, logId);
    verifiedOps.push({ opId: parsed.opId, author: parsed.author, authorTimestampMs: parsed.authorTimestampMs, raw, kernelInput: parsed.kernelInput });
  }

  const decodedCheckpoints: Array<{ cp: AdmissionEvidence; raw: Uint8Array; scopeId: string; closedThroughMs: number }> = [];
  for (const item of incomingCheckpointsRaw) {
    const raw = authorityRecordBytes(item, 256 * 1024);
    const cp = decodeRecord<AdmissionEvidence>(raw);
    const payloadObj = cp && typeof cp === 'object' && cp.payload && typeof cp.payload === 'object' && !Array.isArray(cp.payload)
      ? cp.payload as Record<string, unknown>
      : null;
    if (!cp || typeof cp !== 'object' || typeof cp.kind !== 'string' || !payloadObj || payloadObj.logId !== logId) {
      throw new HttpError(400, 'checkpoint_invalid');
    }
    const scopeId = typeof payloadObj.scopeId === 'string' && payloadObj.scopeId.length > 0 ? payloadObj.scopeId : 'default';
    const rawClosed = payloadObj.closedThroughMs;
    const closedThroughMs = typeof rawClosed === 'bigint' ? Number(rawClosed) : (typeof rawClosed === 'number' ? rawClosed : 0);
    decodedCheckpoints.push({ cp, raw, scopeId, closedThroughMs });
  }

  // Decide novelty from identities alone; stored bytes are read only when a replay is needed.
  const storedCasHashes = new Set(t.db.all<{ hash: string }>('SELECT hash FROM v2_public_cas').map(row => row.hash));
  const newCas: Array<{ hash: string; bytes: Uint8Array }> = [];
  for (const node of incomingCas) {
    if (!storedCasHashes.has(node.hash) && !newCas.some(n => n.hash === node.hash)) newCas.push(node);
  }
  const storedOpIds = new Set(listPublicOpIds(t));
  const newOps: typeof verifiedOps = [];
  for (const op of verifiedOps) {
    if (!storedOpIds.has(op.opId) && !newOps.some(n => n.opId === op.opId)) newOps.push(op);
  }
  if (storedOpIds.size + newOps.length > MAX_PUBLIC_OPS) throw new HttpError(413, 'public_ops_limit');

  // If every submitted op/CAS node was already stored and no checkpoints were submitted, skip WASM replay.
  if (newOps.length === 0 && newCas.length === 0 && decodedCheckpoints.length === 0) {
    await freshAuthorityAccess(t, principal);
    let summary = t.db.get<{ stateRoot: string; historyDigest: string; closedThroughMs: string | null } | null>('v2_control_summary', null);
    if (!summary) {
      const state = await readControlState(t);
      if (!state) throw new HttpError(409, 'application_uninitialized');
      summary = {
        stateRoot: state.stateRoot,
        historyDigest: state.historyDigest,
        closedThroughMs: state.closedThroughMs !== null ? state.closedThroughMs.toString() : null,
      };
      t.db.set('v2_control_summary', summary);
    }
    const revision = hostRevision(t, 'c');
    const missingOps = missingPublicOpRecords(t, knownOps);
    const missingCas = missingPublicCasNodes(t, knownCas);
    const allCheckpoints = listCheckpointRows(t).map(r => authorityRecord(r.raw));
    return {
      revision,
      genesis: authorityRecord(genesisBytes),
      publicOps: missingOps,
      casNodes: missingCas,
      checkpoints: allCheckpoints,
      stateRoot: summary.stateRoot,
      historyDigest: summary.historyDigest,
      closedThroughMs: summary.closedThroughMs,
      addedOps: 0,
      addedCasNodes: 0,
      addedCheckpoints: 0,
    };
  }

  // Build candidate set & run TopicKernel in blindHostMode BEFORE committing.
  const existingCas = listPublicCasRows(t);
  const casMap = new Map(existingCas.map(n => [n.hash, n.bytes]));
  for (const node of newCas) casMap.set(node.hash, node.bytes);
  // Stored rows were verified on insert; new ops were verified above.
  const allKernelOps: KernelOperationInput[] = listPublicOpRows(t).map(storedKernelOp);
  for (const op of newOps) allKernelOps.push(op.kernelInput);

  const existingCpRows = listCheckpointRows(t);
  const existingCps = existingCpRows.map(r => decodeRecord<AdmissionEvidence>(r.raw));
  const candidateCps = [...existingCps, ...decodedCheckpoints.map(d => d.cp)];

  // Validate new evidence against materialized $admission.admit()!
  const state = await replayBlindHostControl({
    genesisBytes,
    publicCas: [...casMap.entries()].map(([hash, bytes]) => ({ hash, bytes })),
    publicOps: allKernelOps,
    checkpoints: candidateCps,
  });

  // Verify any newly supplied evidence passed $admission.admit() with zero equivocations!
  const newCps: Array<{ cp: AdmissionEvidence; raw: Uint8Array; scopeId: string; closedThroughMs: number }> = [];
  if (decodedCheckpoints.length > 0) {
    if (state.equivocations.length > 0) {
      throw new HttpError(403, 'checkpoint_unverified', 'Admission evidence triggered equivocation');
    }
    const verifiedDigests = new Set(await Promise.all(state.verifiedEvidence.map(ev => evidenceDigest(ev))));
    for (const item of decodedCheckpoints) {
      if (!verifiedDigests.has(await evidenceDigest(item.cp))) {
        throw new HttpError(403, 'checkpoint_unverified', 'Admission evidence failed policy or handoff verification');
      }
      newCps.push(item);
    }
  }
  if (existingCpRows.length + newCps.length > MAX_CHECKPOINTS) throw new HttpError(413, 'checkpoints_limit');

  const referencedCas = state.referencedCasHashes;
  const acceptedNewCas = newCas.filter(node => referencedCas.has(node.hash));
  const staleExistingCas = existingCas.filter(node => !referencedCas.has(node.hash));
  let totalReferencedBytes = 0;
  for (const hash of referencedCas) {
    const b = casMap.get(hash);
    if (b) totalReferencedBytes += b.byteLength;
  }
  if (referencedCas.size > MAX_PUBLIC_CAS_NODES || totalReferencedBytes > MAX_PUBLIC_CAS_TOTAL) {
    throw new HttpError(413, 'public_cas_limit');
  }

  await freshAuthorityAccess(t, principal);
  if (acceptedNewCas.length > 0 || staleExistingCas.length > 0 || newOps.length > 0 || newCps.length > 0) {
    t.transaction(() => {
      authorityAccount(t, principal);
      for (const node of staleExistingCas) {
        t.db.run('DELETE FROM v2_public_cas WHERE hash = ?', node.hash);
      }
      for (const node of acceptedNewCas) {
        const copy = new Uint8Array(node.bytes.byteLength); copy.set(node.bytes);
        t.db.run('INSERT OR IGNORE INTO v2_public_cas(hash, bytes) VALUES(?, ?)', node.hash, copy.buffer);
      }
      for (const op of newOps) {
        const copy = new Uint8Array(op.raw.byteLength); copy.set(op.raw);
        t.db.run('INSERT OR IGNORE INTO v2_public_ops(op_id, author, author_ts, raw) VALUES(?, ?, ?, ?)',
          op.opId, op.author, Number(op.authorTimestampMs), copy.buffer);
      }
      for (const item of newCps) {
        const copy = new Uint8Array(item.raw.byteLength); copy.set(item.raw);
        t.db.run('INSERT OR REPLACE INTO v2_checkpoints(scope_id, closed_through, raw) VALUES(?, ?, ?)',
          item.scopeId, item.closedThroughMs, copy.buffer);
      }
      prunePendingAdmissions(t, state);
      reconcileHostEffects(t, state);
      notifyDiscoveryWatchers(t, 'c');
    });
  }

  const revision = hostRevision(t, 'c');
  const missingOps = missingPublicOpRecords(t, knownOps);
  const missingCas = missingPublicCasNodes(t, knownCas);
  const allCheckpoints = listCheckpointRows(t).map(r => authorityRecord(r.raw));

  return {
    genesis: authorityRecord(genesisBytes),
    publicOps: missingOps,
    casNodes: missingCas,
    checkpoints: allCheckpoints,
    stateRoot: state.stateRoot,
    historyDigest: state.historyDigest,
    closedThroughMs: state.closedThroughMs !== null ? state.closedThroughMs.toString() : null,
    addedOps: newOps.length,
    addedCasNodes: newCas.length,
    addedCheckpoints: newCps.length,
    revision,
  };
}

const ENROLLMENT_FIELDS = [
  'action', 'publicKey', 'proof', 'invite', 'genesis', 'casNodes', 'publicOps',
  'checkpoints', 'knownOpIds', 'knownCasHashes', 'encryptedEnvelopes', 'knownEnvelopeDigests',
  'request', 'extraInclusions',
];
const JOIN_REQUEST_DOMAIN = 'tendriller-join-request-v1';
const JOIN_REQUESTS_KEY = 'v2_join_requests';
const JOIN_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_JOIN_REQUESTS = 32;

interface JoinRequestPayload {
  readonly applicationId: string;
  readonly publicKey: string;
  readonly wrapKey: string;
  readonly label?: string;
  readonly requestedAt: number;
}

interface StoredJoinRequest {
  readonly publicKey: string;
  readonly wrapKey: string;
  readonly label: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  readonly request: AuthorityRecord;
}

/**
 * Blind Store-and-Forward Mailbox for async peer-to-peer catch-up:
 * - On private logs: stores ONLY opaque AEAD-encrypted envelopes + CAS nodes (zero keys, zero plaintext).
 * - On public logs (`privateLog: false`): stores Ed25519-verified public app ops + CAS nodes so anonymous
 *   visitors hydrate even when the creator is offline, while enforcing `openWriters` and `blockedAuthors`.
 */
/**
 * Detect upstream `TopicKernel.hashSeenOpsSet` blobs (canonical CBOR arrays of
 * `"public:<author>:<opId>"` / `"encrypted:<author>:<opId>"` strings) which are
 * never dereferenced from CAS and must never persist on the blind host.
 */
export function isSeenOpsCasBlob(encoded: Uint8Array): boolean {
  try {
    const node = decodeCasNode(encoded);
    if (node.links.length !== 0 || node.bytes.length === 0) return false;
    const payload = decodeRecord<unknown>(node.bytes);
    if (!Array.isArray(payload) || payload.length === 0) return false;
    return payload.every(item => typeof item === 'string' && /^(?:public|encrypted):[0-9a-f]{64}:/.test(item));
  } catch {
    return false;
  }
}

/**
 * Canonical blind encrypted-envelope validation shared by `syncMailbox` and hosted MCP `handleEnvelopeSync`.
 * Validates logId, enforces `$permissions` write capability, and deduplicates by `encryptedEnvelopeDigest`.
 */
export function validateMailboxEnvelopes(
  t: Tendril,
  state: MaterializedControlState,
  rawItems: readonly Uint8Array[],
  options: { readonly enforceWritePermission?: boolean; readonly maxItems?: number; readonly maxTotalBytes?: number } = {},
): Array<{ digest: string; epoch: number; author: string; raw: Uint8Array }> {
  const canWrite = (author: string): boolean => {
    if (state.permissions.blockedAuthors.has(author)) return false;
    return state.permissions.openWriters || state.permissions.writers.has(author) || state.permissions.administrators.has(author);
  };
  const existingDigests = new Set(t.db.all<{ digest: string }>('SELECT digest FROM v2_mailbox_envelopes').map(r => r.digest));
  const existingBytes = t.db.one<{ total: number }>('SELECT COALESCE(SUM(LENGTH(raw)), 0) AS total FROM v2_mailbox_envelopes')?.total ?? 0;
  const maxItems = options.maxItems ?? MAX_MAILBOX_ITEMS;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_MAILBOX_TOTAL_BYTES;
  const enforceWrite = options.enforceWritePermission !== false;
  const accepted: Array<{ digest: string; epoch: number; author: string; raw: Uint8Array }> = [];
  let addedBytes = 0;

  const ANON_AUTHOR_HEX = bytesToHex(ANONYMOUS_AUTHOR);
  for (const raw of rawItems) {
    let env;
    try { env = decodeEncryptedEnvelope(raw); }
    catch { throw new HttpError(400, 'mailbox_envelope_invalid'); }
    if (bytesToHex(env.logId) !== state.logId) throw new HttpError(400, 'mailbox_log_mismatch');
    const author = bytesToHex(env.author);
    if (enforceWrite) {
      if (author === ANON_AUTHOR_HEX) {
        const ring = env.ring ?? 'default';
        const mbKeyHex = state.mailboxVerifyKeys?.[ring]?.[String(env.epoch)];
        if (!mbKeyHex || !(env.mailboxTag instanceof Uint8Array) || env.mailboxTag.length !== 64) continue;
        if (!verifyEd25519Sync(hexToBytes(mbKeyHex), envelopeMailboxSigningBytes(env), env.mailboxTag)) continue;
      } else if (!canWrite(author)) {
        continue;
      }
    }
    const digest = bytesToHex(encryptedEnvelopeDigest(raw));
    if (existingDigests.has(digest) || accepted.some(e => e.digest === digest)) continue;
    if (existingDigests.size + accepted.length >= maxItems) break;
    if (existingBytes + addedBytes + raw.byteLength > maxTotalBytes) break;
    accepted.push({ digest, epoch: env.epoch, author, raw });
    addedBytes += raw.byteLength;
  }
  return accepted;
}

async function syncMailbox(t: Tendril, principal: Principal, input: Record<string, any>) {
  const state = await readControlState(t);
  if (!state) throw new HttpError(409, 'application_uninitialized', 'Application genesis has not been initialized');
  const logId = state.logId;
  const now = t.now();

  const canWrite = (author: string): boolean => {
    if (state.permissions.blockedAuthors.has(author)) return false;
    return state.permissions.openWriters || state.permissions.writers.has(author) || state.permissions.administrators.has(author);
  };

  // Validate incoming encrypted envelopes (private logs only, 100% blind)
  const rawEnvs = Array.isArray(input.encryptedEnvelopes) ? input.encryptedEnvelopes : [];
  if (rawEnvs.length > 128) throw new HttpError(400, 'too_many_envelopes');
  const newEnvs = state.genesis.privateLog
    ? validateMailboxEnvelopes(t, state, rawEnvs.map(item => authorityRecordBytes(item, MAX_MAILBOX_ITEM_BYTES)))
    : [];

  // Validate incoming public application ops (public logs only, Ed25519-verified, blockedAuthors rejected)
  const rawOps = Array.isArray(input.publicOps) ? input.publicOps : [];
  if (rawOps.length > 128) throw new HttpError(400, 'too_many_operations');
  const existingOpIds = new Set(t.db.all<{ op_id: string }>('SELECT op_id FROM v2_mailbox_ops').map(r => r.op_id));
  const existingOpBytes = t.db.one<{ total: number }>('SELECT COALESCE(SUM(LENGTH(raw)), 0) AS total FROM v2_mailbox_ops')?.total ?? 0;
  const newOps: Array<{ opId: string; author: string; authorTs: number; raw: Uint8Array }> = [];
  let addedOpBytes = 0;

  if (!state.genesis.privateLog) {
    for (const item of rawOps) {
      const raw = authorityRecordBytes(item, MAX_MAILBOX_ITEM_BYTES);
      let signed;
      try { signed = decodeSignedOperation(raw); }
      catch { throw new HttpError(400, 'mailbox_operation_invalid'); }
      const verified = await verifySignedOperation(signed).catch(() => null);
      if (!verified) throw new HttpError(400, 'mailbox_signature_invalid');
      if (bytesToHex(verified.core.logId) !== logId || verified.core.visibility !== 'public') continue;
      if (verified.core.updates.some(u => isControlTopic(u.topic))) continue;
      const author = bytesToHex(verified.core.author);
      if (!canWrite(author)) continue;
      const opId = bytesToHex(verified.opId);
      if (existingOpIds.has(opId) || newOps.some(o => o.opId === opId)) continue;
      if (existingOpIds.size + newOps.length >= MAX_MAILBOX_ITEMS) break;
      if (existingOpBytes + addedOpBytes + raw.byteLength > MAX_MAILBOX_TOTAL_BYTES) break;
      newOps.push({ opId, author, authorTs: Number(verified.core.authorTimestampMs), raw });
      addedOpBytes += raw.byteLength;
    }
  }

  // Validate incoming public CAS nodes only (hash-verified).
  // Private logs NEVER store CAS in the blind mailbox: public control CAS flows
  // through `syncControl` (reachability-filtered into `v2_public_cas`), and private
  // state converges strictly from AEAD `encryptedEnvelopes` replayed locally.
  // Public logs also reject/prune unreferenced `seenOps` blobs that upstream
  // `TopicKernel.hashSeenOpsSet` writes to the `"public"` CAS partition.
  const rawCas = Array.isArray(input.casNodes) ? input.casNodes : [];
  if (rawCas.length > 128) throw new HttpError(400, 'too_many_cas_nodes');
  const existingCasRows = t.db.all<{ hash: string; bytes: ArrayBuffer | Uint8Array }>('SELECT hash, bytes FROM v2_mailbox_cas');
  const existingCasHashes = new Set(existingCasRows.map(r => r.hash));
  const staleMailboxCasHashes = state.genesis.privateLog
    ? existingCasRows.map(r => r.hash)
    : existingCasRows.filter(r => isSeenOpsCasBlob(asBytes(r.bytes))).map(r => r.hash);
  const staleMailboxCasSet = new Set(staleMailboxCasHashes);
  const existingCasBytes = existingCasRows
    .filter(r => !staleMailboxCasSet.has(r.hash))
    .reduce((sum, r) => sum + asBytes(r.bytes).byteLength, 0);
  const newCas: Array<{ hash: string; partition: 'public'; bytes: Uint8Array }> = [];
  let addedCasBytes = 0;

  if (!state.genesis.privateLog) {
    for (const item of rawCas) {
      if (!item || typeof item !== 'object' || !hex(item.hash) || typeof item.bytes !== 'string' || !/^(?:[0-9a-f]{2})*$/.test(item.bytes)) {
        throw new HttpError(400, 'mailbox_cas_invalid');
      }
      if (item.partition === 'private') continue;
      if (item.bytes.length > MAX_PUBLIC_CAS_BYTES * 2) throw new HttpError(413, 'mailbox_cas_too_large');
      const bytes = item.bytes.length === 0 ? new Uint8Array(0) : Uint8Array.from(item.bytes.match(/../g) as string[], (b: string) => parseInt(b, 16));
      if (hashCasNode(bytes) !== item.hash && computeCasHash(bytes, []) !== item.hash) {
        throw new HttpError(400, 'mailbox_cas_hash_mismatch');
      }
      if (isSeenOpsCasBlob(bytes)) continue;
      if (existingCasHashes.has(item.hash) || newCas.some(c => c.hash === item.hash)) continue;
      if (existingCasHashes.size - staleMailboxCasHashes.length + newCas.length >= MAX_MAILBOX_CAS_ITEMS) break;
      if (existingCasBytes + addedCasBytes + bytes.byteLength > MAX_MAILBOX_CAS_TOTAL_BYTES) break;
      newCas.push({ hash: item.hash, partition: 'public', bytes });
      addedCasBytes += bytes.byteLength;
    }
  }

  if (newEnvs.length > 0 || newOps.length > 0 || newCas.length > 0 || staleMailboxCasHashes.length > 0) {
    await freshAuthorityAccess(t, principal);
    t.transaction(() => {
      for (const hash of staleMailboxCasHashes) {
        t.db.run('DELETE FROM v2_mailbox_cas WHERE hash = ?', hash);
      }
      for (const e of newEnvs) {
        const copy = new Uint8Array(e.raw.byteLength); copy.set(e.raw);
        t.db.run('INSERT OR IGNORE INTO v2_mailbox_envelopes(digest, epoch, author, raw, stored_at) VALUES(?, ?, ?, ?, ?)',
          e.digest, e.epoch, e.author, copy.buffer, now);
      }
      for (const o of newOps) {
        const copy = new Uint8Array(o.raw.byteLength); copy.set(o.raw);
        t.db.run('INSERT OR IGNORE INTO v2_mailbox_ops(op_id, author, author_ts, raw, stored_at) VALUES(?, ?, ?, ?, ?)',
          o.opId, o.author, o.authorTs, copy.buffer, now);
      }
      for (const c of newCas) {
        const copy = new Uint8Array(c.bytes.byteLength); copy.set(c.bytes);
        t.db.run('INSERT OR IGNORE INTO v2_mailbox_cas(hash, partition, bytes, stored_at) VALUES(?, ?, ?, ?)',
          c.hash, c.partition, copy.buffer, now);
      }
      if (newEnvs.length > 0 || newOps.length > 0 || newCas.length > 0) {
        notifyDiscoveryWatchers(t, 'm');
        if (newEnvs.length > 0) notifyMcpSyncWatchers(t);
      }
    });
  }

  const knownDigests = new Set<string>(Array.isArray(input.knownEnvelopeDigests) ? input.knownEnvelopeDigests.filter((x): x is string => typeof x === 'string') : []);
  const knownOps = new Set<string>(Array.isArray(input.knownOpIds) ? input.knownOpIds.filter((x): x is string => typeof x === 'string') : []);
  const knownCas = new Set<string>(Array.isArray(input.knownCasHashes) ? input.knownCasHashes.filter((x): x is string => typeof x === 'string') : []);

  const mailboxRevision = hostRevision(t, 'm');
  let truncated = false;
  const bounded = <T,>(rows: T[]): T[] => { if (rows.length > 512) truncated = true; return rows.slice(0, 512); };
  const encryptedEnvelopes = state.genesis.privateLog
    ? bounded(t.db.all<{ digest: string; raw: ArrayBuffer }>('SELECT digest, raw FROM v2_mailbox_envelopes ORDER BY stored_at ASC')
        .filter(r => !knownDigests.has(r.digest)))
        .map(r => authorityRecord(new Uint8Array(r.raw)))
    : [];

  const publicOps = !state.genesis.privateLog
    ? bounded(t.db.all<{ op_id: string; author: string; raw: ArrayBuffer }>('SELECT op_id, author, raw FROM v2_mailbox_ops ORDER BY author_ts ASC, op_id ASC')
        .filter(r => !knownOps.has(r.op_id) && !state.permissions.blockedAuthors.has(r.author)))
        .map(r => authorityRecord(new Uint8Array(r.raw)))
    : [];

  const casNodes = state.genesis.privateLog
    ? []
    : bounded(t.db.all<{ hash: string; partition: string; bytes: ArrayBuffer }>('SELECT hash, partition, bytes FROM v2_mailbox_cas ORDER BY stored_at ASC')
        .filter(r => !knownCas.has(r.hash)))
        .map(r => ({
          hash: r.hash,
          partition: (r.partition === 'private' ? 'private' : 'public') as 'public' | 'private',
          bytes: bytesToHex(new Uint8Array(r.bytes)),
        }));

  return {
    logId,
    privateLog: state.genesis.privateLog,
    encryptedEnvelopes,
    publicOps,
    casNodes,
    addedEnvelopes: newEnvs.length,
    addedOps: newOps.length,
    addedCasNodes: newCas.length,
    // A truncated reply is not a complete view of the mailbox at this revision.
    ...(truncated ? {} : { revision: mailboxRevision }),
  };
}

/**
 * Host-side admission, public-control sync & blind store-and-forward mailbox.
 * The host verifies key proofs, signs host attestations (evidence only), merges
 * member-signed v2 public-control operations into its blind `TopicKernel`, and
 * relays opaque encrypted envelopes or verified public ops for offline peers.
 */
export async function handleEnrollment(t: Tendril, req: Request, principal: Principal): Promise<Response> {
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  const isOpenPublicInitialized = t.db.get(GENESIS_KEY, null) !== null && t.db.get<boolean>('v2_open_readers', false);
  if (principal.kind === 'page') {
    if ((!principal.accountId && !isOpenPublicInitialized) || principal.role === 'display') {
      throw new HttpError(403, 'browser_account_required');
    }
    const served = req.headers.get('x-tendril-origin');
    const pageHost = new URL(pageUrl(t.env, t.tid, 'a'.repeat(26))).hostname.toLowerCase();
    let servedHost: string | null = null; try { servedHost = served ? new URL(served).hostname.toLowerCase() : null; } catch {}
    let originAllowed = Boolean(served && servedHost && servedHost === pageHost);
    if (!originAllowed && served && servedHost) {
      const activeSub = t.activeSubdomain();
      if (activeSub && servedHost === pageHostForLabel(t.env, activeSub) && await isActiveSubdomainForPage(t.env, servedHost, t.tid)) {
        originAllowed = true;
      } else if (await isActiveCustomDomainForPage(t.env, servedHost, t.tid)) {
        originAllowed = true;
      }
    }
    if (!served || !originAllowed || req.headers.get('Origin') !== served) throw new HttpError(403, 'enrollment_origin_forbidden');
  }
  const input = object(await readJson(req, 4 * 1024 * 1024), ENROLLMENT_FIELDS);
  if (principal.kind === 'page' && !principal.accountId && input.action !== 'sync' && input.action !== 'mailbox') {
    throw new HttpError(403, 'browser_account_required');
  }
  try {
    return await withAuthorityMutation(t, async () => {
      await freshAuthorityAccess(t, principal);
      const accountId = authorityAccount(t, principal), applicationId = activeLogId(t);
      const browserOnly = () => { if (principal.kind !== 'page' || !principal.accountId) throw new HttpError(403, 'browser_account_required'); };
      const fields = (...allowed: string[]) => {
        if (Object.keys(input).some(key => key !== 'action' && !allowed.includes(key))) throw new HttpError(400, 'bad_request');
      };

      if (input.action === 'challenge') {
        browserOnly(); fields('publicKey');
        if (!applicationPrepared(t)) throw new HttpError(409, 'application_unprepared', UNPREPARED);
        if (!hex(input.publicKey)) throw new HttpError(400, 'device_key_invalid');
        const challenges = t.db.get<Challenge[]>(CHALLENGES, []).filter(row => row.expiresAt > t.now());
        const previous = challenges.find(row => row.accountId === accountId && row.publicKey === input.publicKey);
        if (previous) return json({ applicationId, publicKey: previous.publicKey, challenge: previous.challenge, expiresAt: previous.expiresAt });
        if (challenges.length >= 32) throw new HttpError(429, 'enrollment_challenges_full');
        const challenge: Challenge = { applicationId, publicKey: input.publicKey, accountId, challenge: crypto.randomUUID(), expiresAt: t.now() + 300_000 };
        t.db.set(CHALLENGES, [...challenges, challenge]);
        return json({ applicationId, publicKey: challenge.publicKey, challenge: challenge.challenge, expiresAt: challenge.expiresAt });
      }

      if (input.action === 'enroll') {
        browserOnly(); fields('proof', 'invite');
        if (!applicationPrepared(t)) throw new HttpError(409, 'application_unprepared', UNPREPARED);
        const proof = decodeRequestAuthorityRecord<Signed<EnrollmentRequestPayload>>(input.proof, 16 * 1024);
        let invite: InviteRedemption | undefined;
        if (input.invite !== undefined) {
          const value = object(input.invite, ['inviteId', 'secret']);
          if (typeof value.inviteId !== 'string' || !/^[0-9a-f]{32}$/.test(value.inviteId) || !hex(value.secret)) throw new HttpError(400, 'invite_invalid');
          invite = { inviteId: value.inviteId, secret: value.secret };
        }
        await verifyRecord(ENROLLMENT_REQUEST_DOMAIN, proof);
        const request = proof.payload;
        if (proof.signer !== request.publicKey || !hex(request.wrapKey)) throw new HttpError(400, 'enrollment_proof_invalid');
        if (request.pqWrapKey !== undefined && (typeof request.pqWrapKey !== 'string' || !/^[0-9a-f]{2432}$/u.test(request.pqWrapKey))) {
          throw new HttpError(400, 'enrollment_proof_invalid');
        }
        if (request.applicationId !== applicationId) throw new HttpError(403, 'enrollment_challenge_invalid');
        // Direct 1-RTT thin-participant enrollment: browser holds an authenticated same-origin
        // OAuth session cookie and proves possession of `identity` with a fresh timestamped signature
        // (no prior `challenge` round-trip or DO write needed). Legacy `{ challenge }` proofs remain supported.
        const isDirectProof = request.challenge === undefined
          && typeof request.issuedAt === 'number'
          && Number.isSafeInteger(request.issuedAt)
          && Math.abs(t.now() - request.issuedAt) <= 300_000
          && typeof request.nonce === 'string'
          && request.nonce.length >= 16
          && request.nonce.length <= 128;
        const matches = (row: Challenge) =>
          row.challenge === request.challenge && row.accountId === accountId && row.publicKey === request.publicKey &&
          row.applicationId === request.applicationId && row.expiresAt > t.now();
        if (!isDirectProof && !t.db.get<Challenge[]>(CHALLENGES, []).some(matches)) {
          throw new HttpError(403, 'enrollment_challenge_invalid');
        }
        await freshAuthorityAccess(t, principal);
        const attestation = await attestDevice(t, {
          accountId,
          publicKey: request.publicKey,
          wrapKey: request.wrapKey,
          ...(request.pqWrapKey ? { pqWrapKey: request.pqWrapKey } : {}),
          invite,
          commit() {
            authorityAccount(t, principal);
            if (!isDirectProof && !t.db.get<Challenge[]>(CHALLENGES, []).some(matches)) {
              throw new HttpError(403, 'enrollment_challenge_invalid');
            }
          },
        });
        return json({ ...await applicationMetadata(t), attestation: authorityRecord(encodeRecord(attestation)) });
      }

      if (input.action === 'enroll-agent') {
        fields();
        if (principal.kind !== 'agent') throw new HttpError(403, 'agent_required');
        const attestation = await issueAgentAttestation(t, principal.agentId);
        return json({ ...await applicationMetadata(t), attestation: authorityRecord(encodeRecord(attestation)) });
      }

      if (input.action === 'initialize') {
        fields('genesis', 'casNodes', 'publicOps');
        return json(await initializeGenesis(t, principal, input.genesis, input.casNodes, input.publicOps));
      }

      if (input.action === 'sync') {
        fields('publicOps', 'casNodes', 'checkpoints', 'knownOpIds', 'knownCasHashes');
        const synced = await syncControlState(t, principal, input);
        return json({ ...await applicationMetadata(t), ...synced });
      }

      if (input.action === 'mailbox') {
        fields('encryptedEnvelopes', 'publicOps', 'casNodes', 'knownEnvelopeDigests', 'knownOpIds', 'knownCasHashes');
        return json(await syncMailbox(t, principal, input));
      }

      if (input.action === 'notary') {
        fields('extraInclusions');
        return json(await notarizeBlindFrontier(t, principal, { extraInclusions: input.extraInclusions }));
      }

      if (input.action === 'join_request') {
        fields('request');
        const state = await readControlState(t);
        if (!state) throw new HttpError(409, 'application_uninitialized', 'Application genesis has not been initialized');
        const signed = decodeRequestAuthorityRecord<Signed<JoinRequestPayload>>(input.request, 8 * 1024);
        await verifyRecord(JOIN_REQUEST_DOMAIN, signed);
        const p = signed.payload;
        if (
          !p ||
          signed.signer !== p.publicKey ||
          !hex(p.publicKey) ||
          !hex(p.wrapKey) ||
          (p.applicationId !== applicationId && p.applicationId !== state.logId) ||
          !Number.isSafeInteger(p.requestedAt)
        ) {
          throw new HttpError(400, 'join_request_invalid');
        }
        if (state.permissions.blockedAuthors.has(p.publicKey)) {
          throw new HttpError(403, 'author_blocked');
        }
        const now = t.now();
        const label = typeof p.label === 'string' && p.label.trim() ? p.label.trim().slice(0, 80) : 'New signer';
        const existing = t.db.get<StoredJoinRequest[]>(JOIN_REQUESTS_KEY, [])
          .filter(r => r.expiresAt > now && r.publicKey !== p.publicKey);
        const next: StoredJoinRequest[] = [
          ...existing.slice(-(MAX_JOIN_REQUESTS - 1)),
          {
            publicKey: p.publicKey,
            wrapKey: p.wrapKey,
            label,
            requestedAt: p.requestedAt,
            expiresAt: now + JOIN_REQUEST_TTL_MS,
            request: authorityRecord(encodeRecord(signed)),
          },
        ];
        t.db.set(JOIN_REQUESTS_KEY, next);
        notifyDiscoveryWatchers(t, 'a');
        return json({ accepted: true, count: next.length });
      }

      if (input.action === 'join_requests') {
        fields();
        const state = await readControlState(t);
        const now = t.now();
        const active = t.db.get<StoredJoinRequest[]>(JOIN_REQUESTS_KEY, [])
          .filter(r => r.expiresAt > now && !state?.permissions.readers.has(r.publicKey) && !state?.permissions.blockedAuthors.has(r.publicKey));
        return json({ requests: active });
      }

      if (input.action === 'admissions') {
        fields();
        const revision = hostRevision(t, 'a');
        const state = await readControlState(t);
        return json({ pending: pendingAdmissions(t, state), revision });
      }

      throw new HttpError(400, 'enrollment_action_invalid');
    });
  } catch (error) {
    return authorityError(error);
  }
}

/** Store a Chronolog v2 LogGenesis once, verifying logId, root admin, and host policy pins. */
async function initializeGenesis(
  t: Tendril,
  principal: Principal,
  genesisRecord: unknown,
  casNodesInput: unknown,
  initialOpsInput: unknown,
): Promise<HostApplication> {
  const genesisBytes = authorityRecordBytes(genesisRecord, 1024 * 1024);
  const stored = readStoredGenesisBytes(t);
  if (stored !== null) {
    if (stored.byteLength === genesisBytes.byteLength && stored.every((b, i) => b === genesisBytes[i])) {
      return applicationMetadata(t);
    }
    throw new HttpError(409, 'application_initialized');
  }

  let genesis: LogGenesis;
  try { genesis = decodeLogGenesis(genesisBytes); }
  catch { throw new HttpError(400, 'authority_genesis_invalid'); }
  const logId = bytesToHex(genesisLogId(genesisBytes));

  const casNodes = parseCasNodesInput(casNodesInput);
  const initialOpsRaw = Array.isArray(initialOpsInput) ? initialOpsInput : [];
  if (initialOpsRaw.length > 32) throw new HttpError(400, 'too_many_operations');
  const verifiedOps: Array<{ opId: string; author: string; authorTimestampMs: bigint; raw: Uint8Array; kernelInput: KernelOperationInput }> = [];
  for (const item of initialOpsRaw) {
    const raw = authorityRecordBytes(item, 256 * 1024);
    const parsed = await verifyPublicControlOp(raw, logId);
    verifiedOps.push({ opId: parsed.opId, author: parsed.author, authorTimestampMs: parsed.authorTimestampMs, raw, kernelInput: parsed.kernelInput });
  }

  // Validate full deterministic blind-host replay & evaluate $permissions via TopicKernel.query()!
  // This decouples Tendriller from any single hardcoded $permissions state shape (supporting
  // attestedMembers, multisigMembers, openMembers, or custom capability reducers).
  let state: MaterializedControlState;
  try {
    state = await replayBlindHostControl({
      genesisBytes,
      publicCas: casNodes,
      publicOps: verifiedOps.map(o => o.kernelInput),
      checkpoints: [],
    });
  } catch {
    throw new HttpError(400, 'authority_genesis_invalid', 'Genesis failed deterministic blind-host replay');
  }

  const admins = [...state.permissions.administrators].filter(pk =>
    (state.permissions.openReaders || state.permissions.readers.has(pk)) &&
    (state.permissions.openWriters || state.permissions.writers.has(pk)),
  );
  if (!admins.length) throw new HttpError(400, 'authority_root_member_invalid');

  const owner = t.db.get<string | null>('owner_account', null);
  if (principal.kind === 'agent') {
    requireAgentScope(principal, 'control:write');
    const grant = localAgentGrant(t, principal.agentId);
    if (!grant || !admins.includes(agentKeyHex(grant.public_key))) {
      throw new HttpError(403, 'initializer_root_required');
    }
  } else if (principal.role !== 'owner' || !owner || principal.accountId !== owner) {
    throw new HttpError(403, 'owner_required');
  }

  // Host-attested admission is OPT-IN: enforce hostKey & admissionAccounts when the log
  // declares an admission policy, while allowing non-host-attested authority models (admission: null)
  // such as multisig or open-write logs without host coupling!
  const admission = state.permissions.admission;
  if (admission !== null) {
    const hostKey = hostAttestationKey(t.env);
    if (!hostKey || !await loadHostAttestationIdentity(t.env)) throw new HttpError(503, 'attestation_unconfigured');
    if (admission.hostKey !== hostKey) throw new HttpError(400, 'admission_host_key_mismatch');
    if (Array.isArray(admission.accounts)) {
      const accounts = await admissionAccounts(t);
      if (accounts.length && accounts.some(acc => !admission.accounts!.includes(acc))) {
        throw new HttpError(400, 'admission_accounts_mismatch');
      }
    }
  }

  const acceptedGenesisCas = casNodes.filter(node => state.referencedCasHashes.has(node.hash));
  await freshAuthorityAccess(t, principal);
  t.transaction(() => {
    authorityAccount(t, principal);
    if (t.db.get(GENESIS_KEY, null) !== null) throw new HttpError(409, 'application_initialized');
    t.db.set(GENESIS_KEY, authorityRecord(genesisBytes));
    for (const node of acceptedGenesisCas) {
      const copy = new Uint8Array(node.bytes.byteLength); copy.set(node.bytes);
      t.db.run('INSERT OR IGNORE INTO v2_public_cas(hash, bytes) VALUES(?, ?)', node.hash, copy.buffer);
    }
    for (const op of verifiedOps) {
      const copy = new Uint8Array(op.raw.byteLength); copy.set(op.raw);
      t.db.run('INSERT OR IGNORE INTO v2_public_ops(op_id, author, author_ts, raw) VALUES(?, ?, ?, ?)',
        op.opId, op.author, Number(op.authorTimestampMs), copy.buffer);
    }
    prunePendingAdmissions(t, state);
    reconcileHostEffects(t, state);
    notifyDiscoveryWatchers(t, 'c');
  });
  return applicationMetadata(t);
}

/**
 * Opt-in Blind Host Notary: when a page's $finality schedule explicitly selects this host's
 * Ed25519 attestation key as a `signed-frontier` signer, sign a strictly monotonic closed-time
 * frontier checkpoint over opaque (opId, authorTimestampMs, author) metadata without ever
 * inspecting encrypted payloads.
 */
export async function notarizeBlindFrontier(
  t: Tendril,
  principal: Principal,
  options: {
    readonly extraInclusions?: readonly { readonly opId: string; readonly authorTimestampMs: number | string; readonly author: string }[];
  } = {},
): Promise<{
  readonly checkpoint: AuthorityRecord;
  readonly closedThroughMs: string;
  readonly includedCount: number;
}> {
  const state = await readControlState(t);
  if (!state) throw new HttpError(409, 'application_uninitialized');
  const hostIdentity = await loadHostAttestationIdentity(t.env);
  if (!hostIdentity) throw new HttpError(503, 'notary_unconfigured');

  const schedule = state.finality.schedule;
  let activeEntry: (typeof schedule)[number] | null = null;
  for (const entry of schedule) {
    const policy = entry.policy;
    if (policy && typeof policy === 'object' && !Array.isArray(policy) &&
        (policy as Record<string, unknown>).kind === 'signed-frontier' &&
        (policy as Record<string, unknown>).signer === hostIdentity.publicKey) {
      activeEntry = entry;
    }
  }
  if (!activeEntry) {
    throw new HttpError(403, 'notary_not_scheduled', 'This page has not opted into the host signed-frontier notary in $admission');
  }

  const scopeId = computeAdmissionScopeId(state.logId, activeEntry.effectiveAfterMs, activeEntry.policy);
  const existingRows = listCheckpointRows(t);
  const existingCps = existingRows.map(r => decodeRecord<AdmissionEvidence>(r.raw));
  const priorClosed = existingCps.reduce((max, cp) => {
    const p = cp.payload as Partial<AdmissionCheckpointPayload> | null;
    const ct = typeof p?.closedThroughMs === 'bigint' ? p.closedThroughMs : typeof p?.closedThroughMs === 'number' ? BigInt(p.closedThroughMs) : -1n;
    return ct > max ? ct : max;
  }, -1n);

  const nowMs = BigInt(Date.now());
  const effMs = BigInt(activeEntry.effectiveAfterMs);
  let closedThroughMs = nowMs > effMs ? nowMs : effMs;
  if (priorClosed >= closedThroughMs) closedThroughMs = priorClosed + 1n;

  const inclusionsByOpId = new Map<string, AdmissionInclusion>();
  // Preserve every previously included op so checkpoints remain strictly cumulative & non-equivocating
  for (const cp of existingCps) {
    const p = cp.payload as Partial<AdmissionCheckpointPayload> | null;
    if (!p || !Array.isArray(p.inclusions)) continue;
    for (const inc of p.inclusions) {
      const ts = typeof inc.authorTimestampMs === 'bigint' ? inc.authorTimestampMs : BigInt(inc.authorTimestampMs);
      if (!inclusionsByOpId.has(inc.opId)) {
        inclusionsByOpId.set(inc.opId, { opId: inc.opId, authorTimestampMs: ts, author: inc.author });
      }
    }
  }
  for (const row of listPublicOpRows(t)) {
    const ts = BigInt(row.author_ts);
    if (ts <= closedThroughMs && !inclusionsByOpId.has(row.op_id)) {
      inclusionsByOpId.set(row.op_id, { opId: row.op_id, authorTimestampMs: ts, author: row.author });
    }
  }
  // Include public mailbox ops (zero plaintext ever read)
  for (const row of t.db.all<{ op_id: string; author: string; author_ts: number }>(
    'SELECT op_id, author, author_ts FROM v2_mailbox_ops WHERE author_ts <= ?',
    Number(closedThroughMs),
  )) {
    const ts = BigInt(row.author_ts);
    if (!inclusionsByOpId.has(row.op_id)) {
      inclusionsByOpId.set(row.op_id, { opId: row.op_id, authorTimestampMs: ts, author: row.author });
    }
  }
  // Allow admitted members to declare opaque (opId, authorTimestampMs, author) tuples for encrypted envelopes
  // already stored in v2_mailbox_envelopes (still 100% blind to plaintext)
  if (Array.isArray(options.extraInclusions)) {
    const HEX32 = /^[0-9a-f]{64}$/u;
    for (const item of options.extraInclusions.slice(0, 256)) {
      if (!item || !HEX32.test(item.opId) || !HEX32.test(item.author)) continue;
      let ts: bigint;
      try { ts = BigInt(item.authorTimestampMs); } catch { continue; }
      if (ts <= closedThroughMs && !inclusionsByOpId.has(item.opId)) {
        inclusionsByOpId.set(item.opId, { opId: item.opId, authorTimestampMs: ts, author: item.author });
      }
    }
  }

  const inclusions = [...inclusionsByOpId.values()].sort((a, b) =>
    a.authorTimestampMs !== b.authorTimestampMs
      ? (a.authorTimestampMs < b.authorTimestampMs ? -1 : 1)
      : (a.opId < b.opId ? -1 : 1),
  );
  const payload: AdmissionCheckpointPayload = {
    logId: state.logId,
    scopeId,
    closedThroughMs,
    includedSetDigest: computeIncludedSetDigest(inclusions.map(i => i.opId)),
    historyDigest: state.historyDigest,
    stateRoot: state.stateRoot,
    inclusions,
  };
  const sig = await signAdmissionCheckpoint(payload, hostIdentity);
  const checkpoint: AdmissionEvidence = {
    kind: 'checkpoint',
    payload,
    data: { signatures: [sig] },
  };
  const verified = await replayBlindHostControl({
    genesisBytes: state.genesisBytes,
    publicCas: listPublicCasRows(t),
    publicOps: listPublicOpRows(t).map(storedKernelOp),
    checkpoints: [...existingCps, checkpoint],
  });
  if (verified.equivocations.length > 0) {
    throw new HttpError(500, 'notary_equivocation_guard');
  }
  const rawCp = encodeRecord(checkpoint);
  await freshAuthorityAccess(t, principal);
  t.transaction(() => {
    authorityAccount(t, principal);
    const copy = new Uint8Array(rawCp.byteLength); copy.set(rawCp);
    t.db.run(
      'INSERT OR REPLACE INTO v2_checkpoints(scope_id, closed_through, raw) VALUES(?, ?, ?)',
      scopeId,
      Number(closedThroughMs),
      copy.buffer,
    );
    t.db.del('v2_control_summary');
    t.db.del(CONTROL_CACHE_KEY);
  });
  notifyDiscoveryWatchers(t, 'c');
  return {
    checkpoint: authorityRecord(rawCp),
    closedThroughMs: closedThroughMs.toString(),
    includedCount: inclusions.length,
  };
}

interface StoredSnapshotMeta {
  hash: string;
  author: string;
  epoch: number;
  stateRoot: string;
  historyDigest: string;
  opCount: number;
  size: number;
  uploadedAt: number;
}

/**
 * Blind R2-cached encrypted Chronolog Snapshot Bundle slot (`GET` / `POST _tendril/peers/snapshot`).
 * The host never decrypts application state; it verifies only the outer Ed25519 member
 * signature against `$permissions` and stores the opaque epoch-encrypted bundle in R2 so
 * cold browsers hydrate in 1 fetch instead of replaying hundreds of mailbox ops.
 */
export async function handleSnapshot(t: Tendril, req: Request, principal: Principal): Promise<Response> {
  if (!t.env.FILES) throw new HttpError(503, 'storage_unavailable', 'Snapshot storage is unavailable');
  const state = await readControlState(t);
  if (!state) throw new HttpError(409, 'application_uninitialized');

  if (req.method === 'GET' || req.method === 'HEAD') {
    const meta = t.db.get<StoredSnapshotMeta | null>(SNAPSHOT_META_KEY, null);
    if (!meta) return new Response(null, { status: 204, headers: { 'Cache-Control': 'private, no-cache' } });
    const etag = `"${meta.hash}"`;
    const headers = new Headers({
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'private, no-cache',
      'ETag': etag,
      'X-Tendril-Snapshot-Epoch': String(meta.epoch),
      'X-Tendril-Snapshot-Ops': String(meta.opCount),
      'X-Tendril-Snapshot-Root': meta.stateRoot,
      'X-Tendril-Snapshot-Digest': meta.historyDigest,
      'X-Content-Type-Options': 'nosniff',
    });
    if (etagMatches(req.headers.get('If-None-Match'), etag)) {
      return new Response(null, { status: 304, headers });
    }
    if (req.method === 'HEAD') {
      headers.set('Content-Length', String(meta.size));
      return new Response(null, { status: 200, headers });
    }
    const cached = await immutableObject(t.env, `t/${t.tid}/snapshots/${meta.hash}`, { context: t.ctx });
    if (!cached) {
      t.db.del(SNAPSHOT_META_KEY);
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'private, no-cache' } });
    }
    const len = cached.headers.get('Content-Length');
    if (len) headers.set('Content-Length', len);
    return new Response(cached.body, { status: 200, headers });
  }

  if (req.method === 'POST') {
    const rawBuf = await readBody(req, MAX_SNAPSHOT_BYTES);
    const raw = new Uint8Array(rawBuf);
    if (raw.byteLength < 32) throw new HttpError(400, 'invalid_snapshot', 'Snapshot bundle is empty');
    let signed: Signed<{
      version?: number;
      logId?: string;
      epoch?: number;
      stateRoot?: string;
      historyDigest?: string;
      opCount?: number;
    }>;
    try {
      signed = decodeRecord(raw);
    } catch {
      throw new HttpError(400, 'invalid_snapshot', 'Malformed snapshot bundle');
    }
    const payload = signed?.payload;
    if (
      !payload || typeof payload !== 'object' ||
      payload.version !== 2 ||
      payload.logId !== state.logId ||
      typeof signed.signer !== 'string' || !/^[0-9a-f]{64}$/.test(signed.signer) ||
      typeof payload.stateRoot !== 'string' || typeof payload.historyDigest !== 'string' ||
      typeof payload.opCount !== 'number' || !Number.isSafeInteger(payload.opCount) || payload.opCount < 0
    ) {
      throw new HttpError(400, 'invalid_snapshot', 'Invalid snapshot metadata');
    }
    const allowedAuthor = state.permissions.openWriters
      ? !state.permissions.blockedAuthors.has(signed.signer)
      : (state.permissions.writers.has(signed.signer) || state.permissions.administrators.has(signed.signer) || state.permissions.readers.has(signed.signer));
    if (!allowedAuthor) {
      throw new HttpError(403, 'forbidden', 'Snapshot signer is not an admitted member');
    }
    const ok = await verifyRecord('chronolog/materialized-snapshot/v2', signed, signed.signer).catch(() => false);
    if (!ok) throw new HttpError(400, 'invalid_snapshot_signature', 'Snapshot signature verification failed');

    const prev = t.db.get<StoredSnapshotMeta | null>(SNAPSHOT_META_KEY, null);
    if (prev && prev.opCount > payload.opCount && prev.epoch === (payload.epoch ?? -1)) {
      return json({ stored: false, reason: 'stale', currentOps: prev.opCount, hash: prev.hash });
    }
    const hash = await sha256Hex(rawBuf);
    if (prev?.hash === hash) {
      return json({ stored: true, deduplicated: true, hash, opCount: prev.opCount });
    }
    await t.env.FILES.put(`t/${t.tid}/snapshots/${hash}`, rawBuf, {
      httpMetadata: { contentType: 'application/octet-stream' },
    });
    const nextMeta: StoredSnapshotMeta = {
      hash,
      author: signed.signer,
      epoch: typeof payload.epoch === 'number' ? payload.epoch : -1,
      stateRoot: payload.stateRoot,
      historyDigest: payload.historyDigest,
      opCount: payload.opCount,
      size: raw.byteLength,
      uploadedAt: t.now(),
    };
    t.db.set(SNAPSHOT_META_KEY, nextMeta);
    // Compact superseded older-epoch mailbox envelopes when a newer-epoch snapshot is stored
    // so long-lived private logs never wedge against MAX_MAILBOX_ITEMS.
    if (nextMeta.epoch > 0) {
      const envCount = t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM v2_mailbox_envelopes')?.n ?? 0;
      if (envCount > 1024) {
        t.db.run('DELETE FROM v2_mailbox_envelopes WHERE epoch < ?', nextMeta.epoch);
      }
    }
    if (prev && prev.hash !== hash) {
      t.ctx.waitUntil(t.env.FILES.delete(`t/${t.tid}/snapshots/${prev.hash}`).catch(() => {}));
    }
    return json({ stored: true, hash, opCount: nextMeta.opCount, size: nextMeta.size }, 201);
  }

  throw new HttpError(405, 'method_not_allowed');
}
