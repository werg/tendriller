import { HOME_SETUP_KEY, HOME_INITIALIZATION_DOMAIN, homeInitializationPayload, validHomeAuthorityPolicy, validHomeOutbox, type HomeSetup } from '../../../contract/home-setup.mjs';
import { readSocketAttachment } from '../socket-state';
/**
 * Chronolog blind-host control engine inside the Tendril Durable Object.
 *
 * The host stores only the canonical LogGenesis, verified public `$*` control
 * operations, their reachable public CAS nodes and admission evidence
 * (see `state.ts`), plus the blind store-and-forward mailbox
 * (`mailbox.ts`). Upstream `replayBlindHostControl()` derives `$admission`,
 * `$keys`, `$seals` and `$publications` bit-for-bit like every replica, without
 * ever seeing encrypted application data or epoch keys.
 */
import { versionTreeRoot } from '../release-tree';
import {
  bytesToHex, computeAdmissionEpochId, computeIncludedSetDigest, decodeRecord, encodeRecord, evidenceDigest, hasCheckpointCoverage,
  recordDigest, signAdmissionCheckpoint, signHostPass, validateApplicationDescription, applicationDescriptionDigest, verifyRecord,
  type AdmissionCheckpointPayload, type AdmissionEvidence, type Signed,
} from '@chronolog/authority';
import {
  authorityPolicyOf, outboxPolicyOf, ContentAddressedStore, MemoryBytesStore, collectControlReferencedCasHashes, createReplayCheckpoint, decodeSignedOperation, parseCasRef, putCoverage,
  decodeLogGenesis, genesisLogId, keyedMapEntries, MAX_CONTROL_OP_BYTES, type ControlAdmissionSummary, type KeyedMap,
} from '@chronolog/peer-session/kernel';
import {
  authorityRecord, authorityRecordBytes, type AuthorityRecord, type HostAppConfig, type HostApplication,
} from '../../../contract/authority.mjs';
import { currentPrincipal, freshPrincipal, pageAccessAllowed, accountActive, localAgentGrant, requireAgentScope, type Principal } from '../access';
import {
  admissionAccounts, agentKeyHex, attestDevice, issueAgentAttestation, pageReferencedGroups, pendingAdmissions,
  prunePendingAdmissions, type InviteRedemption,
} from '../attestation-issuer';
import { selectedApplication } from '../application';
import { asBytes, blob, isHex32, isSigningKey, isWrapKey, parseCasNodesInput, verifyCasNodes, type CasNodeInput } from '../bytes';
import {
  GENESIS_KEY, admissionPolicy, admissionSchedule, canWrite, closedThroughMs, currentEpoch, isAdministrator,
  isBlocked, isReader, listCheckpointRows, listControlCasRows, listHotControlOpRows, principalKeys, readStoredGenesisBytes, recordMemberAccount,
  memberAccountIds, publicationsBranches, requirePrincipalRole, rosterKeys, servedRelease, servedReleasesByBranch, storedKernelOp, verifyPublicControlOp,
  type ControlState, type VerifiedControlOp,
} from './state';
import { commitControlState, controlReplayRuntime, readControlState, replayBlindHostControl, withControlCandidate } from './replay';
import { bootstrapControlCas, bootstrapControlSnapshot, controlSnapshotReferencedCas } from './snapshot';
import { closeDiscoveryHubStream, hostRevision, notifyDiscoveryWatchers, queueAdmissionPush, type DiscoveryState } from '../discovery';
import { notifyUpstreamSubscribers } from '../upstream-hints';
import { closeHubSubscriber, listHubSubscribers, type HubSubscriber } from '../hub-streams';
import { closePeerHubStream, type PeerState } from '../peers';
import { hostAttestationKey, loadHostAttestationIdentity } from '../host-attestation';
import { isAllowedPageHost } from '../hostnames';
import { HttpError, json, readJson } from '../http';
import { listMailboxCasRows, MailboxInputError } from '../mailbox';
import { historyRowsRemoved, loadControlCasRows, loadControlOpRows, publicHistory, scheduleHistoryArchive } from '../history-archive';
import { accountRequiresParanoid, forbiddenDowngrades, requireParanoidFor } from '../paranoid';
import { recordColdVisit } from '../app-snapshot';
import { notifyPublicationWatchers } from '../publication-watch';
import { pageUrl, publicBase } from '../urls';
import { dispatchDeviceAttestedToParticipants } from '../cloud-participants';
import '../steward';
import type { Tendril } from '../tendril';

const CONFIG = 'application_configuration';
const ENROLLMENT_NONCES = 'enrollment_nonces';
/**
 * Stored public control ops: `total` for the page, `perAuthor` for a non-administrator author, and
 * the last `administratorReserve` slots kept for administrators' revocations. Stored ops are the
 * page's complete control history (cold boot, snapshot coverage, notarization and sync's id sets
 * all read it); nothing deletes them. Not frozen so tests can exercise the refusals.
 */
export const CONTROL_OP_LIMITS = { total: 65_536, perAuthor: 4096, administratorReserve: 1024 };
/**
 * Public control CAS the host retains: referenced nodes only, each at most `nodeBytes`. Together
 * at most `nodes` / `totalBytes` (reducer code, packages, publication trees, TreeKEM nodes), plus
 * an allowance the accepted `$keys` state earns (`controlCasQuota`): CAS lockbox sets and grant
 * nodes of large key groups (Chronolog `chronolog-lockbox-set/v1`, `chronolog-lockbox-grant/v1`)
 * grow with members x rotations. Full ML-DSA-65 recipient names and ML-KEM-768 encapsulations
 * require an 8 KiB per-recipient allowance for their canonical records. Each lockbox-set
 * epoch earns that allowance (plus `lockboxSetNodes` nodes) and per granted `{ ref }` box, capped at `maxNodes` /
 * `maxTotalBytes` whatever the state says. Not frozen so tests can exercise per-hash quota
 * refusals without uploading megabytes.
 */
export const CONTROL_CAS_LIMITS = {
  nodes: 4096, nodeBytes: 2 * 1024 * 1024, totalBytes: 32 * 1024 * 1024,
  lockboxBytes: 8 * 1024, lockboxSetNodes: 258,
  // The host replays control with every retained node in memory (`replay.ts`), within
  // the Durable Object's 128 MB isolate: the ceiling leaves room for the kernel.
  maxNodes: 16_384, maxTotalBytes: 48 * 1024 * 1024,
};

/**
 * The control CAS quota of a judged control state: the base limits plus the allowance its
 * `$keys` lockbox sets (`boxesRef` + `activeMembers`) and CAS grant boxes (`{ ref }`) earn. Only
 * state the `chronolog/groups` reducer accepted counts (every box it names is validated against
 * a member's keys), and the result never exceeds `maxNodes` / `maxTotalBytes`.
 */
export function controlCasQuota(state: ControlState): { nodes: number; totalBytes: number } {
  const limits = CONTROL_CAS_LIMITS;
  let nodes = limits.nodes, totalBytes = limits.totalBytes;
  const keys = state.control.topics.$keys as { groups?: Record<string, { epochs?: Record<string, unknown> } | undefined> } | null | undefined;
  const grantRefs = new Set<string>();
  for (const group of Object.values(keys?.groups ?? {})) {
    for (const entry of Object.values(group?.epochs ?? {})) {
      if (!entry || typeof entry !== 'object') continue;
      const epoch = entry as { boxesRef?: unknown; activeMembers?: unknown; boxes?: unknown };
      if (typeof epoch.boxesRef === 'string') {
        const recipients = Array.isArray(epoch.activeMembers) ? epoch.activeMembers.length : 0;
        nodes += limits.lockboxSetNodes;
        totalBytes += (recipients + 1) * limits.lockboxBytes;
      }
      // Every keyed-map form Chronolog writes: flat, one bucket level, or two levels beyond 128 buckets.
      for (const [, box] of keyedMapEntries(epoch.boxes as KeyedMap<unknown> | undefined)) {
        const ref = box && typeof box === 'object' ? (box as { ref?: unknown }).ref : undefined;
        if (typeof ref !== 'string') continue;
        grantRefs.add(ref);
        totalBytes += limits.lockboxBytes;
      }
    }
  }
  nodes += grantRefs.size;
  // A verified checkpoint keeps its replay derivation, output and coverage graph in control CAS.
  if (state.control.admission.verifiedEvidence.some(ev => hasCheckpointCoverage(ev.payload))) {
    nodes += REPLAY_CHECKPOINT_CAS_NODES;
    totalBytes += REPLAY_CHECKPOINT_CAS_BYTES;
  }
  return { nodes: Math.min(nodes, limits.maxNodes), totalBytes: Math.min(totalBytes, limits.maxTotalBytes) };
}
const MAX_PUBLIC_CAS_BYTES = CONTROL_CAS_LIMITS.nodeBytes;
const MAX_CHECKPOINTS = 256;
const MAX_CHECKPOINT_BYTES = 256 * 1024;
const REPLAY_CHECKPOINT_CAS_NODES = 4096;
const NOTARY_REPLAY_BYTES = 24 * 1024 * 1024;
const REPLAY_CHECKPOINT_CAS_BYTES = 24 * 1024 * 1024;
const ENROLLMENT_PROOF_WINDOW_MS = 300_000;

