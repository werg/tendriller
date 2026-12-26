/**
 * Unified MCP tool schemas & chat/presence/desktop dispatcher shared by:
 * - Page-scoped anonymous HTTP MCP (`server/src/mcp-public.ts`)
 * - Authenticated Hosted `/mcp` (`server/src/mcp-participant.ts` + `server/src/mcp-gateway.ts`)
 * - Local CLI `tendril mcp-stdio` (`tools/cli/lib/mcp-stdio.mjs`)
 *
 * Keeping schemas and execution semantics in one contract guarantees zero drift
 * across local, hosted, and zero-install guest transports.
 */
import {
  HOSTED_LISTEN_DEFAULT_SECONDS,
  HOSTED_LISTEN_MAX_SECONDS,
  WAIT_MESSAGES_TOOL,
  extractNewFeedMessages,
  formatListenText,
  formatReplyWithListen,
  formatReplyWithoutListen,
  shouldListenAfter,
} from './agent-listen.mjs';
import { DEVBOX_MCP_TOOL_SPECS } from './sandbox-mcp.mjs';

/** @import { IncomingFeedMessage, ListenStatus } from './agent-listen.mjs' */
/**
 * @typedef {{
 *   name: string,
 *   description: string,
 *   inputSchema: { type: 'object', properties: Record<string, unknown>, required: string[], additionalProperties: false },
 *   annotations: { readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean },
 * }} McpToolSchema
 */
/** @typedef {{ label: string, phase: string, path?: string, summary: string }} ParsedPresenceArgs */
/** @typedef {{ channel: 'chat' | 'agents', text: string, operationId: string, input: Record<string, unknown>, listen: boolean }} BuiltAgentMessageInput */
/**
 * @typedef {{
 *   messages: IncomingFeedMessage[],
 *   nextAfter: string,
 *   status: ListenStatus,
 *   listenText: string,
 *   listen: { status: ListenStatus, pageId: string, ownerWrote: boolean, timedOut?: boolean, after: string, elapsedSeconds: number, messages: IncomingFeedMessage[] },
 * }} ListenResult
 */

const schemaString = { type: 'string', minLength: 1 };

/**
 * @param {string} name @param {string} description @param {Record<string, unknown>} properties
 * @param {string[]} [required] @param {boolean} [readOnlyHint]
 * @returns {McpToolSchema}
 */
export function mcpToolSchema(name, description, properties, required = [], readOnlyHint = true) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: true, openWorldHint: false },
  };
}

export const ANNOUNCE_PRESENCE_PROPERTIES = Object.freeze({
  label: { type: 'string', minLength: 1, maxLength: 64, description: 'Your display name (e.g. "Claude Code", "Codex", "Antigravity").' },
  phase: { type: 'string', maxLength: 32, description: 'Current activity phase (e.g. "listening", "inspecting", "editing", "running").' },
  path: { type: 'string', maxLength: 128, description: 'Optional path or window ID you are focused on.' },
  summary: { type: 'string', maxLength: 120, description: 'Short status line shown on your badge.' },
});

/** @param {{ readonly defaultSeconds?: number, readonly maxSeconds?: number }} [options] */
export function waitMessagesProperties({ defaultSeconds = HOSTED_LISTEN_DEFAULT_SECONDS, maxSeconds = HOSTED_LISTEN_MAX_SECONDS } = {}) {
  return {
    after: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,78}$', description: 'Optional cursor returned by a previous wait_for_messages call.' },
    timeoutSeconds: {
      type: 'integer',
      minimum: 0,
      maximum: maxSeconds,
      description: `Seconds to wait before returning a still-connected timeout nudge (default ${defaultSeconds}, max ${maxSeconds}; 0 checks immediately).`,
    },
  };
}

