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
import { authorityRecord, type AuthorityRecord } from '../../contract/authority.mjs';
import { readControlState } from './control/replay';
import { loadControlCasRows, loadControlOpRows, publicHistory } from './history-archive';
import { activeLogId, GENESIS_KEY, isParanoid, publicationsBranches, type ControlState } from './control/state';
import { broadcastUpstreamHint } from './discovery';
import type { Env } from './env';
import { servedVersion, versionFiles } from './files';
import { HttpError, isPlainObject, json, readJson } from './http';
import { TENDRIL_ID_RE } from './ids';
import { versionTreeRoot } from './release-tree';
import { resolveSubdomainRequest } from './subdomains';
import type { Tendril } from './tendril';
import { parsePageHostLabel, publicBase } from './urls';

const WATCHES_KEY = 'upstream_watches_v1';
const SUBSCRIBERS_KEY = 'upstream_subscribers_v1';
const LAST_HINTS_KEY = 'upstream_last_hints_v1';
const MAX_UPSTREAM_WATCHES = 8;
const MAX_UPSTREAM_SUBSCRIBERS = 256;
const SUBSCRIBER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LOG_ID_RE = /^[0-9a-f]{64}$/u;
const HEADERS = { 'Cache-Control': 'private, no-store' };

export const PUBLIC_CORS_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Accept, Content-Type',
  'Cross-Origin-Resource-Policy': 'cross-origin',
});

