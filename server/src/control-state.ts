/**
 * Blind-host public control state.
 *
 * The host stores only the canonical LogGenesis, verified public `$*` control
 * operations (`control_ops`), their reachable public CAS nodes (`control_cas`)
 * and admission evidence (`checkpoints`). Chronolog's upstream
 * `replayBlindHostControl()` materializes them with zero decryption keys
 * (`control-replay.ts` owns every replay and the materialized-state cache); its
 * `BlindHostControlResult` is kept verbatim (`state.control`) and read through
 * the small accessors below instead of a re-shaped host copy.
 */
import { bytesToHex, type JsonValue } from '@chronolog/authority';
import {
  decodeOperationCore, decodeSignedOperation, genesisLogId,
  isControlTopic, operationIdDigest, verifySignedOperation,
  type BlindHostControlResult, type KernelOperationInput, type LogGenesis, type SignedOperation,
} from '@chronolog/peer-session/kernel';
import { authorityRecordBytes, type AuthorityRecord } from '../../contract/authority.mjs';
import { currentPrincipal, localAgentGrant, type Principal } from './access';
import { selectedApplication } from './application';
import { asBytes } from './bytes';
import { HttpError } from './http';
import type { Tendril } from './tendril';

export const GENESIS_KEY = 'genesis';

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
  /** On-log expiry: the kernel rejects non-administrator admissions authored at or after it (`invite_expired`). */
  readonly expiresAtMs: number;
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
  /** The std policy mode; `'paranoid'` is paranoid mode (docs/design/PARANOID_MODE.md). */
  readonly mode?: 'attested' | 'paranoid';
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
  readonly branch?: string;
  readonly opId: string;
  readonly author: string;
  readonly timestampMs: number;
  readonly entry: string;
  readonly files: readonly ControlReleaseFile[];
  readonly treeRoot?: string;
  readonly derivation?: string;
}

export interface BranchWritePolicy {
  readonly mode: 'admins' | 'publishers' | 'restricted';
  readonly keys?: readonly string[];
  readonly scopes?: readonly string[];
  readonly allowOwnerAccount?: boolean;
}

export interface BranchReadPolicy {
  readonly mode: 'all' | 'members' | 'restricted';
  readonly keys?: readonly string[];
  readonly accounts?: readonly string[];
  readonly links?: readonly string[];
  readonly groups?: readonly string[];
  readonly hidden?: boolean;
}

export interface BranchPolicy {
  readonly kind: 'shared' | 'personal';
  readonly owner?: { readonly accountId?: string; readonly publicKey?: string };
  readonly label?: string;
  readonly description?: string;
  readonly write: BranchWritePolicy;
  readonly read: BranchReadPolicy;
}

export interface BranchPublicationEntry {
  readonly name: string;
  readonly revision: number;
  readonly current: ControlRelease | null;
  readonly history: readonly ControlRelease[];
  readonly policy: BranchPolicy;
}

