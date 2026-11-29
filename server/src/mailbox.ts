/**
 * Blind store-and-forward mailbox.
 *
 * Private logs: opaque AEAD envelopes only (`mailbox_envelopes`). Public logs:
 * Ed25519-verified public application ops (`mailbox_ops`) and their public CAS
 * nodes (`mailbox_cas`). Every writer (sync-v3 through `sync-store.ts`, which
 * hosted MCP shares) stores through the synchronous functions here, so
 * validation, quota and insert happen without an intervening await.
 *
 * Every stored row gets a monotonically increasing `seq` from one counter,
 * which orders eviction. Readers reconcile by fact id (sync-v3).
 *
 * Quotas: each uploader (authenticated route: account, agent or public link)
 * may hold at most half of the mailbox; the page owner is limited only by the
 * total. A full mailbox evicts oldest rows first (envelopes from epochs before
 * the latest stored snapshot go first), so it never wedges.
 */
import { bytesToHex, decodeRecord, hexToBytes } from '@chronolog/authority';
import {
  ANONYMOUS_AUTHOR, decodeCasNode, decodeEncryptedEnvelope, encryptedEnvelopeDigest, envelopeMailboxSigningBytes, verifyEd25519Sync,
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

function usage(t: Tendril, table: Table, uploader?: string): { n: number; bytes: number } {
  const column = BYTES_COLUMN[table];
  const row = uploader === undefined
    ? t.db.one<{ n: number; bytes: number }>(`SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(${column})), 0) AS bytes FROM ${table}`)
    : t.db.one<{ n: number; bytes: number }>(`SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(${column})), 0) AS bytes FROM ${table} WHERE uploader = ?`, uploader);
  return { n: row?.n ?? 0, bytes: row?.bytes ?? 0 };
}

/**
 * Make room for one `size`-byte row: first within the uploader's share, then
 * within the total. Returns false only when a single row cannot fit at all.
 */
function makeRoom(t: Tendril, table: Table, writer: MailboxWriter, size: number, maxItems: number, maxBytes: number, defaultGroupOnly = true): boolean {
  if (size > maxBytes) return false;
  const evict = (where: string, args: unknown[], fits: () => boolean, order = 'seq ASC') => {
    while (!fits()) {
      const victim = t.db.one<{ seq: number }>(`SELECT seq FROM ${table} ${where} ORDER BY ${order} LIMIT 1`, ...args);
      if (!victim) return;
      t.db.run(`DELETE FROM ${table} WHERE seq = ?`, victim.seq);
    }
  };
  if (!writer.owner) {
    const share = { items: Math.floor(maxItems / 2), bytes: Math.floor(maxBytes / 2) };
    evict('WHERE uploader = ?', [writer.uploader], () => {
      const own = usage(t, table, writer.uploader);
      return own.n + 1 <= share.items && own.bytes + size <= share.bytes;
    });
  }
  // The materialized snapshot covers the default key group only, and every key group counts
  // its epochs independently. Envelopes older than the snapshot epoch are evicted first only
  // while the log has no other key group, whose epoch numbers would be meaningless here.
  const snapshotEpoch = table === 'mailbox_envelopes' && defaultGroupOnly ? t.db.get<{ epoch: number } | null>('latest_snapshot', null)?.epoch ?? -1 : -1;
  evict('', [], () => {
    const all = usage(t, table);
    return all.n + 1 <= maxItems && all.bytes + size <= maxBytes;
  }, snapshotEpoch >= 0 ? `(epoch < ${Math.trunc(snapshotEpoch)}) DESC, seq ASC` : 'seq ASC');
  return true;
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
  const groups = (state.control.topics.$keys as { groups?: Record<string, unknown> } | null)?.groups ?? {};
  const defaultGroupOnly = Object.keys(groups).every(name => name === 'default');
  for (const raw of raws) {
    let env;
    try { env = decodeEncryptedEnvelope(raw); } catch { throw new MailboxInputError('mailbox_envelope_invalid'); }
    const foreignTarget = bytesToHex(env.logId) !== state.logId;
    const digest = bytesToHex(encryptedEnvelopeDigest(raw));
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
    if (!makeRoom(t, 'mailbox_envelopes', writer, raw.byteLength, MAILBOX_LIMITS.items, MAILBOX_LIMITS.totalBytes, defaultGroupOnly)) { refuse('quota'); continue; }
    t.db.run('INSERT INTO mailbox_envelopes(seq, digest, op_id, epoch, author, uploader, raw, stored_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
      nextSeq(t), digest, bytesToHex(env.opId), env.epoch, author, writer.uploader, blob(raw), now);
    added.push(digest);
  }
  if (added.length) changed(t, true);
  return { added, known, rejected: refused.length, refused };
}

export interface VerifiedMailboxOp { readonly opId: string; readonly author: string; readonly authorTs: number; readonly raw: Uint8Array; readonly foreignTarget: boolean }

/** Store signature-verified public application ops for a public log. Synchronous. */
export function storeMailboxOps(t: Tendril, state: ControlState, ops: readonly VerifiedMailboxOp[], writer: MailboxWriter): MailboxStoreResult {
  const added: string[] = [], known: string[] = [], refused: MailboxRefusal[] = [];
  if (state.genesis.privateLog) return { added, known, rejected: ops.length, refused: ops.map(op => ({ id: op.opId, reason: 'policy' as const })) };
  const now = t.now();
  for (const op of ops) {
    if (t.db.one('SELECT 1 AS x FROM mailbox_ops WHERE op_id = ?', op.opId)) { known.push(op.opId); continue; }
    if (!op.foreignTarget && !canWrite(state, op.author)) { refused.push({ id: op.opId, reason: 'auth' }); continue; }
    if (op.raw.byteLength > MAILBOX_LIMITS.itemBytes) { refused.push({ id: op.opId, reason: 'size' }); continue; }
    if (!makeRoom(t, 'mailbox_ops', writer, op.raw.byteLength, MAILBOX_LIMITS.items, MAILBOX_LIMITS.totalBytes)) { refused.push({ id: op.opId, reason: 'quota' }); continue; }
    t.db.run('INSERT INTO mailbox_ops(seq, op_id, author, author_ts, uploader, raw, stored_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
      nextSeq(t), op.opId, op.author, op.authorTs, writer.uploader, blob(op.raw), now);
    added.push(op.opId);
  }
  if (added.length) changed(t, false);
  return { added, known, rejected: refused.length, refused };
}

/**
 * Detect `TopicKernel.hashSeenOpsSet` blobs (canonical CBOR arrays of
 * `"public:<author>:<opId>"` / `"encrypted:<author>:<opId>"` strings), which are
 * never dereferenced from CAS and must never persist on the blind host.
 */
export function isSeenOpsCasBlob(encoded: Uint8Array): boolean {
  try {
    const node = decodeCasNode(encoded);
    if (node.links.length !== 0 || node.bytes.length === 0) return false;
    const payload = decodeRecord<unknown>(node.bytes);
    if (!Array.isArray(payload) || payload.length === 0) return false;
    return payload.every(item => typeof item === 'string' && /^(?:public|encrypted):[0-9a-f]{64}:/.test(item));
  } catch {
    return false;
  }
}

/** Store hash-verified public CAS nodes for a public log. Synchronous. */
export function storeMailboxCas(t: Tendril, state: ControlState, nodes: readonly CasNodeInput[], writer: MailboxWriter): MailboxStoreResult {
  const added: string[] = [], known: string[] = [], refused: MailboxRefusal[] = [];
  if (state.genesis.privateLog) return { added, known, rejected: nodes.length, refused: nodes.map(node => ({ id: node.hash, reason: 'policy' as const })) };
  const now = t.now();
  for (const node of nodes) {
    if (t.db.one('SELECT 1 AS x FROM mailbox_cas WHERE hash = ?', node.hash) || t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', node.hash)) {
      known.push(node.hash); continue;
    }
    if (isSeenOpsCasBlob(node.bytes)) { refused.push({ id: node.hash, reason: 'policy' }); continue; }
    if (!makeRoom(t, 'mailbox_cas', writer, node.bytes.byteLength, MAILBOX_LIMITS.casItems, MAILBOX_LIMITS.casBytes)) { refused.push({ id: node.hash, reason: 'size' }); continue; }
    t.db.run('INSERT INTO mailbox_cas(seq, hash, uploader, bytes, stored_at) VALUES(?, ?, ?, ?, ?)',
      nextSeq(t), node.hash, writer.uploader, blob(node.bytes), now);
    added.push(node.hash);
  }
  if (added.length) changed(t, false);
  return { added, known, rejected: refused.length, refused };
}

/** All stored mailbox rows for one replica-side consumer (hosted MCP), in storage order. */
export function listMailboxEnvelopeRows(t: Tendril): Array<{ digest: string; epoch: number; author: string; raw: Uint8Array }> {
  return t.db.all<{ digest: string; epoch: number; author: string; raw: ArrayBuffer }>('SELECT digest, epoch, author, raw FROM mailbox_envelopes ORDER BY seq')
    .map(r => ({ digest: r.digest, epoch: r.epoch, author: r.author, raw: asBytes(r.raw) }));
}

export function listMailboxOpRows(t: Tendril): Array<{ op_id: string; author: string; raw: Uint8Array }> {
  return t.db.all<{ op_id: string; author: string; raw: ArrayBuffer }>('SELECT op_id, author, raw FROM mailbox_ops ORDER BY author_ts, op_id')
    .map(r => ({ op_id: r.op_id, author: r.author, raw: asBytes(r.raw) }));
}

export function listMailboxCasRows(t: Tendril): Array<{ hash: string; bytes: Uint8Array }> {
  return t.db.all<{ hash: string; bytes: ArrayBuffer }>('SELECT hash, bytes FROM mailbox_cas ORDER BY seq')
    .map(r => ({ hash: r.hash, bytes: asBytes(r.bytes) }));
}
