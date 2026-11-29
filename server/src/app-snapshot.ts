/**
 * App snapshot bundles on the blind host (`GET` / `POST _tendril/peers/snapshot`): Chronolog
 * bundle v4, CBOR `[4, logId, sealing, epoch|null, sealer, signature, header, body]`. The host
 * reads only the sealed header (`readSnapshotBundleHeader`), never the body
 * (docs/design/ADMIN_CHECKPOINTS.md).
 *
 * What the host stores follows the page's `$admission.snapshotTrust`, read from its own blind
 * replay (`snapshotTrust`):
 * - `none` (also paranoid mode): nothing is stored, served or compacted;
 * - `administrators`: only a bundle an administrator sealed (an admin checkpoint), served only
 *   while its sealer is still an administrator;
 * - `verify`: a bundle any admitted writer sealed.
 * A replacement covers only facts the host holds, is strictly newer (a later epoch, or at least
 * `APP_SNAPSHOT_STEP` more ops) and arrives at most once per `APP_SNAPSHOT_MIN_INTERVAL_MS`
 * unless it covers `APP_SNAPSHOT_BACKSTOP_OPS` more ops or a later epoch. Every refusal is a cheap
 * `{ stored: false, reason }` the writer never retries. Storing pushes the mailbox revision, so
 * every watcher's next sync carries the new checkpoint frontier (`snapshotSyncMeta`).
 *
 * Cold visits: each `?bootstrap=1` read (only never-opened devices make it) counts in a rolling
 * per-hour counter without identifiers; `coldVisits` reports it as a bucket.
 */
import { readSnapshotBundleHeader, snapshotEvidence, type SnapshotBundleHeader } from '@chronolog/peer-session/kernel';
import type { AdmissionEvidence } from '@chronolog/authority';
import type { Principal } from './access';
import { isAnonymousPrincipal } from './authority';
import { readControlState, replayStoredControl } from './control-replay';
import {
  canWrite, isAdministrator, isBlocked, principalHasRole, reachedEpoch, requirePrincipalRole, snapshotTrust,
  type ControlState,
} from './control-state';
import { HttpError, json, readBody } from './http';
import { sha256Hex } from './ids';
import { etagMatches, immutableObject } from './immutable-cache';
import type { Tendril } from './tendril';

/** A replacement covers at least this many more ops than the stored bundle (same epoch). */
export const APP_SNAPSHOT_STEP = 16;
/** At most one accepted bundle per page in this window, unless the backstop applies. */
export const APP_SNAPSHOT_MIN_INTERVAL_MS = 300_000;
/** A bundle this many ops ahead of the stored one is accepted inside the rate window. */
export const APP_SNAPSHOT_BACKSTOP_OPS = 2000;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const META_KEY = 'latest_snapshot';
/** Set once a stored bundle let the host drop envelopes: later coverage checks cannot see them. */
const COMPACTED_KEY = 'mailbox_compacted';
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
}

