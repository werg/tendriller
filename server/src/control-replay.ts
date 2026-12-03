/**
 * Every blind-host control replay, and the materialized control state cache.
 *
 * All replays of the stored public control inputs (`control-state.ts`) go
 * through this module:
 * - a kept `BlindHostControl` replica per page and isolate judges pushes: a push
 *   folds only the ops sorting after its earliest new op, per-op outcomes and
 *   the judged roster decide what is kept, and one `summary()` of the result is
 *   taken (`withControlCandidate`). CAS nodes the push refuses or deletes are
 *   dropped from the replica (`dropCasNodes`). A cold isolate, or any change to
 *   the stored inputs this module did not commit, rebuilds it once from the
 *   stored inputs;
 * - the replica's own state (`BlindHostControl.exportState()`) is persisted
 *   (`control_replica`) after a rebuild, after every few committed folds and
 *   after a short idle (or on the page alarm), so a cold isolate restores it and
 *   folds only the stored ops it does not cover; Chronolog rebuilds from genesis
 *   when the saved state does not match the stored inputs;
 * - `replayBlindHostControl` / `replayStoredControl` are one-shot replays of
 *   explicit inputs (genesis initialization, notary frontiers, snapshot checks);
 * - `readControlState` / the candidate's `commit()` serve and adopt the current state.
 *
 * The current state is memoized per isolate and persisted (`control_cache`)
 * across hibernation. After a commit the memo is replaced by the state that
 * commit was judged against, and the persisted copy (input digest plus encoded
 * state) is written after the response. A read before that write uses the memo,
 * or, if the memo is gone, finds the persisted fingerprint stale and rederives.
 */
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { observationProofModules } from './observation-proof';
import { bytesToHex, decodeRecord, hexToBytes, type AdmissionEvidence } from '@chronolog/authority';
import {
  decodeLogGenesis, genesisLogId, openBlindHostControl, replayBlindHostControl as chronologReplayBlindHostControl, setVmImageBudget,
  type BlindHostControl, type BlindHostControlResult, type ControlAdmissionSummary, type KernelOperationInput, type KernelOperationOutcome,
} from '@chronolog/peer-session/kernel';
import {
  GENESIS_KEY, isParanoid, listCheckpointRows, listControlCasRows, listHotControlOpRows, readStoredGenesisBytes, storedKernelOp,
  type ControlState, type VerifiedControlOp,
} from './control-state';
import { loadControlCasRows, loadControlOpRows } from './history-archive';
import { sha256Hex } from './ids';
import runtimeRelease from './runtime-release.json';
import type { Tendril } from './tendril';

// Warm QuickJS memory images only while a kept replica is rebuilt (the setting is per isolate and
// also covers hosted MCP sandboxes). Images need a dedicated QuickJS instance per call depth, and
// those instances' linear memory is a fixed cost whatever the budget: one page's control replica
// measured 16 MiB external memory with images off and 51 MiB with them on (20 pages: 40 vs 68 MiB;
// the retained images themselves stayed under 2 MiB). An incremental push folds a few ops and does
// not need them; a cold rebuild folds the whole control log, one fresh reducer runtime per op
// without images (80 ops: 1.4 s → 0.32 s with them, 300 ops: 5.9 → 1.8 s, locally). So images are
// on only during rebuilds: the dedicated instances then serve control reducers alone (their memory
// stays at a control reducer's peak rather than a hosted MCP sandbox's), and the images are evicted
// when the last rebuild ends. Browsers and the Node agent keep Chronolog's default budget.
setVmImageBudget(0);
const REBUILD_VM_IMAGE_BUDGET = 4 * 1024 * 1024;
let rebuildsRunning = 0;
async function withRebuildVmImages<T>(work: () => Promise<T>): Promise<T> {
  if (rebuildsRunning++ === 0) setVmImageBudget(REBUILD_VM_IMAGE_BUDGET);
  try { return await work(); }
  finally { if (--rebuildsRunning === 0) setVmImageBudget(0); }
}

const CONTROL_CACHE_KEY = 'control_cache';
/** Bump when the persisted encoding below changes. */
const CONTROL_CACHE_FORMAT = 'control-cache/3';
const MEMO = 'control-state';
/** Cached-read key whose presence means the kept replica holds exactly the stored inputs. */
const REPLICA_TOKEN = 'control-replica';
/**
 * The kept replica's replay base (`BlindHostControlOptions.base`): a `chronolog-replay-state/v1`
 * ref built from the served control bundle (`bundle`, its hash), set by the history archive.
 */
