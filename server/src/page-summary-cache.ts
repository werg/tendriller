import type { Tendril } from './tendril';
import type { Env } from './env';
import { selectedApplication } from './application';
import { pageLogId } from './log-service';
import { pageIconUrl } from './page-icon';
import { readCachedUpstreamSummary } from './upstream-hints';
import { lifecycleSummary } from './page-archive';
import { ephemeralExpiry } from './lifetime';

export const SUMMARY_METADATA = new Set([
  'owner_account', 'name', 'subdomain', 'application', 'log_service_log', 'current', 'disabled', 'primary_agent_id',
  'icon', 'icon_raster', 'authored_icon', 'theme_color', 'authored_theme_color', 'open_readers', 'open_writers',
  'lifetime', 'lifetime_expires_at', 'archived_at', 'host_data_deleted_at', 'tombstone', 'last_active_at',
  'upstream_watches_v1', 'upstream_last_hints_v1', 'paranoid',
]);
const summaryTables = ['activity', 'agent_grants', 'mcp_connections', 'guest_accounts', 'links', 'version_files', 'stored_files'];
export const summaryTableVersion = (t: Tendril) => summaryTables.map(table => t.db.generation(table)).join(',');

export async function pageSummary(t: Tendril, cachedHintsOnly = false) {
  const [iconUrl, upstream] = await Promise.all([
    pageIconUrl(t),
    readCachedUpstreamSummary(t,cachedHintsOnly).catch(() => null),
  ]);
  const openReaders = t.db.get<boolean>("open_readers", false);
  const openWriters = t.db.get<boolean>("open_writers", false);
  const visibility = openWriters ? "public-write" : openReaders ? "public-read" : "private";
  return {
    name: t.db.get("name", "Tendril"),
    application: selectedApplication(t),
    log_id: pageLogId(t),
    page_url: t.mainPageUrl(),
    open_url: t.mainOpenUrl(),
    bare_url: t.barePageUrl(),
    fallback_page_url: t.mainPageUrl({ fallback: true }),
    fallback_bare_url: t.barePageUrl({ fallback: true }),
    subdomain: t.activeSubdomain(),
    icon_url: iconUrl,
    ...(t.db.get<string | null>("parent_id", null) ? { parent_id: t.db.get<string | null>("parent_id", null) } : {}),
    ...(upstream ? { upstream } : {}),
    // The index keeps this summary, and an authority change there goes by it: a link-gated room's
    // log lets anyone read, its bare address must not (notary-log.ts)
    ...(t.db.get<string | null>("room_visibility", null) ? { room_visibility: t.db.get<string | null>("room_visibility", null) } : {}),
    theme_color: t.db.get<string | null>("theme_color", null) ?? t.db.get<string | null>("authored_theme_color", null),
    version: t.db.get("current", 0), held: t.db.get("disabled", false),
    encrypted_release: Boolean(t.db.get("current", 0) > 0 && t.db.one("SELECT 1 AS x FROM version_files WHERE version = ? AND path = 'shell.mjs'", t.db.get("current", 0))),
    bytes: t.storageUsed(),
    agents: (t.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM agent_grants")?.n ?? 0)
      + (t.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM mcp_connections")?.n ?? 0),
    primary_agent_id: t.db.get<string | null>("primary_agent_id", null),
    guests_waiting: t.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM guest_accounts WHERE approved = 0")?.n ?? 0,
    open_readers: openReaders,
    open_writers: openWriters,
    visibility,
    lifetime: t.db.get<string>("lifetime", "ad_hoc"),
    expires_at: ephemeralExpiry(t),
    last_activity: t.db.one<{ ts: number; summary: string }>("SELECT ts, summary FROM activity ORDER BY seq DESC LIMIT 1"),
    ...lifecycleSummary(t),
  };
}

type Summary = Awaited<ReturnType<typeof pageSummary>>;
export async function persistPageSummary(env: Env, id: string, owner: string, s: Summary, backfillOnly = false) {
  // Never `open_readers` or `open_writers`: the first admits anonymous reads of the page's log and assets,
  // and only the log's authority (notary-log.ts, noteOpenRoles) and the room visibility toggle write them.
  // The object's copy lags an authority change the stateless Worker committed, so a summary written from
  // it would make a page that was just made private publicly readable again, or show it as open to write.
  await env.ACCOUNTS.prepare(`UPDATE tendrils SET subdomain=?, version=?, log_id=?, encrypted_release=?, held=?,
    theme_color=?, icon=?, primary_agent_id=?, last_activity_ts=?, last_activity_summary=?,
    summary_synced_at=?, summary_json=? WHERE id=? AND owner_account=? ${backfillOnly ? 'AND summary_synced_at IS NULL' : ''}`)
    .bind(s.subdomain,s.version,s.log_id,+s.encrypted_release,+s.held,s.theme_color,s.icon_url,
      s.primary_agent_id,s.last_activity?.ts ?? null,s.last_activity?.summary ?? null,Date.now(),JSON.stringify(s),id,owner).run();
}

/** Only the authenticated Home overview receives these summaries: they include the page link. */
export async function ownedPageSummaries(env: Env, owner: string, ids: string[]) {
  const { results } = await env.ACCOUNTS.prepare(`SELECT id, name, subdomain, version, log_id, encrypted_release,
    held, open_readers, open_writers, lifetime, expires_at, theme_color, icon, primary_agent_id,
    last_activity_ts, last_activity_summary, summary_json FROM tendrils WHERE owner_account=?
    AND summary_synced_at IS NOT NULL AND id IN (SELECT value FROM json_each(?))`).bind(owner, JSON.stringify(ids))
    .all<{ id: string; name: string | null; subdomain: string | null; version: number; log_id: string | null;
      encrypted_release: number; held: number; open_readers: number; open_writers: number; lifetime: string;
      expires_at: number | null; theme_color: string | null; icon: string | null; primary_agent_id: string | null;
      last_activity_ts: number | null; last_activity_summary: string | null; summary_json: string | null }>();
  return new Map(results.map(({ id, summary_json, encrypted_release, held, open_readers, open_writers,
    last_activity_ts, last_activity_summary, icon, ...fields }) => {
    const summary: Record<string, unknown> = summary_json ? JSON.parse(summary_json) : {
      ...fields, encrypted_release: Boolean(encrypted_release), held: Boolean(held),
      icon_url: icon, lifetime: fields.expires_at ? 'ephemeral' : fields.lifetime,
      last_activity: last_activity_ts === null ? null : { ts: last_activity_ts, summary: last_activity_summary },
    };
    // Who may read and write without an account is what the index row says (it is what serves the page to
    // anonymous readers), not the object's possibly stale copy in `summary_json`.
    summary.open_readers = Boolean(open_readers);
    summary.open_writers = Boolean(open_writers);
    summary.visibility = !open_readers ? 'private' : open_writers ? 'public-write' : 'public-read';
    return [id, summary];
  }));
}
