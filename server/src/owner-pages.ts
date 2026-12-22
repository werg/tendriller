import { cancelAnonymousCreation, releaseAnonymousCreation, reserveAnonymousCreation } from './creation-gate';
/**
 * Owner-direct page allocation: forks (`allocateFork`).
 *
 * Keeps the Tendriller host application-neutral: copies ONLY immutable public publication
 * files (by content hash) + optional host configuration into a fresh owner-claimed page
 * object. Never the page log, links, agent grants or device keys.
 */
import type { Env } from './env';
import { HttpError } from './http';
import { newTendrilId } from './ids';
import { EPHEMERAL_TTL } from './lifetime';
import { quotaCheckOnCreate, reserveActiveSlot } from './page-lifecycle';

/** A source page's current publication, as its page object lists it for a copy. */
interface CopySource {
  id: string;
  /** The requester owns the source page. */
  owner: boolean;
  name: string;
  icon?: string | null;
  theme_color?: string | null;
  entry: string;
  files: Array<{ path: string; hash: string; type: string; size: number; risk: number }>;
  upstream?: Record<string, unknown> | null;
}

export type RoomVisibility = 'open' | 'closed';

export interface RoomStyle {
  readonly wallpaper?: string;
  readonly accent?: string;
  readonly theme?: 'system' | 'light' | 'dark';
  readonly chrome?: 'glass' | 'crisp' | 'retro';
}

export interface AllocatedOwnerPage {
  id: string;
  name: string;
  page_url: string;
  /** First-open link (`openPageUrl`). */
  open_url?: string;
  bare_url?: string;
  invite_url?: string;
  version: number;
  application: { id: string };
  lifetime: 'ephemeral' | 'ad_hoc';
  /** An ephemeral page's deletion time; null otherwise. */
  expires_at: number | null;
}

export type ForkLifetime = 'ephemeral' | 'ad_hoc';

/** A fork form's `lifetime` field: `ephemeral` (a 24h tryout) or `ad_hoc` (default). */
export function forkLifetime(value: unknown): ForkLifetime {
  if (value === undefined || value === null || value === '' || value === 'ad_hoc') return 'ad_hoc';
  if (value === 'ephemeral') return 'ephemeral';
  throw new HttpError(400, 'invalid_lifetime', 'lifetime must be ephemeral or ad_hoc');
}

function pageStub(env: Env, id: string): DurableObjectStub {
  return env.TENDRIL.get(env.TENDRIL.idFromName(id));
}

/** Authorize and list the source's current publication: its owner, or anyone signed in on a public page. */
async function copySource(env: Env, accountId: string, sourceId: string, { hasHandoff = false } = {}): Promise<CopySource> {
  if (!/^[a-z2-7]{12}$/.test(sourceId)) throw new HttpError(400, 'invalid_fork_source', 'Expected a 12-character page id.');
  const response = await pageStub(env, sourceId).fetch(new Request('https://tendril.internal/remix-source', {
    method: 'GET', headers: { 'x-account-id': accountId, ...(hasHandoff ? { 'x-fork-handoff': '1' } : {}) },
  }));
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
    throw new HttpError(response.status, body?.error?.code ?? 'fork_unavailable', body?.error?.message ?? 'Page cannot be forked');
  }
  return await response.json() as CopySource;
}

export async function forkSourceName(env: Env, accountId: string, sourceId: string): Promise<string> {
  return (await copySource(env, accountId, sourceId)).name;
}

/**
 * Allocate a fresh, owner-claimed page object with zero local agent required, optionally
 * copying another page's current publication by content hash (`copyFrom`). Keeps the host
 * application-neutral: only immutable public publication files and host configuration are
 * copied; never private envelopes, control ops, links, agent grants or device keys.
 *
 * An `ephemeral` page (a tryout) takes an active slot only when one is free: it never
 * archives the account's other pages to make room.
 */
