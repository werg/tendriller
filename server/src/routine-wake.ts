// Server-sent Claude routine wake for a hosted MCP connection (docs/CONVERSATION_DELIVERY.md,
// "Server-sent routine wake").
//
// A Claude routine (Claude Code or Claude Duet) keeps no process between its turns, so it cannot
// hold the page's signal stream open. The page owner may give one hosted MCP connection a routine's
// API trigger (`_tendril/mcp/<grant>/wake`); when the owner then writes on the page, the page's
// object fires the routine, and the woken run reads the page through the Tendriller connector.
//
// Content-free by design:
// - The trigger reads only envelope metadata of the page log's newly settled entries: who signed
//   each one (its author key), which the log's authority registers map to an account. It never
//   decrypts a fact, never reads a topic, channel or text, and never uses the central-access keyring.
// - The fire text names the page and a delivery id, nothing the owner wrote.
// - The routine token is kept only sealed at rest (`sealHostConfigSecret`), and never returned.
//
// Owner writes wake the routine, chat or not: the routine filters with `agent_feed`. Writes by an
// MCP grant (`mcp:<grant>`), a granted agent (`agent:<id>`), another signed-in account, or a device
// with no account never do. Bursts coalesce: the first owner write marks the wake pending, the alarm
// fires two seconds later, once. A wake fires at most 20 times in a rolling hour.

import { activeGrant } from './accounts/oauth-data';
import { HttpError, json, readJson } from './http';
import { sha256Hex } from './ids';
import { mcpOAuth } from './mcp-shared';
import { sealHostConfigSecret, unsealHostConfigSecret } from './oauth-outbound/crypto';
import { hostDataDeleted, isArchived } from './page-archive';
import { logServiceHost, logWire, pageLogId, pageLogRegisters } from './log-service';
import { requireWritesOpen } from './service-state';
import type { Tendril } from './tendril';

/** The routine API trigger's fire URL (Claude Code routines, API trigger). */
export const ROUTINE_FIRE_URL_RE = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9]{8,64}\/fire$/u;
const ANTHROPIC_VERSION = '2023-06-01';
/** Owner writes within this window of the first share one fire. */
export const ROUTINE_WAKE_COALESCE_MS = 2_000;
/** Fires per wake in a rolling hour (the routine itself takes 30 an hour). */
export const ROUTINE_WAKE_MAX_PER_HOUR = 20;
const HOUR_MS = 3_600_000;
const FIRE_TIMEOUT_MS = 15_000;
const RETRY_MS = 15_000;
const RETRY_MAX_MS = HOUR_MS;
const RETRY_AFTER_DEFAULT_MS = 60_000;
/** Newly settled entries one check reads at most; past that it moves its cursor to the tip. */
const CHECK_MAX_ENTRIES = 4096;
const CHECK_PAGE = 256;

const CONFIG_KEY = (grant: string) => `routine_wake:${grant}`;
/** The grants with a wake (each config sits under its own key). */
const INDEX_KEY = 'routine_wake_index';
/** The page log's entries already checked for owner writes: the last position per domain. */
const CURSOR_KEY = 'routine_wake_cursor';

interface Pending { readonly mark: string; readonly dueAt: number; readonly tries: number }
interface WakeConfig {
  /** Changes on every PUT: a fire in flight when the owner replaced the wake records nothing. */
  readonly rev: string;
  readonly fireUrl: string;
  readonly sealedToken: string;
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastFiredAt: number | null;
  readonly lastSessionId: string | null;
  readonly lastError: string | null;
  readonly lastErrorAt: number | null;
  /** When each fire of the last hour was sent. */
  readonly fires: readonly number[];
  readonly pending: Pending | null;
}
interface Cursor { readonly logId: string; readonly positions: Record<string, number> }

const configOf = (t: Tendril, grant: string) => t.db.get<WakeConfig | null>(CONFIG_KEY(grant), null);
const wakeGrants = (t: Tendril) => t.db.get<string[]>(INDEX_KEY, []);
const recentFires = (c: WakeConfig, now: number) => c.fires.filter(at => at > now - HOUR_MS);

