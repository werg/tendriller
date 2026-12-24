// MCP Events: wake a connected assistant when someone writes to it (docs/design/MCP_EVENTS.md).
//
// The page's object keeps the subscriptions, looks at each new write, and posts a signed event to
// the callback of each assistant the write is for. The event carries no page content: the assistant
// reads the page with its own token. Everything after a write runs in the page's alarm, one run at a
// time, so a scan and a delivery never overlap.

import { decodeAnyEntry, hexToBytes, readContents, readEntry, type LogEntry, type StoredLogEntry } from '@chronolog/peer-session';
import { activeGrant } from './accounts/oauth-data';
import { pageAgents } from './agent-grants';
import { selectedApplication } from './application';
import { centralKeyring } from './central-access';
import type { Env } from './env';
import { HttpError, isPlainObject } from './http';
import { sha256Hex } from './ids';
import { keyringGroupKeys, pageLogId, pageLogParanoid, pageLogRegisters } from './log-service';
import { callbackUrl, challengeCallback, deliveryDisposition, postCallback, randomId, webhookKey } from './mcp-event-webhook';
import { CLIENT_CAPABILITIES_META } from './mcp-wait';
import { APP_ID, fields, mcpOAuth, string, type McpPrincipal } from './mcp-shared';
import { sealHostConfigSecret, unsealHostConfigSecret } from './oauth-outbound/crypto';
import { entriesAfter, humanMemberKeyTest, lastEntryCursors, logDomains } from './owner-writes';
import type { Tendril } from './tendril';

/** An entry as the page log stores it. */
export type StoredEntry = StoredLogEntry;

export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
export const PAGE_MESSAGE_EVENT = 'page.message';

const SECOND = 1_000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const TTL_DEFAULT = DAY, TTL_MIN = 15 * MINUTE, TTL_MAX = 7 * DAY;
const SUBSCRIPTIONS_MAX = 8;
const ROTATION_GRACE = 5 * MINUTE;
/** Writes close together make one event. */
const SETTLE_MS = SECOND;
/** When a run that broke off (a crash, a failed read) is taken up again. */
const RETRY_RUN_MS = MINUTE;
const SCAN_MAX = 512;
/** Waits after the first, second, … failed attempt: five attempts over about ten minutes. */
const RETRY_AFTER = [5 * SECOND, 30 * SECOND, 2 * MINUTE, 8 * MINUTE];
const DELIVERIES_PER_HOUR = 120;

// ── Offer (gateway) ──

/** The origins the operator lets events go to (`MCP_EVENT_CALLBACK_ORIGINS`, space or comma separated). */
function callbackOrigins(env: Env): ReadonlySet<string> {
  const out = new Set<string>();
  for (const entry of (env.MCP_EVENT_CALLBACK_ORIGINS ?? '').split(/[\s,]+/u)) {
    try { if (entry) out.add(callbackUrl(entry).origin); } catch { console.error('MCP_EVENT_CALLBACK_ORIGINS: not an HTTPS origin', entry); }
  }
  return out;
}

/** Whether this deployment offers events: it names callback origins and can seal their secrets. */
export const eventsAvailable = (env: Env): boolean =>
  callbackOrigins(env).size > 0 && Boolean(env.OAUTH_CONFIG_KEY || env.HOST_ATTESTATION_KEY);

/** The request declares the final extension; any other client gets the draft that ChatGPT speaks. */
export function clientSpeaksFinalEvents(meta: unknown): boolean {
  const caps = isPlainObject(meta) ? meta[CLIENT_CAPABILITIES_META] : null;
  return isPlainObject(caps) && isPlainObject(caps.extensions) && isPlainObject(caps.extensions[EVENTS_EXTENSION]);
}

