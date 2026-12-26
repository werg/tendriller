/**
 * Hold a `wait_for_messages` call open without keeping the page's object awake.
 *
 * Cloudflare bills a Durable Object by the clock while a request or timer is running in it, and a
 * Worker only for the CPU it uses. So the Worker holds the wait: it opens a socket to the page, the
 * object hibernates behind it, and a write to the page log sends one word down the socket. The Worker
 * then asks the page once whether a person wrote. A wait costs three short requests however long it
 * lasts, and every answer passes the page's access checks at the moment it is given.
 */
import { HttpError } from './http';
import { holdSignalLease } from './log-service';
import { wroteAfter } from './mcp-wait';
import { GUEST_WAIT_HEADER, type GuestWait } from './mcp-public';
import type { Env } from './env';
import type { Tendril } from './tendril';

// ── The page's side ──

const TAG = 'mcp-wait';
/** Waits one page holds at most. Past it a Worker asks the page every few seconds instead. */
const MAX_WAITS = 4_096;
/** Closes a wait whose session began another one. */
const SUPERSEDED = 4000;
interface WaitSocket { kind: typeof TAG; session: string | null; from: string | null }

/** Marks a request made for a wait: it is not counted towards the owner's daily object requests. */
export const WAIT_HEADER = 'x-tendril-mcp-wait';
const attachment = (ws: WebSocket) => ws.deserializeAttachment() as WaitSocket | null;
export const isWaitSocket = (ws: WebSocket): boolean => attachment(ws)?.kind === TAG;
const openSockets = (t: Tendril) => t.ctx.getWebSockets(TAG).filter(ws => ws.readyState === WebSocket.READY_STATE_OPEN);
export const openWaits = (t: Tendril): number => openSockets(t).length;
/** The waits guests at one address hold on the page. */
export const waitsFrom = (t: Tendril, address: string): number => openSockets(t).filter(ws => attachment(ws)?.from === address).length;

/** Close a session's wait: the session ended, or began another one. */
export function endWaits(t: Tendril, session: string): void {
  for (const ws of openSockets(t)) if (attachment(ws)?.session === session) ws.close(SUPERSEDED, 'Superseded');
}

/** `/mcp-wait` (the Worker alone reaches it, after it authorised the wait): tell me when the page log is written. */
export async function acceptWaitSocket(t: Tendril, req: Request, url: URL): Promise<Response> {
  if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') throw new HttpError(426, 'upgrade_required');
  const session = url.searchParams.get('session'), after = url.searchParams.get('after') ?? '';
  if (session !== null) endWaits(t, session);
  if (openWaits(t) >= MAX_WAITS) throw new HttpError(429, 'too_many_waits');
  const [client, server] = Object.values(new WebSocketPair());
  if (!client || !server) throw new HttpError(500, 'websocket_pair_failed', 'Could not create WebSocket pair');
  t.ctx.acceptWebSocket(server, [TAG]);
  server.serializeAttachment({ kind: TAG, session, from: url.searchParams.get('from') } satisfies WaitSocket);
  // Writers tell the page about a write only while it has listeners. From here on they do, so a write
  // is either announced or already in the log when it is read below
  await holdSignalLease(t);
  if (await wroteAfter(t, after)) server.send('write');
  return new Response(null, { status: 101, webSocket: client });
}

/** The page log was written: wake the waits on it. */
export function notifyPageLogWrite(t: Tendril): void {
  for (const ws of openSockets(t)) { try { ws.send('write'); } catch { /* closing */ } }
}

// ── The Worker's side ──

/** After a write that was no person's, writes this close together are looked at once. */
const SETTLE_MS = 1_000;
/** How often the page is asked while no socket to it can be had. */
const UNANNOUNCED_MS = 5_000;

type Woken = 'write' | 'ended' | 'lost' | 'time';

/** Wait until `ms` pass, `signal` aborts or `subscribe`'s callback is called. */
function until<T>(ms: number, signal: AbortSignal, otherwise: T, subscribe?: (wake: (value: T) => void) => void): Promise<T> {
  return new Promise(resolve => {
    const finish = (value: T) => { clearTimeout(timer); signal.removeEventListener('abort', stop); resolve(value); };
    const stop = () => finish(otherwise);
    const timer = setTimeout(stop, Math.max(0, ms));
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    subscribe?.(finish);
  });
}

