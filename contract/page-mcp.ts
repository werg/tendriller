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
  plain = false,
}: {
  readonly waited: ListenWaitedInput;
  readonly messages: IncomingFeedMessage[];
  readonly pageLabel: string;
  readonly targetArg?: string;
  readonly waitTool?: string;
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

/** What `wait_for_messages` answers after a wait: the messages, and the cursor to go on from. */
export async function finalizeListenResult({
  waited,
  readFeed,
  baselineKey,
  selfKeys = [],
  onLatestKey,
  pageLabel,
  targetArg,
  waitTool,
}: {
  readonly waited: ListenWaitedInput;
  readFeed(): Promise<unknown>;
  readonly baselineKey: string | null;
  readonly selfKeys?: string[];
  onLatestKey?(key: string): void;
  readonly pageLabel: string;
  readonly targetArg?: string;
  readonly waitTool?: string;
}): Promise<ListenResult> {
  const feed = waited.ownerWrote ? await readFeed() : null;
  const extracted = feed ? extractNewFeedMessages(feed, { afterKey: baselineKey, selfKeys }) : null;
  if (extracted?.latestKey) onLatestKey?.(extracted.latestKey);
  return listenOutcome({ waited, messages: extracted?.messages ?? [], pageLabel, targetArg, waitTool });
}
