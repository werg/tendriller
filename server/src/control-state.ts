/**
 * Blind-host public control state.
 *
 * The host stores only the canonical LogGenesis, verified public `$*` control
 * operations (`control_ops`), their reachable public CAS nodes (`control_cas`)
 * and admission evidence (`checkpoints`). Chronolog's upstream
 * `replayBlindHostControl()` materializes them with zero decryption keys; its
 * `BlindHostControlResult` is kept verbatim (`state.control`) and read through
 * the small accessors below instead of a re-shaped host copy.
 */
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { bytesToHex, decodeRecord, hexToBytes, type AdmissionEvidence, type JsonValue } from '@chronolog/authority';
import {
  decodeLogGenesis, decodeOperationCore, decodeSignedOperation, genesisLogId,
  isControlTopic, operationIdDigest, replayBlindHostControl as chronologReplayBlindHostControl, verifySignedOperation,
  type BlindHostControlResult, type KernelOperationInput, type LogGenesis, type SignedOperation,
} from '@chronolog/peer-session/kernel';
import { authorityRecordBytes, type AuthorityRecord } from '../../contract/authority.mjs';
import { currentPrincipal, localAgentGrant, type Principal } from './access';
import { selectedApplication } from './application';
import { asBytes } from './bytes';
import { HttpError } from './http';
import { sha256Hex } from './ids';
import runtimeRelease from './runtime-release.json';
import type { Tendril } from './tendril';

export const GENESIS_KEY = 'genesis';
const CONTROL_CACHE_KEY = 'control_cache';
/** Bump when the persisted encoding below changes. */
const CONTROL_CACHE_FORMAT = 'control-cache/3';

export interface ControlState {
  readonly logId: string;
  readonly genesis: LogGenesis;
  readonly genesisBytes: Uint8Array;
  /** Upstream `replayBlindHostControl()` result, unchanged. */
  readonly control: BlindHostControlResult;
}

export interface ControlMember {
  readonly publicKey: string;
  readonly wrapKey?: string;
  readonly reader: boolean;
  readonly writer: boolean;
  readonly administrator: boolean;
  readonly publisher: boolean;
}

export interface ControlInvite {
  readonly inviteId: string;
  readonly role: 'reader' | 'writer' | 'admin';
  readonly binding: { readonly kind: 'email'; readonly email: string } | { readonly kind: 'open' } | { readonly kind: 'public'; readonly max: number | null };
  readonly expiresAt: number;
  readonly secretDigest: string;
  readonly revoked: boolean;
  /** Members the invite may admit; the kernel counts `uses` and refuses non-admin admissions past it. */
  readonly maxUses?: number;
  readonly uses?: number;
}

export interface ControlGroupRule {
  readonly ruleId: string;
  readonly group: string;
  readonly role: 'reader' | 'writer' | 'admin';
  readonly label?: string;
}

/** Host-attested admission policy carried in the `$admission` roster summary. */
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

export interface PublicationsTopic {
  readonly revision: number;
  readonly current: ControlRelease | null;
  readonly history: readonly ControlRelease[];
}

export interface AdmissionScheduleEntry { readonly effectiveAfterMs: number; readonly policy: JsonValue }

// ---------------------------------------------------------------------------
// Stored inputs

export function readStoredGenesisBytes(t: Tendril): Uint8Array | null {
  const rec = t.db.get<AuthorityRecord | null>(GENESIS_KEY, null);
  return rec ? authorityRecordBytes(rec, 1024 * 1024) : null;
}

/** Active Chronolog logId once genesis is initialized, otherwise the page's selected application ID. */
export function activeLogId(t: Tendril): string {
  const genesisBytes = readStoredGenesisBytes(t);
  return genesisBytes ? bytesToHex(genesisLogId(genesisBytes)) : selectedApplication(t).id;
}

export function listControlOpRows(t: Tendril): Array<{ op_id: string; author: string; author_ts: number; raw: Uint8Array }> {
  return t.db.all<{ op_id: string; author: string; author_ts: number; raw: ArrayBuffer | Uint8Array }>(
    'SELECT op_id, author, author_ts, raw FROM control_ops ORDER BY author_ts, author, op_id',
  ).map(row => ({ ...row, raw: asBytes(row.raw) }));
}

