import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
/**
 * The one way facts reach or leave the blind host: Chronolog's sync-v3
 * `BlindSyncStore` over the control store (`control-state.ts`, merged through
 * `syncControlState`) and the blind mailbox (`mailbox.ts`). Browsers, native
 * agents (`connectHttpSync` against `/_tendril/sync/{control,mailbox}`) and the
 * hosted MCP participant (`storeSyncFacts`) all use it.
 *
 * Scopes match session fact ids (`httpSyncFactId`):
 *   - `control`: public facts. Signed `$*` control ops (op id), admission
 *     evidence (evidence digest) and, on public logs, public application ops.
 *   - `mailbox`: encrypted envelopes of a private log (envelope digest).
 *
 * Reads: any authenticated participant reads control ops and evidence (a pending
 * device observes its own admission); public application ops and envelopes
 * only reach admitted readers. Writes never throw for authorization: refused
 * facts are simply not stored, so one unwritable fact never wedges a replica's
 * synchronization. Callers hold `withAuthorityMutation`.
 */
import { snapshotSyncMeta } from './app-snapshot';
import { bytesToHex, decodeRecord, evidenceDigest, hasCheckpointCoverage, type AdmissionEvidence } from '@chronolog/authority';
import { ContentAddressedStore, MemoryBytesStore, MissingDependencyError, decodeCasNode, decodeSignedOperation, encryptedEnvelopeDigest, isControlTopic, MAX_CONTROL_OP_BYTES,
  OperationalTimeoutError, UnsupportedReducerRuntimeError, observationVerificationBudget, verifyPublicObservation, operationIdDigest, parseCasRef, readCoverageIds, resolveHistoryInclusion, verifySignedOperation, type CasNode, type CasPartition } from '@chronolog/peer-session/kernel';
import { FactIdSet, type BlindSyncStore, type HttpSyncFactItem, type HttpSyncScope, type MirrorCasNode } from '@chronolog/peer-session/mirror';
import type { Principal } from './access';
import { CONTROL_CAS_LIMITS, isAnonymousPrincipal, syncControlState, type CasRefusal } from './authority';
import { asBytes, verifyCasNodes, type CasNodeInput } from './bytes';
import { canWrite, principalHasRole, storedKernelOp, type ControlState } from './control-state';
import { canAct, readControlState } from './control-replay';
import { hostRevision } from './discovery';
import { passArrivalAllowed } from './host-attestation';
import { HttpError } from './http';
import {
  mailboxUsage, mailboxWriter, storeMailboxCas, storeMailboxEnvelopes, storeMailboxOps, type MailboxRefusalReason, type MailboxWriter, type VerifiedMailboxOp,
} from './mailbox';
import { beforeClosedFrontier, historyRevision, scheduleHistoryArchive } from './history-archive';
import type { Tendril } from './tendril';

/** A fact's id exactly as Chronolog's `httpSyncFactId` computes it (op id, evidence digest or envelope digest). */
async function httpSyncFactId(scope: HttpSyncScope, bytes: Uint8Array): Promise<string> {
  if (scope === 'mailbox') return bytesToHex(encryptedEnvelopeDigest(bytes));
  try { return bytesToHex(operationIdDigest(decodeSignedOperation(bytes).coreBytes)); } catch { /* evidence */ }
  return evidenceDigest(decodeRecord<AdmissionEvidence>(bytes));
}

/** Evidence items merged per request (`syncControlState` bound). */
const MAX_EVIDENCE_PER_PUT = 64;
/** Missing CAS hashes advertised per reply. */
const MAX_CAS_WANT = 256;
// The control store's bound on one public op is Chronolog's `MAX_CONTROL_OP_BYTES` (256 KiB; a
// session refuses to author a larger one, CONTROL_OP_TOO_LARGE, and `syncControlState` answers
// 413 above it). Checked per op here, so one oversize op is refused alone (`size`) instead of
// failing the whole request: a replica re-offers its unsent ops in every request.

export interface SyncWriter {
  /** `null` only for the host's own hosted MCP participant. */
  readonly principal: Principal | null;
  readonly writer: MailboxWriter;
}

/** Why the host did not store one pushed fact. */
export interface FactRefusal {
  readonly id: string;
  readonly reason: MailboxRefusalReason | 'kernel' | 'dependency' | 'closed';
}

/**
 * Outcome of one put. `refusedFacts` / `refusedCas` name every fact and CAS node
 * the host did not keep and why (`quota`, `auth`, `size`, `unreferenced`, ...).
 * Shaped after Chronolog's `BlindSyncStore.putFacts` result (`accepted`, plus
 * per-hash CAS rejections) so adopting the upstream fields is a rename.
 */
export interface SyncPutResult {
  readonly accepted: number;
  /** Count of `refusedFacts`. */
  readonly rejected: number;
  readonly refusedFacts: readonly FactRefusal[];
  readonly refusedCas: readonly CasRefusal[];
  /** Error code when a whole control batch was refused. */
  readonly refused?: string;
}

/**
 * Control ops the kernel rejected from non-members, keyed to the state root they
 * were judged against, so a replica re-offering them costs no further replay.
 */
const refusedControl = new WeakMap<Tendril, Map<string, string>>();

/**
 * A manifest may arrive before the next paged CAS batch. Until its signed
 * leaves are known, it has no materialized effect and is not acknowledged as
 * stored. This small assembly buffer is disposable: a restart asks the sender
 * for the exact same fact again. It never becomes admission or checkpoint data.
 */
