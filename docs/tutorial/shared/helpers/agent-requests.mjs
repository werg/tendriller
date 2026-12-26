import { defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import { deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import { pinApplicationInterface } from './pinned-interface.mjs';
import { retainedFeedInput, forkResourcesInput } from './retained-feed.mjs';
import agentPipeProgram from './programs/agent-pipe-source.mjs';
import { agentCardOf, presenceAgents, presenceOf } from './presence.mjs';

// Multi-agent Chronolog communication pipe.
// Use the authenticated event.author, never a claimed author in an input.
/** A bounded string schema, as the application schema language states it (`type` stays the literal). @param {number} minLength @param {number} maxLength @returns {{ type: 'string', minLength: number, maxLength: number }} */
const str = (minLength, maxLength) => ({ type: 'string', minLength, maxLength });
const signingKey = /** @type {const} */ ({ anyOf: [{ type: 'string', minLength: 64, maxLength: 64 }, { type: 'string', minLength: 3904, maxLength: 3904 }] });
const targetItem = /** @type {const} */ ({ type: 'string', minLength: 1, maxLength: 3904 });

export const agentRequestTopics = Object.freeze(['agent/message']);
export const agentEventTopics = Object.freeze(['agent/message', 'agent/receipt']);
export const agentBusTopics = agentRequestTopics;

/**
 * Normalize a 3904-char hex or 1952-byte base64url/base64 ML-DSA-65 public key to lowercase hex.
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizePublicKeyHex(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^[a-f0-9]{3904}$/iu.test(trimmed)) return trimmed.toLowerCase();
  if (/^[A-Za-z0-9+/_-]{2603,2604}={0,2}$/u.test(trimmed)) {
    try {
      const b64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      let bytes;
      if (typeof Buffer === 'function') {
        bytes = Buffer.from(padded, 'base64');
      } else {
        const bin = atob(padded);
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      }
      if (bytes.length !== 1952) return null;
      let hex = '';
      for (let i = 0; i < 1952; i++) hex += bytes[i].toString(16).padStart(2, '0');
      return hex;
    } catch { return null; }
  }
  return null;
}

/**
 * Normalize a 64-char hex Chronolog 0.4.0 PrincipalId or 3904-char hex / base64url ML-DSA-65 public key.
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeAuthorHex(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^[a-f0-9]{64}$/iu.test(trimmed)) return trimmed.toLowerCase();
  return normalizePublicKeyHex(trimmed);
}

/**
 * Whether two author identifiers name the same device, matching a 64-hex Chronolog 0.4.0 principal
 * id against a 3904-hex or base64url ML-DSA-65 public key.
 * @param {unknown} a @param {unknown} b
 */
export function sameAuthor(a, b) {
  const na = normalizeAuthorHex(a), nb = normalizeAuthorHex(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const pidA = na.length === 3904 ? principalOfSubject(deviceSubjectOf(na)) : na;
  const pidB = nb.length === 3904 ? principalOfSubject(deviceSubjectOf(nb)) : nb;
  return pidA === pidB;
}

/** The reactions a message can carry (one per signer per emoji). */
export const AGENT_REACTIONS = Object.freeze(['👍', '❤️', '😂', '🎉', '👀', '✅', '🙏', '🚀']);
const messageRef = { messageAuthor: signingKey, messageOperationId: str(1, 512) };

export const agentRequestCommands = Object.freeze({
  agentMessage: defineCommand({
    description: 'Post a durable message to a room (`chat`) or the agent backchannel (`agents`). `inReplyTo` threads it; `ask` makes it a question or approval for people; `relay` marks a copy of a model answer the signer relays; `file` carries one reviewable text file.',
    input: {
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
    },
    topic: 'agent/message', command: 'agentMessage',
  }),
  agentReceipt: defineCommand({
    description: 'Record a durable seen/thinking/done receipt for an agent message.',
    input: {
      type: 'object',
      properties: {
        ...messageRef,
        runId: str(1, 128),
        state: { type: 'string', enum: ['seen', 'thinking', 'done', 'error'] },
      },
      required: ['messageAuthor', 'messageOperationId', 'runId', 'state'],
      additionalProperties: false,
    },
    topic: 'agent/message', command: 'agentReceipt',
  }),
  agentReaction: defineCommand({
    description: 'Set or clear one reaction on a message (one per signer and emoji).',
    input: {
      type: 'object',
      properties: { ...messageRef, emoji: { type: 'string', enum: [...AGENT_REACTIONS] }, active: { type: 'boolean' } },
      required: ['messageAuthor', 'messageOperationId', 'emoji', 'active'],
      additionalProperties: false,
    },
    topic: 'agent/message', command: 'agentReaction',
  }),
  agentDecide: defineCommand({
    description: 'Answer an ask (people only). The first decision in log order wins; an approval takes one of its options. The answer is also posted as a reply to the asker.',
    input: {
      type: 'object',
      properties: { ...messageRef, decision: str(1, 2000), note: str(1, 2000) },
      required: ['messageAuthor', 'messageOperationId', 'decision'],
      additionalProperties: false,
    },
    topic: 'agent/message', command: 'agentDecide',
  }),
  agentRoom: defineCommand({
    description: 'Hush or resume agents in a room, or in every room with `*` (people only). Agents cannot post in a hushed room.',
    input: {
      type: 'object',
      properties: { room: str(1, 64), hushed: { type: 'boolean' }, note: str(1, 300) },
      required: ['room', 'hushed'],
      additionalProperties: false,
    },
    topic: 'agent/message', command: 'agentRoom',
  }),
});

export const agentBusCommands = agentRequestCommands;

/**
 * Which message: its signer's key and the operation id it was submitted under.
 * @typedef {{ author: string, operationId: string }} MessageRef
 */
/**
 * A question or approval for people, as the feed states it.
 * @typedef {{ kind: 'approval' | 'question', id?: string, title?: string, options: string[] }} ChatAsk
 */
/**
 * The first decision on an ask.
 * @typedef {{ messageAuthor: string, messageOperationId: string, decision: string, note?: string, askId?: string, author: string, atMs: number | null }} AskDecision
 */
/**
 * One message of the feed (`projectAgentFeed` in programs/agent-pipe-source.mjs).
 * @typedef {object} AgentMessage
 * @property {string} author The signer's key.
 * @property {string} operationId
 * @property {string} eventId
 * @property {number | null} atMs
 * @property {'chat' | 'agents'} channel
 * @property {string} room
 * @property {string} [fromHandle]
 * @property {string[]} to
 * @property {string[]} [toHandles]
 * @property {string} text
 * @property {string} [data]
 * @property {{ contentId: string, name: string, mime: string, size?: number }[]} [attachments]
 * @property {MessageRef} [inReplyTo]
 * @property {ChatAsk} [ask]
 * @property {{ handle: string, label?: string }} [relay]
 * @property {{ name: string, content: string, language?: string }} [file]
 * @property {number} hopCount
 * @property {boolean} expectReply
 * @property {boolean} replyToUser
 * @property {{ emoji: string, authors: string[] }[]} [reactions]
 * @property {AskDecision} [decision] The first decision on `ask`.
 */
/** @typedef {{ author: string, runId: string, state: 'seen' | 'thinking' | 'done' | 'error', atMs: number | null }} AgentReceipt */
/** @typedef {{ hushed: boolean, author: string, atMs: number | null, note?: string }} RoomControl */
/**
 * The `agentFeed` query's result; `receipts` is keyed `author:operationId`, `controls` by room (`*` is every room).
 * @typedef {object} AgentFeed
 * @property {AgentMessage[]} messages
 * @property {AgentMessage[]} activity
 * @property {Record<string, AgentMessage[]>} rooms
 * @property {Record<string, AgentReceipt[]>} receipts
 * @property {(AgentMessage & { ask: ChatAsk })[]} asks
 * @property {Record<string, RoomControl>} controls
 */
/**
 * One agent of a page roster.
 * @typedef {object} RosterAgent
 * @property {string} handle
 * @property {string} [id]
 * @property {string} [kind] `hosted-mcp` for an agent the host answers for.
 * @property {string} [public_key]
 * @property {string} [publicKey]
 * @property {boolean} [is_primary]
 * @property {boolean} [isPrimary]
 */
/** @typedef {{ agents?: readonly RosterAgent[], primary_agent_id?: string | null, primaryId?: string | null }} AgentRoster */
/**
 * What `watchAgentsPresence` knows of one signer. An enrolled signer that never announced is `unknown`, with only the first two fields.
 * @typedef {object} AgentLiveState
 * @property {boolean} enrolled
 * @property {'online' | 'busy' | 'stopped' | 'offline' | 'unknown'} state
 * @property {boolean} [chatReceiverActive]
 * @property {string} [handle]
 * @property {string} [bio]
 * @property {string[]} [capabilities]
 * @property {boolean} [isPrimary]
 * @property {'live' | 'turn' | 'inbox'} [wake]
 * @property {string} [route]
 * @property {boolean} [routeReachable]
 * @property {boolean} [idleWakeVerified]
 * @property {string} [detail]
 * @property {{ consumerId: string, role: string, topics: string[], state: 'listening' | 'busy' | 'stopped' }[]} [consumers]
 * @property {number} [lastSeenAt]
 * @property {number | null} [stoppedAt]
 */
/** @param {string} author @param {string} operationId */
const refKey = (author, operationId) => `${author}:${operationId}`;

/**
 * One coherent materialized snapshot of chat messages, rooms, agent backchannel activity, and receipts.
 * @param {{ query: (topic: string, request: { query: 'agentFeed', arguments: null }) => unknown }} view A captured view or the session.
 * @param {{ topic?: string }} [options]
 */
export function readAgentFeed(view, { topic = 'agent/message' } = {}) {
  return /** @type {Promise<AgentFeed>} */ (view.query(topic, { query: 'agentFeed', arguments: null }));
}

export const agentRequestQueries = Object.freeze({
  agentFeed: defineQuery({
    description: 'Read materialized chat messages, named rooms, agent backchannel activity, and receipts.',
    input: { anyOf: [{ type: 'null' }, { type: 'object', properties: {}, additionalProperties: false }] },
    topic: 'agent/message', query: 'agentFeed',
  }),
});

export const agentBusQueries = agentRequestQueries;
export const agentProgramQueries = Object.freeze({
  ...agentRequestQueries,
  feed: defineQuery({ topic: 'agent/message', query: 'feed', description: 'Read an ordered page from the retained event feed.', input: retainedFeedInput }),
  forkResources: defineQuery({ topic: 'agent/message', query: 'forkResources', description: 'Content references retained by the selected agent message topic.', input: forkResourcesInput }),
});
export const AGENT_PIPE_REDUCER_SOURCE = pinApplicationInterface(agentPipeProgram, {
  topic: 'agent/message', commands: agentRequestCommands, queries: agentProgramQueries,
});

/**
 * Parse @handle, @all, and spoken prefixes ("Hey <handle>, ...") against the page roster and active session handles.
 * @param {string | null | undefined} text
 * @param {AgentRoster | readonly RosterAgent[] | null | undefined} roster
 * @param {{ extraAgents?: readonly RosterAgent[], allowUnknownHandles?: boolean }} [options]
 */
export function parseAddressing(text, roster, { extraAgents = [], allowUnknownHandles = false } = {}) {
  const source = String(text ?? '');
  const baseAgents = rosterAgents(roster);
  const agents = [...baseAgents, ...(Array.isArray(extraAgents) ? extraAgents : [])];
  /** @type {Map<string, RosterAgent>} */
  const byHandle = new Map();
  for (const a of agents) {
    const h = String(a?.handle ?? '').toLowerCase();
    if (h && !byHandle.has(h)) byHandle.set(h, a);
  }
  /** @type {string[]} */
  const to = [];
  /** @type {string[]} */
  const toHandles = [];
  /** @type {string[]} */
  const handles = [];
  let broadcast = false;

  const addHandle = (/** @type {string | undefined} */ raw) => {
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

/**
 * @param {AgentRoster | readonly RosterAgent[] | null | undefined} roster
 * @returns {readonly RosterAgent[]}
 */
const rosterAgents = roster => Array.isArray(roster) ? roster : (/** @type {AgentRoster | null | undefined} */ (roster)?.agents ?? []);

/**
 * Resolve an asserted handle against bindings owned by the signed message author.
 * @param {{ fromHandle?: unknown, author?: unknown } | null | undefined} message
 * @param {readonly RosterAgent[]} [agents]
 * @param {readonly RosterAgent[]} [aliases]
 */
export function verifiedAgentHandle(message, agents = [], aliases = []) {
  const claimed = typeof message?.fromHandle === 'string' ? message.fromHandle.toLowerCase() : null;
  const author = normalizeAuthorHex(message?.author);
  if (!claimed || !author) return null;
  const matches = (/** @type {RosterAgent} */ agent) => String(agent.handle ?? '').toLowerCase() === claimed;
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
 * @param {Partial<AgentMessage> | null | undefined} message
 * @param {{ selfPublicKey?: unknown, selfHandle?: string | null, roster?: AgentRoster | readonly RosterAgent[] | null, rooms?: readonly string[] | null, maxHops?: number, controls?: Readonly<Record<string, RoomControl>> | null }} [options]
 */
export function shouldAgentRespond(message, { selfPublicKey, selfHandle, roster, rooms = null, maxHops = 5, controls = null } = {}) {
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
  const listed = Array.isArray(roster) ? null : /** @type {AgentRoster | null | undefined} */ (roster);
  const primaryId = listed?.primary_agent_id ?? listed?.primaryId ?? null;
  const selfEntry = agents.find(a => {
    const entryHex = normalizeAuthorHex(a.public_key ?? a.publicKey);
    return sameAuthor(entryHex, selfHex)
      || (cleanSelfHandle && String(a.handle ?? '').toLowerCase() === cleanSelfHandle);
  });
  if (!selfEntry) return false;
  if (primaryId) return selfEntry.id === primaryId;
  return Boolean(selfEntry.is_primary ?? selfEntry.isPrimary);
}

/**
 * Whether people hushed agents in `room` (the feed's `controls`; `*` covers every room).
 * @param {Readonly<Record<string, Partial<RoomControl>>> | null | undefined} controls
 */
export function roomHushed(controls, room = 'main') {
  if (!controls || typeof controls !== 'object') return false;
  const own = controls[room], all = controls['*'];
  if (own && all) return (own.atMs ?? 0) >= (all.atMs ?? 0) ? own.hushed === true : all.hushed === true;
  return (own ?? all)?.hushed === true;
}

/**
 * Open asks (questions and approvals for people) in a feed, oldest first.
 * @param {Partial<AgentFeed> | null | undefined} feed
 */
export const openAsks = feed => (feed?.asks ?? []).filter(ask => !ask.decision);

/**
 * An ask is a conversation message for people: the title is its question, the detail its text.
 * @template T
 * @param {(command: 'agentMessage', args: Record<string, unknown>) => Promise<T>} submit
 * @param {ChatAsk['kind']} kind
 * @param {string} title
 * @param {{ id?: string, options?: readonly string[], detail?: string, room?: string, fromHandle?: string }} [options]
 */
export const askPeople = (submit, kind, title, { id, options, detail, room, fromHandle } = {}) => submit('agentMessage', {
  channel: 'chat', to: [], text: String(detail || title).slice(0, 8000),
  ask: { kind, id, title: String(title).slice(0, 300), ...(options ? { options } : {}) },
  ...(room && room !== 'main' ? { room } : {}), ...(fromHandle ? { fromHandle } : {}),
}).then(op => ({ id, op }));

/**
 * Stored is not received: whether a person's sent chat message still has no confirmed listener
 * after a 10 s grace (no addressed live worker with an active chat receiver, no receipt, no reply).
 * @param {(Partial<AgentMessage> & { author: string, operationId: string }) | null | undefined} message
 * @param {{ roster?: AgentRoster | null, liveMap?: Readonly<Record<string, AgentLiveState>> | null, feed?: Partial<AgentFeed> | null, firstObservedAt?: number, now?: number }} options
 */
export function unconfirmedChatDelivery(message, { roster, liveMap, feed, firstObservedAt, now = Date.now() }) {
  const ageAnchor = Number.isSafeInteger(message?.atMs) ? message?.atMs : firstObservedAt;
  if (!message || message.expectReply === false || typeof ageAnchor !== 'number' || !Number.isSafeInteger(ageAnchor)
    || now - ageAnchor < 10_000 || messageDelivery(message, feed) !== 'delivered') return false;
  return !(roster?.agents ?? []).some(agent => {
    const key = normalizeAuthorHex(agent.public_key);
    const pid = key?.length === 3904 ? principalOfSubject(deviceSubjectOf(key)) : key;
    const worker = (pid ? liveMap?.[pid] : null) ?? (key ? liveMap?.[key] : null);
    return worker?.enrolled === true && worker.chatReceiverActive === true
      && shouldAgentRespond(message, { selfPublicKey: pid ?? key, selfHandle: agent.handle, roster });
  });
}

/**
 * Every ask in a feed as one item a page renders (Needs you): its question, options, who asked and
 * when, and its decision once a person answered. `ref` is what `agentDecide` takes.
 * @param {Partial<AgentFeed> | null | undefined} feed
 */
export function askItems(feed) {
  return (feed?.asks ?? []).map(ask => {
    const title = ask.ask.title ?? ask.text.split('\n')[0].slice(0, 300);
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

/** @typedef {'sending' | 'delivered' | 'seen' | 'thinking' | 'answered' | 'error'} DeliveryState */

/**
 * Labels for a sent message's progress, from receipts and replies (`messageDelivery`).
 * @type {Readonly<Record<DeliveryState, string>>}
 */
export const DELIVERY_LABELS = Object.freeze({ sending: 'Sending…', delivered: 'Sent', seen: 'Seen', thinking: 'Working…', answered: 'Answered', error: 'Not sent' });

/**
 * What sending this agent a message does now, from its live card (`watchAgentsPresence`): one of
 * `live` (a verified receiver puts it into the running conversation), `turn` (read when its
 * current turn ends), `inbox` (read when someone asks it to check), `offline` (nothing is
 * listening; the message waits) or `unknown`. `wake: 'live'` without verified idle wake evidence
 * is shown as `turn`: the agent declares how it can be reached, evidence decides what is promised.
 * @param {Partial<AgentLiveState> | null | undefined} live
 */
export function deliveryPromise(live) {
  if (!live || live.state === 'unknown') return Object.freeze({ mode: 'unknown', label: 'Status unknown', detail: 'This agent has not reported how it receives messages.' });
  if (live.state === 'stopped' || live.state === 'offline') return Object.freeze({ mode: 'offline', label: 'Away', detail: 'Nothing is listening now. Your message is kept and read when the agent is back.' });
  const wake = live.wake ?? (live.chatReceiverActive ? 'turn' : 'inbox');
  if (wake === 'live' && live.idleWakeVerified !== false) return Object.freeze({ mode: 'live', label: 'Live', detail: 'Your message reaches the running conversation now.' });
  if (wake === 'live' || wake === 'turn') return Object.freeze({ mode: 'turn', label: 'Next turn', detail: 'The agent reads your message when its current turn ends.' });
  return Object.freeze({ mode: 'inbox', label: 'When asked', detail: 'The agent reads messages when someone asks it to check its inbox.' });
}

/**
 * Determine delivery status of a user message from receipts and replies.
 * @param {{ author?: string, operationId?: string } | null | undefined} message
 * @param {Partial<AgentFeed> | null | undefined} feed
 * @returns {DeliveryState}
 */
export function messageDelivery(message, feed) {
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
// An agent's card rides the page's one presence (helpers/presence.mjs): the `agent` section of the
// agent device's signed presence, with one entry per worker. Streaming reply previews travel over
// session.signals. Neither writes a durable Chronolog record, so idle agents never consume history.

const STREAM_TOPIC = 'agent/stream';

/**
 * The parts of a page session these helpers use.
 * @typedef {import('./presence.mjs').PresenceHolder & {
 *   signal?: AbortSignal,
 *   members?: () => unknown,
 *   signals?: Pick<import('@chronolog/peer-session/log-service').LogApplicationSession['signals'], 'send' | 'subscribe'>,
 * }} AgentPresenceSession
 */
/**
 * A reply being written, as its author streams it.
 * @typedef {{ id: string, author: string, senderHandle?: string, messageAuthor: string, messageOperationId: string, text: string, atMs: number }} AgentReplyPreview
 */

/** @param {unknown} value @returns {value is string} */
const presenceText = (value, limit = 128) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
const presenceStates = new Set(['listening', 'busy', 'stopped']);
// `routeReachable` only says the worker's delivery route answered a read-only status probe;
// `idleWakeVerified` says the worker holds durable evidence that a notice delivered to an idle
// conversation started a follow-up turn that completed. Only the latter means an idle agent wakes.
// `wake` declares how a message reaches the agent's conversation: `live`, `turn` or `inbox` (deliveryPromise).
const CARD_FIELDS = ['handle', 'bio', 'capabilities', 'isPrimary', 'wake', 'route', 'routeReachable', 'idleWakeVerified', 'detail'];
const MAX_WORKERS = 8;
// One registry of workers per page presence: the `agent` section lists them all
/** @typedef {import('./presence.mjs').AgentCard} AgentCard */
/** @typedef {import('./presence.mjs').AgentWorker} AgentWorker */
/** @typedef {Omit<AgentCard, 'workers'>} CardFields */
/** @typedef {{ workers: Map<string, AgentWorker>, active: Set<string>, card: Partial<CardFields> }} AgentRegistry */
/** @type {WeakMap<import('@tendriller/core/presence').PagePresence, AgentRegistry>} */
const announcers = new WeakMap();

/** @param {import('@tendriller/core/presence').PagePresence} presence */
function agentSection(presence) {
  let entry = announcers.get(presence);
  if (!entry) announcers.set(presence, entry = { workers: new Map(), active: new Set(), card: {} });
  return entry;
}
const sectionOf = (/** @type {AgentRegistry} */ registry) => ({ ...registry.card, workers: [...registry.workers.values()].map(worker => ({ ...worker })) });

/**
 * Announce an Agent Card only from the actual message worker, after its first successful read.
 * Bind `signal` to that worker's lifetime, not the shared native page owner: a connected owner
 * alone does not mean anyone is handling messages. The card is part of this device's presence,
 * which Chronolog republishes and withdraws with the session: there is no announcement interval.
 * @param {AgentPresenceSession} session
 * @param {{ consumerId?: string, role?: string, topics?: readonly string[], state?: AgentWorker['state'], handle?: string, bio?: string, capabilities?: readonly string[], isPrimary?: boolean, wake?: AgentCard['wake'], route?: string, routeReachable?: boolean, idleWakeVerified?: boolean, detail?: string, signal?: AbortSignal }} [options]
 */
export function announceAgentPresence(session, {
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
} = {}) {
  const presence = presenceOf(session);
  if (!presence) throw Error('AGENT_PRESENCE_SESSION_REQUIRED');
  const cardFrom = (/** @type {Partial<Record<string, unknown>>} */ value) => /** @type {Partial<CardFields>} */ (Object.fromEntries(CARD_FIELDS.filter(field => value[field] !== undefined && !(field === 'detail' && value[field] === ''))
    .map(field => [field, field === 'capabilities' ? [.../** @type {string[]} */ (value[field])] : value[field]])));
  let card = cardFrom({ handle, bio, capabilities, isPrimary, wake, route, routeReachable, idleWakeVerified, detail });
  const selectedTopics = /** @type {string[]} */ (Array.isArray(topics) ? [...new Set(topics)] : topics);
  const worker = { consumerId, role, topics: selectedTopics, state, startedAtMs: Date.now() };
  const registry = agentSection(presence);
  const check = (/** @type {Partial<CardFields>} */ nextCard, /** @type {AgentWorker} */ nextWorker) => {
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
  const lifetime = AbortSignal.any([signal, session.signal].filter(value => value !== undefined));
  let active = !lifetime.aborted;
  /** @type {Promise<void> | undefined} */
  let closing;
  const publish = () => presence.set('agent', sectionOf(registry)).catch(() => { /* Offline: Chronolog republishes */ });
  if (active) {
    registry.active.add(consumerId);
    registry.workers.set(consumerId, worker);
    registry.card = { ...registry.card, ...card };
    void publish();
  }
  const close = () => {
    if (closing) return closing;
    active = false;
    lifetime.removeEventListener('abort', onAbort);
    // The worker stays listed as stopped: observers see it stop rather than vanish
    if (registry.workers.get(consumerId) === worker) { worker.state = 'stopped'; registry.active.delete(consumerId); }
    closing = session.signal?.aborted ? Promise.resolve() : publish();
    return closing;
  };
  const onAbort = () => { void close(); };
  lifetime.addEventListener('abort', onAbort, { once: true });
  const done = ended(lifetime);

  return Object.freeze({
    /** @param {AgentWorker['state']} next */
    setState(next) {
      if (!presenceStates.has(next)) throw Error('AGENT_PRESENCE_STATE_INVALID');
      if (!active) return;
      worker.state = next;
      void publish();
    },
    /** @param {Partial<CardFields>} patch */
    updateCard(patch) {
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

const lifetimeOf = (/** @type {{ signal?: AbortSignal }} */ session, /** @type {AbortSignal | undefined} */ signal) => {
  const stop = new AbortController();
  return { stop, lifetime: AbortSignal.any([stop.signal, signal, session.signal].filter(value => value !== undefined)) };
};
/** @param {AbortSignal} lifetime @returns {Promise<void>} */
function ended(lifetime) {
  return new Promise(resolve => {
    if (lifetime.aborted) resolve();
    else lifetime.addEventListener('abort', () => resolve(), { once: true });
  });
}

/**
 * Watch every agent's card on the page, from its presence. Each agent may run several workers;
 * it is online while any of its workers listens, busy while any is busy, stopped once all
 * stopped, and offline once its device went offline or its presence lapsed. Enrolled-but-silent
 * signers are reported `unknown` when authority is inspectable. This device's own workers are
 * included (from what it set itself).
 * @param {AgentPresenceSession} session
 * @param {{ onChange?: (agents: Record<string, AgentLiveState>) => void, signal?: AbortSignal }} [options]
 */
export function watchAgentsPresence(session, { onChange, signal } = {}) {
  const presence = presenceOf(session);
  if (!presence) throw Error('AGENT_PRESENCE_SESSION_REQUIRED');
  const { stop, lifetime } = lifetimeOf(session, signal);
  /** @type {Map<string, { card: AgentCard, lastSeenAt: number }>} by device */
  const seen = new Map();
  /** @type {Set<string>} */
  let enrolledKeys = new Set();
  const refreshAuthority = async () => {
    try {
      // The page log's members (`session.members()`: in-process, or a forwarded promise on attached owners)
      const members = typeof session.members === 'function' ? await session.members() : null;
      if (Array.isArray(members)) enrolledKeys = new Set(members.filter(m => m.role).map(m => m.principalHex));
    } catch { /* Optional authority inspection */ }
  };
  const current = () => {
    const agents = [...presenceAgents(presence.entries())];
    const own = presence.section('agent');
    const ownCard = own ? agentCardOf(own) : null;
    if (ownCard) agents.push({ device: presence.self, online: true, card: ownCard, issuedAtMs: Date.now() });
    return agents;
  };
  const snapshot = () => {
    /** @type {Record<string, AgentLiveState>} */
    const out = {};
    for (const key of enrolledKeys) out[key] = { enrolled: true, state: 'unknown' };
    const live = new Map(lifetime.aborted ? [] : current().map(agent => [agent.device, agent]));
    for (const [author, last] of seen) {
      const agent = live.get(author);
      const card = agent?.card ?? last.card;
      const workers = card.workers;
      const listening = agent?.online ? workers.filter(worker => worker.state !== 'stopped') : [];
      const state = listening.some(worker => worker.state === 'busy') ? 'busy' : listening.length ? 'online'
        : workers.every(worker => worker.state === 'stopped') ? 'stopped' : 'offline';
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
  const observe = () => {
    let fresh = false;
    for (const agent of current()) {
      if (!seen.has(agent.device)) fresh = true;
      seen.set(agent.device, { card: agent.card, lastSeenAt: agent.online ? agent.issuedAtMs : seen.get(agent.device)?.lastSeenAt ?? agent.issuedAtMs });
    }
    if (fresh) void refreshAuthority().then(emit);
    emit();
  };
  const emit = () => { try { onChange?.(snapshot()); } catch { /* UI callback */ } };
  const off = presence.onChange(observe);
  lifetime.addEventListener('abort', () => { off(); emit(); }, { once: true });
  observe();
  void refreshAuthority().then(emit);
  return Object.freeze({ snapshot, refreshAuthority, done: ended(lifetime), close() { stop.abort(); } });
}

/**
 * Native side: send an ephemeral streaming preview for an in-progress reply.
 * @param {AgentPresenceSession} session
 * @param {{ messageAuthor: string, messageOperationId: string, handle?: string, text?: string, done?: boolean, topic?: string, signal?: AbortSignal }} options
 */
export async function streamAgentReply(session, {
  messageAuthor,
  messageOperationId,
  handle = '',
  text,
  done = false,
  topic = STREAM_TOPIC,
  signal,
}) {
  if (!session?.signals) throw Error('AGENT_STREAM_SESSION_REQUIRED');
  const author = normalizeAuthorHex(messageAuthor);
  if (!author || !presenceText(messageOperationId, 512)) throw Error('AGENT_STREAM_REFERENCE_INVALID');
  const payload = {
    messageAuthor: author,
    messageOperationId,
    handle,
    text: String(text ?? '').slice(0, 8000),
    done: Boolean(done),
    atMs: Date.now(),
  };
  const encoder = new TextEncoder();
  // Keep a preview well inside the log service's signal size bound.
  while (encoder.encode(JSON.stringify(payload)).length > 9 * 1024) {
    if (!payload.text.length) throw Error('AGENT_STREAM_TOO_LARGE');
    payload.text = Array.from(payload.text).slice(0, Math.floor(Array.from(payload.text).length * 0.8)).join('');
  }
  await session.signals.send(topic, payload, { ttlMs: 20_000, signal });
}

/**
 * Browser side: concurrent ephemeral reply previews, one per authenticated
 * author (optionally only `peer`). The frame author is authoritative; payload
 * fields never name who is speaking.
 * @param {AgentPresenceSession} session
 * @param {{ peer?: string, topic?: string, onChange?: (previews: AgentReplyPreview[]) => void, signal?: AbortSignal }} [options]
 */
export function watchAgentStreams(session, {
  peer,
  topic = STREAM_TOPIC,
  onChange,
  signal,
} = {}) {
  if (!session?.signals) throw Error('AGENT_STREAM_SESSION_REQUIRED');
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, signal, session.signal].filter(value => value !== undefined));
  /** @type {Map<string, AgentReplyPreview>} */
  const streams = new Map();
  const emitChange = () => { try { onChange?.([...streams.values()]); } catch { /* UI callback */ } };
  const loop = (async () => {
    try {
      // `signals` was checked above
      for await (const frame of /** @type {NonNullable<AgentPresenceSession['signals']>} */ (session.signals).subscribe({ topics: [topic], signal: lifetime })) {
        if (peer && frame.authorId !== peer) continue;
        if (!frame.payload || typeof frame.payload !== 'object' || Array.isArray(frame.payload)) continue;
        // Another device's words: each field is checked or coerced as it is read
        const value = /** @type {Record<string, unknown>} */ (frame.payload);
        if (value.done || !String(value.text ?? '').trim()) streams.delete(frame.authorId);
        else {
          streams.set(frame.authorId, {
            id: frame.authorId,
            author: frame.authorId,
            senderHandle: typeof value.handle === 'string' && value.handle ? value.handle : undefined,
            messageAuthor: /** @type {string} */ (value.messageAuthor),
            messageOperationId: /** @type {string} */ (value.messageOperationId),
            text: String(value.text).slice(0, 8000),
            atMs: Number.isSafeInteger(value.atMs) ? /** @type {number} */ (value.atMs) : Date.now(),
          });
        }
        emitChange();
      }
    } catch { /* Observation failure ends previews; durable replies remain. */ }
  })();
  return Object.freeze({ snapshot: () => [...streams.values()], done: loop, close() { stop.abort(); } });
}

/**
 * Pure failover detector for primary agent unavailability.
 * Returns null when suppressed (offline, no primary, healthy primary, or no healthy backup).
 * @template {{ sentAtMs?: number }} M
 * @param {{ roster?: AgentRoster | null, liveMap?: Readonly<Record<string, Partial<AgentLiveState>>>, online?: boolean, lastPendingUserMessage?: M | null, primaryOfflineSinceMs?: number | null, now?: number, offlineThresholdMs?: number, unackThresholdMs?: number }} [options]
 */
export function evaluateFailover({
  roster,
  liveMap = {},
  online = true,
  lastPendingUserMessage = null,
  primaryOfflineSinceMs = null,
  now = Date.now(),
  offlineThresholdMs = 30_000,
  unackThresholdMs = 12_000,
} = {}) {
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
  if (backups.length === 0) return null;

  const backup = backups[0];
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
