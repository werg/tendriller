/**
 * App snapshot bundles on the blind host (`GET` / `POST _tendril/peers/snapshot`): Chronolog
 * bundle v6, CBOR `[6, logId, sealing, epoch|null, sealer, signature, header, body]`. The host
 * reads only the sealed header (`readSnapshotBundleHeader`), never the body
 * (docs/VERIFIED_CHECKPOINTS.md).
 *
 * The host distributes candidates sealed by admitted writers. Every recipient independently
 * verifies their computation; neither writer nor administrator signatures certify state.
 * Paranoid pages disable this optional hosted distribution.
 * A replacement covers only facts the host holds, is strictly newer (a later epoch, or at least
 * `APP_SNAPSHOT_STEP` more ops) and arrives at most once per `APP_SNAPSHOT_MIN_INTERVAL_MS`
 * unless it covers `APP_SNAPSHOT_BACKSTOP_OPS` more ops or a later epoch. Every refusal is a cheap
 * `{ stored: false, reason }` the writer never retries. Storing sends no notification or mailbox
 * revision: each device's next ordinary sync carries the new frontier (`snapshotSyncMeta`).
 *
 * Cold visits: each `?bootstrap=1` read (only never-opened devices make it) counts in a rolling
 * per-hour counter without identifiers; `coldVisits` reports it as a bucket.
 */
import { readSnapshotBundleHeader, snapshotEvidence, type SnapshotBundleHeader } from '@chronolog/peer-session/kernel';
import type { AdmissionEvidence } from '@chronolog/authority';
import type { Principal } from './access';
import { freshControlAccess, isAnonymousPrincipal, withControlMutation } from './control/engine';
import { readControlState, replayStoredControl } from './control/replay';
import {
  canWrite, isAdministrator, isBlocked, principalHasRole, reachedEpoch, requirePrincipalRole, isParanoid,
  type ControlState,
} from './control/state';
import { HttpError, json, readBody } from './http';
import { sha256Hex } from './ids';
import { HISTORY_OBJECT_MAX_AGE_S, scheduleHistoryArchive, verifiedSealClaim, type SealClaim } from './history-archive';
import { etagMatches, immutableObject } from './immutable-cache';
import type { Tendril } from './tendril';

/** A replacement covers at least this many more ops than the stored bundle (same epoch). */
export const APP_SNAPSHOT_STEP = 16;
/** At most one accepted bundle per page in this window, unless the backstop applies. */
export const APP_SNAPSHOT_MIN_INTERVAL_MS = 300_000;
/** A bundle this many ops ahead of the stored one is accepted inside the rate window. */
export const APP_SNAPSHOT_BACKSTOP_OPS = 2000;
/**
 * Largest snapshot bundle the host accepts. An upload is held once (`readBody` fills one buffer
 * of its Content-Length) and the header read copies the body once more, so a bundle costs about
 * twice its size in the page object's ~128 MB isolate, next to the control replica. Larger states
 * need a chunked bundle (body as a CAS blob DAG streamed to R2), which the bundle format does not
 * have yet.
 */
const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const META_KEY = 'latest_snapshot';
const COV_OPS_PREFIX = 'latest_snapshot_ops:';
const COV_ENVS_PREFIX = 'latest_snapshot_envs:';
/** Entries per chunked coverage meta row (~150 KiB each, well below DO SQLite's 2 MiB row limit). */
const COV_CHUNK_SIZE = 2048;
const COLD_KEY = 'cold_visits';
const HOUR_MS = 3_600_000;
/** An hour's count stops being written above this (the top bucket is already reached). */
const COLD_HOUR_CAP = 20;

