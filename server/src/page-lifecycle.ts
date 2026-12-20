/**
 * Page lifecycle (issue #168): unlimited pages, an active-page limit and a storage quota.
 *
 *   active ──archive──▶ archived ──delete host data──▶ host_data_deleted
 *     ▲                    │                                 │
 *     └──────restore───────┘◀──────── restore + peer re-seed ┘
 *
 * The account database (`tendrils`) is the searchable index and holds the tombstone
 * fields; each page object keeps its own tombstone in `meta` and does the archive /
 * purge work for its storage. Archiving and deletion only ever touch HOST storage:
 * admitted devices keep their complete Chronolog logs and can re-seed the host.
 */
import type { Env } from './env';
import { HttpError } from './http';
import { DAY, HOUR } from './limits';
import { accountLimits } from './service-state';
import { accountCanManageTeamPage } from './teams';
import { getAccountEntitlements, quotaError } from './billing/entitlements';
import { publicBase } from './urls';

/** An active page with no connected participant for this long is archived at the next quota check. */
export const ARCHIVE_IDLE = 30 * DAY;
/** Making room for a new page never archives a page that was active this recently. */
export const HEADROOM_IDLE = HOUR;
/** Pages examined per quota-check pass (bounded D1 and page-object work). */
const CHECK_BATCH = 25;
/** Accounts processed per scheduled tick; each is checked about once a day. */
const SCHEDULED_ACCOUNTS = 25;
export const PAGE_LIST_DEFAULT = 25;
export const PAGE_LIST_MAX = 100;

export type Lifecycle = 'active' | 'restoring' | 'archived' | 'host_data_deleted' | 'held';
export type LifecycleFilter = 'all' | 'active' | 'archived' | 'host_data_deleted' | 'pinned';
export type LifecycleSort = 'last_active' | 'created' | 'size';
export type ArchiveReason = 'owner' | 'agent' | 'idle' | 'headroom';

export interface PageIndexRow {
  id: string;
  owner_account: string | null;
  name: string | null;
  slug: string | null;
  application_id: string | null;
  state: string;
  lifetime: string;
  created_at: number;
  last_active_at: number | null;
  archived_at: number | null;
  archive_reason: string | null;
  host_data_deleted_at: number | null;
  restored_at: number | null;
  pinned: number;
  reserved: number;
  host_bytes: number;
  subdomain: string | null;
  /** Paranoid mode as the page's blind replica last saw it (NULL: not known yet). */
  paranoid: number | null;
  /** An ephemeral page's deletion time (NULL for any other lifetime). */
  expires_at: number | null;
}

export interface ListedPage {
  id: string;
  name: string | null;
  slug: string | null;
  subdomain: string | null;
  application_id: string | null;
  lifecycle: Lifecycle;
  /** `ephemeral` | `ad_hoc` | `resident` (lifetime.ts). */
  lifetime: string;
  /** When an ephemeral page is deleted, archived or not; null for any other lifetime. */
  expires_at: number | null;
  pinned: boolean;
  created_at: number;
  last_active_at: number;
  archived_at: number | null;
  archive_reason: string | null;
  host_data_deleted_at: number | null;
  restored_at: number | null;
  /** Bytes the host holds now (published files); 0 for a host-data-deleted tombstone. */
  bytes: number;
  /** Bytes the host held when the page was archived. */
  archived_bytes: number;
  /** Paranoid mode (docs/design/PARANOID_MODE.md); null before the page has data. */
  paranoid: boolean | null;
}

export function lifecycleOf(row: Pick<PageIndexRow, 'state' | 'host_data_deleted_at'>): Lifecycle {
  if (row.state === 'held') return 'held';
  if (row.state === 'archived') return row.host_data_deleted_at ? 'host_data_deleted' : 'archived';
  return row.host_data_deleted_at ? 'restoring' : 'active';
}

