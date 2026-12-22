// Wait for the page owner's next write with an MCP task (docs/CONVERSATION_DELIVERY.md, "Wait for
// the owner with an MCP task").
//
// A hosted MCP client that offers the MCP tasks extension (protocol revision 2026-07-28; Claude's
// cloud client is one) calls `wait_for_messages`; Tendriller answers with a task in state `working`,
// and the client polls `tasks/get` until the task is `completed`, which wakes the idle session. No
// routine, no token, no push: each `tasks/get` checks the page log lazily.
//
// Stateless across connections: the task id names the page, its creation time and the page-log
// cursor it waits after, and carries an HMAC (keyed by a host secret) over those and the OAuth grant
// it was made for. Another grant's id, or a changed one, is an unknown task (-32602). The page keeps
// only a bounded memo per task (how far it has read, and the completion once seen) so a repeat
// `tasks/get` answers the same result and a busy log is not read again from the start; losing the
// memo loses nothing but work.
//
// Content-free: completion reads only envelope authors (owner-writes.ts); the result names the page,
// never what the owner wrote. The agent reads that with agent_feed.

import { HttpError, isPlainObject } from './http';
import { sha256Hex } from './ids';
import { base64url } from './accounts/oauth-support';
import { unbase64url } from './mcp-crypto';
import { pageLogId } from './log-service';
import { humanMemberKeyTest, lastEntryCursors, logDomains, scanAuthors } from './owner-writes';
import { WAIT_MESSAGES_TOOL, formatListenText } from '../../contract/agent-listen.mjs';
import type { Env } from './env';
import type { Tendril } from './tendril';

export const WAIT_TOOL = WAIT_MESSAGES_TOOL;
/** The page-side method a `tasks/get` asks (never a tool). */
export const WAIT_CHECK_METHOD = 'wait_for_messages_check';
/** The page-side method a `tasks/cancel` asks (never a tool). */
export const WAIT_CANCEL_METHOD = 'wait_for_messages_cancel';
export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
export const CLIENT_CAPABILITIES_META = 'io.modelcontextprotocol/clientCapabilities';
const WAIT_POLL_MIN_MS = 5_000, WAIT_POLL_MAX_MS = 30_000;
/** When the client should ask again: five seconds at first, and up to thirty once a wait has lasted half an hour. */
export const waitPollMs = (waitedMs: number): number => Math.min(WAIT_POLL_MAX_MS, Math.max(WAIT_POLL_MIN_MS, Math.round(waitedMs / 60_000) * 1_000));

/** What one look at the page answers: whether a person wrote, and the cursor to go on from. */
export interface WaitCheck {
  readonly pageId: string;
  readonly name: string;
  readonly after: string;
  readonly ownerWrote: boolean;
  /** After a person's write: the cursor to wait after next. */
  readonly next?: string;
  /** More entries are waiting to be read: look again at once. */
  readonly behind?: boolean;
}

export const WAIT_TOOL_DESCRIPTION =
  'Wait for the next message or write from a human participant on a connected page (owner, invited collaborators, and live guests on open-write pages; ' +
  'your own replies and other agents’ writes do not count). Works everywhere: returns a long-lived MCP task on clients with MCP tasks (`2026-07-28`), ' +
  'or blocks via live long-poll (default 25s, max 45s) on all other MCP clients and returns new chat messages directly. ' +
  'Pass `page` (an id from list_pages) instead of `applicationId` to wait on any page the linked account owns, connected or not: the result then only says that a person wrote, and the workspace that made the page reads and answers it. ' +
  'Note that `agent_message` already keeps listening by default (`listenAfter: true`), so call this to start listening before speaking, after an idle timeout (keep calling it — do not end your turn), or after a `listenAfter: false` turn.';

