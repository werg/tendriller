/**
 * Zero-install, page-scoped anonymous HTTP MCP endpoint (`<pageUrl>_tendril/mcp`) for
 * open-write public pages (`write-anonymous`, such as Chronolog OS demos).
 *
 * Security & privacy design:
 * - Only enabled when the page is `openPublic`, non-paranoid, and grants `@anyone` write access.
 *   Private pages, invite-only pages, and read-only public pages reject with 401/403.
 * - Scoped strictly to THIS single page (zero account access, zero cross-page listing, zero OAuth,
 *   zero local binary install, zero secrets on the agent's disk).
 * - Runs the same commands as the account connector (contract/command-line.ts), on the same operations of the page
 *   (contract/page-operations.ts), as the guest it is: its signature is the visitor's, and the page's log
 *   refuses what a visitor may not do. `?scope=chat` changes nothing but the chat and its own status.
 * - Deterministic per-session PQ guest keypair derived via HMAC-SHA256 from a DO-local secret +
 *   `(pageId, Mcp-Session-Id)` and lightweight session metadata persisted in DO SQLite, so the
 *   agent keeps one stable identity, badge label, and read cursor across DO hibernation.
 * - Per-IP sliding-window rate limits + per-session single active wait slot + per-IP concurrent
 *   long-poll cap prevent abuse on public pages.
 * - Publishes genuine ML-DSA-65 signed Chronolog presence frames (120s TTL, refreshed on tool
 *   calls, withdrawn on DELETE) so browser tabs show the live agent badge and resolve its name
 *   in Room Chat.
 */
import { principalIdOf } from '../../contract/principal.ts';
import {
  MemoryBytesStore,
  createLogIdentity,
  type LogApplicationSession,
} from '@chronolog/peer-session/log-service';
import {
  HOSTED_LISTEN_DEFAULT_SECONDS,
  HOSTED_LISTEN_MAX_SECONDS,
  WAIT_MESSAGES_TOOL,
  clampListenSeconds,
  extractNewFeedMessages,
} from '../../contract/agent-listen.ts';
import { finalizeListenResult, mcpToolSchema, parsePresenceArgs, waitMessagesProperties } from '../../contract/page-mcp.ts';
import { accessOf, runPageOperation, type PageHost } from '../../contract/page-operations.ts';
import { pageTool } from '../../contract/page-tools.ts';
import type { CommandKind } from '../../contract/tendril-commands.ts';
import { bytesToHex, hexToBytes, hmacSha256 } from '../../contract/codec.ts';
import { openAnonymousWrites } from './log-authority';
import { pageLogId, pageLogParanoid, pageLogRegisters } from './log-service';
import {
  publishAgentPresence,
  withPublicGuestLogSession,
  type PublicGuestIdentityMaterial,
} from './mcp-log-session';
import { pageLabel, startOwnerWait, type WaitCheck } from './mcp-wait';
import { endWaits, notifyPageLogWrite, waitsFrom } from './mcp-wait-hold';
import { MAX_LINE, runCommandLine } from '../../contract/command-line.ts';
import { hostedPage } from './mcp-participant';
import { HttpError, isPlainObject, json, readJson } from './http';
import { requireWritesOpen } from './service-state';
import { serviceIdentity } from './service-identity';
import type { PagePrincipal } from './access';
import { refusal, toldOf } from './mcp-errors';
import { hostedCallError, readsBehind } from './mcp-programs';
import type { Tendril } from './tendril';

const PROTOCOL = '2025-11-25';
const SUPPORTED_PROTOCOLS = [PROTOCOL, '2025-06-18', '2025-03-26', '2026-07-28'];
const SESSION_TTL_MS = 30 * 60_000;
const MAX_GUEST_SESSIONS = 32;
const SESSIONS_DB_KEY = 'public_mcp_sessions';
const SECRET_DB_KEY = 'public_mcp_secret';

const RATE_WINDOW_MS = 60_000;
// An office or a cloud is one address, and a wait costs the page nothing while it lasts
const MAX_REQUESTS_PER_IP_MIN = 600;
const MAX_WRITES_PER_IP_MIN = 120;
const MAX_CONCURRENT_WAITS_PER_IP = 64;
/** How long a check of a reducer that a visitor commits may run. */
const GUEST_CODE_MS = 1_000;

