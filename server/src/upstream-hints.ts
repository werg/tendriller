/**
 * Untrusted host-assisted upstream wake-up hints (Phase 2).
 *
 * Strictly non-authoritative: hints ONLY wake up a non-Paranoid client to run full Layer-1
 * cryptographic verification against the upstream Tendril or signed release manifest.
 *
 * Paranoid Mode invariant:
 * When `isParanoid(control)` is true, watch registration is rejected (403) and zero host
 * hints or outbound upstream queries are ever performed.
 */
import { allows, hasAgentScope, type Principal } from './access';
import { readControlState } from './control-replay';
import { activeLogId, isParanoid, publicationsBranches } from './control-state';
import type { Env } from './env';
import { HttpError, isPlainObject, json, readJson } from './http';
import { TENDRIL_ID_RE } from './ids';
import { resolveSubdomainRequest } from './subdomains';
import type { Tendril } from './tendril';
import { parsePageHostLabel, publicBase } from './urls';

const WATCHES_KEY = 'upstream_watches_v1';
const MAX_UPSTREAM_WATCHES = 8;
const LOG_ID_RE = /^[0-9a-f]{64}$/u;
const HEADERS = { 'Cache-Control': 'private, no-store' };

export interface UpstreamWatchRecord {
  readonly id: string;
  readonly url: string;
  readonly logId: string | null;
  readonly branch: string;
  readonly createdAt: number;
}

export interface UpstreamHintRecord {
  readonly sourceId: string;
  readonly url: string;
  readonly logId: string | null;
  readonly branch: string;
  readonly latestRev: number | null;
  readonly commitSha: string | null;
  readonly treeRoot: string | null;
  readonly bundleHash: string | null;
  readonly version: string | null;
  readonly observedAtMs: number;
}

