/**
 * Blind store-and-forward mailbox.
 *
 * Private logs: opaque AEAD envelopes only (`mailbox_envelopes`). Public logs:
 * ML-DSA-65-verified public application ops (`mailbox_ops`) and their public CAS
 * nodes (`mailbox_cas`). Every writer (sync-v3 through `sync-store.ts`, which
 * hosted MCP shares) stores through the synchronous functions here, so
 * validation, quota and insert happen without an intervening await.
 *
 * Every stored row gets a monotonically increasing `seq` from one counter.
 * Readers reconcile by fact id (sync-v3).
 *
 * Quotas: each uploader (authenticated route: account, agent or public link)
 * may hold at most half of the mailbox; the page owner is limited only by the
 * total. A full mailbox evicts its oldest rows (envelopes from epochs before the
 * latest stored snapshot first), so new updates always reach the host. An
 * evicted envelope or public op is not deleted but emptied (`raw` = zero bytes, a
 * tombstone) and stays listed as held by sync (`sync-store.ts listScopeIds`):
 * deleting it made every full replica, which still holds it, offer it again in
 * the next reconcile, which evicted another, a livelock that starved control
 * sync (and admission) on every large page. A stored checkpoint moves the
 * envelopes it covers out the same way (`app-snapshot.ts`). The page object then
 * holds only recent history; devices get older history from a checkpoint, from the
 * history archive's segments or from peers, and the page reports what was dropped
 * (`mailboxUsage().trimmed`, `hostStorage`).
 * Eviction loses no history while the archive works: an evicted envelope or public
 * op is spilled (`spill = 1`, not counted by the quota) and the history archive
 * (`history-archive.ts`) writes it to an immutable R2 segment, keeping the row with
 * its bytes emptied and its segment's hash (`segment`). Only past `SPILL_MAX_BYTES`
 * (no R2, or a failing archive) does eviction drop bytes (a tombstone). On a public
 * log, older public ops are also archived proactively.
 * Public CAS nodes are not reconciled by id list and are deleted when evicted.
 */
import { bytesToHex, hexToBytes } from '@chronolog/authority';
import {
  ANONYMOUS_AUTHOR, decodeEncryptedEnvelope, encryptedEnvelopeDigest, envelopeMailboxSigningBytes, verifyMLDSA65Sync,
} from '@chronolog/peer-session/kernel';
import { participantIdentity, type Principal } from './access';
import { asBytes, blob, type CasNodeInput } from './bytes';
import { MAILBOX_SHARES } from './capacity';
import { advanceTableMemo, tableMemo } from './table-memo';
import { canWrite, reachedEpoch, type ControlState } from './control/state';
import { notifyDiscoveryWatchers } from './discovery';
import { notifyMcpSyncWatchers } from './publication-watch';
import type { Tendril } from './tendril';

/**
 * The page object's HOT mailbox (DO SQLite rows; older or evicted history spills to the archive's
 * R2 segments, history-archive.ts). Generous: hot rows cost only object storage, and the quota
 * ledger reads usage with indexed aggregates, never by loading rows. `itemBytes` admits large
 * multi-update operations (a sync request carries at most 8 MiB).
 */
export const MAILBOX_LIMITS = Object.freeze({
  items: 16_384,
  itemBytes: 1024 * 1024,
  totalBytes: 64 * 1024 * 1024,
  casItems: 8192,
  casBytes: 64 * 1024 * 1024,
});

const SEQ_KEY = 'mailbox_seq';
const ANONYMOUS_HEX = bytesToHex(ANONYMOUS_AUTHOR);

export interface MailboxWriter {
  /** Stable uploader identity (`participantIdentity().route`). */
  readonly uploader: string;
  /** The page owner is bounded only by the total quota. */
  readonly owner: boolean;
}

export function mailboxWriter(t: Tendril, principal: Principal): MailboxWriter {
  const uploader = participantIdentity(t, principal).route;
  const owner = t.db.get<string | null>('owner_account', null);
  return { uploader, owner: owner !== null && uploader === `account:${owner}` };
}

/** Why one offered mailbox item was not stored. */
export type MailboxRefusalReason = 'auth' | 'epoch' | 'signature' | 'size' | 'quota' | 'policy';
export interface MailboxRefusal { readonly id: string; readonly reason: MailboxRefusalReason }

