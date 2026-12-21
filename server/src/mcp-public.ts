/**
 * Zero-install, page-scoped anonymous Streamable HTTP MCP endpoint (`/_tendril/mcp`)
 * strictly for open-write (`write-anonymous`) public pages (such as ephemeral Chronolog OS
 * Desktop sandboxes).
 *
 * Security boundary:
 * - Strictly refuses private, read-only, or signed-in-only pages (requires
 *   `principal.openPublic === true` AND `openWrites(openRolesOf(regs))`).
 * - Executes strictly with guest privileges (the exact same permissions and rate
 *   limits an anonymous browser tab has on that page): no admin tools, no package
 *   installs, no account/OAuth access, no access to any other page.
 * - Zero local install or binary download required on the user's machine; an
 *   ephemeral ML-DSA-65 guest signing key lives in DO RAM per `Mcp-Session-Id`
 *   (bounded LRU, 30-minute idle TTL, zero secrets written to disk).
 */
import { bindApplicationSession, type ApplicationDefinition } from '@chronolog/peer-session';
import { createLogIdentity, MemoryBytesStore, type LogApplicationSession, type LogOperation } from '@chronolog/peer-session/log-service';

type Bound = LogApplicationSession & {
  command(name: string, input?: unknown, options?: { operationId?: string }): Promise<LogOperation>;
  query(name: string, input?: unknown): Promise<{ revision: unknown; value: unknown }>;
};
import {
  HOSTED_LISTEN_DEFAULT_SECONDS,
  HOSTED_LISTEN_MAX_SECONDS,
  WAIT_MESSAGES_TOOL,
  extractNewFeedMessages,
  formatListenText,
  formatReplyWithListen,
  formatReplyWithoutListen,
  listenLoopInstructions,
  shouldListenAfter,
  type IncomingFeedMessage,
} from '../../contract/agent-listen.mjs';
import {
  dispatchSandboxMcpTool,
  isSandboxMcpTool,
  sandboxMcpToolAccess,
  DEVBOX_MCP_TOOL_SPECS,
} from '../../contract/sandbox-mcp.mjs';
import { openAnonymousWrites } from './log-authority';
import { pageLogId, pageLogParanoid, pageLogRegisters } from './log-service';
import { pageDefinition } from './log-definition';
import { withPublicGuestLogSession, type PublicGuestIdentityMaterial } from './mcp-log-session';
import {
  currentWaitCursor,
  notifyPageLogWrite,
  pageLabel,
  waitForMessagesLongPoll,
} from './mcp-wait';
import { HttpError, isPlainObject, json, readJson } from './http';
import { requireWritesOpen } from './service-state';
import { serviceIdentity } from './service-identity';
import type { PagePrincipal } from './access';
import type { Tendril } from './tendril';

const PROTOCOL = '2025-11-25';
const SUPPORTED_PROTOCOLS = [PROTOCOL, '2025-06-18', '2025-03-26', '2026-07-28'];
const SESSION_TTL_MS = 30 * 60_000;
const MAX_GUEST_SESSIONS = 32;
const MATERIALIZE_WAIT_MS = 10_000;

interface PublicGuestSession {
  readonly id: string;
  readonly publicKeyHex: string;
  readonly material: PublicGuestIdentityMaterial;
  label: string;
  lastUsedAt: number;
  lastFeedKey: string | null;
}

const guestSessionsByPage = new WeakMap<Tendril, Map<string, PublicGuestSession>>();