interface PersistedGuestMeta {
  label: string;
  phase: string;
  path?: string;
  summary: string;
  announced: boolean;
  /** The newest message it has seen; '' where the chat was empty, and null until it looked. */
  lastFeedKey: string | null;
  /** Where the page was before the last message it sent. */
  sentAt?: string | null;
  lastUsedAt: number;
}

interface PublicGuestSession {
  readonly id: string;
  readonly publicKeyHex: string;
  readonly material: PublicGuestIdentityMaterial;
  meta: PersistedGuestMeta;
}

const storesByPage = new WeakMap<Tendril, Map<string, MemoryBytesStore>>();
const rateByPage = new WeakMap<Tendril, Map<string, { reqs: number[]; writes: number[] }>>();

type Scope = 'sandbox' | 'chat';
const lineTool = (name: CommandKind, description: string) => mcpToolSchema(name, description, {
  command: { type: 'string', minLength: 1, maxLength: MAX_LINE, description: 'tendril commands, one or more, for example `tendril chat read` or `tendril data query notes`.' },
  stdin: { type: 'string', description: 'Text that a - in the command stands for.' },
}, ['command'], name === 'read');
const TOOLS = [
  lineTool('read', 'Look at this page: `tendril page show` says what it holds, `tendril os desktop` what is open on its desktop, `tendril chat read` its chat, and `tendril help` lists the commands. Changes nothing.'),
  lineTool('change', 'Change this page as a visitor: `tendril chat status` shows people that you are here, `tendril chat send` posts, `tendril data run` runs a command of the page. `tendril help` lists the commands.'),
  mcpToolSchema(WAIT_MESSAGES_TOOL, 'Wait until somebody posts on this page or changes it (25 seconds, or up to 45), and get the new messages. Call it again after each message you send, and when it times out, to stay in the conversation.',
    waitMessagesProperties(), [], true),
];
/** What a visitor is not offered: packages of everybody's OS are its administrators', and commands that hold up the page too. */
const WITHHELD: ReadonlySet<string> = new Set(['page_env_read', 'page_env_write', 'desktop_install_app', 'sandbox_take_back_command']);
const guestTool = (name: string, scope: Scope) => {
  const tool = WITHHELD.has(name) ? null : pageTool(name);
  return tool && (scope !== 'chat' || name === 'agent_message' || (accessOf(name, {}) === 'read' && accessOf(name, { preview: false }) === 'read')) ? tool : null;
};

function pageMcpSecret(t: Tendril): Uint8Array {
  const existing = t.db.get<string | null>(SECRET_DB_KEY, null);
  if (existing && /^[0-9a-f]{64}$/u.test(existing)) return hexToBytes(existing);
  const fresh = crypto.getRandomValues(new Uint8Array(32));
  t.db.set(SECRET_DB_KEY, bytesToHex(fresh));
  return fresh;
}

const UTF8 = new TextEncoder();

async function deriveGuestSeeds(t: Tendril, sessionId: string): Promise<{ signingSeed: Uint8Array; wrapSeed: Uint8Array }> {
  const secret = pageMcpSecret(t);
  const [signingSeed, wrapA, wrapB] = await Promise.all([
    hmacSha256(secret, UTF8.encode(`${t.tid}:${sessionId}:sign`)),
    hmacSha256(secret, UTF8.encode(`${t.tid}:${sessionId}:wrap:0`)),
    hmacSha256(secret, UTF8.encode(`${t.tid}:${sessionId}:wrap:1`)),
  ]);
  const wrapSeed = new Uint8Array(64);
  wrapSeed.set(wrapA, 0);
  wrapSeed.set(wrapB, 32);
  return { signingSeed, wrapSeed };
}

function readSessionsMap(t: Tendril, now: number): Record<string, PersistedGuestMeta> {
  const raw = t.db.get<Record<string, PersistedGuestMeta>>(SESSIONS_DB_KEY, {});
  const out: Record<string, PersistedGuestMeta> = {};
  const entries = Object.entries(raw)
    .filter(([, meta]) => meta && typeof meta.lastUsedAt === 'number' && now - meta.lastUsedAt <= SESSION_TTL_MS)
    .sort(([, a], [, b]) => b.lastUsedAt - a.lastUsedAt)
    .slice(0, MAX_GUEST_SESSIONS);
  for (const [k, v] of entries) out[k] = v;
  return out;
}