/** Attach wildcard CORS headers strictly for unauthenticated read-only `openRead` responses. */
export function withPublicCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(PUBLIC_CORS_HEADERS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

interface UpstreamSubscriberRecord {
  readonly watcherId: string;
  readonly branch: string;
  readonly updatedAt: number;
}

export interface UpstreamWatchRecord {
  readonly id: string;
  readonly url: string;
  readonly logId: string | null;
  readonly branch: string;
  readonly baseReleaseRev?: number | null;
  readonly baseTreeRoot?: string | null;
  readonly baseBundleHash?: string | null;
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
  if (label) {
    if (TENDRIL_ID_RE.test(label)) return label;
    const sub = await resolveSubdomainRequest(url, env).catch(() => null);
    return sub?.record?.tendril_id ?? null;
  }
  // Resolve canonical same-host directory URLs (`/templates/<name>` and `/@<team>/<path>`).
  if (env.ACCOUNTS && url.origin === new URL(publicBase(env)).origin) {
    const tpl = /^\/templates\/([a-z0-9][a-z0-9-]{0,47})(?:\/.*)?$/u.exec(url.pathname);
    if (tpl) {
      const row = await env.ACCOUNTS.prepare('SELECT tendril_id FROM official_templates WHERE name = ? LIMIT 1')
        .bind(tpl[1]!).first<{ tendril_id: string }>().catch(() => null);
      if (row?.tendril_id) return row.tendril_id;
    }
    const teamRoute = /^\/@([a-z0-9][a-z0-9-]{1,39})(?:\/(.*))?$/u.exec(url.pathname);
    if (teamRoute) {
      const slug = teamRoute[1]!;
      const rest = (teamRoute[2] || '').replace(/^\/+|\/+$/gu, '');
      const proxyIdx = rest.search(/(?:^|\/)(?:_tendril\/|_publications\/)/u);
      const routeKey = (proxyIdx >= 0 ? rest.slice(0, proxyIdx) : rest).replace(/^\/+|\/+$/gu, '').toLowerCase();
      if (!routeKey) {
        const team = await env.ACCOUNTS.prepare('SELECT home_tendril_id FROM teams WHERE slug = ? LIMIT 1')
          .bind(slug).first<{ home_tendril_id: string | null }>().catch(() => null);
        return team?.home_tendril_id ?? null;
      }
      const route = await env.ACCOUNTS.prepare(
        `SELECT r.tendril_id FROM team_routes r JOIN teams t ON t.id = r.team_id WHERE t.slug = ? AND r.path = ? LIMIT 1`,
      ).bind(slug, routeKey).first<{ tendril_id: string }>().catch(() => null);
      if (route?.tendril_id) return route.tendril_id;
    }
  }
  return null;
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

/** Original facts only. A descriptor without this complete held witness cannot be applied. */
async function publicationWitness(t: Tendril, state: ControlState) {
  const maximum = 16 * 1024 * 1024;
  let bytes = state.genesisBytes.byteLength;
  const account = (raw: Uint8Array): AuthorityRecord => {
    bytes += raw.byteLength;
    if (bytes > maximum) throw new HttpError(413, 'upstream_witness_limit', 'Publication replay evidence exceeds the bounded transfer; use ordinary source synchronization.');
    return authorityRecord(raw);
  };
  const operations = new Map<string, Uint8Array>();
  for (const row of await loadControlOpRows(t)) operations.set(row.op_id, row.raw);
  for await (const row of publicHistory(t, state.logId)) {
    operations.set(row.op_id, row.raw);
    if (operations.size > 4096) throw new HttpError(413, 'upstream_witness_limit', 'Publication replay history requires ordinary source synchronization.');
  }
  if (operations.size > 4096) throw new HttpError(413, 'upstream_witness_limit', 'Publication replay history requires ordinary source synchronization.');
  const signed = [...operations.values()].map(account);
  const cas = new Map((await loadControlCasRows(t)).map(row => [row.hash, row.bytes]));
  for (const row of t.db.all<{ hash: string; bytes: ArrayBuffer | Uint8Array }>('SELECT hash, bytes FROM mailbox_cas ORDER BY hash')) {
    cas.set(row.hash, row.bytes instanceof Uint8Array ? row.bytes : new Uint8Array(row.bytes));
  }
  if (cas.size > 8192) throw new HttpError(413, 'upstream_witness_limit', 'Publication replay dependencies require ordinary source synchronization.');
  const observationRefs = state.control.verifiedFactEvidence.flatMap(evidence => {
    const payload = evidence.payload as { logId?: unknown; certificate?: unknown };
    return evidence.kind === 'observation' && payload.logId === state.logId && typeof payload.certificate === 'string' ? [payload.certificate] : [];
  });
  if (observationRefs.length > 128) throw new HttpError(413, 'upstream_witness_limit', 'Publication replay has too many external dependencies.');
  return { format: 'tendriller-publication-witness/v1', genesis: authorityRecord(state.genesisBytes),
    operations: signed, casNodes: [...cas].map(([hash, raw]) => ({ hash, bytes: account(raw) })), observationRefs: [...new Set(observationRefs)].sort() };
}

/**
 * Public CORS-enabled signed release descriptor (`GET _tendril/upstream/release?branch=main`)
 * for `openRead` Template Tendrils. Includes the stored canonical `genesis` and signed `$publications`
 * `publicationOp` record so cross-origin downstream browsers cryptographically verify `logId` and
 * signature before accepting a single release asset.
 */
export async function readPublicUpstreamRelease(t: Tendril, branch = 'main'): Promise<Response> {
  if (!t.db.get<boolean>('open_readers', false)) {
    return json({ error: 'not_public' }, 403, HEADERS);
  }
  const cleanBranch = /^[a-zA-Z0-9._/-]{1,80}$/u.test(branch.trim()) ? branch.trim() : 'main';
  const control = await readControlState(t).catch(() => null);
  if (!control || control.genesis.privateLog) return json({ error: 'upstream_public_history_required' }, 409, PUBLIC_CORS_HEADERS);
  const pubs = control ? publicationsBranches(control) : null;
  const effectiveBranch = cleanBranch;
  const branchData = pubs?.branches?.[effectiveBranch] ?? null;
  const current = branchData?.current as Record<string, unknown> | null | undefined;
  if (!current) return json({ error: 'upstream_release_missing' }, 404, PUBLIC_CORS_HEADERS);
  const v = servedVersion(t, effectiveBranch) || t.db.get<number>('current', 0);
  const diskFiles = v > 0
    ? versionFiles(t, v).map(f => ({ path: f.path, type: f.type, size: f.size, hash: f.hash }))
    : [];
  const files = Array.isArray(current?.files) && (current.files as unknown[]).length > 0
    ? current.files
    : diskFiles;
  const verRow = v > 0 ? t.db.one<{ entry: string | null }>('SELECT entry FROM versions WHERE version = ?', v) : null;
  const entry = typeof current?.entry === 'string' && current.entry ? current.entry : (verRow?.entry || 'index.html');
  const treeRoot = typeof current?.treeRoot === 'string' ? current.treeRoot : (v > 0 ? versionTreeRoot(t, v) : null);
  const revision = typeof branchData?.revision === 'number' ? branchData.revision : (v > 0 ? v : 0);
  const genesis = t.db.get<AuthorityRecord | null>(GENESIS_KEY, null);
  let publicationOp: AuthorityRecord | null = null;
  const opId = typeof current?.opId === 'string' ? current.opId : null;
  if (opId) {
    const opRow = t.db.one<{ raw: ArrayBuffer | Uint8Array }>('SELECT raw FROM control_ops WHERE op_id = ? LIMIT 1', opId);
    if (opRow?.raw) {
      publicationOp = authorityRecord(opRow.raw instanceof Uint8Array ? opRow.raw : new Uint8Array(opRow.raw));
    }
  }
  const controlTopics = (control as unknown as { control?: { topics?: Record<string, unknown> } } | null)?.control?.topics ?? {};
  const buildersTopic = controlTopics.$builders as { distrusted?: unknown } | undefined;
  const reducersTopic = controlTopics.$reducers as { runtime?: unknown; imports?: unknown; topics?: unknown } | undefined;

  const witness = await publicationWitness(t, control);

  return json({
    format: 'tendriller-upstream-release/v1',
    witness,
    logId: activeLogId(t),
    branch: effectiveBranch,
    revision,
    servedVersion: v,
    version: typeof current?.version === 'string' ? current.version : (v > 0 ? `v${v}` : (revision ? `v${revision}` : null)),
    treeRoot,
    commitSha: typeof current?.commitSha === 'string' ? current.commitSha : null,
    derivation: typeof current?.derivation === 'string' ? current.derivation : null,
    entry,
    signer: typeof (current?.claim as { signer?: unknown } | undefined)?.signer === 'string'
      ? String((current?.claim as { signer?: unknown }).signer)
      : (typeof current?.author === 'string' ? current.author : null),
    files,
    reducers: reducersTopic
      ? {
          runtime: reducersTopic.runtime ?? null,
          imports: reducersTopic.imports ?? {},
          topics: reducersTopic.topics ?? {},
        }
      : null,
    builders: {
      distrusted: Array.isArray(buildersTopic?.distrusted) ? buildersTopic.distrusted : [],
    },
    changelog: Array.isArray(current?.changelog)
      ? (current.changelog as unknown[]).map(String)
      : (typeof current?.message === 'string' ? [current.message] : []),
    ...(genesis ? { genesis } : {}),
    ...(publicationOp ? { publicationOp } : {}),
  }, 200, {
    ...PUBLIC_CORS_HEADERS,
    'Cache-Control': 'public, max-age=15',
  });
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
    const baseReleaseRev = typeof body.baseReleaseRev === 'number' && Number.isInteger(body.baseReleaseRev) && body.baseReleaseRev >= 0
      ? body.baseReleaseRev
      : null;
    const baseTreeRoot = typeof body.baseTreeRoot === 'string' && body.baseTreeRoot.startsWith('cas:sha256-')
      ? body.baseTreeRoot
      : null;
    const baseBundleHash = typeof body.baseBundleHash === 'string' && LOG_ID_RE.test(body.baseBundleHash)
      ? body.baseBundleHash
      : null;
    const record: UpstreamWatchRecord = {
      id,
      url: watchUrl,
      logId,
      branch,
      ...(baseReleaseRev !== null ? { baseReleaseRev } : {}),
      ...(baseTreeRoot ? { baseTreeRoot } : {}),
      ...(baseBundleHash ? { baseBundleHash } : {}),
      createdAt: t.now(),
    };
    const next = [...without, record];
    saveUpstreamWatches(t, next);
    scheduleSameHostSubscribe(t, record);
    return json({ watch: record, watches: next }, 200, HEADERS);
  }

  throw new HttpError(404, 'not_found');
}

function scheduleSameHostSubscribe(t: Tendril, watch: UpstreamWatchRecord): void {
  const work = (async () => {
    try {
      const parsed = new URL(watch.url);
      const sameHostId = await resolveSameHostTendrilId(parsed, t.env);
      if (!sameHostId || sameHostId === t.tid) return;
      const stub = t.env.TENDRIL.get(t.env.TENDRIL.idFromName(sameHostId));
      await stub.fetch(new Request('https://tendril.internal/upstream/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ watcherId: t.tid, branch: watch.branch }),
        signal: AbortSignal.timeout(1500),
      })).then(r => r.body?.cancel()).catch(() => {});
    } catch { /* best-effort live push subscription */ }
  })();
  try { t.ctx.waitUntil(work); } catch { void work; }
}

