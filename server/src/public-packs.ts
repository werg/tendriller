/**
 * Immutable public fact packs and short-TTL edge-cacheable public feed for unencrypted
 * public logs (`!privateLog`).
 *
 * When live `mailbox_ops` accumulate `PUBLIC_PACK_OPS` (256) ops, the oldest batch is rolled
 * into one immutable CBOR pack stored in R2 (`t/<tid>/public-packs/<sha256>`) and its hot
 * SQLite rows are tombstoned (`raw = X''`) so sync-v3 never re-offers them while the DO keeps
 * only the tiny uncompacted tail.
 *
 * Edge Workers can serve `GET _tendril/public/pack/<sha256>` and `GET _tendril/peers/snapshot/<sha256>`
 * straight from Cache API + R2 with `Cache-Control: public, max-age=31536000, immutable` (zero DO hops),
 * and `GET _tendril/public/feed` with a 2-second edge TTL so thousands of passive viewers coalesce.
 */
import { bytesToHex, decodeRecord, encodeRecord } from '@chronolog/authority';
import { decodeSignedOperation, operationIdDigest } from '@chronolog/peer-session/kernel';
import type { Principal } from './access';
import { servedSnapshotMeta } from './app-snapshot';
import { asBytes, isHex32 } from './bytes';
import { readControlState } from './control-replay';
import { requirePrincipalRole, type ControlState } from './control-state';
import { hostRevision } from './discovery';
import { HttpError } from './http';
import { sha256Hex } from './ids';
import { etagMatches, immutableObject } from './immutable-cache';
import type { Tendril } from './tendril';

export const PUBLIC_PACK_FORMAT = 'tendril-public-pack/v1';
export const PUBLIC_PACK_OPS = 256;
const PUBLIC_PACKS_KEY = 'public_packs';
const MAX_PUBLIC_PACKS = 512;
const MAX_PUBLIC_PACK_BYTES = 2 * 1024 * 1024;

export interface PublicPackEntry {
  readonly hash: string;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly count: number;
  readonly bytes: number;
  readonly createdAt: number;
}

const rollups = new WeakMap<Tendril, Promise<number>>();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** List recorded immutable public fact packs in ascending sequence order. */
export function listPublicPacks(t: Tendril): readonly PublicPackEntry[] {
  const stored = t.db.get<PublicPackEntry[] | null>(PUBLIC_PACKS_KEY, null);
  return Array.isArray(stored) ? stored : [];
}

/**
 * Roll up batches of `packSize` (default `PUBLIC_PACK_OPS = 256`) live `mailbox_ops` rows on an
 * unencrypted public log into immutable R2 packs and tombstone the packed SQLite rows.
 * Serialized per page; safe to call from `waitUntil` after public mailbox writes.
 */
export function maybeRollupPublicPacks(
  t: Tendril,
  state: ControlState,
  options: { readonly packSize?: number } = {},
): Promise<number> {
  if (state.genesis.privateLog || !t.env.FILES) return Promise.resolve(0);
  const packSize = Math.max(1, Math.trunc(options.packSize ?? PUBLIC_PACK_OPS));
  const pending = rollups.get(t);
  if (pending) return pending;
  const run = Promise.resolve().then(async () => {
    let packedTotal = 0;
    for (let batches = 0; batches < 4; batches++) {
      const candidates = t.db.all<{ seq: number; op_id: string; raw: ArrayBuffer | Uint8Array }>(
        'SELECT seq, op_id, raw FROM mailbox_ops WHERE log_id = ? AND LENGTH(raw) > 0 ORDER BY seq ASC LIMIT ?',
        state.logId, packSize,
      );
      if (candidates.length < packSize) break;
      let bytes = 0;
      const rows = candidates.filter(row => {
        bytes += row.raw.byteLength;
        return bytes <= MAX_PUBLIC_PACK_BYTES;
      });
      if (!rows.length) break;
      const existing = listPublicPacks(t);
      if (existing.length >= MAX_PUBLIC_PACKS) break;
      const firstSeq = rows[0]!.seq;
      const lastSeq = rows[rows.length - 1]!.seq;
      const ops = rows.map(r => asBytes(r.raw));
      const payload = encodeRecord({
        format: PUBLIC_PACK_FORMAT,
        logId: state.logId,
        firstSeq,
        lastSeq,
        ops,
      });
      const hash = await sha256Hex(payload);
      await t.env.FILES!.put(`t/${t.tid}/public-packs/${hash}`, payload, {
        httpMetadata: { contentType: 'application/octet-stream' },
      });
      t.transaction(() => {
        const cur = listPublicPacks(t);
        if (!cur.some(p => p.hash === hash)) {
          const entry: PublicPackEntry = {
            hash,
            firstSeq,
            lastSeq,
            count: rows.length,
            bytes: payload.byteLength,
            createdAt: t.now(),
          };
          t.db.set(PUBLIC_PACKS_KEY, [...cur, entry]);
        }
        // Tombstone packed rows: keeps their op_ids known to sync-v3 without retaining raw bytes in DO SQLite.
        for (const r of rows) t.db.run("UPDATE mailbox_ops SET raw = X'' WHERE seq = ?", r.seq);
      });
      packedTotal += rows.length;
    }
    return packedTotal;
  }).finally(() => { rollups.delete(t); });
  rollups.set(t, run);
  return run;
}