export const EVENT_TYPES = Object.freeze([{
  name: PAGE_MESSAGE_EVENT,
  description: 'Someone wrote a message to you on a connected Tendriller page. The event only says that there is something to read: call agent_feed for that applicationId to read it, and agent_message to answer on the page.',
  delivery: ['webhook'],
  inputSchema: {
    type: 'object',
    properties: { applicationId: { type: 'string', pattern: APP_ID.source, description: 'The connected page to watch, as list_tendrils returns it.' } },
    required: ['applicationId'],
    additionalProperties: false,
  },
  payloadSchema: {
    type: 'object',
    properties: {
      applicationId: { type: 'string' },
      kind: { type: 'string', enum: ['message', 'write'], description: '`message`: a message for you. `write`: someone wrote, and the service cannot see whether it was for you.' },
    },
    required: ['applicationId', 'kind'],
    additionalProperties: false,
  },
}]);

/** The final extension's error codes; the draft has no numbers of its own but for the callback's. */
const CODES = { notFound: -32023, forbidden: -32024, exhausted: -32025, unsupported: -32026, callback: -32027 } as const;
const DRAFT_CALLBACK = -32015;
export function eventError(final: boolean, kind: keyof typeof CODES, code: string, message: string, extra: Record<string, unknown> = {}): HttpError {
  const rpcCode = final ? CODES[kind] : kind === 'callback' ? DRAFT_CALLBACK : -32602;
  return new HttpError(kind === 'forbidden' ? 403 : kind === 'exhausted' ? 429 : 400, code, message, { rpcCode, ...extra });
}

/** Check `events/subscribe` or `events/unsubscribe` parameters: the page they name, and the rest for its object. */
export function parseEventRequest(method: string, params: Record<string, unknown>, final: boolean): { applicationId: string; request: Record<string, unknown> } {
  try { return parse(method, params, final); }
  catch (error) {
    if (error instanceof HttpError && error.code === 'invalid_arguments') throw new HttpError(400, error.code, error.message, { rpcCode: -32602 });
    throw error;
  }
}
function parse(method: string, params: Record<string, unknown>, final: boolean): ReturnType<typeof parseEventRequest> {
  const subscribing = method === 'events/subscribe';
  fields(params, ['name', 'arguments', 'delivery', ...(subscribing ? ['cursor', 'maxAgeMs', 'ttlMs'] : [])], ['name', 'arguments', 'delivery']);
  if (params.name !== PAGE_MESSAGE_EVENT) throw eventError(final, 'notFound', 'unknown_event', `The only event is ${PAGE_MESSAGE_EVENT}.`, { kind: 'event' });
  const applicationId = string(fields(params.arguments, ['applicationId']).applicationId, 64, APP_ID);
  const delivery = fields(params.delivery, ['mode', 'url', 'secret'], subscribing ? ['mode', 'url', 'secret'] : ['url']);
  if (delivery.mode !== undefined && delivery.mode !== 'webhook')
    throw eventError(final, 'unsupported', 'unsupported_delivery', 'Only webhook delivery is supported.', { feature: 'deliveryMode' });
  const ttlMs = params.ttlMs;
  if (ttlMs !== undefined && ttlMs !== null && (!Number.isSafeInteger(ttlMs) || Number(ttlMs) <= 0))
    throw new HttpError(400, 'invalid_arguments', 'ttlMs must be a positive integer', { rpcCode: -32602 });
  return { applicationId, request: { final, url: delivery.url, ...(subscribing ? { secret: delivery.secret, ttlMs, hasCursor: params.cursor != null } : {}) } };
}

// ── Subscriptions (page object) ──

interface Subscription {
  id: string; grant_id: string; account_id: string; client_id: string; final: number; url: string;
  secret: string; previous_secret: string | null; rotate_until: number | null; expires_at: number;
  /** The one event waiting to be delivered, if any. */
  event_id: string | null; message_id: string | null; event_kind: string | null; event_at: number | null; attempts: number;
  /** When this row next needs work: an attempt, or a check that access has ended. */
  due: number | null;
  window_at: number; window_count: number;
}

