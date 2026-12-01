/**
 * HistoryArchive: the host's three tiers of public-log history (docs/PROTOCOL.md "History archive").
 *
 * 1. Hot path: the latest snapshot (`app-snapshot.ts`), a coverage statement and the tail of
 *    recent ops, all in the page object. The host never forgets that a fact existed: an archived
 *    public op keeps its `mailbox_ops` row (id, author, uploader, seq) with zero bytes and the hash
 *    of the segment that holds it, so sync never re-offers it, per-author quotas stay exact and
 *    snapshot coverage, notarization and cold boot keep working.
 * 2. Cold path: older op bytes live in immutable content-addressed R2 segments
 *    (`t/<tid>/history/<sha256>`, `tendril-history-segment/v1`) listed in ONE manifest
 *    (`tendril-history-manifest/v1`: `{ revision, segments[], stateSnapshot, controlSnapshot,
 *    coverage }`). Public application ops are archived (their hot bytes dropped); public control
 *    ops are packed into delivery segments too (their bytes stay hot: the blind replay needs them),
 *    so a viewer receives control by segment instead of every control op on every change.
 *    Clients fetch segments and the snapshot by hash; the edge serves only what the current
 *    manifest lists. Sync-v3 lists archived ids but serves them as `unavailable` (settled), so no
 *    R2 read happens on the sync path.
 * 3. Closed frontier: not implemented yet. Archived bytes are kept on every page; only an agreed
 *    `$admission` frontier may later allow dropping bytes before it.
 *
 * Every segment change (archive, rewrite after a block, deletion) bumps the manifest revision,
 * which travels in sync-v3 meta (`historyRevision`) and in the history head.
 */
import { collectRetainedCas } from './retained-cas';
import { bytesToHex, decodeRecord, encodeRecord } from '@chronolog/authority';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import {
  controlStateBaseFromBundle, decodeCasNode, decodeDerivationNode, decodeSignedOperation, derivationInput, encryptedEnvelopeDigest, hashCasNode,
  operationIdDigest, parseCasRef, verifyClaim, type SignedClaim, type SnapshotBundleHeader,
} from '@chronolog/peer-session/kernel';
import { decodeHttpSyncPayload, encodeHttpSyncPayload, HTTP_SYNC_V3_MEDIA_TYPE } from '@chronolog/peer-session/mirror';
import type { Principal } from './access';
import { servedSnapshotCoveredEnvelopes, servedSnapshotCoveredOps, servedSnapshotMeta } from './app-snapshot';
import { controlSnapshotCoveredIds, controlSnapshotReferencedCas, servedControlSnapshotMeta } from './control-snapshot';
import { asBytes, blob, isHex32 } from './bytes';
import { readControlState, REPLAY_BASE_KEY, type ReplayBase } from './control-replay';
import { activeLogId, hasFinalizingPolicy, listControlCasRows, requirePrincipalRole, type ControlState } from './control-state';
import { hostRevision } from './discovery';
import { hostAttestationKey } from './host-attestation';
import { HttpError } from './http';
import { sha256Hex } from './ids';
import { etagMatches, immutableObject } from './immutable-cache';
import type { Tendril } from './tendril';

export const HISTORY_SEGMENT_FORMAT = 'tendril-history-segment/v1';
export const HISTORY_MANIFEST_FORMAT = 'tendril-history-manifest/v1';
/** Public application ops per archived segment. */
export const SEGMENT_OPS = 256;
/** Public control ops per control delivery segment. */
export const CONTROL_SEGMENT_OPS = 64;
/** Control ops per segment when a control snapshot's covered ops are archived. */
const COVERED_CONTROL_SEGMENT_OPS = 1024;
/** Segment size: fewer, larger immutable objects (one is built and streamed at a time). */
const MAX_SEGMENT_BYTES = 8 * 1024 * 1024;
/** The head's tail: at most this many ops / bytes; past it the head says `more` (read the rest by sync). */
const HEAD_MAX_OPS = 4096;
const HEAD_MAX_BYTES = 8 * 1024 * 1024;
/** Edge and browser lifetime of a segment or snapshot answer: short, because membership can change. */
export const HISTORY_OBJECT_MAX_AGE_S = 60;
/** The head's public lifetime: thousands of viewers coalesce onto one page-object read per window. */
const HEAD_MAX_AGE_S = 2;
/** Retry a failed background archive or rewrite this long after the failure (page alarm). */
const RETRY_MS = 30_000;
const REVISION_KEY = 'history_revision';
const RETRY_KEY = 'history_retry_at';

export type SegmentKind = 'ops' | 'control' | 'envelopes' | 'cas';

export interface HistorySegmentEntry {
  readonly hash: string;
  readonly kind: SegmentKind;
  /** First and last mailbox sequence an `ops` or `envelopes` segment holds (0 for `control`). */
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly count: number;
  readonly bytes: number;
  /**
   * Every fact it holds is covered by the manifest's snapshot (a `control` segment by
   * `controlSnapshot` on a private log or `stateSnapshot` on a public one, an `envelopes` segment by
   * `stateSnapshot`): a device that trusts that snapshot never fetches it.
   */
  readonly covered?: true;
}

/** A sealed snapshot's derivation claim: the sealer's signed `state` / `control` claim. */
export type SealClaim = SignedClaim<'state' | 'control'>;

/**
 * The seal claim of a bundle header, checked: null for an unproven cache (no derivation); throws
 * `invalid_snapshot` when the claim does not verify (`verifyClaim`, kind = the bundle scope), was
 * not signed by the sealer, or does not state the header's derivation.
 */
export function verifiedSealClaim(header: Pick<SnapshotBundleHeader, 'scope' | 'sealer' | 'derivation' | 'claim'>): SealClaim | null {
  const { claim, derivation } = header;
  if (claim === null && derivation === null) return null;
  if (claim === null || derivation === null || !verifyClaim(claim, header.scope) || claim.signer !== header.sealer ||
      claim.payload.drvRef !== derivation.drvRef || claim.payload.outputRef !== derivation.outputRef || claim.payload.runtime !== derivation.runtime) {
    throw new HttpError(400, 'invalid_snapshot', 'The snapshot\'s derivation claim does not verify');
  }
  return claim as SealClaim;
}

/**
 * A snapshot as a reference, shaped after Chronolog's derivation results: `drvRef` and `claim` are
 * the replay derivation the bundle header claims and the sealer's signed `state` / `control` claim
 * of it (both null for an unproven cache), `outputRef` names the sealed bundle by hash, and
 * `bundle` is what its blind header states.
 */
export interface HistorySnapshotRef {
  readonly drvRef: string | null;
  readonly outputRef: string;
  readonly claim: SealClaim | null;
  readonly bundle: {
    readonly sealer: string;
    readonly epoch: number;
    readonly stateRoot: string;
    readonly historyDigest: string;
    readonly opCount: number;
    readonly size: number;
  };
  /** Every public application op with `seq <= coversThroughSeq` is covered by this snapshot. */
  readonly coversThroughSeq: number;
}