interface StoredSnapshotMeta {
  hash: string;
  sealer: string;
  epoch: number;
  stateRoot: string;
  historyDigest: string;
  opCount: number;
  size: number;
  uploadedAt: number;
  /** The sealer was an administrator when the host stored it. */
  admin: boolean;
  /** The sealer's verified `state` claim of the bundle's derivation, null for an unproven cache. */
  claim?: SealClaim | null;
  /** Chunk counts for `latest_snapshot_ops:*` / `latest_snapshot_envs:*` (replaces inline `coverage` for large pages). */
  opChunks?: number;
  envChunks?: number;
  /** Legacy inline coverage (read if present on older snapshots; new snapshots write chunked rows). */
  coverage?: SnapshotFactCoverage;
}

interface SnapshotFactCoverage {
  readonly ops: readonly string[];
  readonly envelopes: Readonly<Record<string, string>>;
}

function readStoredCoverage(t: Tendril, meta: StoredSnapshotMeta | null): SnapshotFactCoverage {
  if (!meta) return { ops: [], envelopes: {} };
  if (meta.coverage && meta.opChunks === undefined && meta.envChunks === undefined) return meta.coverage;
  const ops: string[] = [];
  for (let i = 0; i < (meta.opChunks ?? 0); i++) {
    const chunk = t.db.get<string[] | null>(`${COV_OPS_PREFIX}${i}`, null);
    if (Array.isArray(chunk)) ops.push(...chunk);
  }
  const envelopes: Record<string, string> = {};
  for (let i = 0; i < (meta.envChunks ?? 0); i++) {
    const chunk = t.db.get<[string, string][] | null>(`${COV_ENVS_PREFIX}${i}`, null);
    if (Array.isArray(chunk)) for (const [digest, opId] of chunk) envelopes[digest] = opId;
  }
  return { ops, envelopes };
}

function writeStoredCoverage(t: Tendril, prev: StoredSnapshotMeta | null, coverage: SnapshotFactCoverage): { opChunks: number; envChunks: number } {
  const opChunks = Math.ceil(coverage.ops.length / COV_CHUNK_SIZE);
  for (let i = 0; i < opChunks; i++) {
    t.db.set(`${COV_OPS_PREFIX}${i}`, coverage.ops.slice(i * COV_CHUNK_SIZE, (i + 1) * COV_CHUNK_SIZE));
  }
  for (let i = opChunks; i < (prev?.opChunks ?? 0); i++) t.db.del(`${COV_OPS_PREFIX}${i}`);
  const envEntries = Object.entries(coverage.envelopes);
  const envChunks = Math.ceil(envEntries.length / COV_CHUNK_SIZE);
  for (let i = 0; i < envChunks; i++) {
    t.db.set(`${COV_ENVS_PREFIX}${i}`, envEntries.slice(i * COV_CHUNK_SIZE, (i + 1) * COV_CHUNK_SIZE));
  }
  for (let i = envChunks; i < (prev?.envChunks ?? 0); i++) t.db.del(`${COV_ENVS_PREFIX}${i}`);
  return { opChunks, envChunks };
}

/** True when `sealer` is an active, non-expired admitted writer (or administrator) eligible to seal snapshots. */
function isEligibleSnapshotSealer(state: ControlState, sealer: string, nowMs: number): boolean {
  if (isBlocked(state, sealer) || !canWrite(state, sealer, nowMs)) return false;
  if (isAdministrator(state, sealer, nowMs)) return true;
  const members = state.control.roster.members as ReadonlyArray<{ publicKey?: unknown; writer?: unknown; expiresAtMs?: unknown }>;
  const member = members.find(m => m.publicKey === sealer);
  if (member !== undefined) {
    if (typeof member.expiresAtMs === 'number' && Number.isFinite(member.expiresAtMs) && member.expiresAtMs <= nowMs) return false;
    if (state.control.roster.openWrite) return member.writer === true;
    return true;
  }
  if (state.control.roster.openWrite) return state.control.roster.writers.includes(sealer);
  return true;
}