/** Schedule an asynchronous public pack rollup whenever live `mailbox_ops` reached `PUBLIC_PACK_OPS`. */
export function schedulePublicPackRollup(t: Tendril, state: ControlState): void {
  if (state.genesis.privateLog || !t.env.FILES || rollups.has(t)) return;
  const live = t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops WHERE log_id = ? AND LENGTH(raw) > 0', state.logId)?.n ?? 0;
  if (live < PUBLIC_PACK_OPS) return;
  t.ctx.waitUntil(maybeRollupPublicPacks(t, state).catch(() => 0));
}

/** Read and verify an immutable pack before serving its signed operation bytes through sync. */
export async function readPublicPackOps(t: Tendril, logId: string, pack: PublicPackEntry): Promise<Map<string, Uint8Array>> {
  const object = await t.env.FILES?.get(`t/${t.tid}/public-packs/${pack.hash}`);
  if (!object || object.size !== pack.bytes) throw new HttpError(503, 'public_pack_unavailable');
  const raw = new Uint8Array(await object.arrayBuffer());
  if (await sha256Hex(raw) !== pack.hash) throw new HttpError(503, 'public_pack_invalid');
  const decoded = decodeRecord<{ format: string; logId: string; firstSeq: number; lastSeq: number; ops: Uint8Array[] }>(raw);
  if (decoded.format !== PUBLIC_PACK_FORMAT || decoded.logId !== logId || decoded.firstSeq !== pack.firstSeq ||
      decoded.lastSeq !== pack.lastSeq || !Array.isArray(decoded.ops) || decoded.ops.length !== pack.count) {
    throw new HttpError(503, 'public_pack_invalid');
  }
  return new Map(decoded.ops.map(bytes => [bytesToHex(operationIdDigest(decodeSignedOperation(bytes).coreBytes)), bytes]));
}

/** Replay limits are separate from the amount of hot mailbox storage. */
export const PUBLIC_REPLAY_LIMITS = Object.freeze({ bytes: 24 * 1024 * 1024, operations: 8192 });
const PUBLIC_REPLAY_PAGE = 64;

interface PublicReplayRow {
  seq: number;
  op_id: string;
  author: string;
  author_ts: number;
  raw: ArrayBuffer | Uint8Array;
}

/**
 * Read only the author-time interval the caller will replay. SQLite's arrival sequence is used
 * solely to page safely and find packs. Missing selected bodies fail closed, even for tombstones.
 */