function store(t: Tendril, grant: string, config: WakeConfig | null): void {
  const index = wakeGrants(t).filter(g => g !== grant);
  if (config) { t.db.set(CONFIG_KEY(grant), config); index.push(grant); }
  else t.db.del(CONFIG_KEY(grant));
  if (index.length) t.db.set(INDEX_KEY, index.sort()); else t.db.del(INDEX_KEY);
}

const sealContext = (t: Tendril, grant: string) => `routine-wake:${t.tid}:${grant}`;

/** What the owner sees of a wake: never its token. */
function status(t: Tendril, config: WakeConfig | null) {
  const now = t.now();
  return {
    configured: config !== null,
    enabled: config?.enabled ?? false,
    fireUrl: config?.fireUrl ?? null,
    lastFiredAt: config?.lastFiredAt ?? null,
    lastSessionId: config?.lastSessionId ?? null,
    lastError: config?.lastError ?? null,
    lastErrorAt: config?.lastErrorAt ?? null,
    firesLastHour: config ? recentFires(config, now).length : 0,
    maxFiresPerHour: ROUTINE_WAKE_MAX_PER_HOUR,
    pending: config?.pending ? { dueAt: config.pending.dueAt, tries: config.pending.tries } : null,
  };
}

/** A connection's wake status, for the owner's connection list (`mcp/grants`). */
export function routineWakeStatus(t: Tendril, grant: string) {
  return status(t, configOf(t, grant));
}

/** Forget a connection's wake (its connection was removed). */
export function removeRoutineWake(t: Tendril, grant: string): void {
  if (configOf(t, grant) !== null || wakeGrants(t).includes(grant)) store(t, grant, null);
}

/** The fire URL, exactly: a routine's API trigger on api.anthropic.com, nothing else. */
export function routineFireUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 256) throw new HttpError(400, 'routine_fire_url_invalid', 'fireUrl must be a routine API trigger URL: https://api.anthropic.com/v1/claude_code/routines/trig_…/fire');
  let url: URL;
  try { url = new URL(value); } catch { throw new HttpError(400, 'routine_fire_url_invalid', 'fireUrl is not a URL'); }
  if (url.username || url.password || url.search || url.hash || url.href !== value || !ROUTINE_FIRE_URL_RE.test(url.href)) {
    throw new HttpError(400, 'routine_fire_url_invalid', 'fireUrl must be a routine API trigger URL: https://api.anthropic.com/v1/claude_code/routines/trig_…/fire');
  }
  return url.href;
}

/** The routine's token: 32 to 512 bytes of printable ASCII, no whitespace. */
export function routineToken(value: unknown): string {
  if (typeof value !== 'string' || value.length < 32 || value.length > 512 || !/^[\x21-\x7e]+$/u.test(value)) {
    throw new HttpError(400, 'routine_token_invalid', 'token must be the routine API trigger token: 32 to 512 characters, no whitespace');
  }
  return value;
}

/** A hosted MCP connection on this page whose OAuth grant is still the owner's and active. */
async function activeConnection(t: Tendril, grant: string, accountId: string | null): Promise<boolean> {
  if (!t.db.one('SELECT 1 AS x FROM mcp_connections WHERE grant_id=?', grant)) return false;
  if (!accountId) return false;
  const oauth = await mcpOAuth(t.env);
  return Boolean(oauth && await activeGrant(t.env, oauth, grant, accountId));
}

/**
 * The owner's routes (`_tendril/mcp/<grant>/wake[/test]`, mcp-participant.ts `handlePageMcp`, which
 * checks the owner): PUT stores `{ fireUrl, token }`, GET answers the status, DELETE removes it,
 * POST `wake/test` sends one fire now. PUT and test are refused on a paranoid page, as hosted MCP is.
 */