/** The stored candidate, if optional distribution and writer authorization permit it. */
export function servedSnapshotMeta(t: Tendril, state: ControlState): StoredSnapshotMeta | null {
  if (isParanoid(state)) return null;
  const meta = t.db.get<StoredSnapshotMeta | null>(META_KEY, null);
  if (!meta || !isEligibleSnapshotSealer(state, meta.sealer, t.now())) return null;
  return meta;
}

/** The served state bundle's bytes (R2, edge-cached by hash), or null when none is served. */
export async function servedSnapshotBytes(t: Tendril, state: ControlState): Promise<Uint8Array | null> {
  const meta = servedSnapshotMeta(t, state);
  if (!meta || !t.env.FILES) return null;
  const object = await immutableObject(t.env, `t/${t.tid}/snapshots/${meta.hash}`, { sha256: meta.hash, expectedBytes: meta.size, context: t.ctx });
  return object ? new Uint8Array(await object.arrayBuffer()) : null;
}

/**
 * The op ids the served bundle covers (its checked coverage), or null when no bundle is served.
 * The history archive derives the manifest's `coversThroughSeq` from it, so a viewer that adopted
 * the bundle skips every segment it covers.
 */
export function servedSnapshotCoveredOps(t: Tendril, state: ControlState): ReadonlySet<string> | null {
  const meta = servedSnapshotMeta(t, state);
  return meta ? new Set(readStoredCoverage(t, meta).ops) : null;
}

/** The envelope digests the served bundle covers (private logs), or null when no bundle is served. */
export function servedSnapshotCoveredEnvelopes(t: Tendril, state: ControlState): ReadonlySet<string> | null {
  const meta = servedSnapshotMeta(t, state);
  return meta ? new Set(Object.keys(readStoredCoverage(t, meta).envelopes)) : null;
}

interface ColdVisits { hour: number; counts: number[] }

function coldVisitsAt(t: Tendril, hour: number): number[] {
  const stored = t.db.get<ColdVisits | null>(COLD_KEY, null);
  if (!stored || hour - stored.hour >= 24) return new Array(24).fill(0);
  const shift = Math.max(0, hour - stored.hour);
  return [...new Array(shift).fill(0), ...stored.counts].slice(0, 24);
}

/** Count one cold bootstrap (no identifiers; at most `COLD_HOUR_CAP + 1` writes per hour). */
export function recordColdVisit(t: Tendril): void {
  const hour = Math.floor(t.now() / HOUR_MS);
  const counts = coldVisitsAt(t, hour);
  if (counts[0] > COLD_HOUR_CAP) return;
  counts[0]++;
  t.db.set(COLD_KEY, { hour, counts } satisfies ColdVisits);
}

/** Cold bootstraps in the last 24 h as a bucket: 0 none, 1 for 1–3, 2 for 4–20, 3 above. */
export function coldVisitBucket(t: Tendril): 0 | 1 | 2 | 3 {
  const total = coldVisitsAt(t, Math.floor(t.now() / HOUR_MS)).reduce((sum, n) => sum + n, 0);
  return total === 0 ? 0 : total <= 3 ? 1 : total <= 20 ? 2 : 3;
}

/** The checkpoint frontier and cold-visit bucket every sync-v3 reply carries (flat CBOR fields). */
export function snapshotSyncMeta(t: Tendril, state: ControlState): Record<string, number | string> {
  const meta = servedSnapshotMeta(t, state);
  return {
    snapshotOps: meta?.opCount ?? -1,
    snapshotEpoch: meta?.epoch ?? -1,
    snapshotAt: meta?.uploadedAt ?? 0,
    ...(meta?.hash ? { snapshotHash: meta.hash } : {}),
    coldVisits: coldVisitBucket(t),
  };
}

/**
 * Mailbox envelopes a stored snapshot lets the host drop: only when the bundle's embedded
 * admission evidence verifies under this log's `$admission` policy AND attests exactly the
 * bundle's frontier (`snapshotEvidence`: state roots and covered operation set), the sealer is
 * an admitted writing member, and each envelope is one the host stores for a covered op. The
 * covered envelope set itself is bound by the bundle seal (`readSnapshotBundleHeader`).
 */