export interface MailboxStoreResult {
  /** Newly stored identities. */
  readonly added: string[];
  /** Identities already stored (accepted earlier, possibly from another uploader). */
  readonly known: string[];
  /** Items refused by authorization, epoch, signature, size or policy checks. */
  readonly rejected: number;
  /** Each refused item and why. */
  readonly refused: MailboxRefusal[];
}

function nextSeq(t: Tendril): number {
  const seq = t.db.get<number>(SEQ_KEY, 0) + 1;
  t.db.set(SEQ_KEY, seq);
  return seq;
}

type Table = 'mailbox_envelopes' | 'mailbox_ops' | 'mailbox_cas';
const BYTES_COLUMN: Record<Table, string> = { mailbox_envelopes: 'raw', mailbox_ops: 'raw', mailbox_cas: 'bytes' };

/**
 * Live rows of `table` (what the quota counts): rows with bytes that are not spilled. An evicted
 * or checkpoint-covered row is spilled (`spill = 1`: bytes kept only until the history archive
 * writes them to a segment, then emptied) or, past the spill budget, a tombstone (zero bytes).
 * Either way it keeps its id.
 */
const LIVE: Record<Table, string> = { mailbox_envelopes: 'LENGTH(raw) > 0 AND spill = 0', mailbox_ops: 'LENGTH(raw) > 0 AND spill = 0', mailbox_cas: '1' };
/** Rows reconciled by id list are spilled or tombstoned when evicted; CAS (fetched by hash on demand) is deleted. */
const TOMBSTONED: Record<Table, boolean> = { mailbox_envelopes: true, mailbox_ops: true, mailbox_cas: false };
/**
 * Bytes evicted rows may wait in the page object for the history archive (per table). Past it (no
 * R2, or the archive keeps failing) an evicted row loses its bytes: the only way history is dropped.
 */
export const SPILL_MAX_BYTES = 32 * 1024 * 1024;
const TRIMMED_KEY = 'mailbox_trimmed';

/** The memo name of one share's live usage (`table-memo.ts`). */
const shareMemo = (where: string, params: readonly unknown[]) => `live\u0000${where}\u0000${params.map(String).join('\u0001')}`;

/**
 * Live rows and bytes of `table` matching `where` (one quota share). The aggregate scans, and is
 * billed for, every matching row, so it is memoized by the table's write generation and carried
 * across each store call's own writes by its ledger (`QuotaLedger.finish`).
 */
function liveUsage(t: Tendril, table: Table, where: string, params: readonly unknown[]): { n: number; bytes: number } {
  return tableMemo(t, table, shareMemo(where, params), () => {
    const row = t.db.one<{ n: number; bytes: number }>(
      `SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(${BYTES_COLUMN[table]})), 0) AS bytes FROM ${table} WHERE ${LIVE[table]} AND ${where}`, ...params);
    return { n: row?.n ?? 0, bytes: row?.bytes ?? 0 };
  });
}

/**
 * One nested share of a table's quota: rows whose uploader it `covers`, at most `maxItems` /
 * `maxBytes` of them live. When over, the oldest live row of `evictFrom` (itself, or a narrower
 * enclosing pool) is evicted (spilled to the history archive).
 */
interface Share {
  readonly memo: string;
  readonly covers: (uploader: string) => boolean;
  readonly where: string;
  readonly params: readonly unknown[];
  readonly maxItems: number;
  readonly maxBytes: number;
  usage: { n: number; bytes: number };
  evictFrom: Share;
}

function share(t: Tendril, table: Table, covers: Share['covers'], where: string, params: readonly unknown[], maxItems: number, maxBytes: number): Share {
  const live = liveUsage(t, table, where, params);
  const result = { memo: shareMemo(where, params), covers, where, params, maxItems: Math.floor(maxItems), maxBytes: Math.floor(maxBytes), usage: { ...live } } as Share;
  result.evictFrom = result;
  return result;
}

/**
 * The nested shares one uploader writes under (narrowest first, the whole table last), from the
 * capacity split (`MAILBOX_SHARES`): the owner writes under the whole table only; a participant
 * under its own `member` share; an anonymous author (`public-author:<key>`) under its own
 * `publicAuthor` share inside the one pooled `publicPool` all anonymous authors share, and evicts
 * only inside that pool (spilling to the history archive), so minting keys never buys more hot
 * space and never evicts member ops. The archive behind the pool is bounded by history closing:
 * open-write pages close history behind a member-signed checkpoint, and anonymous ops behind it
 * are evicted everywhere (`history-archive.ts`).
 */