/**
 * Idempotently register a default upstream watch when provisioning a Home or forking a public
 * template Tendril. Strictly skipped if the account defaults to Paranoid or the page is Paranoid.
 */
export async function registerDefaultUpstreamWatch(
  t: Tendril,
  watch: {
    id?: string;
    url: string;
    logId?: string | null;
    branch?: string;
    baseReleaseRev?: number | null;
    baseTreeRoot?: string | null;
    baseBundleHash?: string | null;
  },
  options: { paranoid?: boolean } = {},
): Promise<boolean> {
  if (options.paranoid) return false;
  const control = await readControlState(t).catch(() => null);
  if (control && isParanoid(control)) return false;
  let watchUrl: string;
  try { watchUrl = normalizeWatchUrl(watch.url, t.env); } catch { return false; }
  const id = typeof watch.id === 'string' && /^[a-z0-9._-]{1,64}$/iu.test(watch.id.trim()) ? watch.id.trim() : 'upstream';
  const branch = typeof watch.branch === 'string' && /^[a-zA-Z0-9._/-]{1,80}$/u.test(watch.branch.trim()) ? watch.branch.trim() : 'main';
  const logId = typeof watch.logId === 'string' && LOG_ID_RE.test(watch.logId) ? watch.logId : null;
  const existing = listUpstreamWatches(t);
  const without = existing.filter(w => w.id !== id);
  if (without.length >= MAX_UPSTREAM_WATCHES) return false;
  const record: UpstreamWatchRecord = {
    id,
    url: watchUrl,
    logId,
    branch,
    ...(typeof watch.baseReleaseRev === 'number' && Number.isInteger(watch.baseReleaseRev) && watch.baseReleaseRev >= 0
      ? { baseReleaseRev: watch.baseReleaseRev } : {}),
    ...(typeof watch.baseTreeRoot === 'string' && watch.baseTreeRoot.startsWith('cas:sha256-')
      ? { baseTreeRoot: watch.baseTreeRoot } : {}),
    ...(typeof watch.baseBundleHash === 'string' && LOG_ID_RE.test(watch.baseBundleHash)
      ? { baseBundleHash: watch.baseBundleHash } : {}),
    createdAt: t.now(),
  };
  saveUpstreamWatches(t, [...without, record]);
  scheduleSameHostSubscribe(t, record);
  return true;
}