/** @param {{ readonly defaultSeconds?: number, readonly maxSeconds?: number, readonly includeFromHandle?: boolean }} [options] */
export function agentMessageProperties({ defaultSeconds = HOSTED_LISTEN_DEFAULT_SECONDS, maxSeconds = HOSTED_LISTEN_MAX_SECONDS, includeFromHandle = true } = {}) {
  return {
    channel: { type: 'string', enum: ['chat', 'agents'], default: 'chat' },
    text: { type: 'string', minLength: 1, maxLength: 8000 },
    ...(includeFromHandle ? {
      fromHandle: { type: 'string', minLength: 1, maxLength: 32, description: 'Optional short lowercase display handle shown in Room Chat (e.g. "claude-code").' },
    } : {}),
    data: { type: 'object' },
    inReplyTo: {
      type: 'object',
      properties: { author: schemaString, operationId: schemaString },
      required: ['author', 'operationId'],
      additionalProperties: false,
    },
    expectReply: { type: 'boolean' },
    listenAfter: {
      type: 'boolean',
      description: 'Default true on chat turns (when expectReply !== false): after posting, keep listening and return the next incoming message(s). Pass false only for a quick ack before running tools.',
    },
    timeoutSeconds: {
      type: 'integer',
      minimum: 0,
      maximum: maxSeconds,
      description: `Seconds to wait when listenAfter is active (default ${defaultSeconds}, max ${maxSeconds}).`,
    },
    operationId: { ...schemaString, description: 'Optional idempotency key (auto-generated if omitted).' },
  };
}

export const DESKTOP_SNAPSHOT_TOOL = mcpToolSchema(
  'desktop_snapshot',
  'Single-call observation of this Chronolog OS Desktop VM: open windows, desktopMeta (name/theme), Live Preview build & console errors, installed packages, /shared files, and recent terminal output.',
  { vfsPath: { type: 'string', maxLength: 256 }, journalLimit: { type: 'integer', minimum: 1, maximum: 32 } },
  [],
  true,
);