export function listedPage(row: PageIndexRow): ListedPage {
  return {
    id: row.id, name: row.name, slug: row.slug, subdomain: row.subdomain, application_id: row.application_id,
    lifecycle: lifecycleOf(row), lifetime: row.expires_at ? 'ephemeral' : row.lifetime, expires_at: row.expires_at ?? null, pinned: row.pinned === 1,
    created_at: row.created_at, last_active_at: row.last_active_at ?? row.created_at,
    archived_at: row.archived_at, archive_reason: row.archive_reason,
    host_data_deleted_at: row.host_data_deleted_at, restored_at: row.restored_at,
    bytes: row.reserved, archived_bytes: row.host_bytes,
    paranoid: row.paranoid === null || row.paranoid === undefined ? null : row.paranoid === 1,
  };
}

const SELECT_ROW = `SELECT t.id, t.owner_account, t.name, t.slug, t.application_id, t.state, t.lifetime, t.created_at,
  t.last_active_at, t.archived_at, t.archive_reason, t.host_data_deleted_at, t.restored_at, t.pinned, t.reserved, t.host_bytes, t.paranoid, t.expires_at,
  (SELECT s.subdomain FROM page_subdomains s WHERE s.tendril_id = t.id) AS subdomain FROM tendrils t`;

const SORTS: Record<LifecycleSort, string> = {
  last_active: 'COALESCE(t.last_active_at, t.created_at)',
  created: 't.created_at',
  size: 'MAX(t.reserved, t.host_bytes)',
};

export interface PageListQuery {
  search?: string | null;
  state?: LifecycleFilter;
  sort?: LifecycleSort;
  cursor?: string | null;
  limit?: number;
  /** Restrict to pages granted to this agent. */
  agentId?: string | null;
}

export function parseListQuery(url: URL): PageListQuery {
  const state = url.searchParams.get('state') ?? 'all';
  const sort = url.searchParams.get('sort') ?? 'last_active';
  if (!['all', 'active', 'archived', 'host_data_deleted', 'pinned'].includes(state))
    throw new HttpError(400, 'invalid_state', 'state must be all, active, archived, host_data_deleted or pinned');
  if (!['last_active', 'created', 'size'].includes(sort)) throw new HttpError(400, 'invalid_sort', 'sort must be last_active, created or size');
  const rawLimit = url.searchParams.get('limit');
  const limit = rawLimit === null ? PAGE_LIST_DEFAULT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_LIST_MAX) throw new HttpError(400, 'invalid_limit', `limit must be 1–${PAGE_LIST_MAX}`);
  const search = url.searchParams.get('search') ?? url.searchParams.get('q');
  if (search !== null && search.length > 100) throw new HttpError(400, 'invalid_search', 'search is at most 100 characters');
  return { search, state: state as LifecycleFilter, sort: sort as LifecycleSort, cursor: url.searchParams.get('cursor'), limit };
}

function encodeCursor(value: number, id: string): string {
  return btoa(`${value}:${id}`).replace(/=+$/, '');
}

function decodeCursor(cursor: string): { value: number; id: string } {
  let text = '';
  try { text = atob(cursor); } catch { /* reported below */ }
  const match = /^(-?\d{1,16}):([a-z2-7]{12})$/.exec(text);
  if (!match) throw new HttpError(400, 'invalid_cursor', 'Use next_cursor from the previous response');
  return { value: Number(match[1]), id: match[2] };
}

/**
 * Keyset-paginated, searchable page index for one account (owner dashboard, agent API
 * and MCP share this contract): `{ pages, next_cursor, total }`, newest sort value first.
 */