export interface HistoryManifest {
  readonly format: typeof HISTORY_MANIFEST_FORMAT;
  readonly logId: string;
  readonly revision: string;
  /** Oldest first: control segments, then op segments by sequence. */
  readonly segments: readonly HistorySegmentEntry[];
  readonly stateSnapshot: HistorySnapshotRef | null;
  /** The served control bundle (private logs); its covered control ops may be archived. */
  readonly controlSnapshot: HistorySnapshotRef | null;
  /**
   * "Every fact up to here is covered": archived op count through `ops.throughSeq`, segmented
   * control ops, and history closing: the member-signed `closedThroughMs` and the ops behind it
   * whose bytes were evicted everywhere (`dropped`; their ids stay known). An object, so the
   * content-addressed `operations` / `history` refs of the replay derivation can join it.
   */
  readonly coverage: {
    readonly ops: { readonly throughSeq: number; readonly count: number; readonly dropped: number; readonly closedThroughMs: string | null } & ReplayRefs;
    readonly control: { readonly count: number } & ReplayRefs;
  };
}

/**
 * The content-addressed history a snapshot's replay derivation consumed (Chronolog derivations):
 * `operations` (the step's delta, `chronolog-history/v3`) and the cumulative `history`. They are
 * what the snapshot's drv inputs and "settled" mean for peers, next to the host-local
 * `throughSeq` / `count`. Null when the snapshot claims no derivation or the host does not hold
 * its drv node (peers push it to the control or mailbox CAS).
 */
export interface ReplayRefs {
  readonly operations: string | null;
  readonly history: string | null;
}

const NO_REFS: ReplayRefs = { operations: null, history: null };

export function replayRefs(t: Tendril, drvRef: string | null | undefined): ReplayRefs {
  if (!drvRef) return NO_REFS;
  try {
    const hash = parseCasRef(drvRef);
    const row = t.db.one<{ bytes: ArrayBuffer | Uint8Array }>('SELECT bytes FROM control_cas WHERE hash = ?', hash)
      ?? t.db.one<{ bytes: ArrayBuffer | Uint8Array }>('SELECT bytes FROM mailbox_cas WHERE hash = ?', hash);
    if (!row) return NO_REFS;
    const node = decodeDerivationNode(decodeCasNode(asBytes(row.bytes)).bytes);
    return { operations: derivationInput(node, 'operations') ?? null, history: derivationInput(node, 'history') ?? null };
  } catch {
    return NO_REFS;
  }
}

const segmentKey = (t: Tendril, hash: string): string => `t/${t.tid}/history/${hash}`;
const outputRef = (hash: string): string => `cas:sha256-${hash}`;

/** The manifest revision: segment changes and the served snapshots. */
export function historyRevision(t: Tendril, state: ControlState): string {
  return `${t.db.get<number>(REVISION_KEY, 0)}.${servedSnapshotMeta(t, state)?.hash.slice(0, 16) ?? '0'}.${servedControlSnapshotMeta(t, state)?.hash.slice(0, 16) ?? '0'}`;
}

/** The control ops a trusted snapshot covers: the control bundle's (private log) or the state bundle's (public log). */
function coveredControl(t: Tendril, state: ControlState): Promise<ReadonlySet<string> | null> {
  return state.genesis.privateLog ? controlSnapshotCoveredIds(t, state) : Promise.resolve(servedSnapshotCoveredOps(t, state));
}

function bumpRevision(t: Tendril): void {
  t.db.set(REVISION_KEY, t.db.get<number>(REVISION_KEY, 0) + 1);
}

/**
 * Note that rows were removed from `mailbox_ops` (a blocked author's purge): the segments that
 * held them are left out of the manifest at once and rewritten after commit. Call inside the
 * transaction that removed them.
 */
export function historyRowsRemoved(t: Tendril, state: ControlState): void {
  bumpRevision(t);
  t.afterCommit(() => scheduleHistoryArchive(t, state, { force: true }));
}

interface SegmentRow { hash: string; kind: SegmentKind; first_seq: number; last_seq: number; count: number; bytes: number }

/**
 * Segments whose recorded op count still equals the rows that point at them. A segment that lost
 * rows (a blocked author's purge) is stale: never listed or served, and rewritten by `archive`.
 */
function segmentRows(t: Tendril): { valid: SegmentRow[]; stale: SegmentRow[] } {
  const rows = t.db.all<SegmentRow & { held: number }>(
    `SELECT s.hash, s.kind, s.first_seq, s.last_seq, s.count, s.bytes,
       CASE s.kind WHEN 'ops' THEN (SELECT COUNT(*) FROM mailbox_ops m WHERE m.segment = s.hash)
         WHEN 'envelopes' THEN (SELECT COUNT(*) FROM mailbox_envelopes e WHERE e.segment = s.hash)
         WHEN 'cas' THEN (SELECT COUNT(*) FROM history_cas c WHERE c.segment = s.hash)
         ELSE (SELECT COUNT(*) FROM history_control c WHERE c.segment = s.hash) END AS held
     FROM history_segments s ORDER BY s.kind <> 'control', s.first_seq, s.created_at`);
  const valid: SegmentRow[] = [], stale: SegmentRow[] = [];
  for (const row of rows) (row.held === row.count ? valid : stale).push(row);
  return { valid, stale };
}

const manifests = new WeakMap<Tendril, { key: string; manifest: HistoryManifest; bytes: Uint8Array }>();

/** The current manifest (memoized per revision) and its CBOR encoding. */
export async function historyManifest(t: Tendril, state: ControlState): Promise<{ manifest: HistoryManifest; bytes: Uint8Array }> {
  const revision = historyRevision(t, state);
  const key = `${state.logId}:${revision}`;
  const cached = manifests.get(t);
  if (cached?.key === key) return cached;
  const { valid } = segmentRows(t);
  const coveredOps = await coveredControl(t, state);
  const controlMembers = new Map<string, string[]>();
  if (coveredOps) for (const row of t.db.all<{ op_id: string; segment: string }>('SELECT op_id, segment FROM history_control')) {
    const list = controlMembers.get(row.segment) ?? [];
    list.push(row.op_id);
    controlMembers.set(row.segment, list);
  }
  const coveredEnvelopes = state.genesis.privateLog ? servedSnapshotCoveredEnvelopes(t, state) : null;
  const envelopeMembers = new Map<string, string[]>();
  if (coveredEnvelopes) for (const row of t.db.all<{ digest: string; segment: string }>('SELECT digest, segment FROM mailbox_envelopes WHERE segment IS NOT NULL')) {
    const list = envelopeMembers.get(row.segment) ?? [];
    list.push(row.digest);
    envelopeMembers.set(row.segment, list);
  }
  const covered = (row: SegmentRow): boolean =>
    row.kind === 'control' ? coveredOps !== null && (controlMembers.get(row.hash) ?? []).every(id => coveredOps.has(id))
      : row.kind === 'envelopes' ? coveredEnvelopes !== null && (envelopeMembers.get(row.hash) ?? []).every(id => coveredEnvelopes.has(id))
        : false;
  const segments: HistorySegmentEntry[] = valid.map(row => ({
    hash: row.hash, kind: row.kind, firstSeq: row.first_seq, lastSeq: row.last_seq, count: row.count, bytes: row.bytes,
    ...(covered(row) ? { covered: true as const } : {}),
  }));
  const opsSegments = segments.filter(s => s.kind === 'ops');
  const snap = servedSnapshotMeta(t, state);
  let stateSnapshot: HistorySnapshotRef | null = null;
  if (snap) {
    const covered = servedSnapshotCoveredOps(t, state) ?? new Set<string>();
    let coversThroughSeq = 0;
    for (const row of t.db.all<{ seq: number; op_id: string }>('SELECT seq, op_id FROM mailbox_ops ORDER BY seq')) {
      if (!covered.has(row.op_id)) break;
      coversThroughSeq = row.seq;
    }
    stateSnapshot = {
      drvRef: snap.claim?.payload.drvRef ?? null,
      outputRef: outputRef(snap.hash),
      claim: snap.claim ?? null,
      bundle: { sealer: snap.sealer, epoch: snap.epoch, stateRoot: snap.stateRoot, historyDigest: snap.historyDigest, opCount: snap.opCount, size: snap.size },
      coversThroughSeq,
    };
  }
  const control = servedControlSnapshotMeta(t, state);
  const controlSnapshot: HistorySnapshotRef | null = control ? {
    drvRef: control.claim?.payload.drvRef ?? null,
    outputRef: outputRef(control.hash),
    claim: control.claim ?? null,
    bundle: { sealer: control.sealer, epoch: -1, stateRoot: control.stateRoot, historyDigest: control.historyDigest, opCount: control.opCount, size: control.size },
    coversThroughSeq: 0,
  } : null;
  const manifest: HistoryManifest = {
    format: HISTORY_MANIFEST_FORMAT,
    logId: state.logId,
    revision,
    segments,
    stateSnapshot,
    controlSnapshot,
    coverage: {
      ops: {
        throughSeq: opsSegments.reduce((max, s) => Math.max(max, s.lastSeq), 0),
        count: opsSegments.reduce((sum, s) => sum + s.count, 0),
        dropped: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops WHERE spill = -1')?.n ?? 0,
        closedThroughMs: closedFrontier(t, state)?.toString() ?? null,
        ...replayRefs(t, stateSnapshot?.drvRef),
      },
      control: { count: segments.filter(s => s.kind === 'control').reduce((sum, s) => sum + s.count, 0), ...replayRefs(t, controlSnapshot?.drvRef) },
    },
  };
  const entry = { key, manifest, bytes: encodeRecord(manifest) };
  manifests.set(t, entry);
  return entry;
}