export interface PublicationsTopic {
  readonly format?: string;
  readonly defaultBranch?: string;
  readonly revision: number;
  readonly current: ControlRelease | null;
  readonly history: readonly ControlRelease[];
  readonly branches?: Readonly<Record<string, BranchPublicationEntry>>;
  readonly routes?: Readonly<Record<string, string>>;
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

/**
 * Stored control ops whose bytes are hot (in this page object), in author-time order. Ops a stored
 * control snapshot covers may be archived: their row stays (id, author, time: quotas, sync and
 * coverage read it) with empty bytes, which live in a history segment. Every complete-history
 * reader uses `loadControlOpRows` (history-archive.ts) instead.
 */
export function listHotControlOpRows(t: Tendril): Array<{ op_id: string; author: string; author_ts: number; raw: Uint8Array }> {
  return t.db.all<{ op_id: string; author: string; author_ts: number; raw: ArrayBuffer | Uint8Array }>(
    'SELECT op_id, author, author_ts, raw FROM control_ops WHERE LENGTH(raw) > 0 ORDER BY author_ts, author, op_id',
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

/**
 * Verify one public-control SignedOperation. Initialization and publication may
 * require an exact destination; replication leaves target admission to replay.
 */
export async function verifyPublicControlOp(raw: Uint8Array, expectedLogId?: string, allowHistoryInclusion = false): Promise<VerifiedControlOp> {
  let signed: SignedOperation;
  try { signed = decodeSignedOperation(raw); } catch { throw new HttpError(400, 'operation_invalid'); }
  const { core, opId } = await verifySignedOperation(signed);
  if (expectedLogId !== undefined && bytesToHex(core.logId) !== expectedLogId) throw new HttpError(400, 'operation_log_mismatch', 'Operation logId does not match this page');
  if (core.visibility !== 'public') throw new HttpError(400, 'public_control_required', 'Blind host only accepts public control operations');
  // History inclusions have no direct updates. The sync boundary classifies
  // their verified selected leaves before they enter control replay; the
  // kernel then checks the complete atomic inclusion under destination policy.
  if ((!core.updates.length && (!allowHistoryInclusion || core.historyInclusion === undefined)) || core.updates.some(u => !isControlTopic(u.topic))) {
    throw new HttpError(400, 'control_topic_required', 'Blind host only accepts operations targeting $* control topics');
  }
  return { opId: bytesToHex(opId), author: bytesToHex(core.author), authorTimestampMs: core.authorTimestampMs, raw, signed, kernelInput: { opId, core } };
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

const pinnedSnapshotTrust = (state: ControlState): unknown =>
  (state.control.topics.$admission as { snapshotTrust?: unknown } | null | undefined)?.snapshotTrust;

/**
 * Paranoid mode (docs/design/PARANOID_MODE.md): on a host-attested page the std `$admission`
 * policy mode `'paranoid'`; on a multisig page (which admits nobody automatically) snapshot trust
 * `none`. An open page is never paranoid. Like the std reducer, a stored `'strict'` (which
 * `setMode` no longer accepts) reads as paranoid: fail safe.
 */
export function isParanoid(state: ControlState): boolean {
  const policy = admissionPolicy(state);
  if (policy) return policy.mode === 'paranoid' || (policy.mode as string | undefined) === 'strict';
  const roster = state.control.roster;
  return !roster.openRead && !roster.openWrite && pinnedSnapshotTrust(state) === 'none';
}

/** The page's effective `$admission.snapshotTrust` (`'verify'` when unset, `'none'` while paranoid). */
export function snapshotTrust(state: ControlState): 'verify' | 'administrators' | 'none' {
  if (isParanoid(state)) return 'none';
  const value = pinnedSnapshotTrust(state);
  return value === 'administrators' || value === 'none' ? value : 'verify';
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

const DEFAULT_BRANCH_POLICY: BranchPolicy = Object.freeze({
  kind: 'shared',
  write: Object.freeze({ mode: 'publishers' }),
  read: Object.freeze({ mode: 'all' }),
});

/** Normalized branch view of `$publications` (supports both v2 branch state and empty/v1 state). */
export function publicationsBranches(state: ControlState): {
  defaultBranch: string;
  branches: Readonly<Record<string, BranchPublicationEntry>>;
  routes: Readonly<Record<string, string>>;
} {
  const pub = publications(state);
  if (pub.branches && typeof pub.branches === 'object') {
    const defaultBranch = typeof pub.defaultBranch === 'string' && pub.defaultBranch ? pub.defaultBranch : 'main';
    return { defaultBranch, branches: pub.branches, routes: pub.routes ?? {} };
  }
  const main: BranchPublicationEntry = {
    name: 'main',
    revision: pub.revision ?? 0,
    current: pub.current ?? null,
    history: Array.isArray(pub.history) ? pub.history : [],
    policy: DEFAULT_BRANCH_POLICY,
  };
  return { defaultBranch: 'main', branches: { main }, routes: {} };
}

export function finalizedPublications(state: ControlState): PublicationsTopic | null {
  const value = state.control.finalizedTopics?.$publications as Partial<PublicationsTopic> | undefined;
  return value ? {
    revision: value.revision ?? 0,
    current: value.current ?? null,
    history: Array.isArray(value.history) ? value.history : [],
    ...(value.defaultBranch ? { defaultBranch: value.defaultBranch } : {}),
    ...(value.branches ? { branches: value.branches } : {}),
    ...(value.routes ? { routes: value.routes } : {}),
  } : null;
}

function selectServedFrom(
  state: ControlState,
  current: ControlRelease | null,
  history: readonly ControlRelease[],
  finalized: ControlRelease | null,
): ControlRelease | null {
  if (!hasFinalizingPolicy(state)) return current;
  const schedule = admissionSchedule(state);
  const inOpenScope = (release: ControlRelease) => {
    const entry = schedule.filter(item => item.effectiveAfterMs <= release.timestampMs).at(-1);
    return entry === undefined || (entry.policy as { readonly kind?: unknown } | null)?.kind === 'open';
  };
  const open = current && inOpenScope(current) ? current : history.filter(inOpenScope).at(-1) ?? null;
  if (!open || !finalized) return open ?? finalized;
  if (open.timestampMs !== finalized.timestampMs) return open.timestampMs > finalized.timestampMs ? open : finalized;
  if (open.author !== finalized.author) return open.author > finalized.author ? open : finalized;
  return open.opId > finalized.opId ? open : finalized;
}

/** Publications authored in an open scope can serve while a later scope is awaiting evidence. */
export function servedRelease(state: ControlState, branch?: string): ControlRelease | null {
  const { defaultBranch, branches } = publicationsBranches(state);
  const target = branch ?? defaultBranch;
  const entry = branches[target];
  if (!entry) return null;
  const finTopic = finalizedPublications(state);
  const finRelease = finTopic?.branches?.[target]?.current ?? (target === defaultBranch ? finTopic?.current ?? null : null);
  return selectServedFrom(state, entry.current, entry.history, finRelease);
}

/** Every currently served branch release (and whether it is finalized). */
export function servedReleasesByBranch(state: ControlState): Map<string, { branch: string; release: ControlRelease; finalized: boolean }> {
  const { defaultBranch, branches } = publicationsBranches(state);
  const finTopic = finalizedPublications(state);
  const finalizing = hasFinalizingPolicy(state);
  const out = new Map<string, { branch: string; release: ControlRelease; finalized: boolean }>();
  for (const [name, entry] of Object.entries(branches)) {
    const finRelease = finTopic?.branches?.[name]?.current ?? (name === defaultBranch ? finTopic?.current ?? null : null);
    const release = selectServedFrom(state, entry.current, entry.history, finRelease);
    if (!release) continue;
    out.set(name, { branch: name, release, finalized: finalizing && finRelease?.opId === release.opId });
  }
  return out;
}

/** Whether `key` is permitted to publish to `branch` under `$publications` branch policy. */
export function canPublishBranch(state: ControlState, key: string, branch?: string): boolean {
  if (isAdministrator(state, key)) return true;
  const { defaultBranch, branches } = publicationsBranches(state);
  const entry = branches[branch ?? defaultBranch];
  const policy = entry?.policy ?? DEFAULT_BRANCH_POLICY;
  const write = policy.write ?? { mode: 'publishers' };
  if (write.mode === 'admins') return false;
  if (write.mode === 'publishers') return canPublish(state, key);
  if (write.keys?.includes(key)) return true;
  if (policy.owner?.publicKey === key) return true;
  const member = state.control.roster.members.find(m => m.publicKey === key) as { scopes?: readonly string[]; attested?: { accountId?: string } } | undefined;
  if (write.scopes?.length && Array.isArray(member?.scopes)) {
    for (const s of write.scopes) {
      const bare = s.startsWith('scope:') ? s.slice('scope:'.length) : s;
      if (member.scopes.includes(bare) || member.scopes.includes(s)) return true;
    }
  }
  if (policy.owner?.accountId && write.allowOwnerAccount !== false && member?.attested?.accountId === policy.owner.accountId) return true;
  return false;
}

/** Whether `principal` may read/load published branch `branch`. */
export function canReadBranch(
  t: Tendril,
  state: ControlState | null,
  principal: Principal,
  branch: string,
): { allowed: boolean; hidden: boolean } {
  const current = currentPrincipal(t, principal);
  if (!current) return { allowed: false, hidden: false };
  if (!state) return { allowed: true, hidden: false };
  const { branches } = publicationsBranches(state);
  const entry = branches[branch];
  if (!entry) return { allowed: false, hidden: true };
  const policy = entry.policy ?? DEFAULT_BRANCH_POLICY;
  const read = policy.read ?? { mode: 'all' };
  const hidden = Boolean(read.hidden);
  const ownerAccount = t.db.get<string | null>('owner_account', null);
  const keys = principalKeys(t, current);
  if ((current.kind === 'page' && current.accountId && current.accountId === ownerAccount) || keys.some(k => isAdministrator(state, k))) {
    return { allowed: true, hidden };
  }
  if (read.mode === 'all') return { allowed: true, hidden };
  if (read.mode === 'members') {
    const isAnon = current.kind === 'page' && current.openPublic === true && current.accountId === null;
    return { allowed: !isAnon, hidden };
  }
  // mode === 'restricted'
  if (current.kind === 'page') {
    if (current.accountId && (policy.owner?.accountId === current.accountId || read.accounts?.includes(current.accountId))) {
      return { allowed: true, hidden };
    }
    if (read.links?.includes(current.linkId)) return { allowed: true, hidden };
  }
  if (keys.some(k => policy.owner?.publicKey === k || read.keys?.includes(k))) return { allowed: true, hidden };
  if (read.groups?.length) {
    const allowedGroups = new Set(read.groups.map(g => g.toLowerCase()));
    const members = state.control.roster.members as ReadonlyArray<{ publicKey: string; attested?: { accountId?: string; groups?: readonly string[] } }>;
    for (const m of members) {
      const matchesPrincipal = keys.includes(m.publicKey) || (current.kind === 'page' && current.accountId !== null && m.attested?.accountId === current.accountId);
      if (matchesPrincipal && Array.isArray(m.attested?.groups) && m.attested.groups.some(g => allowedGroups.has(String(g).toLowerCase()))) {
        return { allowed: true, hidden };
      }
    }
  }
  return { allowed: false, hidden };
}

/**
 * Resolve which published branch root `P` serves for `principal` (4-step priority):
 * 1. Explicit `$publications.routes` (`account:<id>` or `pk:<hex>`) or `guest_accounts.default_branch`
 * 2. Invite `links.default_branch`
 * 3. Personal branch owned by `principal.accountId`
 * 4. Global `$publications.defaultBranch`
 */
export function resolveParticipantBranch(t: Tendril, state: ControlState | null, principal: Principal): { branch: string; defaultBranch: string; personalized: boolean } {
  if (!state) return { branch: t.db.get<string>('default_branch', 'main'), defaultBranch: t.db.get<string>('default_branch', 'main'), personalized: false };
  const { defaultBranch, branches, routes } = publicationsBranches(state);
  const current = currentPrincipal(t, principal);
  const tryBranch = (candidate: string | null | undefined): string | null => {
    if (!candidate || !branches[candidate]) return null;
    if (!canReadBranch(t, state, principal, candidate).allowed) return null;
    // Only route to a branch that actually has a live version (or fall back to defaultBranch).
    const hasVersion = t.db.one('SELECT 1 AS x FROM branch_versions WHERE branch = ?', candidate);
    return hasVersion ? candidate : null;
  };
  if (current?.kind === 'page') {
    if (current.accountId) {
      const byAccount = tryBranch(routes[`account:${current.accountId}`]);
      if (byAccount) return { branch: byAccount, defaultBranch, personalized: byAccount !== defaultBranch };
      const guestRow = t.db.one<{ default_branch: string | null }>(
        'SELECT default_branch FROM guest_accounts WHERE account_id = ? AND approved = 1 AND default_branch IS NOT NULL ORDER BY created_at DESC LIMIT 1',
        current.accountId,
      );
      const byGuest = tryBranch(guestRow?.default_branch);
      if (byGuest) return { branch: byGuest, defaultBranch, personalized: byGuest !== defaultBranch };
    }
    for (const pk of principalKeys(t, current)) {
      const byPk = tryBranch(routes[`pk:${pk}`]);
      if (byPk) return { branch: byPk, defaultBranch, personalized: byPk !== defaultBranch };
    }
    const linkRow = t.db.one<{ default_branch: string | null }>('SELECT default_branch FROM links WHERE id = ?', current.linkId);
    const byLink = tryBranch(linkRow?.default_branch);
    if (byLink) return { branch: byLink, defaultBranch, personalized: byLink !== defaultBranch };
    if (current.accountId) {
      for (const [name, entry] of Object.entries(branches)) {
        if (entry.policy?.kind === 'personal' && entry.policy.owner?.accountId === current.accountId) {
          const personal = tryBranch(name);
          if (personal) return { branch: personal, defaultBranch, personalized: personal !== defaultBranch };
        }
      }
    }
  }
  return { branch: defaultBranch, defaultBranch, personalized: false };
}

/**
 * Whether publication `version` (a retained `pub_version:<opId>` mapping) is a release the
 * admission frontier has closed over: it can no longer be rolled back, so its pinned files may be
 * cached as immutable. Never under an open schedule (a late revocation can withdraw any release).
 */
export function versionFinalized(t: Tendril, state: ControlState, version: number): boolean {
  const closed = state.control.admission.closedThroughMs;
  if (!hasFinalizingPolicy(state) || closed === null || !Number.isSafeInteger(version) || version <= 0) return false;
  const { branches } = publicationsBranches(state);
  const finTopic = finalizedPublications(state);
  for (const [name, entry] of Object.entries(branches)) {
    const fin = finTopic?.branches?.[name]?.current ?? null;
    for (const release of [...entry.history, ...(entry.current ? [entry.current] : []), ...(fin ? [fin] : [])]) {
      if (t.db.get<number | null>(`pub_version:${release.opId}`, null) === version) return BigInt(release.timestampMs) <= closed;
    }
  }
  return false;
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
  // Another account taking part in this page: listed under "Shared with you" (page_participants).
  if (!existing && accountId !== t.db.get<string | null>('owner_account', null) && t.env.ACCOUNTS) {
    t.ctx.waitUntil(t.env.ACCOUNTS.prepare('INSERT OR IGNORE INTO page_participants(account_id, page_id, recorded_at) SELECT ?, ?, ? WHERE EXISTS(SELECT 1 FROM accounts WHERE id = ?)')
      .bind(accountId, t.tid, t.now(), accountId).run().then(() => undefined, () => undefined));
  }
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
