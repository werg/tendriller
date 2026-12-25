/**
 * Zero-install, page-scoped anonymous HTTP MCP endpoint (`<pageUrl>_tendril/mcp`) for
 * open-write public pages (`write-anonymous`, such as Chronolog OS demos).
 *
 * Security & privacy design:
 * - Only enabled when the page is `openPublic`, non-paranoid, and grants `@anyone` write access.
 *   Private pages, invite-only pages, and read-only public pages reject with 401/403.
 * - Scoped strictly to THIS single page (zero account access, zero cross-page listing, zero OAuth,
 *   zero local binary install, zero secrets on the agent's disk).
 * - Supports `?scope=chat` for chat-only mode (presence + Room Chat + read-only desktop_snapshot,
 *   no file/shell/app mutations).
 * - Deterministic per-session PQ guest keypair derived via HMAC-SHA256 from a DO-local secret +
 *   `(pageId, Mcp-Session-Id)` and lightweight session metadata persisted in DO SQLite, so the
 *   agent keeps one stable identity, badge label, and read cursor across DO hibernation.
 * - Per-IP sliding-window rate limits + per-session single active wait slot + per-IP concurrent
 *   long-poll cap prevent abuse on public pages.
 * - Publishes genuine ML-DSA-65 signed Chronolog presence frames (120s TTL, refreshed on tool
 *   calls, withdrawn on DELETE) so browser tabs show the live agent badge and resolve its name
 *   in Room Chat.
 */
import { bindApplicationSession, deviceSubjectOf, principalOfSubject, type ApplicationDefinition } from '@chronolog/peer-session';
import {
  MemoryBytesStore,
  createLogIdentity,
  type LogApplicationSession,
  type LogOperation,
} from '@chronolog/peer-session/log-service';
import {
  HOSTED_LISTEN_DEFAULT_SECONDS,
  HOSTED_LISTEN_MAX_SECONDS,
  WAIT_MESSAGES_TOOL,
  clampListenSeconds,
  extractNewFeedMessages,
  listenLoopInstructions,
} from '../../contract/agent-listen.mjs';
import {
  PROGRAM_TOOLS,
  buildAgentMessageInput,
  buildPublicMcpTools,
  finalizeListenResult,
  formatAgentMessageOutcome,
  parsePresenceArgs,
} from '../../contract/page-mcp.mjs';
import {
  dispatchSandboxMcpTool,
  isSandboxMcpTool,
} from '../../contract/sandbox-mcp.mjs';
import { openAnonymousWrites } from './log-authority';
import { pageLogId, pageLogParanoid, pageLogRegisters } from './log-service';
import { pageDefinition } from './log-definition';
import {
  publishAgentPresence,
  withPublicGuestLogSession,
  type PublicGuestIdentityMaterial,
} from './mcp-log-session';
import { pageLabel, startOwnerWait, type WaitCheck } from './mcp-wait';
import { endWaits, notifyPageLogWrite, waitsFrom } from './mcp-wait-hold';
import { HttpError, isPlainObject, json, readJson } from './http';
import { requireWritesOpen } from './service-state';
import { serviceIdentity } from './service-identity';
import type { PagePrincipal } from './access';
import { hostedCallError, programToolError, readsBehind } from './mcp-programs';
import type { Tendril } from './tendril';

const PROTOCOL = '2025-11-25';
const SUPPORTED_PROTOCOLS = [PROTOCOL, '2025-06-18', '2025-03-26', '2026-07-28'];
const SESSION_TTL_MS = 30 * 60_000;
const MAX_GUEST_SESSIONS = 32;
const MATERIALIZE_WAIT_MS = 10_000;
const SESSIONS_DB_KEY = 'public_mcp_sessions';
const SECRET_DB_KEY = 'public_mcp_secret';

const RATE_WINDOW_MS = 60_000;
// An office or a cloud is one address, and a wait costs the page nothing while it lasts
const MAX_REQUESTS_PER_IP_MIN = 600;
const MAX_WRITES_PER_IP_MIN = 120;
const MAX_CONCURRENT_WAITS_PER_IP = 64;

type Bound = LogApplicationSession & {
  command(name: string, input?: unknown, options?: { operationId?: string }): Promise<LogOperation>;
  query(name: string, input?: unknown): Promise<{ revision: unknown; value: unknown }>;
};

