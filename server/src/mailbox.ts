/**
 * Blind store-and-forward mailbox.
 *
 * Private logs: opaque AEAD envelopes only (`mailbox_envelopes`). Public logs:
 * Ed25519-verified public application ops (`mailbox_ops`) and their public CAS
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
 * sync (and admission) on every large page. A stored checkpoint tombstones the
 * envelopes it covers the same way (`app-snapshot.ts`). The host then holds only
 * recent history; devices get older history from a checkpoint or from peers,
 * and the page reports the trim (`mailboxUsage().trimmed`, `hostStorage`).
 * Public CAS nodes are not reconciled by id list and are deleted when evicted.
 */
import { bytesToHex, hexToBytes } from '@chronolog/authority';
import {
  ANONYMOUS_AUTHOR, decodeEncryptedEnvelope, encryptedEnvelopeDigest, envelopeMailboxSigningBytes, verifyEd25519Sync,
} from '@chronolog/peer-session/kernel';
import { participantIdentity, type Principal } from './access';
import { asBytes, blob, type CasNodeInput } from './bytes';
import { canWrite, reachedEpoch, type ControlState } from './control-state';
import { notifyDiscoveryWatchers } from './discovery';
import { notifyMcpSyncWatchers } from './publication-watch';
import type { Tendril } from './tendril';

export const MAILBOX_LIMITS = Object.freeze({
  items: 4096,
  itemBytes: 256 * 1024,
  totalBytes: 16 * 1024 * 1024,
  casItems: 2048,
  casBytes: 16 * 1024 * 1024,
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

/** Live (non-tombstone) rows of `table`: an evicted or checkpoint-covered row keeps its id with zero bytes. */
const LIVE: Record<Table, string> = { mailbox_envelopes: 'LENGTH(raw) > 0', mailbox_ops: 'LENGTH(raw) > 0', mailbox_cas: '1' };
/** Rows reconciled by id list are tombstoned when evicted; CAS (fetched by hash on demand) is deleted. */
const TOMBSTONED: Record<Table, boolean> = { mailbox_envelopes: true, mailbox_ops: true, mailbox_cas: false };
const TRIMMED_KEY = 'mailbox_trimmed';

function usage(t: Tendril, table: Table, uploader?: string): { n: number; bytes: number } {
  const column = BYTES_COLUMN[table];
  const row = uploader === undefined
    ? t.db.one<{ n: number; bytes: number }>(`SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(${column})), 0) AS bytes FROM ${table} WHERE ${LIVE[table]}`)
    : t.db.one<{ n: number; bytes: number }>(`SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(${column})), 0) AS bytes FROM ${table} WHERE ${LIVE[table]} AND uploader = ?`, uploader);
  return { n: row?.n ?? 0, bytes: row?.bytes ?? 0 };
}

/**
 * One store call's quota ledger: live usage read once (inside the caller's synchronous
 * transaction, so no other write interleaves), then advanced for every row stored or evicted. Exact,
 * and O(1) per item plus one indexed lookup per eviction, instead of a table scan per item.
 */
class QuotaLedger {
  private readonly total: { n: number; bytes: number };
  private readonly own: { n: number; bytes: number } | null;
  private trimmed = 0;
  private readonly shareItems: number;
  private readonly shareBytes: number;
  constructor(private readonly t: Tendril, private readonly table: Table, private readonly writer: MailboxWriter,
    private readonly maxItems: number, private readonly maxBytes: number, private readonly order = 'seq ASC',
    share?: { readonly maxItems: number; readonly maxBytes: number }) {
    this.total = usage(t, table);
    this.own = writer.owner ? null : usage(t, table, writer.uploader);
    this.shareItems = share?.maxItems ?? Math.floor(maxItems / 2);
    this.shareBytes = share?.maxBytes ?? Math.floor(maxBytes / 2);
  }
  private overShare(size: number): boolean {
    return this.own !== null && (this.own.n + 1 > this.shareItems || this.own.bytes + size > this.shareBytes);
  }
  private overTotal(size: number): boolean { return this.total.n + 1 > this.maxItems || this.total.bytes + size > this.maxBytes; }
  /** Evict the oldest live row (of this uploader when `own`) as a tombstone, or delete it (CAS). False when none is left. */
  private evict(own: boolean): boolean {
    const { t, table } = this, column = BYTES_COLUMN[table];
    const victim = own
      ? t.db.one<{ seq: number; size: number; uploader: string }>(`SELECT seq, LENGTH(${column}) AS size, uploader FROM ${table} WHERE ${LIVE[table]} AND uploader = ? ORDER BY seq ASC LIMIT 1`, this.writer.uploader)
      : t.db.one<{ seq: number; size: number; uploader: string }>(`SELECT seq, LENGTH(${column}) AS size, uploader FROM ${table} WHERE ${LIVE[table]} ORDER BY ${this.order} LIMIT 1`);
    if (!victim) return false;
    if (TOMBSTONED[table]) t.db.run(`UPDATE ${table} SET ${column} = X'' WHERE seq = ?`, victim.seq);
    else t.db.run(`DELETE FROM ${table} WHERE seq = ?`, victim.seq);
    this.total.n--; this.total.bytes -= victim.size;
    if (this.own && victim.uploader === this.writer.uploader) { this.own.n--; this.own.bytes -= victim.size; }
    this.trimmed++;
    return true;
  }
  /** Make room for one `size`-byte row (first within the uploader's share, then the total). False only when it cannot fit at all. */
  makeRoom(size: number): boolean {
    if (size > this.maxBytes || (this.own && size > this.shareBytes)) return false;
    while (this.overShare(size)) if (!this.evict(true)) return false;
    while (this.overTotal(size)) if (!this.evict(false)) return false;
    return true;
  }
  add(size: number): void {
    this.total.n++; this.total.bytes += size;
    if (this.own) { this.own.n++; this.own.bytes += size; }
  }
  /** Record this call's evictions (same transaction). */
  finish(): void {
    if (!this.trimmed || !TOMBSTONED[this.table]) return;
    const value = this.t.db.get<Record<string, number>>(TRIMMED_KEY, {});
    this.t.db.set(TRIMMED_KEY, { ...value, [this.table]: (value[this.table] ?? 0) + this.trimmed });
  }
}

/** The private mailbox's live usage against its limits, and how many envelopes eviction trimmed (sync meta, page status). */
export function mailboxUsage(t: Tendril): { items: number; bytes: number; maxItems: number; maxBytes: number; full: boolean; trimmed: number } {
  const live = usage(t, 'mailbox_envelopes');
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
      if (!verifyKey || !(env.mailboxTag instanceof Uint8Array) || env.mailboxTag.length !== 64 ||
        !verifyEd25519Sync(hexToBytes(verifyKey), envelopeMailboxSigningBytes(env), env.mailboxTag)) { refuse('signature'); continue; }
    }
    if (!foreignTarget && author !== ANONYMOUS_HEX && !canWrite(state, author)) { refuse('auth'); continue; }
    if (!quota.makeRoom(raw.byteLength)) { refuse('quota'); continue; }
    quota.add(raw.byteLength);
    t.db.run('INSERT INTO mailbox_envelopes(seq, digest, op_id, epoch, author, uploader, raw, stored_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
      nextSeq(t), digest, bytesToHex(env.opId), env.epoch, author, writer.uploader, blob(raw), now);
    added.push(digest);
  }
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
  /** Verified against `$admission.capabilityPolicy` (`chronolog/capability-attestation/v1`) without requiring `$admission.members`. */
  readonly attestedWrite?: boolean;
}