/** Internal: record a same-host watcher DO subscribing to live release hints on an openRead template. */
export async function handleUpstreamSubscribe(t: Tendril, req: Request): Promise<Response> {
  if (!t.db.get<boolean>('open_readers', false)) {
    return json({ error: 'not_public' }, 403, HEADERS);
  }
  const body = await readJson(req, 2048);
  if (!isPlainObject(body) || typeof body.watcherId !== 'string' || !TENDRIL_ID_RE.test(body.watcherId)) {
    throw new HttpError(400, 'bad_request', 'Invalid watcherId.');
  }
  if (body.watcherId === t.tid) return json({ subscribed: false }, 200, HEADERS);
  const branch = typeof body.branch === 'string' && /^[a-zA-Z0-9._/-]{1,80}$/u.test(body.branch.trim())
    ? body.branch.trim()
    : 'main';
  const now = t.now();
  const raw = t.db.get<unknown>(SUBSCRIBERS_KEY, []);
  const current = (Array.isArray(raw) ? raw as UpstreamSubscriberRecord[] : [])
    .filter(s => s && typeof s.watcherId === 'string' && now - (s.updatedAt ?? 0) <= SUBSCRIBER_TTL_MS && s.watcherId !== body.watcherId);
  current.push({ watcherId: body.watcherId, branch, updatedAt: now });
  const trimmed = current.slice(-MAX_UPSTREAM_SUBSCRIBERS);
  t.db.set(SUBSCRIBERS_KEY, trimmed);
  return json({ subscribed: true, count: trimmed.length }, 200, HEADERS);
}