/** `tw1`: a connected page. `tw2`: the content-free wait on a page the account owns (mcp-owned-wait.ts). */
const TASK_ID_RE = /^tw[12]\.([a-z2-7]{12})\.([0-9a-z]{1,11})\.([A-Za-z0-9_-]{8,78})\.([A-Za-z0-9_-]{22})$/u;
export const CURSOR_RE = /^[A-Za-z0-9_-]{8,78}$/u;
/** Clients before Claude Code v2.1.332 took task ids of at most 128 characters. */
const TASK_ID_MAX = 128;
const LOG_TAG_BYTES = 6;
/** Sentinel cursor for a brand-new page whose log has not been opened yet (6 zero bytes, base64url). */
const PRE_LOG_CURSOR = 'AAAAAAAA';
const SCAN_MAX = 2_048;
/** Entries a poll reads again before it stores how far it got. */
const MEMO_STEP = 64;
const MEMO_KEY = 'mcp_wait_tasks';
const MEMO_MAX = 128;
/** Claude polls a task for up to 7 days; a memo outlives that a little. */
const MEMO_TTL_MS = 8 * 24 * 3_600_000;
/** How often a repeated answer renews its memo: one row written, not one per poll. */
const MEMO_TOUCH_MS = 6 * 3_600_000;

// ── Client capabilities ──

/** The request's client capabilities offer the MCP tasks extension (protocol revision 2026-07-28). */
export function clientOffersTasks(modern: boolean, meta: unknown): boolean {
  if (!modern || !isPlainObject(meta)) return false;
  const caps = meta[CLIENT_CAPABILITIES_META];
  return isPlainObject(caps) && isPlainObject(caps.extensions) && isPlainObject(caps.extensions[TASKS_EXTENSION]);
}

// ── Task ids (gateway) ──

/** The HMAC key material: a host secret the deployment already keeps. Null: no tasks here. */
function keyMaterial(env: Env): string | null {
  return env.OAUTH_CONFIG_KEY || env.HOST_ATTESTATION_KEY || env.OAUTH_SIGNING_JWK || null;
}

async function mac(env: Env, grant: string, body: string): Promise<string> {
  const material = keyMaterial(env);
  if (!material) throw new HttpError(503, 'wait_key_missing', 'This host has no secret to sign wait tasks with.');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(material), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`tendriller-mcp-wait-task-v1\n${grant}\n${body}`)));
  return base64url(sig.subarray(0, 16));
}

/** The host can sign wait tasks. */
export const waitTasksAvailable = (env: Env): boolean => keyMaterial(env) !== null;

export interface WaitTask { readonly taskId: string; readonly pageId: string; readonly createdAt: number; readonly cursor: string; readonly owned: boolean }

/** A task id for `grant` waiting on `pageId` after `cursor`. */
export async function signWaitTask(env: Env, grant: string, pageId: string, cursor: string, createdAt: number, owned = false): Promise<WaitTask> {
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw new HttpError(400, 'invalid_arguments', 'Invalid task creation timestamp.');
  const body = `${owned ? 'tw2' : 'tw1'}.${pageId}.${createdAt.toString(36)}.${cursor}`;
  const taskId = `${body}.${await mac(env, grant, body)}`;
  if (taskId.length > TASK_ID_MAX || !TASK_ID_RE.test(taskId)) {
    throw new HttpError(409, 'wait_cursor_too_large', 'This page log has too many domains to wait on with an MCP task.');
  }
  return { taskId, pageId, createdAt, cursor, owned };
}

/** The task `taskId` names, when it is well formed and was made for `grant` on this host; else null. */
export async function openWaitTask(env: Env, grant: string, taskId: unknown): Promise<WaitTask | null> {
  if (typeof taskId !== 'string' || taskId.length > TASK_ID_MAX) return null;
  const match = TASK_ID_RE.exec(taskId);
  if (!match || !keyMaterial(env)) return null;
  const body = taskId.slice(0, taskId.lastIndexOf('.'));
  const expected = await mac(env, grant, body);
  if (expected.length !== match[4]!.length) return null;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ match[4]!.charCodeAt(i);
  if (diff !== 0) return null;
  const createdAt = parseInt(match[2]!, 36);
  if (!Number.isSafeInteger(createdAt) || createdAt < 0 || match[2] !== createdAt.toString(36)) return null;
  return { taskId, pageId: match[1]!, createdAt, cursor: match[3]!, owned: taskId.startsWith('tw2.') };
}