export function listControlCasRows(t: Tendril): Array<{ hash: string; bytes: Uint8Array }> {
  return t.db.all<{ hash: string; bytes: ArrayBuffer | Uint8Array }>('SELECT hash, bytes FROM control_cas ORDER BY hash')
    .map(row => ({ hash: row.hash, bytes: asBytes(row.bytes) }));
}

export function listCheckpointRows(t: Tendril): Array<{ scope_id: string; closed_through: number; raw: Uint8Array }> {
  return t.db.all<{ scope_id: string; closed_through: number; raw: ArrayBuffer | Uint8Array }>(
    'SELECT scope_id, closed_through, raw FROM checkpoints ORDER BY closed_through, scope_id',
  ).map(row => ({ ...row, raw: asBytes(row.raw) }));
}

/**
 * Decode a stored control op without repeating its signature check. Every
 * `control_ops` row is inserted only after `verifyPublicControlOp`, and only
 * this Durable Object writes its SQLite storage. The op ID is still recomputed
 * so a row can never be replayed under a different identity.
 */
export function storedKernelOp(row: { op_id: string; raw: Uint8Array }): KernelOperationInput {
  const signed = decodeSignedOperation(row.raw);
  const opId = operationIdDigest(signed.coreBytes);
  if (bytesToHex(opId) !== row.op_id) throw new HttpError(500, 'control_store_corrupt', 'A stored control operation does not match its identity');
  return { opId, core: decodeOperationCore(signed.coreBytes) };
}

export interface VerifiedControlOp {
  readonly opId: string;
  readonly author: string;
  readonly authorTimestampMs: bigint;
  readonly raw: Uint8Array;
  readonly signed: SignedOperation;
  readonly kernelInput: KernelOperationInput;
}

/** Verify and parse one public-control SignedOperation for `expectedLogId`. */
export async function verifyPublicControlOp(raw: Uint8Array, expectedLogId: string): Promise<VerifiedControlOp> {
  let signed: SignedOperation;
  try { signed = decodeSignedOperation(raw); } catch { throw new HttpError(400, 'operation_invalid'); }
  const { core, opId } = await verifySignedOperation(signed);
  if (bytesToHex(core.logId) !== expectedLogId) throw new HttpError(400, 'operation_log_mismatch', 'Operation logId does not match this page');
  if (core.visibility !== 'public') throw new HttpError(400, 'public_control_required', 'Blind host only accepts public control operations');
  if (!core.updates.length || core.updates.some(u => !isControlTopic(u.topic))) {
    throw new HttpError(400, 'control_topic_required', 'Blind host only accepts operations targeting $* control topics');
  }
  return { opId: bytesToHex(opId), author: bytesToHex(core.author), authorTimestampMs: core.authorTimestampMs, raw, signed, kernelInput: { opId, core } };
}

// ---------------------------------------------------------------------------
// Replay and cache

/** Deterministic blind-host materialization by Chronolog's `replayBlindHostControl()`. */
export async function replayBlindHostControl(input: {
  genesisBytes: Uint8Array;
  publicCas: readonly { hash: string; bytes: Uint8Array }[];
  publicOps: readonly KernelOperationInput[];
  checkpoints: readonly AdmissionEvidence[];
}): Promise<ControlState> {
  const genesis = decodeLogGenesis(input.genesisBytes);
  const control = await chronologReplayBlindHostControl({
    genesis,
    publicOps: input.publicOps,
    publicCasNodes: input.publicCas,
    evidence: input.checkpoints,
    wasmModule: quickJsWasm,
  });
  return { logId: bytesToHex(genesisLogId(input.genesisBytes)), genesis, genesisBytes: input.genesisBytes, control };
}