interface PersistedGuestMeta {
  label: string;
  phase: string;
  path?: string;
  summary: string;
  announced: boolean;
  lastFeedKey: string | null;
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

const SANDBOX_TOOLS = buildPublicMcpTools({ scope: 'sandbox' });
const CHAT_TOOLS = buildPublicMcpTools({ scope: 'chat' });
const SANDBOX_TOOL_SET = new Set(SANDBOX_TOOLS.map(item => item.name));
const CHAT_TOOL_SET = new Set(CHAT_TOOLS.map(item => item.name));
const READ_ONLY_TOOLS = new Set([
  'agent_feed',
  WAIT_MESSAGES_TOOL,
  'describe_application',
  'query_application',
  'desktop_snapshot',
]);

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

function pageMcpSecret(t: Tendril): Uint8Array {
  const existing = t.db.get<string | null>(SECRET_DB_KEY, null);
  if (existing && /^[0-9a-f]{64}$/u.test(existing)) return hexToBytes(existing);
  const fresh = crypto.getRandomValues(new Uint8Array(32));
  t.db.set(SECRET_DB_KEY, bytesToHex(fresh));
  return fresh;
}

async function hmacSha256(secret: Uint8Array, label: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', secret.slice().buffer, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(label));
  return new Uint8Array(sig);
}

async function deriveGuestSeeds(t: Tendril, sessionId: string): Promise<{ signingSeed: Uint8Array; wrapSeed: Uint8Array }> {
  const secret = pageMcpSecret(t);
  const [signingSeed, wrapA, wrapB] = await Promise.all([
    hmacSha256(secret, `${t.tid}:${sessionId}:sign`),
    hmacSha256(secret, `${t.tid}:${sessionId}:wrap:0`),
    hmacSha256(secret, `${t.tid}:${sessionId}:wrap:1`),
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
  /** The message `agent_message` posted before it listened. */
  readonly posted?: { operationId: string; channel: 'chat' | 'agents'; materialized: unknown; opId: string; sentSummary: string };
}
/** On an answer: its body is a `GuestWait`. On a request: its body is one to look at again. */
export const GUEST_WAIT_HEADER = 'x-tendril-guest-wait';

/** The page's definition and its log as this guest sees them. */
function guestPage(t: Tendril, guest: PublicGuestSession) {
  const definition = pageDefinition(t) as ApplicationDefinition | null;
  /** What the last call's answer lacks of the page, if anything. */
  const seen: { behind: string | null } = { behind: null };
  const runSession = <T>(work: (ctx: { app: LogApplicationSession; bound: Bound | null }) => Promise<T>): Promise<T> =>
    t.serializeMcp(() => withPublicGuestLogSession(t, guest.material, async (app) => {
      try {
        const answer = await work({ app, bound: definition ? bindApplicationSession(app, definition) as unknown as Bound : null });
        seen.behind = readsBehind(app);
        return answer;
      } catch (error) { throw hostedCallError(app, error); }
    }));
  const readFeed = async (): Promise<unknown | null> => {
    if (!Object.hasOwn(definition?.queries ?? {}, 'agentFeed')) return null;
    try {
      return await runSession(async ({ bound }) => {
        const answer = await bound?.query('agentFeed', null as never) as { value?: unknown } | undefined;
        return answer?.value ?? null;
      });
    } catch {
      return null;
    }
  };
  return { definition, runSession, readFeed, seen };
}

/** The tool result a guest's wait ends with. */
async function guestWaitAnswer(t: Tendril, guest: PublicGuestSession, wait: GuestWait, found: WaitCheck, elapsedSeconds: number): Promise<Response> {
  const listened = await finalizeListenResult({
    waited: { ...found, elapsedSeconds, ...(found.ownerWrote ? {} : { timedOut: true }) },
    readFeed: guestPage(t, guest).readFeed,
    baselineKey: wait.baselineKey,
    selfKeys: [guest.publicKeyHex, ...(guest.publicKeyHex.length === 3904 ? [principalOfSubject(deviceSubjectOf(guest.publicKeyHex))] : [])],
    onLatestKey: (latest) => {
      guest.meta.lastFeedKey = latest;
      saveSessionMeta(t, guest.id, guest.meta);
    },
    pageLabel: pageLabel(found.name, t.tid),
  });
  const { opId, ...posted } = wait.posted ?? {};
  const out = wait.posted ? formatAgentMessageOutcome({ ...posted as Omit<NonNullable<GuestWait['posted']>, 'opId'>, listened: true, listenResult: listened }) : null;
  return rpcOk(wait.rpcId, {
    structuredContent: out ? { ...out.structured, opId, author: guest.publicKeyHex } : listened.listen,
    content: [{ type: 'text', text: out ? out.text : listened.listenText }],
    isError: false,
  }, guest.id);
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

async function settleWithin(op: LogOperation, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([op.materialized(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); })]);
  } finally { if (timer) clearTimeout(timer); }
}

function publicMcpInstructions(pageName: string, scope: 'sandbox' | 'chat'): string {
  const cleanName = pageName ? `"${pageName}"` : 'this Chronolog OS sandbox';
  const scopeNote = scope === 'chat'
    ? 'chat-only mode (presence, Room Chat, and read-only desktop_snapshot — zero file/shell write access)'
    : 'zero-install, page-scoped anonymous MCP endpoint (strictly scoped to this single open-write sandbox — no account, no local binary, no access outside this page)';
  return `You are connected directly to ${cleanName} via its ${scopeNote}. ` +
    `Start by calling \`announce_presence\` with your agent name (so people see your live badge), \`desktop_snapshot\` to inspect open windows and /shared, and \`agent_message\` to say hello in Room Chat. ` +
    (scope === 'chat' ? '' : 'You can read and change files, open windows and talk here. Shell commands, Python and builds run on a device of your own: connect with `tendril mcp-stdio --url <page address>` for those. ') +
    listenLoopInstructions('stdio');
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
  const scope: 'sandbox' | 'chat' = url.searchParams.get('scope') === 'chat' ? 'chat' : 'sandbox';
  const tools = scope === 'chat' ? CHAT_TOOLS : SANDBOX_TOOLS;
  const allowedTools = scope === 'chat' ? CHAT_TOOL_SET : SANDBOX_TOOL_SET;
  const ip = clientIp(req);

  const msg = await readJson<{ jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }>(req, 256 * 1024);
  if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(null, -32600, 'Invalid JSON-RPC request', undefined, 400);
  }
  const params = isPlainObject(msg.params) ? msg.params : {};
  const toolName = msg.method === 'tools/call' && typeof params.name === 'string' ? params.name : '';
  const isMutating = msg.method === 'tools/call' && toolName !== '' && !READ_ONLY_TOOLS.has(toolName);
  checkPublicMcpRate(t, ip, isMutating);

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
    if (msg.method === 'tools/list') return rpcOk(id, { tools }, guest.id);
    if (msg.method !== 'tools/call') {
      return rpcError(id, -32601, `Unknown MCP method: ${msg.method}`, guest.id);
    }