function sharesOf(t: Tendril, table: Table, writer: MailboxWriter, maxItems: number, maxBytes: number): Share[] {
  const total = share(t, table, () => true, '1', [], maxItems, maxBytes);
  if (writer.owner) return [total];
  if (writer.uploader.startsWith(PUBLIC_AUTHOR)) {
    const pool = share(t, table, uploader => uploader.startsWith(PUBLIC_AUTHOR), PUBLIC_POOL_WHERE, [],
      maxItems * MAILBOX_SHARES.publicPool, maxBytes * MAILBOX_SHARES.publicPool);
    const own = share(t, table, uploader => uploader === writer.uploader, 'uploader = ?', [writer.uploader],
      Math.max(64, maxItems * MAILBOX_SHARES.publicAuthor), Math.max(256 * 1024, maxBytes * MAILBOX_SHARES.publicAuthor));
    total.evictFrom = pool;
    return [own, pool, total];
  }
  return [share(t, table, uploader => uploader === writer.uploader, 'uploader = ?', [writer.uploader], maxItems * MAILBOX_SHARES.member, maxBytes * MAILBOX_SHARES.member), total];
}
const PUBLIC_AUTHOR = 'public-author:';
const PUBLIC_POOL_WHERE = "uploader >= 'public-author:' AND uploader < 'public-author;'";
/** Whether a stored public op was uploaded through the anonymous pool. */
export const anonymousUploader = (uploader: string): boolean => uploader.startsWith(PUBLIC_AUTHOR);

/**
 * One store call's quota ledger for one uploader: live usage of its nested shares read once
 * (inside the caller's synchronous transaction, so no other write interleaves), then advanced
 * for every row stored or evicted. Exact, and O(1) per item plus one indexed lookup per eviction.
 */
class QuotaLedger {
  private trimmed = 0;
  /** The table's write generation before this ledger's writes, and how many it issued since. */
  readonly before: string;
  writes = 0;
  /** Rows this ledger evicted: spilled (bytes kept for the archive) or tombstoned (bytes gone). */
  readonly evicted: { seq: number; spilled: boolean }[] = [];
  /** Bytes spilled and waiting for the archive, read on the first eviction. */
  private spilledBytes: number | null = null;
  private readonly shares: Share[];
  constructor(private readonly t: Tendril, private readonly table: Table, writer: MailboxWriter,
    maxItems: number, maxBytes: number, private readonly order = 'seq ASC') {
    this.before = t.db.generation(table);
    this.shares = sharesOf(t, table, writer, maxItems, maxBytes);
  }
  /** Evict the oldest live row within `from` as a tombstone, or delete it (CAS). False when none is left. */
  private evict(from: Share): boolean {
    const { t, table } = this, column = BYTES_COLUMN[table];
    // The full ML-DSA uploader key is several KiB. Ordering an uploader-range scan by seq
    // sorts the whole pool for each eviction; the partial live index visits its oldest row.
    const index = table === 'mailbox_ops' && from.where === PUBLIC_POOL_WHERE ? ' INDEXED BY mailbox_ops_public_live' : '';
    const victim = t.db.one<{ seq: number; size: number; uploader: string }>(
      `SELECT seq, LENGTH(${column}) AS size, uploader FROM ${table}${index} WHERE ${LIVE[table]} AND ${from.where} ORDER BY ${from.where === '1' ? this.order : 'seq ASC'} LIMIT 1`, ...from.params);
    if (!victim) return false;
    if (TOMBSTONED[table]) {
      // The archive keeps evicted history (history-archive.ts): spill it for the next archive pass.
      this.spilledBytes ??= t.env.FILES
        ? t.db.one<{ n: number }>(`SELECT COALESCE(SUM(LENGTH(raw)), 0) AS n FROM ${table} WHERE spill = 1 AND LENGTH(raw) > 0`)?.n ?? 0
        : Infinity;
      if (this.spilledBytes + victim.size <= SPILL_MAX_BYTES) {
        t.db.run(`UPDATE ${table} SET spill = 1 WHERE seq = ?`, victim.seq);
        this.spilledBytes += victim.size;
        this.evicted.push({ seq: victim.seq, spilled: true });
      } else {
        t.db.run(`UPDATE ${table} SET ${column} = X'', spill = 0 WHERE seq = ?`, victim.seq);
        this.trimmed++;
        this.evicted.push({ seq: victim.seq, spilled: false });
      }
    } else {
      t.db.run(`DELETE FROM ${table} WHERE seq = ?`, victim.seq);
      this.trimmed++;
      this.evicted.push({ seq: victim.seq, spilled: false });
    }
    this.writes++;
    for (const s of this.shares) if (s.covers(victim.uploader)) { s.usage.n--; s.usage.bytes -= victim.size; }
    return true;
  }
  /** Make room for one `size`-byte row in every share, narrowest first. False only when it cannot fit at all. */
  makeRoom(size: number): boolean {
    for (const s of this.shares) {
      if (size > s.maxBytes) return false;
      while (s.usage.n + 1 > s.maxItems || s.usage.bytes + size > s.maxBytes) if (!this.evict(s.evictFrom)) return false;
    }
    return true;
  }
  /** Account for one row of `size` bytes the caller inserts right after (one write to the table). */
  add(size: number): void {
    for (const s of this.shares) { s.usage.n++; s.usage.bytes += size; }
    this.writes++;
  }
  /** Record this call's evictions (same transaction) and carry the shares' usage memos across its writes. */
  finish(): void {
    for (const s of this.shares) advanceTableMemo(this.t, this.table, s.memo, this.before, this.writes, () => ({ n: s.usage.n, bytes: s.usage.bytes }));
    if (!this.trimmed || !TOMBSTONED[this.table]) return;
    const value = this.t.db.get<Record<string, number>>(TRIMMED_KEY, {});
    this.t.db.set(TRIMMED_KEY, { ...value, [this.table]: (value[this.table] ?? 0) + this.trimmed });
  }
}