/** Replay the stored inputs, optionally with candidate additions. */
export async function replayStoredControl(t: Tendril, genesisBytes: Uint8Array, extra: {
  publicCas?: readonly { hash: string; bytes: Uint8Array }[];
  publicOps?: readonly KernelOperationInput[];
  checkpoints?: readonly AdmissionEvidence[];
  includedOpIds?: ReadonlySet<string>;
} = {}): Promise<ControlState> {
  const cas = new Map(listControlCasRows(t).map(row => [row.hash, row.bytes]));
  for (const node of extra.publicCas ?? []) cas.set(node.hash, node.bytes);
  const rows = listControlOpRows(t).filter(row => extra.includedOpIds === undefined || extra.includedOpIds.has(row.op_id));
  return replayBlindHostControl({
    genesisBytes,
    publicCas: [...cas].map(([hash, bytes]) => ({ hash, bytes })),
    publicOps: [...rows.map(storedKernelOp), ...(extra.publicOps ?? [])],
    checkpoints: [...listCheckpointRows(t).map(row => decodeRecord<AdmissionEvidence>(row.raw)), ...(extra.checkpoints ?? [])],
  });
}

/** Digest of every replay input: op IDs, CAS hashes and exact checkpoint bytes. */
async function controlInputDigest(t: Tendril, logId: string): Promise<string> {
  const ops = t.db.all<{ op_id: string }>('SELECT op_id FROM control_ops ORDER BY op_id').map(row => row.op_id);
  const cas = t.db.all<{ hash: string }>('SELECT hash FROM control_cas ORDER BY hash').map(row => row.hash);
  const checkpoints = await Promise.all(listCheckpointRows(t).map(async row => `${row.scope_id}:${row.closed_through}:${await sha256Hex(row.raw)}`));
  return sha256Hex(JSON.stringify([CONTROL_CACHE_FORMAT, runtimeRelease.chronologSession, logId, ops, cas, checkpoints]));
}

const TAG = '\u0000chronolog-cache';
function encodeCache(fingerprint: string, control: BlindHostControlResult): string {
  return JSON.stringify({ fingerprint, control }, (_key, value) => {
    if (typeof value === 'bigint') return { [TAG]: 'bigint', v: value.toString() };
    if (value instanceof Set) return { [TAG]: 'set', v: [...value] };
    if (value instanceof Uint8Array) return { [TAG]: 'bytes', v: bytesToHex(value) };
    if (value && typeof value === 'object' && Object.hasOwn(value, TAG)) return { [TAG]: 'object', v: Object.entries(value) };
    return value;
  });
}
function decodeCache(text: string): { fingerprint: string; control: BlindHostControlResult } | null {
  try {
    return JSON.parse(text, (_key, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value) && typeof value[TAG] === 'string') {
        if (value[TAG] === 'bigint') return BigInt(value.v);
        if (value[TAG] === 'set') return new Set(value.v);
        if (value[TAG] === 'bytes') return hexToBytes(value.v);
        if (value[TAG] === 'object') return Object.fromEntries(value.v);
      }
      return value;
    });
  } catch { return null; }
}

/** Every input of the materialized control state. */
const CONTROL_STATE_DEPS = ['control_ops', 'control_cas', 'checkpoints', `meta:${GENESIS_KEY}`] as const;

/**
 * Current control state, memoized per isolate and persisted across hibernation.
 * The persisted copy is keyed by the vendored kernel identity and a digest of
 * every stored input, so replaced checkpoints or a kernel upgrade force a replay.
 */
export function readControlState(t: Tendril): Promise<ControlState | null> {
  return t.db.cachedAsync('control-state', async () => {
    const genesisBytes = readStoredGenesisBytes(t);
    if (!genesisBytes) return null;
    const logId = bytesToHex(genesisLogId(genesisBytes));
    const fingerprint = await controlInputDigest(t, logId);
    const persisted = t.db.get<string | null>(CONTROL_CACHE_KEY, null);
    const cached = persisted ? decodeCache(persisted) : null;
    if (cached?.fingerprint === fingerprint) {
      return { logId, genesis: decodeLogGenesis(genesisBytes), genesisBytes, control: cached.control };
    }
    const state = await replayStoredControl(t, genesisBytes);
    persistControlState(t, fingerprint, state);
    return state;
  // Writing the persisted copy (`control_cache`) must not discard this memo.
  }, CONTROL_STATE_DEPS);
}