export const ENROLLMENT_REQUEST_DOMAIN = 'chronolog/enrollment-request/v2';

export interface EnrollmentRequestPayload {
  readonly applicationId: string;
  readonly publicKey: string;
  readonly wrapKey: string;
  readonly issuedAt: number;
  readonly nonce: string;
}

/** True once the page has either prepared configuration or an initialized genesis. */
export const applicationPrepared = (t: Tendril): boolean =>
  t.db.get(CONFIG, null) !== null || t.db.get(GENESIS_KEY, null) !== null;

const tails = new WeakMap<Tendril, Promise<unknown>>();
const UNPREPARED = 'Prepare or initialize the application first. See /docs/BUILD_AN_APP.md.';

/** Serializes host control and mailbox mutations, never application transactions or their order. */
export function withControlMutation<T>(t: Tendril, work: () => Promise<T>): Promise<T> {
  const result = (tails.get(t) ?? Promise.resolve()).then(work);
  tails.set(t, result.catch(() => undefined));
  return result;
}

export function decodeRequestControlRecord<T>(value: unknown, limit = 1024 * 1024): T {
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

export function controlError(error: unknown): never {
  if (error instanceof HttpError) throw error;
  if (error instanceof MailboxInputError) throw new HttpError(400, error.code);
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : '';
  if (code === 'UNSUPPORTED_REDUCER_RUNTIME') {
    throw new HttpError(503, 'unsupported_reducer_runtime', 'This host does not provide the pinned execution runtime required by this log.');
  }
  if (code) {
    throw new HttpError(/SIGNATURE|FORBIDDEN|REQUIRED|DENIED/.test(code) ? 403 : /CONFLICT|MISMATCH|CHANGED/.test(code) ? 409 : 400, code.toLowerCase());
  }
  throw error;
}

export function controlAccount(t: Tendril, principal: Principal, ownerOnly = false): string {
  const current = currentPrincipal(t, principal), owner = t.db.get<string | null>('owner_account', null);
  if (!current) throw new HttpError(403, 'forbidden');
  if (current.kind === 'page' && current.openPublic === true) {
    if (ownerOnly || !t.db.get<boolean>('open_readers', false)) throw new HttpError(403, 'forbidden');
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

export async function freshControlAccess(t: Tendril, principal: Principal): Promise<void> {
  const account = controlAccount(t, principal);
  if (!await freshPrincipal(t, principal) || !await pageAccessAllowed(t) || controlAccount(t, principal) !== account) {
    throw new HttpError(403, 'forbidden');
  }
}

export function withUnconfiguredApplication<T>(t: Tendril, work: () => Promise<T>): Promise<T> {
  return withControlMutation(t, async () => {
    if (t.db.get(GENESIS_KEY, null)) throw new HttpError(409, 'application_authority_requires_owner');
    return work();
  });
}

/** An anonymous visitor through an open public link. */
export function isAnonymousPrincipal(t: Tendril, principal: Principal): boolean {
  const current = currentPrincipal(t, principal);
  return current?.kind === 'page' && current.openPublic === true && current.accountId === null;
}

/**
 * A host version whose signed release op is stored but no longer accepted by the fold (a late
 * revocation or conflict rolled it back) stops serving at its pinned URL. Reversible: a later
 * fold that accepts the release again clears it. Releases older than the reducer's bounded
 * history window are not judged.
 */
function reconcileWithdrawnVersions(t: Tendril, state: ControlState): void {
  const { defaultBranch, branches } = publicationsBranches(state);
  const live = new Set<string>();
  let judgedFrom = -Infinity;
  for (const [name, entry] of Object.entries(branches)) {
    if (entry.current) live.add(entry.current.opId);
    for (const release of entry.history) live.add(release.opId);
    const windowSize = name === defaultBranch ? PUBLICATION_HISTORY_WINDOW : 32;
    if (entry.history.length >= windowSize) {
      judgedFrom = Math.max(judgedFrom, entry.history[0]!.timestampMs);
    }
  }
  const withdrawn = t.db.all<{ k: string; v: string; author_ts: number }>(
    "SELECT m.k, m.v, o.author_ts FROM meta m JOIN control_ops o ON o.op_id = substr(m.k, 13) WHERE m.k >= 'pub_version:' AND m.k < 'pub_version;'")
    .filter(row => !live.has(row.k.slice('pub_version:'.length)) && row.author_ts >= judgedFrom)
    .map(row => Number(JSON.parse(row.v))).filter(Number.isSafeInteger).sort((a, b) => a - b);
  if (JSON.stringify(withdrawn) !== JSON.stringify(t.db.get<number[]>('withdrawn_versions', []))) {
    if (withdrawn.length) t.db.set('withdrawn_versions', withdrawn); else t.db.del('withdrawn_versions');
  }
}
/** `chronolog/publications` keeps the latest 128 releases in `$publications.history`. */
const PUBLICATION_HISTORY_WINDOW = 128;

/**
 * Reconcile host-side effects after any control state change:
 * 1. Close discovery/relay/rendezvous sockets of revoked or blocked members.
 * 2. Purge blocked authors' public mailbox ops.
 * 3. Serve the release `$publications` selects (finalized only under a finalizing `$admission` schedule).
 *    Withdraw rolled-back versions from their pinned URLs.
 * 4. Mirror on-log `$admission` group rules for org-group admission and departure webhooks.
 * Synchronous; call inside the transaction that committed the inputs.
 */
export function reconcileHostEffects(t: Tendril, state: ControlState): void {
  const { roster } = state.control;
  if (t.db.get<boolean>('open_readers', false) !== roster.openRead) t.db.set('open_readers', roster.openRead);
  if (t.db.get<boolean>('open_writers', false) !== roster.openWrite) t.db.set('open_writers', roster.openWrite);
  const previousReaders = new Set(t.db.get<string[]>('known_readers', []));
  const named = rosterKeys(state);
  const revokedKeys = new Set<string>(roster.blockedAuthors);
  if (!roster.openRead) {
    for (const pk of new Set([...previousReaders, ...named])) if (!isReader(state, pk, t.now())) revokedKeys.add(pk);
  }
  const mergedKnown = [...new Set([...previousReaders, ...named])].sort();
  if (mergedKnown.length !== previousReaders.size || mergedKnown.some(k => !previousReaders.has(k))) t.db.set('known_readers', mergedKnown);
  // Host access for an account's new devices follows its on-log membership (access.ts): derived
  // from the replayed log here, never a separate host-side list.
  const memberAccounts = memberAccountIds(state, t.now());
  if (JSON.stringify(t.db.get<string[]>('member_account_ids', [])) !== JSON.stringify(memberAccounts)) t.db.set('member_account_ids', memberAccounts);

  // A source operation's author role is judged in canonical replay, including
  // the parent's pre-origin history. A child block must not erase that history.
  // Archived rows are purged too: the history segments that held them are rewritten without them.
  let purged = false;
  for (const pk of roster.blockedAuthors) {
    if (!t.db.one('SELECT 1 AS x FROM mailbox_ops WHERE author = ? AND log_id = ? LIMIT 1', pk, state.logId)) continue;
    t.db.run('DELETE FROM mailbox_ops WHERE author = ? AND log_id = ?', pk, state.logId);
    purged = true;
  }
  if (purged) historyRowsRemoved(t, state);
  if (revokedKeys.size > 0) {
    for (const ws of t.ctx.getWebSockets()) {
      const att = readSocketAttachment<{ peerId?: string; remotePeerId?: string }>(t, ws);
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

  const { defaultBranch } = publicationsBranches(state);
  if (t.db.get<string>('default_branch', 'main') !== defaultBranch) t.db.set('default_branch', defaultBranch);
  const byBranch = servedReleasesByBranch(state);
  const priorBranchRows = new Map(
    t.db.all<{ branch: string; version: number; op_id: string }>('SELECT branch, version, op_id FROM branch_versions').map(r => [r.branch, r]),
  );
  let branchVersionsChanged = false;
  for (const [branch, { release, finalized }] of byBranch) {
    const mapped = t.db.get<number | null>(`pub_version:${release.opId}`, null);
    if (mapped !== null) {
      const prev = priorBranchRows.get(branch);
      if (!prev || prev.version !== mapped || prev.op_id !== release.opId) branchVersionsChanged = true;
      t.db.run(
        `INSERT INTO branch_versions(branch, version, op_id, finalized) VALUES(?, ?, ?, ?)
         ON CONFLICT(branch) DO UPDATE SET version = excluded.version, op_id = excluded.op_id, finalized = excluded.finalized`,
        branch, mapped, release.opId, finalized ? 1 : 0,
      );
      priorBranchRows.delete(branch);
    }
  }
  for (const stale of priorBranchRows.keys()) {
    branchVersionsChanged = true;
    t.db.run('DELETE FROM branch_versions WHERE branch = ?', stale);
  }
  const effectiveRelease = servedRelease(state, defaultBranch);
  const currentVersion = t.db.get<number>('current', 0);
  if (effectiveRelease === null) {
    if (currentVersion > 0 && t.db.get<boolean>('publications_managed', false)) t.db.set('current', 0);
  } else {
    const mapped = t.db.get<number | null>(`pub_version:${effectiveRelease.opId}`, null);
    if (mapped !== null && mapped !== currentVersion) t.db.set('current', mapped);
  }
  if (branchVersionsChanged || t.ctx.getWebSockets('publication-watch').length > 0) notifyPublicationWatchers(t);
  if (roster.openRead && branchVersionsChanged) {
    t.afterCommit(() => notifyUpstreamSubscribers(t, state));
  }
  reconcileWithdrawnVersions(t, state);

  const groupPolicy = admissionPolicy(state)?.groupPolicy;
  const rules = groupPolicy && Array.isArray(groupPolicy.rules)
    ? groupPolicy.rules
        .filter(r => r && typeof r.ruleId === 'string' && typeof r.group === 'string' && (r.role === 'reader' || r.role === 'writer' || r.role === 'admin'))
        .map(r => ({ ruleId: r.ruleId, group: r.group.toLowerCase(), role: r.role, ...(typeof r.label === 'string' && r.label ? { label: r.label } : {}) }))
    : null;
  if (JSON.stringify(t.db.get('onlog_group_rules', null)) !== JSON.stringify(rules)) {
    if (rules) t.db.set('onlog_group_rules', rules); else t.db.del('onlog_group_rules');
  }
  // The webhook index of every group this page's signed policies name: admission rules, and
  // branch `read.groups` (as `read:<group>` reader rows), so a group change reaches this page.
  const ruleGroups = new Set((rules ?? []).map(rule => rule.group));
  const index = [
    ...(rules ?? []).map(rule => ({ ruleId: rule.ruleId, group: rule.group, role: rule.role })),
    ...[...pageReferencedGroups(state)].filter(g => !ruleGroups.has(g)).sort().map(group => ({ ruleId: `read:${group}`, group, role: 'reader' as const })),
  ];
  if (JSON.stringify(t.db.get('onlog_group_index', [])) !== JSON.stringify(index)) {
    t.db.set('onlog_group_index', index);
    // A policy that starts or stops naming a group changes members' attested groups: wake the
    // administrators' admission duties to fetch and submit the refreshed attestations.
    notifyDiscoveryWatchers(t, 'a');
    if (t.env.ACCOUNTS) {
      const nowMs = t.now();
      t.afterCommit(() => t.env.ACCOUNTS.batch([
        t.env.ACCOUNTS.prepare('DELETE FROM page_group_rules WHERE page_id = ?').bind(t.tid),
        ...index.map(rule => t.env.ACCOUNTS.prepare('INSERT INTO page_group_rules (page_id, rule_id, group_id, role, created_at) VALUES (?, ?, ?, ?, ?)')
          .bind(t.tid, rule.ruleId, rule.group, rule.role, nowMs)),
      ]).then(() => undefined, () => undefined));
    }
  }
}

/** Host application metadata; `includeControl` adds the stored control records for one-request bootstrap. */
export async function applicationMetadata(t: Tendril, options: { readonly includeControl?: boolean } = {}): Promise<HostApplication> {
  const state = await readControlState(t);
  const currentVersion = t.db.get<number>('current', 0);
  let seededVersion: HostApplication['seededVersion'] = null;
  if (currentVersion > 0 && !t.db.get<boolean>('publications_managed', false)) {
    const vRow = t.db.one<{ entry: string }>('SELECT entry FROM versions WHERE version = ?', currentVersion);
    if (vRow) {
      const files = t.db.all<{ path: string; hash: string; size: number; type: string }>('SELECT path, hash, size, type FROM version_files WHERE version = ? ORDER BY path', currentVersion);
      const treeRoot = versionTreeRoot(t, currentVersion);
      if (files.length > 0) seededVersion = { version: currentVersion, entry: vRow.entry, files, ...(treeRoot ? { treeRoot } : {}) };
    }
  }
  const genesisRec = t.db.get<AuthorityRecord | null>(GENESIS_KEY, null);
  const controlSnapshot = options.includeControl && genesisRec !== null && state ? await bootstrapControlSnapshot(t, state) : null;
  // With a served control bundle, only the ops it does not cover (a device that trusts it needs no
  // history); without one, the complete control log, archived ops loaded back from their segments.
  const controlOps = options.includeControl && genesisRec !== null ? (controlSnapshot ? listHotControlOpRows(t) : await loadControlOpRows(t)) : [];
  const controlCas = options.includeControl && state ? await bootstrapControlCas(t, state, controlOps, controlSnapshot?.executionState) : [];
  // Only a never-opened device reads the control bootstrap: count it (app-snapshot.ts).
  if (options.includeControl && genesisRec !== null) recordColdVisit(t);
  const homeSetup = t.db.get<HomeSetup | null>(HOME_SETUP_KEY, null);
  return {
    selection: selectedApplication(t),
    ...(homeSetup ? {homeSetup, initializationProof: t.db.get<AuthorityRecord | null>('home_initialization_proof', null)} : {}),
    configuration: t.db.get<HostAppConfig | null>(CONFIG, null),
    genesis: genesisRec,
    stateRoot: state?.control.stateRoot ?? null,
    historyDigest: state?.control.historyDigest ?? null,
    currentEpoch: state ? currentEpoch(state) : -1,
    closedThroughMs: state ? closedThroughMs(state) : null,
    hostAttestationKey: hostAttestationKey(t.env),
    admissionAccounts: await admissionAccounts(t),
    inviteBase: `${publicBase(t.env)}/invite/${t.tid}/`,
    // The creator's bootstrap before genesis: the owner account's default, which `openPageGenesis`
    // applies (one D1 read, only then; `initializeGenesis` enforces it either way).
    ...(options.includeControl && genesisRec === null && await accountRequiresParanoid(t, t.db.get<string | null>('owner_account', null)) ? { paranoidRequired: true } : {}),
    ...(seededVersion ? { seededVersion } : {}),
    ...(options.includeControl && genesisRec !== null ? {
      control: {
        // Always supply original operations: a control snapshot is a candidate until
        // the receiving device independently verifies its covered history.
        publicOps: controlOps.map(r => authorityRecord(r.raw)),
        ...(controlSnapshot ? { snapshot: { bundle: controlSnapshot.record, opCount: controlSnapshot.opCount } } : {}),
        casNodes: controlCas.map(row => ({ hash: row.hash, bytes: bytesToHex(row.bytes) })),
        checkpoints: listCheckpointRows(t).map(r => authorityRecord(r.raw)),
        revision: hostRevision(t, 'c'),
      },
    } : {}),
  };
}

function object(value: unknown, fields: readonly string[]): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) {
    throw new HttpError(400, 'bad_request');
  }
  return value as Record<string, any>;
}

/** Optional pre-genesis metadata preparation (publisher keys, optional tool descriptions). */
export async function prepareApplication(t: Tendril, principal: Principal, input: unknown): Promise<HostApplication> {
  controlAccount(t, principal, true);
  if (principal.kind === 'agent') requireAgentScope(principal, 'control:write');
  return withControlMutation(t, async () => {
    const value = object(input, ['publisherKeys', 'tools', 'executionProfile']);
    if (value.publisherKeys !== undefined) {
      if (!Array.isArray(value.publisherKeys) || !value.publisherKeys.length || value.publisherKeys.length > 32 ||
        value.publisherKeys.some(key => !isSigningKey(key)) || new Set(value.publisherKeys).size !== value.publisherKeys.length) {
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
    await freshControlAccess(t, principal);
    controlAccount(t, principal, true);
    if (existing !== null && existing !== fingerprint) throw new HttpError(409, 'application_configuration_immutable');
    if (existing === null) {
      t.transaction(() => {
        controlAccount(t, principal, true);
        t.db.set(CONFIG, value);
        t.db.set('application_configuration_digest', fingerprint);
      });
    }
    return applicationMetadata(t);
  }).catch(controlError);
}

/** Whether `key` is (or was) part of the log's membership. */
const memberKey = (state: ControlState, key: string, nowMs: number): boolean =>
  !isBlocked(state, key) && (rosterKeys(state).has(key) || isReader(state, key, nowMs) || canWrite(state, key, nowMs));

/**
 * Merge verified public-control ops, public CAS nodes and checkpoints into the
 * blind host. Callers must hold `withControlMutation`.
 *
 * - Any authenticated participant may read the public control plane (pending
 *   devices must observe their own admission); anonymous public visitors may only
 *   read unless the log is open-write.
 * - Ops the kernel rejects whose author is not a member are not stored.
 * - A non-administrator author may hold at most `CONTROL_OP_LIMITS.perAuthor` ops,
 *   and the last `CONTROL_OP_LIMITS.administratorReserve` slots are kept for administrators.
 */
export interface ControlSyncInput {
  /** Signed public `$*` control operations. */
  readonly publicOps?: readonly Uint8Array[];
  /** Hash-verified public CAS nodes; only those the replayed control state references are kept. */
  readonly casNodes?: readonly CasNodeInput[];
  /** Canonical admission evidence records. */
  readonly checkpoints?: readonly Uint8Array[];
}

/** Why the host did not retain one offered CAS node. */
export interface CasRefusal {
  readonly hash: string;
  /** `quota`: over the retained-CAS quota; `size`: over the per-node bound; `unreferenced`: nothing the host keeps reaches it; `auth`: the uploader may not write; `policy`: this scope keeps no CAS. */
  readonly reason: 'quota' | 'size' | 'unreferenced' | 'auth' | 'policy';
}

export interface ControlSyncResult {
  readonly state: ControlState;
  readonly addedOps: number;
  readonly addedCasNodes: number;
  readonly addedCheckpoints: number;
  readonly unverifiedEvidence: readonly string[];
  /** Offered nodes not retained as control CAS, by hash. */
  readonly refusedCas: readonly CasRefusal[];
}

export async function syncControlState(
  t: Tendril,
  /** `null` only for the host's own hosted MCP participant, whose signer the kernel still authorizes. */
  principal: Principal | null,
  input: ControlSyncInput,
): Promise<ControlSyncResult> {
  const fresh = () => principal ? freshControlAccess(t, principal) : Promise.resolve();
  const genesisBytes = readStoredGenesisBytes(t);
  const current = genesisBytes ? await readControlState(t) : null;
  if (!genesisBytes || !current) throw new HttpError(409, 'application_uninitialized');
  const logId = current.logId;

  const oversize: CasRefusal[] = (input.casNodes ?? []).filter(node => node.bytes.byteLength > CONTROL_CAS_LIMITS.nodeBytes)
    .map(node => ({ hash: node.hash, reason: 'size' as const }));
  const incomingCas = verifyCasNodes((input.casNodes ?? []).filter(node => node.bytes.byteLength <= CONTROL_CAS_LIMITS.nodeBytes), CONTROL_CAS_LIMITS.nodeBytes, CONTROL_CAS_LIMITS.nodes);
  const incomingOpsRaw = input.publicOps ?? [];
  if (incomingOpsRaw.length > 256) throw new HttpError(400, 'too_many_operations');
  const incomingCheckpointsRaw = input.checkpoints ?? [];
  if (incomingCheckpointsRaw.length > 64) throw new HttpError(400, 'too_many_checkpoints');
  const none = { state: current, addedOps: 0, addedCasNodes: 0, addedCheckpoints: 0, unverifiedEvidence: [], refusedCas: oversize };

  if (!incomingCas.length && !incomingOpsRaw.length && !incomingCheckpointsRaw.length) {
    await fresh();
    return none;
  }
  if (principal && isAnonymousPrincipal(t, principal) && !current.control.roster.openWrite) throw new HttpError(403, 'participant_member_required');

  const storedOpIds = new Set(t.db.all<{ op_id: string }>('SELECT op_id FROM control_ops').map(row => row.op_id));
  const newOps: VerifiedControlOp[] = [];
  for (const raw of incomingOpsRaw) {
    if (raw.byteLength > MAX_CONTROL_OP_BYTES) throw new HttpError(413, 'operation_too_large');
    const verified = await verifyPublicControlOp(raw, undefined, true);
    if (!storedOpIds.has(verified.opId) && !newOps.some(n => n.opId === verified.opId)) newOps.push(verified);
  }
  const storedClosed = new Map(listCheckpointRows(t).map(row => [row.scope_id, row.closed_through]));
  const decodedCheckpoints: Array<{ cp: AdmissionEvidence; raw: Uint8Array; epochId: string; closedThroughMs: number }> = [];
  for (const raw of incomingCheckpointsRaw) {
    if (raw.byteLength > MAX_CHECKPOINT_BYTES) throw new HttpError(413, 'checkpoint_too_large');
    let cp: AdmissionEvidence;
    try { cp = decodeRecord<AdmissionEvidence>(raw); } catch { throw new HttpError(400, 'checkpoint_invalid'); }
    const payload = cp && typeof cp === 'object' && cp.payload && typeof cp.payload === 'object' && !Array.isArray(cp.payload)
      ? cp.payload as Record<string, unknown> : null;
    if (!cp || typeof cp !== 'object' || typeof cp.kind !== 'string' || !payload || payload.logId !== logId) throw new HttpError(400, 'checkpoint_invalid');
    const independent = cp.kind === 'observation' || cp.kind === 'key-exposure';
    const epochId = independent ? `fact:${await evidenceDigest(cp)}` : typeof payload.epochId === 'string' && payload.epochId.length > 0 ? payload.epochId : 'default';
    if (!independent && epochId.startsWith('fact:')) throw new HttpError(400, 'checkpoint_epoch_invalid');
    const closed = payload.closedThroughMs;
    const closedThroughMs = independent ? 0 : typeof closed === 'bigint' ? Number(closed) : typeof closed === 'number' ? closed : 0;
    // An epoch keeps its newest evidence: an older checkpoint a replica still holds never replaces it.
    const stored = storedClosed.get(epochId);
    if (stored !== undefined && stored >= closedThroughMs) continue;
    decodedCheckpoints.push({ cp, raw, epochId, closedThroughMs });
  }
  // Paranoid mode: only the owner's own device may end it (paranoid.ts); such an op from anyone
  // else is neither stored nor relayed.
  const downgrades = forbiddenDowngrades(t, current, newOps);
  if (downgrades.size) for (let i = newOps.length - 1; i >= 0; i--) if (downgrades.has(newOps[i].opId)) newOps.splice(i, 1);
  const storedCasHashes = new Set(t.db.all<{ hash: string }>('SELECT hash FROM control_cas').map(row => row.hash));
  const newCas: CasNodeInput[] = [];
  for (const node of incomingCas) if (!storedCasHashes.has(node.hash) && !newCas.some(n => n.hash === node.hash)) newCas.push(node);

  if (!newOps.length && !newCas.length && !decodedCheckpoints.length) {
    await fresh();
    return none;
  }

  // Quotas are judged on signed authors before any replay.
  const perAuthor = new Map<string, number>();
  for (const op of newOps) perAuthor.set(op.author, (perAuthor.get(op.author) ?? 0) + 1);
  const nonAdministrator = [...perAuthor.keys()].some(author => !isAdministrator(current, author, t.now()));
  for (const [author, count] of perAuthor) {
    if (isAdministrator(current, author, t.now())) continue;
    const stored = t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM control_ops WHERE author = ?', author)?.n ?? 0;
    if (stored + count > CONTROL_OP_LIMITS.perAuthor) throw new HttpError(413, 'control_author_quota');
  }
  const limit = CONTROL_OP_LIMITS.total - (nonAdministrator ? CONTROL_OP_LIMITS.administratorReserve : 0);
  if (storedOpIds.size + newOps.length > limit) throw new HttpError(413, 'public_ops_limit');

  // Rejected ops from outside the membership carry no history worth retaining.
  const retain = (op: VerifiedControlOp, _outcome: unknown, judged: ControlAdmissionSummary) =>
    memberKey(current, op.author, t.now()) || memberKey({ ...current, control: { ...current.control, roster: judged } }, op.author, t.now());
  const evaluate = (checkpoints: typeof decodedCheckpoints) => withControlCandidate(t, genesisBytes, {
    publicOps: newOps, publicCas: newCas,
    checkpoints: checkpoints.map(item => ({ ...item, evidence: item.cp })),
  }, retain, async ({ state, acceptedOps, commit }) => {
    const newCps = checkpoints;
    if (newCps.length) {
      const equivocated = state.control.admission.equivocations.length > 0;
      const verified = new Set(await Promise.all([...state.control.admission.verifiedEvidence, ...state.control.verifiedFactEvidence].map(evidence => evidenceDigest(evidence))));
      const invalid = new Map<Uint8Array, string>();
      for (const item of newCps) {
        const digest = await evidenceDigest(item.cp);
        if (equivocated || !verified.has(digest)) invalid.set(item.raw, digest);
      }
      if (invalid.size) return { invalid } as const;
    }
    const existingEpochs = new Set(t.db.all<{ scope_id: string }>('SELECT DISTINCT scope_id FROM checkpoints').map(r => r.scope_id));
    for (const item of newCps) existingEpochs.add(item.epochId);
    if ([...existingEpochs].filter(id => !id.startsWith('fact:')).length > MAX_CHECKPOINTS || [...existingEpochs].filter(id => id.startsWith('fact:')).length > 4096) throw new HttpError(413, 'checkpoints_limit');

    const snapshotCas = await controlSnapshotReferencedCas(t, state,
      new Map([...listControlCasRows(t), ...newCas].map(node => [node.hash, node.bytes])));
    const referenced = new Set([...state.control.referencedCasHashes, ...snapshotCas]);
    const staleCas = [...storedCasHashes].filter(hash => !referenced.has(hash));
    const kept = t.db.all<{ hash: string; n: number }>('SELECT hash, LENGTH(bytes) AS n FROM control_cas').filter(row => referenced.has(row.hash));
    let keptNodes = kept.length, keptBytes = kept.reduce((sum, row) => sum + row.n, 0);
    const quota = controlCasQuota(state);
    // Each offered node is judged on its own: unreferenced nodes are not retained, and
    // nodes beyond the quota are refused by hash instead of failing the whole batch.
    const acceptedNewCas: CasNodeInput[] = [];
    const refusedCas: CasRefusal[] = [...oversize];
    for (const node of newCas) {
      if (!referenced.has(node.hash)) { refusedCas.push({ hash: node.hash, reason: 'unreferenced' }); continue; }
      if (keptNodes + 1 > quota.nodes || keptBytes + node.bytes.byteLength > quota.totalBytes) {
        refusedCas.push({ hash: node.hash, reason: 'quota' }); continue;
      }
      acceptedNewCas.push(node); keptNodes++; keptBytes += node.bytes.byteLength;
    }

    // Every checkpoint's coverage graph must be held: replicas and this host resolve it to verify it.
    const coverage = newCps.flatMap(({ cp }) => cp.kind === 'observation' ? [(cp.payload as {certificate:string}).certificate] : hasCheckpointCoverage(cp.payload) ? [cp.payload.coverageRef] : []);
    if (coverage.length > 0) {
      const stored = new Map([...listControlCasRows(t), ...acceptedNewCas].map(node => [node.hash, node.bytes]));
      const required = await collectControlReferencedCasHashes({
        executionState: {}, verifiedEvidence: [], roots: coverage, casNodes: stored,
      });
      if ([...required].some(hash => !stored.has(hash))) {
        throw new HttpError(409, 'checkpoint_dependencies_missing', 'Store the complete checkpoint coverage graph within the control CAS budget.');
      }
    }

    await fresh();
    t.transaction(() => {
      if (principal) controlAccount(t, principal);
      // Unreferenced control CAS is not deleted here: the history archive moves it to cold `cas`
      // segments (a replay from genesis may need it again; `archiveControlCas`).
      for (const node of acceptedNewCas) t.db.run('INSERT OR IGNORE INTO control_cas(hash, bytes) VALUES(?, ?)', node.hash, blob(node.bytes));
      for (const op of acceptedOps) {
        t.db.run('INSERT OR IGNORE INTO control_ops(op_id, author, author_ts, raw) VALUES(?, ?, ?, ?)', op.opId, op.author, Number(op.authorTimestampMs), blob(op.raw));
      }
      for (const item of newCps) {
        // Prune superseded checkpoints for the same epoch so repeated checkpoints never hit `checkpoints_limit`.
        t.db.run('DELETE FROM checkpoints WHERE scope_id = ? AND closed_through < ?', item.epochId, item.closedThroughMs);
        t.db.run('INSERT OR REPLACE INTO checkpoints(scope_id, closed_through, raw) VALUES(?, ?, ?)', item.epochId, item.closedThroughMs, blob(item.raw));
      }
      // Devices waiting with an attestation that this commit made readers receive its control
      // facts over their discovery socket, instead of a control round trip after the invalidation.
      const admitted = t.db.all<{ public_key: string }>('SELECT public_key FROM admission_attestations').map(row => row.public_key)
        .filter(key => !isReader(current, key, t.now()) && isReader(state, key, t.now()));
      if (admitted.length && acceptedOps.length) queueAdmissionPush(t, admitted, { publicOps: acceptedOps.map(op => op.raw), casNodes: acceptedNewCas });
      for (const member of state.control.roster.members as readonly {publicKey:string;reader?:boolean;accountId?:string;observation?:unknown}[]) {
        if (member.reader && member.observation && member.accountId) recordMemberAccount(t,member.publicKey,member.accountId);
      }
      prunePendingAdmissions(t, state);
      reconcileHostEffects(t, state);
      notifyDiscoveryWatchers(t, 'c');
      // The replica holds every candidate node: drop those not stored, and the stale ones deleted.
      commit({ droppedCas: [...refusedCas.map(r => r.hash), ...staleCas] });
    });
    return { stored: { state, addedOps: acceptedOps.length, addedCasNodes: acceptedNewCas.length, addedCheckpoints: newCps.length, refusedCas } } as const;
  });

  // Sync batches independent facts in arbitrary order. A proof whose inputs
  // have not arrived must not mark unrelated signed operations as refused.
  // Leaving the candidate uncommitted restores the replica before each replay.
  let remaining = decodedCheckpoints;
  const unverifiedEvidence = new Set<string>();
  for (;;) {
    const result = await evaluate(remaining);
    if (result.stored) return { ...result.stored, unverifiedEvidence: [...unverifiedEvidence] };
    for (const digest of result.invalid.values()) unverifiedEvidence.add(digest);
    remaining = remaining.filter(item => !result.invalid.has(item.raw));
  }
}

const ENROLLMENT_FIELDS = ['action', 'proof', 'invite', 'genesis', 'casNodes', 'publicOps', 'initializationProof', 'request', 'publicKey'];
const JOIN_REQUEST_DOMAIN = 'tendriller-join-request-v1';
const JOIN_REQUESTS_KEY = 'join_requests';
const JOIN_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
/** Pending multisig join requests kept per page (an event or class asking at once). */
const MAX_JOIN_REQUESTS = 512;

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

/** Reject replays of a direct enrollment proof inside its validity window. */
function consumeEnrollmentNonce(t: Tendril, publicKey: string, nonce: string): void {
  const now = t.now();
  const live = t.db.get<Array<{ nonce: string; publicKey: string; expiresAt: number }>>(ENROLLMENT_NONCES, []).filter(row => row.expiresAt > now);
  if (live.some(row => row.nonce === nonce && row.publicKey === publicKey)) throw new HttpError(403, 'enrollment_proof_replayed');
  if (live.length >= 512) throw new HttpError(429, 'enrollment_busy');
  t.db.set(ENROLLMENT_NONCES, [...live, { nonce, publicKey, expiresAt: now + 2 * ENROLLMENT_PROOF_WINDOW_MS }]);
}

/** Whether `origin` (a full origin string) is this page's own origin or one of its allowed hosts. */
export async function isPageOrigin(t: Tendril, origin: string | null): Promise<boolean> {
  if (!origin) return false;
  const pageHost = new URL(pageUrl(t.env, t.tid, 'a'.repeat(26))).hostname.toLowerCase();
  let host: string | null = null; try { host = new URL(origin).hostname.toLowerCase(); } catch {}
  return Boolean(host && (host === pageHost || await isAllowedPageHost(t.env, host, t.tid)));
}

/**
 * Host-side admission: the host verifies key proofs, signs host attestations
 * (evidence only), initializes genesis, notarizes opted-in frontiers and keeps
 * join requests. Facts reach the host only through sync-v3 (`sync-store.ts`).
 */
export async function handleEnrollment(t: Tendril, req: Request, principal: Principal): Promise<Response> {
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  if (principal.kind === 'page') {
    if (!principal.accountId || principal.role === 'display') throw new HttpError(403, 'browser_account_required');
    const served = req.headers.get('x-tendril-origin');
    if (!served || !await isPageOrigin(t, served) || req.headers.get('Origin') !== served) throw new HttpError(403, 'enrollment_origin_forbidden');
  }
  // Genesis initialization carries reducer packages as hex CAS nodes: room for large bundles.
  const input = object(await readJson(req, 32 * 1024 * 1024), ENROLLMENT_FIELDS);
  try {
    return await withControlMutation(t, async () => {
      await freshControlAccess(t, principal);
      const accountId = controlAccount(t, principal);
      const browserOnly = () => { if (principal.kind !== 'page' || !principal.accountId) throw new HttpError(403, 'browser_account_required'); };
      const fields = (...allowed: string[]) => {
        if (Object.keys(input).some(key => key !== 'action' && !allowed.includes(key))) throw new HttpError(400, 'bad_request');
      };

      if (input.action === 'enroll') {
        browserOnly(); fields('proof', 'invite');
        if (!applicationPrepared(t)) throw new HttpError(409, 'application_unprepared', UNPREPARED);
        const proof = decodeRequestControlRecord<Signed<EnrollmentRequestPayload>>(input.proof, 32 * 1024);
        let invite: InviteRedemption | undefined;
        if (input.invite !== undefined) {
          const value = object(input.invite, ['inviteId', 'secret']);
          if (typeof value.inviteId !== 'string' || !/^[0-9a-f]{32}$/.test(value.inviteId) || !isHex32(value.secret)) throw new HttpError(400, 'invite_invalid');
          invite = { inviteId: value.inviteId, secret: value.secret };
        }
        await verifyRecord(ENROLLMENT_REQUEST_DOMAIN, proof);
        const request = proof.payload;
        // One proof form: a fresh timestamped signature by the device key over this
        // authenticated same-origin session, with a single-use nonce.
        if (proof.signer !== request.publicKey || !isWrapKey(request.wrapKey) ||
          Object.keys(request).some(key => !['applicationId', 'publicKey', 'wrapKey', 'issuedAt', 'nonce'].includes(key)) ||
          !Number.isSafeInteger(request.issuedAt) || Math.abs(t.now() - request.issuedAt) > ENROLLMENT_PROOF_WINDOW_MS ||
          typeof request.nonce !== 'string' || !/^[0-9a-f]{16,128}$/.test(request.nonce)) {
          throw new HttpError(400, 'enrollment_proof_invalid');
        }
        // The proof names the page's selection id, which a device knows from its configuration
        // before it holds the genesis, so it can enroll at the very start of its first boot.
        if (request.applicationId !== selectedApplication(t).id) throw new HttpError(403, 'enrollment_application_mismatch');
        await freshControlAccess(t, principal);
        const attestation = await attestDevice(t, {
          accountId,
          publicKey: request.publicKey,
          wrapKey: request.wrapKey,
          invite,
          commit() {
            controlAccount(t, principal);
            consumeEnrollmentNonce(t, request.publicKey, request.nonce);
          },
        });
        // Dispatch to any active opt-in cloud participants (e.g. Cloud Steward auto-admit)
        // in this exact HTTP turn (zero WebSockets required). Non-fatal on any mismatch.
        await dispatchDeviceAttestedToParticipants(t, attestation).catch(() => null);
        return json({ ...await applicationMetadata(t), attestation: authorityRecord(encodeRecord(attestation)) });
      }

      if (input.action === 'pass') {
        browserOnly(); fields('publicKey');
        return json(await issueHostPass(t, principal as Principal & { kind: 'page'; accountId: string }, input.publicKey), 200, { 'Cache-Control': 'private, no-store' });
      }

      if (input.action === 'enroll-agent') {
        fields();
        if (principal.kind !== 'agent') throw new HttpError(403, 'agent_required');
        const attestation = await issueAgentAttestation(t, principal.agentId);
        return json({ ...await applicationMetadata(t), attestation: authorityRecord(encodeRecord(attestation)) });
      }

      if (input.action === 'initialize') {
        fields('genesis', 'casNodes', 'publicOps', 'initializationProof');
        return json(await initializeGenesis(t, principal, input.genesis, input.casNodes, input.publicOps, input.initializationProof));
      }

      if (input.action === 'notary') {
        fields();
        const state = await readControlState(t);
        if (!state) throw new HttpError(409, 'application_uninitialized');
        requirePrincipalRole(t, state, principal, 'read');
        return json(await notarizeBlindFrontier(t, principal));
      }

      if (input.action === 'join_request') {
        browserOnly(); fields('request');
        const state = await readControlState(t);
        if (!state) throw new HttpError(409, 'application_uninitialized', 'Application genesis has not been initialized');
        const signed = decodeRequestControlRecord<Signed<JoinRequestPayload>>(input.request, 32 * 1024);
        await verifyRecord(JOIN_REQUEST_DOMAIN, signed);
        const p = signed.payload;
        if (!p || signed.signer !== p.publicKey || !isSigningKey(p.publicKey) || !isWrapKey(p.wrapKey) ||
          p.applicationId !== state.logId || !Number.isSafeInteger(p.requestedAt)) {
          throw new HttpError(400, 'join_request_invalid');
        }
        if (isBlocked(state, p.publicKey)) throw new HttpError(403, 'author_blocked');
        if (rosterKeys(state).has(p.publicKey)) throw new HttpError(409, 'member_already_known', 'This key is already in the application roster');
        const existingOwner = t.db.one<{ account_id: string }>('SELECT account_id FROM member_accounts WHERE public_key = ?', p.publicKey);
        if (existingOwner && existingOwner.account_id !== accountId) {
          throw new HttpError(409, 'key_bound_other_account', 'This key is already bound to another account');
        }
        const now = t.now();
        const label = typeof p.label === 'string' && p.label.trim() ? p.label.trim().slice(0, 80) : 'New signer';
        const existing = t.db.get<StoredJoinRequest[]>(JOIN_REQUESTS_KEY, []).filter(r => r.expiresAt > now && r.publicKey !== p.publicKey);
        const next: StoredJoinRequest[] = [
          ...existing.slice(-(MAX_JOIN_REQUESTS - 1)),
          { publicKey: p.publicKey, wrapKey: p.wrapKey, label, requestedAt: p.requestedAt, expiresAt: now + JOIN_REQUEST_TTL_MS, request: authorityRecord(encodeRecord(signed)) },
        ];
        t.transaction(() => {
          t.db.set(JOIN_REQUESTS_KEY, next);
          // The signed request proves this account holds the key.
          recordMemberAccount(t, p.publicKey, accountId);
          notifyDiscoveryWatchers(t, 'a');
        });
        return json({ accepted: true, count: next.length });
      }

      if (input.action === 'join_requests') {
        fields();
        const state = await readControlState(t);
        const ownerAcc = t.db.get<string | null>('owner_account', null);
        const isOwnerOrAdmin = (principal.kind === 'page' && principal.accountId && principal.accountId === ownerAcc)
          || (state !== null && principalKeys(t, principal).some(k => isAdministrator(state, k, t.now())));
        if (!isOwnerOrAdmin) throw new HttpError(403, 'forbidden', 'Administrator required to list pending join requests');
        const now = t.now();
        const active = t.db.get<StoredJoinRequest[]>(JOIN_REQUESTS_KEY, [])
          .filter(r => r.expiresAt > now && !(state && (isReader(state, r.publicKey, t.now()) || isBlocked(state, r.publicKey))));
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
    return controlError(error);
  }
}

/** Store a LogGenesis once, verifying logId, root admin, and host policy pins. */
/** Publish discovery metadata only after this DO has accepted the owner-founded genesis.
 * Retry also repairs an interrupted DO-to-D1 update; a different root is never overwritten.
 */
async function publishTeamHomeRoot(t: Tendril, setup: HomeSetup | null, logId: string): Promise<void> {
  if (setup?.kind !== 'organization' || !setup.scope.startsWith('team:') || !t.env.ACCOUNTS) return;
  const owner = t.db.get<string | null>('owner_account', null);
  const team = await t.env.ACCOUNTS.prepare(
    'SELECT home_log_id FROM teams WHERE home_tendril_id = ? AND created_by_account = ?',
  ).bind(t.tid, owner).first<{ home_log_id: string | null }>();
  if (!team) throw new HttpError(409, 'team_home_registration_missing');
  if (team.home_log_id !== null && team.home_log_id !== logId) throw new HttpError(409, 'team_home_root_conflict');
  await t.env.ACCOUNTS.prepare(
    'UPDATE teams SET home_log_id = ?, updated_at = ? WHERE home_tendril_id = ? AND created_by_account = ? AND (home_log_id IS NULL OR home_log_id = ?)',
  ).bind(logId, t.now(), t.tid, owner, logId).run();
}

async function initializeGenesis(
  t: Tendril,
  principal: Principal,
  genesisRecord: unknown,
  casNodesInput: unknown,
  initialOpsInput: unknown,
  initializationProofInput?: unknown,
): Promise<HostApplication> {
  const genesisBytes = authorityRecordBytes(genesisRecord, 1024 * 1024);
  const homeSetup=t.db.get<HomeSetup | null>(HOME_SETUP_KEY,null);
  if (homeSetup) {
    if (principal.kind!=='page' || principal.role!=='owner' || principal.accountId!==t.db.get('owner_account',null)) throw new HttpError(403,'owner_required');
    try {
      const genesis=decodeLogGenesis(genesisBytes);
      const proof=decodeRecord<Signed<Record<string,unknown>>>(authorityRecordBytes(initializationProofInput,32*1024));
      await verifyRecord(HOME_INITIALIZATION_DOMAIN,proof);
      const expected=homeInitializationPayload(homeSetup,bytesToHex(genesisLogId(genesisBytes)));
      if (Object.keys(proof.payload).sort().join(',')!=='applicationId,logId,pageId,scope' ||
          Object.entries(expected).some(([key,value])=>proof.payload[key]!==value) ||
          homeSetup.pageId!==t.tid || homeSetup.applicationId!==selectedApplication(t).id ||
          !genesis.privateLog || genesis.branch || !validHomeOutbox(outboxPolicyOf(genesis)) || !validHomeAuthorityPolicy(homeSetup,authorityPolicyOf(genesis),proof.signer)) throw new Error('Home binding mismatch');
      const admission=genesis.initialTopics.$admission as {members?:KeyedMap<{publicKey:string;subject?:string;reader?:boolean;writer?:boolean;administrator?:boolean}>};
      const members=keyedMapEntries(admission?.members ?? {});
      if (members.length!==1 || members[0]![0]!==proof.signer || members[0]![1].publicKey!==proof.signer ||
          members[0]![1].subject!=='device' || !members[0]![1].reader || !members[0]![1].writer || !members[0]![1].administrator ||
          (Array.isArray(initialOpsInput) && initialOpsInput.length)) throw new Error('Owner creator required');
    } catch { throw new HttpError(400,'home_initialization_proof_invalid','Home genesis must be bound to this page and signed by its owner device controller.'); }
  }
  const stored = readStoredGenesisBytes(t);
  if (stored !== null) {
    if (stored.byteLength === genesisBytes.byteLength && stored.every((b, i) => b === genesisBytes[i])) {
      await publishTeamHomeRoot(t, homeSetup, bytesToHex(genesisLogId(stored)));
      return applicationMetadata(t);
    }
    throw new HttpError(409, 'application_initialized');
  }
  try { decodeLogGenesis(genesisBytes); } catch { throw new HttpError(400, 'authority_genesis_invalid'); }
  const logId = bytesToHex(genesisLogId(genesisBytes));

  const casNodes = parseCasNodesInput(casNodesInput, { maxNodeBytes: MAX_PUBLIC_CAS_BYTES });
  const initialOpsRaw = Array.isArray(initialOpsInput) ? initialOpsInput : [];
  if (initialOpsRaw.length > 32) throw new HttpError(400, 'too_many_operations');
  const verifiedOps: VerifiedControlOp[] = [];
  for (const item of initialOpsRaw) verifiedOps.push(await verifyPublicControlOp(authorityRecordBytes(item, MAX_CONTROL_OP_BYTES), logId));

  // Full deterministic replay; `$admission` is read through its normalized roster
  // query, so any admission module (attested, open, multisig, custom) works.
  let state: ControlState;
  try {
    state = await replayBlindHostControl({ genesisBytes, publicCas: casNodes, publicOps: verifiedOps.map(o => o.kernelInput), checkpoints: [] });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'UNSUPPORTED_REDUCER_RUNTIME') controlError(error);
    throw new HttpError(400, 'authority_genesis_invalid', 'Genesis failed deterministic blind-host replay');
  }
  const admins = state.control.roster.administrators.filter(pk => isAdministrator(state, pk, t.now()) && isReader(state, pk, t.now()) && canWrite(state, pk, t.now()));
  if (!admins.length) throw new HttpError(400, 'authority_root_member_invalid');

  const owner = t.db.get<string | null>('owner_account', null);
  // The owner account's default (docs/design/PARANOID_MODE.md): a new page must be paranoid.
  await requireParanoidFor(t, owner, state);
  if (principal.kind === 'agent') {
    requireAgentScope(principal, 'control:write');
    const grant = localAgentGrant(t, principal.agentId);
    if (!grant || !admins.includes(agentKeyHex(grant.public_key))) throw new HttpError(403, 'initializer_root_required');
  } else if (principal.role !== 'owner' || !owner || principal.accountId !== owner) {
    throw new HttpError(403, 'owner_required');
  }

  // Only host-attested admission (or an explicit host-key declaration) pins this
  // host's key. Other governance can carry privacy policy without delegating admission.
  const admission = admissionPolicy(state);
  if (admission !== null && (state.control.roster.mode === 'attested' || Object.hasOwn(admission, 'hostKey'))) {
    const hostKey = hostAttestationKey(t.env);
    if (!hostKey || !await loadHostAttestationIdentity(t.env)) throw new HttpError(503, 'attestation_unconfigured');
    if (admission.hostKey !== hostKey) throw new HttpError(400, 'admission_host_key_mismatch');
    if (Array.isArray(admission.accounts)) {
      const accounts = await admissionAccounts(t);
      if (accounts.length && accounts.some(acc => !admission.accounts!.includes(acc))) throw new HttpError(400, 'admission_accounts_mismatch');
    }
  }

  const acceptedGenesisCas = casNodes.filter(node => state.control.referencedCasHashes.has(node.hash));
  await freshControlAccess(t, principal);
  t.transaction(() => {
    controlAccount(t, principal);
    if (t.db.get(GENESIS_KEY, null) !== null) throw new HttpError(409, 'application_initialized');
    t.db.set(GENESIS_KEY, authorityRecord(genesisBytes));
    if (homeSetup) t.db.set('home_initialization_proof',initializationProofInput);
    for (const node of acceptedGenesisCas) t.db.run('INSERT OR IGNORE INTO control_cas(hash, bytes) VALUES(?, ?)', node.hash, blob(node.bytes));
    for (const op of verifiedOps) {
      t.db.run('INSERT OR IGNORE INTO control_ops(op_id, author, author_ts, raw) VALUES(?, ?, ?, ?)', op.opId, op.author, Number(op.authorTimestampMs), blob(op.raw));
    }
    prunePendingAdmissions(t, state);
    reconcileHostEffects(t, state);
    notifyDiscoveryWatchers(t, 'c');
    commitControlState(t, state);
  });
  await publishTeamHomeRoot(t, homeSetup, logId);
  return applicationMetadata(t);
}

/**
 * Checkpoint exact readable history: control facts for a private page, all signed
 * public facts for a public page. Opaque mailbox receipts never claim private
 * replay or private finality. Prior checkpoint inputs survive mailbox eviction.
 * Callers hold withControlMutation and have checked current reader access.
 */
export async function notarizeBlindFrontier(
  t: Tendril,
  principal: Principal,
): Promise<{ readonly checkpoint: AuthorityRecord; readonly closedThroughMs: string; readonly includedCount: number }> {
  const state = await readControlState(t);
  if (!state) throw new HttpError(409, 'application_uninitialized');
  const hostIdentity = await loadHostAttestationIdentity(t.env);
  if (!hostIdentity) throw new HttpError(503, 'notary_unconfigured');
  const now = t.now();
  const activeEntry = admissionSchedule(state).filter(entry => entry.effectiveAfterMs <= now).at(-1);
  const policy = activeEntry?.policy as Record<string, unknown> | null | undefined;
  if (!activeEntry || !policy || policy.kind !== 'signed-frontier' || policy.signer !== hostIdentity.publicKey) {
    throw new HttpError(403, 'notary_not_scheduled', 'The active history policy does not name this host as its notary');
  }
  const epochId = computeAdmissionEpochId(state.logId, activeEntry.effectiveAfterMs, activeEntry.policy);
  const decision = state.control.admission;
  const priorClosed = decision.closedThroughMs ?? -1n, closedThrough = BigInt(now);
  if (closedThrough <= priorClosed) throw new HttpError(409, 'notary_frontier_not_advanced');
  const publicPage = !state.genesis.privateLog;
  const inWindow = (row: { op_id: string; author_ts: number }) =>
    row.author_ts <= now &&
    (BigInt(row.author_ts) > priorClosed || decision.includedOpIds.has(row.op_id));
  const rows: Array<{ op_id: string; raw: Uint8Array }> = (await loadControlOpRows(t)).filter(inWindow);
  let bytes = rows.reduce((sum, row) => sum + row.raw.byteLength, 0);
  if (bytes > NOTARY_REPLAY_BYTES) throw new HttpError(413, 'public_history_too_large', 'The original public history exceeds the hosted notarization budget.');
  if (publicPage) for await (const row of publicHistory(t, state.logId, { throughMs: now })) {
    if (!inWindow(row)) continue;
    bytes += row.raw.byteLength;
    if (bytes > NOTARY_REPLAY_BYTES) throw new HttpError(413, 'public_history_too_large',
      'The original public history exceeds the hosted notarization budget.');
    rows.push(row);
  }
  const signed = new Map(rows.map(row => [row.op_id, decodeSignedOperation(row.raw)]));
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const existingCas = listControlCasRows(t);
  const readableCas = [...await loadControlCasRows(t), ...(publicPage ? listMailboxCasRows(t) : [])];
  await cas.putManyVerified(readableCas.map(node => ({ ...node, partition: 'public' as const })));
  // Admission evidence closes inclusion; it does not prove reducer computation.
  // Rebuild this checkpoint from original signed history, including archived facts.
  const derived = await createReplayCheckpoint({ genesis: state.genesisBytes, cas,
    inputs: rows.map(storedKernelOp), signedOperation: async opId => signed.get(opId) ?? null,
    evidence: [...decision.verifiedEvidence, ...state.control.verifiedFactEvidence], partition: publicPage ? 'log' : 'public', throughMs: closedThrough,
    sandboxOptions: await controlReplayRuntime() });
  const covered = new Set(derived.opIds);
  if ([...decision.includedOpIds].some(opId => !covered.has(opId))) {
    throw new HttpError(409, 'notary_history_incomplete', 'Previously finalized signed history must remain available before the frontier advances');
  }
  const payload: AdmissionCheckpointPayload = {
    logId: state.logId, epochId, closedThroughMs: closedThrough,
    includedSetDigest: computeIncludedSetDigest(derived.opIds),
    historyDigest: derived.snapshot.historyDigest, stateRoot: derived.snapshot.stateRoot,
    derivation: derived.derivation,
    coverageRef: await putCoverage(cas, derived.opIds, 'public'),
  };
  const checkpoint: AdmissionEvidence = { kind: 'checkpoint', payload, data: { signatures: [await signAdmissionCheckpoint(payload, hostIdentity)] } };
  const rawCp = encodeRecord(checkpoint), publicCas: CasNodeInput[] = [];
  if (rawCp.byteLength > MAX_CHECKPOINT_BYTES) throw new HttpError(413, 'checkpoint_too_large');
  for (const hash of await cas.reachable([parseCasRef(derived.derivation.drvRef), parseCasRef(derived.derivation.outputRef),
    parseCasRef(payload.coverageRef),
  ])) {
    const bytes = await cas.getRaw(hash, 'public');
    if (!bytes) throw new HttpError(409, 'notary_dependency_missing');
    if (bytes.byteLength > CONTROL_CAS_LIMITS.nodeBytes) throw new HttpError(413, 'notary_checkpoint_cas_limit', 'A replay checkpoint dependency exceeds the control CAS node limit.');
    publicCas.push({ hash, bytes });
  }
  const candidate = { publicOps: [], publicCas, checkpoints: [{ epochId, closedThroughMs: Number(closedThrough), raw: rawCp, evidence: checkpoint }] };
  await withControlCandidate(t, state.genesisBytes, candidate, () => false, async ({ state: verified, commit }) => {
    if (verified.control.admission.equivocations.length > 0) throw new HttpError(500, 'notary_equivocation_guard');
    if (verified.control.admission.closedThroughMs !== closedThrough) throw new HttpError(409, 'notary_checkpoint_unverified');
    const snapshotCas = await controlSnapshotReferencedCas(t, verified,
      new Map([...existingCas, ...publicCas].map(node => [node.hash, node.bytes])));
    const referenced = new Set([...verified.control.referencedCasHashes, ...snapshotCas]);
    if (publicCas.some(node => !referenced.has(node.hash))) throw new HttpError(409, 'notary_dependency_unreferenced');
    const retained = new Map([...existingCas, ...publicCas].filter(node => referenced.has(node.hash)).map(node => [node.hash, node.bytes]));
    const quota = controlCasQuota(verified);
    if (retained.size > quota.nodes || [...retained.values()].reduce((total, bytes) => total + bytes.byteLength, 0) > quota.totalBytes) {
      throw new HttpError(413, 'notary_checkpoint_cas_limit', 'The retained replay checkpoint graph exceeds the hosted control CAS budget.');
    }
    const stale = existingCas.filter(node => !referenced.has(node.hash)).map(node => node.hash);
    await freshControlAccess(t, principal);
    t.transaction(() => {
      controlAccount(t, principal);
      // Unreferenced control CAS is not deleted here: the history archive moves it to cold `cas`
      // segments (a replay from genesis may need it again; `archiveControlCas`).
      for (const node of publicCas) t.db.run('INSERT OR IGNORE INTO control_cas(hash, bytes) VALUES(?, ?)', node.hash, blob(node.bytes));
      t.db.run('DELETE FROM checkpoints WHERE scope_id = ? AND closed_through < ?', epochId, Number(closedThrough));
      t.db.run('INSERT OR REPLACE INTO checkpoints(scope_id, closed_through, raw) VALUES(?, ?, ?)', epochId, Number(closedThrough), blob(rawCp));
      reconcileHostEffects(t, verified);
      // The frontier closed: history archive segments wholly behind it may drop their bytes.
      t.afterCommit(() => scheduleHistoryArchive(t, verified, { force: true }));
      notifyDiscoveryWatchers(t, 'c');
      commit({ droppedCas: stale });
    });
  });
  return { checkpoint: authorityRecord(rawCp), closedThroughMs: closedThrough.toString(), includedCount: derived.opIds.length };
}

/** Longest pass the host issues, whatever the page's `passes.maxAgeMs`. */
const HOST_PASS_TTL_MS = 60 * 60 * 1000;

/**
 * A host pass (`chronolog/host-attestation/v2` with `grant: 'pass'`, Chronolog `signHostPass`) for a
 * signed-in account's device key on a public page whose `$admission.admission.passes` allows it and
 * whose `hostKey` is this host's key. It grants `writer` only; the kernel refuses passes on private
 * logs and never lets one grant administrator. The issuing account is kept host-side
 * (`host_passes`), never in the public pass, so suspension stops the pass on arrival.
 */
async function issueHostPass(t: Tendril, principal: Principal & { kind: 'page'; accountId: string }, publicKey: unknown) {
  if (!await pageAccessAllowed(t) || !await accountActive(t, principal.accountId)) throw new HttpError(403, 'forbidden', 'Account or page access is unavailable');
  if (!isSigningKey(publicKey)) throw new HttpError(400, 'invalid_public_key', 'A 3904-hex ML-DSA-65 publicKey is required');
  const state = await readControlState(t);
  if (!state) throw new HttpError(409, 'application_uninitialized');
  const admission = (state.control.topics.$admission as { admission?: { hostKey?: unknown; passes?: { maxAgeMs?: unknown; capabilities?: unknown } | null } } | null)?.admission;
  const hostIdentity = await loadHostAttestationIdentity(t.env);
  if (state.genesis.privateLog || !hostIdentity || !admission?.passes || admission.hostKey !== hostIdentity.publicKey) {
    throw new HttpError(403, 'passes_disabled', 'This page does not accept host passes');
  }
  if (isBlocked(state, publicKey)) throw new HttpError(403, 'author_blocked', 'This author is blocked on this page');
  const now = t.now();
  const maxAge = typeof admission.passes.maxAgeMs === 'number' && admission.passes.maxAgeMs > 0 ? Math.min(admission.passes.maxAgeMs, HOST_PASS_TTL_MS) : HOST_PASS_TTL_MS;
  const attestation = await signHostPass({ logId: state.logId, publicKey, issuedAt: now, expiresAtMs: now + maxAge, capabilities: ['writer'] }, hostIdentity);
  t.db.run('INSERT INTO host_passes(public_key, account_id, expires_at) VALUES(?, ?, ?) ON CONFLICT(public_key) DO UPDATE SET account_id = excluded.account_id, expires_at = excluded.expires_at',
    publicKey, principal.accountId, now + maxAge);
  return { attestation, capabilities: ['writer'], expiresAtMs: now + maxAge };
}