export async function readPublicMailboxOps(
  t: Tendril,
  logId: string,
  options: { afterMs?: number; throughMs?: number } = {},
): Promise<Array<Omit<PublicReplayRow, 'raw'> & { raw: Uint8Array }>> {
  const args: Array<string | number> = [logId];
  let range = 'log_id = ?';
  if (options.afterMs !== undefined) { range += ' AND author_ts > ?'; args.push(options.afterMs); }
  if (options.throughMs !== undefined) { range += ' AND author_ts <= ?'; args.push(options.throughMs); }
  const shape = t.db.one<{ n: number; bytes: number; last: number }>(
    `SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(raw)), 0) AS bytes, COALESCE(MAX(seq), 0) AS last FROM mailbox_ops WHERE ${range}`,
    ...args,
  );
  const tooLarge = () => new HttpError(413, 'public_history_too_large',
    'The requested public replay exceeds the hosted budget. Advance a notarized frontier or replay the history on a local peer.');
  if (!shape || shape.n === 0) return [];
  if (shape.n > PUBLIC_REPLAY_LIMITS.operations || shape.bytes > PUBLIC_REPLAY_LIMITS.bytes) throw tooLarge();

  const packs = listPublicPacks(t);
  const out: Array<Omit<PublicReplayRow, 'raw'> & { raw: Uint8Array }> = [];
  let cursor = 0, packIndex = 0, bytes = 0;
  let loaded: Map<string, Uint8Array> | undefined;
  while (cursor < shape.last) {
    const page = t.db.all<PublicReplayRow>(
      `SELECT seq, op_id, author, author_ts, raw FROM mailbox_ops WHERE ${range} AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?`,
      ...args, cursor, shape.last, PUBLIC_REPLAY_PAGE,
    );
    if (page.length === 0) break;
    for (const row of page) {
      cursor = row.seq;
      let raw: Uint8Array | undefined = asBytes(row.raw);
      if (raw.byteLength === 0) {
        while (packIndex < packs.length && packs[packIndex]!.lastSeq < row.seq) {
          packIndex++;
          loaded = undefined;
        }
        const pack = packs[packIndex];
        if (pack && pack.firstSeq <= row.seq) {
          loaded ??= await readPublicPackOps(t, logId, pack);
          raw = loaded.get(row.op_id);
        } else {
          raw = undefined;
        }
      }
      if (raw === undefined) throw new HttpError(409, 'public_history_incomplete',
        'The host is missing a signed operation needed for this replay. Use a peer that retains the operation.');
      bytes += raw.byteLength;
      if (bytes > PUBLIC_REPLAY_LIMITS.bytes) throw tooLarge();
      out.push({ ...row, raw });
    }
  }
  if (out.length !== shape.n) throw new HttpError(409, 'public_history_changed', 'Public history changed during replay. Retry the request.');
  return out;
}

/** Serve one immutable public fact pack (`GET _tendril/public/pack/<sha256>`). */
export async function handlePublicPack(t: Tendril, req: Request, principal: Principal, hash: string): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed');
  if (!t.env.FILES) throw new HttpError(503, 'storage_unavailable', 'Pack storage is unavailable');
  if (!isHex32(hash)) throw new HttpError(400, 'invalid_pack_hash');
  const state = await readControlState(t);
  if (!state) throw new HttpError(409, 'application_uninitialized');
  if (state.genesis.privateLog) throw new HttpError(404, 'not_found');
  requirePrincipalRole(t, state, principal, 'read');
  const pack = listPublicPacks(t).find(p => p.hash === hash);
  if (!pack) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  const isPublicRead = state.control.roster.openRead;
  const etag = `"${hash}"`;
  const headers = new Headers({
    'Content-Type': 'application/octet-stream',
    'Cache-Control': isPublicRead ? 'public, max-age=31536000, immutable' : 'private, max-age=31536000, immutable',
    'ETag': etag,
    'X-Content-Type-Options': 'nosniff',
  });
  if (etagMatches(req.headers.get('If-None-Match'), etag)) return new Response(null, { status: 304, headers });
  if (req.method === 'HEAD') {
    headers.set('Content-Length', String(pack.bytes));
    return new Response(null, { status: 200, headers });
  }
  const obj = await immutableObject(t.env, `t/${t.tid}/public-packs/${hash}`, { context: t.ctx });
  if (!obj) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  const len = obj.headers.get('Content-Length');
  if (len) headers.set('Content-Length', len);
  return new Response(obj.body, { status: 200, headers });
}

