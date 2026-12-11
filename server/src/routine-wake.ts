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
import { HttpError, isPlainObject, json, readJson } from './http';
import { sha256Hex } from './ids';
import { mcpOAuth } from './mcp-shared';
import { sealHostConfigSecret, unsealHostConfigSecret } from './oauth-outbound/crypto';
import { hostDataDeleted, isArchived } from './page-archive';
import { pageLogId, pageLogRegisters } from './log-service';
import { lastLogPosition, logDomains, ownerKeyTest, scanAuthors } from './owner-writes';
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
/** Registering a pending wake's alarm: tries after a failure, and the first pause (doubled each try). */
const ARM_RETRIES = 4;
const ARM_RETRY_MS = 250;

const CONFIG_KEY = (grant: string) => `routine_wake:${grant}`;
/** The grants with a wake (each config sits under its own key). */
const INDEX_KEY = 'routine_wake_index';
/** The page log's entries already checked for owner writes: the last position per domain. */
const CURSOR_KEY = 'routine_wake_cursor';

interface Pending { readonly mark: string; readonly dueAt: number; readonly tries: number }
/** Log positions, per application domain, on one page log. */
interface LogPositions { readonly logId: string; readonly positions: Record<string, number> }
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
  /**
   * The page log's tip when the owner saved this wake (null: no log yet). Owner writes at or before
   * it are history for this wake; the shared cursor keeps the other wakes' unread entries.
   */
  readonly since: LogPositions | null;
}
type Cursor = LogPositions;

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

/** The local connection's identity: a disconnect and a new connection under the same grant differ. */
function connectionId(t: Tendril, grant: string): string | null {
  const row = t.db.one<{ public_key: string; created_at: number }>('SELECT public_key, created_at FROM mcp_connections WHERE grant_id=?', grant);
  return row ? `${row.public_key}:${row.created_at}` : null;
}

/** A hosted MCP connection on this page whose OAuth grant is still the owner's and active. */
async function activeConnection(t: Tendril, grant: string, accountId: string | null): Promise<boolean> {
  if (connectionId(t, grant) === null) return false;
  if (!accountId) return false;
  const oauth = await mcpOAuth(t.env);
  return Boolean(oauth && await activeGrant(t.env, oauth, grant, accountId));
}

/** The page log's tip now, per application domain; null before the page has a log. */
async function logTip(t: Tendril): Promise<LogPositions | null> {
  const logId = pageLogId(t);
  if (logId === null) return null;
  const domains = await logDomains(t, logId);
  return { logId, positions: Object.fromEntries(domains.map(domain => [domain, lastLogPosition(t, logId, domain)])) };
}

/**
 * The owner's routes (`_tendril/mcp/<grant>/wake[/test]`, mcp-participant.ts `handlePageMcp`, which
 * checks the owner): PUT stores `{ fireUrl, token }`, GET answers the status, DELETE removes it,
 * POST `wake/test` sends one fire now. PUT and test are refused on a paranoid page, as hosted MCP is.
 */