/** Per-author mailbox share for anonymous `openWrite` contributors (prevents one anonymous writer from evicting everyone else). */
const ANONYMOUS_AUTHOR_SHARE = Object.freeze({
  maxItems: Math.max(64, Math.floor(MAILBOX_LIMITS.items / 16)),
  maxBytes: Math.max(256 * 1024, Math.floor(MAILBOX_LIMITS.totalBytes / 16)),
});

/** Store signature-verified public application ops for a public log. Synchronous. */
export function storeMailboxOps(t: Tendril, state: ControlState, ops: readonly VerifiedMailboxOp[], writer: MailboxWriter): MailboxStoreResult {
  const added: string[] = [], known: string[] = [], refused: MailboxRefusal[] = [];
  if (state.genesis.privateLog) return { added, known, rejected: ops.length, refused: ops.map(op => ({ id: op.opId, reason: 'policy' as const })) };
  const now = t.now();
  const perAuthorPublic = !writer.owner && writer.uploader.startsWith('public:');
  const ledgers = new Map<string, QuotaLedger>();
  const ledgerFor = (uploader: string): QuotaLedger => {
    let ledger = ledgers.get(uploader);
    if (!ledger) {
      const effectiveWriter = perAuthorPublic ? { uploader, owner: false } : writer;
      ledger = new QuotaLedger(
        t,
        'mailbox_ops',
        effectiveWriter,
        MAILBOX_LIMITS.items,
        MAILBOX_LIMITS.totalBytes,
        'seq ASC',
        perAuthorPublic ? ANONYMOUS_AUTHOR_SHARE : undefined,
      );
      ledgers.set(uploader, ledger);
    }
    return ledger;
  };
  for (const op of ops) {
    if (t.db.one('SELECT 1 AS x FROM mailbox_ops WHERE op_id = ?', op.opId)) { known.push(op.opId); continue; }
    if (op.logId === state.logId && !op.attestedWrite && !canWrite(state, op.author)) { refused.push({ id: op.opId, reason: 'auth' }); continue; }
    if (op.raw.byteLength > MAILBOX_LIMITS.itemBytes) { refused.push({ id: op.opId, reason: 'size' }); continue; }
    const effectiveUploader = perAuthorPublic ? `public-author:${op.author}` : writer.uploader;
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

/** All stored mailbox rows for one replica-side consumer (hosted MCP), in storage order. */
export function listMailboxEnvelopeRows(t: Tendril): Array<{ digest: string; epoch: number; author: string; raw: Uint8Array }> {
  return t.db.all<{ digest: string; epoch: number; author: string; raw: ArrayBuffer }>('SELECT digest, epoch, author, raw FROM mailbox_envelopes WHERE LENGTH(raw) > 0 ORDER BY seq')
    .map(r => ({ digest: r.digest, epoch: r.epoch, author: r.author, raw: asBytes(r.raw) }));
}

export function listMailboxOpRows(t: Tendril): Array<{ op_id: string; author: string; raw: Uint8Array }> {
  return t.db.all<{ op_id: string; author: string; raw: ArrayBuffer }>('SELECT op_id, author, raw FROM mailbox_ops WHERE LENGTH(raw) > 0 ORDER BY author_ts, op_id')
    .map(r => ({ op_id: r.op_id, author: r.author, raw: asBytes(r.raw) }));
}

export function listMailboxCasRows(t: Tendril): Array<{ hash: string; bytes: Uint8Array }> {
  return t.db.all<{ hash: string; bytes: ArrayBuffer }>('SELECT hash, bytes FROM mailbox_cas ORDER BY seq')
    .map(r => ({ hash: r.hash, bytes: asBytes(r.bytes) }));
}