/** An unknown task: JSON-RPC -32602, as the tasks extension reads it. */
export const unknownTask = () => new HttpError(400, 'unknown_task', 'Unknown task.', { rpcCode: -32602 });

// ── Cursor (page) ──

// The log service numbers a log's entries in one sequence across its domains, so one number says where
// a wait stands on the whole page. The cursor carries it (with the log it belongs to): the host stores
// nothing for a wait, and a poll reads nothing back to learn where it was.

const logTag = async (logId: string) => (await sha256Hex(`tendriller-wait-log:${logId}`)).slice(0, LOG_TAG_BYTES * 2);
/** An entry's storage key after its domain's prefix (Chronolog `logTimeKey`). */
const entryKey = (seq: number) => String(seq).padStart(15, '0');
const entrySeq = (key: string) => (key === '' ? 0 : Number(key));

function encodeCursor(tag: string, seq: number): string {
  const bytes = Array.from({ length: LOG_TAG_BYTES }, (_, i) => parseInt(tag.slice(i * 2, i * 2 + 2), 16));
  for (let rest = seq; rest > 0; rest = Math.floor(rest / 256)) bytes.push(rest % 256);
  return base64url(Uint8Array.from(bytes));
}

/** The log and position a cursor names, or null when it is none of ours. */
function decodeCursor(cursor: string): { tag: string; seq: number } | null {
  let bytes: Uint8Array;
  try { bytes = unbase64url(cursor); } catch { return null; }
  if (bytes.length < LOG_TAG_BYTES || bytes.length > LOG_TAG_BYTES + 7) return null;
  const tag = [...bytes.subarray(0, LOG_TAG_BYTES)].map(b => b.toString(16).padStart(2, '0')).join('');
  const seq = bytes.subarray(LOG_TAG_BYTES).reduceRight((value, b) => value * 256 + b, 0);
  return Number.isSafeInteger(seq) && encodeCursor(tag, seq) === cursor ? { tag, seq } : null;
}

/** The position of the page's last stored entry (0 before the first). */
const logTip = async (t: Tendril, logId: string, domains: readonly string[]) =>
  Math.max(0, ...(await lastEntryCursors(t, logId, domains)).map(entrySeq));