/**
 * Fan out lightweight untrusted wake-up hints to all subscribed same-host watcher DOs
 * after a public `openRead` template commits a new `$publications` release.
 */
export async function notifyUpstreamSubscribers(t: Tendril, state: ControlState): Promise<void> {
  if (!state.control.roster.openRead) return;
  const now = t.now();
  const raw = t.db.get<unknown>(SUBSCRIBERS_KEY, []);
  const active = (Array.isArray(raw) ? raw as UpstreamSubscriberRecord[] : [])
    .filter(s => s && typeof s.watcherId === 'string' && TENDRIL_ID_RE.test(s.watcherId) && now - (s.updatedAt ?? 0) <= SUBSCRIBER_TTL_MS);
  if (!active.length) return;
  const pubs = publicationsBranches(state);
  const logId = activeLogId(t);
  const currentVer = t.db.get<number>('current', 0);

  await Promise.allSettled(active.map(async sub => {
    const branchData = pubs?.branches?.[sub.branch] ?? (pubs ? pubs.branches[pubs.defaultBranch] : null);
    const current = branchData?.current ?? null;
    const payload = {
      sourceTendrilId: t.tid,
      logId,
      branch: sub.branch,
      latestRev: typeof branchData?.revision === 'number' ? branchData.revision : (currentVer || null),
      treeRoot: typeof current?.treeRoot === 'string' ? current.treeRoot : null,
      commitSha: typeof (current as unknown as Record<string, unknown> | null)?.commitSha === 'string'
        ? String((current as unknown as Record<string, unknown>).commitSha)
        : null,
      version: currentVer ? `v${currentVer}` : null,
      observedAtMs: now,
    };
    try {
      const stub = t.env.TENDRIL.get(t.env.TENDRIL.idFromName(sub.watcherId));
      const res = await stub.fetch(new Request('https://tendril.internal/upstream/notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(1500),
      }));
      await res.body?.cancel();
    } catch { /* best-effort fanout */ }
  }));
}

/**
 * Internal: receive a pushed untrusted wake-up hint from a watched same-host upstream DO,
 * cache it for Home overview summaries, and broadcast to open discovery sockets.
 * Strictly rejected & dropped if this watcher is in Paranoid Mode.
 */