function isPrivateOrForbiddenHost(hostname: string, allowLoopback: boolean): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return !allowLoopback;
  if (/^(10\.|127\.|169\.254\.|192\.168\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return true;
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:') || h.endsWith('.internal')) return true;
  return false;
}

function normalizeWatchUrl(raw: unknown, env: Env): string {
  if (typeof raw !== 'string') throw new HttpError(400, 'invalid_upstream_url', 'Expected an HTTPS upstream URL.');
  let parsed: URL;
  try { parsed = new URL(raw.trim()); } catch { throw new HttpError(400, 'invalid_upstream_url', 'Invalid upstream URL.'); }
  const base = publicBase(env);
  const allowLoopback = base.startsWith('http://127.0.0.1') || base.startsWith('http://localhost');
  if (parsed.protocol !== 'https:' && !(allowLoopback && parsed.protocol === 'http:')) {
    throw new HttpError(400, 'invalid_upstream_url', 'Upstream URL must use HTTPS.');
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'invalid_upstream_url', 'Upstream URL must not contain credentials.');
  }
  if (isPrivateOrForbiddenHost(parsed.hostname, allowLoopback)) {
    throw new HttpError(400, 'forbidden_upstream_host', 'Upstream host is not permitted.');
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.href;
}

export function listUpstreamWatches(t: Tendril): UpstreamWatchRecord[] {
  const raw = t.db.get<unknown>(WATCHES_KEY, []);
  return Array.isArray(raw) ? raw as UpstreamWatchRecord[] : [];
}

function saveUpstreamWatches(t: Tendril, watches: UpstreamWatchRecord[]): void {
  t.db.set(WATCHES_KEY, watches.slice(0, MAX_UPSTREAM_WATCHES));
}

async function resolveSameHostTendrilId(url: URL, env: Env): Promise<string | null> {
  const label = parsePageHostLabel(url, env);
  if (!label) return null;
  if (TENDRIL_ID_RE.test(label)) return label;
  const sub = await resolveSubdomainRequest(url, env).catch(() => null);
  return sub?.record?.tendril_id ?? null;
}

async function resolveOneHint(t: Tendril, watch: UpstreamWatchRecord): Promise<UpstreamHintRecord | null> {
  const observedAtMs = Date.now();
  const baseOrigin = publicBase(t.env);
  const parsed = new URL(watch.url);

  // Fast path 1: Same-host Home bundle manifest served directly from ASSETS.
  if (parsed.origin === new URL(baseOrigin).origin && parsed.pathname === '/_tendril/home-bundle/manifest.json') {
    if (!t.env.ASSETS) return null;
    const res = await t.env.ASSETS.fetch(new Request(`${baseOrigin}/_tendril/home-bundle/manifest.json`));
    if (!res.ok) return null;
    const manifest = await res.json() as { version?: string; sourceCommit?: string; bundleHash?: string; revision?: number };
    return {
      sourceId: watch.id,
      url: watch.url,
      logId: null,
      branch: watch.branch,
      latestRev: typeof manifest.revision === 'number' ? manifest.revision : null,
      commitSha: typeof manifest.sourceCommit === 'string' ? manifest.sourceCommit : null,
      treeRoot: null,
      bundleHash: typeof manifest.bundleHash === 'string' ? manifest.bundleHash : null,
      version: typeof manifest.version === 'string' ? manifest.version : null,
      observedAtMs,
    };
  }

  // Fast path 2: Same-host openRead Tendril queried via internal DO stub (no outbound HTTP).
  const sameHostId = await resolveSameHostTendrilId(parsed, t.env);
  if (sameHostId && sameHostId !== t.tid) {
    try {
      const stub = t.env.TENDRIL.get(t.env.TENDRIL.idFromName(sameHostId));
      const res = await stub.fetch(new Request(`https://tendril.internal/upstream/public-head?branch=${encodeURIComponent(watch.branch)}`, {
        signal: AbortSignal.timeout(1500),
      }));
      if (!res.ok) return null;
      const head = await res.json() as {
        logId?: string | null;
        revision?: number | null;
        treeRoot?: string | null;
        commitSha?: string | null;
        version?: string | null;
      };
      return {
        sourceId: watch.id,
        url: watch.url,
        logId: head.logId ?? watch.logId,
        branch: watch.branch,
        latestRev: typeof head.revision === 'number' ? head.revision : null,
        commitSha: typeof head.commitSha === 'string' ? head.commitSha : null,
        treeRoot: typeof head.treeRoot === 'string' ? head.treeRoot : null,
        bundleHash: typeof head.treeRoot === 'string' ? head.treeRoot : null,
        version: typeof head.version === 'string' ? head.version : null,
        observedAtMs,
      };
    } catch { return null; }
  }

  return null;
}

/** Collect untrusted wake-up hints for a non-Paranoid Tendril (returns [] immediately if Paranoid). */
export async function collectUpstreamHints(t: Tendril): Promise<{ paranoid: boolean; hints: UpstreamHintRecord[] }> {
  const control = await readControlState(t).catch(() => null);
  if (control && isParanoid(control)) {
    return { paranoid: true, hints: [] };
  }
  const watches = listUpstreamWatches(t);
  if (!watches.length) return { paranoid: false, hints: [] };
  const results = await Promise.all(watches.map(w => resolveOneHint(t, w).catch(() => null)));
  return {
    paranoid: false,
    hints: results.filter((h): h is UpstreamHintRecord => h !== null),
  };
}

/** Internal read-only public head summary for `openRead` Tendrils watched by same-host children. */
export async function readPublicUpstreamHead(t: Tendril, branch = 'main'): Promise<Response> {
  if (!t.db.get<boolean>('open_readers', false)) {
    return json({ error: 'not_public' }, 403, HEADERS);
  }
  const control = await readControlState(t).catch(() => null);
  const pubs = control ? publicationsBranches(control) : null;
  const branchData = pubs?.branches?.[branch] ?? (pubs ? pubs.branches[pubs.defaultBranch] : null);
  const current = branchData?.current ?? null;
  return json({
    logId: activeLogId(t),
    branch,
    revision: typeof branchData?.revision === 'number' ? branchData.revision : (t.db.get<number>('current', 0) || null),
    treeRoot: typeof current?.treeRoot === 'string' ? current.treeRoot : null,
    commitSha: typeof (current as unknown as Record<string, unknown> | null)?.commitSha === 'string'
      ? String((current as unknown as Record<string, unknown>).commitSha)
      : null,
    version: t.db.get<number>('current', 0) ? `v${t.db.get<number>('current', 0)}` : null,
  }, 200, HEADERS);
}

/** Handle `_tendril/upstream/*` endpoints on a Tendril page. */
export async function handleUpstreamRequest(
  t: Tendril,
  req: Request,
  url: URL,
  sub: string,
  principal: Principal,
): Promise<Response> {
  if (principal.kind === 'page' && principal.openPublic) {
    throw new HttpError(403, 'forbidden', 'Sign in to access upstream watches.');
  }
  const m = req.method;

  if (sub === 'upstream/hints' && m === 'GET') {
    const data = await collectUpstreamHints(t);
    return json(data, 200, HEADERS);
  }

  if (sub === 'upstream/watches' && m === 'GET') {
    const control = await readControlState(t).catch(() => null);
    if (control && isParanoid(control)) {
      return json({ paranoid: true, watches: [] }, 200, HEADERS);
    }
    return json({ paranoid: false, watches: listUpstreamWatches(t) }, 200, HEADERS);
  }

  if (sub === 'upstream/watch' && (m === 'POST' || m === 'DELETE')) {
    const canManage = allows(principal, 'page.owner')
      || (principal.kind === 'agent' && hasAgentScope(principal, 'host:manage'));
    if (!canManage) throw new HttpError(403, 'owner_required', 'Only the page owner or a managing agent can update upstream watches.');

    const control = await readControlState(t).catch(() => null);
    if (m === 'POST' && control && isParanoid(control)) {
      throw new HttpError(
        403,
        'paranoid_mode_no_host_watches',
        'Paranoid Mode disables host-assisted upstream watches; clients poll upstreams directly.',
      );
    }

    const body = await readJson(req, 4096);
    if (!isPlainObject(body)) throw new HttpError(400, 'bad_request', 'Expected JSON object.');
    const id = typeof body.id === 'string' && /^[a-z0-9._-]{1,64}$/iu.test(body.id.trim())
      ? body.id.trim()
      : 'upstream';

    const existing = listUpstreamWatches(t);
    if (m === 'DELETE') {
      const next = existing.filter(w => w.id !== id);
      saveUpstreamWatches(t, next);
      return json({ removed: id, watches: next }, 200, HEADERS);
    }

    const watchUrl = normalizeWatchUrl(body.url, t.env);
    const branch = typeof body.branch === 'string' && /^[a-zA-Z0-9._/-]{1,80}$/u.test(body.branch.trim())
      ? body.branch.trim()
      : 'main';
    const logId = typeof body.logId === 'string' && LOG_ID_RE.test(body.logId) ? body.logId : null;
    const without = existing.filter(w => w.id !== id);
    if (without.length >= MAX_UPSTREAM_WATCHES) {
      throw new HttpError(400, 'too_many_watches', `At most ${MAX_UPSTREAM_WATCHES} upstream watches are allowed per page.`);
    }
    const record: UpstreamWatchRecord = { id, url: watchUrl, logId, branch, createdAt: t.now() };
    const next = [...without, record];
    saveUpstreamWatches(t, next);
    return json({ watch: record, watches: next }, 200, HEADERS);
  }

  throw new HttpError(404, 'not_found');
}