/** Whether `hash` names a segment (or, with `snapshot`, the snapshot) the current manifest lists. */
export function manifestLists(manifest: Pick<HistoryManifest, 'segments' | 'stateSnapshot'>, hash: string, kind: 'segment' | 'snapshot'): boolean {
  return kind === 'snapshot'
    ? manifest.stateSnapshot?.outputRef === outputRef(hash)
    : manifest.segments.some(segment => segment.hash === hash);
}

// ---------------------------------------------------------------------------------------------
// Segments

interface SegmentRecord {
  readonly format: string;
  readonly logId: string;
  readonly kind: SegmentKind;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly ops: readonly Uint8Array[];
}

function encodeSegment(logId: string, kind: SegmentKind, firstSeq: number, lastSeq: number, ops: readonly Uint8Array[]): Uint8Array {
  return encodeRecord({ format: HISTORY_SEGMENT_FORMAT, logId, kind, firstSeq, lastSeq, ops: [...ops] });
}

/** Read and verify one stored segment: bytes match the hash, and the record matches its entry. */
async function readSegment(t: Tendril, logId: string, entry: SegmentRow): Promise<SegmentRecord> {
  const object = await t.env.FILES?.get(segmentKey(t, entry.hash));
  if (!object || object.size !== entry.bytes) throw new HttpError(503, 'history_segment_unavailable');
  const raw = new Uint8Array(await object.arrayBuffer());
  if (await sha256Hex(raw) !== entry.hash) throw new HttpError(503, 'history_segment_invalid');
  const decoded = decodeRecord<SegmentRecord>(raw);
  if (decoded.format !== HISTORY_SEGMENT_FORMAT || decoded.logId !== logId || decoded.kind !== entry.kind ||
      decoded.firstSeq !== entry.first_seq || decoded.lastSeq !== entry.last_seq || !Array.isArray(decoded.ops) || decoded.ops.length !== entry.count) {
    throw new HttpError(503, 'history_segment_invalid');
  }
  return decoded;
}

const opIdOf = (bytes: Uint8Array): string => bytesToHex(operationIdDigest(decodeSignedOperation(bytes).coreBytes));
/** A segment item's id: the op id, an envelope's digest (the host never opens it), or a CAS node's hash. */
const factIdOf = (kind: SegmentKind, bytes: Uint8Array): string =>
  kind === 'envelopes' ? bytesToHex(encryptedEnvelopeDigest(bytes)) : kind === 'cas' ? hashCasNode(bytes) : opIdOf(bytes);

class RowsChanged extends Error {}

/**
 * Put one segment in R2, then record it in a transaction that first re-checks every row it
 * packs (`check` throws `RowsChanged` if one was evicted, purged or archived meanwhile). A
 * changed row aborts the record and deletes the object unless another record already names it.
 */
async function storeSegment(t: Tendril, bytes: Uint8Array, record: (hash: string) => void): Promise<string | null> {
  const hash = await sha256Hex(bytes);
  await t.env.FILES!.put(segmentKey(t, hash), bytes, { httpMetadata: { contentType: 'application/octet-stream' } });
  try {
    t.transaction(() => {
      record(hash);
      bumpRevision(t);
    });
    return hash;
  } catch (error) {
    if (!(error instanceof RowsChanged)) throw error;
    if (!t.db.one('SELECT 1 AS x FROM history_segments WHERE hash = ?', hash)) await t.env.FILES!.delete(segmentKey(t, hash)).catch(() => {});
    return null;
  }
}

/** Archive the oldest live public ops into one segment; the number archived (0: not enough, or rows changed). */
async function archiveOps(t: Tendril, logId: string, segmentOps: number): Promise<number> {
  // Spilled (evicted) rows first: they wait in the page object outside the quota.
  const candidates = t.db.all<{ seq: number; op_id: string; raw: ArrayBuffer | Uint8Array; spill: number }>(
    'SELECT seq, op_id, raw, spill FROM mailbox_ops WHERE segment IS NULL AND LENGTH(raw) > 0 ORDER BY spill DESC, seq LIMIT ?', segmentOps);
  if (candidates.length < segmentOps && !candidates.some(row => row.spill)) return 0;
  candidates.sort((a, b) => a.seq - b.seq);
  let size = 0;
  const rows = candidates.filter(row => (size += row.raw.byteLength) <= MAX_SEGMENT_BYTES || row === candidates[0]);
  if (!rows.length) return 0;
  const firstSeq = rows[0]!.seq, lastSeq = rows.at(-1)!.seq;
  const bytes = encodeSegment(logId, 'ops', firstSeq, lastSeq, rows.map(row => asBytes(row.raw)));
  const hash = await storeSegment(t, bytes, hash => {
    // A8: a row evicted, purged or archived during the put must not enter the segment.
    for (const row of rows) {
      const now = t.db.one<{ op_id: string; size: number; segment: string | null }>('SELECT op_id, LENGTH(raw) AS size, segment FROM mailbox_ops WHERE seq = ?', row.seq);
      if (!now || now.op_id !== row.op_id || now.size !== row.raw.byteLength || now.segment !== null) throw new RowsChanged();
    }
    t.db.run('INSERT OR IGNORE INTO history_segments(hash, kind, first_seq, last_seq, count, bytes, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
      hash, 'ops', firstSeq, lastSeq, rows.length, bytes.byteLength, t.now());
    // The row stays as the fact's identity (sync never re-offers it; quotas count it as not live).
    for (const row of rows) t.db.run("UPDATE mailbox_ops SET raw = X'', spill = 0, segment = ? WHERE seq = ?", hash, row.seq);
  });
  return hash ? rows.length : 0;
}

