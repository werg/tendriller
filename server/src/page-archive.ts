/**
 * Page-object side of the page lifecycle (issue #168; see page-lifecycle.ts).
 *
 * Archived: every socket is closed and the page stops serving and syncing, but all host
 * data stays. An authenticated participant who opens it again restores it automatically
 * when the account has active headroom.
 *
 * Host data deleted: the page keeps a tombstone (its identity, links, grants, owner,
 * genesis and a publication pointer) and frees its log, envelopes, CAS, snapshots and
 * published files. The kept genesis pins the log id, so re-seeding is the ordinary sync:
 * every control op and envelope a peer pushes is verified against it, and a publisher
 * re-sends the publication. No data on any device is touched.
 *
 * All state lives in `meta` keys, so no Durable Object schema change is needed.
 */
import type { Tendril } from './tendril';
import { HttpError, json, readJson } from './http';
import { HOUR } from './limits';
import { addActivity } from './activity';
import { closeAllHubSubscribers } from './hub-streams';
import { notifyGrantedAgents } from './agent-grants';
import { readControlState } from './control/replay';
import { activeLogId, readStoredGenesisBytes, rosterMembers, servedRelease } from './control/state';
import { sha256Hex } from './ids';
import { reserveActiveSlot } from './page-lifecycle';
import { keepLocal } from './lifetime';
import { evictLogServiceHost } from './log-service';

const ARCHIVED = 'archived_at';
const DELETED = 'host_data_deleted_at';
const TOMBSTONE = 'tombstone';
const REPORTED = 'active_reported_at';
/** Activity is reported to the account index at most this often. */
const REPORT_INTERVAL = HOUR;
export const ARCHIVED_CLOSE_CODE = 4010;

export interface Tombstone {
  archived_at: number;
  host_data_deleted_at: number | null;
  application_id: string | null;
  log_id: string | null;
  genesis_sha256: string | null;
  members: string[];
  publication: { version: number; op_id: string | null; revision: number | null; entry: string | null; files: number } | null;
  bytes: number;
}

export const isArchived = (t: Tendril): boolean => t.db.get<number | null>(ARCHIVED, null) !== null;
export const hostDataDeleted = (t: Tendril): boolean => t.db.get<number | null>(DELETED, null) !== null;

/**
 * Record application activity by an authenticated participant (page loads, sync,
 * agent and MCP requests) in the account index's `last_active_at`, at most once an
 * hour: a busy page costs at most one D1 and one meta write per hour.
 */
export function noteActivity(t: Tendril): void {
  const now = t.now();
  if (!t.env.ACCOUNTS || !t.db.get<string | null>('owner_account', null)) return;
  if (t.db.get<number>(REPORTED, 0) + REPORT_INTERVAL > now) return;
  t.db.set(REPORTED, now);
  t.ctx.waitUntil(t.env.ACCOUNTS.prepare('UPDATE tendrils SET last_active_at = MAX(COALESCE(last_active_at, 0), ?) WHERE id = ?')
    .bind(now, t.tid).run().then(() => undefined, () => undefined));
}

function lastActiveAt(t: Tendril): number {
  return Math.max(t.db.get<number>(REPORTED, 0), t.db.get<number>('last_access', 0));
}

/** Live browser sessions, publication watches, relays and peer sockets on this page. */
export function connectedParticipants(t: Tendril): number {
  return t.ctx.getWebSockets().length;
}

/** Bytes this page holds on the host: published files (R2) plus its Durable Object SQLite. */
export function hostBytes(t: Tendril): number {
  let sqlBytes = 0;
  try { sqlBytes = t.ctx.storage.sql.databaseSize; } catch { /* unavailable in some runtimes */ }
  return t.storageUsed() + sqlBytes;
}

function closeEverything(t: Tendril, reason: string): void {
  for (const ws of t.ctx.getWebSockets()) {
    try { ws.close(ARCHIVED_CLOSE_CODE, reason); } catch { /* already closed */ }
  }
  closeAllHubSubscribers(t, ARCHIVED_CLOSE_CODE, reason);
}