interface HistoryAssembly {
  readonly facts: Map<string, Uint8Array>;
  readonly nodes: Map<string, CasNodeInput>;
  readonly wanted: Set<string>;
  touched: number;
}
const historyAssemblies = new WeakMap<Tendril, HistoryAssembly>();
function historyAssembly(t: Tendril): HistoryAssembly {
  const now = t.now();
  let assembly = historyAssemblies.get(t);
  if (!assembly || now - assembly.touched > 120_000) {
    assembly = { facts: new Map(), nodes: new Map(), wanted: new Set(), touched: now };
    historyAssemblies.set(t, assembly);
  }
  assembly.touched = now;
  return assembly;
}

/** Resolve only requested manifest nodes, without loading the application's whole CAS. */
class HistoryCas extends ContentAddressedStore {
  readonly requestedHashes = new Set<string>();
  readonly #resolutionHashes = new Set<string>();
  #resolutionBytes = 0;
  constructor(readonly host: Tendril, readonly publicLog: boolean) { super({ store: new MemoryBytesStore() }); }
  beginResolution(): void { this.#resolutionHashes.clear(); this.#resolutionBytes = 0; }
  override async get(hash: string, partition: CasPartition | 'any' = 'any', options: { readonly cache?: boolean } = {}): Promise<CasNode | null> {
    this.requestedHashes.add(hash);
    const firstRead = !this.#resolutionHashes.has(hash);
    this.#resolutionHashes.add(hash);
    if (!this.publicLog && this.#resolutionHashes.size > CONTROL_CAS_LIMITS.nodes) throw new HttpError(413, 'history_dependency_limit');
    const cached = await super.get(hash, partition, options);
    if (cached) {
      if (firstRead) this.#resolutionBytes += cached.bytes.length;
      if (!this.publicLog && this.#resolutionBytes > CONTROL_CAS_LIMITS.totalBytes) throw new HttpError(413, 'history_dependency_limit');
      return cached;
    }
    if (partition === 'private') return null;
    const row = this.host.db.one<{ bytes: ArrayBuffer | Uint8Array }>('SELECT bytes FROM control_cas WHERE hash = ?', hash)
      ?? (this.publicLog ? this.host.db.one<{ bytes: ArrayBuffer | Uint8Array }>('SELECT bytes FROM mailbox_cas WHERE hash = ?', hash) : null);
    if (!row) return null;
    await this.putManyVerified([{ hash, bytes: asBytes(row.bytes), partition: 'public' }]);
    const loaded = await super.get(hash, partition, options);
    if (firstRead) this.#resolutionBytes += loaded?.bytes.length ?? 0;
    if (!this.publicLog && this.#resolutionBytes > CONTROL_CAS_LIMITS.totalBytes) throw new HttpError(413, 'history_dependency_limit');
    return loaded;
  }
}

/**
 * A table-shape aggregate (row count, newest seq) used to validate the id-set caches below,
 * memoized until a write to `table`. `COUNT(*)`/`SUM` scan every row, and the platform bills
 * every row scanned: run per request, an idle "anything new?" sync cost O(history) rows (a
 * looping client exhausted the account's daily row-read quota). `Db` drops the memo on any
 * write to the table, on rollback and on eviction, so the caches stay exact.
 */
function tableShape<T>(t: Tendril, table: string, query: string): T | null {
  return t.db.cached(`sync-shape:${query}`, () => t.db.one<T>(query), [table]);
}

/** Admission evidence held by the host, by evidence digest. */
function storedEvidence(t: Tendril): Promise<Map<string, Uint8Array>> {
  return t.db.cachedAsync('sync-evidence', async () => {
    const rows = t.db.all<{ raw: ArrayBuffer | Uint8Array }>('SELECT raw FROM checkpoints');
    const out = new Map<string, Uint8Array>();
    for (const row of rows) {
      const raw = asBytes(row.raw);
      out.set(await evidenceDigest(decodeRecord<AdmissionEvidence>(raw)), raw);
    }
    return out;
  }, ['checkpoints']);
}

const publicAppOps = (t: Tendril, state: ControlState, principal: Principal | null): boolean =>
  !state.genesis.privateLog && (principal === null || principalHasRole(t, state, principal, 'read'));

const canStore = (t: Tendril, state: ControlState, principal: Principal | null): boolean =>
  principal === null || !isAnonymousPrincipal(t, principal) || state.control.roster.openWrite;

/**
 * The mailbox's reconcile id set (every envelope digest, tombstones included), reused across
 * requests while the id list is unchanged. Building it costs ~5 us per id (a 200k-envelope page
 * paid ~1 s of page-object CPU on every sync request, scripts/bench/scale/factset-cost.mjs); the list only changes
 * when a row is inserted or deleted (tombstoning keeps the id), which changes `COUNT(*)` or
 * `MAX(seq)` (`seq` comes from one increasing counter). Read-only for its users.
 */
const mailboxIds = new WeakMap<Tendril, { key: string; ids: FactIdSet }>();
function mailboxIdSet(t: Tendril): FactIdSet {
  const shape = tableShape<{ n: number; s: number | null }>(t, 'mailbox_envelopes', 'SELECT COUNT(*) AS n, MAX(seq) AS s FROM mailbox_envelopes');
  const key = `${shape?.n ?? 0}:${shape?.s ?? 0}`;
  const cached = mailboxIds.get(t);
  if (cached?.key === key) return cached.ids;
  const ids = new FactIdSet();
  for (const row of t.db.all<{ digest: string }>('SELECT digest FROM mailbox_envelopes')) ids.add(row.digest);
  mailboxIds.set(t, { key, ids });
  return ids;
}

/**
 * Public application ops the host lists but holds no bytes for (archived into a history segment,
 * or evicted): a sorted base for the control scope's id set (`FactIdSet.setBase`), so a request
 * neither enumerates nor hashes them again. Rebuilt only when that set changes (an archive pass,
 * an eviction or a purge): `COUNT(*)` and `MAX(seq)` of the bytes-less rows (archived and evicted
 * rows are never revived; a purge removes rows, which changes the count).
 */
/** Chronolog's `FactIdBase` (the argument of `FactIdSet.setBase`). */
type FactIdBase = NonNullable<Parameters<FactIdSet['setBase']>[0]>;
const archivedBases = new WeakMap<Tendril, { key: string; base: FactIdBase }>();
function archivedBase(t: Tendril): FactIdBase {
  const shape = tableShape<{ n: number; s: number | null }>(t, 'mailbox_ops', "SELECT COUNT(*) AS n, MAX(seq) AS s FROM mailbox_ops WHERE LENGTH(raw) = 0");
  const key = `${shape?.n ?? 0}:${shape?.s ?? 0}`;
  const cached = archivedBases.get(t);
  if (cached?.key === key) return cached.base;
  const sorted = t.db.all<{ op_id: string }>("SELECT op_id FROM mailbox_ops WHERE LENGTH(raw) = 0").map(row => row.op_id).sort();
  const has = (id: string): boolean => {
    let lo = 0, hi = sorted.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (sorted[mid]! < id) lo = mid + 1; else hi = mid; }
    return sorted[lo] === id;
  };
  const base: FactIdBase = { size: sorted.length, has, sorted: () => sorted };
  archivedBases.set(t, { key, base });
  return base;
}

/** Control ops whose original bytes are in history segments, reused while their count is unchanged. */
const archivedControl = new WeakMap<Tendril, { n: number; ids: ReadonlySet<string> }>();
function archivedControlIds(t: Tendril): ReadonlySet<string> {
  const n = tableShape<{ n: number }>(t, 'control_ops', 'SELECT COUNT(*) AS n FROM control_ops WHERE LENGTH(raw) = 0')?.n ?? 0;
  const cached = archivedControl.get(t);
  if (cached?.n === n) return cached.ids;
  const ids = new Set(n ? t.db.all<{ op_id: string }>('SELECT op_id FROM control_ops WHERE LENGTH(raw) = 0').map(row => row.op_id) : []);
  archivedControl.set(t, { n, ids });
  return ids;
}

/**
 * The control scope's reconcile id set (control ops, evidence and, for a public log's readers,
 * every public application op the host lists: hot rows as own members, archived and evicted ones
 * as the shared base), reused while none of its inputs changed. A blocked author's rows are
 * purged from the store (`reconcileHostEffects`), so the lists hold none.
 */
const controlIds = new WeakMap<Tendril, Map<string, { key: string; evidence: Map<string, Uint8Array>; ids: FactIdSet }>>();
async function controlIdSet(t: Tendril, state: ControlState, withAppOps: boolean): Promise<FactIdSet> {
  const evidence = await storedEvidence(t);
  const control = tableShape<{ n: number }>(t, 'control_ops', 'SELECT COUNT(*) AS n FROM control_ops')?.n ?? 0;
  const live = withAppOps ? tableShape<{ n: number; s: number | null }>(t, 'mailbox_ops', 'SELECT COUNT(*) AS n, MAX(seq) AS s FROM mailbox_ops WHERE LENGTH(raw) > 0') : null;
  const base = withAppOps ? archivedBase(t) : null;
  const key = `${state.logId}:${control}:${live?.n ?? -1}:${live?.s ?? 0}:${base?.size ?? -1}`;
  const variants = controlIds.get(t) ?? new Map<string, { key: string; evidence: Map<string, Uint8Array>; ids: FactIdSet }>();
  controlIds.set(t, variants);
  const variant = withAppOps ? 'app' : 'control';
  const cached = variants.get(variant);
  if (cached?.key === key && cached.evidence === evidence) return cached.ids;
  const ids = new FactIdSet();
  for (const row of t.db.all<{ op_id: string }>('SELECT op_id FROM control_ops')) ids.add(row.op_id);
  for (const id of evidence.keys()) ids.add(id);
  if (withAppOps) {
    for (const row of t.db.all<{ op_id: string }>('SELECT op_id FROM mailbox_ops WHERE LENGTH(raw) > 0')) ids.add(row.op_id);
    ids.setBase(base);
  }
  variants.set(variant, { key, evidence, ids });
  return ids;
}

async function listScopeIds(t: Tendril, state: ControlState, principal: Principal | null, scope: HttpSyncScope): Promise<FactIdSet> {
  if (scope === 'mailbox') {
    if (!state.genesis.privateLog) return new FactIdSet();
    // Tombstones (envelopes evicted for space or covered by a stored checkpoint: id kept, bytes
    // gone) count as held, so full replicas never offer them again. Dropping them from the list
    // once fed an evict-and-reoffer livelock that starved control sync on large pages.
    return mailboxIdSet(t);
  }
  return controlIdSet(t, state, publicAppOps(t, state, principal));
}

/**
 * The mailbox's servable envelopes (bytes kept: not tombstoned) by digest, with their `seq`
 * (one increasing counter, so arrival order: near author-time order). Reused while the row
 * count, the newest `seq` and the servable rows are unchanged (a tombstone keeps the row but
 * drops the bytes, so the servable count and seq sum are part of the key).
 */
const mailboxServable = new WeakMap<Tendril, { key: string; seq: Map<string, number> }>();
function mailboxServableSeq(t: Tendril): Map<string, number> {
  const shape = tableShape<{ n: number; s: number | null; live: number | null; sum: number | null }>(t, 'mailbox_envelopes',
    'SELECT COUNT(*) AS n, MAX(seq) AS s, SUM(LENGTH(raw) > 0) AS live, SUM(CASE WHEN LENGTH(raw) > 0 THEN seq ELSE 0 END) AS sum FROM mailbox_envelopes');
  const key = `${shape?.n ?? 0}:${shape?.s ?? 0}:${shape?.live ?? 0}:${shape?.sum ?? 0}`;
  const cached = mailboxServable.get(t);
  if (cached?.key === key) return cached.seq;
  const seq = new Map<string, number>();
  for (const row of t.db.all<{ digest: string; seq: number }>('SELECT digest, seq FROM mailbox_envelopes WHERE LENGTH(raw) > 0 ORDER BY seq')) seq.set(row.digest, row.seq);
  mailboxServable.set(t, { key, seq });
  return seq;
}

/**
 * `BlindSyncStore.orderOwed`: the mailbox serves owed envelopes oldest first (`ORDER BY seq` over
 * rows that still hold bytes), so a catching-up device materializes in near author-time order
 * across replies. Tombstones (evicted for space or covered by a checkpoint) are left out, which
 * the handler reports to the client as `unavailable`: it stops asking for them instead of
 * scanning past them on every reply. Control ids are served as listed.
 */
function orderOwed(t: Tendril, state: ControlState, scope: HttpSyncScope, ids: readonly string[]): readonly string[] {
  // Archived public ops are listed but served from history segments (the client fetches them by
  // hash): reported `unavailable` without a read.
  if (scope !== 'mailbox') {
    const archivedControl = archivedControlIds(t);
    const archived = state.genesis.privateLog ? null : archivedBase(t);
    if (!archivedControl.size && !archived?.size) return ids;
    return ids.filter(id => !archivedControl.has(id) && !archived?.has(id));
  }
  if (!state.genesis.privateLog) return [];
  const seq = mailboxServableSeq(t);
  return ids.filter(id => seq.has(id)).sort((a, b) => seq.get(a)! - seq.get(b)!);
}

async function readScopeFacts(t: Tendril, state: ControlState, principal: Principal | null, scope: HttpSyncScope, ids: readonly string[]): Promise<HttpSyncFactItem[]> {
  const out: HttpSyncFactItem[] = [];
  if (scope === 'mailbox') {
    if (!state.genesis.privateLog) return out;
    for (const id of ids) {
      // A tombstone has no bytes to send: a device that needs covered history uses the checkpoint,
      // or gets it from a peer (under `verify` its snapshot stays provisional until then).
      const row = t.db.one<{ raw: ArrayBuffer | Uint8Array }>('SELECT raw FROM mailbox_envelopes WHERE digest = ? AND LENGTH(raw) > 0', id);
      if (row) out.push({ id, bytes: asBytes(row.raw) });
    }
    return out;
  }
  const evidence = await storedEvidence(t);
  const appOps = publicAppOps(t, state, principal);
  const blocked = new Set(state.control.roster.blockedAuthors);
  for (const id of ids) {
    // An archived control operation's original bytes live in a history segment.
    const control = t.db.one<{ raw: ArrayBuffer | Uint8Array }>('SELECT raw FROM control_ops WHERE op_id = ? AND LENGTH(raw) > 0', id);
    if (control) { out.push({ id, bytes: asBytes(control.raw) }); continue; }
    const cp = evidence.get(id);
    if (cp) { out.push({ id, bytes: cp }); continue; }
    if (!appOps) continue;
    // Only hot rows: an archived op lives in a history segment the client fetches by hash.
    const app = t.db.one<{ raw: ArrayBuffer | Uint8Array; author: string; log_id: string }>('SELECT raw, author, log_id FROM mailbox_ops WHERE op_id = ? AND LENGTH(raw) > 0', id);
    if (!app || (blocked.has(app.author) && app.log_id === state.logId)) continue;
    out.push({ id, bytes: asBytes(app.raw) });
  }
  return out;
}

/** CAS nodes one `casWant` reply carries (the sync-v3 decoder's bound on `casPush`), and their byte budget. */
const MAX_CAS_REPLY_NODES = 256;
const MAX_CAS_REPLY_BYTES = 3 * 1024 * 1024;

/**
 * The nodes a replica asked for (`casWant`), each followed by the part of its subgraph the host
 * holds, breadth first, within one reply's bounds. A replica reports only the node its replay
 * stopped at; a lockbox set's root links one bucket per first public-key byte, so answering the
 * root alone would cost one round trip (and one rematerialization) per bucket.
 */
function readCasNodes(t: Tendril, state: ControlState, principal: Principal | null, hashes: readonly string[]): MirrorCasNode[] {
  const out: MirrorCasNode[] = [];
  const appCas = publicAppOps(t, state, principal);
  const read = (hash: string): Uint8Array | null => {
    const control = t.db.one<{ bytes: ArrayBuffer | Uint8Array }>('SELECT bytes FROM control_cas WHERE hash = ?', hash);
    if (control) return asBytes(control.bytes);
    if (!appCas) return null;
    const row = t.db.one<{ bytes: ArrayBuffer | Uint8Array }>('SELECT bytes FROM mailbox_cas WHERE hash = ?', hash);
    return row ? asBytes(row.bytes) : null;
  };
  const seen = new Set<string>();
  const queue = [...hashes];
  let bytes = 0;
  for (let i = 0; i < queue.length && out.length < MAX_CAS_REPLY_NODES; i++) {
    const hash = queue[i];
    if (seen.has(hash)) continue;
    seen.add(hash);
    const node = read(hash);
    if (!node) continue;
    // The asked-for nodes always go; their descendants only while the reply has room.
    if (i >= hashes.length && bytes + node.byteLength > MAX_CAS_REPLY_BYTES) break;
    out.push({ hash, bytes: node });
    bytes += node.byteLength;
    let links: readonly string[] = [];
    try { links = decodeCasNode(node).links; } catch { /* stored nodes were validated on put */ }
    for (const link of links) if (!seen.has(link)) queue.push(link);
  }
  return out;
}

/**
 * CAS nodes stored control ops wait for: replay reports them as `cas/<hash>`, `module/<hash>` or
 * `sqlite/<hash>` pending dependencies. `history/…` (an op parked before a replay base) and
 * `op/…` / `stuck/…` are not CAS. A node the host holds cold (a `cas` segment) is not asked for:
 * replays from genesis load it back (`loadControlCasRows`).
 */
export function missingControlCas(t: Tendril, state: ControlState): string[] {
  const out: string[] = [];
  for (const dependency of state.control.pendingDependencies) {
    const hash = /^(?:cas|module|sqlite)\/([0-9a-f]{64})$/u.exec(dependency)?.[1];
    if (out.length >= MAX_CAS_WANT) break;
    if (hash && !out.includes(hash) && !t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', hash) &&
        !t.db.one('SELECT 1 AS x FROM history_cas WHERE hash = ?', hash)) out.push(hash);
  }
  return out;
}

/**
 * Reply metadata: log identity, the control summary, both host revisions (so
 * one synchronization satisfies change notifications for either scope) and the
 * control CAS the host still lacks, which a replica pushes on its next request.
 */
/** Flat mailbox usage fields of a mailbox reply's meta (sync-v3 meta is flat CBOR). */
function mailboxMeta(t: Tendril): Record<string, number> {
  const usage = mailboxUsage(t);
  return { mailboxBytes: usage.bytes, mailboxMaxBytes: usage.maxBytes, mailboxItems: usage.items, mailboxMaxItems: usage.maxItems,
    mailboxFull: usage.full ? 1 : 0, mailboxTrimmed: usage.trimmed };
}

function scopeMeta(t: Tendril, state: ControlState, scope: HttpSyncScope, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const casWant = scope === 'control' ? [...new Set([...missingControlCas(t, state), ...(historyAssemblies.get(t)?.wanted ?? [])])].slice(0, MAX_CAS_WANT) : [];
  return {
    logId: state.logId,
    privateLog: state.genesis.privateLog,
    stateRoot: state.control.stateRoot,
    historyDigest: state.control.historyDigest,
    // Flat strings: sync-v3 meta is CBOR, and nested maps decode as `Map`s.
    controlRevision: hostRevision(t, 'c'),
    mailboxRevision: hostRevision(t, 'm'),
    // The admin checkpoint frontier and cold-visit bucket the checkpoint writer reads.
    ...snapshotSyncMeta(t, state),
    // Usage and the count of envelopes eviction trimmed: devices report trimmed host history.
    ...(scope === 'mailbox' && state.genesis.privateLog ? mailboxMeta(t) : {}),
    // The history manifest's revision: a client fetches the history head when it changes.
    ...(scope === 'control' ? { historyRevision: historyRevision(t, state) } : {}),
    ...(casWant.length ? { casWant } : {}),
    ...extra,
  };
}

/**
 * Store pushed facts of one scope. Control ops and evidence merge through
 * `syncControlState`; public-log application ops, their CAS and private-log
 * envelopes through the mailbox store under `writer`. Every fact and CAS node
 * the host did not keep is reported by id with its reason.
 */
export async function storeSyncFacts(t: Tendril, scope: HttpSyncScope, items: readonly Uint8Array[], casNodes: readonly CasNodeInput[], { principal, writer }: SyncWriter): Promise<SyncPutResult & { state: ControlState }> {
  let state = await readControlState(t);
  if (!state) throw new HttpError(409, 'application_uninitialized');
  const refusedFacts: FactRefusal[] = [], refusedCas: CasRefusal[] = [];
  const result = (accepted: number, extra: { refused?: string } = {}) =>
    ({ state: state!, accepted, rejected: refusedFacts.length, refusedFacts, refusedCas, ...extra });

  if (!canStore(t, state, principal)) {
    for (const raw of items) refusedFacts.push({ id: await httpSyncFactId(scope, raw).catch(() => ''), reason: 'auth' });
    for (const node of casNodes) refusedCas.push({ hash: node.hash, reason: 'auth' });
    return result(0, { refused: 'participant_member_required' });
  }

  if (scope === 'mailbox') {
    for (const node of casNodes) refusedCas.push({ hash: node.hash, reason: 'policy' });
    if (!items.length) return result(0);
    const current = state;
    let stored!: ReturnType<typeof storeMailboxEnvelopes>;
    t.transaction(() => { stored = storeMailboxEnvelopes(t, current, items, writer); });
    // Envelopes eviction spilled go to the history archive.
    if (stored.added.length) scheduleHistoryArchive(t, current);
    refusedFacts.push(...stored.refused);
    return result(stored.added.length);
  }

  const controlOps: Array<{ raw: Uint8Array; opId: string }> = [], evidence: Uint8Array[] = [], appOps: VerifiedMailboxOp[] = [];
  const refusedOps = refusedControl.get(t) ?? new Map<string, string>();
  refusedControl.set(t, refusedOps);
  const assembly = historyAssembly(t);
  assembly.wanted.clear();
  const offered = new Set(items.map(raw => bytesToHex(operationIdDigest(raw))));
  const candidates = [...items, ...[...assembly.facts].filter(([key, raw]) => !offered.has(key) && !offered.has(bytesToHex(operationIdDigest(raw)))).map(([, raw]) => raw)];
  // Preserve sync's per-node refusal contract: an oversized node must not
  // discard unrelated valid facts or enter the temporary history graph.
  for (const node of casNodes) if (node.bytes.byteLength > CONTROL_CAS_LIMITS.nodeBytes) refusedCas.push({ hash: node.hash, reason: 'size' });
  casNodes = casNodes.filter(node => node.bytes.byteLength <= CONTROL_CAS_LIMITS.nodeBytes);
  const incomingHashes = new Set(casNodes.map(node => node.hash));
  const combinedCas = new Map([...assembly.nodes, ...casNodes.map(node => [node.hash, node] as const)]);
  const availableCas = new Map(verifyCasNodes([...combinedCas.values()], CONTROL_CAS_LIMITS.nodeBytes, CONTROL_CAS_LIMITS.nodes + 256)
    .map(node => [node.hash, node] as const));
  const resolution: { cas?: HistoryCas } = {};
  const publicLog = !state.genesis.privateLog;
  const historyResolver = async () => {
    if (!resolution.cas) {
      resolution.cas = new HistoryCas(t, publicLog);
      await resolution.cas.putManyVerified([...availableCas.values()].map(node => ({ ...node, partition: 'public' as const })));
    }
    resolution.cas.beginResolution();
    return resolution.cas;
  };
  const defer = (key: string, id: string, raw: Uint8Array, hashes: readonly string[]) => {
    const bytes = [...assembly.facts.values()].reduce((sum, value) => sum + value.length, 0);
    if (raw.length <= 256 * 1024 && (assembly.facts.has(key) || (assembly.facts.size < 64 && bytes + raw.length <= 2 * 1024 * 1024))) {
      assembly.facts.set(key, raw);
      for (const hash of hashes) assembly.wanted.add(hash);
      refusedFacts.push({ id, reason: 'dependency' });
    } else refusedFacts.push({ id, reason: 'quota' });
  };
  const passAccounts = new Map<string, Promise<boolean>>();
  for (const raw of candidates) {
    let signed;
    try { signed = decodeSignedOperation(raw); } catch { signed = null; }
    if (!signed) {
      const cp = (() => { try { return decodeRecord<AdmissionEvidence>(raw); } catch { return null; } })();
      if (cp !== null && hasCheckpointCoverage(cp.payload) && cp.payload.logId === state.logId) {
        const key = bytesToHex(operationIdDigest(raw));
        const id = await evidenceDigest(cp);
        if (evidence.length >= MAX_EVIDENCE_PER_PUT) {
          refusedFacts.push({ id, reason: 'quota' });
          continue;
        }
        const cas = await historyResolver();
        try {
          await readCoverageIds(cas, cp.payload.coverageRef, 'public');
          const root = parseCasRef(cp.payload.coverageRef);
          for (const hash of await cas.reachable([root])) {
            if (availableCas.has(hash) || t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', hash)) continue;
            const bytes = await cas.getRaw(hash, 'public');
            if (bytes !== null) availableCas.set(hash, { hash, bytes });
          }
          assembly.facts.delete(key);
        } catch (error) {
          if (error instanceof MissingDependencyError) {
            const root = await cas.get(parseCasRef(cp.payload.coverageRef), 'public');
            const missing = new Set([error.hash]);
            for (const hash of root?.links ?? []) if (await cas.get(hash, 'public') === null) missing.add(hash);
            defer(key, id, raw, [...missing]);
          } else {
            assembly.facts.delete(key);
            refusedFacts.push({ id, reason: 'policy' });
          }
          continue;
        }
      }
      if (cp?.kind === 'observation') {
        const p = cp.payload as {logId?:unknown;certificate?:unknown} | null;
        const id = await evidenceDigest(cp), key = bytesToHex(operationIdDigest(raw));
        if (p?.logId !== state.logId || typeof p.certificate !== 'string') { refusedFacts.push({id,reason:'policy'}); continue; }
        const cas = await historyResolver();
        try {
          await verifyPublicObservation({ref:p.certificate,cas,fuelBudget:observationVerificationBudget(state.genesis.limits.maxFuel),
            maxMemoryBytes:state.genesis.limits.maxMemoryBytes,sandboxOptions:{wasmModule:quickJsWasm}});
          for (const hash of await cas.reachable([parseCasRef(p.certificate)])) {
            if (availableCas.has(hash) || t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', hash)) continue;
            const bytes = await cas.getRaw(hash,'public');
            if (bytes !== null) availableCas.set(hash,{hash,bytes});
          }
          assembly.facts.delete(key);
        } catch(error) {
          if (error instanceof OperationalTimeoutError || error instanceof UnsupportedReducerRuntimeError || (error instanceof Error && error.name === 'ReducerStuckError')) throw error;
          if (error instanceof MissingDependencyError) defer(key,id,raw,[error.hash]);
          else { assembly.facts.delete(key); refusedFacts.push({id,reason:'policy'}); }
          continue;
        }
      }
      if (evidence.length < MAX_EVIDENCE_PER_PUT) evidence.push(raw);
      else refusedFacts.push({ id: await httpSyncFactId('control', raw).catch(() => ''), reason: 'quota' });
      continue;
    }
    const verified = await verifySignedOperation(signed).catch(() => null);
    if (!verified) { refusedFacts.push({ id: bytesToHex(operationIdDigest(signed.coreBytes)), reason: 'signature' }); continue; }
    const opId = bytesToHex(verified.opId);
    if (verified.core.visibility !== 'public') { refusedFacts.push({ id: opId, reason: 'policy' }); continue; }
    const foreignTarget = bytesToHex(verified.core.logId) !== state.logId;
    let control = verified.core.updates.map(u => isControlTopic(u.topic));
    if (verified.core.historyInclusion !== undefined) {
      try {
        const resolved = await resolveHistoryInclusion(await historyResolver(), verified.core.historyInclusion, 'public');
        if (!resolved.leaves.length || resolved.leaves.some(leaf => leaf.core.visibility !== 'public')) throw new HttpError(400, 'history_partition_invalid');
        control = resolved.leaves.flatMap(leaf => leaf.core.updates.map(update => isControlTopic(update.topic)));
        assembly.facts.delete(opId);
      } catch (error) {
        if (error instanceof MissingDependencyError) {
          defer(opId, opId, raw, [error.hash]);
        } else {
          assembly.facts.delete(opId);
          refusedFacts.push({ id: opId, reason: error instanceof HttpError && error.status === 413 ? 'size' : 'policy' });
        }
        continue;
      }
    }
    if (control.length && control.every(Boolean)) {
      if (raw.byteLength > MAX_CONTROL_OP_BYTES) refusedFacts.push({ id: opId, reason: 'size' });
      else if (refusedOps.get(opId) === state.control.stateRoot) refusedFacts.push({ id: opId, reason: 'kernel' });
      else controlOps.push({ raw, opId });
    } else if (!control.some(Boolean) && publicAppOps(t, state, principal)) {
      // Following another source is an explicit destination write capability.
      // The host can verify signatures but cannot duplicate custom app policy.
      if (foreignTarget && principal !== null && !principalHasRole(t, state, principal, 'write')) {
        refusedFacts.push({ id: opId, reason: 'auth' }); continue;
      }
      // An op sorting before the closed frontier that the checkpoint does not include is excluded
      // by history admission on every peer: not stored (`closed`); its author's client re-stamps it.
      if (!foreignTarget && beforeClosedFrontier(state, opId, Number(verified.core.authorTimestampMs))) {
        refusedFacts.push({ id: opId, reason: 'closed' }); continue;
      }
      const authorHex = bytesToHex(verified.core.author);
      const authorTs = Number(verified.core.authorTimestampMs);
      // Writers by membership; anyone else only by a host pass the kernel accepts (canAct) and that
      // is still live on arrival. Ops following from another log are judged by their replicas;
      // ops already held are simply known.
      const authorized = foreignTarget || canWrite(state, authorHex) || t.db.one('SELECT 1 AS x FROM mailbox_ops WHERE op_id = ?', opId) !== null || (verified.core.attestation !== undefined
        && await canAct(t, { actor: authorHex, capability: 'writer', atMs: authorTs, attestation: verified.core.attestation })
        && await passArrivalAllowed(t, authorHex, verified.core.attestation.payload as Record<string, unknown>, passAccounts));
      if (!authorized) { refusedFacts.push({ id: opId, reason: 'auth' }); continue; }
      appOps.push({ opId, author: authorHex, authorTs, raw, logId: bytesToHex(verified.core.logId) });
    } else {
      // An atomic operation cannot be projected partly onto control state.
      // This is the same boundary as an ordinary mixed control/app operation.
      refusedFacts.push({ id: opId, reason: control.some(Boolean) || state.genesis.privateLog ? 'policy' : 'auth' });
    }
  }

  // Carry complete verified graphs into their classified persistent store.
  // Keep only a bounded, temporary partial graph while an inclusion is waiting.
  // Requested manifest nodes take priority over unrelated resource batches.
  // Otherwise an early full batch could repeatedly evict the very dependency
  // the next reply asks for, preventing a valid paged graph from completing.
  const orderedCas = [...availableCas.values()].sort((a, b) =>
    Number(resolution.cas?.requestedHashes.has(b.hash) ?? false) - Number(resolution.cas?.requestedHashes.has(a.hash) ?? false)
    || Number(incomingHashes.has(b.hash)) - Number(incomingHashes.has(a.hash)));
  const overflowCas = orderedCas.slice(CONTROL_CAS_LIMITS.nodes);
  casNodes = orderedCas.slice(0, CONTROL_CAS_LIMITS.nodes);
  assembly.nodes.clear();
  if (assembly.facts.size > 0) {
    let bytes = 0;
    for (const node of casNodes) {
      if (bytes + node.bytes.length > CONTROL_CAS_LIMITS.totalBytes) continue;
      assembly.nodes.set(node.hash, node); bytes += node.bytes.length;
    }
  }

  let accepted = 0, refused: string | undefined;
  // Nodes the control store did not keep may still be public-log application CAS.
  let leftoverCas: readonly CasNodeInput[] = casNodes;
  if (controlOps.length || evidence.length || casNodes.length) {
    try {
      const synced = await syncControlState(t, principal, { publicOps: controlOps.map(op => op.raw), casNodes, checkpoints: evidence });
      state = synced.state;
      if (synced.unverifiedEvidence.length) {
        refused = 'checkpoint_unverified';
        for (const id of synced.unverifiedEvidence) refusedFacts.push({ id, reason: 'auth' });
      }
      accepted += synced.addedOps + synced.addedCheckpoints;
      // New ops may fill a segment; new admission evidence may close a frontier.
      if (synced.addedOps > 0 || synced.addedCheckpoints > 0) scheduleHistoryArchive(t, state, { force: synced.addedCheckpoints > 0 });
      const stored = new Set(t.db.all<{ op_id: string }>('SELECT op_id FROM control_ops').map(r => r.op_id));
      // Remember refusals against the root they were judged at; any control change re-judges them.
      for (const { opId } of controlOps) {
        if (!stored.has(opId)) { refusedFacts.push({ id: opId, reason: 'kernel' }); refusedOps.set(opId, state.control.stateRoot); }
      }
      if (refusedOps.size > 1024) refusedOps.clear();
      const notKept = new Map(synced.refusedCas.map(r => [r.hash, r]));
      leftoverCas = casNodes.filter(node => notKept.get(node.hash)?.reason === 'unreferenced');
      for (const r of synced.refusedCas) if (r.reason !== 'unreferenced') refusedCas.push(r);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
      refused = error.code;
      const reason = error.status === 413 ? 'quota' : error.status === 403 ? 'auth' : 'policy';
      for (const { opId } of controlOps) refusedFacts.push({ id: opId, reason });
      for (const raw of evidence) refusedFacts.push({ id: await httpSyncFactId('control', raw).catch(() => ''), reason });
      leftoverCas = casNodes;
    }
  }
  if (!state.genesis.privateLog && publicAppOps(t, state, principal)) {
    const current = state;
    let addedPublicOps = 0;
    t.transaction(() => {
      const ops = storeMailboxOps(t, current, appOps, writer);
      addedPublicOps = ops.added.length;
      accepted += ops.added.length;
      refusedFacts.push(...ops.refused);
      const cas = storeMailboxCas(t, current, [...leftoverCas, ...overflowCas].filter(node => !t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', node.hash)), writer);
      for (const r of cas.refused) refusedCas.push({ hash: r.id, reason: r.reason === 'policy' ? 'unreferenced' : r.reason === 'quota' ? 'quota' : 'size' });
    });
    if (addedPublicOps > 0) scheduleHistoryArchive(t, current);
  } else {
    for (const op of appOps) refusedFacts.push({ id: op.opId, reason: 'auth' });
    for (const node of leftoverCas) refusedCas.push({ hash: node.hash, reason: 'unreferenced' });
    for (const node of overflowCas) refusedCas.push({ hash: node.hash, reason: 'quota' });
  }
  return result(accepted, refused ? { refused } : {});
}

/** The sync-v3 store one authenticated request reconciles against. */
export function createTendrilBlindSyncStore(t: Tendril, state: ControlState, principal: Principal): BlindSyncStore {
  let current = state;
  return {
    listIds: scope => listScopeIds(t, current, principal, scope),
    getFacts: (scope, ids) => readScopeFacts(t, current, principal, scope, ids),
    orderOwed: (scope, ids) => orderOwed(t, current, scope, ids),
    async putFacts(scope, items, casPush) {
      const result = await storeSyncFacts(t, scope, items.map(item => item.bytes), casPush, { principal, writer: mailboxWriter(t, principal) });
      current = result.state;
      // Every refusal is reported by id/hash with its reason code; a full quota may clear later.
      // Quota refusals are stable during a reconcile. A dependency refusal can resolve in
      // this same round after its selected history/CAS arrives, so it remains retryable.
      const retryable = (code: string) => (code === 'dependency' ? { retryable: true } : {});
      return {
        accepted: result.accepted,
        ...(result.refusedFacts.length ? { rejected: result.refusedFacts.map(r => ({ id: r.id, code: r.reason, ...retryable(r.reason) })) } : {}),
        ...(result.refusedCas.length ? { casRejected: result.refusedCas.map(r => ({ hash: r.hash, code: r.reason, ...retryable(r.reason) })) } : {}),
        meta: scopeMeta(t, current, scope, result.refused ? { refused: result.refused } : {}),
      };
    },
    async getCasNodes(_scope, hashes) { return readCasNodes(t, current, principal, hashes); },
    async getMeta(scope) { return scopeMeta(t, current, scope); },
  };
}