async function openWait(env: Env, pageId: string, after: string, who: WaitOwner) {
  const query = new URLSearchParams({ after, ...(who.session ? { session: who.session } : {}), ...(who.from ? { from: who.from } : {}) });
  const response = await env.TENDRIL.get(env.TENDRIL.idFromName(pageId))
    .fetch(`https://tendril.internal/mcp-wait?${query}`, { headers: { Upgrade: 'websocket', [WAIT_HEADER]: '1' } }).catch(() => null);
  const socket = response?.webSocket;
  if (!socket) { await response?.body?.cancel(); return null; }
  let state: Woken | null = null, wake: ((value: Woken) => void) | null = null;
  const note = (value: Woken) => { if (state === null || state === 'write') state = value; wake?.(value); };
  socket.addEventListener('message', () => note('write'));
  socket.addEventListener('close', event => note(event.code === SUPERSEDED ? 'ended' : 'lost'));
  socket.addEventListener('error', () => note('lost'));
  socket.accept();
  return {
    async woken(ms: number, signal: AbortSignal): Promise<Woken> {
      const value = state ?? await until<Woken>(ms, signal, 'time', set => { wake = set; });
      wake = null;
      if (state === 'write') state = null;
      return value;
    },
    close: () => { try { socket.close(1000, 'Done'); } catch { /* closed */ } },
  };
}

/** Whose wait it is, where a session holds one at a time and an address a bounded number. */
export interface WaitOwner { readonly session?: string; readonly from?: string }

/**
 * Wait up to `seconds` for a person's write after `start`. `look` asks the page again from a cursor;
 * it is asked at least once more before the wait ends, `last` telling it that nothing follows.
 */
export async function holdWait<T extends { readonly after: string; readonly ownerWrote: boolean; readonly behind?: boolean }>(
  env: Env, pageId: string, start: T, seconds: number, signal: AbortSignal,
  look: (after: string, last: boolean, elapsedSeconds: number) => Promise<T>, who: WaitOwner = {},
): Promise<{ readonly found: T; readonly elapsedSeconds: number }> {
  const began = Date.now(), ends = began + seconds * 1000;
  const elapsed = () => Math.round((Date.now() - began) / 1000), left = () => ends - Date.now();
  let found = start, last = found.ownerWrote || seconds <= 0;
  let socket: Awaited<ReturnType<typeof openWait>> = null;
  try {
    while (!last && !signal.aborted) {
      if (!found.behind) {
        socket ??= await openWait(env, pageId, found.after, who);
        const woken = socket ? await socket.woken(left(), signal) : await until<Woken>(Math.min(left(), UNANNOUNCED_MS), signal, 'time');
        if (signal.aborted) break;
        if (woken === 'lost') { socket = null; }
        last = woken === 'ended' || left() <= 0;
      }
      found = await look(found.after, last, elapsed());
      if (found.ownerWrote) break;
      if (!last && !found.behind) await until(Math.min(left(), SETTLE_MS), signal, undefined);
    }
  } finally { socket?.close(); }
  return { found, elapsedSeconds: elapsed() };
}

/**
 * Hold a guest's wait (`GuestWait`, mcp-public.ts), which the page's answer asked for, and return the
 * answer it ends with. `forward` sends a request to the page as the guest's own.
 */
export async function holdGuestWait(env: Env, req: Request, answer: Response, forward: (again: Request, headers: Record<string, string>) => Promise<Response>): Promise<Response> {
  if (answer.headers.get(GUEST_WAIT_HEADER) !== '1') return answer;
  const start = await answer.json<GuestWait>();
  const headers = new Headers(req.headers);
  headers.delete('Content-Length');
  let ended: Response | null = null;
  await holdWait<GuestWait>(env, start.pageId, start, start.seconds, req.signal, async (after, last, elapsedSeconds) => {
    const again = new Request(req.url, { method: 'POST', headers, body: JSON.stringify({ wait: { ...start, after }, last, elapsedSeconds }), signal: req.signal });
    const next = await forward(again, { [GUEST_WAIT_HEADER]: '1', [WAIT_HEADER]: '1' });
    if (next.headers.get(GUEST_WAIT_HEADER) === '1') return next.json<GuestWait>();
    ended = next;
    return { ...start, after, ownerWrote: true };
  }, { session: start.session, from: start.from });
  // Only a guest that went away leaves without an answer
  return ended ?? new Response(null, { status: 499 });
}