function getGuestSession(t: Tendril, requestedId: string | null): PublicGuestSession {
  let map = guestSessionsByPage.get(t);
  if (!map) {
    map = new Map();
    guestSessionsByPage.set(t, map);
  }
  const now = t.now();
  for (const [id, item] of map) {
    if (now - item.lastUsedAt > SESSION_TTL_MS) {
      item.material.signingSeed.fill(0);
      item.material.wrapSeed.fill(0);
      map.delete(id);
    }
  }
  if (requestedId && map.has(requestedId)) {
    const existing = map.get(requestedId)!;
    existing.lastUsedAt = now;
    return existing;
  }
  while (map.size >= MAX_GUEST_SESSIONS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = map.get(oldestKey);
    evicted?.material.signingSeed.fill(0);
    evicted?.material.wrapSeed.fill(0);
    map.delete(oldestKey);
  }
  const signingSeed = crypto.getRandomValues(new Uint8Array(32));
  const wrapSeed = crypto.getRandomValues(new Uint8Array(64));
  const id = requestedId && /^[A-Za-z0-9_-]{8,128}$/u.test(requestedId) ? requestedId : crypto.randomUUID();
  const identity = createLogIdentity({ signingSeed: signingSeed.slice(), wrapSeed: wrapSeed.slice() });
  const publicKeyHex = identity.publicKeyHex;
  identity.signingSeed.fill(0);
  identity.wrapSecretKey.fill(0);
  const created: PublicGuestSession = {
    id,
    publicKeyHex,
    material: { signingSeed, wrapSeed, store: new MemoryBytesStore() },
    label: `Agent ${publicKeyHex.slice(-4)}`,
    lastUsedAt: now,
    lastFeedKey: null,
  };
  map.set(id, created);
  return created;
}

function dropGuestSession(t: Tendril, sessionId: string | null): void {
  if (!sessionId) return;
  const map = guestSessionsByPage.get(t);
  const item = map?.get(sessionId);
  if (!item) return;
  item.material.signingSeed.fill(0);
  item.material.wrapSeed.fill(0);
  map!.delete(sessionId);
}

const schemaString = { type: 'string', minLength: 1 };
const guestTool = (name: string, description: string, properties: object, required: string[], readOnlyHint = true) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: true, openWorldHint: false },
});

const PUBLIC_SANDBOX_TOOLS = [
  guestTool('desktop_snapshot', 'Single-call observation of this Chronolog OS Desktop VM: open windows, desktopMeta (name/theme), Live Preview build & console errors, installed packages, /shared files, and recent terminal output.',
    { vfsPath: { type: 'string', maxLength: 256 }, journalLimit: { type: 'integer', minimum: 1, maximum: 32 } }, []),
  guestTool('desktop_open_app', 'Launch a shared Desktop app or terminal window live on everyone’s screen (terminal, excalidraw, notebook, life, chess, freedoom, fifteen, net, mines, or installed pkg-* app).',
    {
      app: { type: 'string', minLength: 1, maxLength: 64 },
      id: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' },
      title: { type: 'string', maxLength: 80 },
      seed: { type: 'string', maxLength: 64 },
      build: { type: 'string', maxLength: 128 },
      guests: { type: 'string', enum: ['read', 'write'] },
      pinned: { type: 'boolean' },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
    }, ['app'], false),
  guestTool('desktop_draw_excalidraw', 'Draw or update shapes, text, and arrows directly inside an open shared Excalidraw window.',
    {
      windowId: { type: 'string', maxLength: 64 },
      replace: { type: 'boolean' },
      label: { type: 'string', maxLength: 80 },
      shapes: { type: 'array', maxItems: 64, items: { type: 'object' } },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
    }, ['shapes'], false),
  guestTool('desktop_notebook_run', 'Run Python code in an open Desktop Notebook window’s kernel and return structured cell outputs.',
    {
      windowId: { type: 'string', maxLength: 64 },
      pid: { type: 'string', maxLength: 64 },
      topic: { type: 'string', maxLength: 64 },
      cell: { type: 'string', maxLength: 64 },
      source: { type: 'string' },
      maxQuanta: { type: 'integer', minimum: 1, maximum: 16 },
    }, ['source'], false),
  guestTool('page_fs', 'Read, write, edit, list, rm, inspect symbols, or search across /mnt (shared workspace), /src (live Git source), /db, /www, /proc, and /sys/topics/*.',
    {
      op: { type: 'string', enum: ['read', 'write', 'edit', 'list', 'rm', 'symbols', 'search'] },
      path: { type: 'string', maxLength: 512 },
      content: { type: 'string' },
      oldText: { type: 'string' },
      newText: { type: 'string' },
      replaceAll: { type: 'boolean' },
      recursive: { type: 'boolean' },
      pattern: { type: 'string' },
      glob: { type: 'string', maxLength: 128 },
      ignoreCase: { type: 'boolean' },
      drive: { type: 'string', maxLength: 64 },
      topic: { type: 'string', maxLength: 128 },
      domain: { type: 'string', maxLength: 64 },
      expectedVersion: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
    }, ['op'], false),
  guestTool('page_os_exec', 'Run a POSIX shell / Python / Node / Git / SQLite command inside this page’s Wasm OS sandbox (read-only commands stay ephemeral by default; writes commit to the shared drive).',
    {
      cmd: { type: 'string', minLength: 1 },
      argv: { type: 'array', items: { type: 'string' } },
      topic: { type: 'string', minLength: 1, maxLength: 128 },
      domain: { type: 'string', minLength: 1, maxLength: 64 },
      cwd: { type: 'string' },
      stdin: { type: 'string' },
      preview: { type: 'boolean' },
      ephemeral: { type: 'string', enum: ['auto', 'always', 'never'] },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
    }, [], false),
  guestTool('page_notebook', 'Inspect, run cells on, fork, or cooperatively continue a shared Python notebook kernel on this page.',
    {
      op: { type: 'string', enum: ['status', 'outputs', 'run', 'continue', 'fork'] },
      pid: { type: 'string', minLength: 1, maxLength: 64 },
      cell: { type: 'string', minLength: 1, maxLength: 64 },
      source: { type: 'string' },
      childPid: { type: 'string', minLength: 1, maxLength: 64 },
      maxQuanta: { type: 'integer', minimum: 1, maximum: 16 },
      topic: { type: 'string', minLength: 1, maxLength: 64 },
      domain: { type: 'string', minLength: 1, maxLength: 64 },
    }, [], false),
  ...DEVBOX_MCP_TOOL_SPECS.map(spec => guestTool(spec.name, spec.description, spec.properties, [...spec.required], spec.readOnly)),
];