async function compactableEnvelopes(t: Tendril, state: ControlState, header: SnapshotBundleHeader): Promise<string[]> {
  if (!state.genesis.privateLog || header.evidence.length === 0 || header.envelopes.count === 0) return [];
  const sealer = state.control.roster.members.find(m => m.publicKey === header.sealer);
  if (!sealer || sealer.writer !== true || !canWrite(state, header.sealer, t.now())) return [];
  let attesting: AdmissionEvidence | null = null;
  try {
    const verified = await replayStoredControl(t, state.genesisBytes, { checkpoints: header.evidence });
    attesting = await snapshotEvidence(header, verified.control.admission.verifiedEvidence);
  } catch { return []; }
  if (!attesting) return [];
  const coveredOps = new Set(header.ops.ids), coveredEnvelopes = new Set(header.envelopes.ids);
  const out: string[] = [];
  for (const row of t.db.all<{ digest: string; op_id: string }>('SELECT digest, op_id FROM mailbox_envelopes WHERE LENGTH(raw) > 0')) {
    if (coveredEnvelopes.has(row.digest) && coveredOps.has(row.op_id)) out.push(row.digest);
  }
  return out;
}

/**
 * Verify every claimed operation and envelope against facts held now or checked for the last
 * stored bundle. The exact receipts survive bounded mailbox eviction and verified compaction;
 * a boolean "compacted" flag can never authorize an otherwise unknown history claim. Receipts
 * are replaced with this bundle's checked coverage, so their size is bounded by the bundle.
 */
function checkedCoverage(t: Tendril, state: ControlState, header: SnapshotBundleHeader): SnapshotFactCoverage | null {
  const previous = readStoredCoverage(t, t.db.get<StoredSnapshotMeta | null>(META_KEY, null));
  const envelopes = new Map<string, string>(Object.entries(previous.envelopes));
  if (state.genesis.privateLog) {
    for (const row of t.db.all<{ digest: string; op_id: string }>('SELECT digest, op_id FROM mailbox_envelopes')) {
      envelopes.set(row.digest, row.op_id);
    }
  } else if (header.envelopes.count !== 0) return null;
  const held = new Set([
    ...(previous?.ops ?? []),
    ...(state.genesis.privateLog ? envelopes.values() : t.db.all<{ op_id: string }>('SELECT op_id FROM mailbox_ops').map(row => row.op_id)),
    ...t.db.all<{ op_id: string }>('SELECT op_id FROM control_ops').map(row => row.op_id),
  ]);
  const covered = new Set(header.ops.ids);
  if (header.ops.ids.some(id => !held.has(id))) return null;
  const checked: Record<string, string> = {};
  for (const digest of header.envelopes.ids) {
    const opId = envelopes.get(digest);
    if (!opId || !covered.has(opId)) return null;
    checked[digest] = opId;
  }
  return { ops: [...header.ops.ids], envelopes: checked };
}

const NO_SNAPSHOT = () => new Response(null, { status: 204, headers: { 'Cache-Control': 'private, no-cache' } });