function persistControlState(t: Tendril, fingerprint: string, state: ControlState): void {
  // A replay larger than one metadata row is simply not persisted.
  try { t.db.set(CONTROL_CACHE_KEY, encodeCache(fingerprint, state.control)); } catch {}
}

/** Persist a freshly replayed state for the inputs now stored (call after committing them). */
export async function rememberControlState(t: Tendril, state: ControlState): Promise<void> {
  persistControlState(t, await controlInputDigest(t, state.logId), state);
}

// ---------------------------------------------------------------------------
// Accessors over the upstream result

export const roster = (state: ControlState) => state.control.roster;
export const isBlocked = (state: ControlState, key: string): boolean => state.control.roster.blockedAuthors.includes(key);
export const isReader = (state: ControlState, key: string): boolean =>
  !isBlocked(state, key) && (state.control.roster.openRead || state.control.roster.readers.includes(key));
export const isAdministrator = (state: ControlState, key: string): boolean => state.control.roster.administrators.includes(key);
export const canWrite = (state: ControlState, key: string): boolean =>
  !isBlocked(state, key) && (state.control.roster.openWrite || state.control.roster.writers.includes(key) || isAdministrator(state, key));
export const canPublish = (state: ControlState, key: string): boolean =>
  state.control.roster.publishers.includes(key) || isAdministrator(state, key);

/** Normalized roster members (`{ kind: 'roster' }` query). */
export function rosterMembers(state: ControlState): ControlMember[] {
  return state.control.roster.members
    .filter(m => typeof m.publicKey === 'string')
    .map(m => ({
      publicKey: String(m.publicKey),
      ...(typeof m.wrapKey === 'string' ? { wrapKey: m.wrapKey } : {}),
      reader: Boolean(m.reader),
      writer: Boolean(m.writer),
      administrator: Boolean(m.administrator),
      publisher: Boolean(m.publisher),
    }));
}

/** Every key the roster names now or named at genesis, including removed members. */
export function rosterKeys(state: ControlState): Set<string> {
  const { roster: now, initialRoster: initial } = state.control;
  const keys = new Set<string>([...initial.readers, ...now.readers, ...now.removedMembers]);
  for (const member of [...initial.members, ...now.members]) if (typeof member.publicKey === 'string') keys.add(member.publicKey);
  keys.delete('*');
  return keys;
}

export function admissionPolicy(state: ControlState): ControlAdmissionPolicy | null {
  const value = state.control.roster.admission;
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as unknown as ControlAdmissionPolicy : null;
}

/**
 * Highest epoch key group `group` can have reached: its latest `$keys.groups[group]` epoch, or 0
 * for the default group of a private log whose creator holds epoch 0 before publishing any lockbox.
 * A non-default group that is not on the log has reached no epoch (`-1`).
 */
export const reachedEpoch = (state: ControlState, group = 'default'): number =>
  state.genesis.privateLog && group === 'default' ? Math.max(0, currentEpoch(state)) : currentEpoch(state, group);

/** Latest epoch of key group `group` in `$keys.groups` (`-1` before its first). */
export function currentEpoch(state: ControlState, group = 'default'): number {
  const keys = state.control.topics.$keys as { groups?: Record<string, { currentEpoch?: unknown } | undefined> } | null | undefined;
  const value = keys && typeof keys === 'object' ? keys.groups?.[group]?.currentEpoch : undefined;
  return Number.isSafeInteger(value) ? value as number : -1;
}

export function admissionSchedule(state: ControlState): readonly AdmissionScheduleEntry[] {
  return state.control.admissionSchedule;
}

/** Whether any scheduled history policy closes frontiers (anything but `open`). */
export const hasFinalizingPolicy = (state: ControlState): boolean => admissionSchedule(state).some(entry => {
  const policy = entry.policy;
  return policy !== null && typeof policy === 'object' && !Array.isArray(policy) && (policy as Record<string, unknown>).kind !== 'open';
});

export function publications(state: ControlState): PublicationsTopic {
  return (state.control.topics.$publications ?? { revision: 0, current: null, history: [] }) as unknown as PublicationsTopic;
}

