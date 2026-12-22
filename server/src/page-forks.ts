/**
 * The browser fork panel's allocation (`POST _tendril/forks`): a retained, retryable fork
 * intent over `allocateFork`. All state and key transfer stays between browser devices.
 *
 * The intent bookkeeping runs in synchronous steps; the allocation (account, R2 and target
 * page I/O) runs between them. A retried request whose earlier allocation reply
 * was lost finds its page by the retained application id (`findAllocatedPage`).
 */
import type { Tendril } from './tendril';
import type { Principal } from './access';
import { allows, currentPrincipal } from './access';
import { isAllowedPageHost } from './hostnames';
import { pageLogId } from './log-service';
import { HttpError, json, readJson } from './http';
import { HOUR } from './limits';
import { allocateFork, allocateTransitoryFork, findAllocatedPage, type AllocatedOwnerPage, type RoomStyle, type RoomVisibility } from './owner-pages';
import { requireWritesOpen } from './service-state';
import { pageOriginForLabel, pageUrl } from './urls';
import { validateSchema, schemas } from '../../contract/index.mjs';

export const DEFAULT_TRANSITORY_PARTICIPANT_CAP = 10;

export function parseRoomStyle(raw: unknown): RoomStyle | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: { wallpaper?: string; accent?: string; theme?: 'system' | 'light' | 'dark'; chrome?: 'glass' | 'crisp' | 'retro' } = {};
  if (typeof src.wallpaper === 'string' && src.wallpaper.trim() && src.wallpaper.length <= 64 && /^[a-zA-Z0-9._#(), %:-]+$/u.test(src.wallpaper)) {
    out.wallpaper = src.wallpaper.trim();
  }
  if (typeof src.accent === 'string' && src.accent.trim() && src.accent.length <= 32 && /^[a-zA-Z0-9#-]+$/u.test(src.accent)) {
    out.accent = src.accent.trim();
  }
  if (src.theme === 'system' || src.theme === 'light' || src.theme === 'dark') out.theme = src.theme;
  if (src.chrome === 'glass' || src.chrome === 'crisp' || src.chrome === 'retro') out.chrome = src.chrome;
  return Object.keys(out).length > 0 ? out : undefined;
}

type Starter = 'clean' | 'state' | 'follow';
interface ForkRequest {
  readonly requestId: string;
  readonly name: string;
  readonly description?: string;
  readonly mode: 'closed' | 'open';
  readonly announce: boolean;
  readonly publicRead?: boolean;
  readonly keepParentWriters: boolean;
  readonly lifetime: 'ephemeral' | 'ad_hoc';
  readonly starter: Starter;
  readonly transitory?: boolean;
  readonly visibility?: RoomVisibility;
  readonly participantCap?: number;
  readonly style?: RoomStyle;
}
interface ForkIntent {
  readonly accountId: string;
  readonly request: ForkRequest;
  readonly createdAt: number;
  readonly applicationId: string;
  readonly handoff: {
    requestId: string; sourceOrigin: string; parentLogId: string; mode: 'closed' | 'open'; label: string;
    description?: string; publicRead?: boolean;
    keepParentWriters: boolean; lifetime: 'ephemeral' | 'ad_hoc'; starter: Starter;
    /** Public parent address for following (`open`) or pulling public CAS state (`state`). */
    parentUrl?: string;
  };
  readonly dispatched?: boolean;
  readonly result?: AllocatedOwnerPage;
}

/** A fork intent is retried within this window; older ones are purged. */
export const FORK_INTENT_TTL = 24 * HOUR;
/** Open fork intents per page, and per account on one page. */
export const FORK_INTENTS_PER_PAGE = 256;
export const FORK_INTENTS_PER_ACCOUNT = 16;
const PREFIX = 'fork:';
const RANGE = "k >= 'fork:' AND k < 'fork;'";

function parseRequest(input: Record<string, unknown>): ForkRequest {
  if (validateSchema(schemas.pageForkRequest, input).length || typeof input.name !== 'string' || !input.name.trim()) throw new HttpError(400, 'fork_request_invalid');
  const transitory = input.transitory === true;
  const mode = input.mode as 'closed' | 'open';
  // Only a shared room, which no account owns, is ephemeral.
  const lifetime = transitory ? 'ephemeral' as const : 'ad_hoc' as const;
  const starter = (transitory ? (input.starter === 'clean' ? 'clean' : 'state') : (input.starter ?? (mode === 'open' ? 'follow' : 'state'))) as Starter;
  // One policy: following the parent is `open`; a shared room or a clean start is a closed copy.
  if ((starter === 'follow') !== (mode === 'open') || (transitory ? mode !== 'closed' : input.lifetime === 'ephemeral') ||
      (input.keepParentWriters === true && mode !== 'open')) throw new HttpError(400, 'fork_request_invalid');
  const description = typeof input.description === 'string' && input.description.trim()
    ? input.description.trim().slice(0, 240)
    : undefined;
  const visibility: RoomVisibility | undefined = transitory
    ? (input.visibility === 'closed' ? 'closed' : 'open')
    : undefined;
  const publicRead = transitory
    ? (visibility === 'open' ? true : undefined)
    : (input.publicRead === true ? true : undefined);
  const participantCap = transitory
    ? (typeof input.participantCap === 'number' && Number.isSafeInteger(input.participantCap) && input.participantCap >= 2 && input.participantCap <= 64
      ? input.participantCap : DEFAULT_TRANSITORY_PARTICIPANT_CAP)
    : undefined;
  const style = parseRoomStyle(input.style);
  const announce = transitory ? visibility === 'open' : (input.announce as boolean);
  return {
    requestId: input.requestId as string,
    name: input.name.trim(),
    ...(description ? { description } : {}),
    mode,
    announce,
    ...(publicRead ? { publicRead } : {}),
    keepParentWriters: transitory ? false : (input.keepParentWriters as boolean),
    lifetime,
    starter,
    ...(transitory ? { transitory: true, visibility, participantCap } : {}),
    ...(style ? { style } : {}),
  };
}

/** Transitory room allocations in flight on this page's object, by intent key. */
const allocations = new WeakMap<Tendril, Map<string, Promise<unknown>>>();
function transitoryAllocations(t: Tendril): Map<string, Promise<unknown>> {
  let running = allocations.get(t);
  if (!running) allocations.set(t, running = new Map());
  return running;
}

/** Purge expired intents, then enforce the page and per-account bounds for a new one. */
function admitIntent(t: Tendril, accountId: string, { windowMs = FORK_INTENT_TTL, perAccountLimit = FORK_INTENTS_PER_ACCOUNT } = {}): void {
  const now = t.now();
  let total = 0, mine = 0;
  for (const { k, v } of t.db.all<{ k: string; v: string }>(`SELECT k, v FROM meta WHERE ${RANGE}`)) {
    const intent = JSON.parse(v) as Partial<ForkIntent>;
    if (typeof intent.createdAt !== 'number' || intent.createdAt + FORK_INTENT_TTL <= now) { t.db.del(k); continue; }
    total++;
    if (intent.accountId === accountId && intent.createdAt + windowMs > now) mine++;
  }
  if (mine >= perAccountLimit) throw new HttpError(429, 'fork_intent_limit', 'You have too many fork requests on this page in progress. Try again in a few minutes.');
  if (total >= FORK_INTENTS_PER_PAGE) throw new HttpError(429, 'fork_intent_limit', 'This page has too many fork requests in progress. Try again later.');
}

/** Copies announced on this page, at most this many (the oldest go first). */
export const ANNOUNCED_FORKS_MAX = 256;
const ANNOUNCED = 'forked:';
const ANNOUNCED_RANGE = "k >= 'forked:' AND k < 'forked;'";
export interface AnnouncedFork {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly style?: RoomStyle;
  readonly publicRead?: boolean;
  readonly visibility?: RoomVisibility;
  readonly participants?: number;
  readonly participantCap?: number;
  readonly expiresAt?: number | null;
  readonly transitory?: boolean;
  readonly origin: string;
  readonly announcedAt: number;
  readonly updatedAt?: number;
}

/**
 * Announce a copy on its parent page: its id, name, optional description, style, live participant
 * count and origin, never its keyed link (opening a private/closed copy still needs its invite link;
 * an open public-read copy opens directly).
 */
export function announceFork(t: Tendril, fork: {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly style?: RoomStyle;
  readonly publicRead?: boolean;
  readonly visibility?: RoomVisibility;
  readonly participants?: number;
  readonly participantCap?: number;
  readonly expiresAt?: number | null;
  readonly transitory?: boolean;
}): AnnouncedFork {
  if (!/^[a-z2-7]{12}$/u.test(fork.id) || typeof fork.name !== 'string' || !fork.name.trim() || fork.name.length > 100) throw new HttpError(400, 'fork_announce_invalid');
  const existing = t.db.get<AnnouncedFork | null>(`${ANNOUNCED}${fork.id}`, null);
  const description = typeof fork.description === 'string' && fork.description.trim() ? fork.description.trim().slice(0, 240) : undefined;
  const style = parseRoomStyle(fork.style);
  const now = t.now();
  const announced: AnnouncedFork = {
    id: fork.id,
    name: fork.name.trim(),
    ...(description ? { description } : {}),
    ...(style ? { style } : {}),
    ...(fork.publicRead === true ? { publicRead: true } : {}),
    ...(fork.visibility ? { visibility: fork.visibility } : {}),
    ...(typeof fork.participants === 'number' && Number.isFinite(fork.participants) ? { participants: Math.max(0, Math.floor(fork.participants)) } : {}),
    ...(typeof fork.participantCap === 'number' && Number.isSafeInteger(fork.participantCap) ? { participantCap: fork.participantCap } : {}),
    ...(typeof fork.expiresAt === 'number' && Number.isFinite(fork.expiresAt) ? { expiresAt: fork.expiresAt } : {}),
    ...(fork.transitory === true ? { transitory: true } : {}),
    origin: pageOriginForLabel(t.env, fork.id),
    announcedAt: existing?.announcedAt ?? now,
    updatedAt: now,
  };
  t.db.set(`${ANNOUNCED}${fork.id}`, announced);
  const all = announcedForks(t);
  for (const old of all.slice(0, Math.max(0, all.length - ANNOUNCED_FORKS_MAX))) t.db.del(`${ANNOUNCED}${old.id}`);
  return announced;
}

/** Update or remove an announced child room's live metadata/participant count on its parent page. */
export function handleForkStatusUpdate(t: Tendril, body: Record<string, unknown>): { ok: true } {
  const id = typeof body.id === 'string' ? body.id : '';
  if (!/^[a-z2-7]{12}$/u.test(id)) throw new HttpError(400, 'fork_announce_invalid');
  const key = `${ANNOUNCED}${id}`;
  if (body.deleted === true) {
    t.db.del(key);
    return { ok: true };
  }
  const existing = t.db.get<AnnouncedFork | null>(key, null);
  // A status update refreshes an announcement; it creates one only for an open transitory room
  // (one reopened after closing). Any other copy is announced only when its creator asked
  // (`announce`), so a private copy's name never reaches its parent's public list.
  if (!existing && !(body.transitory === true && body.visibility === 'open')) return { ok: true };
  if (body.visibility === 'closed') {
    // A room that closes leaves the list; a private copy its creator announced stays listed as it was
    if (existing && (existing.transitory === true || existing.visibility === 'open')) t.db.del(key);
    return { ok: true };
  }
  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 100) : existing?.name;
  if (!name) return { ok: true };
  const description = body.description !== undefined
    ? (typeof body.description === 'string' && body.description.trim() ? body.description.trim().slice(0, 240) : undefined)
    : existing?.description;
  const style = body.style !== undefined ? parseRoomStyle(body.style) : existing?.style;
  const participants = typeof body.participants === 'number' && Number.isFinite(body.participants)
    ? Math.max(0, Math.floor(body.participants))
    : existing?.participants;
  const participantCap = typeof body.participantCap === 'number' && Number.isSafeInteger(body.participantCap)
    ? body.participantCap
    : existing?.participantCap;
  const expiresAt = typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)
    ? body.expiresAt
    : existing?.expiresAt;
  const visibility: RoomVisibility | undefined = body.visibility === 'open' ? 'open' : existing?.visibility;
  const publicRead = body.publicRead === true || visibility === 'open' || existing?.publicRead === true;
  announceFork(t, {
    id,
    name,
    ...(description ? { description } : {}),
    ...(style ? { style } : {}),
    ...(publicRead ? { publicRead: true } : {}),
    ...(visibility ? { visibility } : {}),
    ...(participants !== undefined ? { participants } : {}),
    ...(participantCap !== undefined ? { participantCap } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(body.transitory === true || existing?.transitory === true ? { transitory: true } : {}),
  });
  return { ok: true };
}

