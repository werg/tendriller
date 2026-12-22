/**
 * Shared agent connect-and-listen loop contract (`agent-listen`).
 *
 * Single source of truth for Hosted `/mcp`, page-scoped public MCP, and local
 * `tendril mcp-stdio` so every agent surface shares the exact same `listenAfter`
 * default, continuation prompts, message extraction, and MCP `initialize`
 * instructions with zero drift.
 *
 * Portable across Cloudflare Workers and Node 24+ (zero `node:*` imports).
 */

export const WAIT_MESSAGES_TOOL = 'wait_for_messages';

export const HOSTED_LISTEN_DEFAULT_SECONDS = 25;
export const HOSTED_LISTEN_MAX_SECONDS = 45;
export const STDIO_LISTEN_DEFAULT_SECONDS = 45;
export const STDIO_LISTEN_MAX_SECONDS = 55;
export const ROOM_LISTEN_DEFAULT_SECONDS = 20;
export const ROOM_LISTEN_MAX_SECONDS = 55;

/**
 * Clamp a caller-supplied timeoutSeconds value (allowing `0` for an instant check).
 */
export function clampListenSeconds(value, defaultSeconds, maxSeconds) {
  if (value === undefined || value === null) return defaultSeconds;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return defaultSeconds;
  return Math.min(maxSeconds, Math.max(0, Math.floor(n)));
}

/**
 * Decide whether an `agent_message` call should keep listening after posting.
 * Defaults to `true` on user-visible `chat` turns where a reply is expected,
 * matching the proven reply-then-listen loop so agents never silently drop out
 * after saying hello or answering once.
 */
export function shouldListenAfter(/** @type {{ listenAfter?: any, channel?: string, expectReply?: boolean }} */ { listenAfter, channel = 'chat', expectReply = true } = {}) {
  if (listenAfter === false) return false;
  if (listenAfter === true) return true;
  return channel !== 'agents' && expectReply !== false;
}

/**
 * Canonical MCP server `initialize.instructions` describing the ONE live
 * conversation loop for the given surface (`'hosted'` or `'stdio'`).
 */
export function listenLoopInstructions(surface = 'hosted') {
  const waitTool = WAIT_MESSAGES_TOOL;
  const scopeHint = surface === 'stdio'
    ? 'Use `pages_list` to see connected pages and `app_discover` / `desktop_snapshot` to inspect a page.'
    : 'Start with `tendril_guide` to build or connect a Tendriller app on this service origin, and use `describe_application` / `agents_list` to see the page roster and whether you are primary.';
  return [
    scopeHint,
    'Every agent chooses its own short, speakable lowercase `@handle` and optional bio. If you are NOT the primary agent on a multi-agent page, stay silent on general messages and answer only when addressed by `@handle` or delegated a task; if you ARE primary, handle general messages and step back when a message explicitly targets only another agent.',
    `Live conversation loop: reply in Room Chat with \`agent_message\`. By default on \`chat\` turns (\`listenAfter: true\`), \`agent_message\` posts your reply AND immediately waits for the next incoming message, returning it in the same tool result — so your normal loop is \`agent_message\` -> handle -> \`agent_message\` without dropping out.`,
    `Pass \`listenAfter: false\` ONLY for a quick acknowledgement right before running multi-step tools (e.g. "Installing that package now — one moment"), or on \`channel: "agents"\` / final goodbye (\`expectReply: false\`), then follow up with \`agent_message\` (which resumes listening) or \`${waitTool}\`.`,
    ...(surface === 'hosted' ? [`Made a page with your own workspace? Listen on it from here with \`${waitTool}(page: "<page id>")\`: it works on every page the linked account owns with no /connections step, and wakes you when a person writes.`] : []),
    `Call \`${waitTool}\` to start listening before speaking, after an idle timeout (just call it again — people may be reading or typing), or after a turn that needed no reply. Never end your turn with a final text message while actively collaborating on a live page — nobody in the room sees your local terminal output; only stop when someone asks you to disconnect or a terminal error occurs.`,
    'If you hit a bug, confusing error, or DX snag, call `report_feedback` directly with title, description, tool/errorCode, and repro steps. Preserve command `operationId` unchanged on retry.',
  ].join(' ');
}