/**
 * Archive spilled envelopes (evicted for space, or covered by a stored checkpoint) into one
 * ciphertext segment: the host stores the opaque bytes it already held, never opens them.
 */
async function archiveEnvelopes(t: Tendril, logId: string, segmentOps: number): Promise<number> {
  const candidates = t.db.all<{ seq: number; digest: string; raw: ArrayBuffer | Uint8Array }>(
    'SELECT seq, digest, raw FROM mailbox_envelopes WHERE segment IS NULL AND spill = 1 AND LENGTH(raw) > 0 ORDER BY seq LIMIT ?', segmentOps);
  if (!candidates.length) return 0;
  let size = 0;
  const rows = candidates.filter(row => (size += row.raw.byteLength) <= MAX_SEGMENT_BYTES || row === candidates[0]);
  const firstSeq = rows[0]!.seq, lastSeq = rows.at(-1)!.seq;
  const bytes = encodeSegment(logId, 'envelopes', firstSeq, lastSeq, rows.map(row => asBytes(row.raw)));
  const hash = await storeSegment(t, bytes, hash => {
    for (const row of rows) {
      const now = t.db.one<{ digest: string; size: number; segment: string | null; spill: number }>(
        'SELECT digest, LENGTH(raw) AS size, segment, spill FROM mailbox_envelopes WHERE seq = ?', row.seq);
      if (!now || now.digest !== row.digest || now.size !== row.raw.byteLength || now.segment !== null || !now.spill) throw new RowsChanged();
    }
    t.db.run('INSERT OR IGNORE INTO history_segments(hash, kind, first_seq, last_seq, count, bytes, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
      hash, 'envelopes', firstSeq, lastSeq, rows.length, bytes.byteLength, t.now());
    for (const row of rows) t.db.run("UPDATE mailbox_envelopes SET raw = X'', spill = 0, segment = ? WHERE seq = ?", hash, row.seq);
  });
  return hash ? rows.length : 0;
}

/** Pack the oldest unsegmented control ops into one delivery segment (their hot bytes stay). */
async function archiveControl(t: Tendril, logId: string, segmentOps: number): Promise<number> {
  const rows = t.db.all<{ op_id: string; raw: ArrayBuffer | Uint8Array }>(
    `SELECT o.op_id, o.raw FROM control_ops o LEFT JOIN history_control h ON h.op_id = o.op_id
     WHERE h.op_id IS NULL ORDER BY o.author_ts, o.author, o.op_id LIMIT ?`, segmentOps);
  if (rows.length < segmentOps) return 0;
  const bytes = encodeSegment(logId, 'control', 0, 0, rows.map(row => asBytes(row.raw)));
  const hash = await storeSegment(t, bytes, hash => {
    for (const row of rows) {
      if (!t.db.one('SELECT 1 AS x FROM control_ops WHERE op_id = ?', row.op_id) || t.db.one('SELECT 1 AS x FROM history_control WHERE op_id = ?', row.op_id)) throw new RowsChanged();
    }
    t.db.run('INSERT OR IGNORE INTO history_segments(hash, kind, first_seq, last_seq, count, bytes, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
      hash, 'control', 0, 0, rows.length, bytes.byteLength, t.now());
    for (const row of rows) t.db.run('INSERT INTO history_control(op_id, segment) VALUES(?, ?)', row.op_id, hash);
  });
  return hash ? rows.length : 0;
}

/**
 * A4: rewrite a segment that lost rows (a blocked author's purge) under a new hash holding only
 * the ops still listed, then delete the old object. A segment left with no ops is just removed.
 */
async function rewriteSegment(t: Tendril, logId: string, stale: SegmentRow): Promise<void> {
  const members = () => stale.kind === 'ops'
    ? t.db.all<{ op_id: string }>('SELECT op_id FROM mailbox_ops WHERE segment = ?', stale.hash)
    : stale.kind === 'envelopes'
      ? t.db.all<{ op_id: string }>('SELECT digest AS op_id FROM mailbox_envelopes WHERE segment = ?', stale.hash)
      : stale.kind === 'cas'
        ? t.db.all<{ op_id: string }>('SELECT hash AS op_id FROM history_cas WHERE segment = ?', stale.hash)
        : t.db.all<{ op_id: string }>('SELECT op_id FROM history_control WHERE segment = ?', stale.hash);
  const keep = new Set(members().map(row => row.op_id));
  const drop = () => {
    t.db.run('DELETE FROM history_segments WHERE hash = ?', stale.hash);
    bumpRevision(t);
  };
  if (keep.size === 0) {
    t.transaction(drop);
  } else {
    const old = await readSegment(t, logId, stale);
    const ops = old.ops.filter(bytes => keep.has(factIdOf(stale.kind, bytes)));
    const seqs = stale.kind === 'control' || stale.kind === 'cas' ? { lo: 0, hi: 0 }
      : t.db.one<{ lo: number; hi: number }>(`SELECT MIN(seq) AS lo, MAX(seq) AS hi FROM ${stale.kind === 'ops' ? 'mailbox_ops' : 'mailbox_envelopes'} WHERE segment = ?`, stale.hash)!;
    const bytes = encodeSegment(logId, stale.kind, seqs.lo, seqs.hi, ops);
    const hash = await storeSegment(t, bytes, hash => {
      const now = members();
      if (now.length !== ops.length || now.some(row => !keep.has(row.op_id))) throw new RowsChanged();
      t.db.run('INSERT OR IGNORE INTO history_segments(hash, kind, first_seq, last_seq, count, bytes, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
        hash, stale.kind, seqs.lo, seqs.hi, ops.length, bytes.byteLength, t.now());
      t.db.run(`UPDATE ${stale.kind === 'ops' ? 'mailbox_ops' : stale.kind === 'envelopes' ? 'mailbox_envelopes' : stale.kind === 'cas' ? 'history_cas' : 'history_control'} SET segment = ? WHERE segment = ?`, hash, stale.hash);
      t.db.run('DELETE FROM history_segments WHERE hash = ?', stale.hash);
    });
    if (!hash) return;
  }
  await t.env.FILES!.delete(segmentKey(t, stale.hash)).catch(() => {});
}

/**
 * The control tier: move the bytes of the control ops a trusted snapshot covers (the served control
 * bundle, private logs) out of the page object. Covered ops no segment holds yet are packed first;
 * then, in one transaction that re-checks each segment, their rows keep id, author and time (quota
 * counts, sync id sets, coverage checks) and lose their bytes. Complete-history readers load them
 * back from the segments (`loadControlOpRows`), so a late earlier op is still folded in author-time
 * order: the host never pins a frontier. Returns the ops whose bytes left.
 */