export async function handleRoutineWake(t: Tendril, req: Request, grant: string, action: 'wake' | 'test', accountId: string, refuseParanoid: () => Promise<void>): Promise<Response> {
  const m = req.method;
  const headers = { 'Cache-Control': 'no-store' };
  const connected = Boolean(t.db.one('SELECT 1 AS x FROM mcp_connections WHERE grant_id=?', grant));
  if (action === 'wake' && m === 'GET') {
    if (!connected) throw new HttpError(404, 'not_found', 'No hosted MCP connection for that grant.');
    return json(status(t, configOf(t, grant)), 200, headers);
  }
  if (action === 'wake' && m === 'DELETE') {
    await requireWritesOpen(t.env);
    const had = configOf(t, grant) !== null;
    removeRoutineWake(t, grant);
    return json({ removed: had }, 200, headers);
  }
  if (action === 'wake' && m === 'PUT') {
    await requireWritesOpen(t.env);
    await refuseParanoid();
    const body = await readJson<{ fireUrl?: unknown; token?: unknown }>(req, 4096);
    const fireUrl = routineFireUrl(body.fireUrl);
    const token = routineToken(body.token);
    if (!await activeConnection(t, grant, accountId)) throw new HttpError(404, 'grant_not_connected', 'That grant is not an active hosted MCP connection on this page.');
    if (!t.env.OAUTH_CONFIG_KEY && !t.env.HOST_ATTESTATION_KEY) {
      throw new HttpError(503, 'routine_wake_key_missing', 'This host has no key to keep the routine token sealed at rest (OAUTH_CONFIG_KEY or HOST_ATTESTATION_KEY).');
    }
    const sealedToken = await sealHostConfigSecret(t.env, token, sealContext(t, grant));
    if (sealedToken === token) throw new HttpError(503, 'routine_wake_key_missing', 'This host could not seal the routine token.');
    const now = t.now(), before = configOf(t, grant);
    const config: WakeConfig = {
      rev: crypto.randomUUID(), fireUrl, sealedToken, enabled: true,
      createdAt: before?.createdAt ?? now, updatedAt: now,
      lastFiredAt: before?.lastFiredAt ?? null, lastSessionId: before?.lastSessionId ?? null,
      lastError: null, lastErrorAt: null,
      // The hour's fires still count: replacing a wake does not reset its cap
      fires: before ? recentFires(before, now) : [],
      pending: null,
    };
    store(t, grant, config);
    // Owner writes from now on wake it, not the page's history
    await resetCursor(t);
    return json(status(t, config), 200, headers);
  }
  if (action === 'test' && m === 'POST') {
    await requireWritesOpen(t.env);
    await refuseParanoid();
    const config = configOf(t, grant);
    if (!config) throw new HttpError(404, 'routine_wake_not_configured', 'This connection has no routine wake.');
    if (!await activeConnection(t, grant, accountId)) throw new HttpError(404, 'grant_not_connected', 'That grant is not an active hosted MCP connection on this page.');
    const now = t.now();
    if (recentFires(config, now).length >= ROUTINE_WAKE_MAX_PER_HOUR) {
      throw new HttpError(429, 'routine_wake_rate_limited', `This wake already fired ${ROUTINE_WAKE_MAX_PER_HOUR} times in the last hour.`);
    }
    const outcome = await fire(t, grant, config, `test:${now}`);
    return json({ outcome: outcome.kind, ...(outcome.status ? { status: outcome.status } : {}), ...status(t, configOf(t, grant)) }, 200, headers);
  }
  throw new HttpError(405, 'method_not_allowed');
}

// ── Trigger: owner writes on the page log ──

/** The store key of a domain's settled entry at `position` (Chronolog's log store layout). */
const entryPrefix = (logId: string, domain: string) => `log/${logId}/d/${encodeURIComponent(domain)}/e/`;
const entryKey = (logId: string, domain: string, position: number) => entryPrefix(logId, domain) + String(position).padStart(15, '0');
const prefixEnd = (prefix: string) => `${prefix}￿`;

async function appDomains(t: Tendril, logId: string): Promise<string[]> {
  const genesis = await logServiceHost(t).service.genesisOf(logId);
  return genesis.domains.map(d => d.domain).filter(d => d !== 'authority');
}