async function archive(t: Tendril, body: Record<string, unknown>): Promise<Response> {
  const owner = t.db.get<string | null>('owner_account', null);
  if (!owner) throw new HttpError(409, 'unclaimed', 'Only an owned page can be archived');
  if (t.db.get<boolean>('disabled', false)) throw new HttpError(409, 'held', 'A held page cannot be archived');
  if (isArchived(t)) return json({ id: t.tid, lifecycle: hostDataDeleted(t) ? 'host_data_deleted' : 'archived' });
  const reason = typeof body.reason === 'string' && ['owner', 'agent', 'idle', 'headroom'].includes(body.reason) ? body.reason : 'owner';
  const by = typeof body.by === 'string' ? body.by.slice(0, 120) : 'owner';
  const idleSince = typeof body.idle_since === 'number' ? body.idle_since : null;
  if (idleSince !== null) {
    const connected = connectedParticipants(t);
    if (connected > 0) throw new HttpError(409, 'page_busy', `${connected} participant${connected === 1 ? ' is' : 's are'} connected`);
    const last = lastActiveAt(t);
    if (last > idleSince) {
      await t.env.ACCOUNTS.prepare('UPDATE tendrils SET last_active_at = MAX(COALESCE(last_active_at, 0), ?) WHERE id = ?').bind(last, t.tid).run();
      throw new HttpError(409, 'page_recently_active', 'The page was active recently', { last_active_at: last });
    }
  }
  const now = t.now();
  const bytes = hostBytes(t);
  const application = t.db.get<{ id?: string } | null>('application', null);
  // Local flag first: a crash before the index update leaves an archived page that the
  // next authenticated visit restores, never an index entry that still serves.
  t.transaction(() => {
    t.db.set(ARCHIVED, now);
    t.db.set('archive_reason', reason);
    addActivity(t, { kind: 'archived', summary: reason === 'idle' ? 'Archived after a long time without a connected participant'
      : reason === 'headroom' ? 'Archived automatically to make room for a new active page' : 'Archived', by });
  });
  try {
    await t.env.ACCOUNTS.prepare(`UPDATE tendrils SET state = 'archived', archived_at = ?, archive_reason = ?, host_bytes = ?,
        name = ?, application_id = COALESCE(?, application_id), last_active_at = MAX(COALESCE(last_active_at, 0), ?)
      WHERE id = ? AND state = 'active'`)
      .bind(now, reason, bytes, t.db.get<string>('name', 'Tendril'), application?.id ?? null, lastActiveAt(t) || now - 1, t.tid).run();
  } catch (error) {
    t.transaction(() => { t.db.del(ARCHIVED); t.db.del('archive_reason'); });
    throw error;
  }
  closeEverything(t, 'page archived');
  notifyGrantedAgents(t, 'page-lifecycle', { lifecycle: 'archived', reason });
  t.scheduleAlarm();
  return json({ id: t.tid, lifecycle: 'archived', bytes });
}

async function tombstoneOf(t: Tendril, archivedAt: number, bytes: number): Promise<Tombstone> {
  const genesis = readStoredGenesisBytes(t);
  const state = genesis ? await readControlState(t).catch(() => null) : null;
  const release = state ? servedRelease(state) : null;
  return {
    archived_at: archivedAt,
    host_data_deleted_at: t.now(),
    application_id: t.db.get<{ id?: string } | null>('application', null)?.id ?? null,
    log_id: genesis ? activeLogId(t) : null,
    genesis_sha256: genesis ? await sha256Hex(genesis) : null,
    members: state ? rosterMembers(state).map(member => member.publicKey).sort() : [],
    publication: { version: t.db.get<number>('current', 0), op_id: release?.opId ?? null, revision: release?.revision ?? null,
      entry: release?.entry ?? null, files: release?.files.length ?? 0 },
    bytes,
  };
}