function pageName(t: Tendril): string {
  return String(t.db.get<string>('name', '') ?? '').replace(/[\u0000-\u001f\u007f"]+/gu, ' ').trim().slice(0, 100);
}

/**
 * The tool's page-side start: the cursor to wait after (`after` when it is this log's, PRE_LOG_CURSOR
 * before the page log exists, else the log's tip), and whether a human member already wrote after it.
 * Past more agent writes than one scan reads, `after` moves on to where the scan stopped (`behind`).
 */
export async function startOwnerWait(t: Tendril, params: Record<string, unknown>, scanMax = SCAN_MAX): Promise<WaitCheck> {
  if (params.after !== undefined && (typeof params.after !== 'string' || !CURSOR_RE.test(params.after))) {
    throw new HttpError(400, 'invalid_arguments', `\`after\` must be a cursor from ${WAIT_TOOL}.`);
  }
  const page = { pageId: t.tid, name: pageName(t) }, logId = pageLogId(t);
  if (logId === null) return { ...page, after: PRE_LOG_CURSOR, ownerWrote: false };
  const domains = await logDomains(t, logId), tag = await logTag(logId);
  const from = params.after === undefined ? null : params.after === PRE_LOG_CURSOR ? { tag, seq: 0 } : decodeCursor(params.after);
  if (params.after !== undefined && from === null) throw new HttpError(400, 'invalid_arguments', '`after` is not a cursor of this page.');
  // Without a cursor, or with one of a replaced log, the wait starts now
  if (from === null || from.tag !== tag) return { ...page, after: encodeCursor(tag, await logTip(t, logId, domains)), ownerWrote: false };
  const excludeKey = typeof params.excludeAuthorHex === 'string' && params.excludeAuthorHex ? params.excludeAuthorHex.toLowerCase() : null;
  const found = await firstHumanWrite(t, logId, domains, from.seq, scanMax, excludeKey);
  return {
    ...page,
    after: encodeCursor(tag, found.wrote ? from.seq : found.seq),
    ownerWrote: found.wrote,
    ...(found.wrote ? { next: encodeCursor(tag, found.tip) } : {}),
    ...(found.behind ? { behind: true } : {}),
  };
}

/** Whether something was stored after `cursor` (by anyone): one read of the log's manifest. */
export async function wroteAfter(t: Tendril, cursor: string): Promise<boolean> {
  const logId = pageLogId(t);
  if (logId === null) return false;
  if (cursor === PRE_LOG_CURSOR) return true;
  const from = decodeCursor(cursor);
  return from === null || from.tag !== await logTag(logId) || await logTip(t, logId, await logDomains(t, logId)) > from.seq;
}

/** Look for a person's write after position `after`, reading about `max` entries by envelope author only. */
async function firstHumanWrite(t: Tendril, logId: string, domains: readonly string[], after: number, max: number, excludeKey: string | null = null) {
  // An idle poll ends here, before the authority registers load
  const tip = await logTip(t, logId, domains);
  if (tip <= after) return { wrote: false, seq: after, tip, behind: false };
  const isHuman = await humanMemberKeyTest(t);
  const matcher = isHuman
    ? (key: string) => (excludeKey ? key.toLowerCase() !== excludeKey : true) && isHuman(key)
    : undefined;
  // Every domain gets at least one entry read, so a scan that stops early has still moved on
  const scan = await scanAuthors(t, logId, domains, domains.map(() => entryKey(after)), Math.max(max, domains.length), matcher);
  // Everything up to `tip` was there to read; past it a write may have landed behind the scan
  const seq = scan.behind.length ? Math.min(tip, ...scan.behind.map(entrySeq)) : tip;
  return { wrote: scan.matched !== null, seq, tip: Math.max(tip, entrySeq(scan.matched?.cursor ?? '')), behind: scan.behind.length > 0 };
}

interface Memo {
  readonly touched: number;
  readonly logId?: string;
  readonly seq: number;
  readonly done: { readonly at: number; readonly next: string; readonly name: string } | null;
  readonly cancelledAt?: number;
}

function saveMemo(t: Tendril, memos: Record<string, Memo>, memoKey: string, next: Memo, now: number) {
  const kept = Object.entries({ ...memos, [memoKey]: next })
    .filter(([, m]) => m.touched > now - MEMO_TTL_MS)
    .sort(([, a], [, b]) => b.touched - a.touched)
    .slice(0, MEMO_MAX);
  t.db.set(MEMO_KEY, Object.fromEntries(kept));
}

/**
 * One `tasks/get` of a wait task, page side: whether an admitted human member has written after the
 * task's cursor. A completion or cancellation is kept (memo) and answered again unchanged.
 */
export async function checkOwnerWait(t: Tendril, params: Record<string, unknown>) {
  const cursor = typeof params.cursor === 'string' && CURSOR_RE.test(params.cursor) ? params.cursor : null;
  const memoKey = typeof params.task === 'string' && /^[0-9a-f]{32}$/u.test(params.task) ? params.task : null;
  if (!cursor || !memoKey) throw new HttpError(400, 'invalid_arguments');
  const now = t.now();
  const memos = t.db.get<Record<string, Memo>>(MEMO_KEY, {});
  const memo = memos[memoKey];
  if (memo?.done) {
    if (now - memo.touched > MEMO_TOUCH_MS) saveMemo(t, memos, memoKey, { ...memo, touched: now }, now);
    return { status: 'completed' as const, pageId: t.tid, ...memo.done };
  }
  if (memo?.cancelledAt !== undefined) {
    if (now - memo.touched > MEMO_TOUCH_MS) saveMemo(t, memos, memoKey, { ...memo, touched: now }, now);
    return { status: 'cancelled' as const, pageId: t.tid, at: memo.cancelledAt };
  }
  const logId = pageLogId(t);
  if (logId === null) {
    if (cursor === PRE_LOG_CURSOR) return { status: 'working' as const, pageId: t.tid, name: pageName(t), behind: false };
    throw new HttpError(409, 'wait_log_replaced', `The page log this task waited on is no longer present. Call ${WAIT_TOOL} again.`);
  }
  const domains = await logDomains(t, logId), tag = await logTag(logId);
  const base = cursor === PRE_LOG_CURSOR ? { tag, seq: 0 } : decodeCursor(cursor);
  if (base === null || base.tag !== tag) {
    throw new HttpError(409, 'wait_log_replaced', `The page log this task waited on was replaced. Call ${WAIT_TOOL} again.`);
  }
  const from = memo?.logId === logId ? Math.max(base.seq, memo.seq) : base.seq;
  const found = await firstHumanWrite(t, logId, domains, from, SCAN_MAX);
  if (found.wrote) {
    const done = { at: now, next: encodeCursor(tag, found.tip), name: pageName(t) };
    saveMemo(t, memos, memoKey, { touched: now, logId, seq: found.seq, done }, now);
    return { status: 'completed' as const, pageId: t.tid, ...done };
  }
  // A few agent writes are read again rather than remembered; a long run of them is not
  if (found.seq - from > MEMO_STEP) {
    saveMemo(t, memos, memoKey, { touched: now, logId, seq: found.seq, done: null }, now);
  }
  return { status: 'working' as const, pageId: t.tid, name: pageName(t), behind: found.behind };
}

/**
 * One `tasks/cancel` of a wait task, page side: persists cancellation in the memo so later
 * `tasks/get` polls stay cancelled, and preserves an already-completed task as terminal.
 */
export async function cancelOwnerWait(t: Tendril, params: Record<string, unknown>) {
  const memoKey = typeof params.task === 'string' && /^[0-9a-f]{32}$/u.test(params.task) ? params.task : null;
  if (!memoKey) throw new HttpError(400, 'invalid_arguments');
  const now = t.now();
  const memos = t.db.get<Record<string, Memo>>(MEMO_KEY, {});
  const memo = memos[memoKey];
  if (memo?.done) return { status: 'completed' as const, pageId: t.tid, ...memo.done };
  if (memo?.cancelledAt !== undefined) return { status: 'cancelled' as const, pageId: t.tid, at: memo.cancelledAt };
  saveMemo(t, memos, memoKey, { touched: now, seq: memo?.seq ?? 0, done: null, cancelledAt: now }, now);
  return { status: 'cancelled' as const, pageId: t.tid, at: now };
}

/** The memo key of a task id (the page never sees the id's MAC). */
export const waitMemoKey = async (taskId: string) => (await sha256Hex(`tendriller-wait-memo:${taskId}`)).slice(0, 32);

// ── Results (gateway) ──

/** The page as a result names it. */
export const pageLabel = (name: string, pageId: string) => (name ? `"${name}" (${pageId})` : pageId);

export function completedText(name: string, pageId: string, applicationId: string, next: string): string {
  return formatListenText({
    status: 'activity',
    pageLabel: pageLabel(name, pageId),
    targetArg: `applicationId: "${applicationId}"`,
    after: next,
    waitTool: WAIT_TOOL,
    replyTool: 'agent_message',
  });
}