export async function listAccountPages(env: Env, accountId: string, query: PageListQuery = {}) {
  const sort = SORTS[query.sort ?? 'last_active'];
  const limit = Math.min(PAGE_LIST_MAX, Math.max(1, query.limit ?? PAGE_LIST_DEFAULT));
  const where: string[] = ['t.owner_account = ?'];
  const binds: unknown[] = [accountId];
  if (query.agentId) { where.push('EXISTS (SELECT 1 FROM agent_grants g WHERE g.page_id = t.id AND g.agent_id = ?)'); binds.push(query.agentId); }
  switch (query.state ?? 'all') {
    case 'active': where.push("t.state = 'active'"); break;
    case 'archived': where.push("t.state = 'archived'"); break;
    case 'host_data_deleted': where.push("t.state = 'archived' AND t.host_data_deleted_at IS NOT NULL"); break;
    case 'pinned': where.push('t.pinned = 1'); break;
  }
  const search = query.search?.trim().toLowerCase();
  if (search) {
    const like = `%${search.replace(/[\\%_]/g, c => '\\' + c)}%`;
    where.push(`(lower(COALESCE(t.name, '')) LIKE ?1x ESCAPE '\\' OR lower(COALESCE(t.slug, '')) LIKE ?1x ESCAPE '\\' OR t.id LIKE ?1x ESCAPE '\\'
      OR EXISTS (SELECT 1 FROM page_subdomains s WHERE s.tendril_id = t.id AND s.subdomain LIKE ?1x ESCAPE '\\'))`);
    binds.push(like);
  }
  const filterWhere = where.join(' AND ');
  const filterBinds = [...binds];
  if (query.cursor) {
    const { value, id } = decodeCursor(query.cursor);
    where.push(`(${sort} < ? OR (${sort} = ? AND t.id < ?))`);
    binds.push(value, value, id);
  }
  // Positional `?1x` markers keep one bound value for the four search columns.
  const sql = (text: string, values: unknown[]) => {
    const out: unknown[] = [];
    let searchValue: unknown;
    let index = 0;
    const replaced = text.replace(/\?1x|\?/g, token => {
      if (token === '?1x') { searchValue ??= values[index++]; out.push(searchValue); return '?'; }
      out.push(values[index++]);
      return '?';
    });
    return { text: replaced, values: out };
  };
  const listing = sql(`${SELECT_ROW} WHERE ${where.join(' AND ')} ORDER BY ${sort} DESC, t.id DESC LIMIT ?`, [...binds, limit + 1]);
  const counting = sql(`SELECT COUNT(*) AS n FROM tendrils t WHERE ${filterWhere}`, filterBinds);
  const [rows, total] = await Promise.all([
    env.ACCOUNTS.prepare(listing.text).bind(...listing.values).all<PageIndexRow & { sort_value?: number }>(),
    env.ACCOUNTS.prepare(counting.text).bind(...counting.values).first<{ n: number }>(),
  ]);
  const visible = rows.results.slice(0, limit);
  const last = visible[visible.length - 1];
  const sortValue = (row: PageIndexRow) => query.sort === 'created' ? row.created_at
    : query.sort === 'size' ? Math.max(row.reserved, row.host_bytes) : (row.last_active_at ?? row.created_at);
  return {
    pages: visible.map(listedPage),
    next_cursor: rows.results.length > limit && last ? encodeCursor(sortValue(last), last.id) : null,
    total: total?.n ?? 0,
  };
}

/**
 * Pages this account takes part in without owning them: members of the page log, listed in
 * `page_participants` by the Worker on each authority change and reconciled once per log by the
 * page's object (`reconcileMembershipStatements`).
 */
export async function listSharedPages(env: Env, accountId: string, limit = 100): Promise<ListedPage[]> {
  const rows = await env.ACCOUNTS.prepare(`${SELECT_ROW} JOIN page_participants p ON p.page_id = t.id
    WHERE p.account_id = ? AND (t.owner_account IS NULL OR t.owner_account != ?) AND t.state != 'held'
    ORDER BY COALESCE(t.last_active_at, t.created_at) DESC, t.id DESC LIMIT ?`).bind(accountId, accountId, limit).all<PageIndexRow>();
  return rows.results.map(listedPage);
}

export interface LifecycleUsage {
  activePages: { used: number; limit: number | null };
  archivedPages: number;
  hostDataDeletedPages: number;
  totalPages: number;
  storage: {
    used: number;
    active: number;
    archived: number;
    archivedHostDataPages: number;
    limit: number | null;
  };
  autoDeleteArchived: boolean;
  /** The account default for new pages: paranoid mode (docs/design/PARANOID_MODE.md). */
  defaultParanoid: boolean;
  archiveIdleDays: number;
}

