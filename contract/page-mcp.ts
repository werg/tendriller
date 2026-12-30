/**
 * Pieces of the MCP servers: the account connector (server/src/mcp-gateway.ts), the one of a page that anybody may
 * change (server/src/mcp-public.ts), and `tendril mcp-stdio`.
 */
import {
  HOSTED_LISTEN_DEFAULT_SECONDS,
  HOSTED_LISTEN_MAX_SECONDS,
  WAIT_MESSAGES_TOOL,
  extractNewFeedMessages,
  formatListenText,
} from './agent-listen.ts';
import type { IncomingFeedMessage, ListenStatus } from './agent-listen.ts';
import { DEVBOX_MCP_TOOL_SPECS } from './sandbox-mcp.ts';

export interface McpToolSchema {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
}

export interface ParsedPresenceArgs {
  label: string;
  phase: string;
  path?: string;
  summary: string;
}

export interface ListenResult {
  messages: IncomingFeedMessage[];
  nextAfter: string;
  status: ListenStatus;
  listenText: string;
  listen: {
    status: ListenStatus;
    pageId: string;
    ownerWrote: boolean;
    timedOut?: boolean;
    after: string;
    elapsedSeconds: number;
    messages: IncomingFeedMessage[];
  };
}

export function mcpToolSchema(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
  readOnlyHint = true,
): McpToolSchema {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: true, openWorldHint: false },
  };
}

export const ANNOUNCE_PRESENCE_PROPERTIES = Object.freeze({
  label: { type: 'string', minLength: 1, maxLength: 64, description: 'The name to show on the badge.' },
  phase: { type: 'string', maxLength: 32, description: 'Current activity phase (e.g. "listening", "inspecting", "editing", "running").' },
  path: { type: 'string', maxLength: 128, description: 'Optional path or window ID you are focused on.' },
  summary: { type: 'string', maxLength: 120, description: 'Short status line shown on your badge.' },
});

export function waitMessagesProperties({
  defaultSeconds = HOSTED_LISTEN_DEFAULT_SECONDS,
  maxSeconds = HOSTED_LISTEN_MAX_SECONDS,
}: { readonly defaultSeconds?: number; readonly maxSeconds?: number } = {}) {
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

const DESKTOP_SNAPSHOT_TOOL = mcpToolSchema(
  'desktop_snapshot',
  'Single-call observation of this Chronolog OS Desktop VM: open windows, desktopMeta (name/theme), Live Preview build & console errors, installed packages, /shared files, and recent terminal output.',
  { vfsPath: { type: 'string', maxLength: 256 }, journalLimit: { type: 'integer', minimum: 1, maximum: 32 } },
  [],
  true,
);

export const PUBLIC_SANDBOX_TOOLS: readonly McpToolSchema[] = Object.freeze([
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
      expectedVersion: { anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }], description: 'For write: the version page_fs_read returned, to write only if nobody changed the file since; null to write only if there is no file yet.' },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
    },
    ['op', 'path'],
    false,
  ),
  mcpToolSchema(
    'page_os_exec',
    'Run a POSIX shell / Python / Node / Git / SQLite command inside this page’s Wasm OS sandbox (a command that changes nothing leaves no trace on the page; what any other changes is written to the shared drive; `preview` only says what it would do).',
    {
      cmd: { type: 'string', minLength: 1 },
      argv: { type: 'array', items: { type: 'string' } },
      topic: { type: 'string', minLength: 1, maxLength: 128 },
      cwd: { type: 'string' },
      stdin: { type: 'string' },
      preview: { type: 'boolean' },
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
    },
    [],
    false,
  ),
  // A guest without an account has no use for what only an administrator may do
  ...DEVBOX_MCP_TOOL_SPECS.filter(spec => !spec.administers).map((spec) => mcpToolSchema(spec.name, spec.description, spec.properties, [...spec.required], spec.readOnly)),
]);

/** Tools that run a program of the page, which only a device of its own does (server/src/mcp-programs.ts). */
export const PROGRAM_TOOLS: Set<string> = new Set([
  'page_os_exec',
  'page_fork_and_test',
  'page_build',
  'desktop_notebook_run',
  'source_check',
  'page_test',
  'page_machine_fork',
]);

export function parsePresenceArgs(args: Record<string, unknown> | undefined, defaultLabel = 'Agent'): ParsedPresenceArgs {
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

export interface ListenWaitedInput {
  readonly pageId: string;
  readonly name?: string;
  readonly ownerWrote: boolean;
  readonly timedOut?: boolean;
  readonly after: string;
  readonly next?: string;
  readonly elapsedSeconds: number;
}

/** What one wait came to, in words and fields: new messages, other activity, or a timeout to go on from. */
export function listenOutcome({
  waited,
  messages,
  pageLabel,
  targetArg = '',
  waitTool = WAIT_MESSAGES_TOOL,
  replyTool = 'agent_message',
  plain = false,
}: {
  readonly waited: ListenWaitedInput;
  readonly messages: IncomingFeedMessage[];
  readonly pageLabel: string;
  readonly targetArg?: string;
  readonly waitTool?: string;
  readonly replyTool?: string;
  /** As in `formatListenText`. */
  readonly plain?: boolean;
}): ListenResult {
  const nextAfter = waited.next ?? waited.after;
  const status: ListenStatus = waited.ownerWrote ? (messages.length > 0 ? 'messages' : 'activity') : 'timeout';
  const listenText = formatListenText({
    status,
    pageLabel,
    targetArg,
    messages,
    after: nextAfter,
    elapsedSeconds: waited.elapsedSeconds,
    waitTool,
    replyTool,
    plain,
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
 */
export async function finalizeListenResult({
  waited,
  readFeed,
  baselineKey,
  selfKeys = [],
  onLatestKey,
  pageLabel,
  targetArg,
  waitTool,
  replyTool,
}: {
  readonly waited: ListenWaitedInput;
  readFeed(): Promise<unknown>;
  readonly baselineKey: string | null;
  readonly selfKeys?: string[];
  onLatestKey?(key: string): void;
  readonly pageLabel: string;
  readonly targetArg?: string;
  readonly waitTool?: string;
  readonly replyTool?: string;
}): Promise<ListenResult> {
  const feed = waited.ownerWrote ? await readFeed() : null;
  const extracted = feed ? extractNewFeedMessages(feed, { afterKey: baselineKey, selfKeys }) : null;
  if (extracted?.latestKey) onLatestKey?.(extracted.latestKey);
  return listenOutcome({ waited, messages: extracted?.messages ?? [], pageLabel, targetArg, waitTool, replyTool });
}
