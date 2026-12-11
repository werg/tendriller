// Wait for the page owner's next write with an MCP task (docs/CONVERSATION_DELIVERY.md, "Wait for
// the owner with an MCP task").
//
// A hosted MCP client that offers the MCP tasks extension (protocol revision 2026-07-28; Claude's
// cloud client is one) calls `wait_for_owner`; Tendriller answers with a task in state `working`,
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
import { humanMemberKeyTest, lastLogPosition, logDomains, scanAuthors } from './owner-writes';
import type { Env } from './env';
import type { Tendril } from './tendril';

export const WAIT_TOOL = 'wait_for_owner';
/** The page-side method a `tasks/get` asks (never a tool). */
export const WAIT_CHECK_METHOD = 'wait_for_owner_check';
/** The page-side method a `tasks/cancel` asks (never a tool). */
export const WAIT_CANCEL_METHOD = 'wait_for_owner_cancel';
export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
export const CLIENT_CAPABILITIES_META = 'io.modelcontextprotocol/clientCapabilities';
export const WAIT_POLL_MS = 5_000;

export const WAIT_TOOL_DESCRIPTION =
  'Wait, without a routine or token, until the page owner or an invited human member next writes on a connected page (chat or any other write; ' +
  'your own replies and other agents’ writes do not count). Works even before the owner first opens a new page. On clients with MCP tasks this ' +
  'returns a task that completes when a human writes, waking this session. Then read the page with agent_feed, answer with agent_message, and ' +
  'call wait_for_owner again with the returned `after` cursor to keep listening. Without MCP tasks it answers at once with the current cursor.';

const TASK_ID_RE = /^tw1\.([a-z2-7]{12})\.([0-9a-z]{1,11})\.([A-Za-z0-9_-]{8,78})\.([A-Za-z0-9_-]{22})$/u;
export const CURSOR_RE = /^[A-Za-z0-9_-]{8,78}$/u;
/** Clients before Claude Code v2.1.332 took task ids of at most 128 characters. */
const TASK_ID_MAX = 128;
const LOG_TAG_BYTES = 6;
/** Sentinel cursor for a brand-new page whose log has not been opened yet (6 zero bytes, base64url). */
const PRE_LOG_CURSOR = 'AAAAAAAA';
const SCAN_MAX = 2_048;
const MEMO_KEY = 'mcp_wait_tasks';
const MEMO_MAX = 128;
/** Claude polls a task for up to 7 days; a memo outlives that a little. */
const MEMO_TTL_MS = 8 * 24 * 3_600_000;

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

export interface WaitTask { readonly taskId: string; readonly pageId: string; readonly createdAt: number; readonly cursor: string }

/** A task id for `grant` waiting on `pageId` after `cursor`. */
export async function signWaitTask(env: Env, grant: string, pageId: string, cursor: string, createdAt: number): Promise<WaitTask> {
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw new HttpError(400, 'invalid_arguments', 'Invalid task creation timestamp.');
  const body = `tw1.${pageId}.${createdAt.toString(36)}.${cursor}`;
  const taskId = `${body}.${await mac(env, grant, body)}`;
  if (taskId.length > TASK_ID_MAX || !TASK_ID_RE.test(taskId)) {
    throw new HttpError(409, 'wait_cursor_too_large', 'This page log has too many domains to wait on with an MCP task.');
  }
  return { taskId, pageId, createdAt, cursor };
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
  return { taskId, pageId: match[1]!, createdAt, cursor: match[3]! };
}

/** An unknown task: JSON-RPC -32602, as the tasks extension reads it. */
export const unknownTask = () => new HttpError(400, 'unknown_task', 'Unknown task.', { rpcCode: -32602 });

// ── Cursor (page) ──

interface Cursor { readonly tag: string; readonly positions: number[] }

const logTag = async (logId: string) => (await sha256Hex(`tendriller-wait-log:${logId}`)).slice(0, LOG_TAG_BYTES * 2);

