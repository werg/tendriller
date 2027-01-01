import { defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import type { ApplicationInputSchema } from '@chronolog/peer-session/browser';
import { principalOf } from '@chronolog/peer-session/canonical';
import type { PagePresence } from '@tendriller/core/presence';
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import { pinApplicationInterface } from './pinned-interface.ts';
import { retainedFeedInput, forkResourcesInput } from './retained-feed.ts';
import type { RetainedEvent } from './retained-feed.ts';
import agentPipeProgram from './programs/agent-pipe-source.ts';
import { agentCardOf, presenceAgents, presenceOf } from './presence.ts';
import type { AgentCard, AgentWorker, PresenceHolder } from './presence.ts';

// Multi-agent Chronolog communication pipe.
// Use the authenticated event.author, never a claimed author in an input.
/** A bounded string schema, as the application schema language states it (`type` stays the literal). */
const str = (minLength: number, maxLength: number): { readonly type: 'string'; readonly minLength: number; readonly maxLength: number } =>
  ({ type: 'string', minLength, maxLength });
const signingKey = { anyOf: [{ type: 'string', minLength: 64, maxLength: 64 }, { type: 'string', minLength: 3904, maxLength: 3904 }] } as const satisfies ApplicationInputSchema;
const targetItem = { type: 'string', minLength: 1, maxLength: 3904 } as const satisfies ApplicationInputSchema;

export const agentRequestTopics = Object.freeze(['agent/message'] as const);
export const agentEventTopics = Object.freeze(['agent/message', 'agent/receipt'] as const);
export const agentBusTopics = agentRequestTopics;

/** Normalize a 3904-char hex or 1952-byte base64url/base64 ML-DSA-65 public key to lowercase hex. */
export function normalizePublicKeyHex(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^[a-f0-9]{3904}$/iu.test(trimmed)) return trimmed.toLowerCase();
  if (/^[A-Za-z0-9+/_-]{2603,2604}={0,2}$/u.test(trimmed)) {
    try {
      const b64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      let bytes: Uint8Array;
      if (typeof Buffer === 'function') {
        bytes = Buffer.from(padded, 'base64');
      } else {
        const bin = atob(padded);
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      }
      if (bytes.length !== 1952) return null;
      let hex = '';
      for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
      return hex;
    } catch { return null; }
  }
  return null;
}

/** Normalize a 64-char hex Chronolog 0.4.0 PrincipalId or 3904-char hex / base64url ML-DSA-65 public key. */
export function normalizeAuthorHex(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^[a-f0-9]{64}$/iu.test(trimmed)) return trimmed.toLowerCase();
  return normalizePublicKeyHex(trimmed);
}

/**
 * Whether two author identifiers name the same device, matching a 64-hex Chronolog 0.4.0 principal
 * id against a 3904-hex or base64url ML-DSA-65 public key.
 */
