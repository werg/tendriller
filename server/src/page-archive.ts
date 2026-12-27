import { setNotaryPageState, invalidateNotaryPage } from './notary-log';
/**
 * Page-object side of the page lifecycle (issue #168; see page-lifecycle.ts).
 *
 * Archived: every socket is closed and the page stops serving and syncing, but all host
 * data stays. An authenticated participant who opens it again restores it automatically
 * when the account has active headroom.
 *
 * Host data deleted: the page keeps a tombstone (its identity, links, grants, owner, its
 * log's id and a publication pointer) and frees its log,
 * CAS, snapshots and published files. Re-seeding is Chronolog's restore: an administrator's
 * device (or the agent) holding the log's whole verified history gives it back
 * (`LogApplicationSession.restoreHost`; the page routes only the tombstone's log, see
 * `refuseRestore` in log-service.ts), and a publisher re-sends the current release's files.
 * No data on any device is touched.
 *
 * All state lives in `meta` keys, so no Durable Object schema change is needed.
 */
import { openWaits } from './mcp-wait-hold';
import type { Tendril } from './tendril';
import { HttpError, json, readJson } from './http';
import { HOUR } from './limits';
import { addActivity } from './activity';
import { closeAllHubSubscribers } from './hub-streams';
import { notifyGrantedAgents } from './agent-grants';
import { reserveActiveSlot } from './page-lifecycle';
import { DEFAULT_BRANCH } from './branch-delivery';
import { notaryLogBytes } from './log-r2-store';
import { abandonLostLog, evictLogServiceHost, pageLogId, pageLogRegisters } from './log-service';
import { releasePageFiles } from './shared-files';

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
  members: string[];
  publication: { version: number; entry: string | null; files: number } | null;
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

export function lastActiveAt(t: Tendril): number {
  return Math.max(t.db.get<number>(REPORTED, 0), t.db.get<number>('last_access', 0));
}

/** Live browser sessions, publication watches, relays and peer sockets on this page (an assistant's wait takes no part). */
export function connectedParticipants(t: Tendril): number {
  return t.ctx.getWebSockets().length - openWaits(t);
}

/** Bytes this page holds on the host: published files (R2) plus its Durable Object SQLite. */
export async function hostBytes(t: Tendril): Promise<number> {
  let sqlBytes = 0;
  try { sqlBytes = t.ctx.storage.sql.databaseSize; } catch { /* unavailable in some runtimes */ }
  return t.storageUsed() + sqlBytes + await notaryLogBytes(t.env,t.tid);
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
  const bytes = await hostBytes(t);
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
  const regs = await pageLogRegisters(t).catch(() => null);
  const release = regs?.releases?.get(regs.routes?.get('default') ?? DEFAULT_BRANCH) ?? null;
  const members = regs ? [...regs.devices.values()].filter(key => !regs.revoked.has(key)) : [];
  return {
    archived_at: archivedAt,
    host_data_deleted_at: t.now(),
    application_id: t.db.get<{ id?: string } | null>('application', null)?.id ?? null,
    log_id: pageLogId(t),
    members: members.sort(),
    publication: { version: t.db.get<number>('current', 0), entry: release?.entry ?? null, files: release ? Object.keys(release.files).length : 0 },
    bytes,
  };
}

/** Meta keys that belong to the freed log, envelope and publication state. */
const FREED_META_PREFIXES = ['log_release:', 'log_bootstrap:'];
const FREED_META = ['latest', 'current', 'authored_icon', 'authored_theme_color', 'log_service_log', 'log_releases_dirty'];
const FREED_TABLES = ['mcp_store',
  'version_files', 'versions', 'branch_versions', 'stored_files', 'trusted_versions', 'release_events', 'visitor_signals'];