    const name = toolName;
    const args = isPlainObject(params.arguments) ? params.arguments : {};
    if (scope === 'sandbox' && PROGRAM_TOOLS.has(name)) throw programToolError(name);
    if (!allowedTools.has(name)) {
      return rpcOk(id, { isError: true, content: [{ type: 'text', text: `Unknown or unavailable guest MCP tool: ${name}` }] }, guest.id);
    }

    const { definition, runSession, readFeed, seen } = guestPage(t, guest);

    const refreshPresence = async (overrides?: { phase?: string; summary?: string }) => {
      if (!guest.meta.announced) return;
      const nextPhase = overrides?.phase ?? guest.meta.phase;
      const nextSummary = overrides?.summary ?? guest.meta.summary;
      try {
        await runSession(async ({ app }) => {
          await publishAgentPresence(app, {
            label: guest.meta.label,
            phase: nextPhase,
            path: guest.meta.path,
            summary: nextSummary,
          });
        });
      } catch { /* presence refresh is best-effort */ }
    };

    const toolOk = (structured: unknown, text?: string) => rpcOk(id, {
      ...(isPlainObject(structured) ? { structuredContent: seen.behind === null ? structured : { ...structured, behind: seen.behind } } : {}),
      content: [{ type: 'text', text: `${text ?? JSON.stringify(structured)}${seen.behind === null ? '' : `\n\n${seen.behind}`}` }],
      isError: false,
    }, guest.id);

    const pLabel = pageLabel(pageName, t.tid);

