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
import { pageLogId } from './log-service';
import { humanMemberKeyTest, lastEntryCursor, logDomains, scanAuthors } from './owner-writes';
import {
  HOSTED_LISTEN_DEFAULT_SECONDS,
  HOSTED_LISTEN_MAX_SECONDS,
  WAIT_MESSAGES_TOOL,
  clampListenSeconds,
  formatListenText,
} from '../../contract/agent-listen.mjs';
import type { Env } from './env';
import type { Tendril } from './tendril';

export const WAIT_TOOL = WAIT_MESSAGES_TOOL;
/** The page-side method a `tasks/get` asks (never a tool). */
export const WAIT_CHECK_METHOD = 'wait_for_messages_check';
/** The page-side method a `tasks/cancel` asks (never a tool). */
export const WAIT_CANCEL_METHOD = 'wait_for_messages_cancel';
export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
export const CLIENT_CAPABILITIES_META = 'io.modelcontextprotocol/clientCapabilities';
export const WAIT_POLL_MS = 5_000;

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
const MEMO_KEY = 'mcp_wait_cursors';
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

interface Cursor { readonly tag: string; readonly cursors: string[] }

const logTag = async (logId: string) => (await sha256Hex(`tendriller-wait-log:${logId}`)).slice(0, LOG_TAG_BYTES * 2);

async function encodeCursor(t: Tendril,tag: string, cursors: readonly string[]): Promise<string> {
  const body = JSON.stringify({tag,cursors});
  const digest = await sha256Hex(body);
  await t.env.FILES.put(`t/${t.tid}/wait-cursors/${digest}`,body,{onlyIf:{etagDoesNotMatch:'*'}});
  return digest;
}

async function decodeCursor(t: Tendril, cursor: string, domains: number): Promise<Cursor | null> {
  if (!/^[0-9a-f]{64}$/u.test(cursor)) return null;
  const object = await t.env.FILES.get(`t/${t.tid}/wait-cursors/${cursor}`);
  if (!object) return null;
  const body = await object.text(); if (await sha256Hex(body)!==cursor) return null;
  const value = JSON.parse(body) as Cursor;
  return value.cursors.length === domains ? value : null;
}