async function archiveCoveredControl(t: Tendril, state: ControlState): Promise<number> {
  if (!state.genesis.privateLog) return 0;
  const covered = await coveredControl(t, state);
  if (!covered?.size) return 0;
  const pending = () => t.db.all<{ op_id: string; raw: ArrayBuffer | Uint8Array }>(
    `SELECT o.op_id, o.raw FROM control_ops o LEFT JOIN history_control h ON h.op_id = o.op_id
     WHERE h.op_id IS NULL AND LENGTH(o.raw) > 0 ORDER BY o.author_ts, o.author, o.op_id`).filter(row => covered.has(row.op_id));
  for (let batch = 0, rows = pending(); rows.length && batch < 64; batch++, rows = pending()) {
    let size = 0;
    const take = rows.slice(0, COVERED_CONTROL_SEGMENT_OPS).filter((row, index) => (size += row.raw.byteLength) <= MAX_SEGMENT_BYTES || index === 0);
    const bytes = encodeSegment(state.logId, 'control', 0, 0, take.map(row => asBytes(row.raw)));
    const hash = await storeSegment(t, bytes, hash => {
      for (const row of take) {
        if (!t.db.one('SELECT 1 AS x FROM control_ops WHERE op_id = ?', row.op_id) || t.db.one('SELECT 1 AS x FROM history_control WHERE op_id = ?', row.op_id)) throw new RowsChanged();
      }
      t.db.run('INSERT OR IGNORE INTO history_segments(hash, kind, first_seq, last_seq, count, bytes, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
        hash, 'control', 0, 0, take.length, bytes.byteLength, t.now());
      for (const row of take) t.db.run('INSERT INTO history_control(op_id, segment) VALUES(?, ?)', row.op_id, hash);
    });
    if (!hash) break;
  }
  const segmented = t.db.all<{ op_id: string }>(
    `SELECT o.op_id FROM control_ops o JOIN history_control h ON h.op_id = o.op_id JOIN history_segments s ON s.hash = h.segment
     WHERE LENGTH(o.raw) > 0`).map(row => row.op_id).filter(id => covered.has(id));
  if (!segmented.length) return 0;
  t.transaction(() => {
    for (const id of segmented) t.db.run("UPDATE control_ops SET raw = X'' WHERE op_id = ?", id);
    bumpRevision(t);
  });
  return segmented.length;
}

/**
 * The cold CAS tier: hot control CAS nodes the verified control state no longer references (its
 * referenced set plus the served control bundle's execution graph; from a replay base, that is the
 * base state plus the ops after it) move into immutable `cas` segments, then leave the page object.
 * Typical: lockbox sets the key chain pruned. They stay durable: a full replay from genesis needs
 * them again (the groups reducer reads a lockbox set when it replays the rotation that wrote it),
 * and `loadControlCasRows` brings them back. The hot quota counts only what stays hot.
 */
async function archiveControlCas(t: Tendril, state: ControlState): Promise<number> {
  const hot = new Map(listControlCasRows(t).map(row => [row.hash, row.bytes]));
  const referenced = new Set([...state.control.referencedCasHashes, ...await controlSnapshotReferencedCas(t, state, hot)]);
  const cold = [...hot].filter(([hash]) => !referenced.has(hash) && !t.db.one('SELECT 1 AS x FROM history_cas WHERE hash = ?', hash));
  let archived = 0;
  for (let at = 0; at < cold.length;) {
    let size = 0;
    const take: Array<[string, Uint8Array]> = [];
    for (; at < cold.length && (take.length === 0 || size + cold[at][1].byteLength <= MAX_SEGMENT_BYTES); at++) { take.push(cold[at]); size += cold[at][1].byteLength; }
    const bytes = encodeSegment(state.logId, 'cas', 0, 0, take.map(([, node]) => node));
    const hash = await storeSegment(t, bytes, hash => {
      for (const [node] of take) if (t.db.one('SELECT 1 AS x FROM history_cas WHERE hash = ?', node)) throw new RowsChanged();
      t.db.run('INSERT OR IGNORE INTO history_segments(hash, kind, first_seq, last_seq, count, bytes, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
        hash, 'cas', 0, 0, take.length, bytes.byteLength, t.now());
      for (const [node] of take) {
        t.db.run('INSERT INTO history_cas(hash, segment) VALUES(?, ?)', node, hash);
        t.db.run('DELETE FROM control_cas WHERE hash = ?', node);
      }
      bumpRevision(t);
    });
    if (!hash) break;
    archived += take.length;
  }
  return archived;
}

/**
 * Keep the kept replica's replay base equal to the served control bundle (private logs): the
 * bundle the log's snapshot policy lets this host serve is an accepted control state, so the
 * replica starts from it (`BlindHostControlOptions.base`) and needs neither the ops it covers nor
 * their CAS. The base's own nodes stay hot (the replica's state roots them). Returns whether the
 * base changed (the replica rebuilds on the next read).
 */
async function refreshReplayBase(t: Tendril, state: ControlState): Promise<boolean> {
  const current = t.db.get<ReplayBase | null>(REPLAY_BASE_KEY, null);
  const meta = state.genesis.privateLog ? servedControlSnapshotMeta(t, state) : null;
  if (!meta) {
    if (!current) return false;
    t.db.del(REPLAY_BASE_KEY);
    return true;
  }
  if (current?.bundle === meta.hash || !t.env.FILES) return false;
  const object = await immutableObject(t.env, `t/${t.tid}/control-snapshots/${meta.hash}`, { sha256: meta.hash, expectedBytes: meta.size, context: t.ctx });
  if (!object) return false;
  const base = await controlStateBaseFromBundle({
    genesis: state.genesis, bundle: new Uint8Array(await object.arrayBuffer()), publicCasNodes: await loadControlCasRows(t), wasmModule: quickJsWasm,
  });
  t.transaction(() => {
    for (const node of base.nodes) t.db.run('INSERT OR IGNORE INTO control_cas(hash, bytes) VALUES(?, ?)', node.hash, blob(node.bytes));
    t.db.set(REPLAY_BASE_KEY, { bundle: meta.hash, ref: base.ref } satisfies ReplayBase);
  });
  return true;
}

/** Decoded cold CAS segments by hash (immutable: kept for the isolate). */
const casSegmentCache = new WeakMap<Tendril, Map<string, Map<string, Uint8Array>>>();

async function readCasSegment(t: Tendril, hash: string): Promise<Map<string, Uint8Array>> {
  const cache = casSegmentCache.get(t) ?? new Map<string, Map<string, Uint8Array>>();
  casSegmentCache.set(t, cache);
  const held = cache.get(hash);
  if (held) return held;
  const entry = t.db.one<SegmentRow>('SELECT hash, kind, first_seq, last_seq, count, bytes FROM history_segments WHERE hash = ?', hash);
  if (!entry) throw new HttpError(503, 'history_segment_unavailable');
  const record = await readSegment(t, activeLogId(t), entry);
  const nodes = new Map(record.ops.map(bytes => [hashCasNode(bytes), bytes]));
  cache.set(hash, nodes);
  return nodes;
}

export async function loadArchivedControlCas(t: Tendril, hash: string): Promise<Uint8Array | null> {
  const row = t.db.one<{ segment: string }>('SELECT segment FROM history_cas WHERE hash = ?', hash);
  if (!row) return null;
  const bytes = (await readCasSegment(t, row.segment)).get(hash);
  if (!bytes) throw new HttpError(503, 'history_segment_invalid', 'A CAS segment does not hold a node it is listed for');
  return bytes;
}


/**
 * Every control CAS node the page holds: hot rows plus the cold tier (each `cas` segment read once
 * per isolate and hash-verified). For replays from genesis (`replayStoredControl`, a kept replica
 * without a base, hosted MCP); a replica on a base needs only the hot rows.
 */