export const REPLAY_BASE_KEY = 'control_replay_base';
export interface ReplayBase { readonly bundle: string; readonly ref: string }
/** Every input of the materialized control state. */
const CONTROL_STATE_DEPS = ['control_ops', 'control_cas', 'checkpoints', `meta:${GENESIS_KEY}`, `meta:${REPLAY_BASE_KEY}`] as const;

type CasInput = { readonly hash: string; readonly bytes: Uint8Array };

// ---------------------------------------------------------------------------
// One-shot replay

/** Deterministic one-shot blind-host materialization by Chronolog's `replayBlindHostControl()`. */
export async function replayBlindHostControl(input: {
  genesisBytes: Uint8Array;
  publicCas: readonly CasInput[];
  publicOps: readonly KernelOperationInput[];
  checkpoints: readonly AdmissionEvidence[];
}): Promise<ControlState> {
  const genesis = decodeLogGenesis(input.genesisBytes);
  const control = await chronologReplayBlindHostControl({
    genesis,
    publicOps: input.publicOps,
    publicCasNodes: input.publicCas,
    evidence: input.checkpoints,
    wasmModule: quickJsWasm, observationProofModules,
  });
  return { logId: bytesToHex(genesisLogId(input.genesisBytes)), genesis, genesisBytes: input.genesisBytes, control };
}

/** One-shot replay of the stored inputs, optionally restricted or with additions; never touches the kept replica. */
export async function replayStoredControl(t: Tendril, genesisBytes: Uint8Array, extra: {
  publicCas?: readonly CasInput[];
  publicOps?: readonly KernelOperationInput[];
  checkpoints?: readonly AdmissionEvidence[];
  includedOpIds?: ReadonlySet<string>;
} = {}): Promise<ControlState> {
  // A one-shot replay starts from genesis: cold CAS (pruned lockbox sets) comes back too.
  const cas = new Map((await loadControlCasRows(t)).map(row => [row.hash, row.bytes]));
  for (const node of extra.publicCas ?? []) cas.set(node.hash, node.bytes);
  // Archived ops (a trusted control bundle covers them) come back from their history segments.
  const rows = (await loadControlOpRows(t)).filter(row => extra.includedOpIds === undefined || extra.includedOpIds.has(row.op_id));
  return replayBlindHostControl({
    genesisBytes,
    publicCas: [...cas].map(([hash, bytes]) => ({ hash, bytes })),
    publicOps: [...rows.map(storedKernelOp), ...(extra.publicOps ?? [])],
    checkpoints: [...listCheckpointRows(t).map(row => decodeRecord<AdmissionEvidence>(row.raw)), ...(extra.checkpoints ?? [])],
  });
}

// ---------------------------------------------------------------------------
// Kept replica

/** Admission evidence as stored: one checkpoint per scope. */
export interface ScopedEvidence {
  readonly scopeId: string;
  readonly closedThroughMs: number;
  readonly raw: Uint8Array;
  readonly evidence: AdmissionEvidence;
}

interface Replica {
  readonly control: BlindHostControl;
  /** The evidence the replica folds, equal to the stored `checkpoints` rows. */
  evidence: readonly ScopedEvidence[];
  token: object;
}

const replicas = new WeakMap<Tendril, Replica>();
const replicaTails = new WeakMap<Tendril, Promise<unknown>>();
/** Candidate passes queued or running per page; a read never waits behind one. */
const candidatesPending = new WeakMap<Tendril, number>();

function withReplicaLock<T>(t: Tendril, work: () => Promise<T>): Promise<T> {
  const result = (replicaTails.get(t) ?? Promise.resolve()).then(work);
  replicaTails.set(t, result.catch(() => undefined));
  return result;
}

const storedEvidence = (t: Tendril): ScopedEvidence[] => listCheckpointRows(t).map(row => ({
  scopeId: row.scope_id, closedThroughMs: row.closed_through, raw: row.raw, evidence: decodeRecord<AdmissionEvidence>(row.raw),
}));

/** Stored evidence with `added` replacing each scope's checkpoint, in stored row order. */
function mergeEvidence(stored: readonly ScopedEvidence[], added: readonly ScopedEvidence[]): ScopedEvidence[] {
  const byScope = new Map(stored.map(item => [item.scopeId, item]));
  for (const item of added) byScope.set(item.scopeId, item);
  return [...byScope.values()].sort((a, b) => a.closedThroughMs - b.closedThroughMs || (a.scopeId < b.scopeId ? -1 : a.scopeId > b.scopeId ? 1 : 0));
}