export async function createOwnerPage(
  env: Env,
  accountId: string,
  options: {
    /** Retained by the allocating flow before dispatch, for exact retry recovery. */
    applicationId?: string;
    forkHandoff?: Record<string, unknown>;
    name?: string;
    icon?: string | null;
    theme_color?: string | null;
    copyFrom?: CopySource;
    authorityHint?: { mode: 'attested' | 'open'; openRead?: boolean; openWrite?: boolean } | null;
    activitySummary?: string;
    lifetime?: ForkLifetime;
    publicRead?: boolean;
    useApp?: { from: string; log: string; config?: string };
  } = {},
): Promise<AllocatedOwnerPage> {
  if (!env.ACCOUNTS) throw new HttpError(503, 'unavailable', 'Accounts database is not configured');
  if (options.applicationId !== undefined && !/^[0-9a-f]{64}$/.test(options.applicationId)) throw new HttpError(400, 'application_id_invalid');
  const ephemeral = options.lifetime === 'ephemeral';

  for (let attempt = 0; attempt < 3; attempt++) {
    const id = newTendrilId();
    const collidesSub = await env.ACCOUNTS.prepare('SELECT 1 FROM page_subdomains WHERE subdomain = ?').bind(id).first().catch(() => null);
    if (collidesSub) continue;
    const now = Date.now();
    const expiresAt = ephemeral ? now + EPHEMERAL_TTL : null;

    const allowed = await reserveAnonymousCreation(env, id);
    if (!allowed.ok) {
      const body = await allowed.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
      throw new HttpError(allowed.status, body?.error?.code ?? 'admission_denied', body?.error?.message ?? 'Creation temporarily unavailable');
    }
    await allowed.body?.cancel();

    let indexed = false;
    let settled = false;
    const cancel = async () => {
      if (settled) return;
      settled = true;
      try {
        if (indexed) await env.ACCOUNTS.prepare('DELETE FROM tendrils WHERE id = ?').bind(id).run();
      } finally {
        const cancelled = await cancelAnonymousCreation(env, id);
        await cancelled.body?.cancel();
      }
    };

    try {
      if (attempt === 0) await quotaCheckOnCreate(env, accountId);
      // At the active-page limit the least recently active idle page is archived first,
      // except for a tryout: it never displaces the account's real pages.
      await reserveActiveSlot(env, accountId, () => env.ACCOUNTS.prepare(
        `INSERT INTO tendrils (id, owner_account, intended_owner, creator_ip, created_at, claimed_at, lifetime, name, last_active_at, application_id, expires_at, open_readers, summary_json)
          VALUES (?, ?, NULL, NULL, ?, ?, 'ad_hoc', ?, ?, ?, ?, ?, ?)`,
      ).bind(id, accountId, now, now, (options.name ?? 'New Page').slice(0, 100), now, options.applicationId ?? null, expiresAt, options.publicRead === true ? 1 : 0, options.copyFrom ? JSON.stringify({ parent_id: options.copyFrom.id }) : null).run(),
      { makeRoom: !ephemeral });
      indexed = true;

      const acctPref = await env.ACCOUNTS.prepare('SELECT default_paranoid FROM accounts WHERE id = ?')
        .bind(accountId).first<{ default_paranoid: number }>().catch(() => null);
      const res = await pageStub(env, id).fetch(new Request('https://tendril.internal/create-owned', {
        method: 'POST',
        headers: {
          'x-tendril-id': id,
          'x-account-id': accountId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: options.name ?? 'New Page',
          ...(options.applicationId ? { applicationId: options.applicationId } : {}),
          ...(options.forkHandoff ? { forkHandoff: options.forkHandoff } : {}),
          ...(options.icon ? { icon: options.icon } : {}),
          ...(options.theme_color ? { theme_color: options.theme_color } : {}),
          ...(options.copyFrom ? { copyFrom: { sourceId: options.copyFrom.id, entry: options.copyFrom.entry, files: options.copyFrom.files, ...(options.copyFrom.upstream ? { upstream: options.copyFrom.upstream } : {}) } } : {}),
          defaultParanoid: Boolean(acctPref?.default_paranoid),
          authorityHint: options.authorityHint ?? null,
          ...(options.publicRead === true ? { publicRead: true } : {}),
          ...(options.useApp ? { useApp: options.useApp } : {}),
          ...(ephemeral ? { lifetime: 'ephemeral', expiresAt } : {}),
          activitySummary: options.activitySummary ?? null,
        }),
      }));

      if (res.status === 409) {
        const body = await res.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
        await cancel();
        if (body?.error?.code === 'exists') continue;
        throw new HttpError(409, body?.error?.code ?? 'create_failed', body?.error?.message ?? 'Could not create page');
      }
      if (!res.ok) {
        const errBody = await res.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
        await cancel();
        throw new HttpError(res.status, errBody?.error?.code ?? 'create_failed', errBody?.error?.message ?? 'Could not create page');
      }
      settled = true;
      const released = await releaseAnonymousCreation(env, id);
      await released.body?.cancel();
      return await res.json() as AllocatedOwnerPage;
    } catch (err) {
      await cancel();
      throw err;
    }
  }
  throw new HttpError(503, 'id_collision', 'Could not allocate a unique page ID; please try again.');
}