const secretContext = (t: Tendril, id: string) => `mcp-event:${t.tid}:${id}`;

const WATCH_KEY = 'mcp_event_watch';
/** Tell the Worker that commits to the log until when this page's object wants to hear of writes. */
async function syncEventWatch(t: Tendril): Promise<void> {
  const until = t.db.one<{ until: number | null }>('SELECT MAX(expires_at) AS until FROM mcp_event_subscriptions')!.until;
  if (t.db.get<number | null>(WATCH_KEY, null) === until) return;
  await t.env.ACCOUNTS.prepare('UPDATE tendrils SET event_watch_until=? WHERE id=?').bind(until, t.tid).run();
  t.db.set(WATCH_KEY, until);
}

/** `events/subscribe` and `events/unsubscribe`, once the connection and its grant are checked. */
export async function changeEventSubscription(t: Tendril, principal: McpPrincipal, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const final = params.final === true;
  const url = callbackUrl(params.url);
  const id = 'sub_' + (await sha256Hex(JSON.stringify([t.tid, principal.grant, PAGE_MESSAGE_EVENT, url.href]))).slice(0, 32);
  const read = () => t.db.one<Subscription>('SELECT * FROM mcp_event_subscriptions WHERE id=?', id);
  if (method === 'events/unsubscribe') {
    const known = read() !== null;
    t.db.run('DELETE FROM mcp_event_subscriptions WHERE id=?', id);
    if (known) await syncEventWatch(t);
    else if (final) throw eventError(true, 'notFound', 'unknown_subscription', 'There is no such subscription.', { kind: 'subscription' });
    return {};
  }
  const secret = string(params.secret, 200);
  webhookKey(secret);
  if (!callbackOrigins(t.env).has(url.origin)) {
    // The origin only: the rest of a callback URL can identify the chat
    console.warn('MCP event callback origin refused', url.origin);
    throw eventError(final, 'forbidden', 'callback_origin_not_allowed', 'This service does not send events to that origin.');
  }
  const oauth = await mcpOAuth(t.env);
  const grant = oauth && await activeGrant(t.env, oauth, principal.grant, principal.account);
  if (!grant) throw eventError(final, 'forbidden', 'authorization_revoked', 'This connection has ended.');
  const now = t.now();
  const live = read();
  const renewing = live !== null && live.expires_at > now;
  const full = () => !read() && t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mcp_event_subscriptions WHERE expires_at>?', t.now())!.n >= SUBSCRIPTIONS_MAX;
  const refuseFull = () => { if (full()) throw eventError(final, 'exhausted', 'subscription_limit', 'This page has as many subscriptions as it can hold.', { limit: 'subscriptions', max: SUBSCRIPTIONS_MAX }); };
  refuseFull();
  // A live subscription's callback has answered already: a renewal does not ask it again
  if (!renewing) {
    const reason = await challengeCallback({ url: url.href, subscriptionId: id, secret, now });
    if (reason) throw eventError(final, 'callback', 'callback_verification_failed', 'The callback did not answer the challenge.', { reason });
  }
  const ttl = Math.min(Math.max(typeof params.ttlMs === 'number' ? params.ttlMs : params.ttlMs === null ? TTL_MAX : TTL_DEFAULT, TTL_MIN), TTL_MAX);
  const expires = Math.min(now + ttl, grant.expires_at);
  const previous = renewing ? await unsealHostConfigSecret(t.env, live.secret, secretContext(t, id)).catch(() => null) : null;
  const rotated = previous !== null && previous !== secret;
  const sealed = previous === secret ? live!.secret : await sealHostConfigSecret(t.env, secret, secretContext(t, id));
  await startScan(t);
  refuseFull();
  t.db.run(`INSERT INTO mcp_event_subscriptions(id,grant_id,account_id,client_id,final,url,secret,previous_secret,rotate_until,expires_at)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET final=excluded.final,secret=excluded.secret,previous_secret=excluded.previous_secret,
    rotate_until=excluded.rotate_until,expires_at=excluded.expires_at`,
    id, principal.grant, principal.account, principal.client, +final, url.href, sealed,
    rotated ? live!.secret : renewing ? live.previous_secret : null, rotated ? now + ROTATION_GRACE : renewing ? live.rotate_until : null, expires);
  await syncEventWatch(t);
  // A write between the scan's start and the line above told nobody: look once now
  noteEventWrite(t);
  return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: params.hasCursor === true };
}