export function finalizedPublications(state: ControlState): Pick<PublicationsTopic, 'revision' | 'current'> | null {
  const value = state.control.finalizedTopics?.$publications as Partial<PublicationsTopic> | undefined;
  return value ? { revision: value.revision ?? 0, current: value.current ?? null } : null;
}

/** Publications authored in an open scope can serve while a later scope is awaiting evidence. */
export function servedRelease(state: ControlState): ControlRelease | null {
  const { current, history } = publications(state);
  if (!hasFinalizingPolicy(state)) return current;
  const schedule = admissionSchedule(state);
  const inOpenScope = (release: ControlRelease) => {
    const entry = schedule.filter(item => item.effectiveAfterMs <= release.timestampMs).at(-1);
    return entry === undefined || (entry.policy as { readonly kind?: unknown } | null)?.kind === 'open';
  };
  const open = current && inOpenScope(current) ? current : history.filter(inOpenScope).at(-1) ?? null;
  const finalized = finalizedPublications(state)?.current ?? null;
  if (!open || !finalized) return open ?? finalized;
  if (open.timestampMs !== finalized.timestampMs) return open.timestampMs > finalized.timestampMs ? open : finalized;
  if (open.author !== finalized.author) return open.author > finalized.author ? open : finalized;
  return open.opId > finalized.opId ? open : finalized;
}

export const closedThroughMs = (state: ControlState): string | null =>
  state.control.admission.closedThroughMs === null ? null : state.control.admission.closedThroughMs.toString();

// ---------------------------------------------------------------------------
// Principal membership

/** Remember which account proved possession of a device key (admission requests, join requests). Never reassigns an existing key to another account. */
export function recordMemberAccount(t: Tendril, publicKey: string, accountId: string): void {
  const existing = t.db.one<{ account_id: string }>('SELECT account_id FROM member_accounts WHERE public_key = ?', publicKey);
  if (existing && existing.account_id !== accountId) return;
  t.db.run(`INSERT INTO member_accounts(public_key, account_id, recorded_at) VALUES(?, ?, ?)
    ON CONFLICT(public_key) DO UPDATE SET recorded_at = excluded.recorded_at`, publicKey, accountId, t.now());
}

/** Device keys this authenticated principal is known to hold. */
export function principalKeys(t: Tendril, principal: Principal): string[] {
  const current = currentPrincipal(t, principal);
  if (!current) return [];
  if (current.kind === 'agent') {
    const grant = localAgentGrant(t, current.agentId);
    if (!grant) return [];
    const binary = atob(grant.public_key.replace(/-/g, '+').replace(/_/g, '/'));
    return binary.length === 32 ? [bytesToHex(Uint8Array.from(binary, char => char.charCodeAt(0)))] : [];
  }
  if (!current.accountId) return [];
  return t.db.all<{ public_key: string }>('SELECT public_key FROM member_accounts WHERE account_id = ?', current.accountId).map(row => row.public_key);
}

/**
 * Whether an authenticated principal participates in this log as a reader or
 * writer: the page owner always does; on open logs any principal does; otherwise
 * one of the principal's attested device keys must hold the role.
 */
export function principalHasRole(t: Tendril, state: ControlState, principal: Principal, role: 'read' | 'write'): boolean {
  const current = currentPrincipal(t, principal);
  if (!current) return false;
  if (role === 'read' && state.control.roster.openRead) return true;
  if (role === 'write' && state.control.roster.openWrite) return true;
  if (current.kind === 'page' && current.accountId && current.accountId === t.db.get<string | null>('owner_account', null)) return true;
  return principalKeys(t, principal).some(key => role === 'read' ? isReader(state, key) : canWrite(state, key));
}

export function requirePrincipalRole(t: Tendril, state: ControlState, principal: Principal, role: 'read' | 'write'): void {
  if (!principalHasRole(t, state, principal, role)) {
    throw new HttpError(403, 'participant_member_required', role === 'read'
      ? 'Only admitted readers can read this log through the host'
      : 'Only admitted writers can write this log through the host');
  }
}