/** The private mailbox's live usage against its limits, and how many envelopes eviction trimmed (sync meta, page status). */
export function mailboxUsage(t: Tendril): { items: number; bytes: number; maxItems: number; maxBytes: number; full: boolean; trimmed: number } {
  // Reported in every mailbox reply: the whole-table share's memo (`liveUsage`).
  const live = liveUsage(t, 'mailbox_envelopes', '1', []);
  return { items: live.n, bytes: live.bytes, maxItems: MAILBOX_LIMITS.items, maxBytes: MAILBOX_LIMITS.totalBytes,
    full: live.n >= MAILBOX_LIMITS.items || live.bytes >= MAILBOX_LIMITS.totalBytes * 0.98,
    trimmed: t.db.get<Record<string, number>>(TRIMMED_KEY, {}).mailbox_envelopes ?? 0 };
}

function changed(t: Tendril, envelopes: boolean): void {
  notifyDiscoveryWatchers(t, 'm');
  if (envelopes) notifyMcpSyncWatchers(t);
}

export class MailboxInputError extends Error {
  constructor(readonly code: 'mailbox_envelope_invalid') { super(code); }
}

/**
 * Validate and store encrypted envelopes for a private log. Each envelope must
 * name an epoch this destination's key group has reached (`reachedEpoch`). A
 * `mailboxTag` is verified against that epoch's mailbox key (required for anonymous
 * authors and original operations following from another log). The latter prove
 * destination key possession; their original target and author are judged by the
 * replica's ordered admission, while local authors must hold write capability.
 * Synchronous: run it inside the
 * caller's transaction.
 */