/**
 * Edge-cacheable public read feed (`GET _tendril/public/feed?sinceSeq=<n>&sinceControl=<rev>`):
 * returns the latest snapshot pointer, immutable pack manifest, and the small uncompacted tail,
 * with `Cache-Control: public, max-age=2, stale-while-revalidate=10` on public-read pages so
 * thousands of passive viewers coalesce onto the edge cache instead of waking the DO per viewer.
 */
export async function handlePublicFeed(t: Tendril, req: Request, url: URL, principal: Principal): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed');
  const state = await readControlState(t);
  if (!state) throw new HttpError(409, 'application_uninitialized');
  if (state.genesis.privateLog) throw new HttpError(404, 'not_found', 'Public feed is only available on unencrypted public logs');
  requirePrincipalRole(t, state, principal, 'read');

  const sinceSeqRaw = url.searchParams.get('sinceSeq');
  const cursor = sinceSeqRaw === null ? 0 : Number(sinceSeqRaw);
  const sinceSeq = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
  const sinceControl = url.searchParams.get('sinceControl') ?? '';
  const controlRevision = hostRevision(t, 'c');
  const mailboxRevision = hostRevision(t, 'm');

  const snap = servedSnapshotMeta(t, state);
  const allPacks = listPublicPacks(t);
  const packs = sinceSeq > 0 ? allPacks.filter(p => p.lastSeq > sinceSeq) : allPacks;

  const blocked = new Set(state.control.roster.blockedAuthors);
  const tailRows = t.db.all<{ seq: number; author: string; log_id: string; raw: ArrayBuffer | Uint8Array }>(
    'SELECT seq, author, log_id, raw FROM mailbox_ops WHERE LENGTH(raw) > 0 AND seq > ? ORDER BY seq ASC LIMIT 513',
    sinceSeq,
  );
  let tailSeq = sinceSeq;
  const more = tailRows.length > 512;
  if (!more) for (const p of packs) if (p.lastSeq > tailSeq) tailSeq = p.lastSeq;
  const tailOps: string[] = [];
  for (const row of tailRows.slice(0, 512)) {
    if (row.seq > tailSeq) tailSeq = row.seq;
    if (row.log_id === state.logId && blocked.has(row.author)) continue;
    tailOps.push(bytesToBase64(asBytes(row.raw)));
  }

  const includeControl = sinceControl === '' || sinceControl !== controlRevision;
  const controlOps = includeControl
    ? t.db.all<{ raw: ArrayBuffer | Uint8Array }>('SELECT raw FROM control_ops ORDER BY author_ts ASC, op_id ASC')
        .map(row => bytesToBase64(asBytes(row.raw)))
    : null;

  const isPublicRead = state.control.roster.openRead;
  const etag = `W/"${controlRevision}-${mailboxRevision}-${snap?.hash?.slice(0, 12) ?? '0'}-${sinceSeq}-${includeControl ? 1 : 0}-${tailSeq}"`;
  const headers: Record<string, string> = {
    'Cache-Control': isPublicRead ? 'public, max-age=2, stale-while-revalidate=10' : 'private, no-cache',
    'ETag': etag,
    'X-Content-Type-Options': 'nosniff',
  };
  if (etagMatches(req.headers.get('If-None-Match'), etag)) {
    return new Response(null, { status: 304, headers });
  }
  const body = {
    logId: state.logId,
    stateRoot: state.control.stateRoot,
    historyDigest: state.control.historyDigest,
    controlRevision,
    mailboxRevision,
    snapshot: snap ? { hash: snap.hash, opCount: snap.opCount, stateRoot: snap.stateRoot, historyDigest: snap.historyDigest, size: snap.size } : null,
    packs,
    tailSeq,
    tailOps,
    ...(more ? { more: true } : {}),
    ...(controlOps === null ? {} : { controlOps }),
  };
  const resHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  };
  return new Response(req.method === 'HEAD' ? null : JSON.stringify(body), { status: 200, headers: resHeaders });
}