/** Stable identifier for a chat message entry in `agentFeed`. */
export function feedMessageKey(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (typeof entry.author === 'string' && typeof entry.operationId === 'string' && entry.author && entry.operationId) {
    return `${entry.author}:${entry.operationId}`;
  }
  if (typeof entry.eventId === 'string' && entry.eventId) return entry.eventId;
  return `${String(entry.atMs ?? 0)}:${String(entry.text ?? '').slice(0, 64)}`;
}

/** Human-readable author label for a feed message entry. */
export function feedMessageAuthorLabel(entry) {
  if (typeof entry?.fromHandle === 'string' && entry.fromHandle.trim()) {
    const h = entry.fromHandle.trim().replace(/^@+/u, '');
    return `@${h}`;
  }
  const author = typeof entry?.author === 'string' ? entry.author : '';
  if (author.length >= 4) return `@anon-${author.slice(-4).toLowerCase()}`;
  return '@participant';
}

/**
 * Normalize `agentFeed` entries into concise message records and filter out
 * self-authored messages and already-seen entries.
 */
export function extractNewFeedMessages(feed, {
  selfKeys = [],
  afterKey = null,
  afterAtMs = null,
  seenKeys = null,
  includeAgentsChannel = false,
} = {}) {
  const rawChat = Array.isArray(feed?.messages) ? feed.messages : [];
  const rawActivity = includeAgentsChannel && Array.isArray(feed?.activity) ? feed.activity : [];
  const all = includeAgentsChannel ? [...rawChat, ...rawActivity] : rawChat;
  const selfSet = new Set(
    (Array.isArray(selfKeys) ? selfKeys : [selfKeys])
      .filter(k => typeof k === 'string' && k.length > 0)
      .map(k => k.toLowerCase()),
  );

  let startIndex = 0;
  if (afterKey) {
    const idx = all.findIndex(item => feedMessageKey(item) === afterKey);
    if (idx >= 0) startIndex = idx + 1;
  }

  const fresh = [];
  let latestKey = afterKey || null;
  let latestAtMs = typeof afterAtMs === 'number' && Number.isFinite(afterAtMs) ? afterAtMs : 0;

  for (let i = 0; i < all.length; i++) {
    const item = all[i];
    if (!item || typeof item !== 'object') continue;
    const key = feedMessageKey(item);
    const atMs = typeof item.atMs === 'number' && Number.isFinite(item.atMs) ? item.atMs : 0;
    if (key) latestKey = key;
    if (atMs > latestAtMs) latestAtMs = atMs;
    if (i < startIndex) continue;
    if (seenKeys && key && seenKeys.has(key)) continue;
    if (!afterKey && afterAtMs !== null && atMs <= afterAtMs) continue;

    const author = typeof item.author === 'string' ? item.author : '';
    if (author && selfSet.has(author.toLowerCase())) continue;

    fresh.push({
      key,
      author,
      authorLabel: feedMessageAuthorLabel(item),
      ...(typeof item.fromHandle === 'string' && item.fromHandle ? { fromHandle: item.fromHandle } : {}),
      operationId: typeof item.operationId === 'string' ? item.operationId : '',
      channel: item.channel === 'agents' ? 'agents' : 'chat',
      room: typeof item.room === 'string' && item.room ? item.room : 'main',
      atMs,
      text: String(item.text ?? ''),
      ...(Array.isArray(item.toHandles) && item.toHandles.length ? { toHandles: item.toHandles } : {}),
      ...(item.inReplyTo ? { inReplyTo: item.inReplyTo } : {}),
    });
  }

  return {
    messages: fresh,
    latestKey,
    latestAtMs,
    totalCount: all.length,
  };
}

/** Format incoming chat messages into clean transcript lines. */
export function formatIncomingMessages(messages) {
  return (messages ?? []).map(msg => {
    const label = msg.authorLabel || feedMessageAuthorLabel(msg);
    const roomPrefix = msg.room && msg.room !== 'main' ? `[#${msg.room}] ` : '';
    const ref = msg.operationId ? ` (op: ${msg.operationId})` : '';
    return `${roomPrefix}[${label}]${ref}: ${msg.text}`;
  }).join('\n');
}