/** A connection ended: the next run finds its access gone and removes its subscriptions. */
export function endEventSubscriptions(t: Tendril, grantId: string): void {
  if (!t.db.one('SELECT 1 FROM mcp_event_subscriptions WHERE grant_id=? LIMIT 1', grantId)) return;
  t.db.run('UPDATE mcp_event_subscriptions SET due=? WHERE grant_id=?', t.now(), grantId);
  t.scheduleAlarm();
}

// ── The check ──

const SCAN_KEY = 'mcp_event_scan', SCAN_DUE = 'mcp_event_scan_due';
/** How far the page log was read, one storage cursor per domain. */
interface Scan { readonly logId: string; readonly cursors: readonly string[] }

const hasLive = (t: Tendril) => t.db.one('SELECT 1 FROM mcp_event_subscriptions WHERE expires_at>? LIMIT 1', t.now()) !== null;

/** The first subscriber starts reading at the log's end; later ones join where the scan is. */
async function startScan(t: Tendril): Promise<void> {
  const logId = pageLogId(t);
  if (logId === null || hasLive(t) && t.db.get<Scan | null>(SCAN_KEY, null)?.logId === logId) return;
  const cursors = await lastEntryCursors(t, logId, await logDomains(t, logId));
  t.db.set(SCAN_KEY, { logId, cursors } satisfies Scan);
}

/** The page log changed: look at it soon if an assistant is waiting to hear. */
export function noteEventWrite(t: Tendril): void {
  const at = t.now() + SETTLE_MS, due = t.db.get<number | null>(SCAN_DUE, null);
  if (due !== null && due <= at || !hasLive(t)) return;
  t.db.set(SCAN_DUE, at);
  t.scheduleAlarm();
}

/** An assistant a write may be for. */
export interface Listener { readonly publicKey: string; readonly handle: string; readonly primary: boolean }

/**
 * Whether a person's command is a message for this assistant. The same rule as the kit's
 * `shouldAgentRespond` for a message a person wrote (test: mcp-events.public.test.ts compares them),
 * and an answer to a question the assistant asked.
 */
export function commandIsFor(command: string, input: unknown, listener: Listener): boolean {
  if (!isPlainObject(input)) return false;
  if (command === 'agentDecide') return String(input.messageAuthor).toLowerCase() === listener.publicKey;
  if (command !== 'agentMessage' || input.ask || input.expectReply === false || Number(input.hopCount ?? 0) >= 5) return false;
  const to = Array.isArray(input.to) ? input.to.map(key => String(key).toLowerCase()) : [];
  const handles = Array.isArray(input.toHandles) ? input.toHandles.map(handle => String(handle).toLowerCase()) : [];
  if (to.includes('*') || handles.includes('*')) return true;
  const keyed = to.includes(listener.publicKey);
  if (handles.length) return handles.includes(listener.handle) && (!to.length || keyed);
  if (to.length) return keyed;
  return input.channel !== 'agents' && listener.primary;
}

function entryIsFor(entry: LogEntry, listener: Listener): boolean {
  return entry.commands.some(part => {
    // An application command is invoked as `{ command, arguments }` on its topic
    const invoked = isPlainObject(part.input) && typeof part.input.command === 'string' && Object.hasOwn(part.input, 'arguments') ? part.input : null;
    return invoked ? commandIsFor(String(invoked.command), invoked.arguments, listener) : commandIsFor(part.command, part.input, listener);
  });
}

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const HKDF_INFO = new TextEncoder().encode('chronolog/hkdf-aes-256-gcm/v2');