export function sameAuthor(a: unknown, b: unknown): boolean {
  const na = normalizeAuthorHex(a), nb = normalizeAuthorHex(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const pidA = na.length === 3904 ? principalOf(na) : na;
  const pidB = nb.length === 3904 ? principalOf(nb) : nb;
  return pidA === pidB;
}

/** The reactions a message can carry (one per signer per emoji). */
export const AGENT_REACTIONS = Object.freeze(['👍', '❤️', '😂', '🎉', '👀', '✅', '🙏', '🚀'] as const);
const messageRef = { messageAuthor: signingKey, messageOperationId: str(1, 512) } as const;

const agentMessageInput = {
  type: 'object',
  properties: {
    channel: { type: 'string', enum: ['chat', 'agents'] },
    room: str(1, 64),
    fromHandle: str(1, 32),
    to: { type: 'array', items: targetItem, maxItems: 32 },
    toHandles: { type: 'array', items: str(1, 32), maxItems: 32 },
    text: str(1, 8000),
    data: { type: 'string', maxLength: 16384 },
    attachments: {
      type: 'array',
      maxItems: 16,
      items: {
        type: 'object',
        properties: {
          contentId: str(1, 128),
          name: str(1, 200),
          mime: str(1, 128),
          size: { type: 'integer', minimum: 0, maximum: 500_000_000 },
        },
        required: ['contentId', 'name', 'mime'],
        additionalProperties: false,
      },
    },
    inReplyTo: {
      type: 'object',
      properties: { author: signingKey, operationId: str(1, 512) },
      required: ['author', 'operationId'],
      additionalProperties: false,
    },
    ask: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['approval', 'question'] },
        id: str(1, 128),
        title: str(1, 300),
        options: { type: 'array', maxItems: 8, items: str(1, 80) },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    relay: {
      type: 'object',
      properties: { handle: { type: 'string', pattern: '^[a-z][a-z0-9_-]{1,31}$' }, label: str(1, 64) },
      required: ['handle'],
      additionalProperties: false,
    },
    file: {
      type: 'object',
      properties: {
        name: str(3, 64),
        content: str(1, 10240),
        language: str(1, 32),
      },
      required: ['name', 'content'],
      additionalProperties: false,
    },
    hopCount: { type: 'integer', minimum: 0, maximum: 16 },
    expectReply: { type: 'boolean' },
    replyToUser: { type: 'boolean' },
  },
  required: ['channel', 'to', 'text'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const agentReceiptInput = {
  type: 'object',
  properties: {
    ...messageRef,
    runId: str(1, 128),
    state: { type: 'string', enum: ['seen', 'thinking', 'done', 'error'] },
  },
  required: ['messageAuthor', 'messageOperationId', 'runId', 'state'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const agentReactionInput = {
  type: 'object',
  properties: { ...messageRef, emoji: { type: 'string', enum: AGENT_REACTIONS }, active: { type: 'boolean' } },
  required: ['messageAuthor', 'messageOperationId', 'emoji', 'active'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const agentDecideInput = {
  type: 'object',
  properties: { ...messageRef, decision: str(1, 2000), note: str(1, 2000) },
  required: ['messageAuthor', 'messageOperationId', 'decision'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const agentRoomInput = {
  type: 'object',
  properties: { room: str(1, 64), hushed: { type: 'boolean' }, note: str(1, 300) },
  required: ['room', 'hushed'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

export const agentRequestCommands = Object.freeze({
  agentMessage: defineCommand({
    description: 'Post a durable message to a room (`chat`) or the agent backchannel (`agents`). `inReplyTo` threads it; `ask` makes it a question or approval for people; `relay` marks a copy of a model answer the signer relays; `file` carries one reviewable text file.',
    input: agentMessageInput,
    topic: 'agent/message', command: 'agentMessage',
  }),
  agentReceipt: defineCommand({
    description: 'Record a durable seen/thinking/done receipt for an agent message.',
    input: agentReceiptInput,
    topic: 'agent/message', command: 'agentReceipt',
  }),
  agentReaction: defineCommand({
    description: 'Set or clear one reaction on a message (one per signer and emoji).',
    input: agentReactionInput,
    topic: 'agent/message', command: 'agentReaction',
  }),
  agentDecide: defineCommand({
    description: 'Answer an ask (people only). The first decision in log order wins; an approval takes one of its options. The answer is also posted as a reply to the asker.',
    input: agentDecideInput,
    topic: 'agent/message', command: 'agentDecide',
  }),
  agentRoom: defineCommand({
    description: 'Hush or resume agents in a room, or in every room with `*` (people only). Agents cannot post in a hushed room.',
    input: agentRoomInput,
    topic: 'agent/message', command: 'agentRoom',
  }),
});

export const agentBusCommands = agentRequestCommands;

/** Which message: its signer's key and the operation id it was submitted under. */
export interface MessageRef {
  author: string;
  operationId: string;
}

/** A question or approval for people, as the feed states it. */
export interface ChatAsk {
  kind: 'approval' | 'question';
  id?: string;
  title?: string;
  options: string[];
}

/** The first decision on an ask. */
export interface AskDecision {
  messageAuthor: string;
  messageOperationId: string;
  decision: string;
  note?: string;
  askId?: string;
  author: string;
  atMs: number | null;
}

/** One message of the feed (`projectAgentFeed` in programs/agent-pipe-source.ts). */
export interface AgentMessage {
  /** The signer's key. */
  author: string;
  operationId: string;
  eventId: string;
  atMs: number | null;
  channel: 'chat' | 'agents';
  room: string;
  fromHandle?: string;
  to: string[];
  toHandles?: string[];
  text: string;
  data?: string;
  attachments?: { contentId: string; name: string; mime: string; size?: number }[];
  inReplyTo?: MessageRef;
  ask?: ChatAsk;
  relay?: { handle: string; label?: string };
  file?: { name: string; content: string; language?: string };
  hopCount: number;
  expectReply: boolean;
  replyToUser: boolean;
  reactions?: { emoji: string; authors: string[] }[];
  /** The first decision on `ask`. */
  decision?: AskDecision;
}

export interface AgentReceipt {
  author: string;
  runId: string;
  state: 'seen' | 'thinking' | 'done' | 'error';
  atMs: number | null;
}

export interface RoomControl {
  hushed: boolean;
  author: string;
  atMs: number | null;
  note?: string;
}

/** The `agentFeed` query's result; `receipts` is keyed `author:operationId`, `controls` by room (`*` is every room). */
export interface AgentFeed {
  messages: AgentMessage[];
  activity: AgentMessage[];
  rooms: Record<string, AgentMessage[]>;
  receipts: Record<string, AgentReceipt[]>;
  asks: (AgentMessage & { ask: ChatAsk })[];
  controls: Record<string, RoomControl>;
}

/** One agent of a page roster. */
export interface RosterAgent {
  handle: string;
  id?: string;
  /** `hosted-mcp` for an agent the host answers for. */
  kind?: string;
  public_key?: string;
  publicKey?: string;
  is_primary?: boolean;
  isPrimary?: boolean;
}

export interface AgentRoster {
  agents?: readonly RosterAgent[];
  primary_agent_id?: string | null;
  primaryId?: string | null;
}

/** What `watchAgentsPresence` knows of one signer. An enrolled signer that never announced is `unknown`, with only the first two fields. */
export interface AgentLiveState {
  enrolled: boolean;
  state: 'online' | 'busy' | 'stopped' | 'offline' | 'unknown';
  chatReceiverActive?: boolean;
  handle?: string;
  bio?: string;
  capabilities?: string[];
  isPrimary?: boolean;
  wake?: 'live' | 'turn' | 'inbox';
  route?: string;
  routeReachable?: boolean;
  idleWakeVerified?: boolean;
  detail?: string;
  consumers?: { consumerId: string; role: string; topics: string[]; state: 'listening' | 'busy' | 'stopped' }[];
  lastSeenAt?: number;
  stoppedAt?: number | null;
}

export type DeliveryState = 'sending' | 'delivered' | 'seen' | 'thinking' | 'answered' | 'error';

export interface AddressingResult {
  to: string[];
  toHandles: string[];
  handles: string[];
  explicit: boolean;
  broadcast: boolean;
}

export interface AskItem {
  readonly id: string;
  readonly ref: Readonly<{ messageAuthor: string; messageOperationId: string }>;
  readonly kind: ChatAsk['kind'];
  readonly title: string;
  readonly detail: string | null;
  readonly options: string[];
  readonly room: string;
  readonly fromHandle: string | null;
  readonly requestedBy: string;
  readonly requestedAt: number | null;
  readonly decision: string | null;
  readonly note: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
}

export interface DeliveryPromise {
  readonly mode: 'unknown' | 'offline' | 'live' | 'turn' | 'inbox';
  readonly label: string;
  readonly detail: string;
}

export interface ParseAddressingOptions {
  extraAgents?: readonly RosterAgent[];
  allowUnknownHandles?: boolean;
}

export interface ShouldAgentRespondOptions {
  selfPublicKey?: unknown;
  selfHandle?: string | null;
  roster?: AgentRoster | readonly RosterAgent[] | null;
  rooms?: readonly string[] | null;
  maxHops?: number;
  controls?: Readonly<Record<string, RoomControl>> | null;
}

export interface AskPeopleOptions {
  id?: string;
  options?: readonly string[];
  detail?: string;
  room?: string;
  fromHandle?: string;
}

export interface UnconfirmedChatDeliveryOptions {
  roster?: AgentRoster | null;
  liveMap?: Readonly<Record<string, AgentLiveState>> | null;
  feed?: Partial<AgentFeed> | null;
  firstObservedAt?: number;
  now?: number;
}

const refKey = (author: string, operationId: string): string => `${author}:${operationId}`;

/** One coherent materialized snapshot of chat messages, rooms, agent backchannel activity, and receipts. */
export function readAgentFeed(
  view: { query: (topic: string, request: { query: 'agentFeed'; arguments: null }) => unknown },
  { topic = 'agent/message' }: { topic?: string } = {},
): Promise<AgentFeed> {
  return view.query(topic, { query: 'agentFeed', arguments: null }) as Promise<AgentFeed>;
}

export interface RetainedFeedPage {
  events: RetainedEvent[];
  cursor: string;
  hasMore: boolean;
}

const agentFeedInput = {
  anyOf: [{ type: 'null' }, { type: 'object', properties: {}, additionalProperties: false }],
} as const satisfies ApplicationInputSchema;

export const agentRequestQueries = Object.freeze({
  agentFeed: defineQuery<typeof agentFeedInput, AgentFeed>({
    description: 'Read materialized chat messages, named rooms, agent backchannel activity, and receipts.',
    input: agentFeedInput,
    topic: 'agent/message', query: 'agentFeed',
  }),
});

export const agentBusQueries = agentRequestQueries;
export const agentProgramQueries = Object.freeze({
  ...agentRequestQueries,
  feed: defineQuery<typeof retainedFeedInput, RetainedFeedPage>({ topic: 'agent/message', query: 'feed', description: 'Read an ordered page from the retained event feed.', input: retainedFeedInput }),
  forkResources: defineQuery<typeof forkResourcesInput, string[]>({ topic: 'agent/message', query: 'forkResources', description: 'Content references retained by the selected agent message topic.', input: forkResourcesInput }),
});
export const AGENT_PIPE_REDUCER_SOURCE = pinApplicationInterface(agentPipeProgram, {
  topic: 'agent/message', commands: agentRequestCommands, queries: agentProgramQueries,
});

const rosterAgents = (roster: AgentRoster | readonly RosterAgent[] | null | undefined): readonly RosterAgent[] =>
  Array.isArray(roster) ? roster : ((roster as AgentRoster | null | undefined)?.agents ?? []);

/** Parse @handle, @all, and spoken prefixes ("Hey <handle>, ...") against the page roster and active session handles. */
export function parseAddressing(
  text: string | null | undefined,
  roster: AgentRoster | readonly RosterAgent[] | null | undefined,
  { extraAgents = [], allowUnknownHandles = false }: ParseAddressingOptions = {},
): AddressingResult {
  const source = String(text ?? '');
  const baseAgents = rosterAgents(roster);
  const agents = [...baseAgents, ...(Array.isArray(extraAgents) ? extraAgents : [])];
  const byHandle = new Map<string, RosterAgent>();
  for (const a of agents) {
    const h = String(a?.handle ?? '').toLowerCase();
    if (h && !byHandle.has(h)) byHandle.set(h, a);
  }
  const to: string[] = [];
  const toHandles: string[] = [];
  const handles: string[] = [];
  let broadcast = false;

  const addHandle = (raw: string | undefined): void => {
    const h = String(raw ?? '').toLowerCase();
    if (!h) return;
    if (h === 'all' || h === 'everyone') {
      broadcast = true;
      return;
    }
    const agent = byHandle.get(h);
    if (!agent) {
      if (allowUnknownHandles && /^[a-z][a-z0-9_-]{1,31}$/u.test(h) && !toHandles.includes(h)) {
        toHandles.push(h);
        handles.push(h);
      }
      return;
    }
    if (!toHandles.includes(h)) {
      toHandles.push(h);
      handles.push(agent.handle);
    }
    const key = normalizeAuthorHex(agent.public_key ?? agent.publicKey);
    if (key && !to.includes(key)) {
      to.push(key);
    }
  };

  for (const match of source.matchAll(/(?:^|[\s([{"'])@([a-z][a-z0-9_-]{1,31})\b/gi)) {
    addHandle(match[1]);
  }
  const voiceLead = /^(?:hey|hi|ok|okay|ask|tell|yo)\s+([a-z][a-z0-9_-]{1,31})(?:[,:\s]|$)/i.exec(source.trim());
  if (voiceLead) addHandle(voiceLead[1]);

  if (broadcast) {
    return { to: ['*'], toHandles: ['*'], handles: ['*'], explicit: true, broadcast: true };
  }
  return { to, toHandles, handles, explicit: to.length > 0 || toHandles.length > 0, broadcast: false };
}

/** Resolve an asserted handle against bindings owned by the signed message author. */
export function verifiedAgentHandle(
  message: { fromHandle?: unknown; author?: unknown } | null | undefined,
  agents: readonly RosterAgent[] = [],
  aliases: readonly RosterAgent[] = [],
): string | null {
  const claimed = typeof message?.fromHandle === 'string' ? message.fromHandle.toLowerCase() : null;
  const author = normalizeAuthorHex(message?.author);
  if (!claimed || !author) return null;
  const matches = (agent: RosterAgent): boolean => String(agent.handle ?? '').toLowerCase() === claimed;
  const roster = agents.filter(matches);
  const candidates = roster.length ? roster : aliases.filter(matches);
  if (!candidates.length || !candidates.every(agent => sameAuthor(agent.public_key ?? agent.publicKey, author))) return null;
  return claimed;
}

/**
 * Deterministic multi-agent response policy (cross-machine & multi-session on one machine):
 * - Never reply to own messages (compares `fromHandle` when sharing a workspace key, else `author` key).
 * - Stop when `expectReply === false` or `hopCount >= maxHops`.
 * - Broadcast (`*`) triggers every agent.
 * - Explicit `toHandles` triggers ONLY matching `@handle` agents (never wakes siblings sharing the same workspace key!).
 * - Explicit `to` key list (when `toHandles` is absent) triggers ONLY listed keys (primary steps back).
 * - General `chat` message (`to.length === 0 && toHandles.length === 0`) triggers ONLY the primary agent in subscribed rooms.
 * - Unaddressed `agents` backchannel message does not trigger automatic replies.
 */
export function shouldAgentRespond(
  message: Partial<AgentMessage> | null | undefined,
  { selfPublicKey, selfHandle, roster, rooms = null, maxHops = 5, controls = null }: ShouldAgentRespondOptions = {},
): boolean {
  const selfHex = normalizeAuthorHex(selfPublicKey);
  if (!message || !selfHex) return false;
  // An ask is for people, and its answer comes back as a reply addressed to the asker
  if (message.ask) return false;
  // People hushed agents in this room: the reducer would refuse a reply there anyway
  if (message.channel !== 'agents' && roomHushed(controls, message.room ?? 'main')) return false;
  const authorHex = normalizeAuthorHex(message.author) ?? message.author;
  const cleanSelfHandle = selfHandle ? String(selfHandle).toLowerCase() : null;
  const agents = rosterAgents(roster);
  const msgFromHandle = verifiedAgentHandle(message, agents);
  if (sameAuthor(authorHex, selfHex) && (!msgFromHandle || !cleanSelfHandle || msgFromHandle === cleanSelfHandle)) return false;
  if (message.expectReply === false) return false;
  const hopCount = typeof message.hopCount === 'number' ? message.hopCount : 0;
  if (hopCount >= maxHops) return false;

  const toHandles = Array.isArray(message.toHandles) ? message.toHandles.map(h => String(h).toLowerCase()) : [];
  const to = Array.isArray(message.to) ? message.to : [];
  if (toHandles.includes('*') || to.includes('*')) return true;
  if (toHandles.length > 0) {
    if (cleanSelfHandle) return toHandles.includes(cleanSelfHandle) && (!to.length || to.some(entry => sameAuthor(entry, selfHex)));
    // If the caller did not supply selfHandle, fall back to key match if keys were also attached.
    return to.some(entry => sameAuthor(entry, selfHex));
  }
  if (to.length > 0) return to.some(entry => sameAuthor(entry, selfHex));

  // Unaddressed message: never auto-wake on agents backchannel, and respect optional room subscriptions.
  if (message.channel === 'agents') return false;
  if (Array.isArray(rooms) && rooms.length > 0) {
    const msgRoom = message.room ?? 'main';
    if (!rooms.includes(msgRoom)) return false;
  }
  const listed = Array.isArray(roster) ? null : (roster as AgentRoster | null | undefined);
  const primaryId = listed?.primary_agent_id ?? listed?.primaryId ?? null;
  const selfEntry = agents.find(a => {
    const entryHex = normalizeAuthorHex(a.public_key ?? a.publicKey);
    return sameAuthor(entryHex, selfHex)
      || (Boolean(cleanSelfHandle) && String(a.handle ?? '').toLowerCase() === cleanSelfHandle);
  });
  if (!selfEntry) return false;
  if (primaryId) return selfEntry.id === primaryId;
  return Boolean(selfEntry.is_primary ?? selfEntry.isPrimary);
}

/** Whether people hushed agents in `room` (the feed's `controls`; `*` covers every room). */
export function roomHushed(
  controls: Readonly<Record<string, Partial<RoomControl>>> | null | undefined,
  room = 'main',
): boolean {
  if (!controls || typeof controls !== 'object') return false;
  const own = controls[room], all = controls['*'];
  if (own && all) return (own.atMs ?? 0) >= (all.atMs ?? 0) ? own.hushed === true : all.hushed === true;
  return (own ?? all)?.hushed === true;
}

/** Open asks (questions and approvals for people) in a feed, oldest first. */
export const openAsks = (feed: Partial<AgentFeed> | null | undefined): (AgentMessage & { ask: ChatAsk })[] =>
  (feed?.asks ?? []).filter(ask => !ask.decision);

/** An ask is a conversation message for people: the title is its question, the detail its text. */
export const askPeople = <T>(
  submit: (command: 'agentMessage', args: Record<string, unknown>) => Promise<T>,
  kind: ChatAsk['kind'],
  title: string,
  { id, options, detail, room, fromHandle }: AskPeopleOptions = {},
): Promise<{ id: string | undefined; op: T }> => submit('agentMessage', {
  channel: 'chat', to: [], text: String(detail || title).slice(0, 8000),
  ask: { kind, id, title: String(title).slice(0, 300), ...(options ? { options } : {}) },
  ...(room && room !== 'main' ? { room } : {}), ...(fromHandle ? { fromHandle } : {}),
}).then(op => ({ id, op }));

/**
 * Stored is not received: whether a person's sent chat message still has no confirmed listener
 * after a 10 s grace (no addressed live worker with an active chat receiver, no receipt, no reply).
 */
export function unconfirmedChatDelivery(
  message: (Partial<AgentMessage> & { author: string; operationId: string }) | null | undefined,
  { roster, liveMap, feed, firstObservedAt, now = Date.now() }: UnconfirmedChatDeliveryOptions,
): boolean {
  const ageAnchor = Number.isSafeInteger(message?.atMs) ? message?.atMs : firstObservedAt;
  if (!message || message.expectReply === false || typeof ageAnchor !== 'number' || !Number.isSafeInteger(ageAnchor)
    || now - ageAnchor < 10_000 || messageDelivery(message, feed) !== 'delivered') return false;
  return !(roster?.agents ?? []).some(agent => {
    const key = normalizeAuthorHex(agent.public_key);
    const pid = key?.length === 3904 ? principalOf(key) : key;
    const worker = (pid ? liveMap?.[pid] : null) ?? (key ? liveMap?.[key] : null);
    return worker?.enrolled === true && worker.chatReceiverActive === true
      && shouldAgentRespond(message, { selfPublicKey: pid ?? key, selfHandle: agent.handle, roster });
  });
}

/**
 * Every ask in a feed as one item a page renders (Needs you): its question, options, who asked and
 * when, and its decision once a person answered. `ref` is what `agentDecide` takes.
 */
export function askItems(feed: Partial<AgentFeed> | null | undefined): AskItem[] {
  return (feed?.asks ?? []).map(ask => {
    const title = ask.ask.title ?? (ask.text.split('\n')[0] ?? '').slice(0, 300);
    // The message text repeats the title as its first line; the detail is what follows.
    const rest = ask.text.startsWith(title) ? ask.text.slice(title.length).trim() : ask.text.trim();
    return Object.freeze({
      id: ask.ask.id ?? ask.operationId,
      ref: Object.freeze({ messageAuthor: ask.author, messageOperationId: ask.operationId }),
      kind: ask.ask.kind, title, detail: rest || null,
      options: ask.ask.options, room: ask.room, fromHandle: ask.fromHandle ?? null,
      requestedBy: ask.author, requestedAt: ask.atMs,
      decision: ask.decision?.decision ?? null, note: ask.decision?.note ?? null,
      decidedBy: ask.decision?.author ?? null, decidedAt: ask.decision?.atMs ?? null,
    });
  });
}

/** Labels for a sent message's progress, from receipts and replies (`messageDelivery`). */
export const DELIVERY_LABELS: Readonly<Record<DeliveryState, string>> = Object.freeze({
  sending: 'Sending…',
  delivered: 'Sent',
  seen: 'Seen',
  thinking: 'Working…',
  answered: 'Answered',
  error: 'Not sent',
});

/**
 * What sending this agent a message does now, from its live card (`watchAgentsPresence`): one of
 * `live` (a verified receiver puts it into the running conversation), `turn` (read when its
 * current turn ends), `inbox` (read when someone asks it to check), `offline` (nothing is
 * listening; the message waits) or `unknown`. `wake: 'live'` without verified idle wake evidence
 * is shown as `turn`: the agent declares how it can be reached, evidence decides what is promised.
 */
export function deliveryPromise(live: Partial<AgentLiveState> | null | undefined): DeliveryPromise {
  if (!live || live.state === 'unknown') return Object.freeze({ mode: 'unknown', label: 'Status unknown', detail: 'This agent has not reported how it receives messages.' });
  if (live.state === 'stopped' || live.state === 'offline') return Object.freeze({ mode: 'offline', label: 'Away', detail: 'Nothing is listening now. Your message is kept and read when the agent is back.' });
  const wake = live.wake ?? (live.chatReceiverActive ? 'turn' : 'inbox');
  if (wake === 'live' && live.idleWakeVerified !== false) return Object.freeze({ mode: 'live', label: 'Live', detail: 'Your message reaches the running conversation now.' });
  if (wake === 'live' || wake === 'turn') return Object.freeze({ mode: 'turn', label: 'Next turn', detail: 'The agent reads your message when its current turn ends.' });
  return Object.freeze({ mode: 'inbox', label: 'When asked', detail: 'The agent reads messages when someone asks it to check its inbox.' });
}

/** Determine delivery status of a user message from receipts and replies. */
export function messageDelivery(
  message: { author?: string; operationId?: string } | null | undefined,
  feed: Partial<AgentFeed> | null | undefined,
): DeliveryState {
  if (!message) return 'delivered';
  // A signer cannot acknowledge or answer its own message on someone else's behalf.
  const replies = [...(feed?.messages ?? []), ...(feed?.activity ?? [])].filter(m => m.author !== message.author
    && m.inReplyTo?.author === message.author && m.inReplyTo?.operationId === message.operationId);
  if (replies.length > 0) return 'answered';
  const list = (feed?.receipts?.[refKey(String(message.author), String(message.operationId))] ?? []).filter(r => r.author !== message.author);
  if (list.some(r => r.state === 'done')) return 'answered';
  if (list.some(r => r.state === 'thinking')) return 'thinking';
  if (list.some(r => r.state === 'seen')) return 'seen';
  return 'delivered';
}

// ---------------------------------------------------------------- Agent Cards & Streams
// An agent's card rides the page's one presence (helpers/presence.ts): the `agent` section of the
// agent device's signed presence, with one entry per worker. Streaming reply previews travel over
// session.signals. Neither writes a durable Chronolog record, so idle agents never consume history.

const STREAM_TOPIC = 'agent/stream';
export const AGENT_INTERRUPT_TOPIC = 'agent/interrupt';

/** The parts of a page session these helpers use. */
export interface AgentPresenceSession extends PresenceHolder {
  signal?: AbortSignal;
  members?: () => unknown;
  signals?: Pick<LogApplicationSession['signals'], 'send' | 'subscribe'>;
}

/** A reply being written, as its author streams it. */
export interface AgentReplyPreview {
  id: string;
  author: string;
  senderHandle?: string;
  messageAuthor: string;
  messageOperationId: string;
  text: string;
  atMs: number;
}

export type { AgentCard, AgentWorker };
type CardFields = Omit<AgentCard, 'workers'>;

interface AgentRegistry {
  workers: Map<string, AgentWorker>;
  active: Set<string>;
  card: Partial<CardFields>;
}

export interface AnnounceAgentPresenceOptions {
  consumerId?: string;
  role?: string;
  topics?: readonly string[];
  state?: AgentWorker['state'];
  handle?: string;
  bio?: string;
  capabilities?: readonly string[];
  isPrimary?: boolean;
  wake?: AgentCard['wake'];
  route?: string;
  routeReachable?: boolean;
  idleWakeVerified?: boolean;
  detail?: string;
  signal?: AbortSignal;
}

export interface WatchAgentsPresenceOptions {
  onChange?: (agents: Record<string, AgentLiveState>) => void;
  signal?: AbortSignal;
}

export interface StreamAgentReplyOptions {
  messageAuthor: string;
  messageOperationId: string;
  handle?: string;
  text?: string;
  delta?: string;
  room?: string;
  seq?: number;
  status?: 'streaming' | 'thinking' | 'interrupted';
  interrupted?: boolean;
  done?: boolean;
  topic?: string;
  signal?: AbortSignal;
}

export interface AgentInterruptEvent {
  readonly author: string;
  readonly streamId?: string;
  readonly messageAuthor?: string;
  readonly messageOperationId?: string;
  readonly room: string;
  readonly reason: 'user_speech' | 'wake' | 'user_stop';
  readonly spokenChars?: number;
  readonly atMs: number;
}

export interface WatchAgentInterruptsOptions {
  messageOperationId?: string;
  room?: string;
  topic?: string;
  onInterrupt?: (event: AgentInterruptEvent) => void;
  signal?: AbortSignal;
}

export interface AgentReplyStreamerOptions {
  messageAuthor: string;
  messageOperationId: string;
  handle?: string;
  room?: string;
  /** Minimum ms between ephemeral stream frames (default 80 ms). */
  throttleMs?: number;
  topic?: string;
  signal?: AbortSignal;
}

export interface WatchAgentStreamsOptions {
  peer?: string;
  topic?: string;
  onChange?: (previews: AgentReplyPreview[]) => void;
  signal?: AbortSignal;
}

export interface EvaluateFailoverOptions<M extends { sentAtMs?: number }> {
  roster?: AgentRoster | null;
  liveMap?: Readonly<Record<string, Partial<AgentLiveState>>>;
  online?: boolean;
  lastPendingUserMessage?: M | null;
  primaryOfflineSinceMs?: number | null;
  now?: number;
  offlineThresholdMs?: number;
  unackThresholdMs?: number;
}

export interface FailoverResult<M extends { sentAtMs?: number }> {
  reason: 'stopped' | 'unacknowledged' | 'offline';
  primary: RosterAgent;
  backup: RosterAgent;
  backups: RosterAgent[];
  lastPendingUserMessage: M | null;
}

const presenceText = (value: unknown, limit = 128): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
const presenceStates = new Set<string>(['listening', 'busy', 'stopped']);
// `routeReachable` only says the worker's delivery route answered a read-only status probe;
// `idleWakeVerified` says the worker holds durable evidence that a notice delivered to an idle
// conversation started a follow-up turn that completed. Only the latter means an idle agent wakes.
// `wake` declares how a message reaches the agent's conversation: `live`, `turn` or `inbox` (deliveryPromise).
const CARD_FIELDS = ['handle', 'bio', 'capabilities', 'isPrimary', 'wake', 'route', 'routeReachable', 'idleWakeVerified', 'detail'] as const;
const MAX_WORKERS = 8;
// One registry of workers per page presence: the `agent` section lists them all
const announcers = new WeakMap<PagePresence, AgentRegistry>();

function agentSection(presence: PagePresence): AgentRegistry {
  let entry = announcers.get(presence);
  if (!entry) announcers.set(presence, entry = { workers: new Map(), active: new Set(), card: {} });
  return entry;
}
const sectionOf = (registry: AgentRegistry) => ({
  ...registry.card,
  workers: [...registry.workers.values()].map(worker => ({ ...worker })),
});

const lifetimeOf = (session: { signal?: AbortSignal }, signal: AbortSignal | undefined) => {
  const stop = new AbortController();
  return {
    stop,
    lifetime: AbortSignal.any([stop.signal, signal, session.signal].filter((value): value is AbortSignal => value !== undefined)),
  };
};

function ended(lifetime: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (lifetime.aborted) resolve();
    else lifetime.addEventListener('abort', () => resolve(), { once: true });
  });
}

/**
 * Announce an Agent Card only from the actual message worker, after its first successful read.
 * Bind `signal` to that worker's lifetime, not the shared native page owner: a connected owner
 * alone does not mean anyone is handling messages. The card is part of this device's presence,
 * which Chronolog republishes and withdraws with the session: there is no announcement interval.
 */
export function announceAgentPresence(
  session: AgentPresenceSession,
  {
    consumerId = 'agent',
    role = 'agent',
    topics = ['chat'],
    state = 'listening',
    handle = '',
    bio = '',
    capabilities = ['chat'],
    isPrimary = false,
    wake = undefined,
    route = undefined,
    routeReachable = undefined,
    idleWakeVerified = undefined,
    detail = undefined,
    signal,
  }: AnnounceAgentPresenceOptions = {},
) {
  const presence = presenceOf(session);
  if (!presence) throw Error('AGENT_PRESENCE_SESSION_REQUIRED');
  const cardFrom = (value: Partial<Record<string, unknown>>): Partial<CardFields> =>
    Object.fromEntries(
      CARD_FIELDS
        .filter(field => value[field] !== undefined && !(field === 'detail' && value[field] === ''))
        .map(field => [field, field === 'capabilities' ? [...(value[field] as string[])] : value[field]]),
    ) as Partial<CardFields>;
  let card = cardFrom({ handle, bio, capabilities, isPrimary, wake, route, routeReachable, idleWakeVerified, detail });
  const selectedTopics = Array.isArray(topics) ? [...new Set(topics)] : topics;
  const worker: AgentWorker = { consumerId, role, topics: selectedTopics, state, startedAtMs: Date.now() };
  const registry = agentSection(presence);
  const check = (nextCard: Partial<CardFields>, nextWorker: AgentWorker) => {
    const workers = new Map(registry.workers).set(consumerId, nextWorker);
    if (workers.size > MAX_WORKERS) throw Error('AGENT_PRESENCE_WORKERS_FULL');
    const section = { ...registry.card, ...nextCard, workers: [...workers.values()] };
    if (!agentCardOf(section)) throw Error('AGENT_PRESENCE_OPTIONS_INVALID');
    // The card shares the device's 1 KiB presence with its other sections
    if (!presence.fits('agent', section)) throw Error('AGENT_PRESENCE_TOO_LARGE');
    return section;
  };
  if (!presenceText(consumerId, 96) || !presenceText(role, 32) || !presenceStates.has(state)) throw Error('AGENT_PRESENCE_OPTIONS_INVALID');
  // A worker restarted under its consumer id takes over its stopped entry
  if (registry.active.has(consumerId)) throw Error('AGENT_PRESENCE_WORKER_DUPLICATE');
  check(card, worker);
  const lifetime = AbortSignal.any([signal, session.signal].filter((value): value is AbortSignal => value !== undefined));
  let active = !lifetime.aborted;
  let closing: Promise<void> | undefined;
  const publish = (): Promise<void> => presence.set('agent', sectionOf(registry)).catch(() => { /* Offline: Chronolog republishes */ });
  if (active) {
    registry.active.add(consumerId);
    registry.workers.set(consumerId, worker);
    registry.card = { ...registry.card, ...card };
    void publish();
  }
  const close = (): Promise<void> => {
    if (closing) return closing;
    active = false;
    lifetime.removeEventListener('abort', onAbort);
    // The worker stays listed as stopped: observers see it stop rather than vanish
    if (registry.workers.get(consumerId) === worker) { worker.state = 'stopped'; registry.active.delete(consumerId); }
    closing = session.signal?.aborted ? Promise.resolve() : publish();
    return closing;
  };
  const onAbort = (): void => { void close(); };
  lifetime.addEventListener('abort', onAbort, { once: true });
  const done = ended(lifetime);

  return Object.freeze({
    setState(next: AgentWorker['state']): void {
      if (!presenceStates.has(next)) throw Error('AGENT_PRESENCE_STATE_INVALID');
      if (!active) return;
      worker.state = next;
      void publish();
    },
    updateCard(patch: Partial<CardFields>): void {
      const next = cardFrom({ ...card, ...patch });
      check(next, worker);
      card = next;
      if (!active) return;
      registry.card = { ...registry.card, ...card };
      void publish();
    },
    done,
    close,
  });
}

/**
 * Watch every agent's card on the page, from its presence. Each agent may run several workers;
 * it is online while any of its workers listens, busy while any is busy, stopped once all
 * stopped, and offline once its device went offline or its presence lapsed. Enrolled-but-silent
 * signers are reported `unknown` when authority is inspectable. This device's own workers are
 * included (from what it set itself).
 */
export function watchAgentsPresence(
  session: AgentPresenceSession,
  { onChange, signal }: WatchAgentsPresenceOptions = {},
) {
  const presence = presenceOf(session);
  if (!presence) throw Error('AGENT_PRESENCE_SESSION_REQUIRED');
  const { stop, lifetime } = lifetimeOf(session, signal);
  const seen = new Map<string, { card: Readonly<AgentCard>; lastSeenAt: number }>();
  let enrolledKeys = new Set<string>();
  const refreshAuthority = async (): Promise<void> => {
    try {
      // The page log's members (`session.members()`: in-process, or a forwarded promise on attached owners)
      const members = typeof session.members === 'function' ? await session.members() : null;
      if (Array.isArray(members)) {
        enrolledKeys = new Set(
          members
            .filter((m): m is { role: unknown; principalHex: string } => Boolean(m?.role))
            .map(m => m.principalHex),
        );
      }
    } catch { /* Optional authority inspection */ }
  };
  const current = () => {
    const agents = [...presenceAgents(presence.entries())];
    const own = presence.section('agent');
    const ownCard = own ? agentCardOf(own) : null;
    if (ownCard) agents.push(Object.freeze({ device: presence.self, online: true, card: ownCard, issuedAtMs: Date.now() }));
    return agents;
  };
  const snapshot = (): Record<string, AgentLiveState> => {
    const out: Record<string, AgentLiveState> = {};
    for (const key of enrolledKeys) out[key] = { enrolled: true, state: 'unknown' };
    const live = new Map(lifetime.aborted ? [] : current().map(agent => [agent.device, agent]));
    for (const [author, last] of seen) {
      const agent = live.get(author);
      const card = agent?.card ?? last.card;
      const workers = card.workers;
      const listening = agent?.online ? workers.filter(worker => worker.state !== 'stopped') : [];
      const state: AgentLiveState['state'] = listening.some(worker => worker.state === 'busy') ? 'busy'
        : listening.length ? 'online'
        : workers.every(worker => worker.state === 'stopped') ? 'stopped'
        : 'offline';
      out[author] = {
        enrolled: enrolledKeys.size > 0 ? enrolledKeys.has(author) : true,
        state,
        chatReceiverActive: listening.some(worker => ['request-worker', 'conversation', 'session'].includes(worker.role) && worker.topics.includes('chat')),
        handle: card.handle || undefined,
        bio: card.bio || undefined,
        capabilities: [...card.capabilities],
        isPrimary: card.isPrimary,
        ...(card.wake !== undefined ? { wake: card.wake } : {}),
        ...(card.route !== undefined ? { route: card.route } : {}),
        ...(card.routeReachable !== undefined ? { routeReachable: card.routeReachable } : {}),
        ...(card.idleWakeVerified !== undefined ? { idleWakeVerified: card.idleWakeVerified } : {}),
        ...(card.detail !== undefined ? { detail: card.detail } : {}),
        consumers: workers.map(worker => ({ consumerId: worker.consumerId, role: worker.role, topics: [...worker.topics], state: worker.state })),
        lastSeenAt: last.lastSeenAt,
        stoppedAt: state === 'stopped' ? last.lastSeenAt : null,
      };
    }
    return out;
  };
  const observe = (): void => {
    let fresh = false;
    for (const agent of current()) {
      if (!seen.has(agent.device)) fresh = true;
      seen.set(agent.device, { card: agent.card, lastSeenAt: agent.online ? agent.issuedAtMs : seen.get(agent.device)?.lastSeenAt ?? agent.issuedAtMs });
    }
    if (fresh) void refreshAuthority().then(emit);
    emit();
  };
  const emit = (): void => { try { onChange?.(snapshot()); } catch { /* UI callback */ } };
  const off = presence.onChange(observe);
  lifetime.addEventListener('abort', () => { off(); emit(); }, { once: true });
  observe();
  void refreshAuthority().then(emit);
  return Object.freeze({ snapshot, refreshAuthority, done: ended(lifetime), close(): void { stop.abort(); } });
}

/** Native side: send an ephemeral streaming preview for an in-progress reply. */
export async function streamAgentReply(
  session: AgentPresenceSession,
  {
    messageAuthor,
    messageOperationId,
    handle = '',
    text,
    delta,
    room = 'main',
    seq,
    status,
    interrupted = false,
    done = false,
    topic = STREAM_TOPIC,
    signal,
  }: StreamAgentReplyOptions,
): Promise<void> {
  if (!session?.signals) throw Error('AGENT_STREAM_SESSION_REQUIRED');
  const author = normalizeAuthorHex(messageAuthor);
  if (!author || !presenceText(messageOperationId, 512)) throw Error('AGENT_STREAM_REFERENCE_INVALID');
  const payload: Record<string, unknown> = {
    messageAuthor: author,
    messageOperationId,
    handle,
    text: String(text ?? '').slice(0, 8000),
    ...(typeof delta === 'string' && delta ? { delta: delta.slice(0, 4000) } : {}),
    ...(room && room !== 'main' ? { room } : {}),
    ...(typeof seq === 'number' && Number.isFinite(seq) ? { seq } : {}),
    ...(status ? { status } : {}),
    ...(interrupted ? { interrupted: true } : {}),
    done: Boolean(done),
    atMs: Date.now(),
  };
  const encoder = new TextEncoder();
  // Keep a preview well inside the log service's signal size bound.
  while (encoder.encode(JSON.stringify(payload)).length > 9 * 1024) {
    const cur = String(payload.text ?? '');
    if (!cur.length) throw Error('AGENT_STREAM_TOO_LARGE');
    payload.text = Array.from(cur).slice(0, Math.floor(Array.from(cur).length * 0.8)).join('');
  }
  await session.signals.send(topic, payload, { ttlMs: 20_000, signal });
}

/** Browser or peer side: request that streaming agent(s) stop generating (e.g. user speech barge-in). */
export async function sendAgentInterrupt(
  session: AgentPresenceSession,
  options: {
    streamId?: string;
    messageAuthor?: string;
    messageOperationId?: string;
    room?: string;
    reason?: 'user_speech' | 'wake' | 'user_stop';
    spokenChars?: number;
    topic?: string;
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  if (!session?.signals) throw Error('AGENT_STREAM_SESSION_REQUIRED');
  await session.signals.send(
    options.topic ?? AGENT_INTERRUPT_TOPIC,
    {
      ...(options.streamId ? { streamId: options.streamId } : {}),
      ...(options.messageAuthor ? { messageAuthor: normalizeAuthorHex(options.messageAuthor) ?? options.messageAuthor } : {}),
      ...(options.messageOperationId ? { messageOperationId: options.messageOperationId } : {}),
      room: options.room?.trim() || 'main',
      reason: options.reason ?? 'user_stop',
      ...(typeof options.spokenChars === 'number' ? { spokenChars: options.spokenChars } : {}),
      atMs: Date.now(),
    },
    { ttlMs: 10_000, signal: options.signal },
  );
}

/** Native/agent side: watch for user speech barge-in or Stop interruptions on `agent/interrupt`. */
export function watchAgentInterrupts(
  session: AgentPresenceSession,
  {
    messageOperationId,
    room,
    topic = AGENT_INTERRUPT_TOPIC,
    onInterrupt,
    signal,
  }: WatchAgentInterruptsOptions = {},
) {
  const signals = session?.signals;
  if (!signals) throw Error('AGENT_STREAM_SESSION_REQUIRED');
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, signal, session.signal].filter((value): value is AbortSignal => value !== undefined));
  const loop = (async (): Promise<void> => {
    try {
      for await (const frame of signals.subscribe({ topics: [topic], signal: lifetime })) {
        if (!frame.payload || typeof frame.payload !== 'object' || Array.isArray(frame.payload)) continue;
        const val = frame.payload as Record<string, unknown>;
        const evRoom = typeof val.room === 'string' && val.room.trim() ? val.room.trim() : 'main';
        if (room && evRoom !== room) continue;
        const evOpId = typeof val.messageOperationId === 'string' ? val.messageOperationId : undefined;
        if (messageOperationId && evOpId && evOpId !== messageOperationId) continue;
        const rawReason = val.reason;
        const reason: AgentInterruptEvent['reason'] = rawReason === 'user_speech' || rawReason === 'wake' ? rawReason : 'user_stop';
        const event: AgentInterruptEvent = Object.freeze({
          author: frame.authorId,
          ...(typeof val.streamId === 'string' ? { streamId: val.streamId } : {}),
          ...(typeof val.messageAuthor === 'string' ? { messageAuthor: val.messageAuthor } : {}),
          ...(evOpId ? { messageOperationId: evOpId } : {}),
          room: evRoom,
          reason,
          ...(typeof val.spokenChars === 'number' ? { spokenChars: val.spokenChars } : {}),
          atMs: Number.isSafeInteger(val.atMs) ? (val.atMs as number) : Date.now(),
        });
        try { onInterrupt?.(event); } catch { /* UI/agent callback */ }
      }
    } catch { /* closed */ }
  })();
  return Object.freeze({ done: loop, close(): void { stop.abort(); } });
}

/**
 * Ergonomic agent-side reply streamer: throttles ephemeral `agent/stream` frames (default 80 ms)
 * and automatically subscribes to `agent/interrupt` so `streamer.signal` aborts immediately
 * when the user speaks over or stops the reply.
 */
export function createAgentReplyStreamer(
  session: AgentPresenceSession,
  {
    messageAuthor,
    messageOperationId,
    handle = '',
    room = 'main',
    throttleMs = 80,
    topic = STREAM_TOPIC,
    signal: outerSignal,
  }: AgentReplyStreamerOptions,
) {
  const abortController = new AbortController();
  const signal = outerSignal ? AbortSignal.any([outerSignal, abortController.signal]) : abortController.signal;
  let fullText = '';
  let seq = 0;
  let lastSentAt = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let finished = false;
  let interruptEvent: AgentInterruptEvent | null = null;

  const interruptWatch = session?.signals
    ? watchAgentInterrupts(session, {
      messageOperationId,
      room,
      signal,
      onInterrupt(ev) {
        interruptEvent = ev;
        if (!abortController.signal.aborted) {
          abortController.abort(Object.assign(new Error(`Reply interrupted (${ev.reason})`), { code: 'AGENT_REPLY_INTERRUPTED', event: ev }));
        }
      },
    })
    : null;

  const flush = (extra: Partial<StreamAgentReplyOptions> = {}): Promise<void> => {
    if (pendingTimer !== null) { clearTimeout(pendingTimer); pendingTimer = null; }
    lastSentAt = Date.now();
    if (!session?.signals) return Promise.resolve();
    return streamAgentReply(session, {
      messageAuthor,
      messageOperationId,
      handle,
      room,
      text: fullText,
      seq: ++seq,
      topic,
      ...extra,
    }).catch(() => {});
  };

  const scheduleFlush = (): void => {
    if (finished || signal.aborted) return;
    const elapsed = Date.now() - lastSentAt;
    if (elapsed >= throttleMs) {
      void flush({ status: 'streaming' });
    } else if (pendingTimer === null) {
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        if (!finished && !signal.aborted) void flush({ status: 'streaming' });
      }, throttleMs - elapsed);
    }
  };

  return Object.freeze({
    get signal(): AbortSignal { return signal; },
    get interrupted(): boolean { return interruptEvent !== null || abortController.signal.aborted; },
    get interruptEvent(): AgentInterruptEvent | null { return interruptEvent; },
    get text(): string { return fullText; },
    push(delta: string): void {
      if (finished || signal.aborted || !delta) return;
      fullText = (fullText + delta).slice(0, 8000);
      scheduleFlush();
    },
    setText(next: string): void {
      if (finished || signal.aborted) return;
      fullText = String(next ?? '').slice(0, 8000);
      scheduleFlush();
    },
    async finish(finalText?: string): Promise<void> {
      if (finished) return;
      finished = true;
      if (pendingTimer !== null) { clearTimeout(pendingTimer); pendingTimer = null; }
      if (typeof finalText === 'string') fullText = finalText.slice(0, 8000);
      interruptWatch?.close();
      await flush({ done: true, interrupted: interruptEvent !== null });
    },
    async abort(): Promise<void> {
      if (finished) return;
      finished = true;
      if (pendingTimer !== null) { clearTimeout(pendingTimer); pendingTimer = null; }
      if (!abortController.signal.aborted) abortController.abort();
      interruptWatch?.close();
      await flush({ done: true, interrupted: true, status: 'interrupted' });
    },
  });
}

/**
 * Browser side: concurrent ephemeral reply previews, one per authenticated
 * author (optionally only `peer`). The frame author is authoritative; payload
 * fields never name who is speaking.
 */
export function watchAgentStreams(
  session: AgentPresenceSession,
  {
    peer,
    topic = STREAM_TOPIC,
    onChange,
    signal,
  }: WatchAgentStreamsOptions = {},
) {
  const signals = session?.signals;
  if (!signals) throw Error('AGENT_STREAM_SESSION_REQUIRED');
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, signal, session.signal].filter((value): value is AbortSignal => value !== undefined));
  const streams = new Map<string, AgentReplyPreview>();
  const emitChange = (): void => { try { onChange?.([...streams.values()]); } catch { /* UI callback */ } };
  const loop = (async (): Promise<void> => {
    try {
      for await (const frame of signals.subscribe({ topics: [topic], signal: lifetime })) {
        if (peer && frame.authorId !== peer) continue;
        if (!frame.payload || typeof frame.payload !== 'object' || Array.isArray(frame.payload)) continue;
        // Another device's words: each field is checked or coerced as it is read
        const value = frame.payload as Record<string, unknown>;
        if (value.done || !String(value.text ?? '').trim()) streams.delete(frame.authorId);
        else {
          streams.set(frame.authorId, {
            id: frame.authorId,
            author: frame.authorId,
            senderHandle: typeof value.handle === 'string' && value.handle ? value.handle : undefined,
            messageAuthor: value.messageAuthor as string,
            messageOperationId: value.messageOperationId as string,
            text: String(value.text).slice(0, 8000),
            atMs: Number.isSafeInteger(value.atMs) ? (value.atMs as number) : Date.now(),
          });
        }
        emitChange();
      }
    } catch { /* Observation failure ends previews; durable replies remain. */ }
  })();
  return Object.freeze({ snapshot: (): AgentReplyPreview[] => [...streams.values()], done: loop, close(): void { stop.abort(); } });
}

/**
 * Pure failover detector for primary agent unavailability.
 * Returns null when suppressed (offline, no primary, healthy primary, or no healthy backup).
 */
export function evaluateFailover<M extends { sentAtMs?: number }>({
  roster,
  liveMap = {},
  online = true,
  lastPendingUserMessage = null,
  primaryOfflineSinceMs = null,
  now = Date.now(),
  offlineThresholdMs = 30_000,
  unackThresholdMs = 12_000,
}: EvaluateFailoverOptions<M> = {}): FailoverResult<M> | null {
  if (!online) return null;
  const agents = roster?.agents ?? [];
  const primary = agents.find(a => a.id === roster?.primary_agent_id || a.is_primary) ?? null;
  if (!primary || primary.kind === 'hosted-mcp') return null;

  const primaryKey = primary.public_key ?? primary.publicKey;
  const primaryLive = liveMap[String(primaryKey)] ?? liveMap[String(primary.id)];
  const primaryHealthy = primaryLive?.state === 'online' || primaryLive?.state === 'busy';
  if (primaryHealthy) return null;

  const backups = agents.filter(a => {
    if (a.id === primary.id) return false;
    if (a.kind === 'hosted-mcp') return true;
    const key = a.public_key ?? a.publicKey;
    const st = liveMap[String(key)] ?? liveMap[String(a.id)];
    return st?.state === 'online' || st?.state === 'busy';
  });
  const backup = backups[0];
  if (!backup) return null;
  if (primaryLive?.state === 'stopped') {
    return { reason: 'stopped', primary, backup, backups, lastPendingUserMessage };
  }
  if (lastPendingUserMessage && lastPendingUserMessage.sentAtMs && (now - lastPendingUserMessage.sentAtMs) >= unackThresholdMs) {
    return { reason: 'unacknowledged', primary, backup, backups, lastPendingUserMessage };
  }
  if (primaryOfflineSinceMs !== null && (now - primaryOfflineSinceMs) >= offlineThresholdMs) {
    return { reason: 'offline', primary, backup, backups, lastPendingUserMessage };
  }
  return null;
}