/**
 * One kept-replica build: stored inputs read, kernel opened (QuickJS instantiated), ops folded.
 * With `restore`, the replica was opened from the persisted state: `openMs` covers loading it and
 * folding the `replayed` ops it did not cover (`resumed: false`: it did not match and Chronolog
 * rebuilt from genesis), and `foldMs` is 0.
 */
export interface ReplicaBuild {
  readonly ops: number;
  readonly loadMs: number;
  readonly openMs: number;
  readonly foldMs: number;
  readonly restore?: { readonly resumed: boolean; readonly replayed: number };
}
const replicaBuilds = new WeakMap<Tendril, ReplicaBuild[]>();
function noteReplicaBuild(t: Tendril, build: ReplicaBuild): void {
  const builds = replicaBuilds.get(t) ?? [];
  if (builds.length < 4) builds.push(build);
  replicaBuilds.set(t, builds);
}
/** Replica rebuilds since the last call (the request that awaited them reports them). */
export function takeReplicaBuilds(t: Tendril): readonly ReplicaBuild[] {
  const builds = replicaBuilds.get(t) ?? [];
  replicaBuilds.delete(t);
  return builds;
}

function dropReplica(t: Tendril): void {
  replicas.get(t)?.control.dispose();
  replicas.delete(t);
}

/** The kept replica, rebuilt from the stored inputs when they changed outside this module. Call under the replica lock. */
async function currentReplica(t: Tendril, genesisBytes: Uint8Array): Promise<Replica> {
  const kept = replicas.get(t);
  if (kept && t.db.peek(REPLICA_TOKEN) === kept.token) return kept;
  dropReplica(t);
  for (;;) {
    // Claim the token before reading the inputs: any write while the replica builds discards it.
    const token = {};
    t.db.remember(REPLICA_TOKEN, token, CONTROL_STATE_DEPS);
    const started = Date.now();
    const genesis = decodeLogGenesis(genesisBytes);
    const logId = bytesToHex(genesisLogId(genesisBytes));
    const evidence = storedEvidence(t);
    const saved = await readReplicaState(t, logId);
    // From the replay base (the served control bundle's state), only the hot control ops and hot
    // CAS: the ops it covers and the CAS only they named are cold. A late op before the base
    // parks (`history/<opId>`), so the replica falls back to a full replay from genesis.
    const stored = t.db.get<ReplayBase | null>(REPLAY_BASE_KEY, null);
    // A base this isolate saw park a late earlier op is not used again: that op needs history.
    const base = stored && baseRefused.get(t) !== stored.ref ? stored : null;
    if (base) {
      const hotCas = listControlCasRows(t), hotOps = listHotControlOpRows(t).map(storedKernelOp);
      const opened = await openReplicaOnBase(genesis, hotCas, hotOps, evidence, base.ref);
      if (opened) {
        noteReplicaBuild(t, { ops: hotOps.length, loadMs: Date.now() - started, openMs: 0, foldMs: 0 });
        if (t.db.peek(REPLICA_TOKEN) === token) {
          const replica: Replica = { control: opened, evidence, token };
          replicas.set(t, replica);
          noteReplicaFolds(t, hotOps.length);
          return replica;
        }
        opened.dispose();
        continue;
      }
    }
    // From genesis: every op and every CAS node, cold ones included.
    const cas = await loadControlCasRows(t), ops = (await loadControlOpRows(t)).map(storedKernelOp);
    const loaded = Date.now();
    let control: BlindHostControl, build: ReplicaBuild;
    if (saved && !stored) {
      control = await withRebuildVmImages(() => openBlindHostControl({
        genesis, publicCasNodes: cas, wasmModule: quickJsWasm, observationProofModules,
        restore: { state: saved, publicOps: ops, evidence: evidence.map(item => item.evidence) },
      }));
      const restore = control.restored ?? { resumed: false, replayed: ops.length };
      build = { ops: ops.length, loadMs: loaded - started, openMs: Date.now() - loaded, foldMs: 0, restore };
    } else {
      control = await openBlindHostControl({ genesis, publicCasNodes: cas, wasmModule: quickJsWasm, observationProofModules });
      const opened = Date.now();
      try {
        await withRebuildVmImages(() => control.apply({ publicOps: ops, evidence: evidence.map(item => item.evidence) }));
      } catch (error) {
        control.dispose();
        throw error;
      }
      build = { ops: ops.length, loadMs: loaded - started, openMs: opened - loaded, foldMs: Date.now() - opened };
    }
    noteReplicaBuild(t, build);
    if (t.db.peek(REPLICA_TOKEN) === token) {
      const replica: Replica = { control, evidence, token };
      replicas.set(t, replica);
      noteReplicaFolds(t, build.restore ? build.restore.replayed : ops.length);
      return replica;
    }
    control.dispose();
  }
}