export function storeMailboxEnvelopes(t: Tendril, state: ControlState, raws: readonly Uint8Array[], writer: MailboxWriter): MailboxStoreResult {
  const added: string[] = [], known: string[] = [], refused: MailboxRefusal[] = [];
  if (!state.genesis.privateLog) return { added, known, rejected: raws.length, refused: raws.map(raw => ({ id: bytesToHex(encryptedEnvelopeDigest(raw)), reason: 'policy' as const })) };
  const now = t.now();
  // Envelopes older than the snapshot epoch are evicted first only while the log has no other key
  // group (every key group counts its epochs independently; the snapshot covers the default one).
  const groups = (state.control.topics.$keys as { groups?: Record<string, unknown> } | null)?.groups ?? {};
  const snapshotEpoch = Object.keys(groups).every(name => name === 'default') ? t.db.get<{ epoch: number } | null>('latest_snapshot', null)?.epoch ?? -1 : -1;
  const addedSeqs: number[] = [];
  const quota = new QuotaLedger(t, 'mailbox_envelopes', writer, MAILBOX_LIMITS.items, MAILBOX_LIMITS.totalBytes,
    snapshotEpoch >= 0 ? `(epoch < ${Math.trunc(snapshotEpoch)}) DESC, seq ASC` : 'seq ASC');
  for (const raw of raws) {
    let env;
    try { env = decodeEncryptedEnvelope(raw); } catch { throw new MailboxInputError('mailbox_envelope_invalid'); }
    const foreignTarget = bytesToHex(env.logId) !== state.logId;
    const digest = bytesToHex(encryptedEnvelopeDigest(raw));
    // A tombstone (evicted, or covered by a checkpoint) is known too: replicas never re-offer it.
    if (t.db.one('SELECT 1 AS x FROM mailbox_envelopes WHERE digest = ?', digest)) { known.push(digest); continue; }
    const author = bytesToHex(env.author);
    const refuse = (reason: MailboxRefusalReason) => { refused.push({ id: digest, reason }); };
    if (raw.byteLength > MAILBOX_LIMITS.itemBytes) { refuse('size'); continue; }
    const group = env.group ?? 'default';
    if (!Number.isSafeInteger(env.epoch) || env.epoch < 0 || env.epoch > reachedEpoch(state, group)) { refuse('epoch'); continue; }
    const verifyKey = state.control.mailboxVerifyKeys?.[group]?.[String(env.epoch)];
    if (foreignTarget || env.mailboxTag !== undefined || author === ANONYMOUS_HEX) {
      if (!verifyKey || !(env.mailboxTag instanceof Uint8Array) || env.mailboxTag.length !== 3309 ||
        !verifyMLDSA65Sync(hexToBytes(verifyKey), envelopeMailboxSigningBytes(env), env.mailboxTag)) { refuse('signature'); continue; }
    }
    if (!foreignTarget && author !== ANONYMOUS_HEX && !canWrite(state, author, t.now())) { refuse('auth'); continue; }
    if (!quota.makeRoom(raw.byteLength)) { refuse('quota'); continue; }
    quota.add(raw.byteLength);
    const seq = nextSeq(t);
    t.db.run('INSERT INTO mailbox_envelopes(seq, digest, op_id, epoch, author, uploader, raw, stored_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
      seq, digest, bytesToHex(env.opId), env.epoch, author, writer.uploader, blob(raw), now);
    added.push(digest);
    addedSeqs.push(seq);
  }
  advanceEnvelopeMemos(t, quota, added, addedSeqs);
  quota.finish();
  if (added.length) changed(t, true);
  return { added, known, rejected: refused.length, refused };
}

export interface VerifiedMailboxOp {
  readonly opId: string;
  readonly author: string;
  readonly authorTs: number;
  readonly raw: Uint8Array;
  readonly logId: string;
}

/** Store signature-verified public application ops for a public log; the caller authorized each (`storeSyncFacts`). Synchronous. */
export function storeMailboxOps(t: Tendril, state: ControlState, ops: readonly VerifiedMailboxOp[], writer: MailboxWriter): MailboxStoreResult {
  const added: string[] = [], known: string[] = [], refused: MailboxRefusal[] = [];
  if (state.genesis.privateLog) return { added, known, rejected: ops.length, refused: ops.map(op => ({ id: op.opId, reason: 'policy' as const })) };
  const now = t.now();
  // Anonymous contributors write under per-author shares inside one pooled public share.
  const perAuthorPublic = !writer.owner && writer.uploader.startsWith('public:');
  const ledgers = new Map<string, QuotaLedger>();
  const ledgerFor = (uploader: string): QuotaLedger => {
    let ledger = ledgers.get(uploader);
    if (!ledger) ledgers.set(uploader, ledger = new QuotaLedger(t, 'mailbox_ops', { uploader, owner: writer.owner }, MAILBOX_LIMITS.items, MAILBOX_LIMITS.totalBytes));
    return ledger;
  };
  for (const op of ops) {
    if (t.db.one('SELECT 1 AS x FROM mailbox_ops WHERE op_id = ?', op.opId)) { known.push(op.opId); continue; }
    if (op.raw.byteLength > MAILBOX_LIMITS.itemBytes) { refused.push({ id: op.opId, reason: 'size' }); continue; }
    const effectiveUploader = perAuthorPublic ? `${PUBLIC_AUTHOR}${op.author}` : writer.uploader;
    const quota = ledgerFor(effectiveUploader);
    if (!quota.makeRoom(op.raw.byteLength)) { refused.push({ id: op.opId, reason: 'quota' }); continue; }
    quota.add(op.raw.byteLength);
    t.db.run('INSERT INTO mailbox_ops(seq, op_id, log_id, author, author_ts, uploader, raw, stored_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
      nextSeq(t), op.opId, op.logId, op.author, op.authorTs, effectiveUploader, blob(op.raw), now);
    added.push(op.opId);
  }
  for (const quota of ledgers.values()) quota.finish();
  if (added.length) changed(t, false);
  return { added, known, rejected: refused.length, refused };
}

