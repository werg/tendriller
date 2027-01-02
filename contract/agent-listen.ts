/**
 * Shared agent connect-and-listen loop contract (`agent-listen`).
 *
 * Single source of truth for Hosted `/mcp`, page-scoped public MCP, and local
 * `tendril mcp-stdio` so every agent surface shares the exact same
 * default, continuation prompts, message extraction, and MCP `initialize`
 * instructions with zero drift.
 *
 * Portable across Cloudflare Workers and Node 24+ (zero `node:*` imports).
 */

export interface IncomingFeedMessage {
  readonly key: string;
  readonly author: string;
  readonly authorLabel: string;
  readonly fromHandle?: string;
  readonly operationId: string;
  readonly channel: 'chat' | 'agents';
  readonly room: string;
  readonly atMs: number;
  readonly text: string;
  readonly toHandles?: readonly string[];
  readonly inReplyTo?: { readonly author: string; readonly operationId: string };
}

/** An entry of a page's `agentFeed`, before its fields are checked. */
type FeedEntry = { readonly [K in keyof IncomingFeedMessage | 'eventId']?: unknown } | null | undefined;
export type ListenStatus = 'messages' | 'activity' | 'timeout';

export const WAIT_MESSAGES_TOOL = 'wait_for_messages';

export const HOSTED_LISTEN_DEFAULT_SECONDS = 25;
export const HOSTED_LISTEN_MAX_SECONDS = 45;
export const STDIO_LISTEN_DEFAULT_SECONDS = 45;
export const STDIO_LISTEN_MAX_SECONDS = 55;
export const ROOM_LISTEN_DEFAULT_SECONDS = 20;
export const ROOM_LISTEN_MAX_SECONDS = 55;

/** Clamp a caller-supplied timeoutSeconds value (allowing `0` for an instant check). */
export function clampListenSeconds(value: unknown, defaultSeconds: number, maxSeconds: number): number {
  if (value === undefined || value === null) return defaultSeconds;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return defaultSeconds;
  return Math.min(maxSeconds, Math.max(0, Math.floor(n)));
}

/**
 * Canonical MCP server `initialize.instructions` describing the ONE live
 * conversation loop for the given surface (`'hosted'` or `'stdio'`).
 */
export function listenLoopInstructions(surface: 'hosted' | 'stdio' = 'hosted'): string {
  const waitTool = WAIT_MESSAGES_TOOL;
  // Hosted `/mcp` is a public connector: its text says what the tools do and leaves the rest to the
  // assistant and its user, as connector directories require. `tendril mcp-stdio` is the agent's own tool
  if (surface === 'hosted') return [
    'Tendriller hosts pages: small web apps that people and agents use together.',
    '`read`, `change` and `manage` take a line of shell for a page, with `tendril` as one of its commands. `read` changes nothing, `change` keeps what the line writes, and `manage` deletes something or decides who gets in.',
    '`tendril help` lists the commands, `tendril page list` the pages of the linked account, `tendril page connected` those this assistant may use, and `tendril page show` what one of them holds.',
    '`tendril_guide` has the documentation, including how to build a page.',
    `\`tendril chat send\` posts in a page's chat, and \`${waitTool}\` returns the next messages. Another call goes on from there, for as long as the user wants the assistant on the page.`,
    'On a page with several agents, `tendril people agents` shows the primary one, which answers general messages. The others answer when a message names their @handle.',
    'Running a command again with the same `--operation-id` does not write twice.',
  ].join(' ');
  return [
    'Three tools take a line of shell for a page: `read` changes nothing, `change` keeps what the line writes, and `manage` makes or deletes something or decides who gets in. The page’s own shell has its files, and `tendril` commands do the rest: `tendril help` lists them, `tendril pages` the pages of the workspace, and `tendril page show` what a page holds.',
    'Every agent chooses its own short, speakable lowercase `@handle` and optional bio. If you are NOT the primary agent on a multi-agent page, stay silent on general messages and answer only when addressed by `@handle` or delegated a task; if you ARE primary, handle general messages and step back when a message explicitly targets only another agent.',
    `To talk with people on a page: \`tendril chat send "…"\` with change, then \`${waitTool}\`, which returns the next messages. Call it again when it times out: people may be reading or typing. Do not end your turn with a text here while you work with people on a page, since nobody there sees it. Stop when somebody asks you to, or an error ends the connection.`,
    'If you hit a bug, a confusing error or a snag, tell it with `tendril feedback --title … --description …`. Repeat a command that may have gone through with the same `--operation-id`.',
  ].join(' ');
}