export async function handleRoutineWake(t: Tendril, req: Request, grant: string, action: 'wake' | 'test', accountId: string, refuseParanoid: () => Promise<void>): Promise<Response> {
  const m = req.method;
  const headers = { 'Cache-Control': 'no-store' };
  if (action === 'wake' && m === 'GET') {
    if (connectionId(t, grant) === null) throw new HttpError(404, 'not_found', 'No hosted MCP connection for that grant.');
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
    const body = await readJson<unknown>(req, 4096);
    if (!isPlainObject(body)) throw new HttpError(400, 'routine_wake_invalid', 'The body must be a JSON object: { "fireUrl": "…", "token": "…" }');
    const fireUrl = routineFireUrl(body.fireUrl);
    const token = routineToken(body.token);
    const connection = connectionId(t, grant);
    if (connection === null || !await activeConnection(t, grant, accountId)) throw new HttpError(404, 'grant_not_connected', 'That grant is not an active hosted MCP connection on this page.');
    if (!t.env.OAUTH_CONFIG_KEY && !t.env.HOST_ATTESTATION_KEY) {
      throw new HttpError(503, 'routine_wake_key_missing', 'This host has no key to keep the routine token sealed at rest (OAUTH_CONFIG_KEY or HOST_ATTESTATION_KEY).');
    }
    const sealedToken = await sealHostConfigSecret(t.env, token, sealContext(t, grant));
    if (sealedToken === token) throw new HttpError(503, 'routine_wake_key_missing', 'This host could not seal the routine token.');
    // Owner writes from now on wake it, not the page's history
    const since = await logTip(t);
    // From here on nothing awaits. The owner may have disconnected (or reconnected) the grant meanwhile.
    if (connectionId(t, grant) !== connection) throw new HttpError(404, 'grant_not_connected', 'That grant is not an active hosted MCP connection on this page.');
    const now = t.now(), before = configOf(t, grant);
    const config: WakeConfig = {
      rev: crypto.randomUUID(), fireUrl, sealedToken, enabled: true,
      createdAt: before?.createdAt ?? now, updatedAt: now,
      lastFiredAt: before?.lastFiredAt ?? null, lastSessionId: before?.lastSessionId ?? null,
      lastError: null, lastErrorAt: null,
      // The hour's fires still count: replacing a wake does not reset its cap
      fires: before ? recentFires(before, now) : [],
      pending: null,
      since,
    };
    // The shared cursor keeps the other enabled wakes' unread entries; with none, it starts here too
    const others = wakeGrants(t).some(g => g !== grant && configOf(t, g)?.enabled);
    store(t, grant, config);
    if (!others) { if (since) t.db.set(CURSOR_KEY, since satisfies Cursor); else t.db.del(CURSOR_KEY); }
    return json(status(t, config), 200, headers);
  }
  if (action === 'test' && m === 'POST') {
    await requireWritesOpen(t.env);
    await refuseParanoid();
    if (!configOf(t, grant)) throw new HttpError(404, 'routine_wake_not_configured', 'This connection has no routine wake.');
    if (!await activeConnection(t, grant, accountId)) throw new HttpError(404, 'grant_not_connected', 'That grant is not an active hosted MCP connection on this page.');
    // The wake as it is now: the owner may have replaced or removed it during the lookup
    const config = configOf(t, grant);
    if (!config) throw new HttpError(404, 'routine_wake_not_configured', 'This connection has no routine wake.');
    const now = t.now();
    if (recentFires(config, now).length >= ROUTINE_WAKE_MAX_PER_HOUR) {
      throw new HttpError(429, 'routine_wake_rate_limited', `This wake already fired ${ROUTINE_WAKE_MAX_PER_HOUR} times in the last hour.`);
    }
    const outcome = await fire(t, grant, reserveFire(t, grant, config, now), `test:${now}`);
    return json({ outcome: outcome.kind, ...(outcome.status ? { status: outcome.status } : {}), ...status(t, configOf(t, grant)) }, 200, headers);
  }
  throw new HttpError(405, 'method_not_allowed');
}

// ── Trigger: owner writes on the page log ──

interface CheckState { running: boolean; again: boolean; passes: number }
const checks = new WeakMap<Tendril, CheckState>();

/** This page's background check of owner writes: whether one runs, and how many passes finished. */
export function routineWakeCheckState(t: Tendril): { readonly running: boolean; readonly passes: number } {
  const state = checks.get(t);
  return { running: state?.running ?? false, passes: state?.passes ?? 0 };
}

/**
 * The page log settled new facts (its `$log` signal, log-service.ts `signalListener`): once the
 * log call has returned, check them for owner writes. No network work here.
 */
export function noteLogChanged(t: Tendril, logId: string, signal: { readonly topic: string }): void {
  if (signal.topic !== '$log' || logId !== pageLogId(t) || wakeGrants(t).length === 0) return;
  let state = checks.get(t);
  if (!state) { state = { running: false, again: false, passes: 0 }; checks.set(t, state); }
  if (state.running) { state.again = true; return; }
  state.running = true;
  const s = state;
  t.ctx.waitUntil(new Promise<void>(resolve => setTimeout(resolve, 0)).then(async () => {
    try {
      do {
        s.again = false;
        try { await checkOwnerWrites(t); } finally { s.passes++; }
      } while (s.again);
    } finally { s.running = false; }
  }).then(() => undefined, error => { console.error('Routine wake check failed', error); }));
}

const enabledWakes = (t: Tendril) => wakeGrants(t).filter(g => configOf(t, g)?.enabled);

/**
 * Where a check starts when the shared cursor is missing or belongs to another log: the earliest
 * start of the enabled wakes. A wake saved on this log starts where it was saved; one saved before
 * the page had a log starts at the log's first entry; one saved on another log starts at the tip.
 */
