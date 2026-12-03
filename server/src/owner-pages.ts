/**
 * Owner-direct page allocation: forks (`allocateFork`) and blueprints.
 *
 * Keeps the Tendriller host application-neutral: copies ONLY immutable public publication
 * files (by content hash) + optional host configuration into a fresh owner-claimed page
 * object. Never private envelopes, `control_ops`, links, agent grants or device keys.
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

export interface AllocatedOwnerPage {
  id: string;
  name: string;
  page_url: string;
  /** First-open link (`openPageUrl`). */
  open_url?: string;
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
    blueprint?: Record<string, unknown> | null;
    activitySummary?: string;
    lifetime?: ForkLifetime;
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
    const admission = env.ADMISSION.get(env.ADMISSION.idFromName('global'));
    const allowed = await admission.fetch(new Request('https://admission.internal/reserve', {
      method: 'POST',
      headers: { 'x-tendril-id': id },
    }));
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
        const cancelled = await admission.fetch(new Request('https://admission.internal/cancel', {
          method: 'POST',
          headers: { 'x-tendril-id': id },
        }));
        await cancelled.body?.cancel();
      }
    };

    try {
      if (attempt === 0) await quotaCheckOnCreate(env, accountId);
      // At the active-page limit the least recently active idle page is archived first,
      // except for a tryout: it never displaces the account's real pages.
      await reserveActiveSlot(env, accountId, () => env.ACCOUNTS.prepare(
        `INSERT INTO tendrils (id, owner_account, intended_owner, creator_ip, created_at, claimed_at, lifetime, name, last_active_at, application_id, expires_at)
          VALUES (?, ?, NULL, NULL, ?, ?, 'ad_hoc', ?, ?, ?, ?)`,
      ).bind(id, accountId, now, now, (options.name ?? 'New Page').slice(0, 100), now, options.applicationId ?? null, expiresAt).run(),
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
          ...(options.blueprint ? { blueprint: options.blueprint } : {}),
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
      const released = await admission.fetch(new Request('https://admission.internal/release', {
        method: 'POST',
        headers: { 'x-tendril-id': id },
      }));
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
  /** Browser state transfer: the target opens with this handoff (page-branches.ts). */
  handoff?: Record<string, unknown>;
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
  return createOwnerPage(env, request.accountId, {
    name: (request.name?.trim() || `${source.name} (Fork)`).slice(0, 80),
    ...(request.applicationId ? { applicationId: request.applicationId } : {}),
    ...(request.handoff ? { forkHandoff: request.handoff } : {}),
    lifetime: request.lifetime,
    icon: source.icon ?? null,
    theme_color: source.theme_color ?? null,
    copyFrom: source,
    activitySummary: request.handoff ? `Prepared a page fork from ${source.id}` : `Forked the app of page ${source.id} (fresh isolated log)`,
  });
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

function visibilityAuthorityHint(vis: string): { mode: 'open'; openRead: boolean; openWrite: boolean } | null {
  if (!['private', 'public-read', 'public-write'].includes(vis)) {
    throw new HttpError(400, 'invalid_visibility', 'Choose visibility private, public-read, or public-write.');
  }
  return vis === 'public-write'
    ? { mode: 'open', openRead: true, openWrite: true }
    : vis === 'public-read'
      ? { mode: 'open', openRead: true, openWrite: false }
      : null;
}

/**
 * Launch a fresh, isolated page directly from a portable, secret-free
 * `tendriller-page-blueprint/v1` JSON document. Strictly verifies blueprint format
 * and strips any forbidden secret/state fields. Optionally clones UI assets from
 * `sourcePageId` (owned or public), rewriting `configuration.json` with the
 * validated blueprint and fresh `applicationId`.
 */
export async function createPageFromBlueprint(
  env: Env,
  accountId: string,
  options: {
    blueprint: unknown;
    sourcePageId?: string;
    name?: string;
    visibility?: 'private' | 'public-read' | 'public-write';
  },
): Promise<AllocatedOwnerPage> {
  const bp = options.blueprint as Record<string, any> | null;
  if (!bp || typeof bp !== 'object' || Array.isArray(bp) || bp.format !== 'tendriller-page-blueprint/v1') {
    throw new HttpError(400, 'invalid_blueprint', 'Expected a valid tendriller-page-blueprint/v1 JSON document.');
  }
  if (!bp.reducers || typeof bp.reducers !== 'object' || !bp.reducers.topics || typeof bp.reducers.topics !== 'object') {
    throw new HttpError(400, 'invalid_blueprint', 'Blueprint must include reducers.topics.');
  }
  const imports = bp.reducers.imports && typeof bp.reducers.imports === 'object' ? bp.reducers.imports as Record<string, string> : {};
  const topics = bp.reducers.topics as Record<string, unknown>;
  const casModules = Array.isArray(bp.casModules) ? bp.casModules : [];
  if (casModules.length > 64) throw new HttpError(400, 'invalid_blueprint', 'Blueprint contains too many CAS modules.');
  const cleanModules: Array<{ hash: string; bytesBase64: string }> = [];
  for (const mod of casModules) {
    if (!mod || typeof mod !== 'object' || typeof mod.hash !== 'string' || !/^[0-9a-f]{64}$/.test(mod.hash) || typeof mod.bytesBase64 !== 'string' || mod.bytesBase64.length > 512 * 1024) {
      throw new HttpError(400, 'invalid_blueprint', 'Invalid CAS module entry in blueprint.');
    }
    cleanModules.push({ hash: mod.hash, bytesBase64: mod.bytesBase64 });
  }
  const schemas = Array.isArray(bp.schemas) ? bp.schemas.slice(0, 16) : [];
  const cleanBlueprint = {
    format: 'tendriller-page-blueprint/v1',
    title: typeof bp.title === 'string' ? bp.title.slice(0, 80) : 'Blueprint Page',
    description: typeof bp.description === 'string' ? bp.description.slice(0, 400) : '',
    reducers: { imports, topics },
    casModules: cleanModules,
    schemas,
  };

  const source = options.sourcePageId ? await copySource(env, accountId, options.sourcePageId) : null;

  const vis = options.visibility ?? (bp.authority?.mode === 'open'
    ? (bp.authority.openWrite ? 'public-write' : 'public-read')
    : 'private');
  const authorityHint = visibilityAuthorityHint(vis);
  const pageName = (options.name?.trim() || cleanBlueprint.title || 'Blueprint Page').slice(0, 80);
  return createOwnerPage(env, accountId, {
    name: pageName,
    ...(source ? { copyFrom: source } : {}),
    authorityHint,
    blueprint: cleanBlueprint,
    activitySummary: `Created page from portable PageBlueprint "${cleanBlueprint.title}"`,
  });
}