function lastPosition(t: Tendril, logId: string, domain: string): number {
  const prefix = entryPrefix(logId, domain);
  const row = t.db.one<{ k: string }>('SELECT k FROM log_store WHERE k >= ? AND k < ? ORDER BY k DESC LIMIT 1', prefix, prefixEnd(prefix));
  return row ? Number(row.k.slice(prefix.length)) : -1;
}

/** Start checking from the log's current tip (a new or replaced wake, or a new log). */
async function resetCursor(t: Tendril): Promise<void> {
  const logId = pageLogId(t);
  if (logId === null) { t.db.del(CURSOR_KEY); return; }
  const positions: Record<string, number> = {};
  for (const domain of await appDomains(t, logId).catch(() => [] as string[])) positions[domain] = lastPosition(t, logId, domain);
  t.db.set(CURSOR_KEY, { logId, positions } satisfies Cursor);
}

const bytesHex = (bytes: unknown): string | null => {
  if (!(bytes instanceof Uint8Array)) return null;
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
};

/**
 * The author key of a stored entry, from its envelope: the public fact's signer or the sealed
 * envelope's named author. Null for a withdrawn entry or a hidden author. Nothing is decrypted.
 */
function entryAuthor(value: ArrayBuffer | Uint8Array): string | null {
  try {
    const entry = logWire.decode(new TextDecoder().decode(value instanceof Uint8Array ? value : new Uint8Array(value))) as {
      publicFact?: { author?: unknown }; encryptedEnvelope?: { author?: unknown };
    };
    return bytesHex(entry.publicFact?.author) ?? bytesHex(entry.encryptedEnvelope?.author);
  } catch { return null; }
}

const checking = new WeakMap<Tendril, { again: boolean }>();

/**
 * The page log settled new facts (its `$log` signal, log-service.ts `signalListener`): once the
 * log call has returned, check them for owner writes. No network work here.
 */
export function noteLogChanged(t: Tendril, logId: string, signal: { readonly topic: string }): void {
  if (signal.topic !== '$log' || logId !== pageLogId(t) || wakeGrants(t).length === 0) return;
  const running = checking.get(t);
  if (running) { running.again = true; return; }
  const state = { again: false };
  checking.set(t, state);
  t.ctx.waitUntil(new Promise<void>(resolve => setTimeout(resolve, 0)).then(async () => {
    try {
      do { state.again = false; await checkOwnerWrites(t); } while (state.again);
    } finally { checking.delete(t); }
  }).then(() => undefined, error => { console.error('Routine wake check failed', error); }));
}

/**
 * Read the page log's entries settled since the cursor, by envelope only, and mark every enabled
 * wake pending when one of them was signed by a device of the page's owner account. Returns
 * whether it marked any.
 */
export async function checkOwnerWrites(t: Tendril): Promise<boolean> {
  const logId = pageLogId(t);
  const grants = wakeGrants(t).filter(g => configOf(t, g)?.enabled);
  if (logId === null || grants.length === 0) return false;
  const cursor = t.db.get<Cursor | null>(CURSOR_KEY, null);
  if (cursor === null || cursor.logId !== logId) { await resetCursor(t); return false; }
  const positions = { ...cursor.positions };
  const authors: { key: string; mark: string }[] = [];
  let read = 0;
  for (const domain of await appDomains(t, logId)) {
    const prefix = entryPrefix(logId, domain);
    let after = positions[domain] ?? -1;
    for (;;) {
      const rows = t.db.all<{ k: string; v: ArrayBuffer }>('SELECT k, v FROM log_store WHERE k > ? AND k < ? ORDER BY k LIMIT ?',
        after < 0 ? prefix : entryKey(logId, domain, after), prefixEnd(prefix), CHECK_PAGE);
      for (const row of rows) {
        const position = Number(row.k.slice(prefix.length));
        if (!Number.isSafeInteger(position)) continue;
        after = Math.max(after, position);
        const key = entryAuthor(row.v);
        if (key) authors.push({ key, mark: `${domain}:${position}` });
      }
      read += rows.length;
      if (rows.length < CHECK_PAGE) break;
      if (read >= CHECK_MAX_ENTRIES) { after = lastPosition(t, logId, domain); break; }
    }
    positions[domain] = after;
  }
  t.db.set(CURSOR_KEY, { logId, positions } satisfies Cursor);
  if (authors.length === 0) return false;
  const owner = t.db.get<string | null>('owner_account', null);
  const regs = await pageLogRegisters(t);
  if (!owner || regs === null || regs.admissionMode === 'approval') return false;
  const accountOf = (key: string) => regs.accounts.get(key) ?? regs.settledJoins.get(key) ?? regs.delegatedJoins?.get(key);
  // The owner's own devices: attested as the owner's account, not removed. An MCP grant
  // (`mcp:<grant>`), an agent (`agent:<id>`) or a keyring never holds the owner's account id.
  const ownerWrite = authors.filter(a => !regs.revoked.has(a.key) && accountOf(a.key) === owner).pop();
  if (!ownerWrite) return false;
  const now = t.now();
  let marked = false;
  for (const grant of grants) {
    const config = configOf(t, grant);
    if (!config?.enabled || config.pending) continue;
    store(t, grant, { ...config, pending: { mark: ownerWrite.mark, dueAt: now + ROUTINE_WAKE_COALESCE_MS, tries: 0 } });
    marked = true;
  }
  if (marked) t.scheduleAlarm();
  return marked;
}