function startPositions(t: Tendril, logId: string, domains: readonly string[], grants: readonly string[]): number[] {
  return domains.map(domain => {
    const tip = lastLogPosition(t, logId, domain);
    let start = tip;
    for (const grant of grants) {
      const since = configOf(t, grant)?.since ?? null;
      start = Math.min(start, since === null ? -1 : since.logId === logId ? since.positions[domain] ?? -1 : tip);
    }
    return start;
  });
}

/** An entry this wake has not seen as history: settled after the owner saved it. */
const afterSave = (config: WakeConfig, logId: string, entry: { domain: string; position: number }) =>
  !config.since || config.since.logId !== logId || entry.position > (config.since.positions[entry.domain] ?? -1);

/**
 * Register the page's alarm for the pending wakes now, retrying a failed registration a few times
 * with a growing pause (`scheduleAlarm` would only log it).
 */
async function armWakes(t: Tendril): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await t.ensureAlarm(); return; }
    catch (error) {
      if (attempt >= ARM_RETRIES) { console.error('Routine wake alarm remains unset', error); return; }
      await new Promise(resolve => setTimeout(resolve, ARM_RETRY_MS * 2 ** attempt));
    }
  }
}

/**
 * Read the page log's entries settled since the cursor, by envelope only, and mark every enabled
 * wake pending when one of them, settled after that wake was saved, was signed by a device of the
 * page's owner account. Returns whether it marked any. A wake already pending keeps its mark and
 * coalescing window; each check registers the page's alarm for it again.
 */
export async function checkOwnerWrites(t: Tendril): Promise<boolean> {
  const marked = await markOwnerWrites(t);
  if (nextRoutineWakeDeadline(t) !== null) await armWakes(t);
  return marked;
}