export async function loadControlCasRows(t: Tendril): Promise<Array<{ hash: string; bytes: Uint8Array }>> {
  const rows = listControlCasRows(t);
  const coldRows = t.db.all<{ hash: string; segment: string }>('SELECT hash, segment FROM history_cas');
  if (!coldRows.length) return rows;
  const hot = new Set(rows.map(row => row.hash));
  const needed = new Set(coldRows.filter(row => !hot.has(row.hash)).map(row => row.segment));
  const segments = new Map(await Promise.all([...needed].map(async hash => [hash, await readCasSegment(t, hash)] as const)));
  const out = [...rows];
  for (const row of coldRows) {
    if (hot.has(row.hash)) continue;
    const bytes = segments.get(row.segment)?.get(row.hash);
    if (!bytes) throw new HttpError(503, 'history_segment_invalid', 'A CAS segment does not hold a node it is listed for');
    out.push({ hash: row.hash, bytes });
  }
  return out;
}

/** Decoded control segments by hash (immutable: kept for the isolate). */
const controlSegmentCache = new WeakMap<Tendril, Map<string, Map<string, Uint8Array>>>();

/**
 * Every stored control op, in author-time order: hot bytes from the page object, archived bytes
 * from their control segments (each read once per isolate and verified). The complete control
 * history for replays, notarization, hosted MCP and a cold boot without a trusted control bundle.
 */
export async function loadControlOpRows(t: Tendril, afterMs?: number): Promise<Array<{ op_id: string; author: string; author_ts: number; raw: Uint8Array }>> {
  const rows = t.db.all<{ op_id: string; author: string; author_ts: number; raw: ArrayBuffer | Uint8Array; segment: string | null }>(
    `SELECT o.op_id, o.author, o.author_ts, o.raw, h.segment FROM control_ops o LEFT JOIN history_control h ON h.op_id = o.op_id
     ${afterMs === undefined ? '' : 'WHERE o.author_ts > ?'} ORDER BY o.author_ts, o.author, o.op_id`,
    ...(afterMs === undefined ? [] : [afterMs]));
  const needed = new Set(rows.filter(row => row.raw.byteLength === 0).map(row => row.segment));
  if (needed.has(null)) throw new HttpError(500, 'control_store_corrupt', 'An archived control op has no segment');
  const cache = controlSegmentCache.get(t) ?? new Map<string, Map<string, Uint8Array>>();
  controlSegmentCache.set(t, cache);
  const logId = needed.size ? activeLogId(t) : '';
  await Promise.all([...needed].filter(hash => !cache.has(hash!)).map(async hash => {
    const entry = t.db.one<SegmentRow>('SELECT hash, kind, first_seq, last_seq, count, bytes FROM history_segments WHERE hash = ?', hash);
    if (!entry) throw new HttpError(503, 'history_segment_unavailable');
    const record = await readSegment(t, logId, entry);
    cache.set(hash!, new Map(record.ops.map(raw => [opIdOf(raw), raw])));
  }));
  return rows.map(row => {
    const raw = row.raw.byteLength ? asBytes(row.raw) : cache.get(row.segment!)?.get(row.op_id);
    if (!raw) throw new HttpError(503, 'history_segment_invalid', 'A control segment does not hold an op it is listed for');
    return { op_id: row.op_id, author: row.author, author_ts: row.author_ts, raw };
  });
}

/**
 * The closed frontier history closing may act on: `closedThroughMs` of history admission evidence
 * this host holds and its blind replay verified, under a finalizing `$admission.schedule` whose
 * policy at that frontier names a member signer. A frontier the host itself signs (the optional
 * host notary) never evicts anything: the host never chooses what history to forget.
 */
function closedFrontier(t: Tendril, state: ControlState): bigint | null {
  if (!hasFinalizingPolicy(state)) return null;
  const closed = state.control.admission.closedThroughMs ?? null;
  if (closed === null) return null;
  const entry = state.control.admissionSchedule.filter(item => BigInt(item.effectiveAfterMs) <= closed).at(-1);
  const hostKey = hostAttestationKey(t.env);
  if (!entry || (hostKey !== null && JSON.stringify(entry.policy ?? null).includes(hostKey))) return null;
  return closed;
}

/** Page policy for history closing (`$admission.historyClosing`): whether member ops are evicted too. */
function evictsMembers(state: ControlState): boolean {
  const policy = (state.control.topics.$admission as { readonly historyClosing?: { readonly evictMembers?: unknown } } | null)?.historyClosing;
  return policy?.evictMembers === true;
}

/**
 * History closing: behind the agreed closed frontier, anonymous public ops (uploaded through the
 * anonymous pool) lose their bytes everywhere the host keeps them: hot or spilled rows are emptied,
 * and each segment holding one is rewritten without it (its old object deleted). Member ops stay
 * archived unless page policy (`historyClosing.evictMembers`) evicts them too. Every row keeps its
 * id (`spill = -1`: closed), so sync settles it and quotas, coverage and notarization keep working;
 * devices boot from the checkpoint the evidence carries, and every peer refuses an op sorting
 * before the frontier that the checkpoint does not include. Control and envelope history is never
 * closed here (the blind replay reads control; the host cannot date ciphertext).
 */
function closeHistory(t: Tendril, state: ControlState): number {
  const closed = closedFrontier(t, state);
  if (closed === null || state.genesis.privateLog) return 0;
  const who = evictsMembers(state) ? '1' : "uploader >= 'public-author:' AND uploader < 'public-author;'";
  let closedRows = 0;
  t.transaction(() => {
    const rows = t.db.all<{ seq: number }>(
      `SELECT seq FROM mailbox_ops WHERE spill <> -1 AND author_ts <= ? AND log_id = ? AND ${who}`, Number(closed), state.logId);
    for (const row of rows) t.db.run("UPDATE mailbox_ops SET raw = X'', segment = NULL, spill = -1 WHERE seq = ?", row.seq);
    closedRows = rows.length;
    if (closedRows) bumpRevision(t);
  });
  return closedRows;
}

/** Whether public history was closed behind a frontier (some ops' bytes are gone everywhere). */
export function historyClosed(t: Tendril): boolean {
  return t.db.one('SELECT 1 AS x FROM mailbox_ops WHERE spill = -1 LIMIT 1') !== null;
}

/**
 * Whether an incoming public op sorts before the closed frontier without being in the checkpoint:
 * Chronolog's history admission excludes it on every peer, so the host refuses to store it (its
 * author's client re-stamps it after the frontier).
 */
export function beforeClosedFrontier(state: ControlState, opId: string, authorTimestampMs: number): boolean {
  const closed = state.control.admission.closedThroughMs;
  return closed !== null && closed !== undefined && BigInt(authorTimestampMs) <= closed && !state.control.admission.includedOpIds.has(opId);
}

const running = new WeakMap<Tendril, Promise<number>>();

/**
 * One archive pass (serialized per page): rewrite stale segments, then archive full batches of
 * public ops and control ops. Public logs with R2 only. Returns the ops newly segmented.
 */