export const PUBLIC_SANDBOX_TOOLS = Object.freeze([
  DESKTOP_SNAPSHOT_TOOL,
  mcpToolSchema(
    'desktop_open_app',
    'Launch a shared Desktop app or terminal window live on everyone’s screen (terminal, excalidraw, notebook, life, chess, freedoom, fifteen, net, mines, or installed pkg-* app).',
    {
      app: { type: 'string', minLength: 1, maxLength: 64 },
      id: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' },
      title: { type: 'string', maxLength: 80 },
      seed: { type: 'string', maxLength: 64 },
      build: { type: 'string', maxLength: 128 },
      guests: { type: 'string', enum: ['read', 'write'] },
      pinned: { type: 'boolean' },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
    },
    ['app'],
    false,
  ),
  mcpToolSchema(
    'desktop_draw_excalidraw',
    'Draw or update shapes, text, and arrows directly inside an open shared Excalidraw window.',
    {
      windowId: { type: 'string', maxLength: 64 },
      replace: { type: 'boolean' },
      label: { type: 'string', maxLength: 80 },
      shapes: { type: 'array', maxItems: 64, items: { type: 'object' } },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
    },
    ['shapes'],
    false,
  ),
  mcpToolSchema(
    'desktop_notebook_run',
    'Run Python code in an open Desktop Notebook window’s kernel and return structured cell outputs.',
    {
      windowId: { type: 'string', maxLength: 64 },
      pid: { type: 'string', maxLength: 64 },
      topic: { type: 'string', maxLength: 64 },
      cell: { type: 'string', maxLength: 64 },
      source: { type: 'string' },
      maxQuanta: { type: 'integer', minimum: 1, maximum: 16 },
    },
    ['source'],
    false,
  ),
  mcpToolSchema(
    'page_fs_read',
    'Read a file, list a folder, list a source file’s symbols, or search text across /mnt (shared workspace), /src (live Git source), /db, /www, /proc, and /sys/topics/*. A read returns the file’s version.',
    {
      op: { type: 'string', enum: ['read', 'list', 'symbols', 'search'], default: 'read' },
      path: { type: 'string', maxLength: 512 },
      recursive: { type: 'boolean' },
      pattern: { type: 'string' },
      glob: { type: 'string', maxLength: 128 },
      ignoreCase: { type: 'boolean' },
      drive: { type: 'string', maxLength: 64 },
      topic: { type: 'string', maxLength: 128 },
      domain: { type: 'string', maxLength: 64 },
    },
    [],
    true,
  ),
  mcpToolSchema(
    'page_fs_write',
    'Write, edit, or delete a file across /mnt (shared workspace), /src (live Git source), or /db/exec. Pass expectedVersion from page_fs_read to write only if the file is unchanged.',
    {
      op: { type: 'string', enum: ['write', 'edit', 'rm'] },
      path: { type: 'string', maxLength: 512 },
      content: { type: 'string' },
      oldText: { type: 'string' },
      newText: { type: 'string' },
      replaceAll: { type: 'boolean' },
      recursive: { type: 'boolean' },
      drive: { type: 'string', maxLength: 64 },
      topic: { type: 'string', maxLength: 128 },
      domain: { type: 'string', maxLength: 64 },
      expectedVersion: { anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }], description: 'For write: the version page_fs_read returned, to write only if nobody changed the file since; null to write only if there is no file yet.' },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
    },
    ['op', 'path'],
    false,
  ),
  mcpToolSchema(
    'page_os_exec',
    'Run a POSIX shell / Python / Node / Git / SQLite command inside this page’s Wasm OS sandbox (read-only commands stay ephemeral by default; writes commit to the shared drive).',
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
    },
    [],
    false,
  ),
  mcpToolSchema(
    'page_notebook_read',
    'Inspect a shared Python notebook kernel on this page: whether it is running or the output of its cells.',
    {
      op: { type: 'string', enum: ['status', 'outputs'], default: 'status' },
      pid: { type: 'string', minLength: 1, maxLength: 64 },
      cell: { type: 'string', minLength: 1, maxLength: 64 },
      topic: { type: 'string', minLength: 1, maxLength: 64 },
      domain: { type: 'string', minLength: 1, maxLength: 64 },
    },
    [],
    true,
  ),
  mcpToolSchema(
    'page_notebook_run',
    'Run cells on, fork, or cooperatively continue a shared Python notebook kernel on this page.',
    {
      op: { type: 'string', enum: ['run', 'continue', 'fork'], default: 'run' },
      pid: { type: 'string', minLength: 1, maxLength: 64 },
      cell: { type: 'string', minLength: 1, maxLength: 64 },
      source: { type: 'string' },
      childPid: { type: 'string', minLength: 1, maxLength: 64 },
      maxQuanta: { type: 'integer', minimum: 1, maximum: 16 },
      topic: { type: 'string', minLength: 1, maxLength: 64 },
      domain: { type: 'string', minLength: 1, maxLength: 64 },
    },
    [],
    false,
  ),
  // A guest without an account has no use for what only an administrator may do
  ...DEVBOX_MCP_TOOL_SPECS.filter(spec => !spec.administers).map((spec) => mcpToolSchema(spec.name, spec.description, spec.properties, [...spec.required], spec.readOnly)),
]);

/** Tools that run a program of the page, which only a device of its own does (server/src/mcp-programs.ts). */
export const PROGRAM_TOOLS = new Set(['page_os_exec', 'page_fork_and_test', 'page_build', 'desktop_notebook_run', 'source_check', 'page_test', 'page_machine_fork']);