export async function handleUpstreamNotify(t: Tendril, req: Request): Promise<Response> {
  const control = await readControlState(t).catch(() => null);
  if (control && isParanoid(control)) {
    return json({ error: 'paranoid_mode_no_host_watches' }, 403, HEADERS);
  }
  const body = await readJson(req, 4096);
  if (!isPlainObject(body)) throw new HttpError(400, 'bad_request', 'Expected JSON object.');
  const watches = listUpstreamWatches(t);
  if (!watches.length) return json({ delivered: 0, matched: false }, 200, HEADERS);

  const incomingLogId = typeof body.logId === 'string' && LOG_ID_RE.test(body.logId) ? body.logId : null;
  const sourceTid = typeof body.sourceTendrilId === 'string' && TENDRIL_ID_RE.test(body.sourceTendrilId) ? body.sourceTendrilId : null;
  const incomingBranch = typeof body.branch === 'string' ? body.branch : 'main';

  let matchedWatch: UpstreamWatchRecord | null = null;
  for (const w of watches) {
    if (w.branch !== incomingBranch) continue;
    if (incomingLogId && w.logId && w.logId === incomingLogId) { matchedWatch = w; break; }
    if (sourceTid) {
      const resolved = await resolveSameHostTendrilId(new URL(w.url), t.env).catch(() => null);
      if (resolved === sourceTid) { matchedWatch = w; break; }
    }
  }
  if (!matchedWatch) return json({ delivered: 0, matched: false }, 200, HEADERS);

  const hint: UpstreamHintRecord = {
    sourceId: matchedWatch.id,
    url: matchedWatch.url,
    logId: incomingLogId ?? matchedWatch.logId,
    branch: matchedWatch.branch,
    latestRev: typeof body.latestRev === 'number' && Number.isInteger(body.latestRev) ? body.latestRev : null,
    commitSha: typeof body.commitSha === 'string' ? body.commitSha.slice(0, 64) : null,
    treeRoot: typeof body.treeRoot === 'string' ? body.treeRoot.slice(0, 96) : null,
    bundleHash: typeof body.treeRoot === 'string' ? body.treeRoot.slice(0, 96) : null,
    version: typeof body.version === 'string' ? body.version.slice(0, 64) : null,
    observedAtMs: typeof body.observedAtMs === 'number' ? body.observedAtMs : t.now(),
  };

  const cached = t.db.get<Record<string, UpstreamHintRecord>>(LAST_HINTS_KEY, {});
  t.db.set(LAST_HINTS_KEY, { ...cached, [matchedWatch.id]: hint });

  const delivered = await broadcastUpstreamHint(t, {
    sourceId: hint.sourceId,
    ...(hint.latestRev !== null ? { latestRev: hint.latestRev } : {}),
    ...(hint.commitSha ? { commitSha: hint.commitSha } : {}),
    ...(hint.treeRoot ? { treeRoot: hint.treeRoot } : {}),
    ...(hint.version ? { version: hint.version } : {}),
    observedAtMs: hint.observedAtMs,
  });

  return json({ delivered, matched: true, sourceId: matchedWatch.id }, 200, HEADERS);
}

/**
 * Lightweight per-page upstream update summary for Home's `/account/summary` aggregation.
 * Strictly returns `{ paranoid: true, hasUpdate: false, hints: [] }` in Paranoid Mode.
 */
export async function readCachedUpstreamSummary(t: Tendril): Promise<{
  paranoid: boolean;
  watchCount: number;
  hasUpdate: boolean;
  latestVersion: string | null;
  latestRev: number | null;
  upstreamUrl: string | null;
}> {
  const control = await readControlState(t).catch(() => null);
  if (control && isParanoid(control)) {
    return { paranoid: true, watchCount: 0, hasUpdate: false, latestVersion: null, latestRev: null, upstreamUrl: null };
  }
  const watches = listUpstreamWatches(t);
  if (!watches.length) {
    return { paranoid: false, watchCount: 0, hasUpdate: false, latestVersion: null, latestRev: null, upstreamUrl: null };
  }
  const { hints } = await collectUpstreamHints(t);
  const cached = t.db.get<Record<string, UpstreamHintRecord>>(LAST_HINTS_KEY, {});
  for (const w of watches) {
    const h = hints.find(x => x.sourceId === w.id) ?? cached[w.id] ?? null;
    if (!h) continue;
    const revNewer = typeof w.baseReleaseRev === 'number' && typeof h.latestRev === 'number' && h.latestRev > w.baseReleaseRev;
    const treeChanged = Boolean(w.baseTreeRoot && h.treeRoot && w.baseTreeRoot !== h.treeRoot);
    const bundleChanged = Boolean(w.baseBundleHash && h.bundleHash && w.baseBundleHash !== h.bundleHash);
    if (revNewer || treeChanged || bundleChanged) {
      return {
        paranoid: false,
        watchCount: watches.length,
        hasUpdate: true,
        latestVersion: h.version ?? (h.latestRev !== null ? `v${h.latestRev}` : null),
        latestRev: h.latestRev,
        upstreamUrl: w.url,
      };
    }
  }
  return {
    paranoid: false,
    watchCount: watches.length,
    hasUpdate: false,
    latestVersion: null,
    latestRev: null,
    upstreamUrl: watches[0]?.url ?? null,
  };
}