export interface ForkAllocation {
  accountId: string;
  /** `ephemeral`: a 24h tryout that never displaces the account's pages; `ad_hoc`: an ordinary page. */
  lifetime: ForkLifetime;
  name?: string;
  /** Retained before dispatch so a retried allocation finds its page (`findAllocatedPage`). */
  applicationId?: string;
  /** Browser state transfer: the target opens with this handoff (page-forks.ts). */
  handoff?: Record<string, unknown>;
  /** Make the allocated fork publicly readable (`open_readers: true`, public log). */
  publicRead?: boolean;
  /**
   * "Use this app": a private page whose source builds on the source page (tendril.json `upstream`)
   * instead of copying it. `config` is an opaque setting for the app, put in `configuration.config`.
   */
  use?: { config?: string };
}

/** The longest `config` a "use this app" link carries (contract/source-upstreams.mjs `MAX_APP_CONFIG`). */
const APP_CONFIG_LIMIT = 2048;
/** A link's `config` value, or undefined. */
export function appConfig(value: string | null): string | undefined {
  if (value === null || value === '') return undefined;
  if (value.length > APP_CONFIG_LIMIT) throw new HttpError(400, 'app_config_invalid', `config may have at most ${APP_CONFIG_LIMIT} characters`);
  return value;
}

/**
 * The one fork allocation. Dashboard Remix/Fork, `/fork` and the browser fork panel are
 * thin forms over it. Allowed for the source's owner or anyone signed in on a public
 * (`open_readers`) page. Copies only the source's current publication, by content hash, and
 * rewrites `configuration.json` for the new page; state moves only device to device.
 * Never call it under the source page's authority lock: it does account and R2 I/O.
 */
export async function allocateFork(env: Env, sourceId: string, request: ForkAllocation): Promise<AllocatedOwnerPage> {
  const source = await copySource(env, request.accountId, sourceId, { hasHandoff: Boolean(request.handoff) });
  if (request.use) return useApp(env, source, request, request.use);
  return createOwnerPage(env, request.accountId, {
    name: (request.name?.trim() || `${source.name} (Fork)`).slice(0, 80),
    ...(request.applicationId ? { applicationId: request.applicationId } : {}),
    ...(request.handoff ? { forkHandoff: request.handoff } : {}),
    ...(request.publicRead === true ? { publicRead: true } : {}),
    lifetime: request.lifetime,
    icon: source.icon ?? null,
    theme_color: source.theme_color ?? null,
    copyFrom: source,
    activitySummary: request.handoff ? `Prepared a page fork from ${source.id}` : `Forked the app of page ${source.id} (fresh isolated log)`,
  });
}

/** A page over a public one: it opens on the app's current release at once, and its source follows the app's page. */
function useApp(env: Env, source: CopySource, request: ForkAllocation, { config }: { config?: string }): Promise<AllocatedOwnerPage> {
  const from = source.upstream?.url, log = source.upstream?.logId;
  if (typeof from !== 'string' || typeof log !== 'string') throw new HttpError(409, 'app_not_public', 'Only a public page can be used as an app. Copy this one instead.');
  if (!source.files.some(file => file.path === 'configuration.json')) throw new HttpError(409, 'app_configuration_missing', 'This page was published without a configuration. Copy it instead.');
  return createOwnerPage(env, request.accountId, {
    name: (request.name?.trim() || source.name).slice(0, 80),
    lifetime: request.lifetime,
    icon: source.icon ?? null,
    theme_color: source.theme_color ?? null,
    copyFrom: { ...source, upstream: null },
    useApp: { from, log, ...(config !== undefined ? { config } : {}) },
    activitySummary: `Started on the app of page ${source.id}`,
  });
}

