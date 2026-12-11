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
import { allocateFork, findAllocatedPage, type AllocatedOwnerPage, type ForkLifetime } from './owner-pages';
import { requireWritesOpen } from './service-state';
import { pageOriginForLabel, pageUrl } from './urls';
import { validateSchema, schemas } from '../../contract/index.mjs';

type Starter = 'clean' | 'state' | 'follow';
interface ForkRequest {
  readonly requestId: string;
  readonly name: string;
  readonly description?: string;
  readonly mode: 'closed' | 'open';
  readonly announce: boolean;
  readonly publicRead?: boolean;
  readonly keepParentWriters: boolean;
  readonly lifetime: ForkLifetime;
  readonly starter: Starter;
}
interface ForkIntent {
  readonly accountId: string;
  readonly request: ForkRequest;
  readonly createdAt: number;
  readonly applicationId: string;
  readonly handoff: {
    requestId: string; sourceOrigin: string; parentLogId: string; mode: 'closed' | 'open'; label: string;
    description?: string; publicRead?: boolean;
    keepParentWriters: boolean; lifetime: ForkLifetime; starter: Starter;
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
  const mode = input.mode as 'closed' | 'open';
  const lifetime = (input.lifetime ?? 'ad_hoc') as ForkLifetime;
  const starter = (input.starter ?? (mode === 'open' ? 'follow' : 'state')) as Starter;
  // One policy: following the parent is `open`; a tryout or clean start is a closed copy.
  if ((starter === 'follow') !== (mode === 'open') || (lifetime === 'ephemeral' && mode !== 'closed') ||
      (input.keepParentWriters === true && mode !== 'open')) throw new HttpError(400, 'fork_request_invalid');
  const description = typeof input.description === 'string' && input.description.trim()
    ? input.description.trim().slice(0, 240)
    : undefined;
  const publicRead = input.publicRead === true ? true : undefined;
  return { requestId: input.requestId as string, name: input.name.trim(), ...(description ? { description } : {}),
    mode, announce: input.announce as boolean, ...(publicRead ? { publicRead } : {}),
    keepParentWriters: input.keepParentWriters as boolean, lifetime, starter };
}

/** Purge expired intents, then enforce the page and per-account bounds for a new one. */
function admitIntent(t: Tendril, accountId: string): void {
  const now = t.now();
  let total = 0, mine = 0;
  for (const { k, v } of t.db.all<{ k: string; v: string }>(`SELECT k, v FROM meta WHERE ${RANGE}`)) {
    const intent = JSON.parse(v) as Partial<ForkIntent>;
    if (typeof intent.createdAt !== 'number' || intent.createdAt + FORK_INTENT_TTL <= now) { t.db.del(k); continue; }
    total++;
    if (intent.accountId === accountId) mine++;
  }
  if (mine >= FORK_INTENTS_PER_ACCOUNT) throw new HttpError(429, 'fork_intent_limit', 'You have too many fork requests on this page in progress. Finish or retry one of them, or wait a day.');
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
  readonly publicRead?: boolean;
  readonly origin: string;
  readonly announcedAt: number;
}

/**
 * Announce a copy on its parent page: its id, name, optional description and origin, never its keyed
 * link (opening a private copy still needs access; a public-read copy opens directly).
 */
export function announceFork(t: Tendril, fork: { readonly id: string; readonly name: string; readonly description?: string; readonly publicRead?: boolean }): AnnouncedFork {
  if (!/^[a-z2-7]{12}$/u.test(fork.id) || typeof fork.name !== 'string' || !fork.name.trim() || fork.name.length > 100) throw new HttpError(400, 'fork_announce_invalid');
  const description = typeof fork.description === 'string' && fork.description.trim() ? fork.description.trim().slice(0, 240) : undefined;
  const announced: AnnouncedFork = {
    id: fork.id,
    name: fork.name.trim(),
    ...(description ? { description } : {}),
    ...(fork.publicRead === true ? { publicRead: true } : {}),
    origin: pageOriginForLabel(t.env, fork.id),
    announcedAt: t.now(),
  };
  t.db.set(`${ANNOUNCED}${fork.id}`, announced);
  const all = announcedForks(t);
  for (const old of all.slice(0, Math.max(0, all.length - ANNOUNCED_FORKS_MAX))) t.db.del(`${ANNOUNCED}${old.id}`);
  return announced;
}

/** The copies announced on this page, oldest first. */
export function announcedForks(t: Tendril): AnnouncedFork[] {
  return t.db.all<{ k: string; v: string }>(`SELECT k, v FROM meta WHERE ${ANNOUNCED_RANGE}`)
    .map(row => JSON.parse(row.v) as AnnouncedFork).sort((a, b) => a.announcedAt - b.announcedAt || (a.id < b.id ? -1 : 1));
}

export async function handlePageForks(t: Tendril, req: Request, principal: Principal): Promise<Response> {
  // Anyone who reads the page sees the copies announced on it
  if (req.method === 'GET') return json({ forks: announcedForks(t) }, 200, { 'Cache-Control': 'no-store' });
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  const openPublicSource = t.db.get<boolean>('open_readers', false);
  const isOwner = principal.kind === 'page' && Boolean(principal.accountId) && allows(principal, 'page.owner');
  if (openPublicSource && principal.kind === 'page' && !principal.accountId) {
    throw new HttpError(401, 'account_sign_in_required', 'Sign in to your account on this public page to create a fork.');
  }
  if (!isOwner && !(openPublicSource && principal.kind === 'page' && principal.accountId)) {
    throw new HttpError(403, 'owner_required', 'Sign in as this page’s owner (or any signed-in user on a public page) to allocate a browser fork.');
  }
  // The handoff names the origin the target page trusts for the encrypted transfer. Only an
  // origin this page is actually served from (as routed by the host) can become it.
  const sourceOrigin = req.headers.get('x-tendril-origin');
  if (!sourceOrigin || req.headers.get('Origin') !== sourceOrigin || !await isPageOrigin(t, sourceOrigin)) throw new HttpError(403, 'bad_origin', 'Request must originate from this page');
  const accountId = principal.accountId!;
  const request = parseRequest(await readJson(req, 4096));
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
    allocated ??= await allocateFork(t.env, t.tid, { accountId, lifetime: request.lifetime, name: request.name,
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