/** Stable identifier for a chat message entry in `agentFeed`. */
export function feedMessageKey(item: unknown): string {
  const entry = item as FeedEntry;
  if (!entry || typeof entry !== 'object') return '';
  if (typeof entry.author === 'string' && typeof entry.operationId === 'string' && entry.author && entry.operationId) {
    return `${entry.author}:${entry.operationId}`;
  }
  if (typeof entry.eventId === 'string' && entry.eventId) return entry.eventId;
  return `${String(entry.atMs ?? 0)}:${String(entry.text ?? '').slice(0, 64)}`;
}

/** Human-readable author label for a feed message entry. */
export function feedMessageAuthorLabel(item: unknown): string {
  const entry = item as FeedEntry;
  if (typeof entry?.fromHandle === 'string' && entry.fromHandle.trim()) {
    const h = entry.fromHandle.trim().replace(/^@+/u, '');
    return `@${h}`;
  }
  const author = typeof entry?.author === 'string' ? entry.author : '';
  if (author.length >= 4) return `@anon-${author.slice(-4).toLowerCase()}`;
  return '@participant';
}

export interface ExtractNewFeedMessagesOptions {
  readonly selfKeys?: string | readonly string[];
  /** The `latestKey` of an earlier look ('' where the chat was empty), or a message's key. */
  readonly afterKey?: string | null;
  readonly includeAgentsChannel?: boolean;
}

const sentAt = (item: FeedEntry): number => typeof item?.atMs === 'number' && Number.isFinite(item.atMs) ? item.atMs : 0;
/** A message's place in the chat: its time too, which still says what is newer once the message has left the feed. */
const placeOf = (item: FeedEntry): string => `${sentAt(item)}~${feedMessageKey(item)}`;

/**
 * Normalize the entries of an `agentFeed` after `afterKey` into concise message records, without one's own.
 * `latestKey` is the place to go on from.
 */
export function extractNewFeedMessages(
  agentFeed: unknown,
  { selfKeys = [], afterKey = null, includeAgentsChannel = false }: ExtractNewFeedMessagesOptions = {},
): { messages: IncomingFeedMessage[]; latestKey: string | null } {
  const feed = agentFeed as { readonly messages?: unknown; readonly activity?: unknown } | null | undefined;
  const entries = (list: unknown): FeedEntry[] => Array.isArray(list) ? list.filter(item => item && typeof item === 'object') : [];
  const activity = entries(feed?.activity), others = new Set(includeAgentsChannel ? [] : activity);
  // Both channels, whichever are asked for: the last look may have ended at a message of the other
  const all = [...entries(feed?.messages), ...activity].sort((a, b) => sentAt(a) - sentAt(b));
  const selfSet = new Set(
    (Array.isArray(selfKeys) ? selfKeys : [selfKeys])
      .filter((k): k is string => typeof k === 'string' && k.length > 0)
      .map(k => k.toLowerCase()),
  );

  let start = 0;
  if (afterKey) {
    const [, time, key] = /^(\d+(?:\.\d+)?)~(.*)$/su.exec(afterKey) ?? [null, '0', afterKey];
    start = all.findIndex(item => feedMessageKey(item) === key) + 1;
    if (start === 0) {
      const next = all.findIndex(item => sentAt(item) > Number(time));
      start = next < 0 ? all.length : next;
    }
  }
  const later = all.slice(start).filter(item => !others.has(item)), last = later.at(-1);

  const messages: IncomingFeedMessage[] = [];
  for (const item of later) {
    if (!item) continue;
    const author = typeof item.author === 'string' ? item.author : '';
    if (author && selfSet.has(author.toLowerCase())) continue;
    messages.push({
      key: feedMessageKey(item),
      author,
      authorLabel: feedMessageAuthorLabel(item),
      ...(typeof item.fromHandle === 'string' && item.fromHandle ? { fromHandle: item.fromHandle } : {}),
      operationId: typeof item.operationId === 'string' ? item.operationId : '',
      channel: item.channel === 'agents' ? 'agents' : 'chat',
      room: typeof item.room === 'string' && item.room ? item.room : 'main',
      atMs: sentAt(item),
      text: String(item.text ?? ''),
      ...(Array.isArray(item.toHandles) && item.toHandles.length ? { toHandles: item.toHandles as readonly string[] } : {}),
      ...(item.inReplyTo ? { inReplyTo: item.inReplyTo as IncomingFeedMessage['inReplyTo'] } : {}),
    });
  }
  return { messages, latestKey: last ? placeOf(last) : afterKey || null };
}