/** Replay bases a late earlier op parked on, per page object: the replica replays from genesis instead. */
const baseRefused = new WeakMap<Tendril, string>();

/** A replica on the replay base, or null when it cannot stand on it (invalid base, a parked late op). */
async function openReplicaOnBase(genesis: ReturnType<typeof decodeLogGenesis>, cas: readonly CasInput[], ops: readonly KernelOperationInput[],
  evidence: readonly ScopedEvidence[], ref: string): Promise<BlindHostControl | null> {
  let control: BlindHostControl;
  try {
    control = await openBlindHostControl({ genesis, publicCasNodes: cas, wasmModule: quickJsWasm, observationProofModules, base: ref });
  } catch {
    return null;
  }
  try {
    const applied = await withRebuildVmImages(() => control.apply({ publicOps: ops, evidence: evidence.map(item => item.evidence) }));
    if (applied.pendingDependencies.some(dep => dep.startsWith('history/'))) { control.dispose(); return null; }
    return control;
  } catch {
    control.dispose();
    return null;
  }
}

// ---------------------------------------------------------------------------
// Persisted replica state

/** Metadata key of the persisted replica state (`BlindHostControl.exportState()`). */
export const REPLICA_STATE_KEY = 'control_replica';
/** Bump when the persisted envelope below changes. */
const REPLICA_STATE_FORMAT = 'control-replica/2';
/** Base64 shards remain well below SQLite's per-row limit, including full ML-DSA identities. */
export const REPLICA_STATE_CHUNK_PREFIX = 'control_replica_chunk:';
export const REPLICA_STATE_CHUNK_BYTES = 256 * 1024;
export const REPLICA_STATE_MAX_BYTES = 16 * 1024 * 1024;
/** Persist once this many ops were folded since the last save... */
const PERSIST_AFTER_FOLDS = 32;
/** ...or once the replica has been idle this long. */
const PERSIST_IDLE_MS = 2_000;

interface PersistedReplicaState {
  readonly format: typeof REPLICA_STATE_FORMAT;
  /** Vendored Chronolog session identity: a kernel upgrade rebuilds rather than trust an older kernel's cache. */
  readonly kernel: string;
  readonly logId: string;
  /** Checksummed `exportState()` bytes in bounded, atomically replaced metadata shards. */
  readonly state: { readonly hash: string; readonly byteLength: number; readonly chunks: number };
}

/** Ops folded into the kept replica since its state was last persisted, and the pending idle save. */
const unsavedFolds = new WeakMap<Tendril, { folds: number; lastFoldAt: number; idle: boolean }>();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text), out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** The persisted state bytes for this log and kernel, or null (a stale or unreadable envelope is ignored). */
async function readReplicaState(t: Tendril, logId: string): Promise<Uint8Array | null> {
  const saved = t.db.get<PersistedReplicaState | null>(REPLICA_STATE_KEY, null);
  if (!saved || saved.format !== REPLICA_STATE_FORMAT || saved.kernel !== runtimeRelease.chronologSession || saved.logId !== logId
    || !saved.state || typeof saved.state !== 'object') return null;
  const { hash, byteLength, chunks } = saved.state;
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/u.test(hash)
    || !Number.isSafeInteger(byteLength) || byteLength <= 0 || byteLength > REPLICA_STATE_MAX_BYTES
    || !Number.isSafeInteger(chunks) || chunks !== Math.ceil(byteLength / REPLICA_STATE_CHUNK_BYTES)) return null;
  try {
    const state = new Uint8Array(byteLength);
    for (let index = 0; index < chunks; index++) {
      const part = t.db.get<unknown>(`${REPLICA_STATE_CHUNK_PREFIX}${hash}:${index}`, null);
      const size = Math.min(REPLICA_STATE_CHUNK_BYTES, byteLength - index * REPLICA_STATE_CHUNK_BYTES);
      if (typeof part !== 'string' || part.length !== 4 * Math.ceil(size / 3)) return null;
      const bytes = base64ToBytes(part);
      if (bytes.length !== size) return null;
      state.set(bytes, index * REPLICA_STATE_CHUNK_BYTES);
    }
    return await sha256Hex(state) === hash ? state : null;
  } catch { return null; }
}