/** The live copies announced on this page, pruning any expired ephemeral rooms. */
export function announcedForks(t: Tendril): AnnouncedFork[] {
  const now = t.now();
  const out: AnnouncedFork[] = [];
  for (const row of t.db.all<{ k: string; v: string }>(`SELECT k, v FROM meta WHERE ${ANNOUNCED_RANGE}`)) {
    const item = JSON.parse(row.v) as AnnouncedFork;
    if (typeof item.expiresAt === 'number' && item.expiresAt <= now) {
      t.db.del(row.k);
      continue;
    }
    out.push(item);
  }
  return out.sort((a, b) => a.announcedAt - b.announcedAt || (a.id < b.id ? -1 : 1));
}

export async function handlePageForks(t: Tendril, req: Request, principal: Principal): Promise<Response> {
  // Anyone who reads the page sees the copies announced on it (with public CORS on open-read pages
  // so child transitory rooms can list sibling open rooms from their parent's directory).
  if (req.method === 'GET') {
    const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
    if (t.db.get<boolean>('open_readers', false)) headers['Access-Control-Allow-Origin'] = '*';
    return json({ forks: announcedForks(t) }, 200, headers);
  }
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  const openPublicSource = t.db.get<boolean>('open_readers', false);
  const isOwner = principal.kind === 'page' && Boolean(principal.accountId) && allows(principal, 'page.owner');
  // The handoff names the origin the target page trusts for the encrypted transfer. Only an
  // origin this page is actually served from (as routed by the host) can become it.
  const sourceOrigin = req.headers.get('x-tendril-origin');
  if (!sourceOrigin || req.headers.get('Origin') !== sourceOrigin || !await isPageOrigin(t, sourceOrigin)) throw new HttpError(403, 'bad_origin', 'Request must originate from this page');
  const request = parseRequest(await readJson(req, 4096));

  // Anonymous (or signed-in) transitory shared room fork on a public page: no account required,
  // 24h ephemeral lifetime, soft participant cap (default 10), immediately in shared mode!
  if (request.transitory === true) {
    if (!openPublicSource && !isOwner) {
      throw new HttpError(403, 'owner_required', 'Transitory shared rooms can only be created from a public page.');
    }
    await requireWritesOpen(t.env);
    const key = `${PREFIX}${request.requestId}`;
    const visitorIp = (req.headers.get('x-visitor-ip') ?? req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for') ?? 'unknown').slice(0, 64);
    const creatorKey = principal.kind === 'page' && principal.accountId
      ? `acct:${principal.accountId}`
      : `anon:${visitorIp}`;
    // A retry of a request still being allocated waits for it and answers with its room
    await transitoryAllocations(t).get(key)?.catch(() => {});
    const existing = t.db.get<ForkIntent | null>(key, null);
    if (existing?.result && existing.createdAt + FORK_INTENT_TTL > t.now()) {
      return json({
        ...existing.result,
        transitory: true,
        visibility: existing.request.visibility ?? request.visibility ?? 'open',
        participantCap: existing.request.participantCap ?? request.participantCap ?? DEFAULT_TRANSITORY_PARTICIPANT_CAP,
        forkHandoff: existing.handoff,
      }, 200, { 'Cache-Control': 'no-store' });
    }
    admitIntent(t, creatorKey, { windowMs: HOUR, perAccountLimit: 32 });
    const applicationId = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
    const visibility = request.visibility ?? 'open';
    const participantCap = request.participantCap ?? DEFAULT_TRANSITORY_PARTICIPANT_CAP;
    const handoff = {
      requestId: request.requestId,
      sourceOrigin,
      parentLogId: pageLogId(t) ?? '0'.repeat(64),
      mode: 'closed' as const,
      label: request.name,
      ...(request.description ? { description: request.description } : {}),
      ...(visibility === 'open' ? { publicRead: true } : {}),
      keepParentWriters: false,
      lifetime: 'ephemeral' as const,
      starter: request.starter,
      ...(openPublicSource ? { parentUrl: `${pageOriginForLabel(t.env, t.tid)}/` } : {}),
    };
    // Record the intent before allocating (admitIntent above ran with no await since), so parallel
    // requests from one visitor count each other against the per-visitor limit
    t.db.set(key, { accountId: creatorKey, request, createdAt: t.now(), applicationId, handoff } satisfies ForkIntent);
    const allocation = allocateTransitoryFork(t.env, t.tid, {
      name: request.name,
      ...(request.description ? { description: request.description } : {}),
      ...(request.style ? { style: request.style } : {}),
      visibility,
      participantCap,
      applicationId,
      parentId: t.tid,
      parentOrigin: sourceOrigin,
      handoff,
      creatorIp: visitorIp && visitorIp !== 'unknown' ? visitorIp : null,
    });
    transitoryAllocations(t).set(key, allocation);
    let allocated: Awaited<typeof allocation>;
    try {
      allocated = await allocation;
    } catch (error) {
      // A failed allocation counts against nobody
      if (!t.db.get<ForkIntent | null>(key, null)?.result) t.db.del(key);
      throw error;
    } finally {
      transitoryAllocations(t).delete(key);
    }
    t.db.set(key, {
      accountId: creatorKey,
      request,
      createdAt: t.now(),
      applicationId,
      handoff,
      dispatched: true,
      result: allocated,
    } satisfies ForkIntent);
    if (visibility === 'open') {
      announceFork(t, {
        id: allocated.id,
        name: request.name,
        ...(request.description ? { description: request.description } : {}),
        ...(request.style ? { style: request.style } : {}),
        publicRead: true,
        visibility: 'open',
        participants: 0,
        participantCap,
        expiresAt: allocated.expires_at ?? null,
        transitory: true,
      });
    }
    return json({
      ...allocated,
      transitory: true,
      visibility,
      participantCap,
      forkHandoff: handoff,
      ...(request.description ? { description: request.description } : {}),
      ...(request.style ? { style: request.style } : {}),
    }, 201, { 'Cache-Control': 'no-store' });
  }

  if (openPublicSource && principal.kind === 'page' && !principal.accountId) {
    throw new HttpError(401, 'account_sign_in_required', 'Sign in to your account on this public page to create a fork.');
  }
  if (!isOwner && !(openPublicSource && principal.kind === 'page' && principal.accountId)) {
    throw new HttpError(403, 'owner_required', 'Sign in as this page’s owner (or any signed-in user on a public page) to allocate a browser fork.');
  }
  const accountId = principal.accountId!;
  // Parent writers are an owner's grant: only the source's owner may carry them into a fork.
  if (request.keepParentWriters && !isOwner) throw new HttpError(403, 'owner_required', 'Only the page owner can keep its writers in a fork.');
  const key = `${PREFIX}${request.requestId}`;
  const authorize = () => {
    if (!currentPrincipal(t, principal)) throw new HttpError(403, 'owner_required');
    const stillOwner = t.db.get<string | null>('owner_account', null) === accountId;
    if (!stillOwner && (request.keepParentWriters || !t.db.get<boolean>('open_readers', false))) throw new HttpError(403, 'owner_required');
  };

  // 1. In one synchronous step: authorize, then retain or reuse the exact intent.
  await requireWritesOpen(t.env);
  const step = (() => {
    authorize();
    const logId = pageLogId(t);
    if (!logId) throw new HttpError(409, 'application_uninitialized', 'Open this page’s data before forking it.');
    const isPublicSource = t.db.get<boolean>('open_readers', false);
    if (!isOwner && !isPublicSource) throw new HttpError(403, 'owner_required');
    // A copy that follows pulls the parent's public commands from its page log, which anyone may read
    // on a public page only: a private page's writes stay under its own keys
    if (request.mode === 'open' && !isPublicSource) throw new HttpError(409, 'fork_follow_private', 'A copy of a private page cannot follow it. Make an independent copy.');
    let intent = t.db.get<ForkIntent | null>(key, null);
    if (intent && intent.createdAt + FORK_INTENT_TTL <= t.now()) { t.db.del(key); intent = null; }
    if (intent && (intent.accountId !== accountId || JSON.stringify(intent.request) !== JSON.stringify(request))) throw new HttpError(409, 'fork_intent_mismatch', 'Retry the original name, mode and announcement choice.');
    if (!intent) {
      admitIntent(t, accountId);
      intent = { accountId, request, createdAt: t.now(), applicationId: Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join(''),
        handoff: { requestId: request.requestId, sourceOrigin, parentLogId: logId, mode: request.mode, label: request.name,
          ...(request.description ? { description: request.description } : {}),
          ...(request.publicRead ? { publicRead: true } : {}),
          keepParentWriters: request.keepParentWriters, lifetime: request.lifetime, starter: request.starter,
          ...(isPublicSource && (request.mode === 'open' || request.starter === 'state') ? { parentUrl: `${pageOriginForLabel(t.env, t.tid)}/` } : {}) } };
    }
    const wasDispatched = intent.dispatched === true;
    if (!intent.result && !wasDispatched) intent = { ...intent, dispatched: true };
    t.db.set(key, intent);
    return { intent, wasDispatched };
  })();
  let { intent } = step;
  if (intent.result) return json({ ...intent.result, forkHandoff: intent.handoff }, 200, { 'Cache-Control': 'no-store' });

  // 2. Outside the lock: find the page an earlier (lost) reply created, or allocate it.
  let allocated = step.wasDispatched ? await findAllocatedPage(t.env, accountId, intent.applicationId) : null;
  if (step.wasDispatched && !allocated) throw new HttpError(409, 'fork_allocation_uncertain', 'Allocation may have been sent. Retry this same request after the host recovers; a second page was not created.');
  const created = !allocated;
  try {
    allocated ??= await allocateFork(t.env, t.tid, { accountId, name: request.name,
      applicationId: intent.applicationId, handoff: intent.handoff, ...(request.publicRead ? { publicRead: true } : {}) });
  } catch (error) {
    // A failed allocation removed its index row (createOwnerPage), so a retry may dispatch again.
    const current = t.db.get<ForkIntent | null>(key, null);
    if (current && !current.result) t.db.set(key, { ...current, dispatched: false });
    throw error;
  }

  // 3. Synchronously again: record the result for later retries.
  const result = allocated;
  authorize();
  intent = { ...intent, result };
  t.db.set(key, intent);
  if (request.announce) announceFork(t, { id: result.id, name: request.name, ...(request.description ? { description: request.description } : {}), ...(request.publicRead ? { publicRead: true } : {}) });
  return json({ ...result, forkHandoff: intent.handoff }, created ? 201 : 200, { 'Cache-Control': 'no-store' });
}

/** Whether `origin` is one this page is served from (as routed by the host). */
async function isPageOrigin(t: Tendril, origin: string | null): Promise<boolean> {
  if (!origin) return false;
  const pageHost = new URL(pageUrl(t.env, t.tid, 'a'.repeat(26))).hostname.toLowerCase();
  let host: string | null = null; try { host = new URL(origin).hostname.toLowerCase(); } catch {}
  return Boolean(host && (host === pageHost || await isAllowedPageHost(t.env, host, t.tid)));
}