/** Store hash-verified public CAS nodes for a public log. Synchronous. */
export function storeMailboxCas(t: Tendril, state: ControlState, nodes: readonly CasNodeInput[], writer: MailboxWriter): MailboxStoreResult {
  const added: string[] = [], known: string[] = [], refused: MailboxRefusal[] = [];
  if (state.genesis.privateLog) return { added, known, rejected: nodes.length, refused: nodes.map(node => ({ id: node.hash, reason: 'policy' as const })) };
  const now = t.now();
  const quota = new QuotaLedger(t, 'mailbox_cas', writer, MAILBOX_LIMITS.casItems, MAILBOX_LIMITS.casBytes);
  for (const node of nodes) {
    if (t.db.one('SELECT 1 AS x FROM mailbox_cas WHERE hash = ?', node.hash) || t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', node.hash)) {
      known.push(node.hash); continue;
    }
    if (!quota.makeRoom(node.bytes.byteLength)) { refused.push({ id: node.hash, reason: 'quota' }); continue; }
    quota.add(node.bytes.byteLength);
    t.db.run('INSERT INTO mailbox_cas(seq, hash, uploader, bytes, stored_at) VALUES(?, ?, ?, ?, ?)',
      nextSeq(t), node.hash, writer.uploader, blob(node.bytes), now);
    added.push(node.hash);
  }
  quota.finish();
  if (added.length) changed(t, false);
  return { added, known, rejected: refused.length, refused };
}

export function listMailboxCasRows(t: Tendril): Array<{ hash: string; bytes: Uint8Array }> {
  return t.db.all<{ hash: string; bytes: ArrayBuffer }>('SELECT hash, bytes FROM mailbox_cas ORDER BY seq')
    .map(r => ({ hash: r.hash, bytes: asBytes(r.bytes) }));
}

/** Memo names of values derived from `mailbox_envelopes` (computed in sync-store.ts and history-archive.ts). */
export const ENVELOPE_MEMOS = Object.freeze({
  /** Every envelope digest, tombstones included: a `FactIdSet`. */
  ids: 'ids',
  /** Servable envelopes (bytes kept) by digest, with their `seq`: a `Map<string, number>`. */
  servable: 'servable',
  /** Whether any envelope waits spilled for the history archive: a boolean. */
  spilled: 'spilled',
});

/**
 * Carry the envelope memos across one store call's writes (its inserts and its ledger's
 * evictions), so the next sync request does not rebuild them by scanning the table.
 */
function advanceEnvelopeMemos(t: Tendril, quota: QuotaLedger, added: readonly string[], seqs: readonly number[]): void {
  const table = 'mailbox_envelopes';
  // Evictions keep the id (a tombstone or spilled row is still known).
  advanceTableMemo<{ add(id: string): unknown }>(t, table, ENVELOPE_MEMOS.ids, quota.before, quota.writes, ids => {
    for (const id of added) ids.add(id);
    return ids;
  });
  advanceTableMemo<Map<string, number>>(t, table, ENVELOPE_MEMOS.servable, quota.before, quota.writes, servable => {
    // A tombstoned row stops being servable; a spilled one keeps its bytes until the archive pass.
    const gone = new Set(quota.evicted.filter(row => !row.spilled).map(row => row.seq));
    if (gone.size) for (const [digest, seq] of servable) if (gone.has(seq)) servable.delete(digest);
    added.forEach((digest, index) => servable.set(digest, seqs[index]!));
    return servable;
  });
  advanceTableMemo<boolean>(t, table, ENVELOPE_MEMOS.spilled, quota.before, quota.writes,
    spilled => spilled || quota.evicted.some(row => row.spilled));
}