function encodeCursor(tag: string, positions: readonly number[]): string {
  const bytes: number[] = [];
  for (let i = 0; i < LOG_TAG_BYTES; i++) bytes.push(parseInt(tag.slice(i * 2, i * 2 + 2), 16));
  for (const position of positions) {
    // LEB128 of position + 1 (an empty domain is 0)
    let value = position + 1;
    do { let b = value % 128; value = Math.floor(value / 128); if (value > 0) b |= 128; bytes.push(b); } while (value > 0);
  }
  return base64url(Uint8Array.from(bytes));
}

function decodeCursor(cursor: string, domains: number): Cursor | null {
  let bytes: Uint8Array;
  try { bytes = unbase64url(cursor); } catch { return null; }
  if (bytes.length < LOG_TAG_BYTES) return null;
  const tag = [...bytes.subarray(0, LOG_TAG_BYTES)].map(b => b.toString(16).padStart(2, '0')).join('');
  const positions: number[] = [];
  let i = LOG_TAG_BYTES;
  while (i < bytes.length) {
    let value = 0, scale = 1, b: number;
    do {
      if (i >= bytes.length || scale > 2 ** 49) return null;
      b = bytes[i++]!;
      if (scale > 1 && b === 0) return null;
      value += (b & 127) * scale;
      if (!Number.isSafeInteger(value)) return null;
      scale *= 128;
    } while (b & 128);
    positions.push(value - 1);
  }
  return positions.length === domains ? { tag, positions } : null;
}