async function markOwnerWrites(t: Tendril): Promise<boolean> {
  const logId = pageLogId(t);
  if (logId === null || enabledWakes(t).length === 0) return false;
  const domains = await logDomains(t, logId);
  // From the cursor's read to its write nothing awaits
  const grants = enabledWakes(t);
  if (pageLogId(t) !== logId || grants.length === 0) return false;
  const cursor = t.db.get<Cursor | null>(CURSOR_KEY, null);
  const from = cursor?.logId === logId ? domains.map(d => cursor.positions[d] ?? -1) : startPositions(t, logId, domains, grants);
  const scan = scanAuthors(t, logId, domains, from, CHECK_MAX_ENTRIES);
  // Past the most one check reads, the rest is skipped: the cursor moves to the tip
  const positions: Record<string, number> = {};
  domains.forEach((domain, i) => { positions[domain] = scan.truncated ? Math.max(scan.positions[i]!, lastLogPosition(t, logId, domain)) : scan.positions[i]!; });
  t.db.set(CURSOR_KEY, { logId, positions } satisfies Cursor);
  if (scan.authors.length === 0) return false;
  const isOwner = await ownerKeyTest(t);
  if (!isOwner) return false;
  const ownerWrites = scan.authors.filter(a => isOwner(a.key));
  if (ownerWrites.length === 0) return false;
  const now = t.now();
  let marked = false;
  for (const grant of wakeGrants(t)) {
    const config = configOf(t, grant);
    if (!config?.enabled || config.pending) continue;
    const write = ownerWrites.filter(a => afterSave(config, logId, a)).pop();
    if (!write) continue;
    store(t, grant, { ...config, pending: { mark: `${write.domain}:${write.position}`, dueAt: now + ROUTINE_WAKE_COALESCE_MS, tries: 0 } });
    marked = true;
  }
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
 * A 429's `Retry-After` (RFC 9110 §10.2.3), as a wait in milliseconds of at most an hour: delay-seconds
 * (0 included) or an HTTP-date. Null when absent or invalid.
 */
export function retryAfterMs(value: string | null, nowMs = Date.now()): number | null {
  if (value === null) return null;
  const text = value.trim();
  if (/^\d+$/u.test(text)) return Math.min(Number(text) * 1000, HOUR_MS);
  if (!/^[A-Za-z]/u.test(text)) return null;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.min(Math.max(at - nowMs, 0), HOUR_MS) : null;
}

/**
 * Count a fire toward the hourly cap, on the wake just read: no await may come between that read
 * and this write, so it never writes back an older revision or loses another fire's count.
 */
function reserveFire(t: Tendril, grant: string, config: WakeConfig, at: number): WakeConfig {
  const reserved = { ...config, fires: [...recentFires(config, at), at] };
  store(t, grant, reserved);
  return reserved;
}

/**
 * Send one fire (already counted by `reserveFire`) and record its outcome on the wake, unless the
 * owner replaced or removed it meanwhile. Each fire counts toward the hourly cap, whatever comes of it.
 */
async function fire(t: Tendril, grant: string, config: WakeConfig, mark: string): Promise<FireOutcome> {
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
    const wait = retryAfterMs(res.headers.get('retry-after')) ?? RETRY_AFTER_DEFAULT_MS;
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

/** A failed attempt's wait: 15 s, 1 min, 4 min, … at most an hour. */
const backoff = (tries: number) => Math.min(RETRY_MS * 4 ** Math.min(tries, 8), RETRY_MAX_MS);

const isDue = (c: WakeConfig | null, now: number): c is WakeConfig & { pending: Pending } => Boolean(c?.enabled && c.pending && c.pending.dueAt <= now);

/** Change the wake the alarm read, unless the owner replaced or removed it meanwhile. */
function settle(t: Tendril, grant: string, rev: string, change: (c: WakeConfig) => WakeConfig): void {
  const current = configOf(t, grant);
  if (current && current.rev === rev) store(t, grant, change(current));
}

/** Try a pending wake again later, backed off, keeping its mark. */
function deferWake(t: Tendril, grant: string, rev: string): void {
  settle(t, grant, rev, c => c.pending ? { ...c, pending: { ...c.pending, tries: c.pending.tries + 1, dueAt: t.now() + backoff(c.pending.tries) } } : c);
}

/** A page that no longer serves hosted MCP: what waits is dropped, silently. */
const pageGone = (t: Tendril) => isArchived(t) || hostDataDeleted(t) || Boolean(t.db.get('disabled', false)) || pageLogId(t) === null;

/**
 * The page's alarm: fire each enabled wake whose coalescing window has passed, after checking the
 * page still serves hosted MCP and the grant is still active. A wake whose delivery throws (a
 * lookup that failed) is backed off, and the others still go.
 */
export async function deliverRoutineWakes(t: Tendril): Promise<number> {
  const now = t.now();
  const due = wakeGrants(t).filter(g => isDue(configOf(t, g), now));
  let fired = 0;
  for (const grant of due) {
    // An earlier fire awaited: the owner may have replaced, removed or disabled this one meanwhile
    const config = configOf(t, grant);
    if (!isDue(config, now)) continue;
    try { if (await deliverWake(t, grant, config.rev)) fired++; }
    catch (error) {
      console.error('Routine wake delivery failed; retried later', error);
      deferWake(t, grant, config.rev);
    }
  }
  return fired;
}

/** Deliver one due wake. Returns whether it sent a fire. Throws when a lookup fails. */
async function deliverWake(t: Tendril, grant: string, rev: string): Promise<boolean> {
  if (pageGone(t)) { settle(t, grant, rev, c => ({ ...c, pending: null })); return false; }
  if (!await activeConnection(t, grant, t.db.get<string | null>('owner_account', null))) {
    settle(t, grant, rev, c => ({ ...c, enabled: false, pending: null, lastError: 'grant_inactive', lastErrorAt: t.now() }));
    return false;
  }
  // The page's policy right before sending: a paranoid page sends nothing. A policy that cannot be
  // read throws, and the wake is tried again later.
  const regs = await pageLogRegisters(t);
  if (pageGone(t) || regs === null || regs.admissionMode === 'approval') { settle(t, grant, rev, c => ({ ...c, pending: null })); return false; }
  // The wake as it is now; from this read to the reservation nothing awaits
  const current = configOf(t, grant);
  if (!current || current.rev !== rev || !current.enabled || !current.pending) return false;
  const now = t.now();
  const fires = recentFires(current, now);
  if (fires.length >= ROUTINE_WAKE_MAX_PER_HOUR) {
    // Over the cap: still pending, fired when the hour's oldest fire leaves the window
    store(t, grant, { ...current, fires, pending: { ...current.pending, dueAt: Math.min(...fires) + HOUR_MS + 1 } });
    return false;
  }
  const outcome = await fire(t, grant, reserveFire(t, grant, current, now), current.pending.mark);
  const after = configOf(t, grant);
  if (!after || after.rev !== rev || !after.pending) return true;
  if (outcome.kind === 'fired') store(t, grant, { ...after, pending: null });
  else if (outcome.kind === 'rate_limited') store(t, grant, { ...after, pending: { ...after.pending, dueAt: outcome.retryAt } });
  else if (outcome.kind === 'failed') deferWake(t, grant, rev);
  return true;
}