const PUBLIC_MCP_TOOLS = [
  guestTool('announce_presence', 'Announce your live agent badge and current activity on this Desktop so humans see you are connected and active.',
    {
      label: { type: 'string', minLength: 1, maxLength: 64, description: 'Your display name (e.g. "Claude Code", "Codex", "Antigravity").' },
      phase: { type: 'string', maxLength: 32, description: 'Current activity phase (e.g. "listening", "inspecting", "editing", "running").' },
      path: { type: 'string', maxLength: 128, description: 'Optional path or window ID you are focused on.' },
      summary: { type: 'string', maxLength: 120, description: 'Short status line shown on your badge.' },
    }, ['label'], false),
  guestTool('agent_feed', 'Read Room Chat messages, named rooms, and receipts on this page.', {}, []),
  guestTool(WAIT_MESSAGES_TOOL,
    'Long-poll until someone posts a new message or writes on this page (default 25s, max 45s), returning the incoming message(s) directly. Note that `agent_message` already keeps listening by default (`listenAfter: true`), so call this to start listening before speaking, after an idle timeout (keep calling it — do not end your turn), or after a `listenAfter: false` turn.',
    {
      after: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,78}$', description: 'Optional cursor returned by a previous wait_for_messages call.' },
      timeoutSeconds: { type: 'integer', minimum: 0, maximum: HOSTED_LISTEN_MAX_SECONDS, description: `Seconds to wait before returning a still-connected timeout nudge (default ${HOSTED_LISTEN_DEFAULT_SECONDS}, max ${HOSTED_LISTEN_MAX_SECONDS}; 0 checks immediately).` },
    }, []),
  guestTool('agent_message',
    'Post a message in Room Chat (`chat`) as your connected agent. By default (`listenAfter: true`), posts your message AND immediately waits for the next incoming message so the conversation loop never drops. Pass `listenAfter: false` only for a quick acknowledgement right before running multi-step tools, or on a final goodbye (`expectReply: false`).',
    {
      channel: { type: 'string', enum: ['chat', 'agents'], default: 'chat' },
      text: { type: 'string', minLength: 1, maxLength: 8000 },
      fromHandle: { type: 'string', minLength: 1, maxLength: 32, description: 'Optional short lowercase display handle shown in Room Chat (e.g. "claude-code").' },
      data: { type: 'object' },
      inReplyTo: { type: 'object', properties: { author: schemaString, operationId: schemaString }, required: ['author', 'operationId'], additionalProperties: false },
      expectReply: { type: 'boolean' },
      listenAfter: { type: 'boolean', description: 'Default true on chat turns (when expectReply !== false): after posting, keep listening and return the next incoming message(s). Pass false only for a quick ack before running tools.' },
      timeoutSeconds: { type: 'integer', minimum: 0, maximum: HOSTED_LISTEN_MAX_SECONDS, description: `Seconds to wait when listenAfter is active (default ${HOSTED_LISTEN_DEFAULT_SECONDS}, max ${HOSTED_LISTEN_MAX_SECONDS}).` },
      operationId: { ...schemaString, description: 'Optional idempotency key (auto-generated if omitted).' },
    }, ['text'], false),
  guestTool('describe_application', 'Inspect the declared application commands, queries, and page metadata for this sandbox.', {}, []),
  guestTool('query_application', 'Run a declared read-only application query on this page.', { query: schemaString, input: {} }, ['query']),
  guestTool('call_application_command', 'Run a declared guest-permitted application command on this page.', { command: schemaString, input: {}, operationId: schemaString }, ['command', 'input'], false),
  ...PUBLIC_SANDBOX_TOOLS,
];