async function openEpochPayload(keyBytes: Uint8Array, sealing: { readonly nonce: Uint8Array; readonly ciphertext: Uint8Array }, aad: Uint8Array): Promise<Uint8Array | null> {
  try {
    const baseKey = await crypto.subtle.importKey('raw', Uint8Array.from(keyBytes), 'HKDF', false, ['deriveBits']);
    const okm = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: Uint8Array.from(sealing.nonce), info: HKDF_INFO }, baseKey, 44 * 8));
    const aesKey = await crypto.subtle.importKey('raw', okm.subarray(0, 32), { name: 'AES-GCM' }, false, ['decrypt']);
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: okm.subarray(32, 44), additionalData: Uint8Array.from(aad) }, aesKey, Uint8Array.from(sealing.ciphertext)));
    if (plain.length === 0) return null;
    if (plain[0] === 0x00) return plain.subarray(1);
    if (plain[0] === 0x01 && plain.length >= 5) {
      const len = new DataView(plain.buffer, plain.byteOffset, plain.byteLength).getUint32(1, false);
      return 5 + len <= plain.length ? plain.subarray(5, 5 + len) : null;
    }
    return null;
  } catch { return null; }
}

/** Read what the log gained and give each assistant a write is for its event. */
async function scanWrites(t: Tendril): Promise<void> {
  const logId = pageLogId(t);
  const isHuman = logId === null ? null : await humanMemberKeyTest(t);
  if (logId === null || isHuman === null) return;
  const rows = t.db.all<Subscription & { public_key: string; handle: string }>(`SELECT s.*,c.public_key,c.handle FROM mcp_event_subscriptions s
    JOIN mcp_connections c ON c.grant_id=s.grant_id WHERE s.expires_at>?`, t.now());
  if (!rows.length) return;
  const primary = pageAgents(t).primary_agent_id;
  const waiting = new Map(rows.map(row => [row, { publicKey: row.public_key.toLowerCase(), handle: row.handle.toLowerCase(), primary: primary === `mcp:${row.grant_id}` } satisfies Listener]));
  const domains = await logDomains(t, logId);
  const kept = t.db.get<Scan | null>(SCAN_KEY, null);
  const cursors = domains.map((_, i) => (kept?.logId === logId ? kept.cursors[i] : undefined) ?? '');
  // The keyring's session is opened only once a sealed entry by a person needs it
  let keys: Promise<Awaited<ReturnType<typeof keyringGroupKeys>> | null> | undefined;
  /** The entry in a stored record; `sealed` when the host has no key for it; null when it is nobody's message. */
  const open = async (stored: StoredEntry): Promise<LogEntry | 'sealed' | null> => {
    if (!(stored.entry instanceof Uint8Array)) return null;
    let outer;
    try { outer = decodeAnyEntry(stored.entry); } catch { return null; }
    if (!('sealing' in outer)) return readEntry(outer);
    const named = outer.head.at !== null ? hex(outer.head.by) : null;
    if (named && !isHuman(named)) return null;
    keys ??= (async () => {
      const keyring = centralKeyring(t, (await pageLogRegisters(t))!);
      return keyring === null ? null : keyringGroupKeys(t, logId, keyring);
    })();
    const key = await (await keys)?.(stored.label, hex(outer.sealing.epoch));
    // No key and no author to see: it may be the assistant's own, so it wakes nobody
    if (!key) return named ? 'sealed' : null;
    const contents = await openEpochPayload(key, outer.sealing, hexToBytes(stored.id));
    if (!contents) return null;
    const inside = readContents(outer, contents);
    if (!inside) return null;
    return readEntry({ head: outer.head, seed: inside.seed, parts: inside.parts });
  };
  let left = SCAN_MAX, more = false;
  for (const [i, domain] of domains.entries()) {
    if (left <= 0) { more = true; break; }
    let read = 0;
    const limit = left;
    for await (const { cursor, entry } of entriesAfter(t, logId, domain, cursors[i]!, limit)) {
      cursors[i] = cursor;
      read++;
      const opened = entry && await open(entry);
      if (!opened || opened !== 'sealed' && !isHuman(opened.by)) continue;
      for (const [row, listener] of waiting) {
        if (opened !== 'sealed' && !entryIsFor(opened, listener)) continue;
        queueEvent(t, row, opened === 'sealed' ? 'write' : 'message', entry.at);
        waiting.delete(row);
      }
      if (!waiting.size) break;
    }
    left -= read;
    if (read === limit) more = true;
    if (!waiting.size) break;
  }
  // Everyone has an event: they read the page themselves, so what is there already needs no look
  if (!waiting.size) {
    more = false;
    cursors.splice(0, cursors.length, ...await lastEntryCursors(t, logId, domains));
  }
  t.db.set(SCAN_KEY, { logId, cursors } satisfies Scan);
  if (more) t.db.set(SCAN_DUE, t.now());
}