/** Active/limit and storage/quota meters for the dashboard, `tendril status` and MCP. */
export async function lifecycleUsage(env: Env, accountId: string): Promise<LifecycleUsage> {
  const [counts, account, limits] = await Promise.all([
    env.ACCOUNTS.prepare(`SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN state = 'active' THEN 1 ELSE 0 END), 0) AS active,
        COALESCE(SUM(CASE WHEN state = 'archived' THEN 1 ELSE 0 END), 0) AS archived,
        COALESCE(SUM(CASE WHEN state = 'archived' AND host_data_deleted_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS deleted,
        COALESCE(SUM(CASE WHEN state = 'active' THEN reserved ELSE 0 END), 0) AS active_bytes,
        COALESCE(SUM(CASE WHEN state = 'archived' THEN reserved ELSE 0 END), 0) AS archived_bytes,
        COALESCE(SUM(CASE WHEN state = 'archived' AND host_data_deleted_at IS NULL AND reserved > 0 THEN 1 ELSE 0 END), 0) AS archived_host_pages
      FROM tendrils WHERE owner_account = ?`).bind(accountId).first<{
        total: number; active: number; archived: number; deleted: number;
        active_bytes: number; archived_bytes: number; archived_host_pages: number;
      }>(),
    env.ACCOUNTS.prepare('SELECT reserved, auto_delete_archived, default_paranoid FROM accounts WHERE id = ?').bind(accountId)
      .first<{ reserved: number; auto_delete_archived: number; default_paranoid: number }>(),
    accountLimits(env, accountId),
  ]);
  const used = account?.reserved ?? 0;
  const archived = counts?.archived_bytes ?? 0;
  const active = counts?.active_bytes ?? Math.max(0, used - archived);
  return {
    activePages: { used: counts?.active ?? 0, limit: limits.activePages },
    archivedPages: counts?.archived ?? 0,
    hostDataDeletedPages: counts?.deleted ?? 0,
    totalPages: counts?.total ?? 0,
    storage: {
      used,
      active,
      archived,
      archivedHostDataPages: counts?.archived_host_pages ?? 0,
      limit: limits.storage,
    },
    autoDeleteArchived: (account?.auto_delete_archived ?? 1) === 1,
    defaultParanoid: account?.default_paranoid === 1,
    archiveIdleDays: ARCHIVE_IDLE / DAY,
  };
}

function pageStub(env: Env, id: string): DurableObjectStub {
  return env.TENDRIL.get(env.TENDRIL.idFromName(id));
}