function saveSessionMeta(t: Tendril, sessionId: string, meta: PersistedGuestMeta): void {
  const now = t.now();
  const sessions = readSessionsMap(t, now);
  sessions[sessionId] = { ...meta, lastUsedAt: now };
  const pruned = Object.entries(sessions)
    .sort(([, a], [, b]) => b.lastUsedAt - a.lastUsedAt)
    .slice(0, MAX_GUEST_SESSIONS);
  t.db.set(SESSIONS_DB_KEY, Object.fromEntries(pruned));
}

function getWarmStore(t: Tendril, sessionId: string): MemoryBytesStore {
  let map = storesByPage.get(t);
  if (!map) {
    map = new Map();
    storesByPage.set(t, map);
  }
  let store = map.get(sessionId);
  if (!store) {
    while (map.size >= MAX_GUEST_SESSIONS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    store = new MemoryBytesStore();
    map.set(sessionId, store);
  }
  return store;
}

async function loadGuestSession(t: Tendril, requestedId: string | null): Promise<PublicGuestSession> {
  const now = t.now();
  const id = requestedId && /^[A-Za-z0-9_-]{8,128}$/u.test(requestedId) ? requestedId : crypto.randomUUID();
  const sessions = readSessionsMap(t, now);
  const existing = sessions[id];
  const { signingSeed, wrapSeed } = await deriveGuestSeeds(t, id);
  const identity = createLogIdentity({ signingSeed: signingSeed.slice(), wrapSeed: wrapSeed.slice() });
  const publicKeyHex = identity.publicKeyHex;
  identity.signingSeed.fill(0);
  identity.wrapSecretKey.fill(0);
  const meta: PersistedGuestMeta = existing
    ? { ...existing, lastUsedAt: now }
    : {
        label: `Guest Agent (${publicKeyHex.slice(0, 4)})`,
        phase: 'listening',
        summary: 'Connected',
        announced: false,
        lastFeedKey: null,
        lastUsedAt: now,
      };
  saveSessionMeta(t, id, meta);
  return {
    id,
    publicKeyHex,
    material: { signingSeed, wrapSeed, store: getWarmStore(t, id) },
    meta,
  };
}

function clearGuestSeeds(guest: PublicGuestSession): void {
  guest.material.signingSeed.fill(0);
  guest.material.wrapSeed.fill(0);
}

async function dropGuestSession(t: Tendril, sessionId: string | null): Promise<void> {
  if (!sessionId || !/^[A-Za-z0-9_-]{8,128}$/u.test(sessionId)) return;
  const now = t.now();
  const sessions = readSessionsMap(t, now);
  const meta = sessions[sessionId];
  endWaits(t, sessionId);
  if (meta?.announced) {
    const { signingSeed, wrapSeed } = await deriveGuestSeeds(t, sessionId);
    const material: PublicGuestIdentityMaterial = { signingSeed, wrapSeed, store: getWarmStore(t, sessionId) };
    try {
      await t.serializeMcp(() => withPublicGuestLogSession(t, material, async (app) => {
        await publishAgentPresence(app, { label: meta.label, phase: 'offline', summary: 'Disconnected' });
      }, { withdrawPresence: true }));
    } catch { /* best-effort presence withdrawal */ }
    finally {
      signingSeed.fill(0);
      wrapSeed.fill(0);
    }
  }
  delete sessions[sessionId];
  t.db.set(SESSIONS_DB_KEY, sessions);
  storesByPage.get(t)?.delete(sessionId);
}

function clientIp(req: Request): string {
  return req.headers.get('CF-Connecting-IP')?.trim() || 'local';
}

function checkPublicMcpRate(t: Tendril, ip: string, isWrite: boolean): void {
  let map = rateByPage.get(t);
  if (!map) {
    map = new Map();
    rateByPage.set(t, map);
  }
  const now = t.now();
  const cutoff = now - RATE_WINDOW_MS;
  let bucket = map.get(ip);
  if (!bucket) {
    if (map.size >= 256) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    bucket = { reqs: [], writes: [] };
    map.set(ip, bucket);
  }
  bucket.reqs = bucket.reqs.filter(ts => ts > cutoff);
  bucket.writes = bucket.writes.filter(ts => ts > cutoff);
  if (bucket.reqs.length >= MAX_REQUESTS_PER_IP_MIN) {
    throw new HttpError(429, 'rate_limited', 'Too many anonymous MCP requests from this IP. Slow down and retry shortly.');
  }
  if (isWrite && bucket.writes.length >= MAX_WRITES_PER_IP_MIN) {
    throw new HttpError(429, 'rate_limited', 'Too many anonymous MCP writes from this IP. Slow down and retry shortly.');
  }
  bucket.reqs.push(now);
  if (isWrite) bucket.writes.push(now);
}

/**
 * A guest's wait, handed to the Worker, which holds it and asks again (`continueGuestWait`). It goes
 * no further: the Worker alone sees an answer with `GUEST_WAIT_HEADER`.
 */
export interface GuestWait {
  readonly pageId: string;
  readonly session: string;
  readonly from: string;
  readonly rpcId: string | number | null;
  readonly after: string;
  readonly ownerWrote: boolean;
  readonly behind?: boolean;
  readonly baselineKey: string | null;
  readonly seconds: number;
}
/** On an answer: its body is a `GuestWait`. On a request: its body is one to look at again. */
export const GUEST_WAIT_HEADER = 'x-tendril-guest-wait';

/** The page as this guest has it. */
function guestPage(t: Tendril, guest: PublicGuestSession) {
  /** What the last call's answer lacks of the page, if anything. */
  const seen: { behind: string | null } = { behind: null };
  const run = <T>(work: (page: PageHost) => Promise<T>): Promise<T> =>
    t.serializeMcp(() => withPublicGuestLogSession(t, guest.material, async app => {
      try {
        const answer = await work(hostedPage(t, app, { key: guest.publicKeyHex, label: guest.meta.label }, 'guest@tendriller.local', GUEST_CODE_MS));
        seen.behind = readsBehind(app);
        return answer;
      } catch (error) { throw hostedCallError(app, error); }
    }));
  const readFeed = (): Promise<unknown> => run(async page => (await runPageOperation(page, 'agent_feed', {}) as { value?: unknown }).value ?? null).catch(() => null);
  return { run, readFeed, seen };
}

/** The tool result a guest's wait ends with. */
async function guestWaitAnswer(t: Tendril, guest: PublicGuestSession, wait: GuestWait, found: WaitCheck, elapsedSeconds: number): Promise<Response> {
  const listened = await finalizeListenResult({
    waited: { ...found, elapsedSeconds, ...(found.ownerWrote ? {} : { timedOut: true }) },
    readFeed: guestPage(t, guest).readFeed,
    baselineKey: wait.baselineKey,
    selfKeys: [guest.publicKeyHex, ...(principalIdOf(guest.publicKeyHex) ? [principalIdOf(guest.publicKeyHex)!] : [])],
    onLatestKey: (latest) => {
      guest.meta.lastFeedKey = latest;
      saveSessionMeta(t, guest.id, guest.meta);
    },
    pageLabel: pageLabel(found.name, t.tid),
  });
  return rpcOk(wait.rpcId, { structuredContent: listened.listen, content: [{ type: 'text', text: listened.listenText }], isError: false }, guest.id);
}

/** The Worker asks again for a wait it holds: the answer, or the wait to go on with. */
async function continueGuestWait(t: Tendril, req: Request): Promise<Response> {
  const { wait, last, elapsedSeconds } = await readJson<{ wait: GuestWait; last: boolean; elapsedSeconds: number }>(req, 1024 * 1024);
  const guest = await loadGuestSession(t, wait.session);
  try {
    const found = await startOwnerWait(t, { after: wait.after, excludeAuthorHex: guest.publicKeyHex });
    if (found.ownerWrote || last) return await guestWaitAnswer(t, guest, wait, found, elapsedSeconds);
    const { behind: _behind, ...rest } = wait;
    return json({ ...rest, after: found.after, ...(found.behind ? { behind: true } : {}) } satisfies GuestWait, 200, { [GUEST_WAIT_HEADER]: '1' });
  } finally {
    clearGuestSeeds(guest);
  }
}

function publicMcpInstructions(pageName: string, scope: Scope): string {
  return `You are a visitor on ${pageName ? `"${pageName}"` : 'this page'}, which anybody may change, without an account. ` +
    'Use the read and change tools with tendril commands; `tendril help` lists them. Start with `tendril chat status --label "<your name>"`, so people see you, `tendril page show` for what the page holds, and `tendril chat send` to say hello. ' +
    (scope === 'chat' ? 'This address changes nothing but the chat. ' : 'A line of shell, Python and builds need a device of your own: connect with `tendril mcp-stdio --url <page address>` for those. ') +
    `After each message you send, call ${WAIT_MESSAGES_TOOL} to hear the answer, and again when it times out.`;
}

function rpcOk(id: unknown, result: unknown, sessionId: string): Response {
  return json({ jsonrpc: '2.0', id, result }, 200, {
    'Cache-Control': 'no-store',
    'Mcp-Session-Id': sessionId,
  });
}

function rpcError(id: unknown, code: number, message: string, sessionId?: string, status = 200): Response {
  return json({ jsonrpc: '2.0', id, error: { code, message } }, status, {
    'Cache-Control': 'no-store',
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
  });
}

/**
 * Handle `/_tendril/mcp` on an open-write public page (`write-anonymous`).
 */
export async function handlePublicPageMcp(
  t: Tendril,
  req: Request,
  principal: PagePrincipal,
): Promise<Response> {
  if (!principal.openPublic) {
    throw new HttpError(403, 'forbidden', 'Page-scoped anonymous MCP is only available on open-write public pages.');
  }
  const regs = await pageLogRegisters(t);
  if (!regs || !openAnonymousWrites(regs) || await pageLogParanoid(t)) {
    throw new HttpError(403, 'public_mcp_disabled', 'Anonymous MCP requires an open-write (`write-anonymous`) non-paranoid page.');
  }

  const reqSessionId = req.headers.get('Mcp-Session-Id');
  if (req.method === 'DELETE') {
    await dropGuestSession(t, reqSessionId);
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  }
  if (req.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST, DELETE', 'Cache-Control': 'no-store' } });
  }

  if (req.headers.get(GUEST_WAIT_HEADER) === '1') return continueGuestWait(t, req);

  const url = new URL(req.url);
  const scope: Scope = url.searchParams.get('scope') === 'chat' ? 'chat' : 'sandbox';
  const ip = clientIp(req);

  const msg = await readJson<{ jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }>(req, 256 * 1024);
  if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(null, -32600, 'Invalid JSON-RPC request', undefined, 400);
  }
  const params = isPlainObject(msg.params) ? msg.params : {};
  const toolName = msg.method === 'tools/call' && typeof params.name === 'string' ? params.name : '';
  checkPublicMcpRate(t, ip, false);

  const guest = await loadGuestSession(t, reqSessionId);
  try {
    if (msg.id === undefined) {
      return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store', 'Mcp-Session-Id': guest.id } });
    }

    const id = msg.id;
    const pageName = String(t.db.get<string>('name', '') ?? '').trim();

    if (msg.method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL;
      return rpcOk(id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'tendriller-page-mcp', version: serviceIdentity(t.env).build.coreRelease },
        instructions: publicMcpInstructions(pageName, scope),
      }, guest.id);
    }
    if (msg.method === 'ping') return rpcOk(id, {}, guest.id);
    if (msg.method === 'tools/list') return rpcOk(id, { tools: TOOLS }, guest.id);
    if (msg.method !== 'tools/call') {
      return rpcError(id, -32601, `Unknown MCP method: ${msg.method}`, guest.id);
    }

    const args = isPlainObject(params.arguments) ? params.arguments : {}, { run, readFeed, seen } = guestPage(t, guest);
    const remember = (changed: Partial<PersistedGuestMeta>): void => { guest.meta = { ...guest.meta, ...changed }; saveSessionMeta(t, guest.id, guest.meta); };
    /** What is in the chat when it first listens or speaks is not news. */
    const heardUntilNow = async (): Promise<void> => {
      if (guest.meta.lastFeedKey !== null) return;
      const feed = await readFeed();
      if (feed) remember({ lastFeedKey: extractNewFeedMessages(feed, { selfKeys: [] }).latestKey ?? '' });
    };
    const showPresence = (changed: { phase: string; summary: string }) => run(page => runPageOperation(page, 'announce_presence', { label: guest.meta.label, path: guest.meta.path, ...changed }));

    if (toolName === WAIT_MESSAGES_TOOL) {
      if (args.after === undefined) await heardUntilNow();
      if (guest.meta.announced) await showPresence({ phase: 'listening', summary: 'Listening in the chat' }).catch(() => {});
      // On from the last message it sent, where it does not say from where
      const after = typeof args.after === 'string' ? args.after : guest.meta.sentAt;
      const start = await startOwnerWait(t, { ...(after ? { after } : {}), excludeAuthorHex: guest.publicKeyHex });
      if (after === guest.meta.sentAt) remember({ sentAt: null });
      const wait: GuestWait = {
        pageId: t.tid, session: guest.id, from: ip, rpcId: id as GuestWait['rpcId'], after: start.after, ownerWrote: start.ownerWrote, baselineKey: guest.meta.lastFeedKey,
        ...(start.behind ? { behind: true } : {}), seconds: clampListenSeconds(args.timeoutSeconds, HOSTED_LISTEN_DEFAULT_SECONDS, HOSTED_LISTEN_MAX_SECONDS),
      };
      if (start.ownerWrote || wait.seconds <= 0) return await guestWaitAnswer(t, guest, wait, start, 0);
      if (waitsFrom(t, ip) >= MAX_CONCURRENT_WAITS_PER_IP) throw new HttpError(429, 'too_many_waits', 'Too many concurrent wait_for_messages connections from this IP.');
      return json(wait, 200, { [GUEST_WAIT_HEADER]: '1' });
    }

    if (toolName !== 'read' && toolName !== 'change') {
      return rpcOk(id, { isError: true, content: [{ type: 'text', text: `There is no tool ${toolName.slice(0, 64)}. This page has read, change and ${WAIT_MESSAGES_TOOL}.` }] }, guest.id);
    }
    if (typeof args.command !== 'string' || args.command.length === 0 || args.command.length > MAX_LINE) throw new HttpError(400, 'invalid_arguments', 'command is a line of tendril commands.');
    const ran = await runCommandLine(toolName, { line: args.command, ...(typeof args.stdin === 'string' ? { stdin: args.stdin } : {}) }, {
      page: null, shell: null,
      schemaOf: name => guestTool(name, scope),
      call: async (name, given) => {
        const writes = accessOf(name, given) === 'write';
        if (scope === 'chat' && writes && name !== 'agent_message') {
          throw new HttpError(403, 'write_not_permitted', 'This address changes nothing but the chat.');
        }
        if (writes) { checkPublicMcpRate(t, ip, true); await requireWritesOpen(t.env); }
        if (name === 'announce_presence') {
          const { label, phase, path, summary } = parsePresenceArgs(given, guest.meta.label);
          remember({ label, phase, summary, ...(path ? { path } : {}), announced: true, lastUsedAt: t.now() });
        }
        // The wait that follows hears what comes from here on, also before it begins
        if (name === 'agent_message') {
          await heardUntilNow();
          remember({ sentAt: (await startOwnerWait(t, {})).after });
        }
        const value = await run(page => runPageOperation(page, name, given)) as object;
        if (writes) notifyPageLogWrite(t);
        return { value: seen.behind === null ? value : { ...value, behind: seen.behind }, text: null };
      },
      refusal,
      fault: error => { const { code, message } = toldOf(error); return `${message} (${code})`; },
    });
    return rpcOk(id, {
      structuredContent: ran, isError: ran.exitCode !== 0 && ran.stdout === '' && ran.stderr !== '',
      content: [{ type: 'text', text: [ran.stdout, ran.stderr, ran.exitCode === 0 ? '' : `exit ${ran.exitCode}\n`].filter(Boolean).join('') || '(no output)\n' }],
    }, guest.id);
  } catch (error) {
    if (error instanceof HttpError && (error.status === 401 || error.status === 403 || error.status === 429)) {
      throw error;
    }
    const { code, message } = toldOf(error);
    return rpcOk(msg.id ?? null, {
      isError: true,
      structuredContent: { code, message },
      content: [{ type: 'text', text: `${code}: ${message}` }],
    }, guest.id);
  } finally {
    clearGuestSeeds(guest);
  }
}