/** Meta keys that belong to the freed log, envelope and publication state. */
const FREED_META_PREFIXES = ['pub_receipt:', 'pub_version:', 'cas_drv:', 'cas_audit:'];
const FREED_META = ['control_cache', 'latest_snapshot', 'bootstrap_pub_receipt', 'publications_managed', 'latest', 'current',
  'mailbox_seq', 'join_requests', 'enrollment_nonces', 'known_readers', 'member_account_ids', 'authored_icon', 'authored_theme_color',
  'log_service_log',
  // Version numbers restart at 1 after a purge; a stale withdrawal must not hide the new version 1.
  'withdrawn_versions'];
const FREED_TABLES = ['control_ops', 'control_cas', 'checkpoints', 'mailbox_envelopes', 'mailbox_ops', 'history_segments', 'history_control', 'history_cas', 'mailbox_cas', 'mcp_store',
  'version_files', 'versions', 'stored_files', 'trusted_versions', 'release_events', 'visitor_signals', 'log_store'];

async function purge(t: Tendril, body: Record<string, unknown>): Promise<Response> {
  const archivedAt = t.db.get<number | null>(ARCHIVED, null);
  if (archivedAt === null) throw new HttpError(409, 'not_archived', 'Archive the page before deleting its host data');
  if (hostDataDeleted(t)) return json({ id: t.tid, lifecycle: 'host_data_deleted' });
  const by = typeof body.by === 'string' ? body.by.slice(0, 120) : 'owner';
  const bytes = hostBytes(t);
  const tombstone = await tombstoneOf(t, archivedAt, bytes);
  // Published files and snapshot bundles first: a retried purge finds the same prefix.
  let cursor: string | undefined;
  do {
    const list = await t.env.FILES.list({ prefix: `t/${t.tid}/`, cursor, limit: 1000 });
    if (list.objects.length) await t.env.FILES.delete(list.objects.map(o => o.key));
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  t.transaction(() => {
    for (const table of FREED_TABLES) t.db.run(`DELETE FROM ${table}`);
    for (const key of FREED_META) t.db.del(key);
    for (const prefix of FREED_META_PREFIXES) t.db.run("DELETE FROM meta WHERE k >= ? AND k < ?", prefix, prefix.slice(0, -1) + ';');
    t.db.set(DELETED, tombstone.host_data_deleted_at);
    t.db.set(TOMBSTONE, tombstone);
    addActivity(t, { kind: 'host_data_deleted', summary: 'Host copy deleted; devices keep their data and can re-seed it', by });
  });
  t.db.clearCache();
  evictLogServiceHost(t);
  await t.env.ACCOUNTS.prepare(`UPDATE tendrils SET reserved = 0, host_data_deleted_at = ?, host_bytes = ? WHERE id = ?`)
    .bind(tombstone.host_data_deleted_at, bytes, t.tid).run();
  notifyGrantedAgents(t, 'page-lifecycle', { lifecycle: 'host_data_deleted' });
  return json({ id: t.tid, lifecycle: 'host_data_deleted', tombstone });
}

/** Called after the account index made the page active again. */
function restoreLocal(t: Tendril, by: string): { reseed: 'none' | 'required' } {
  const reseed = hostDataDeleted(t) ? 'required' as const : 'none' as const;
  if (isArchived(t)) {
    t.transaction(() => {
      t.db.del(ARCHIVED); t.db.del('archive_reason');
      addActivity(t, { kind: 'restored', summary: reseed === 'required'
        ? 'Restored; waiting for a device or the agent to re-seed the host copy' : 'Restored', by });
    });
    notifyGrantedAgents(t, 'page-lifecycle', { lifecycle: reseed === 'required' ? 'restoring' : 'active', reseed });
  }
  noteActivity(t);
  t.scheduleAlarm();
  return { reseed };
}

/**
 * Mark the re-seed complete once a peer has brought the log back (its control
 * partition) and, when the tombstone recorded a publication, a publisher has re-sent one.
 */
export function completeReseedIfReady(t: Tendril): void {
  if (!hostDataDeleted(t) || isArchived(t)) return;
  const tombstone = t.db.get<Tombstone | null>(TOMBSTONE, null);
  const hasLog = (t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM control_ops')?.n ?? 0) > 0 || !tombstone?.log_id;
  const needsPublication = (tombstone?.publication?.version ?? 0) > 0;
  if (!hasLog || (needsPublication && t.db.get<number>('current', 0) === 0)) return;
  t.transaction(() => {
    t.db.del(DELETED);
    addActivity(t, { kind: 'reseeded', summary: 'Host copy re-seeded from a peer', by: 'peer' });
  });
  t.ctx.waitUntil(t.env.ACCOUNTS.prepare('UPDATE tendrils SET host_data_deleted_at = NULL WHERE id = ?').bind(t.tid).run()
    .then(() => undefined, () => undefined));
  notifyGrantedAgents(t, 'page-lifecycle', { lifecycle: 'active', reseed: 'none' });
}

/**
 * An authenticated participant opened an archived page: restore it when the account has
 * active headroom (making room by archiving its least recently active idle page).
 * Returns false when the page must stay archived.
 */
export async function autoRestore(t: Tendril, by: string): Promise<boolean> {
  if (!isArchived(t)) return true;
  const owner = t.db.get<string | null>('owner_account', null);
  if (!owner) return false;
  try {
    await reserveActiveSlot(t.env, owner, async () => {
      await t.env.ACCOUNTS.prepare(`UPDATE tendrils SET state = 'active', restored_at = ?, archived_at = NULL, archive_reason = NULL,
        last_active_at = ? WHERE id = ? AND state IN ('active', 'archived')`).bind(t.now(), t.now(), t.tid).run();
    });
  } catch (error) {
    if (error instanceof HttpError && error.code === 'quota_exceeded') return false;
    throw error;
  }
  restoreLocal(t, by);
  return true;
}

export function lifecycleSummary(t: Tendril) {
  return {
    lifecycle: isArchived(t) ? (hostDataDeleted(t) ? 'host_data_deleted' : 'archived') : hostDataDeleted(t) ? 'restoring' : 'active',
    archived_at: t.db.get<number | null>(ARCHIVED, null),
    host_data_deleted_at: t.db.get<number | null>(DELETED, null),
    tombstone: t.db.get<Tombstone | null>(TOMBSTONE, null),
    connected: connectedParticipants(t),
    last_active_at: lastActiveAt(t) || null,
  };
}

/** The error an archived page returns to API callers (agents, sync, MCP). */
export function archivedError(t: Tendril): HttpError {
  return new HttpError(409, 'page_archived', hostDataDeleted(t)
    ? 'This page is archived and its host copy was deleted. Restore it (tendril page restore <slug>, or Restore on the dashboard) and re-seed it from a device or the agent that has it.'
    : 'This page is archived. Restore it (tendril page restore <slug>, or Restore on the dashboard) to use it again.',
  { lifecycle: hostDataDeleted(t) ? 'host_data_deleted' : 'archived', restore: { cli: 'tendril page restore <slug>', api: `POST /api/agent/pages/${t.tid}/restore` } });
}

/** Internal `/lifecycle/*` routes (status, archive, purge, restore, keep), called by the account-level orchestration in page-lifecycle.ts. */
export async function handleLifecycle(t: Tendril, req: Request, url: URL): Promise<Response> {
  if (url.pathname === '/lifecycle/status' && req.method === 'GET') return json(lifecycleSummary(t));
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  const body = await readJson<Record<string, unknown>>(req, 4096);
  if (url.pathname === '/lifecycle/archive') return archive(t, body);
  if (url.pathname === '/lifecycle/purge') return purge(t, body);
  if (url.pathname === '/lifecycle/restore') return json({ id: t.tid, ...restoreLocal(t, typeof body.by === 'string' ? body.by.slice(0, 120) : 'owner') });
  if (url.pathname === '/lifecycle/keep') return json(await keepLocal(t, typeof body.by === 'string' ? body.by.slice(0, 120) : 'owner'));
  throw new HttpError(404, 'not_found');
}