async function purge(t: Tendril, body: Record<string, unknown>): Promise<Response> {
  const archivedAt = t.db.get<number | null>(ARCHIVED, null);
  if (archivedAt === null) throw new HttpError(409, 'not_archived', 'Archive the page before deleting its host data');
  if (hostDataDeleted(t)) return json({ id: t.tid, lifecycle: 'host_data_deleted' });
  const by = typeof body.by === 'string' ? body.by.slice(0, 120) : 'owner';
  const bytes = await hostBytes(t);
  const tombstone = await tombstoneOf(t, archivedAt, bytes);
  // Published files and snapshot bundles first: a retried purge finds the same prefix.
  let cursor: string | undefined;
  do {
    const list = await t.env.FILES.list({ prefix: `t/${t.tid}/`, cursor, limit: 1000 });
    if (list.objects.length) await t.env.FILES.delete(list.objects.map(o => o.key));
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  // Its references to the host's publication files: a copy no other page refers to goes
  await releasePageFiles(t.env, t.tid);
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
  await setNotaryPageState(t.env,t.tid,{logId:null,...(tombstone.log_id ? {lost:tombstone.log_id} : {})});
  invalidateNotaryPage(t.tid);
  await t.env.ACCOUNTS.prepare(`UPDATE tendrils SET reserved = 0, log_bytes = 0, host_data_deleted_at = ?, host_bytes = ? WHERE id = ?`)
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

/** What the page had when its host copy was deleted and has not got back: its log (a device that governs it gives it back), its published files (its agent sends them). */
function awaitedToReseed(t: Tendril): ('log' | 'publication')[] {
  const tombstone = t.db.get<Tombstone | null>(TOMBSTONE, null);
  return [
    ...(tombstone?.log_id && pageLogId(t) === null ? ['log' as const] : []),
    ...((tombstone?.publication?.version ?? 0) > 0 && t.db.get<number>('current', 0) === 0 ? ['publication' as const] : []),
  ];
}

/**
 * Mark the re-seed complete once a device has brought the page log back (a restore) and,
 * when the tombstone recorded a publication, its release is served again.
 */
export function completeReseedIfReady(t: Tendril): void {
  if (!hostDataDeleted(t) || isArchived(t)) return;
  if (awaitedToReseed(t).length) return;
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
    ...(hostDataDeleted(t) && !isArchived(t) ? { awaiting: awaitedToReseed(t) } : {}),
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
  if (url.pathname === '/lifecycle/start-over') return json(await startOver(t, typeof body.by === 'string' ? body.by.slice(0, 120) : 'owner'));
  throw new HttpError(404, 'not_found');
}

/**
 * The owner gives up on the page log its host lost: no device or agent that kept its history is
 * coming back. The lost log is set aside for good (`abandonLostLog`: no device restores it any
 * more, as for a log its administrators deleted), the re-seed ends, and the next open of the page
 * by its owner (or an agent that manages it) starts a new, empty log. The old log's data is gone
 * from the host; a device that kept it keeps its own copy.
 */
async function startOver(t: Tendril, by: string): Promise<{ id: string; startedOver: true; abandonedLogId: string; lifecycle: 'active' }> {
  if (isArchived(t)) throw new HttpError(409, 'page_archived', 'Restore the page before starting it over');
  const abandoned = t.transaction(() => {
    const logId = abandonLostLog(t);
    if (logId === null) return null;
    t.db.del(DELETED);
    addActivity(t, { kind: 'started_over', summary: 'Started over with a new log: the lost log can no longer be restored', by });
    return logId;
  });
  if (abandoned === null) throw new HttpError(409, 'nothing_to_start_over', 'This page is not waiting for a lost log to be restored');
  t.ctx.waitUntil(t.env.ACCOUNTS.prepare('UPDATE tendrils SET host_data_deleted_at = NULL WHERE id = ?').bind(t.tid).run()
    .then(() => undefined, () => undefined));
  await setNotaryPageState(t.env,t.tid,{logId:null,deleted:abandoned});
  notifyGrantedAgents(t, 'page-lifecycle', { lifecycle: 'active', reseed: 'none', startedOver: true });
  return { id: t.tid, startedOver: true, abandonedLogId: abandoned, lifecycle: 'active' };
}