/** @param {{ readonly scope?: 'sandbox' | 'chat' }} [options] */
export function buildPublicMcpTools({ scope = 'sandbox' } = {}) {
  const base = [
    mcpToolSchema(
      'announce_presence',
      'Announce your live agent badge and current activity on this Desktop so humans see you are connected and active.',
      ANNOUNCE_PRESENCE_PROPERTIES,
      ['label'],
      false,
    ),
    mcpToolSchema('agent_feed', 'Read Room Chat messages, named rooms, and receipts on this page.', {}, [], true),
    mcpToolSchema(
      WAIT_MESSAGES_TOOL,
      'Long-poll until someone posts a new message or writes on this page (default 25s, max 45s), returning the incoming message(s) directly. Note that `agent_message` already keeps listening by default (`listenAfter: true`), so call this to start listening before speaking, after an idle timeout (keep calling it — do not end your turn), or after a `listenAfter: false` turn.',
      waitMessagesProperties(),
      [],
      true,
    ),
    mcpToolSchema(
      'agent_message',
      'Post a message in Room Chat (`chat`) as your connected agent. By default (`listenAfter: true`), posts your message AND immediately waits for the next incoming message so the conversation loop never drops. Pass `listenAfter: false` only for a quick acknowledgement right before running multi-step tools, or on a final goodbye (`expectReply: false`).',
      agentMessageProperties(),
      ['text'],
      false,
    ),
    mcpToolSchema('describe_application', 'Inspect the declared application commands, queries, and page metadata for this sandbox.', {}, [], true),
  ];
  if (scope === 'chat') {
    return [...base, DESKTOP_SNAPSHOT_TOOL];
  }
  return [
    ...base,
    mcpToolSchema('query_application', 'Run a declared read-only application query on this page.', { query: schemaString, input: {} }, ['query'], true),
    mcpToolSchema('call_application_command', 'Run a declared guest-permitted application command on this page.', { command: schemaString, input: {}, operationId: schemaString }, ['command', 'input'], false),
    ...PUBLIC_SANDBOX_TOOLS.filter(tool => !PROGRAM_TOOLS.has(tool.name)),
  ];
}

export const CHAT_PRESENCE_TOOLS = new Set([
  'announce_presence',
  'agent_feed',
  WAIT_MESSAGES_TOOL,
  'agent_message',
]);

/** @param {Record<string, unknown> | undefined} args @param {string} [defaultLabel] @returns {ParsedPresenceArgs} */
export function parsePresenceArgs(args, defaultLabel = 'Agent') {
  const label = typeof args?.label === 'string' && args.label.trim()
    ? args.label.trim().slice(0, 64)
    : String(defaultLabel || 'Agent').trim().slice(0, 64) || 'Agent';
  const phase = typeof args?.phase === 'string' && args.phase.trim()
    ? args.phase.trim().slice(0, 32)
    : 'listening';
  const path = typeof args?.path === 'string' && args.path.trim()
    ? args.path.trim().slice(0, 128)
    : undefined;
  const summary = typeof args?.summary === 'string' && args.summary.trim()
    ? args.summary.trim().slice(0, 120)
    : 'Connected';
  return { label, phase, ...(path ? { path } : {}), summary };
}

/**
 * Normalize and validate `agent_message` payload arguments shared across all MCP transports.
 * @param {Record<string, unknown> | undefined} args
 * @param {{ readonly defaultHandle?: string | null, readonly requireText?: boolean }} [options]
 * @returns {BuiltAgentMessageInput}
 */
export function buildAgentMessageInput(args, { defaultHandle = null, requireText = true } = {}) {
  const channel = args?.channel === 'agents' ? 'agents' : 'chat';
  const text = typeof args?.text === 'string' ? args.text.trim() : '';
  if (requireText && !text) throw new Error('text is required.');
  const rawHandle = typeof args?.fromHandle === 'string' ? args.fromHandle.trim().toLowerCase() : '';
  const handle = rawHandle && /^[a-z][a-z0-9_-]{1,31}$/u.test(rawHandle)
    ? rawHandle
    : (typeof defaultHandle === 'string' && /^[a-z][a-z0-9_-]{1,31}$/u.test(defaultHandle) ? defaultHandle : undefined);
  const operationId = typeof args?.operationId === 'string' && args.operationId.trim()
    ? args.operationId.trim()
    : crypto.randomUUID();
  const input = {
    channel,
    to: [],
    text,
    ...(handle ? { fromHandle: handle } : {}),
    ...(args?.data !== undefined ? { data: args.data } : {}),
    ...(args?.inReplyTo !== undefined ? { inReplyTo: args.inReplyTo } : {}),
    ...(args?.expectReply !== undefined ? { expectReply: Boolean(args.expectReply) } : {}),
  };
  return {
    channel,
    text,
    operationId,
    input,
    listen: shouldListenAfter({
      channel,
      expectReply: args?.expectReply,
      listenAfter: args?.listenAfter,
    }),
  };
}