/** `folds` ops were folded into the kept replica: persist its state soon (debounced, after the response). */
function noteReplicaFolds(t: Tendril, folds: number): void {
  if (folds <= 0) return;
  const pending = unsavedFolds.get(t) ?? { folds: 0, lastFoldAt: 0, idle: false };
  pending.folds += folds;
  pending.lastFoldAt = Date.now();
  unsavedFolds.set(t, pending);
  if (pending.folds >= PERSIST_AFTER_FOLDS) {
    t.ctx.waitUntil(persistControlReplica(t).catch(error => console.error('Control replica persistence failed', error)));
    return;
  }
  if (pending.idle) return;
  pending.idle = true;
  t.ctx.waitUntil((async () => {
    // One timer per page: a fold while it waits pushes the save back instead of arming another.
    for (let wait = PERSIST_IDLE_MS; wait > 0; wait = pending.lastFoldAt + PERSIST_IDLE_MS - Date.now()) {
      await new Promise(resolve => setTimeout(resolve, wait));
    }
    pending.idle = false;
    await persistControlReplica(t);
  })().catch(error => console.error('Control replica persistence failed', error)));
}

/**
 * Persist the kept replica's state if ops were folded since the last save. Only a replica that
 * holds exactly the stored inputs is saved (never one mid-candidate). The page alarm also calls
 * this. Shards and their manifest commit together; failed writes retain the complete previous
 * snapshot. States over the bounded cache budget are replayed from the retained signed inputs.
 */
export function persistControlReplica(t: Tendril): Promise<void> {
  if (!unsavedFolds.get(t)?.folds) return Promise.resolve();
  return withReplicaLock(t, async () => {
    const replica = replicas.get(t), pending = unsavedFolds.get(t);
    if (!replica || !pending?.folds || t.db.peek(REPLICA_TOKEN) !== replica.token) return;
    const folds = pending.folds, token = replica.token;
    const state = await replica.control.exportState();
    if (replicas.get(t) !== replica || t.db.peek(REPLICA_TOKEN) !== token) return;
    if (state.length <= REPLICA_STATE_MAX_BYTES) {
      const hash = await sha256Hex(state);
      if (replicas.get(t) !== replica || t.db.peek(REPLICA_TOKEN) !== token) return;
      const saved: PersistedReplicaState = {
        format: REPLICA_STATE_FORMAT, kernel: runtimeRelease.chronologSession,
        logId: bytesToHex(genesisLogId(readStoredGenesisBytes(t)!)),
        state: { hash, byteLength: state.length, chunks: Math.ceil(state.length / REPLICA_STATE_CHUNK_BYTES) },
      };
      try {
        t.ctx.storage.transactionSync(() => {
          const retained = new Set<string>();
          for (let index = 0; index < saved.state.chunks; index++) {
            const key = `${REPLICA_STATE_CHUNK_PREFIX}${hash}:${index}`;
            retained.add(key);
            t.db.set(key, bytesToBase64(state.subarray(index * REPLICA_STATE_CHUNK_BYTES, (index + 1) * REPLICA_STATE_CHUNK_BYTES)));
          }
          t.db.set(REPLICA_STATE_KEY, saved);
          for (const { k } of t.db.all<{ k: string }>('SELECT k FROM meta WHERE k GLOB ?', `${REPLICA_STATE_CHUNK_PREFIX}*`)) {
            if (!retained.has(k)) t.db.del(k);
          }
        });
      } catch {
        // A rolled-back transaction must not leave the in-memory metadata cache on its attempted writes.
        t.db.clearCache();
      }
    }
    // Oversized or failed caches are retried after further folds, never on every unchanged read.
    pending.folds = Math.max(0, pending.folds - folds);
  });
}

/**
 * The kernel's own answer to whether `actor` holds `capability` at `atMs`, optionally by a host
 * pass (`BlindHostControl.canAct`: the log's `$admission` query, exactly what reducers see via
 * `ctx.can`). Passes never grant administrator and are inert on private logs.
 */
export function canAct(t: Tendril, input: { readonly actor: string; readonly capability: string; readonly atMs: number; readonly attestation?: unknown }): Promise<boolean> {
  return withReplicaLock(t, async () => {
    const genesis = readStoredGenesisBytes(t);
    if (!genesis) return false;
    return (await currentReplica(t, genesis)).control.canAct(input as Parameters<BlindHostControl['canAct']>[0]);
  });
}

/** Read one encoded public node computed by this verified control replica. */
export function readComputedControlCas(t: Tendril, hash: string): Promise<Uint8Array | null> {
  return withReplicaLock(t, async () => {
    const genesis = readStoredGenesisBytes(t);
    if (!genesis || !/^[0-9a-f]{64}$/u.test(hash)) return null;
    return (await currentReplica(t, genesis)).control.readPublicCas(hash);
  });
}