/** Give a subscription its event, or let the one that waits already stand for this write too. */
function queueEvent(t: Tendril, row: Subscription, kind: 'message' | 'write', at: number): void {
  // An event that was tried may have arrived, and a repeat of it would be dropped: this write needs
  // its own ids. It keeps the attempts made, so a dead callback is given up on all the same
  if (row.event_id !== null && row.attempts === 0) return;
  const eventId = randomId('evt_'), now = t.now();
  const open = row.window_at + HOUR > now && row.window_count >= DELIVERIES_PER_HOUR ? row.window_at + HOUR : now;
  t.db.run('UPDATE mcp_event_subscriptions SET event_id=?,message_id=?,event_kind=?,event_at=?,due=? WHERE id=?',
    eventId, row.final ? randomId('msg_') : eventId, kind, at, row.event_id === null ? open : Math.max(row.due ?? 0, open), row.id);
}

// ── Delivery ──

/** Whether the connection may still read this page. Null when that cannot be told now. */
async function accessHolds(t: Tendril, row: Subscription): Promise<boolean | null> {
  const oauth = await mcpOAuth(t.env);
  if (!oauth) return null;
  const connection = t.db.one<{ capabilities: string }>('SELECT capabilities FROM mcp_connections WHERE grant_id=?', row.grant_id);
  if (!connection || t.db.get('disabled', false) || t.db.get<string | null>('owner_account', null) !== row.account_id) return false;
  let canRead = false;
  try { canRead = (JSON.parse(connection.capabilities) as { read?: unknown }).read !== false; } catch { /* unreadable capabilities allow nothing */ }
  if (!canRead || await pageLogParanoid(t)) return false;
  const grant = await activeGrant(t.env, oauth, row.grant_id, row.account_id);
  return grant !== null && grant.client_id === row.client_id && grant.scope.split(' ').includes('applications:read');
}