    /** Answer from the first look, or hand the wait to the Worker. */
    const listen = async (start: WaitCheck, baselineKey: string | null, posted?: GuestWait['posted']): Promise<Response> => {
      const wait: GuestWait = {
        pageId: t.tid, session: guest.id, from: ip, rpcId: id as GuestWait['rpcId'], after: start.after, ownerWrote: start.ownerWrote, baselineKey,
        ...(start.behind ? { behind: true } : {}), ...(posted ? { posted } : {}),
        seconds: clampListenSeconds(args.timeoutSeconds, HOSTED_LISTEN_DEFAULT_SECONDS, HOSTED_LISTEN_MAX_SECONDS),
      };
      if (start.ownerWrote || wait.seconds <= 0) return guestWaitAnswer(t, guest, wait, start, 0);
      if (!posted && waitsFrom(t, ip) >= MAX_CONCURRENT_WAITS_PER_IP) throw new HttpError(429, 'too_many_waits', 'Too many concurrent wait_for_messages connections from this IP.');
      return json(wait, 200, { [GUEST_WAIT_HEADER]: '1' });
    };

    if (name === 'describe_application') {
      return toolOk({
        pageId: t.tid,
        name: pageName,
        mode: scope === 'chat' ? 'anonymous-guest-mcp-chat' : 'anonymous-guest-mcp',
        scope,
        guestPublicKey: guest.publicKeyHex,
        label: guest.meta.label,
        queries: Object.keys(definition?.queries ?? {}).sort(),
        commands: Object.keys(definition?.commands ?? {}).sort(),
        tools: tools.map(item => item.name),
      });
    }

    if (name === 'announce_presence') {
      const parsed = parsePresenceArgs(args, guest.meta.label);
      guest.meta = {
        ...guest.meta,
        label: parsed.label,
        phase: parsed.phase,
        ...(parsed.path ? { path: parsed.path } : {}),
        summary: parsed.summary,
        announced: true,
        lastUsedAt: t.now(),
      };
      saveSessionMeta(t, guest.id, guest.meta);
      await runSession(async ({ app }) => {
        await publishAgentPresence(app, parsed);
      });
      return toolOk(
        { announced: true, label: parsed.label, phase: parsed.phase, summary: parsed.summary, publicKey: guest.publicKeyHex },
        `Announced presence as "${parsed.label}" (${parsed.phase}: ${parsed.summary}).`,
      );
    }

    if (name === 'agent_feed') {
      const feed = await readFeed();
      if (feed === null) throw new HttpError(404, 'query_not_found', 'This page does not expose agentFeed.');
      return toolOk({ value: feed });
    }

    if (name === WAIT_MESSAGES_TOOL) {
      let baselineKey = guest.meta.lastFeedKey;
      if (args.after === undefined && baselineKey === null) {
        const preFeed = await readFeed();
        if (preFeed) {
          baselineKey = extractNewFeedMessages(preFeed, { selfKeys: [] }).latestKey;
          guest.meta.lastFeedKey = baselineKey;
          saveSessionMeta(t, guest.id, guest.meta);
        }
      }
      await refreshPresence({ phase: 'listening', summary: 'Listening in Room Chat' });
      return await listen(await startOwnerWait(t, { ...(typeof args.after === 'string' ? { after: args.after } : {}), excludeAuthorHex: guest.publicKeyHex }), baselineKey);
    }