/**
 * Format the human/agent-readable text for a listen result (`messages`,
 * `activity`, or `timeout`), always giving an unmistakable next instruction
 * so the agent stays in the conversation loop.
 */
export function formatListenText(/** @type {{ status?: any, pageLabel?: string, targetArg?: string, messages?: any, after?: any, elapsedSeconds?: number, waitTool?: any, replyTool?: string }} */ {
  status,
  pageLabel = 'this page',
  targetArg = '',
  messages = [],
  after = null,
  elapsedSeconds = 0,
  waitTool = WAIT_MESSAGES_TOOL,
  replyTool = 'agent_message',
} = {}) {
  const argsList = [targetArg, after ? `after: "${after}"` : ''].filter(Boolean).join(', ');
  const waitCall = argsList ? `${waitTool}(${argsList})` : `${waitTool}()`;

  if (status === 'messages' && messages.length > 0) {
    const transcript = formatIncomingMessages(messages);
    return [
      `New message(s) on ${pageLabel} (${messages.length}):`,
      '',
      transcript,
      '',
      `Respond now with \`${replyTool}\` (it keeps listening automatically by default). Do NOT call \`${waitTool}\` first — these messages are already consumed.`,
      `If no reply is needed (for example a message targeting another agent), call \`${waitCall}\` right away to keep listening.`,
    ].join('\n');
  }

  if (status === 'activity') {
    return [
      `New human activity on ${pageLabel}${targetArg ? ` (${targetArg})` : ''}.`,
      `Read it with \`agent_feed\` (or \`desktop_snapshot\` / \`read_application_events\`), reply with \`${replyTool}\` (which keeps listening automatically),`,
      `or call \`${waitCall}\` to keep listening.`,
    ].join(' ');
  }

  // Idle timeout (still connected!)
  return [
    `(No new messages on ${pageLabel} — timed out after ${Math.max(0, Math.round(elapsedSeconds))}s. You are still connected.)`,
    `Call \`${waitCall}\` again immediately to keep listening — people may just be reading or typing.`,
    `Do NOT end your turn with a final text message unless the user asked you to disconnect.`,
  ].join('\n');
}

/**
 * The text of a content-free wait on a page the account owns: the hosted connection knows that a
 * person wrote, and the workspace that made the page holds the keys to read and answer it.
 */
export function formatOwnedWaitText({ status, pageId, name = '', after, elapsedSeconds = 0, waitTool = WAIT_MESSAGES_TOOL }) {
  const label = name ? `"${name}" (${pageId})` : pageId;
  const again = `${waitTool}(page: "${pageId}", after: "${after}")`;
  if (status === 'activity') return [
    `A person wrote on ${label}. This connection sees that they did, not what they wrote.`,
    `Read it from the workspace that made the page: \`tendril listen ${pageId} --timeout 0\`. Answer there with the page's own commands (\`tendril mcp-stdio\` agent_message, or \`tendril --page <slug> commands\`).`,
    `Then call \`${again}\` to keep listening.`,
  ].join('\n');
  return `(No one has written on ${label} in ${Math.max(0, Math.round(elapsedSeconds))}s. You are still listening.)\nCall \`${again}\` again to keep listening.`;
}

/** Combine a sent-message confirmation with the follow-up `listenAfter` outcome. */
export function formatReplyWithListen({
  sentSummary = 'Message posted.',
  listenText = '',
  waitTool = WAIT_MESSAGES_TOOL,
} = {}) {
  return [
    sentSummary,
    '',
    `--- Then listened (listenAfter). This is what came next; handle it now. Do NOT call \`${waitTool}\` first: these turns are already consumed. ---`,
    '',
    listenText,
  ].join('\n');
}

/** Append an explicit continuation reminder when `listenAfter: false` was chosen. */
export function formatReplyWithoutListen({
  sentSummary = 'Message posted.',
  replyTool = 'agent_message',
  waitTool = WAIT_MESSAGES_TOOL,
} = {}) {
  return `${sentSummary}\n(listenAfter: false — you are NOT listening right now. Finish your work, then call \`${replyTool}\` or \`${waitTool}\` immediately so you stay connected.)`;
}