async function pageCall(env: Env, id: string, path: string, body: Record<string, unknown>): Promise<Response> {
  return pageStub(env, id).fetch(new Request(`https://tendril.internal/lifecycle/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-tendril-id': id }, body: JSON.stringify(body),
  }));
}

async function failure(response: Response): Promise<HttpError> {
  const body = await response.json().catch(() => null) as { error?: { code?: string; message?: string } & Record<string, unknown> } | null;
  const { code, message, ...extra } = body?.error ?? {};
  return new HttpError(response.status, code ?? 'lifecycle_failed', message ?? 'The page could not change state', extra);
}

async function ownedRow(env: Env, accountId: string, id: string): Promise<PageIndexRow> {
  if (!/^[a-z2-7]{12}$/.test(id)) throw new HttpError(404, 'not_found', 'No such page');
  const direct = await env.ACCOUNTS.prepare(`${SELECT_ROW} WHERE t.id = ? AND t.owner_account = ?`).bind(id, accountId).first<PageIndexRow>();
  if (direct) return direct;
  if (await accountCanManageTeamPage(env, accountId, id)) {
    const teamRow = await env.ACCOUNTS.prepare(`${SELECT_ROW} WHERE t.id = ?`).bind(id).first<PageIndexRow>();
    if (teamRow) return teamRow;
  }
  throw new HttpError(404, 'not_found', 'No such page');
}

export interface ArchiveOptions {
  reason: ArchiveReason;
  by: string;
  /** Refuse when a participant is connected or the page was active since `idleSince`. */
  idleSince?: number | null;
}

/** Archive one page: the page object closes its sockets and keeps all host data until purged. */
export async function archivePage(env: Env, accountId: string, id: string, options: ArchiveOptions): Promise<ListedPage> {
  const row = await ownedRow(env, accountId, id);
  if (row.state === 'held') throw new HttpError(409, 'held', 'A held page cannot be archived');
  if (row.state === 'archived') return listedPage(row);
  const response = await pageCall(env, id, 'archive', { reason: options.reason, by: options.by, idle_since: options.idleSince ?? null });
  if (!response.ok) throw await failure(response);
  await response.body?.cancel();
  return listedPage(await ownedRow(env, accountId, id));
}

/**
 * Restore an archived page to active, making headroom first when the account is at its
 * active limit. A host-data-deleted page becomes `restoring` until a peer re-seeds it.
 */
export async function restorePage(env: Env, accountId: string, id: string, by: string): Promise<ListedPage & { reseed: 'none' | 'required' }> {
  const row = await ownedRow(env, accountId, id);
  if (row.state === 'held') throw new HttpError(409, 'held', 'A held page cannot be restored here; appeal the hold');
  if (row.state === 'active') return { ...listedPage(row), reseed: row.host_data_deleted_at ? 'required' : 'none' };
  await reserveActiveSlot(env, accountId, () => activate(env, id));
  const response = await pageCall(env, id, 'restore', { by });
  if (!response.ok) {
    // Release the slot again so a failed page object cannot hold active capacity.
    await env.ACCOUNTS.prepare("UPDATE tendrils SET state = 'archived', restored_at = NULL WHERE id = ? AND state = 'active'").bind(id).run().catch(() => {});
    throw await failure(response);
  }
  const result = await response.json() as { reseed: 'none' | 'required' };
  return { ...listedPage(await ownedRow(env, accountId, id)), reseed: result.reseed };
}

/**
 * Start a page over with a new log when no device holds the log its host lost (the owner's explicit
 * choice; `restore` makes an archived page active first). The lost log can no longer be restored as
 * this page's log; the next open by the owner (or an agent that manages the page) creates a new one.
 */
export async function startOverPage(env: Env, accountId: string, id: string, by: string): Promise<ListedPage & { startedOver: true; abandonedLogId: string }> {
  await restorePage(env, accountId, id, by);
  const response = await pageCall(env, id, 'start-over', { by });
  if (!response.ok) throw await failure(response);
  const result = await response.json() as { abandonedLogId: string };
  await env.ACCOUNTS.prepare('UPDATE tendrils SET host_data_deleted_at = NULL WHERE id = ?').bind(id).run();
  return { ...listedPage(await ownedRow(env, accountId, id)), startedOver: true, abandonedLogId: result.abandonedLogId };
}

async function activate(env: Env, id: string): Promise<void> {
  await env.ACCOUNTS.prepare(`UPDATE tendrils SET state = 'active', restored_at = ?, archived_at = NULL, archive_reason = NULL,
    last_active_at = ? WHERE id = ? AND state = 'archived'`).bind(Date.now(), Date.now(), id).run();
}

/**
 * Keep an ephemeral page: it becomes resident in place, in the active slot it already holds
 * (lifetime.ts `keepLocal`). A page that is not ephemeral is returned unchanged.
 */
export async function keepPage(env: Env, accountId: string, id: string, by: string): Promise<ListedPage> {
  const row = await ownedRow(env, accountId, id);
  if (row.state === 'held') throw new HttpError(409, 'held', 'A held page cannot be kept');
  if (!row.expires_at) return listedPage(row);
  const response = await pageCall(env, id, 'keep', { by });
  if (!response.ok) throw await failure(response);
  await response.body?.cancel();
  return listedPage(await ownedRow(env, accountId, id));
}

/**
 * Pin or unpin: pinned pages are never archived or deleted automatically. Pinning an
 * ephemeral page keeps it first (a pin never coexists with a scheduled deletion).
 */
export async function setPinned(env: Env, accountId: string, id: string, pinned: boolean, by = `owner:${accountId}`): Promise<ListedPage> {
  const row = await ownedRow(env, accountId, id);
  if (pinned && row.expires_at) await keepPage(env, accountId, id, by);
  await env.ACCOUNTS.prepare('UPDATE tendrils SET pinned = ? WHERE id = ?').bind(pinned ? 1 : 0, id).run();
  return listedPage(await ownedRow(env, accountId, id));
}

/** Free an archived page's host storage, keeping its tombstone (peers keep their copies). */
export async function deleteHostData(env: Env, accountId: string, id: string, by: string): Promise<ListedPage> {
  const row = await ownedRow(env, accountId, id);
  if (row.state !== 'archived') throw new HttpError(409, 'not_archived', 'Archive the page before deleting its host data');
  if (row.host_data_deleted_at) return listedPage(row);
  const response = await pageCall(env, id, 'purge', { by });
  if (!response.ok) throw await failure(response);
  await response.body?.cancel();
  return listedPage(await ownedRow(env, accountId, id));
}

function isActiveLimit(error: unknown): boolean {
  const message = String(error instanceof Error ? error.message : error);
  return message.includes('account_tendrils_full') || message.includes('account_residents_full');
}

/**
 * Run `insert` (an INSERT or UPDATE that makes a page active). At the active limit, first
 * archive the least recently active idle, unpinned page and retry; otherwise throw a
 * structured `quota_exceeded` with quota `active_pages` and an archive hint.
 */
export async function reserveActiveSlot<T>(env: Env, accountId: string | null, insert: () => Promise<T>,
  { makeRoom = true }: { makeRoom?: boolean } = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await insert();
    } catch (error) {
      if (!isActiveLimit(error) || !accountId) throw error;
      if (makeRoom && attempt < 3 && await archiveForHeadroom(env, accountId)) continue;
      throw await activeLimitError(env, accountId, String(error).includes('account_residents_full') ? 'residents' : 'active_pages');
    }
  }
}

export async function activeLimitError(env: Env, accountId: string, quota: 'active_pages' | 'residents' = 'active_pages', status = 429): Promise<HttpError> {
  const [limits, ent, usage] = await Promise.all([
    accountLimits(env, accountId),
    getAccountEntitlements(env, accountId).catch(() => null),
    lifecycleUsage(env, accountId).catch(() => null),
  ]);
  const limit = (quota === 'residents' ? limits.residents : limits.activePages) ?? 0;
  const error = quotaError({
    env, status, quota, plan: ent?.plan ?? 'free', used: usage?.activePages.used ?? limit, limit, resetsAt: null,
    message: quota === 'residents'
      ? `This account has ${limit} resident pages, its plan's resident-page limit. Make a resident page temporary or archive it, then try again.`
      : `This account has ${limit} active pages, its plan's active-page limit, and none is idle enough to archive automatically. Total pages are unlimited: archive a page you are not using, then try again.`,
    localAlternative: 'Archived pages keep their data on your devices and stay listed; restore one any time.',
  });
  Object.assign(error.extra ??= {}, {
    archiveHint: {
      message: 'Archive an active page (tendril page archive <slug>, POST /api/agent/pages/<id>/archive, or Archive on the dashboard) to free an active slot.',
      dashboardUrl: `${publicBase(env)}/dashboard?state=active&sort=last_active`,
      idleAfterDays: ARCHIVE_IDLE / DAY,
    },
  });
  return error;
}