export function archiveHistory(t: Tendril, state: ControlState, options: { readonly segmentOps?: number; readonly controlSegmentOps?: number } = {}): Promise<number> {
  if (!t.env.FILES) return Promise.resolve(0);
  const pending = running.get(t);
  if (pending) return pending.then(() => archiveHistory(t, state, options));
  const segmentOps = Math.max(1, Math.trunc(options.segmentOps ?? SEGMENT_OPS));
  const controlOps = Math.max(1, Math.trunc(options.controlSegmentOps ?? CONTROL_SEGMENT_OPS));
  const run = (async () => {
    // Close first: segments that lose closed ops are then rewritten without them.
    closeHistory(t, state);
    for (const stale of segmentRows(t).stale) await rewriteSegment(t, state.logId, stale);
    let total = 0;
    for (let batch = 0; batch < 16 && !state.genesis.privateLog; batch++) {
      const archived = await archiveOps(t, state.logId, segmentOps);
      if (!archived) break;
      total += archived;
    }
    for (let batch = 0; batch < 16; batch++) {
      const packed = await archiveControl(t, state.logId, controlOps);
      if (!packed) break;
      total += packed;
    }
    for (let batch = 0; batch < 64 && state.genesis.privateLog; batch++) {
      const archived = await archiveEnvelopes(t, state.logId, segmentOps);
      if (!archived) break;
      total += archived;
    }
    total += await archiveCoveredControl(t, state);
    // A served control bundle becomes the kept replica's replay base; the state it then reports
    // roots only the base plus later ops, so CAS that only covered ops named can go cold.
    const current = await refreshReplayBase(t, state) ? (await readControlState(t)) ?? state : state;
    total += await archiveControlCas(t, current);
    if (t.db.get<number | null>(RETRY_KEY, null) !== null) t.db.del(RETRY_KEY);
    return total;
  })().catch(error => {
    // Retried from the page alarm (`historyDeadline`).
    t.db.set(RETRY_KEY, t.now() + RETRY_MS);
    t.scheduleAlarm();
    throw error;
  }).finally(() => { running.delete(t); });
  running.set(t, run);
  return run;
}

/** Start an archive pass in the background when a batch is due (or `force`, after a purge). */
export function scheduleHistoryArchive(t: Tendril, state: ControlState, { force = false } = {}): void {
  // A `$publications` `retain` may have released opaque nodes (no-op when the retained roots are unchanged).
  if (t.env.FILES) t.ctx.waitUntil(collectRetainedCas(t, state).catch(error => { console.error('Retained CAS collection failed', error); }));
  if (!t.env.FILES || running.has(t)) return;
  if (!force) {
    const live = state.genesis.privateLog ? 0 : t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops WHERE segment IS NULL AND LENGTH(raw) > 0')?.n ?? 0;
    const spilled = t.db.one('SELECT 1 AS x FROM mailbox_envelopes WHERE spill = 1 LIMIT 1') ?? t.db.one('SELECT 1 AS x FROM mailbox_ops WHERE spill = 1 LIMIT 1');
    if (spilled) { t.ctx.waitUntil(archiveHistory(t, state).catch(error => { console.error('History archive pass failed', error); })); return; }
    const control = t.db.one<{ n: number }>('SELECT (SELECT COUNT(*) FROM control_ops) - (SELECT COUNT(*) FROM history_control) AS n')?.n ?? 0;
    if (live < SEGMENT_OPS && control < CONTROL_SEGMENT_OPS) return;
  }
  t.ctx.waitUntil(archiveHistory(t, state).catch(error => { console.error('History archive pass failed', error); }));
}

/** When the page alarm should retry archive work that failed, or null. */
export function historyDeadline(t: Tendril): number | null {
  return t.db.get<number | null>(RETRY_KEY, null);
}

/** Page alarm: retry a failed archive or rewrite once due. */
export async function historyMaintenance(t: Tendril): Promise<void> {
  const due = historyDeadline(t);
  if (due === null || due > t.now()) return;
  const state = await readControlState(t);
  if (!state) { t.db.del(RETRY_KEY); return; }
  await archiveHistory(t, state).catch(error => { console.error('History archive retry failed', error); });
}

// ---------------------------------------------------------------------------------------------
// Full public history, one segment at a time (A6)

export interface PublicHistoryRow { readonly op_id: string; readonly author: string; readonly author_ts: number; readonly raw: Uint8Array }

/**
 * Every public application op the host holds, oldest first: archived segments (verified, filtered
 * to the rows still listed, so a purged author's op never comes back) and then the hot tail. Only
 * one segment's bytes are held at a time; callers that keep a subset (notarization) stay bounded
 * by what they keep, not by the page's history.
 */
export async function* publicHistory(
  t: Tendril, logId: string, { afterMs, throughMs }: { afterMs?: number; throughMs?: number } = {},
): AsyncGenerator<PublicHistoryRow> {
  let filter = 'log_id = ?';
  const args: Array<string | number> = [logId];
  if (afterMs !== undefined) { filter += ' AND author_ts > ?'; args.push(afterMs); }
  if (throughMs !== undefined) { filter += ' AND author_ts <= ?'; args.push(throughMs); }
  if (t.db.one(`SELECT 1 FROM mailbox_ops WHERE segment IS NULL AND spill <> -1 AND LENGTH(raw) = 0 AND ${filter} LIMIT 1`, ...args)) {
    throw new HttpError(409, 'public_history_incomplete', 'The host is missing a signed operation needed for this replay.');
  }
  const segments = t.db.all<SegmentRow>("SELECT hash, kind, first_seq, last_seq, count, bytes FROM history_segments WHERE kind = 'ops' ORDER BY first_seq");
  for (const segment of segments) {
    const rows = new Map(t.db.all<Omit<PublicHistoryRow, 'raw'>>(
      `SELECT op_id, author, author_ts FROM mailbox_ops WHERE segment = ? AND ${filter}`, segment.hash, ...args,
    ).map(row => [row.op_id, row]));
    if (!rows.size) continue;
    const record = await readSegment(t, logId, segment);
    for (const raw of record.ops) {
      const id = opIdOf(raw), row = rows.get(id);
      if (row !== undefined) {
        rows.delete(id);
        yield { ...row, raw };
      }
    }
    if (rows.size) throw new HttpError(503, 'history_segment_invalid', 'A history segment is missing a listed operation');
  }
  for (const row of t.db.all<Omit<PublicHistoryRow, 'raw'> & { raw: ArrayBuffer | Uint8Array }>(
    `SELECT op_id, author, author_ts, raw FROM mailbox_ops WHERE segment IS NULL AND LENGTH(raw) > 0 AND ${filter} ORDER BY seq`, ...args,
  )) yield { ...row, raw: asBytes(row.raw) };
}

export interface EnvelopeHistoryRow { readonly digest: string; readonly epoch: number; readonly author: string; readonly raw: Uint8Array }

/**
 * Every encrypted envelope the host holds, oldest first: ciphertext segments one at a time, then
 * the hot rows. The hosted MCP participant replays them; the host itself never opens them.
 */