function pageName(t: Tendril): string {
  return String(t.db.get<string>('name', '') ?? '').replace(/[\u0000-\u001f\u007f"]+/gu, ' ').trim().slice(0, 100);
}

/**
 * The tool's page-side start: the cursor to wait after (`after` when it is this log's, PRE_LOG_CURSOR
 * before the page log exists, else the log's tip), and whether a human member already wrote after it.
 */
export async function startOwnerWait(t: Tendril, params: Record<string, unknown>) {
  const logId = pageLogId(t);
  if (logId === null) {
    if (params.after !== undefined && (typeof params.after !== 'string' || !CURSOR_RE.test(params.after))) {
      throw new HttpError(400, 'invalid_arguments', '`after` must be a cursor from wait_for_owner.');
    }
    return { pageId: t.tid, name: pageName(t), after: PRE_LOG_CURSOR, ownerWrote: false };
  }
  const domains = await logDomains(t, logId);
  const tag = await logTag(logId);
  let cursor: string | null = null;
  let afterPositions: number[] | null = null;
  if (params.after !== undefined) {
    if (typeof params.after !== 'string' || !CURSOR_RE.test(params.after)) throw new HttpError(400, 'invalid_arguments', '`after` must be a cursor from wait_for_owner.');
    if (params.after === PRE_LOG_CURSOR) {
      afterPositions = domains.map(() => -1);
      cursor = encodeCursor(tag, afterPositions);
    } else {
      const decoded = decodeCursor(params.after, domains.length);
      if (!decoded) throw new HttpError(400, 'invalid_arguments', '`after` is not a cursor of this page.');
      // A cursor of a replaced log waits from now
      if (decoded.tag === tag) {
        cursor = params.after;
        afterPositions = decoded.positions;
      }
    }
  }
  if (cursor === null || afterPositions === null) {
    cursor = encodeCursor(tag, domains.map(d => lastLogPosition(t, logId, d)));
    return { pageId: t.tid, name: pageName(t), after: cursor, ownerWrote: false };
  }
  const found = await firstHumanWrite(t, logId, domains, afterPositions, SCAN_MAX);
  return {
    pageId: t.tid,
    name: pageName(t),
    after: cursor,
    ownerWrote: found.write !== null,
    ...(found.write !== null ? { next: encodeCursor(tag, domains.map(d => lastLogPosition(t, logId, d))) } : {}),
  };
}

async function firstHumanWrite(t: Tendril, logId: string, domains: readonly string[], after: readonly number[], max: number) {
  // Fast path on idle polls: avoid loading authority registers when no domain has moved past `after`.
  const hasNewEntries = domains.some((d, i) => lastLogPosition(t, logId, d) > (after[i] ?? -1));
  if (!hasNewEntries) return { write: null, positions: domains.map((_, i) => after[i] ?? -1), truncated: false };
  const isHuman = await humanMemberKeyTest(t);
  const scan = scanAuthors(t, logId, domains, after, max, isHuman ?? undefined);
  return { write: scan.matched, positions: scan.positions, truncated: scan.truncated };
}

interface Memo {
  readonly touched: number;
  readonly logId?: string;
  readonly positions: number[];
  readonly done: { readonly at: number; readonly mark: string; readonly next: string; readonly name: string } | null;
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
    if (now - memo.touched > 60_000) saveMemo(t, memos, memoKey, { ...memo, touched: now }, now);
    return { status: 'completed' as const, pageId: t.tid, ...memo.done };
  }
  if (memo?.cancelledAt !== undefined) {
    if (now - memo.touched > 60_000) saveMemo(t, memos, memoKey, { ...memo, touched: now }, now);
    return { status: 'cancelled' as const, pageId: t.tid, at: memo.cancelledAt };
  }
  const logId = pageLogId(t);
  if (logId === null) {
    if (cursor === PRE_LOG_CURSOR) return { status: 'working' as const, pageId: t.tid, name: pageName(t), behind: false };
    throw new HttpError(409, 'wait_log_replaced', 'The page log this task waited on is no longer present. Call wait_for_owner again.');
  }
  const domains = await logDomains(t, logId);
  const tag = await logTag(logId);
  let basePositions: number[];
  if (cursor === PRE_LOG_CURSOR) {
    basePositions = domains.map(() => -1);
  } else {
    const decoded = decodeCursor(cursor, domains.length);
    if (!decoded || decoded.tag !== tag) {
      throw new HttpError(409, 'wait_log_replaced', 'The page log this task waited on was replaced. Call wait_for_owner again.');
    }
    basePositions = decoded.positions;
  }
  const from = memo && (!memo.logId || memo.logId === logId) && memo.positions.length === domains.length ? memo.positions : basePositions;
  const found = await firstHumanWrite(t, logId, domains, from, SCAN_MAX);
  if (found.write) {
    const done = { at: now, mark: `${found.write.domain}:${found.write.position}`, next: encodeCursor(tag, domains.map(d => lastLogPosition(t, logId, d))), name: pageName(t) };
    saveMemo(t, memos, memoKey, { touched: now, logId, positions: found.positions, done }, now);
    return { status: 'completed' as const, pageId: t.tid, ...done };
  }
  if (!memo || memo.logId !== logId || found.positions.some((p, i) => p !== from[i]) || now - memo.touched > 60_000) {
    saveMemo(t, memos, memoKey, { touched: now, logId, positions: found.positions, done: null }, now);
  }
  return { status: 'working' as const, pageId: t.tid, name: pageName(t), behind: found.truncated };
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
  saveMemo(t, memos, memoKey, { touched: now, positions: memo?.positions ?? [], done: null, cancelledAt: now }, now);
  return { status: 'cancelled' as const, pageId: t.tid, at: now };
}

/** The memo key of a task id (the page never sees the id's MAC). */
export const waitMemoKey = async (taskId: string) => (await sha256Hex(`tendriller-wait-memo:${taskId}`)).slice(0, 32);

// ── Results (gateway) ──

/** The page as a result names it. */
export const pageLabel = (name: string, pageId: string) => (name ? `"${name}" (${pageId})` : pageId);

export function completedText(name: string, pageId: string, applicationId: string, next: string): string {
  return `The page owner or a human member wrote on page ${pageLabel(name, pageId)} (applicationId: "${applicationId}"). Read it with agent_feed, answer with agent_message, ` +
    `then call ${WAIT_TOOL} again with applicationId: "${applicationId}", after: "${next}" to keep listening.`;
}