function pageName(t: Tendril): string {
  return String(t.db.get<string>('name', '') ?? '').replace(/[\u0000-\u001f\u007f"]+/gu, ' ').trim().slice(0, 100);
}

/**
 * The tool's page-side start: the cursor to wait after (`after` when it is this log's, PRE_LOG_CURSOR
 * before the page log exists, else the log's tip), and whether a human member already wrote after it.
 * Past more agent writes than one scan reads, `after` moves on to where the scan stopped.
 */
export async function startOwnerWait(t: Tendril, params: Record<string, unknown>, scanMax = SCAN_MAX) {
  const logId = pageLogId(t);
  if (logId === null) {
    if (params.after !== undefined && (typeof params.after !== 'string' || !CURSOR_RE.test(params.after))) {
      throw new HttpError(400, 'invalid_arguments', `\`after\` must be a cursor from ${WAIT_TOOL}.`);
    }
    return { pageId: t.tid, name: pageName(t), after: PRE_LOG_CURSOR, ownerWrote: false };
  }
  const domains = await logDomains(t, logId);
  const tag = await logTag(logId);
  let cursor: string | null = null;
  let afterCursors: string[] | null = null;
  if (params.after !== undefined) {
    if (typeof params.after !== 'string' || !CURSOR_RE.test(params.after)) throw new HttpError(400, 'invalid_arguments', `\`after\` must be a cursor from ${WAIT_TOOL}.`);
    if (params.after === PRE_LOG_CURSOR) {
      afterCursors = domains.map(() => '');
      cursor = await encodeCursor(t,tag, afterCursors);
    } else {
      const decoded = await decodeCursor(t,params.after, domains.length);
      if (!decoded) throw new HttpError(400, 'invalid_arguments', '`after` is not a cursor of this page.');
      // A cursor of a replaced log waits from now
      if (decoded.tag === tag) {
        cursor = params.after;
        afterCursors = decoded.cursors;
      }
    }
  }
  if (cursor === null || afterCursors === null) {
    cursor = await encodeCursor(t,tag, await Promise.all(domains.map(d => lastEntryCursor(t, logId, d))));
    return { pageId: t.tid, name: pageName(t), after: cursor, ownerWrote: false };
  }
  const excludeKey = typeof params.excludeAuthorHex === 'string' && params.excludeAuthorHex ? params.excludeAuthorHex.toLowerCase() : null;
  const found = await firstHumanWrite(t, logId, domains, afterCursors, scanMax, excludeKey);
  return {
    pageId: t.tid,
    name: pageName(t),
    // One scan reads a bounded number of entries: the next one goes on where this one stopped
    after: found.truncated ? await encodeCursor(t, tag, found.cursors) : cursor,
    ownerWrote: found.write !== null,
    ...(found.write !== null ? { next: await encodeCursor(t,tag, await Promise.all(domains.map(d => lastEntryCursor(t, logId, d)))) } : {}),
  };
}

// ── Live long-poll waiter inside the page DO (for MCP clients without MCP tasks) ──

const logWriteWaiters = new WeakMap<Tendril, Set<() => void>>();

/** Wake any in-flight `wait_for_messages` long-poll on this page immediately when a log write arrives. */
export function notifyPageLogWrite(t: Tendril): void {
  const set = logWriteWaiters.get(t);
  if (!set || set.size === 0) return;
  for (const wake of [...set]) {
    try { wake(); } catch { /* ignore */ }
  }
}

function waitForLogWriteOrTick(t: Tendril, ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let set = logWriteWaiters.get(t);
    if (!set) {
      set = new Set();
      logWriteWaiters.set(t, set);
    }
    const done = () => {
      clearTimeout(timer);
      set!.delete(done);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    set.add(done);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Snapshot the page's current wait cursor (e.g. immediately after an agent posts a reply). */
export async function currentWaitCursor(t: Tendril): Promise<{ pageId: string; name: string; after: string }> {
  const start = await startOwnerWait(t, {});
  return { pageId: start.pageId, name: start.name, after: start.after };
}

const LONG_POLL_TICK_MS = 1_500;

/**
 * Long-poll inside the page DO until a human/guest writes after `after`, or
 * `timeoutSeconds` elapses (default 25s, max 45s; 0 checks immediately).
 * Must be called OUTSIDE `t.serializeMcp` so concurrent MCP calls are never blocked.
 */
export async function waitForMessagesLongPoll(
  t: Tendril,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ pageId: string; name: string; after: string; ownerWrote: boolean; next?: string; timedOut?: boolean; elapsedSeconds: number }> {
  const startedAt = Date.now();
  const waitSec = clampListenSeconds(params.timeoutSeconds, HOSTED_LISTEN_DEFAULT_SECONDS, HOSTED_LISTEN_MAX_SECONDS);
  const initial = await startOwnerWait(t, params);
  if (initial.ownerWrote || waitSec <= 0) {
    const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);
    return { ...initial, ...(initial.ownerWrote ? {} : { timedOut: true }), elapsedSeconds };
  }

  let cursor = initial.after;
  const deadline = startedAt + waitSec * 1000;
  while (Date.now() < deadline && !signal?.aborted) {
    const remaining = deadline - Date.now();
    await waitForLogWriteOrTick(t, Math.min(LONG_POLL_TICK_MS, Math.max(1, remaining)), signal);
    if (signal?.aborted) break;
    const check = await startOwnerWait(t, {
      after: cursor,
      ...(params.excludeAuthorHex ? { excludeAuthorHex: params.excludeAuthorHex } : {}),
    });
    if (check.ownerWrote) {
      return {
        ...check,
        elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
      };
    }
    cursor = check.after;
  }

  return {
    pageId: initial.pageId,
    name: pageName(t),
    after: cursor,
    ownerWrote: false,
    timedOut: true,
    elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
  };
}

async function firstHumanWrite(t: Tendril, logId: string, domains: readonly string[], after: readonly string[], max: number, excludeKey: string | null = null) {
  // Fast path on idle polls: avoid loading authority registers when no domain has moved past `after`.
  const last = await Promise.all(domains.map(d=>lastEntryCursor(t,logId,d)));
  if (!last.some((c,i)=>c>(after[i]??''))) return {write:null,cursors:[...after],truncated:false};
  const isHuman = await humanMemberKeyTest(t);
  const matcher = isHuman
    ? (key: string) => (excludeKey ? key.toLowerCase() !== excludeKey : true) && isHuman(key)
    : undefined;
  const scan = await scanAuthors(t, logId, domains, after, max, matcher);
  return { write: scan.matched, cursors: scan.cursors, truncated: scan.truncated };
}

interface Memo {
  readonly touched: number;
  readonly logId?: string;
  readonly cursors: string[];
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
    throw new HttpError(409, 'wait_log_replaced', `The page log this task waited on is no longer present. Call ${WAIT_TOOL} again.`);
  }
  const domains = await logDomains(t, logId);
  const tag = await logTag(logId);
  let baseCursors: string[];
  if (cursor === PRE_LOG_CURSOR) {
    baseCursors = domains.map(() => '');
  } else {
    const decoded = await decodeCursor(t,cursor, domains.length);
    if (!decoded || decoded.tag !== tag) {
      throw new HttpError(409, 'wait_log_replaced', `The page log this task waited on was replaced. Call ${WAIT_TOOL} again.`);
    }
    baseCursors = decoded.cursors;
  }
  const from = memo && (!memo.logId || memo.logId === logId) && memo.cursors.length === domains.length ? memo.cursors : baseCursors;
  const found = await firstHumanWrite(t, logId, domains, from, SCAN_MAX);
  if (found.write) {
    const done = { at: now, mark: `${found.write.domain}:${found.write.cursor}`, next: await encodeCursor(t,tag, await Promise.all(domains.map(d => lastEntryCursor(t, logId, d)))), name: pageName(t) };
    saveMemo(t, memos, memoKey, { touched: now, logId, cursors: found.cursors, done }, now);
    return { status: 'completed' as const, pageId: t.tid, ...done };
  }
  if (!memo || memo.logId !== logId || found.cursors.some((p, i) => p !== from[i]) || now - memo.touched > 60_000) {
    saveMemo(t, memos, memoKey, { touched: now, logId, cursors: found.cursors, done: null }, now);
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
  saveMemo(t, memos, memoKey, { touched: now, cursors: memo?.cursors ?? [], done: null, cancelledAt: now }, now);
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