async function replicaState(replica: Replica, genesisBytes: Uint8Array): Promise<ControlState> {
  return {
    logId: bytesToHex(genesisLogId(genesisBytes)), genesis: replica.control.genesis, genesisBytes,
    control: await replica.control.summary(),
  };
}

export interface ControlCandidate {
  readonly publicOps: readonly VerifiedControlOp[];
  readonly publicCas: readonly CasInput[];
  /** New admission evidence; each replaces its scope's stored checkpoint. */
  readonly checkpoints: readonly ScopedEvidence[];
}

export interface JudgedControlCandidate {
  /** The state of exactly the stored inputs plus `acceptedOps`, the candidate CAS and evidence. */
  readonly state: ControlState;
  readonly acceptedOps: readonly VerifiedControlOp[];
  /** Kernel outcome of every candidate op. */
  readonly outcomes: ReadonlyMap<string, KernelOperationOutcome>;
  /**
   * Adopt `state` as the current control state. Call inside the transaction
   * that stores exactly those inputs. `droppedCas` names the CAS nodes the
   * replica holds that the transaction does not store: candidate nodes it
   * refused and stored nodes it deleted.
   */
  commit(options?: { readonly droppedCas?: readonly string[] }): void;
}

/**
 * Judge candidate additions on the kept replica in one incremental pass.
 * `retain` sees each op the kernel rejected, with the judged roster (`roster()`,
 * no full summary); ops it declines are retracted.
 * `work` stores what it accepts and calls `commit()` in that transaction. If it
 * throws or does not commit, the replica is restored to the stored inputs.
 * Candidate passes run one at a time per page.
 */
export function withControlCandidate<T>(
  t: Tendril,
  genesisBytes: Uint8Array,
  candidate: ControlCandidate,
  retain: (op: VerifiedControlOp, outcome: KernelOperationOutcome, judged: ControlAdmissionSummary) => boolean,
  work: (judged: JudgedControlCandidate) => Promise<T> | T,
): Promise<T> {
  candidatesPending.set(t, (candidatesPending.get(t) ?? 0) + 1);
  return withReplicaLock(t, async () => {
    let replica = await currentReplica(t, genesisBytes);
    const before = replica.evidence;
    const evidence = candidate.checkpoints.length ? mergeEvidence(before, candidate.checkpoints) : before;
    const ids = candidate.publicOps.map(op => op.opId);
    let committed = false;
    const apply = (on: Replica) => on.control.apply({
      publicOps: candidate.publicOps.map(op => op.kernelInput),
      publicCasNodes: candidate.publicCas,
      ...(evidence !== before ? { evidence: evidence.map(item => item.evidence) } : {}),
    }).catch(error => { dropReplica(t); throw error; });
    let applied = await apply(replica);
    if (replica.control.base !== null && applied.pendingDependencies.some(dep => dep.startsWith('history/'))) {
      // A candidate stamped before the replay base: judge it on a replica replayed from genesis.
      baseRefused.set(t, replica.control.base);
      dropReplica(t);
      replica = await currentReplica(t, genesisBytes);
      applied = await apply(replica);
    }
    try {
      const outcomes = new Map(ids.flatMap(id => {
        const outcome = applied.outcomes.get(id) ?? replica.control.outcome(id);
        return outcome ? [[id, outcome] as const] : [];
      }));
      const rejected = candidate.publicOps.filter(op => outcomes.get(op.opId)?.outcome === 'rejected');
      const judged = rejected.length ? await replica.control.roster() : null;
      const declined = new Set(rejected.filter(op => !retain(op, outcomes.get(op.opId)!, judged!)).map(op => op.opId));
      const acceptedOps = candidate.publicOps.filter(op => !declined.has(op.opId));
      if (declined.size) await replica.control.retract([...declined]);
      const state = await replicaState(replica, genesisBytes);
      return await work({
        state, acceptedOps, outcomes,
        commit({ droppedCas = [] } = {}) {
          t.afterCommit(() => {
            committed = true;
            replica.evidence = evidence;
            t.db.remember(REPLICA_TOKEN, replica.token = {}, CONTROL_STATE_DEPS);
            adoptControlState(t, state);
            noteReplicaFolds(t, acceptedOps.length || (evidence !== before ? 1 : 0));
            // Folds queue behind the drop inside the replica, so the next pass sees the stored CAS.
            if (droppedCas.length) void replica.control.dropCasNodes(droppedCas).catch(() => { if (replicas.get(t) === replica) dropReplica(t); });
          });
        },
      });
    } finally {
      if (!committed && replicas.get(t) === replica) {
        try {
          if (evidence !== before) await replica.control.apply({ publicOps: [], evidence: before.map(item => item.evidence) });
          if (ids.length) await replica.control.retract(ids);
          const stored = new Set(t.db.all<{ hash: string }>('SELECT hash FROM control_cas').map(row => row.hash));
          const unstored = candidate.publicCas.map(node => node.hash).filter(hash => !stored.has(hash));
          if (unstored.length) await replica.control.dropCasNodes(unstored);
        } catch {
          dropReplica(t);
        }
      }
    }
  }).finally(() => {
    const pending = (candidatesPending.get(t) ?? 1) - 1;
    if (pending > 0) candidatesPending.set(t, pending); else candidatesPending.delete(t);
  });
}