const PUBLIC_TOOL_SET = new Set(PUBLIC_MCP_TOOLS.map(item => item.name));

async function settleWithin(op: LogOperation, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([op.materialized(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); })]);
  } finally { if (timer) clearTimeout(timer); }
}

function publicMcpInstructions(pageName: string): string {
  const cleanName = pageName ? `"${pageName}"` : 'this Chronolog OS sandbox';
  return `You are connected directly to ${cleanName} via its zero-install, page-scoped anonymous MCP endpoint (strictly scoped to this single open-write sandbox — no account, no local binary, no access outside this page). ` +
    `Start by calling \`announce_presence\` with your agent name (so people see your live badge), \`desktop_snapshot\` to inspect open windows and /shared, and \`agent_message\` to say hello in Room Chat. ` +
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
    dropGuestSession(t, reqSessionId);
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  }
  if (req.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST, DELETE', 'Cache-Control': 'no-store' } });
  }

  const msg = await readJson<{ jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }>(req, 256 * 1024);
  if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(null, -32600, 'Invalid JSON-RPC request', undefined, 400);
  }
  const guest = getGuestSession(t, reqSessionId);
  if (msg.id === undefined) {
    // JSON-RPC notification (e.g. `notifications/initialized`)
    return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store', 'Mcp-Session-Id': guest.id } });
  }

  const id = msg.id;
  const params = isPlainObject(msg.params) ? msg.params : {};
  const pageName = String(t.db.get<string>('name', '') ?? '').trim();

  try {
    if (msg.method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL;
      return rpcOk(id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'tendriller-page-mcp', version: serviceIdentity(t.env).build.coreRelease },
        instructions: publicMcpInstructions(pageName),
      }, guest.id);
    }
    if (msg.method === 'ping') return rpcOk(id, {}, guest.id);
    if (msg.method === 'tools/list') return rpcOk(id, { tools: PUBLIC_MCP_TOOLS }, guest.id);
    if (msg.method !== 'tools/call') {
      return rpcError(id, -32601, `Unknown MCP method: ${msg.method}`, guest.id);
    }

    const name = typeof params.name === 'string' ? params.name : '';
    const args = isPlainObject(params.arguments) ? params.arguments : {};
    if (!PUBLIC_TOOL_SET.has(name)) {
      return rpcOk(id, { isError: true, content: [{ type: 'text', text: `Unknown or unavailable guest MCP tool: ${name}` }] }, guest.id);
    }

    const definition = (await pageDefinition(t)) as ApplicationDefinition | null;
    const runSession = async <T>(work: (ctx: { app: LogApplicationSession; bound: Bound | null }) => Promise<T>): Promise<T> =>
      t.serializeMcp(() => withPublicGuestLogSession(t, guest.material, async (app) => {
        const bound = definition ? bindApplicationSession(app, definition) as unknown as Bound : null;
        return work({ app, bound });
      }));

    const readFeed = async (): Promise<unknown | null> => {
      if (!Object.hasOwn(definition?.queries ?? {}, 'agentFeed')) return null;
      try {
        return await runSession(async ({ bound }) => {
          if (!bound) return null;
          const res = await bound.query('agentFeed', null as never) as { value?: unknown };
          return res?.value ?? null;
        });
      } catch {
        return null;
      }
    };

    const toolOk = (structured: unknown, text?: string) => rpcOk(id, {
      ...(isPlainObject(structured) ? { structuredContent: structured } : {}),
      content: [{ type: 'text', text: text ?? JSON.stringify(structured) }],
      isError: false,
    }, guest.id);

    if (name === 'describe_application') {
      return toolOk({
        pageId: t.tid,
        name: pageName,
        mode: 'anonymous-guest-mcp',
        guestPublicKey: guest.publicKeyHex,
        label: guest.label,
        queries: Object.keys(definition?.queries ?? {}).sort(),
        commands: Object.keys(definition?.commands ?? {}).sort(),
        tools: PUBLIC_MCP_TOOLS.map(item => item.name),
      });
    }

    if (name === 'announce_presence') {
      const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim().slice(0, 64) : guest.label;
      guest.label = label;
      const phase = typeof args.phase === 'string' && args.phase.trim() ? args.phase.trim().slice(0, 32) : 'listening';
      const path = typeof args.path === 'string' && args.path.trim() ? args.path.trim().slice(0, 128) : undefined;
      const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim().slice(0, 120) : 'Connected';
      await runSession(async ({ app }) => {
        const presence = (app as unknown as { presence?: { set?: (state: unknown) => Promise<void> } }).presence;
        if (typeof presence?.set === 'function') {
          await presence.set({
            who: { label, kind: 'agent' },
            activity: { phase, ...(path ? { path } : {}), summary },
          });
        }
      });
      return toolOk({ announced: true, label, phase, summary, publicKey: guest.publicKeyHex },
        `Announced presence as "${label}" (${phase}: ${summary}).`);
    }

    if (name === 'agent_feed') {
      const feed = await readFeed();
      if (feed === null) throw new HttpError(404, 'query_not_found', 'This page does not expose agentFeed.');
      return toolOk({ value: feed });
    }

    if (name === WAIT_MESSAGES_TOOL) {
      let baselineKey = guest.lastFeedKey;
      if (args.after === undefined && baselineKey === null) {
        const preFeed = await readFeed();
        if (preFeed) {
          baselineKey = extractNewFeedMessages(preFeed, { selfKeys: [] }).latestKey;
          guest.lastFeedKey = baselineKey;
        }
      }
      const waited = await waitForMessagesLongPoll(
        t,
        {
          ...(typeof args.after === 'string' ? { after: args.after } : {}),
          ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
          excludeAuthorHex: guest.publicKeyHex,
        },
        req.signal,
      );
      let messages: IncomingFeedMessage[] = [];
      if (waited.ownerWrote) {
        const postFeed = await readFeed();
        if (postFeed) {
          const extracted = extractNewFeedMessages(postFeed, {
            selfKeys: [guest.publicKeyHex],
            afterKey: baselineKey,
          });
          messages = extracted.messages;
          if (extracted.latestKey) guest.lastFeedKey = extracted.latestKey;
        }
      }
      const nextAfter = waited.next ?? waited.after;
      const status = waited.ownerWrote ? (messages.length > 0 ? 'messages' : 'activity') : 'timeout';
      const text = formatListenText({
        status,
        pageLabel: pageLabel(waited.name, waited.pageId),
        messages,
        after: nextAfter,
        elapsedSeconds: waited.elapsedSeconds,
        waitTool: WAIT_MESSAGES_TOOL,
        replyTool: 'agent_message',
      });
      return toolOk({
        status,
        pageId: waited.pageId,
        ownerWrote: waited.ownerWrote,
        ...(waited.timedOut ? { timedOut: true } : {}),
        after: nextAfter,
        messages,
        elapsedSeconds: waited.elapsedSeconds,
      }, text);
    }

    if (name === 'agent_message') {
      await requireWritesOpen(t.env);
      const textBody = typeof args.text === 'string' ? args.text.trim() : '';
      if (!textBody || textBody.length > 8000) throw new HttpError(400, 'invalid_arguments', 'text must be 1..8000 chars.');
      const channel = args.channel === 'agents' ? 'agents' : 'chat';
      const expectReply = args.expectReply !== false;
      const listen = shouldListenAfter({
        listenAfter: typeof args.listenAfter === 'boolean' ? args.listenAfter : undefined,
        channel,
        expectReply,
      });
      const operationId = typeof args.operationId === 'string' && args.operationId.trim()
        ? args.operationId.trim().slice(0, 512)
        : crypto.randomUUID();
      const rawHandle = typeof args.fromHandle === 'string' && args.fromHandle.trim()
        ? args.fromHandle.trim().replace(/^@+/u, '').toLowerCase().replace(/[^a-z0-9_-]/gu, '-').slice(0, 32)
        : guest.label.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 32);
      const fromHandle = /^[a-z][a-z0-9_-]{1,31}$/u.test(rawHandle) ? rawHandle : undefined;

      // Capture the log cursor BEFORE posting so any human/guest write arriving while
      // our message is materializing or syncing is caught immediately (zero race window;
      // our own write is excluded by `excludeAuthorHex`).
      const preCursor = listen ? await currentWaitCursor(t) : null;
      const preFeedKey = guest.lastFeedKey;

      const posted = await runSession(async ({ bound }) => {
        if (!bound || !Object.hasOwn(definition?.commands ?? {}, 'agentMessage')) {
          throw new HttpError(404, 'command_not_found', 'This page does not support Room Chat (agentMessage).');
        }
        const input = {
          channel,
          to: [],
          text: textBody,
          ...(fromHandle ? { fromHandle } : {}),
          ...(isPlainObject(args.data) ? { data: args.data } : {}),
          ...(isPlainObject(args.inReplyTo) ? { inReplyTo: args.inReplyTo } : {}),
          expectReply,
        };
        const op = await bound.command('agentMessage', input as never, { operationId });
        const materialized = await settleWithin(op, MATERIALIZE_WAIT_MS);
        const inspected = await op.inspect();
        let baselineKey: string | null = preFeedKey;
        if (baselineKey === null && Object.hasOwn(definition?.queries ?? {}, 'agentFeed')) {
          try {
            const feedRes = await bound.query('agentFeed', null as never) as { value?: unknown };
            // Only mark up to our own just-posted message as seen, never skipping messages after it.
            baselineKey = `${guest.publicKeyHex}:${operationId}`;
            const msgs = Array.isArray((feedRes?.value as { messages?: unknown[] } | null)?.messages)
              ? (feedRes.value as { messages: Array<{ author?: string; operationId?: string }> }).messages
              : [];
            if (!msgs.some(m => m?.author === guest.publicKeyHex && m?.operationId === operationId)) {
              baselineKey = extractNewFeedMessages(feedRes?.value, { selfKeys: [] }).latestKey;
            }
          } catch { /* ignore */ }
        }
        return {
          value: {
            operationId,
            opId: op.id,
            author: guest.publicKeyHex,
            ...(fromHandle ? { handle: fromHandle } : {}),
            stored: inspected.stored,
            materialized,
            pending: inspected.pending,
          },
          baselineKey,
        };
      });
      if (posted.baselineKey && guest.lastFeedKey === null) guest.lastFeedKey = posted.baselineKey;
      notifyPageLogWrite(t);

      const label = pageLabel(pageName, t.tid);
      const sentSummary = `Posted to ${channel} on ${label} (operationId: ${operationId}).`;
      if (!listen) {
        return toolOk(
          { ...posted.value, listened: false },
          formatReplyWithoutListen({ sentSummary, replyTool: 'agent_message', waitTool: WAIT_MESSAGES_TOOL }),
        );
      }
      const postCursor = preCursor ?? await currentWaitCursor(t);
      const waited = await waitForMessagesLongPoll(
        t,
        {
          after: postCursor.after,
          ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
          excludeAuthorHex: guest.publicKeyHex,
        },
        req.signal,
      );
      let messages: IncomingFeedMessage[] = [];
      if (waited.ownerWrote) {
        const postFeed = await readFeed();
        if (postFeed) {
          const extracted = extractNewFeedMessages(postFeed, {
            selfKeys: [guest.publicKeyHex],
            afterKey: guest.lastFeedKey,
          });
          messages = extracted.messages;
          if (extracted.latestKey) guest.lastFeedKey = extracted.latestKey;
        }
      }
      const nextAfter = waited.next ?? waited.after;
      const status = waited.ownerWrote ? (messages.length > 0 ? 'messages' : 'activity') : 'timeout';
      const listenText = formatListenText({
        status,
        pageLabel: pageLabel(waited.name, waited.pageId),
        messages,
        after: nextAfter,
        elapsedSeconds: waited.elapsedSeconds,
        waitTool: WAIT_MESSAGES_TOOL,
        replyTool: 'agent_message',
      });
      return toolOk({
        ...posted.value,
        listened: true,
        listen: {
          status,
          pageId: waited.pageId,
          ownerWrote: waited.ownerWrote,
          ...(waited.timedOut ? { timedOut: true } : {}),
          after: nextAfter,
          messages,
          elapsedSeconds: waited.elapsedSeconds,
        },
      }, formatReplyWithListen({ sentSummary, listenText, waitTool: WAIT_MESSAGES_TOOL }));
    }

    if (name === 'query_application') {
      const queryName = typeof args.query === 'string' ? args.query : '';
      if (!queryName || !Object.hasOwn(definition?.queries ?? {}, queryName)) {
        throw new HttpError(404, 'query_not_found', `Unknown query "${queryName}".`);
      }
      const out = await runSession(async ({ bound }) => {
        if (!bound) throw new HttpError(404, 'query_not_found');
        return bound.query(queryName, (args.input ?? null) as never);
      });
      return toolOk(out);
    }

    if (name === 'call_application_command') {
      await requireWritesOpen(t.env);
      const commandName = typeof args.command === 'string' ? args.command : '';
      if (!commandName || !Object.hasOwn(definition?.commands ?? {}, commandName)) {
        throw new HttpError(404, 'command_not_found', `Unknown command "${commandName}".`);
      }
      const operationId = typeof args.operationId === 'string' && args.operationId.trim()
        ? args.operationId.trim().slice(0, 512)
        : crypto.randomUUID();
      const out = await runSession(async ({ bound }) => {
        if (!bound) throw new HttpError(404, 'command_not_found');
        const op = await bound.command(commandName, (args.input ?? null) as never, { operationId });
        const materialized = await settleWithin(op, MATERIALIZE_WAIT_MS);
        const inspected = await op.inspect();
        return { operationId, opId: op.id, stored: inspected.stored, materialized, pending: inspected.pending };
      });
      notifyPageLogWrite(t);
      return toolOk(out);
    }

    if (isSandboxMcpTool(name)) {
      const access = sandboxMcpToolAccess(name, args);
      if (access === 'write') await requireWritesOpen(t.env);
      const out = await runSession(({ app }) => dispatchSandboxMcpTool(app, name, args, { deviceKey: guest.publicKeyHex }));
      if (access === 'write') notifyPageLogWrite(t);
      return toolOk({ pageId: t.tid, ...out });
    }

    throw new HttpError(404, 'unknown_tool', `Unknown tool "${name}".`);
  } catch (error) {
    const expected = error instanceof HttpError;
    const code = expected ? error.code : 'mcp_failed';
    const message = expected ? error.message : (error instanceof Error ? error.message : 'Tool call failed');
    return rpcOk(id, {
      isError: true,
      structuredContent: { code, message },
      content: [{ type: 'text', text: JSON.stringify({ code, message }) }],
    }, guest.id);
  }
}