async function deliver(t: Tendril, row: Subscription): Promise<void> {
  // Hold the row while this runs: if the object stops here, the next run takes it up again
  const held = t.now() + RETRY_RUN_MS;
  t.db.run('UPDATE mcp_event_subscriptions SET due=? WHERE id=?', held, row.id);
  const remove = () => t.db.run('DELETE FROM mcp_event_subscriptions WHERE id=?', row.id);
  const drop = () => t.db.run('UPDATE mcp_event_subscriptions SET event_id=NULL,message_id=NULL,event_kind=NULL,event_at=NULL,attempts=0,due=CASE WHEN due=? THEN NULL ELSE due END WHERE id=?', held, row.id);
  const holds = await accessHolds(t, row);
  const allowed = callbackOrigins(t.env).has(new URL(row.url).origin);
  if (holds === null || !allowed && holds) { drop(); return; }
  let secrets: string[];
  try {
    secrets = [await unsealHostConfigSecret(t.env, row.secret, secretContext(t, row.id))];
    if (row.previous_secret && (row.rotate_until ?? 0) > t.now()) secrets.push(await unsealHostConfigSecret(t.env, row.previous_secret, secretContext(t, row.id)));
  } catch {
    // Sealed under a key this deployment no longer has: the client subscribes again
    console.error('An MCP event subscription was removed: its secret cannot be opened', t.tid);
    remove();
    return;
  }
  const post = (id: string, body: object) => postCallback({ url: row.url, id, subscriptionId: row.id, body: JSON.stringify(body), secrets, now: t.now() });
  if (!holds) {
    remove();
    if (row.final && allowed) {
      const told = await post(randomId('msg_'), { type: 'terminated', error: { code: CODES.forbidden, message: 'Forbidden', data: { reason: 'access_ended' } } }).catch(() => null);
      await told?.body?.cancel();
    }
    return;
  }
  if (row.event_id === null) { drop(); return; }
  const now = t.now(), attempts = row.attempts + 1;
  const fresh = row.window_at + HOUR <= now;
  t.db.run('UPDATE mcp_event_subscriptions SET attempts=?,window_at=?,window_count=? WHERE id=?', attempts, fresh ? now : row.window_at, fresh ? 1 : row.window_count + 1, row.id);
  const outcome = await post(row.message_id!, {
    eventId: row.event_id, name: PAGE_MESSAGE_EVENT, timestamp: new Date(row.event_at!).toISOString(),
    data: { applicationId: selectedApplication(t).id, kind: row.event_kind }, cursor: null,
  }).then(async response => { await response.body?.cancel(); return deliveryDisposition(response.status); }, () => 'retry' as const);
  if (outcome === 'retry' && attempts <= RETRY_AFTER.length)
    // A disconnect meanwhile set its own, earlier time: that one stands
    t.db.run('UPDATE mcp_event_subscriptions SET due=? WHERE id=? AND due=?', t.now() + RETRY_AFTER[attempts - 1]!, row.id, held);
  else drop();
}

/** When the page's alarm next has events to look for or deliver. */
export function nextEventDeadline(t: Tendril): number | null {
  const scan = t.db.get<number | null>(SCAN_DUE, null);
  const due = t.db.one<{ due: number | null }>('SELECT MIN(due) AS due FROM mcp_event_subscriptions')!.due;
  return scan === null ? due : due === null ? scan : Math.min(scan, due);
}

/** The alarm's part: look at new writes, then deliver what is due. */
export async function runPageEvents(t: Tendril): Promise<void> {
  const at = nextEventDeadline(t);
  if (at === null || at > t.now()) return;
  t.db.run('DELETE FROM mcp_event_subscriptions WHERE expires_at<=?', t.now());
  const scan = t.db.get<number | null>(SCAN_DUE, null);
  if (scan !== null && scan <= t.now()) {
    // Moved on before the work, so a scan that fails is tried again later and not at once
    const held = t.now() + RETRY_RUN_MS;
    t.db.set(SCAN_DUE, held);
    if (hasLive(t)) await scanWrites(t);
    // Unless a write during the scan, or the rest of a long one, asked for another
    if (t.db.get<number | null>(SCAN_DUE, null) === held) t.db.del(SCAN_DUE);
  }
  const due = t.db.all<Subscription>('SELECT * FROM mcp_event_subscriptions WHERE due<=?', t.now());
  const settled = await Promise.allSettled(due.map(row => deliver(t, row)));
  for (const result of settled) if (result.status === 'rejected') console.error('An MCP event delivery remains pending', result.reason);
  await syncEventWatch(t);
}