// ---------------------------------------------------------------------------
// Current state cache

/** Digest of every replay input: op IDs, CAS hashes and exact checkpoint bytes. */
async function controlInputDigest(t: Tendril, logId: string): Promise<string> {
  const ops = t.db.all<{ op_id: string }>('SELECT op_id FROM control_ops ORDER BY op_id').map(row => row.op_id);
  const cas = t.db.all<{ hash: string }>('SELECT hash FROM control_cas ORDER BY hash').map(row => row.hash);
  const checkpoints = await Promise.all(listCheckpointRows(t).map(async row => `${row.scope_id}:${row.closed_through}:${await sha256Hex(row.raw)}`));
  const base = t.db.get<ReplayBase | null>(REPLAY_BASE_KEY, null)?.ref ?? null;
  return sha256Hex(JSON.stringify([CONTROL_CACHE_FORMAT, runtimeRelease.chronologSession, logId, ops, cas, checkpoints, base]));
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

/** True while the isolate's memo still holds `state`, i.e. no control input changed since it was derived. */
async function memoHolds(t: Tendril, state: ControlState): Promise<boolean> {
  const memo = t.db.peek<Promise<ControlState | null>>(MEMO);
  return memo !== undefined && await memo.catch(() => null) === state;
}

/**
 * Persist `state` for the stored inputs after the current request has been
 * answered. Skipped if any control input changes first: that change adopts or
 * derives its own state, and a later read replays rather than trust this one.
 */
function persistLater(t: Tendril, state: ControlState): void {
  t.ctx.waitUntil((async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    if (!await memoHolds(t, state)) return;
    const fingerprint = await controlInputDigest(t, state.logId);
    // The digest awaited; the inputs it listed must still be the ones `state` was replayed from.
    if (!await memoHolds(t, state)) return;
    // This optional summary stays in one bounded row. Large full-key rosters use the
    // multipart replica cache instead: attempting an oversized SQL write would clear
    // Db's cache and discard the live replica's validity token before its next save.
    const encoded = encodeCache(fingerprint, state.control);
    if (encoded.length > REPLICA_STATE_CHUNK_BYTES
      || new TextEncoder().encode(JSON.stringify(encoded)).byteLength > REPLICA_STATE_CHUNK_BYTES) return;
    try { t.db.set(CONTROL_CACHE_KEY, encoded); } catch {}
  })().catch(error => console.error('Control state persistence failed', error)));
}

/**
 * Current control state, memoized per isolate and persisted across hibernation.
 * The persisted copy is keyed by the vendored kernel identity and a digest of
 * every stored input, so replaced checkpoints or a kernel upgrade force a
 * rederivation: from the kept replica (built once if absent), or, while a
 * candidate pass holds the replica, by a one-shot replay.
 */
export function readControlState(t: Tendril): Promise<ControlState | null> {
  return t.db.cachedAsync(MEMO, async () => {
    const genesisBytes = readStoredGenesisBytes(t);
    if (!genesisBytes) return null;
    const logId = bytesToHex(genesisLogId(genesisBytes));
    const persisted = t.db.get<string | null>(CONTROL_CACHE_KEY, null);
    if (persisted) {
      const cached = decodeCache(persisted);
      if (cached && cached.fingerprint === await controlInputDigest(t, logId)) {
        return { logId, genesis: decodeLogGenesis(genesisBytes), genesisBytes, control: cached.control };
      }
    }
    const state = candidatesPending.has(t)
      ? await replayStoredControl(t, genesisBytes)
      : await withReplicaLock(t, async () => replicaState(await currentReplica(t, genesisBytes), genesisBytes));
    persistLater(t, state);
    return state;
  // Writing the persisted copy (`control_cache`) must not discard this memo.
  }, CONTROL_STATE_DEPS);
}