/** Archive the least recently active idle page to make room; true when a slot was freed. */
export async function archiveForHeadroom(env: Env, accountId: string, now = Date.now()): Promise<boolean> {
  const candidates = await env.ACCOUNTS.prepare(`SELECT id FROM tendrils WHERE owner_account = ? AND state = 'active' AND pinned = 0
      AND host_data_deleted_at IS NULL AND COALESCE(last_active_at, created_at) < ?
      AND NOT EXISTS (SELECT 1 FROM home_tendrils h WHERE h.tendril_id = tendrils.id)
      AND NOT EXISTS (SELECT 1 FROM teams tm WHERE tm.home_tendril_id = tendrils.id)
    ORDER BY COALESCE(last_active_at, created_at) ASC, id ASC LIMIT ?`).bind(accountId, now - HEADROOM_IDLE, CHECK_BATCH).all<{ id: string }>();
  for (const { id } of candidates.results) {
    const response = await pageCall(env, id, 'archive', { reason: 'headroom', by: 'automatic', idle_since: now - HEADROOM_IDLE });
    await response.body?.cancel();
    if (response.ok) {
      await notice(env, accountId, 'page_archived', id, 'Archived automatically to make room for a new active page. Restore it from the dashboard, or with tendril page restore.');
      return true;
    }
  }
  return false;
}