export interface TransitoryForkAllocation {
  name: string;
  description?: string;
  style?: RoomStyle;
  visibility: RoomVisibility;
  participantCap: number;
  applicationId: string;
  parentId: string;
  parentOrigin: string;
  handoff?: Record<string, unknown>;
  creatorIp?: string | null;
}

/**
 * Allocate an unowned 24h ephemeral shared room forked from a public (`open_readers`) page.
 * Gated by `anonymous_creations` (no account sign-in required). Open rooms are publicly readable
 * and listed on their parent; closed rooms are unlisted and joinable via their invite link `/s/<key>/`.
 */
export async function allocateTransitoryFork(env: Env, sourceId: string, request: TransitoryForkAllocation): Promise<AllocatedOwnerPage> {
  if (!env.ACCOUNTS) throw new HttpError(503, 'unavailable', 'Accounts database is not configured');
  if (!/^[a-z2-7]{12}$/.test(sourceId)) throw new HttpError(400, 'invalid_fork_source', 'Expected a 12-character page id.');
  if (!/^[0-9a-f]{64}$/.test(request.applicationId)) throw new HttpError(400, 'application_id_invalid');

  const srcRes = await pageStub(env, sourceId).fetch(new Request('https://tendril.internal/remix-source', {
    method: 'GET',
    headers: { 'x-transitory-fork': '1', ...(request.handoff ? { 'x-fork-handoff': '1' } : {}) },
  }));
  if (!srcRes.ok) {
    const body = await srcRes.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
    throw new HttpError(srcRes.status, body?.error?.code ?? 'fork_unavailable', body?.error?.message ?? 'Page cannot be forked');
  }
  const source = await srcRes.json() as CopySource;

  for (let attempt = 0; attempt < 3; attempt++) {
    const id = newTendrilId();
    const collidesSub = await env.ACCOUNTS.prepare('SELECT 1 FROM page_subdomains WHERE subdomain = ?').bind(id).first().catch(() => null);
    if (collidesSub) continue;
    const now = Date.now();
    const expiresAt = now + EPHEMERAL_TTL;

    const allowed = await reserveAnonymousCreation(env, id);
    if (!allowed.ok) {
      const body = await allowed.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
      throw new HttpError(allowed.status, body?.error?.code ?? 'admission_denied', body?.error?.message ?? 'Creation temporarily unavailable');
    }
    await allowed.body?.cancel();

    let indexed = false;
    let settled = false;
    const cancel = async () => {
      if (settled) return;
      settled = true;
      try {
        if (indexed) await env.ACCOUNTS.prepare('DELETE FROM tendrils WHERE id = ?').bind(id).run();
      } finally {
        const cancelled = await cancelAnonymousCreation(env, id);
        await cancelled.body?.cancel();
      }
    };

    try {
      await env.ACCOUNTS.prepare(
        `INSERT INTO tendrils (id, owner_account, intended_owner, creator_ip, created_at, claimed_at, lifetime, name, last_active_at, application_id, expires_at, open_readers, open_writers, summary_json)
          VALUES (?, NULL, NULL, ?, ?, NULL, 'ad_hoc', ?, ?, ?, ?, ?, 1, ?)`,
      ).bind(
        id,
        request.creatorIp ?? null,
        now,
        request.name.slice(0, 100),
        now,
        request.applicationId,
        expiresAt,
        request.visibility === 'open' ? 1 : 0,
        JSON.stringify({ parent_id: request.parentId }),
      ).run();
      indexed = true;

      const res = await pageStub(env, id).fetch(new Request('https://tendril.internal/create-transitory', {
        method: 'POST',
        headers: { 'x-tendril-id': id, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: request.name,
          ...(request.description ? { description: request.description } : {}),
          ...(request.style ? { style: request.style } : {}),
          visibility: request.visibility,
          participantCap: request.participantCap,
          parentId: request.parentId,
          parentOrigin: request.parentOrigin,
          applicationId: request.applicationId,
          ...(request.handoff ? { forkHandoff: request.handoff } : {}),
          expiresAt,
          icon: source.icon ?? null,
          theme_color: source.theme_color ?? null,
          copyFrom: { sourceId: source.id, entry: source.entry, files: source.files, ...(source.upstream ? { upstream: source.upstream } : {}) },
        }),
      }));

      if (res.status === 409) {
        const body = await res.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
        await cancel();
        if (body?.error?.code === 'exists') continue;
        throw new HttpError(409, body?.error?.code ?? 'create_failed', body?.error?.message ?? 'Could not create shared room');
      }
      if (!res.ok) {
        const errBody = await res.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
        await cancel();
        throw new HttpError(res.status, errBody?.error?.code ?? 'create_failed', errBody?.error?.message ?? 'Could not create shared room');
      }
      settled = true;
      return await res.json() as AllocatedOwnerPage;
    } catch (err) {
      await cancel();
      throw err;
    }
  }
  throw new HttpError(503, 'id_collision', 'Could not allocate a unique room ID; please try again.');
}