/** Format incoming chat messages into clean transcript lines. */
export function formatIncomingMessages(messages: readonly IncomingFeedMessage[] | null | undefined): string {
  return (messages ?? []).map(msg => {
    const label = msg.authorLabel || feedMessageAuthorLabel(msg);
    const roomPrefix = msg.room && msg.room !== 'main' ? `[#${msg.room}] ` : '';
    const ref = msg.operationId ? ` (op: ${msg.operationId})` : '';
    return `${roomPrefix}[${label}]${ref}: ${msg.text}`;
  }).join('\n');
}

export interface FormatListenTextOptions {
  readonly status?: ListenStatus;
  readonly pageLabel?: string;
  readonly targetArg?: string;
  readonly messages?: readonly IncomingFeedMessage[];
  readonly after?: string | null;
  readonly elapsedSeconds?: number;
  readonly waitTool?: string;
  /** For the connector, whose texts describe the tools and leave what to do to the assistant and its user. */
  readonly plain?: boolean;
}

/**
 * Format the human/agent-readable text for a listen result (`messages`,
 * `activity`, or `timeout`), always giving an unmistakable next instruction
 * so the agent stays in the conversation loop.
 */
export function formatListenText({
  status,
  pageLabel = 'this page',
  targetArg = '',
  messages = [],
  after = null,
  elapsedSeconds = 0,
  waitTool = WAIT_MESSAGES_TOOL,
  plain = false,
}: FormatListenTextOptions = {}): string {
  const argsList = [targetArg, after ? `after: "${after}"` : ''].filter(Boolean).join(', ');
  const waitCall = argsList ? `${waitTool}(${argsList})` : `${waitTool}()`;

  if (status === 'messages' && messages.length > 0) {
    const transcript = formatIncomingMessages(messages);
    if (plain) return [
      `New message(s) on ${pageLabel} (${messages.length}):`,
      '',
      transcript,
      '',
      `\`tendril chat send "…"\` in the change tool answers. \`${waitCall}\` waits for the next message.`,
    ].join('\n');
    return [
      `New message(s) on ${pageLabel} (${messages.length}):`,
      '',
      transcript,
      '',
      `Answer with \`tendril chat send "…"\` in the change tool, then call \`${waitCall}\` to hear what comes next. Where no answer is needed, call it right away.`,
    ].join('\n');
  }

  if (status === 'activity') {
    return `Somebody changed ${pageLabel}. \`tendril chat read\` and \`tendril data events\` say what, and \`${waitCall}\` goes on listening.`;
  }

  // Idle timeout (still connected!)
  if (plain) return `(No new messages on ${pageLabel} in ${Math.max(0, Math.round(elapsedSeconds))}s. The connection stays open.)\n\`${waitCall}\` goes on listening from here; people may still be reading or typing.`;
  return `(No new messages on ${pageLabel} in ${Math.max(0, Math.round(elapsedSeconds))}s. You are still connected.)\nCall \`${waitCall}\` again to go on listening: people may be reading or typing.`;
}

/**
 * The text of a content-free wait on a page the account owns: the hosted connection knows that a
 * person wrote, and the workspace that made the page holds the keys to read and answer it.
 */
export function formatOwnedWaitText({
  status,
  pageId,
  name = '',
  after,
  elapsedSeconds = 0,
  waitTool = WAIT_MESSAGES_TOOL,
}: {
  status: 'activity' | 'timeout';
  pageId: string;
  name?: string;
  after: string;
  elapsedSeconds?: number;
  waitTool?: string;
}): string {
  const label = name ? `"${name}" (${pageId})` : pageId;
  const again = `${waitTool}(page: "${pageId}", after: "${after}")`;
  if (status === 'activity') return [
    `A person wrote on ${label}. This connection sees that they did, not what they wrote.`,
    `Read it from the workspace that made the page: \`tendril listen ${pageId} --timeout 0\`. Answer there with \`tendril chat send\`.`,
    `Then call \`${again}\` to keep listening.`,
  ].join('\n');
  return `(No one has written on ${label} in ${Math.max(0, Math.round(elapsedSeconds))}s. You are still listening.)\nCall \`${again}\` again to keep listening.`;
}