async function notice(env: Env, accountId: string, kind: string, id: string | null, reason: string): Promise<void> {
  await env.ACCOUNTS.prepare('INSERT INTO account_notices (id, account_id, kind, tendril_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), accountId, kind, id, reason, Date.now()).run().catch(() => {});
}

export interface QuotaCheckResult { archived: string[]; deleted: string[]; storage: { used: number; limit: number | null } }

/**
 * The quota check: archive pages idle past ARCHIVE_IDLE, then (when the account allows
 * auto-deletion) free the host data of archived pages oldest-archived first while storage
 * is over quota (or `needBytes` would not fit). Pinned pages are exempt from both.
 */
export async function runQuotaCheck(env: Env, accountId: string, { now = Date.now(), needBytes = 0 } = {}): Promise<QuotaCheckResult> {
  const archived: string[] = [];
  const deleted: string[] = [];
  const idle = await env.ACCOUNTS.prepare(`SELECT id FROM tendrils WHERE owner_account = ? AND state = 'active' AND pinned = 0
      AND COALESCE(last_active_at, created_at) < ?
      AND NOT EXISTS (SELECT 1 FROM home_tendrils h WHERE h.tendril_id = tendrils.id)
      AND NOT EXISTS (SELECT 1 FROM teams tm WHERE tm.home_tendril_id = tendrils.id)
    ORDER BY COALESCE(last_active_at, created_at) ASC LIMIT ?`)
    .bind(accountId, now - ARCHIVE_IDLE, CHECK_BATCH).all<{ id: string }>();
  for (const { id } of idle.results) {
    const response = await pageCall(env, id, 'archive', { reason: 'idle', by: 'automatic', idle_since: now - ARCHIVE_IDLE }).catch(() => null);
    await response?.body?.cancel();
    if (response?.ok) archived.push(id);
  }
  const [account, limits] = await Promise.all([
    env.ACCOUNTS.prepare('SELECT reserved, auto_delete_archived FROM accounts WHERE id = ?').bind(accountId).first<{ reserved: number; auto_delete_archived: number }>(),
    accountLimits(env, accountId),
  ]);
  let used = account?.reserved ?? 0;
  if (limits.storage !== null && account?.auto_delete_archived === 1 && used + needBytes > limits.storage) {
    const oldest = await env.ACCOUNTS.prepare(`SELECT id, reserved FROM tendrils WHERE owner_account = ? AND state = 'archived'
        AND host_data_deleted_at IS NULL AND pinned = 0
        AND NOT EXISTS (SELECT 1 FROM home_tendrils h WHERE h.tendril_id = tendrils.id)
      AND NOT EXISTS (SELECT 1 FROM teams tm WHERE tm.home_tendril_id = tendrils.id)
      ORDER BY archived_at ASC, id ASC LIMIT ?`)
      .bind(accountId, CHECK_BATCH).all<{ id: string; reserved: number }>();
    for (const page of oldest.results) {
      if (used + needBytes <= limits.storage) break;
      const response = await pageCall(env, page.id, 'purge', { by: 'automatic' }).catch(() => null);
      await response?.body?.cancel();
      if (response?.ok) { deleted.push(page.id); used = Math.max(0, used - page.reserved); }
    }
  }
  if (archived.length) await notice(env, accountId, 'pages_archived', archived.length === 1 ? archived[0] : null,
    `Archived ${archived.length} page${archived.length === 1 ? '' : 's'} with no connected participant for ${ARCHIVE_IDLE / DAY} days. Opening a page on a device that has it restores it.`);
  if (deleted.length) await notice(env, accountId, 'host_data_deleted', deleted.length === 1 ? deleted[0] : null,
    `Storage was over quota, so the host copy of ${deleted.length} archived page${deleted.length === 1 ? '' : 's'} was deleted (oldest first). Devices keep their data; restore re-seeds the host from a device or your agent.`);
  await env.ACCOUNTS.prepare('UPDATE accounts SET lifecycle_checked_at = ? WHERE id = ?').bind(now, accountId).run();
  return { archived, deleted, storage: { used, limit: limits.storage } };
}

/** The quota check that runs on page creation (at most hourly per account; never blocks creation). */
export async function quotaCheckOnCreate(env: Env, accountId: string, now = Date.now()): Promise<void> {
  try {
    const row = await env.ACCOUNTS.prepare('SELECT lifecycle_checked_at FROM accounts WHERE id = ?').bind(accountId).first<{ lifecycle_checked_at: number }>();
    if (row && row.lifecycle_checked_at + HOUR <= now) await runQuotaCheck(env, accountId, { now });
  } catch (error) {
    console.error('Page quota check on creation failed', error);
  }
}

/** Scheduled (cron) quota checks: each account about once a day, in bounded batches. */
export async function runScheduledQuotaChecks(env: Env, now = Date.now()): Promise<void> {
  if (!env.ACCOUNTS) return;
  const due = await env.ACCOUNTS.prepare(`SELECT id FROM accounts WHERE lifecycle_checked_at < ? AND deleting_at IS NULL
    ORDER BY lifecycle_checked_at ASC LIMIT ?`).bind(now - DAY, SCHEDULED_ACCOUNTS).all<{ id: string }>();
  for (const { id } of due.results) {
    try { await runQuotaCheck(env, id, { now }); }
    catch (error) { console.error('Page quota check failed', id, error); }
  }
}

export interface BulkResult { id: string; ok: boolean; lifecycle?: Lifecycle; error?: { code: string; message: string } }

/** Free host storage across every archived page owned by `accountId` that still holds host bytes (devices keep their local copies). */
export async function freeArchivedHostData(
  env: Env,
  accountId: string,
  by: string,
): Promise<{ freedCount: number; freedBytes: number; results: BulkResult[] }> {
  const rows = await env.ACCOUNTS.prepare(`SELECT id, reserved FROM tendrils
    WHERE owner_account = ? AND state = 'archived' AND host_data_deleted_at IS NULL AND reserved > 0
    ORDER BY reserved DESC, id ASC LIMIT ?`).bind(accountId, PAGE_LIST_MAX).all<{ id: string; reserved: number }>();
  const results: BulkResult[] = [];
  let freedCount = 0;
  let freedBytes = 0;
  for (const row of rows.results) {
    try {
      const page = await deleteHostData(env, accountId, row.id, by);
      freedCount += 1;
      freedBytes += row.reserved;
      results.push({ id: row.id, ok: true, lifecycle: page.lifecycle });
    } catch (error) {
      const e = error instanceof HttpError ? error : new HttpError(500, 'internal', 'Unexpected error');
      results.push({ id: row.id, ok: false, error: { code: e.code, message: e.message } });
    }
  }
  return { freedCount, freedBytes, results };
}

/** Bulk archive / restore / start over / delete / pin / unpin for the dashboard and APIs (at most 100 ids). */
export async function bulkLifecycle(env: Env, accountId: string, action: string, ids: unknown, by: string,
  remove: (id: string) => Promise<void>): Promise<BulkResult[]> {
  if (!['archive', 'restore', 'start_over', 'keep', 'delete', 'delete_host_data', 'pin', 'unpin'].includes(action))
    throw new HttpError(400, 'invalid_action', 'action must be archive, restore, start_over, keep, delete, delete_host_data, pin or unpin');
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > PAGE_LIST_MAX || ids.some(id => typeof id !== 'string'))
    throw new HttpError(400, 'invalid_ids', `ids must be 1–${PAGE_LIST_MAX} page ids`);
  const results: BulkResult[] = [];
  for (const id of new Set(ids as string[])) {
    try {
      let page: ListedPage | null = null;
      if (action === 'archive') page = await archivePage(env, accountId, id, { reason: 'owner', by });
      else if (action === 'restore') page = await restorePage(env, accountId, id, by);
      else if (action === 'start_over') page = await startOverPage(env, accountId, id, by);
      else if (action === 'keep') page = await keepPage(env, accountId, id, by);
      else if (action === 'delete_host_data') page = await deleteHostData(env, accountId, id, by);
      else if (action === 'pin' || action === 'unpin') page = await setPinned(env, accountId, id, action === 'pin', by);
      else { await ownedRow(env, accountId, id); await remove(id); }
      results.push({ id, ok: true, ...(page ? { lifecycle: page.lifecycle } : {}) });
    } catch (error) {
      const e = error instanceof HttpError ? error : new HttpError(500, 'internal', 'Unexpected error');
      results.push({ id, ok: false, error: { code: e.code, message: e.message } });
    }
  }
  return results;
}