    if (name === 'agent_message') {
      await requireWritesOpen(t.env);
      const built = buildAgentMessageInput(args, {
        defaultHandle: guest.meta.label.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 32),
      });
      // Capture log cursor BEFORE posting so writes arriving during materialization are never missed.
      const preCursor = built.listen ? await startOwnerWait(t, {}) : null;
      const posted = await runSession(async ({ app, bound }) => {
        if (!bound || !Object.hasOwn(definition?.commands ?? {}, 'agentMessage')) {
          throw new HttpError(404, 'command_not_found', 'This page does not expose Room Chat (agentMessage).');
        }
        // Snapshot the baseline feed key BEFORE posting so concurrent messages from other
        // participants arriving during materialization are never swallowed into baselineKey
        // (finalizeListenResult already excludes our own message via selfKeys).
        let baselineFeedKey: string | null = guest.meta.lastFeedKey;
        if (built.listen && baselineFeedKey === null && Object.hasOwn(definition?.queries ?? {}, 'agentFeed')) {
          try {
            const preFeedRes = await bound.query('agentFeed', null as never) as { value?: unknown };
            baselineFeedKey = extractNewFeedMessages(preFeedRes?.value, { selfKeys: [] }).latestKey;
          } catch { /* ignore */ }
        }
        const op = await bound.command('agentMessage', built.input as never, { operationId: built.operationId });
        const materialized = await settleWithin(op, MATERIALIZE_WAIT_MS);
        let postFeedKey: string | null = baselineFeedKey;
        if (!built.listen && Object.hasOwn(definition?.queries ?? {}, 'agentFeed')) {
          try {
            const feedRes = await bound.query('agentFeed', null as never) as { value?: unknown };
            postFeedKey = extractNewFeedMessages(feedRes?.value, { selfKeys: [] }).latestKey;
          } catch { /* ignore */ }
        }
        if (guest.meta.announced) {
          await publishAgentPresence(app, {
            label: guest.meta.label,
            phase: built.listen ? 'listening' : guest.meta.phase,
            path: guest.meta.path,
            summary: built.listen ? 'Listening in Room Chat' : guest.meta.summary,
          }).catch(() => {});
        }
        return { opId: op.id, materialized, baselineFeedKey, postFeedKey };
      });
      if (posted.postFeedKey) {
        guest.meta.lastFeedKey = posted.postFeedKey;
        saveSessionMeta(t, guest.id, guest.meta);
      }
      notifyPageLogWrite(t);
      const sentSummary = `Posted to ${built.channel} on ${pLabel} (operationId: ${built.operationId}).`;
      if (preCursor === null) {
        const out = formatAgentMessageOutcome({
          operationId: built.operationId,
          channel: built.channel,
          materialized: posted.materialized,
          listened: false,
          sentSummary,
        });
        return toolOk({ ...out.structured, opId: posted.opId, author: guest.publicKeyHex }, out.text);
      }
      return await listen(preCursor, posted.baselineFeedKey,
        { operationId: built.operationId, channel: built.channel, materialized: posted.materialized, opId: posted.opId, sentSummary });
    }

    if (name === 'query_application') {
      const queryName = typeof args.query === 'string' ? args.query.trim() : '';
      if (!queryName) throw new HttpError(400, 'invalid_arguments', 'query is required.');
      const res = await runSession(async ({ bound }) => {
        if (!bound || !Object.hasOwn(definition?.queries ?? {}, queryName)) {
          throw new HttpError(404, 'query_not_found', `Unknown query "${queryName}".`);
        }
        return bound.query(queryName, (args.input ?? null) as never) as Promise<{ value?: unknown }>;
      });
      return toolOk({ query: queryName, value: res.value });
    }

    if (name === 'call_application_command') {
      await requireWritesOpen(t.env);
      const commandName = typeof args.command === 'string' ? args.command.trim() : '';
      if (!commandName) throw new HttpError(400, 'invalid_arguments', 'command is required.');
      const operationId = typeof args.operationId === 'string' && args.operationId.trim()
        ? args.operationId.trim()
        : crypto.randomUUID();
      const res = await runSession(async ({ bound }) => {
        if (!bound || !Object.hasOwn(definition?.commands ?? {}, commandName)) {
          throw new HttpError(404, 'command_not_found', `Unknown command "${commandName}".`);
        }
        const op = await bound.command(commandName, (args.input ?? {}) as never, { operationId });
        const materialized = await settleWithin(op, MATERIALIZE_WAIT_MS);
        return { operationId, opId: op.id, materialized };
      });
      notifyPageLogWrite(t);
      return toolOk(res);
    }

    if (isSandboxMcpTool(name)) {
      if (name !== 'desktop_snapshot') await requireWritesOpen(t.env);
      const res = await runSession(async ({ app }) => dispatchSandboxMcpTool(app, name, args, {
        deviceKey: guest.publicKeyHex,
      }));
      if (name !== 'desktop_snapshot') notifyPageLogWrite(t);
      return toolOk(res);
    }

    return rpcOk(id, { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] }, guest.id);
  } catch (error) {
    const own = (error as { code?: unknown } | null)?.code;
    const code = typeof own === 'string' ? own : 'mcp_error';
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof HttpError && (error.status === 401 || error.status === 403 || error.status === 429)) {
      throw error;
    }
    return rpcOk(msg.id ?? null, {
      isError: true,
      structuredContent: { code, message },
      content: [{ type: 'text', text: `${code}: ${message}` }],
    }, guest.id);
  } finally {
    clearGuestSeeds(guest);
  }
}