/**
 * Adopt `state`, derived from exactly the inputs the enclosing transaction
 * commits, as the current control state. Call inside that transaction: on
 * commit the memo holds `state` before any other request runs, and the
 * persisted copy follows after the response; on rollback nothing changes.
 * Inputs committed this way, outside `withControlCandidate`, rebuild the replica.
 */
export function commitControlState(t: Tendril, state: ControlState): void {
  t.afterCommit(() => adoptControlState(t, state));
}

const PARANOID_MIRROR_KEY = 'paranoid_mirrored';
const PUBLIC_READ_MIRROR_KEY = 'public_read_mirrored';

function adoptControlState(t: Tendril, state: ControlState): void {
  t.db.remember(MEMO, Promise.resolve(state), CONTROL_STATE_DEPS);
  persistLater(t, state);
  mirrorParanoid(t, state);
  mirrorPublicRead(t, state);
}

/** Mirror the page's paranoid mode into D1 `tendrils.paranoid` (the dashboard reads it) when it changes. */
function mirrorParanoid(t: Tendril, state: ControlState): void {
  const value = isParanoid(state) ? 1 : 0;
  if (t.db.get<number | null>(PARANOID_MIRROR_KEY, null) === value || !t.env.ACCOUNTS) return;
  t.db.set(PARANOID_MIRROR_KEY, value);
  t.ctx.waitUntil(t.env.ACCOUNTS.prepare('UPDATE tendrils SET paranoid = ? WHERE id = ?').bind(value, t.tid).run()
    .then(() => undefined, () => { t.db.del(PARANOID_MIRROR_KEY); }));
}

/**
 * Mirror `open_readers` and `private_log` into D1 `tendrils` so the Worker can edge-serve public
 * history without waking the DO. The wanted value is recorded first and confirmed only after D1
 * took it: a failed update is retried from the page alarm (`syncPublicReadMirror`) until D1
 * matches, so a page that stopped being public never stays edge-served on a lost write.
 */
const PUBLIC_READ_WANT_KEY = 'public_read_mirror_want';
const PUBLIC_READ_RETRY_KEY = 'public_read_mirror_retry_at';
const PUBLIC_READ_RETRY_MS = 30_000;
function mirrorPublicRead(t: Tendril, state: ControlState): void {
  const key = `${state.control.roster.openRead ? 1 : 0}:${state.genesis.privateLog ? 1 : 0}`;
  if (!t.env.ACCOUNTS) return;
  if (t.db.get<string | null>(PUBLIC_READ_WANT_KEY, null) === null && t.db.get<string | null>(PUBLIC_READ_MIRROR_KEY, null) === key) return;
  if (t.db.get<string | null>(PUBLIC_READ_WANT_KEY, null) === key) return;
  t.db.set(PUBLIC_READ_WANT_KEY, key);
  t.ctx.waitUntil(syncPublicReadMirror(t));
}

/** Push the wanted public-read mirror to D1; on failure, schedule a retry from the page alarm. */
export async function syncPublicReadMirror(t: Tendril): Promise<void> {
  const want = t.db.get<string | null>(PUBLIC_READ_WANT_KEY, null);
  if (want === null || !t.env.ACCOUNTS) return;
  const [openReaders, privateLog] = want.split(':').map(Number);
  try {
    await t.env.ACCOUNTS.prepare('UPDATE tendrils SET open_readers = ?, private_log = ? WHERE id = ?').bind(openReaders, privateLog, t.tid).run();
    // A newer want recorded meanwhile keeps its own push.
    if (t.db.get<string | null>(PUBLIC_READ_WANT_KEY, null) !== want) return;
    t.db.set(PUBLIC_READ_MIRROR_KEY, want);
    t.db.del(PUBLIC_READ_WANT_KEY);
    t.db.del(PUBLIC_READ_RETRY_KEY);
  } catch (error) {
    console.error('Public-read mirror update failed; retrying from the page alarm', error);
    t.db.set(PUBLIC_READ_RETRY_KEY, t.now() + PUBLIC_READ_RETRY_MS);
    t.scheduleAlarm();
  }
}

/** When the page alarm should retry the public-read mirror, or null when D1 matches. */
export function publicReadMirrorDeadline(t: Tendril): number | null {
  if (t.db.get<string | null>(PUBLIC_READ_WANT_KEY, null) === null) return null;
  return t.db.get<number | null>(PUBLIC_READ_RETRY_KEY, null) ?? t.now() + PUBLIC_READ_RETRY_MS;
}