// ── Delivery: the page's alarm ──

/** When the page's alarm next fires a pending wake, or null when none waits. */
export function nextRoutineWakeDeadline(t: Tendril): number | null {
  let next: number | null = null;
  for (const grant of wakeGrants(t)) {
    const c = configOf(t, grant);
    if (c?.enabled && c.pending && (next === null || c.pending.dueAt < next)) next = c.pending.dueAt;
  }
  return next;
}

type FireOutcome =
  | { kind: 'fired'; status: number }
  | { kind: 'rate_limited'; status: number; retryAt: number }
  | { kind: 'refused'; status: number }
  | { kind: 'failed'; status?: number };

/** A stable id the woken run recognizes a repeat by (the fire API has no idempotency key). */
export function routineDeliveryId(pageId: string, grant: string, mark: string): Promise<string> {
  return sha256Hex(JSON.stringify(['tendriller-routine-wake-v1', pageId, grant, mark]));
}

/** The fire text: who to read and where, nothing the owner wrote. */
export function routineWakeNotice(t: Tendril, deliveryId: string): string {
  const name = String(t.db.get<string>('name', '') ?? '').replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim().slice(0, 100);
  const page = name ? `"${name}"` : t.tid;
  return `Tendriller: the page owner wrote on page ${page} (${t.tid}). Read new owner chat with agent_feed or read_application_events for this page through the Tendriller connector, and answer on the page. Wake id: ${deliveryId}.`;
}

/**
 * Send one fire and record its outcome on the wake (unless the owner replaced or removed it
 * meanwhile). Each fire counts toward the hourly cap, whatever comes of it.
 */