export async function handleSnapshot(t: Tendril, req: Request, principal: Principal, requestedHash?: string): Promise<Response> {
  if (!t.env.FILES) throw new HttpError(503, 'storage_unavailable', 'Snapshot storage is unavailable');
  if (req.method === 'POST') {
    if (requestedHash !== undefined) throw new HttpError(405, 'method_not_allowed');
    const rawBuf = await readBody(req, MAX_SNAPSHOT_BYTES);
    return withControlMutation(t, () => storeSnapshot(t, rawBuf, principal));
  }
  const state = await readControlState(t);
  if (!state) throw new HttpError(409, 'application_uninitialized');
  requirePrincipalRole(t, state, principal, 'read');

  if (req.method === 'GET' || req.method === 'HEAD') {
    const meta = servedSnapshotMeta(t, state);
    if (!meta) return NO_SNAPSHOT();
    if (requestedHash !== undefined && meta.hash !== requestedHash) {
      return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    const isPublicRead = !state.genesis.privateLog && state.control.roster.openRead;
    // Never `immutable`: the bytes at a hash never change, but whether the host still serves them
    // does (a replaced bundle, a sealer who lost the right, a page that stopped being public).
    const cacheControl = requestedHash !== undefined
      ? `${isPublicRead ? 'public' : 'private'}, max-age=${HISTORY_OBJECT_MAX_AGE_S}`
      : (isPublicRead ? 'public, max-age=5, stale-while-revalidate=30' : 'private, no-cache');
    const etag = `"${meta.hash}"`;
    const headers = new Headers({
      'Content-Type': 'application/octet-stream',
      'Cache-Control': cacheControl,
      'ETag': etag,
      'X-Tendril-Snapshot-Hash': meta.hash,
      'X-Tendril-Snapshot-Epoch': String(meta.epoch),
      'X-Tendril-Snapshot-Root': meta.stateRoot,
      'X-Tendril-Snapshot-Digest': meta.historyDigest,
      'X-Content-Type-Options': 'nosniff',
    });
    if (etagMatches(req.headers.get('If-None-Match'), etag)) return new Response(null, { status: 304, headers });
    if (req.method === 'HEAD') {
      headers.set('Content-Length', String(meta.size));
      return new Response(null, { status: 200, headers });
    }
    const cached = await immutableObject(t.env, `t/${t.tid}/snapshots/${meta.hash}`, { context: t.ctx });
    if (!cached) {
      if (t.db.get<StoredSnapshotMeta | null>(META_KEY, null)?.hash === meta.hash) t.db.del(META_KEY);
      return NO_SNAPSHOT();
    }
    const len = cached.headers.get('Content-Length');
    if (len) headers.set('Content-Length', len);
    return new Response(cached.body, { status: 200, headers });
  }

  throw new HttpError(405, 'method_not_allowed');
}

/** Body reading never blocks control mutations; all checks and publication use one current view. */
async function storeSnapshot(t: Tendril, rawBuf: ArrayBuffer, principal: Principal): Promise<Response> {
  const state = await readControlState(t);
  if (!state) throw new HttpError(409, 'application_uninitialized');
  requirePrincipalRole(t, state, principal, 'read');
  if (isParanoid(state)) throw new HttpError(403, 'snapshots_disabled', 'This page disables hosted snapshot distribution in paranoid mode.');
  if (!principalHasRole(t, state, principal, 'write') || (isAnonymousPrincipal(t, principal) && !state.control.roster.openWrite)) {
    throw new HttpError(403, 'participant_member_required', 'Only writers can replace the snapshot');
  }
  const raw = new Uint8Array(rawBuf);
  if (raw.byteLength < 32) throw new HttpError(400, 'invalid_snapshot', 'Snapshot bundle is empty');
  // The seal (ML-DSA-65 over the header and body hash), coverage digests and partition roots are
  // verified here without any key. A private body is sealed under the default group's epoch key.
  const header = await readSnapshotBundleHeader(raw, state.logId).catch(() => null);
  if (!header || header.partition !== 'log' || header.logId !== state.logId || (header.sealing === 'epoch') !== state.genesis.privateLog) {
    throw new HttpError(400, 'invalid_snapshot', 'Invalid snapshot bundle');
  }
  const claim = verifiedSealClaim(header);
  // A public log's bundle is served in plaintext to every reader (and from the edge): it must not
  // claim a private partition. (The body's CAS partitions are not readable through Chronolog's
  // blind header API; Chronolog's encoder keeps private CAS out of a plaintext bundle.)
  if (!state.genesis.privateLog && Object.entries(header.partitions).some(([name, roots]) => name !== 'public' && (roots.stateRoot !== null || roots.historyDigest !== null))) {
    throw new HttpError(400, 'invalid_snapshot', 'A public log snapshot cannot carry a private partition');
  }
  if (!isEligibleSnapshotSealer(state, header.sealer, t.now())) {
    throw new HttpError(403, 'forbidden', 'Snapshot sealer is not an admitted writer');
  }
  const epochNow = reachedEpoch(state);
  if (header.sealing === 'epoch') {
    if (header.epoch > epochNow) throw new HttpError(400, 'invalid_snapshot', 'Snapshot epoch is ahead of the log');
    // Sealed under a rotated-out epoch: newly admitted devices could not open it.
    if (header.epoch < epochNow) return json({ stored: false, reason: 'stale_epoch', currentEpoch: epochNow });
  }
  const opCount = header.ops.count;
  const epoch = header.epoch;

  // A stored bundle the host no longer serves (its sealer lost the right) never blocks a new one.
  const prev = servedSnapshotMeta(t, state);
  const laterEpoch = prev !== null && epoch > prev.epoch;
  if (prev && !laterEpoch && (epoch < prev.epoch || opCount < prev.opCount + APP_SNAPSHOT_STEP)) {
    return json({ stored: false, reason: 'stale', currentOps: prev.opCount, hash: prev.hash });
  }
  const coverage = checkedCoverage(t, state, header);
  if (!coverage) return json({ stored: false, reason: 'coverage', currentOps: prev?.opCount ?? -1 });
  const sinceLast = prev ? t.now() - prev.uploadedAt : Infinity;
  if (prev && !laterEpoch && opCount - prev.opCount < APP_SNAPSHOT_BACKSTOP_OPS && sinceLast < APP_SNAPSHOT_MIN_INTERVAL_MS) {
    return json({ stored: false, reason: 'rate', currentOps: prev.opCount, retryAfterMs: APP_SNAPSHOT_MIN_INTERVAL_MS - sinceLast });
  }
  const hash = await sha256Hex(rawBuf);
  const compact = await compactableEnvelopes(t, state, header);
  await freshControlAccess(t, principal);
  await t.env.FILES.put(`t/${t.tid}/snapshots/${hash}`, rawBuf, { httpMetadata: { contentType: 'application/octet-stream' } });
  await freshControlAccess(t, principal);
  const stored = t.db.get<StoredSnapshotMeta | null>(META_KEY, null);
  t.transaction(() => {
    const { opChunks, envChunks } = writeStoredCoverage(t, stored, coverage);
    const nextMeta: StoredSnapshotMeta = {
      hash, sealer: header.sealer, epoch, stateRoot: header.stateRoot, historyDigest: header.historyDigest,
      opCount, size: raw.byteLength, uploadedAt: t.now(), admin: isAdministrator(state, header.sealer, t.now()),
      claim, opChunks, envChunks,
    };
    t.db.set(META_KEY, nextMeta);
    // Covered envelopes leave the hot store for the history archive (spilled: the next archive pass
    // writes them to a ciphertext segment); their identities stay, so no replica re-offers them.
    for (const digest of compact) t.db.run("UPDATE mailbox_envelopes SET spill = 1 WHERE digest = ? AND LENGTH(raw) > 0", digest);
    // No push: existing peers already hold covered facts, and cold devices fetch the bundle.
    // Writers observe this frontier in their next ordinary round; storing a bundle starts none.
  });
  if (stored && stored.hash !== hash) t.ctx.waitUntil(t.env.FILES.delete(`t/${t.tid}/snapshots/${stored.hash}`).catch(() => {}));
  if (compact.length) scheduleHistoryArchive(t, state, { force: true });
  return json({ stored: true, hash, opCount, size: raw.byteLength, compacted: compact.length }, 201);
}