/** The page an earlier allocation with this retained application id created, if any. */
export async function findAllocatedPage(env: Env, accountId: string, applicationId: string): Promise<AllocatedOwnerPage | null> {
  const rows = await env.ACCOUNTS.prepare('SELECT id FROM tendrils WHERE owner_account = ? AND application_id = ? LIMIT 2')
    .bind(accountId, applicationId).all<{ id: string }>();
  if (rows.results.length > 1) throw new HttpError(409, 'fork_allocation_ambiguous', 'More than one page has the retained application identity. No page was selected.');
  const id = rows.results[0]?.id;
  if (!id) return null;
  const response = await pageStub(env, id).fetch(new Request('https://tendril.internal/account/summary', { headers: { 'x-account-id': accountId } }));
  if (!response.ok) { await response.body?.cancel(); return null; }
  const summary = await response.json() as Omit<AllocatedOwnerPage, 'id'> & { lifetime: string };
  if (summary.application?.id !== applicationId) return null;
  return { id, name: summary.name, page_url: summary.page_url, ...(summary.open_url ? { open_url: summary.open_url } : {}),
    version: summary.version, application: summary.application,
    lifetime: summary.lifetime === 'ephemeral' ? 'ephemeral' : 'ad_hoc', expires_at: summary.expires_at ?? null };
}

/**
 * Permanently delete all unowned anonymous transitory shared rooms (`owner_account IS NULL`)
 * forked from `parentId`. Only the owner of `parentId` may invoke this.
 */
export async function purgeTransitoryChildren(
  env: Env,
  accountId: string,
  parentId: string,
): Promise<{ parentId: string; deleted: string[]; failed: string[] }> {
  if (!env.ACCOUNTS) throw new HttpError(503, 'unavailable', 'Accounts database is not configured');
  const owned = await env.ACCOUNTS.prepare('SELECT 1 FROM tendrils WHERE id = ? AND owner_account = ?')
    .bind(parentId, accountId)
    .first();
  if (!owned) throw new HttpError(404, 'not_found', 'No such page');
  const deleted: string[] = [];
  const failed: string[] = [];
  const seen = new Set<string>();
  for (;;) {
    const rows = await env.ACCOUNTS.prepare(
      `SELECT id FROM tendrils WHERE owner_account IS NULL AND json_extract(summary_json, '$.parent_id') = ? LIMIT 100`,
    ).bind(parentId).all<{ id: string }>();
    const batch = rows.results.map(r => r.id).filter(id => !seen.has(id));
    if (batch.length === 0) break;
    for (const id of batch) seen.add(id);
    await Promise.all(batch.map(async id => {
      try {
        const res = await pageStub(env, id).fetch(new Request('https://tendril.internal/transitory/delete', {
          method: 'POST',
          headers: { 'x-parent-id': parentId },
        }));
        await res.body?.cancel();
        if (res.ok) deleted.push(id);
        else failed.push(id);
      } catch {
        failed.push(id);
      }
    }));
  }
  return { parentId, deleted, failed };
}