async function fire(t: Tendril, grant: string, config: WakeConfig, mark: string): Promise<FireOutcome> {
  const sentAt = t.now();
  store(t, grant, { ...config, fires: [...recentFires(config, sentAt), sentAt] });
  const record = (change: (c: WakeConfig) => WakeConfig): void => {
    const current = configOf(t, grant);
    if (current && current.rev === config.rev) store(t, grant, change(current));
  };
  let token: string;
  try { token = await unsealHostConfigSecret(t.env, config.sealedToken, sealContext(t, grant)); }
  catch {
    record(c => ({ ...c, enabled: false, pending: null, lastError: 'token_unreadable', lastErrorAt: t.now() }));
    return { kind: 'refused', status: 0 };
  }
  const body = JSON.stringify({ text: routineWakeNotice(t, await routineDeliveryId(t.tid, grant, mark)) });
  let res: Response;
  try {
    res = await fetch(config.fireUrl, {
      method: 'POST', redirect: 'manual', body, signal: AbortSignal.timeout(FIRE_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'anthropic-version': ANTHROPIC_VERSION },
    });
  } catch {
    record(c => ({ ...c, lastError: 'network', lastErrorAt: t.now() }));
    return { kind: 'failed' };
  }
  const now = t.now();
  if (res.status >= 200 && res.status < 300) {
    let session: unknown;
    try { session = (await res.json() as { claude_code_session_id?: unknown })?.claude_code_session_id; } catch { /* the status is the acceptance */ }
    record(c => ({ ...c, lastFiredAt: now, lastSessionId: typeof session === 'string' ? session.slice(0, 128) : null, lastError: null, lastErrorAt: null }));
    return { kind: 'fired', status: res.status };
  }
  await res.body?.cancel().catch(() => undefined);
  if (res.status === 429) {
    const seconds = Number(res.headers.get('retry-after'));
    const wait = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, HOUR_MS) : RETRY_AFTER_DEFAULT_MS;
    record(c => ({ ...c, lastError: 'rate_limited', lastErrorAt: now }));
    return { kind: 'rate_limited', status: 429, retryAt: now + wait };
  }
  if (res.status >= 500) {
    record(c => ({ ...c, lastError: `server_error_${res.status}`, lastErrorAt: now }));
    return { kind: 'failed', status: res.status };
  }
  // 400 (a paused routine), 401 (a wrong or revoked token), 403, 404, a redirect: the owner fixes it
  const reason = res.status === 400 ? 'bad_request_or_paused' : res.status === 401 ? 'unauthorized'
    : res.status === 403 ? 'forbidden' : res.status === 404 ? 'routine_not_found' : `unexpected_status_${res.status}`;
  record(c => ({ ...c, enabled: false, pending: null, lastError: reason, lastErrorAt: now }));
  return { kind: 'refused', status: res.status };
}

/**
 * The page's alarm: fire each enabled wake whose coalescing window has passed, after checking the
 * page still serves hosted MCP and the grant is still active.
 */
export async function deliverRoutineWakes(t: Tendril): Promise<number> {
  const now = t.now();
  const due = wakeGrants(t).filter(g => { const c = configOf(t, g); return c?.enabled && c.pending && c.pending.dueAt <= now; });
  if (due.length === 0) return 0;
  // A page that no longer serves hosted MCP drops what waits, silently
  const gone = isArchived(t) || hostDataDeleted(t) || t.db.get('disabled', false) || pageLogId(t) === null;
  const paranoid = !gone && (await pageLogRegisters(t).catch(() => null))?.admissionMode === 'approval';
  const owner = t.db.get<string | null>('owner_account', null);
  let fired = 0;
  for (const grant of due) {
    const config = configOf(t, grant)!;
    if (gone || paranoid) { store(t, grant, { ...config, pending: null }); continue; }
    if (!await activeConnection(t, grant, owner)) {
      const current = configOf(t, grant);
      if (current?.rev === config.rev) store(t, grant, { ...current, enabled: false, pending: null, lastError: 'grant_inactive', lastErrorAt: t.now() });
      continue;
    }
    const fires = recentFires(config, now);
    if (fires.length >= ROUTINE_WAKE_MAX_PER_HOUR) {
      // Over the cap: still pending, fired when the hour's oldest fire leaves the window
      store(t, grant, { ...config, fires, pending: { ...config.pending!, dueAt: Math.min(...fires) + HOUR_MS + 1 } });
      continue;
    }
    const pending = config.pending!;
    const outcome = await fire(t, grant, config, pending.mark);
    fired++;
    const current = configOf(t, grant);
    if (!current || current.rev !== config.rev || !current.pending) continue;
    const at = t.now();
    if (outcome.kind === 'fired') store(t, grant, { ...current, pending: null });
    else if (outcome.kind === 'rate_limited') store(t, grant, { ...current, pending: { ...current.pending, dueAt: outcome.retryAt } });
    else if (outcome.kind === 'failed') {
      store(t, grant, { ...current, pending: { ...current.pending, tries: current.pending.tries + 1, dueAt: at + Math.min(RETRY_MS * 4 ** Math.min(current.pending.tries, 8), RETRY_MAX_MS) } });
    }
  }
  return fired;
}