export async function* envelopeHistory(t: Tendril, logId: string): AsyncGenerator<EnvelopeHistoryRow> {
  const segments = t.db.all<SegmentRow>("SELECT hash, kind, first_seq, last_seq, count, bytes FROM history_segments WHERE kind = 'envelopes' ORDER BY first_seq");
  for (const segment of segments) {
    const rows = new Map(t.db.all<{ digest: string; epoch: number; author: string }>('SELECT digest, epoch, author FROM mailbox_envelopes WHERE segment = ?', segment.hash)
      .map(row => [row.digest, row]));
    if (!rows.size) continue;
    const record = await readSegment(t, logId, segment);
    for (const raw of record.ops) {
      const row = rows.get(factIdOf('envelopes', raw));
      if (row) yield { digest: row.digest, epoch: row.epoch, author: row.author, raw };
    }
  }
  for (const row of t.db.all<{ digest: string; epoch: number; author: string; raw: ArrayBuffer | Uint8Array }>(
    'SELECT digest, epoch, author, raw FROM mailbox_envelopes WHERE LENGTH(raw) > 0 ORDER BY seq')) {
    yield { digest: row.digest, epoch: row.epoch, author: row.author, raw: asBytes(row.raw) };
  }
}

// ---------------------------------------------------------------------------------------------
// Routes

function archiveState(state: ControlState | null): ControlState {
  if (!state) throw new HttpError(409, 'application_uninitialized');
  return state;
}

/**
 * `GET _tendril/history/head`: the manifest and the tail, as one sync-v3 CBOR message
 * (`application/vnd.chronolog.sync-v3+cbor`). `push` carries the control ops no segment holds yet,
 * then the public application ops no segment holds yet (oldest first); `meta` carries the log
 * summary, the host revisions (`controlRevision`, `mailboxRevision`, `historyRevision`),
 * `controlTail` (how many leading `push` items are control ops) and `manifest` (the CBOR-encoded
 * `tendril-history-manifest/v1`). `more` means the tail did not fit: read the rest by sync.
 * The response is the same for every reader at one head (no cursor), so the edge caches it by
 * URL path alone; on a public-read page it is `public, max-age=2`.
 */
export async function handleHistoryHead(t: Tendril, req: Request, principal: Principal): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed');
  const state = archiveState(await readControlState(t));
  requirePrincipalRole(t, state, principal, 'read');
  const controlRevision = hostRevision(t, 'c'), mailboxRevision = hostRevision(t, 'm');
  const { manifest, bytes: manifestBytes } = await historyManifest(t, state);
  const etag = `W/"h-${manifest.revision}-${controlRevision}-${mailboxRevision}"`;
  const isPublicRead = state.control.roster.openRead && !state.genesis.privateLog;
  const headers: Record<string, string> = {
    'Cache-Control': isPublicRead ? `public, max-age=${HEAD_MAX_AGE_S}` : 'private, no-cache',
    'ETag': etag,
    'X-Content-Type-Options': 'nosniff',
  };
  if (etagMatches(req.headers.get('If-None-Match'), etag)) return new Response(null, { status: 304, headers });
  const push: { id: string; bytes: Uint8Array }[] = [];
  let size = 0, more = false;
  const take = (id: string, raw: ArrayBuffer | Uint8Array): boolean => {
    if (push.length >= HEAD_MAX_OPS || size + raw.byteLength > HEAD_MAX_BYTES) { more = true; return false; }
    push.push({ id, bytes: asBytes(raw) });
    size += raw.byteLength;
    return true;
  };
  for (const row of t.db.all<{ op_id: string; raw: ArrayBuffer | Uint8Array }>(
    `SELECT o.op_id, o.raw FROM control_ops o LEFT JOIN history_control h ON h.op_id = o.op_id
     WHERE h.op_id IS NULL ORDER BY o.author_ts, o.author, o.op_id LIMIT ?`, HEAD_MAX_OPS + 1)) {
    if (!take(row.op_id, row.raw)) break;
  }
  const controlTail = push.length;
  const blocked = new Set(state.control.roster.blockedAuthors);
  if (!more && !state.genesis.privateLog) {
    for (const row of t.db.all<{ op_id: string; author: string; log_id: string; raw: ArrayBuffer | Uint8Array }>(
      'SELECT op_id, author, log_id, raw FROM mailbox_ops WHERE segment IS NULL AND LENGTH(raw) > 0 ORDER BY seq LIMIT ?', HEAD_MAX_OPS + 1)) {
      if (row.log_id === state.logId && blocked.has(row.author)) continue;
      if (!take(row.op_id, row.raw)) break;
    }
  }
  const body = encodeHttpSyncPayload({
    format: 'chronolog-http-sync/v3', ranges: [], push, want: [],
    meta: {
      logId: state.logId, stateRoot: state.control.stateRoot, historyDigest: state.control.historyDigest,
      controlRevision, mailboxRevision, historyRevision: manifest.revision, controlTail, manifest: manifestBytes,
    },
    ...(more ? { more: true } : {}),
  });
  return new Response(req.method === 'HEAD' ? null : body.slice(), { status: 200, headers: { ...headers, 'Content-Type': HTTP_SYNC_V3_MEDIA_TYPE } });
}

/**
 * `GET _tendril/history/segment/<sha256>`: one segment the current manifest lists, for a reader.
 * Never `immutable`: a rewritten (blocked author) or withdrawn segment stops being served within
 * `HISTORY_OBJECT_MAX_AGE_S`.
 */
export async function handleHistorySegment(t: Tendril, req: Request, principal: Principal, hash: string): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed');
  if (!t.env.FILES) throw new HttpError(503, 'storage_unavailable', 'History storage is unavailable');
  if (!isHex32(hash)) throw new HttpError(400, 'invalid_segment_hash');
  const state = archiveState(await readControlState(t));
  requirePrincipalRole(t, state, principal, 'read');
  const entry = (await historyManifest(t, state)).manifest.segments.find(segment => segment.hash === hash);
  if (!entry) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  const etag = `"${hash}"`;
  const headers = new Headers({
    'Content-Type': 'application/octet-stream',
    'Cache-Control': `${state.control.roster.openRead && !state.genesis.privateLog ? 'public' : 'private'}, max-age=${HISTORY_OBJECT_MAX_AGE_S}`,
    'ETag': etag,
    'X-Content-Type-Options': 'nosniff',
  });
  if (etagMatches(req.headers.get('If-None-Match'), etag)) return new Response(null, { status: 304, headers });
  const object = await immutableObject(t.env, segmentKey(t, hash), { head: req.method === 'HEAD', sha256: hash, expectedBytes: entry.bytes, context: t.ctx });
  if (!object) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  headers.set('Content-Length', String(entry.bytes));
  return new Response(req.method === 'HEAD' ? null : object.body, { status: 200, headers });
}

/** The R2 key of a history segment (edge serving). */
export const historySegmentKey = (pageId: string, hash: string): string => `t/${pageId}/history/${hash}`;

/**
 * What a history head's manifest lets the edge serve: the listed segment hashes and the snapshot
 * hash. Null when the bytes are not a head for `logId`-less inspection (malformed).
 */
export function headListing(head: Uint8Array): { readonly segments: ReadonlySet<string>; readonly snapshot: string | null } | null {
  try {
    const manifestBytes = decodeHttpSyncPayload(head).meta?.manifest;
    if (!(manifestBytes instanceof Uint8Array)) return null;
    const manifest = decodeRecord<HistoryManifest>(manifestBytes);
    if (manifest.format !== HISTORY_MANIFEST_FORMAT || !Array.isArray(manifest.segments)) return null;
    const ref = /^cas:sha256-([0-9a-f]{64})$/u.exec(String(manifest.stateSnapshot?.outputRef ?? ''));
    return { segments: new Set(manifest.segments.map(segment => String(segment.hash))), snapshot: ref?.[1] ?? null };
  } catch { return null; }
}