/** The stored bundle the host serves now, or null (none, trust `none`, or its sealer lost the right). */
export function servedSnapshotMeta(t: Tendril, state: ControlState): StoredSnapshotMeta | null {
  const trust = snapshotTrust(state);
  if (trust === 'none') return null;
  const meta = t.db.get<StoredSnapshotMeta | null>(META_KEY, null);
  if (!meta || isBlocked(state, meta.sealer)) return null;
  if (trust === 'administrators' && !isAdministrator(state, meta.sealer)) return null;
  if (trust === 'verify' && !canWrite(state, meta.sealer)) return null;
  return meta;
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
export function snapshotSyncMeta(t: Tendril, state: ControlState): Record<string, number> {
  const meta = servedSnapshotMeta(t, state);
  return { snapshotOps: meta?.opCount ?? -1, snapshotEpoch: meta?.epoch ?? -1, snapshotAt: meta?.uploadedAt ?? 0, coldVisits: coldVisitBucket(t) };
}

/**
 * Mailbox envelopes a stored snapshot lets the host drop: only when the bundle's embedded
 * admission evidence verifies under this log's `$admission` policy AND attests exactly the
 * bundle's frontier (`snapshotEvidence`: roots, seen-op root and covered op set), the sealer is
 * an admitted writing member, and each envelope is one the host stores for a covered op. The
 * covered envelope set itself is bound by the bundle seal (`readSnapshotBundleHeader`).
 */
async function compactableEnvelopes(t: Tendril, state: ControlState, header: SnapshotBundleHeader): Promise<string[]> {
  if (!state.genesis.privateLog || header.evidence.length === 0 || header.envelopes.count === 0) return [];
  const sealer = state.control.roster.members.find(m => m.publicKey === header.sealer);
  if (!sealer || sealer.writer !== true || isBlocked(state, header.sealer)) return [];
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

/** Whether every fact the bundle covers is one the host stores. */
function coversHeldFacts(t: Tendril, state: ControlState, header: SnapshotBundleHeader): boolean {
  if (t.db.get<boolean>(COMPACTED_KEY, false)) return true;
  if (state.genesis.privateLog) {
    const held = new Set(t.db.all<{ digest: string }>('SELECT digest FROM mailbox_envelopes').map(row => row.digest));
    return header.envelopes.ids.every(id => held.has(id));
  }
  const held = new Set([
    ...t.db.all<{ op_id: string }>('SELECT op_id FROM mailbox_ops').map(row => row.op_id),
    ...t.db.all<{ op_id: string }>('SELECT op_id FROM control_ops').map(row => row.op_id),
  ]);
  return header.ops.ids.every(id => held.has(id));
}

const NO_SNAPSHOT = () => new Response(null, { status: 204, headers: { 'Cache-Control': 'private, no-cache' } });

export async function handleSnapshot(t: Tendril, req: Request, principal: Principal): Promise<Response> {
  if (!t.env.FILES) throw new HttpError(503, 'storage_unavailable', 'Snapshot storage is unavailable');
  const state = await readControlState(t);
  if (!state) throw new HttpError(409, 'application_uninitialized');
  requirePrincipalRole(t, state, principal, 'read');
  const trust = snapshotTrust(state);

  if (req.method === 'GET' || req.method === 'HEAD') {
    const meta = servedSnapshotMeta(t, state);
    if (!meta) return NO_SNAPSHOT();
    const etag = `"${meta.hash}"`;
    const headers = new Headers({
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'private, no-cache',
      'ETag': etag,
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
      t.db.del(META_KEY);
      return NO_SNAPSHOT();
    }
    const len = cached.headers.get('Content-Length');
    if (len) headers.set('Content-Length', len);
    return new Response(cached.body, { status: 200, headers });
  }

  if (req.method === 'POST') {
    if (trust === 'none') throw new HttpError(403, 'snapshots_disabled', 'This page trusts no snapshot (paranoid mode or snapshot trust none); every device replays its history.');
    if (!principalHasRole(t, state, principal, 'write') || (isAnonymousPrincipal(t, principal) && !state.control.roster.openWrite)) {
      throw new HttpError(403, 'participant_member_required', 'Only writers can replace the snapshot');
    }
    const rawBuf = await readBody(req, MAX_SNAPSHOT_BYTES);
    const raw = new Uint8Array(rawBuf);
    if (raw.byteLength < 32) throw new HttpError(400, 'invalid_snapshot', 'Snapshot bundle is empty');
    // The seal (Ed25519 over the header and body hash), coverage digests and partition roots are
    // verified here without any key. A private body is sealed under the default group's epoch key.
    const header = await readSnapshotBundleHeader(raw, state.logId).catch(() => null);
    if (!header || header.scope !== 'state' || header.logId !== state.logId || (header.sealing === 'epoch') !== state.genesis.privateLog) {
      throw new HttpError(400, 'invalid_snapshot', 'Invalid snapshot bundle');
    }
    if (trust === 'administrators') {
      if (!isAdministrator(state, header.sealer) || isBlocked(state, header.sealer)) throw new HttpError(403, 'forbidden', 'Snapshot sealer is not an administrator');
    } else if (!canWrite(state, header.sealer) || state.control.roster.openWrite && !state.control.roster.writers.includes(header.sealer) && !isAdministrator(state, header.sealer)) {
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
    if (!coversHeldFacts(t, state, header)) return json({ stored: false, reason: 'coverage', currentOps: prev?.opCount ?? -1 });
    const sinceLast = prev ? t.now() - prev.uploadedAt : Infinity;
    if (prev && !laterEpoch && opCount - prev.opCount < APP_SNAPSHOT_BACKSTOP_OPS && sinceLast < APP_SNAPSHOT_MIN_INTERVAL_MS) {
      return json({ stored: false, reason: 'rate', currentOps: prev.opCount, retryAfterMs: APP_SNAPSHOT_MIN_INTERVAL_MS - sinceLast });
    }
    const hash = await sha256Hex(rawBuf);
    const compact = await compactableEnvelopes(t, state, header);
    await t.env.FILES.put(`t/${t.tid}/snapshots/${hash}`, rawBuf, { httpMetadata: { contentType: 'application/octet-stream' } });
    const stored = t.db.get<StoredSnapshotMeta | null>(META_KEY, null);
    const nextMeta: StoredSnapshotMeta = {
      hash, sealer: header.sealer, epoch, stateRoot: header.stateRoot, historyDigest: header.historyDigest,
      opCount, size: raw.byteLength, uploadedAt: t.now(), admin: isAdministrator(state, header.sealer),
    };
    t.transaction(() => {
      t.db.set(META_KEY, nextMeta);
      // Tombstones, not deletes: the row (digest, op, author) stays and is listed as held, so full
      // replicas never offer the envelope again (sync-store.ts listScopeIds). Only the bytes go.
      for (const digest of compact) t.db.run("UPDATE mailbox_envelopes SET raw = X'' WHERE digest = ?", digest);
      if (compact.length) t.db.set(COMPACTED_KEY, true);
      // No push: peers already hold the covered ops, and a push would make every watcher run a
      // round (an idle page must stay at zero requests). Cold devices fetch the bundle at boot;
      // writers waiting in their backoff read the new frontier (`snapshotOps`) in their next
      // round's meta. Compaction only removes envelopes such peers hold, so no revision moves.
    });
    if (stored && stored.hash !== hash) t.ctx.waitUntil(t.env.FILES.delete(`t/${t.tid}/snapshots/${stored.hash}`).catch(() => {}));
    return json({ stored: true, hash, opCount: nextMeta.opCount, size: nextMeta.size, compacted: compact.length }, 201);
  }

  throw new HttpError(405, 'method_not_allowed');
}