/**
 * What one wait came to, in words and fields: new messages, other activity, or a timeout to go on from.
 * @param {{
 *   readonly waited: { readonly pageId: string, readonly name?: string, readonly ownerWrote: boolean, readonly timedOut?: boolean, readonly after: string, readonly next?: string, readonly elapsedSeconds: number },
 *   readonly messages: IncomingFeedMessage[],
 *   readonly pageLabel: string,
 *   readonly targetArg?: string,
 *   readonly waitTool?: string,
 *   readonly replyTool?: string,
 *   readonly plain?: boolean,
 * }} options `plain` as in `formatListenText`
 * @returns {ListenResult}
 */
export function listenOutcome({ waited, messages, pageLabel, targetArg = '', waitTool = WAIT_MESSAGES_TOOL, replyTool = 'agent_message', plain = false }) {
  const nextAfter = waited.next ?? waited.after;
  const status = waited.ownerWrote ? (messages.length > 0 ? 'messages' : 'activity') : 'timeout';
  const listenText = formatListenText({
    status, pageLabel, targetArg, messages, after: nextAfter, elapsedSeconds: waited.elapsedSeconds, waitTool, replyTool, plain,
  });
  return {
    messages,
    nextAfter,
    status,
    listenText,
    listen: {
      status,
      pageId: waited.pageId,
      ownerWrote: waited.ownerWrote,
      ...(waited.timedOut ? { timedOut: true } : {}),
      after: nextAfter,
      elapsedSeconds: waited.elapsedSeconds,
      messages,
    },
  };
}

/**
 * Shared post-wait feed extraction + formatting helper for `wait_for_messages` and
 * `agent_message({ listenAfter: true })`.
 * @param {{
 *   readonly waited: { readonly pageId: string, readonly name?: string, readonly ownerWrote: boolean, readonly timedOut?: boolean, readonly after: string, readonly next?: string, readonly elapsedSeconds: number },
 *   readFeed(): Promise<unknown>,
 *   readonly baselineKey: string | null,
 *   readonly selfKeys?: string[],
 *   onLatestKey?(key: string): void,
 *   readonly pageLabel: string,
 *   readonly targetArg?: string,
 *   readonly waitTool?: string,
 *   readonly replyTool?: string,
 * }} options
 * @returns {Promise<ListenResult>}
 */
export async function finalizeListenResult({ waited, readFeed, baselineKey, selfKeys = [], onLatestKey, pageLabel, targetArg, waitTool, replyTool }) {
  const feed = waited.ownerWrote ? await readFeed() : null;
  const extracted = feed ? extractNewFeedMessages(feed, { afterKey: baselineKey, selfKeys }) : null;
  if (extracted?.latestKey) onLatestKey?.(extracted.latestKey);
  return listenOutcome({ waited, messages: extracted?.messages ?? [], pageLabel, targetArg, waitTool, replyTool });
}

/**
 * Shared `agent_message` formatting helper (returns `{ structured, text }`).
 * @param {{
 *   readonly operationId: string,
 *   readonly channel: 'chat' | 'agents',
 *   readonly materialized: unknown,
 *   readonly listened: boolean,
 *   readonly listenResult?: ListenResult,
 *   readonly sentSummary?: string,
 * }} options
 * @returns {{ structured: Record<string, unknown>, text: string }}
 */
export function formatAgentMessageOutcome({
  operationId,
  channel,
  materialized,
  listened,
  listenResult,
  sentSummary,
}) {
  if (!listened) {
    return {
      structured: {
        operationId,
        channel,
        materialized,
        listened: false,
      },
      text: formatReplyWithoutListen({
        sentSummary: sentSummary || `Sent to ${channel}.`,
        replyTool: 'agent_message',
        waitTool: WAIT_MESSAGES_TOOL,
      }),
    };
  }
  const { listen, listenText } = /** @type {ListenResult} */ (listenResult); // A caller that listened passes it
  return {
    structured: {
      operationId,
      channel,
      materialized,
      listened: true,
      listen,
    },
    text: formatReplyWithListen({
      sentSummary: sentSummary || `Sent to ${channel}.`,
      listenText,
      waitTool: WAIT_MESSAGES_TOOL,
    }),
  };
}
