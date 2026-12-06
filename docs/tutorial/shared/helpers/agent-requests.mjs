import { defineCommand, defineQuery } from '@chronolog/peer-session/browser';

// Multi-agent Chronolog communication pipe.
// Use the authenticated event.author, never a claimed author in an input.
const str = (minLength, maxLength) => ({ type: 'string', minLength, maxLength });
const signingKey = { type: 'string', minLength: 3904, maxLength: 3904 };
const targetItem = { type: 'string', minLength: 1, maxLength: 3904 };

export const agentRequestTopics = Object.freeze(['agent/message', 'agent/receipt']);
export const agentBusTopics = agentRequestTopics;

/** Normalize a 3904-char hex or 1952-byte base64url/base64 ML-DSA-65 public key to lowercase hex. */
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

const validRecipient = value => value === '*' || (typeof value === 'string' && /^[a-f0-9]{3904}$/u.test(value));
const validHandle = value => value === '*' || (typeof value === 'string' && /^[a-z][a-z0-9_-]{1,31}$/u.test(value));
const validRoom = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_:/-]{0,63}$/u.test(value);

export const agentRequestCommands = Object.freeze({
  agentMessage: defineCommand({
    description: 'Post a durable message to a named chat channel or the agent backchannel.',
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
        hopCount: { type: 'integer', minimum: 0, maximum: 16 },
        expectReply: { type: 'boolean' },
        replyToUser: { type: 'boolean' },
      },
      required: ['channel', 'to', 'text'],
      additionalProperties: false,
    },
    prepare(input) {
      if (!Array.isArray(input.to) || input.to.some(item => !validRecipient(item))) {
        throw Error('AGENT_MESSAGE_RECIPIENT_INVALID');
      }
      if (input.room !== undefined && !validRoom(input.room)) {
        throw Error('AGENT_MESSAGE_ROOM_INVALID');
      }
      if (input.fromHandle !== undefined && !/^[a-z][a-z0-9_-]{1,31}$/u.test(input.fromHandle)) {
        throw Error('AGENT_MESSAGE_FROM_HANDLE_INVALID');
      }
      if (input.toHandles !== undefined && (!Array.isArray(input.toHandles) || input.toHandles.some(item => !validHandle(item)))) {
        throw Error('AGENT_MESSAGE_TO_HANDLES_INVALID');
      }
      if (input.inReplyTo && !/^[a-f0-9]{3904}$/u.test(input.inReplyTo.author)) {
        throw Error('AGENT_MESSAGE_REPLY_AUTHOR_INVALID');
      }
      return [{ topic: 'agent/message', input }];
    },
  }),
  agentReceipt: defineCommand({
    description: 'Record a durable seen/thinking/done receipt for an agent message.',
    input: {
      type: 'object',
      properties: {
        messageAuthor: signingKey,
        messageOperationId: str(1, 512),
        runId: str(1, 128),
        state: { type: 'string', enum: ['seen', 'thinking', 'done', 'error'] },
      },
      required: ['messageAuthor', 'messageOperationId', 'runId', 'state'],
      additionalProperties: false,
    },
    prepare(input) {
      if (!/^[a-f0-9]{3904}$/u.test(input.messageAuthor)) {
        throw Error('AGENT_RECEIPT_AUTHOR_INVALID');
      }
      return [{ topic: 'agent/receipt', input }];
    },
  }),
});

export const agentBusCommands = agentRequestCommands;

const refKey = (author, operationId) => `${author}:${operationId}`;

function parseTimestamp(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) ? result : null;
}

/** One coherent materialized snapshot of chat messages, rooms, agent backchannel activity, and receipts. */
export async function readAgentFeed(view) {
  const messages = [];
  const activity = [];
  const rooms = new Map();
  const receipts = {};
  let cursor;
  for (;;) {
    const batch = await view.readEvents({
      topics: agentRequestTopics,
      limit: 128,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const event of batch.events) {
      const payload = event.payload ?? {};
      const atMs = parseTimestamp(event.authorTimestampMs);
      if (event.topic === 'agent/message') {
        const channel = payload.channel === 'agents' ? 'agents' : 'chat';
        const room = typeof payload.room === 'string' && payload.room ? payload.room : (channel === 'agents' ? 'agents' : 'main');
        const entry = {
          author: event.author,
          operationId: event.operationId,
          eventId: event.id,
          atMs,
          channel,
          room,
          ...(typeof payload.fromHandle === 'string' && payload.fromHandle ? { fromHandle: payload.fromHandle.toLowerCase() } : {}),
          to: Array.isArray(payload.to) ? payload.to : [],
          ...(Array.isArray(payload.toHandles) && payload.toHandles.length ? { toHandles: payload.toHandles.map(h => String(h).toLowerCase()) } : {}),
          text: String(payload.text ?? ''),
          ...(payload.data !== undefined ? { data: payload.data } : {}),
          ...(Array.isArray(payload.attachments) ? { attachments: payload.attachments } : {}),
          ...(payload.inReplyTo ? { inReplyTo: payload.inReplyTo } : {}),
          hopCount: typeof payload.hopCount === 'number' ? payload.hopCount : 0,
          expectReply: payload.expectReply !== false,
          replyToUser: payload.replyToUser === true,
        };
        if (!rooms.has(room)) rooms.set(room, []);
        rooms.get(room).push(entry);
        if (entry.channel === 'agents') activity.push(entry);
        else messages.push(entry);
      } else if (event.topic === 'agent/receipt') {
        const key = refKey(payload.messageAuthor, payload.messageOperationId);
        const list = (receipts[key] ??= []);
        const item = {
          author: event.author,
          operationId: event.operationId,
          eventId: event.id,
          runId: payload.runId,
          state: payload.state ?? 'seen',
          atMs,
        };
        const existingIdx = list.findIndex(r => r.author === item.author && r.runId === item.runId);
        if (existingIdx >= 0) list[existingIdx] = item;
        else list.push(item);
      }
    }
    if (!batch.hasMore) return { messages, activity, rooms: Object.fromEntries(rooms), receipts };
    if (batch.cursor === cursor) throw Error('AGENT_FEED_CURSOR_STALLED');
    cursor = batch.cursor;
  }
}

export const agentRequestQueries = Object.freeze({
  agentFeed: defineQuery({
    description: 'Read materialized chat messages, named rooms, agent backchannel activity, and receipts.',
    input: { type: 'null' },
    read: readAgentFeed,
  }),
});

export const agentBusQueries = agentRequestQueries;

/** Parse @handle, @all, and spoken prefixes ("Hey <handle>, ...") against the page roster and active session handles. */
export function parseAddressing(text, roster, { extraAgents = [], allowUnknownHandles = false } = {}) {
  const source = String(text ?? '');
  const baseAgents = Array.isArray(roster) ? roster : (roster?.agents ?? []);
  const agents = [...baseAgents, ...(Array.isArray(extraAgents) ? extraAgents : [])];
  const byHandle = new Map();
  for (const a of agents) {
    const h = String(a?.handle ?? '').toLowerCase();
    if (h && !byHandle.has(h)) byHandle.set(h, a);
  }
  const to = [];
  const toHandles = [];
  const handles = [];
  let broadcast = false;

  const addHandle = raw => {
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
    const key = normalizePublicKeyHex(agent.public_key ?? agent.publicKey);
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
export function verifiedAgentHandle(message, agents = [], aliases = []) {
  const claimed = typeof message?.fromHandle === 'string' ? message.fromHandle.toLowerCase() : null;
  const author = normalizePublicKeyHex(message?.author);
  if (!claimed || !author) return null;
  const matches = agent => String(agent.handle ?? '').toLowerCase() === claimed;
  const roster = agents.filter(matches);
  const candidates = roster.length ? roster : aliases.filter(matches);
  if (!candidates.length || !candidates.every(agent => normalizePublicKeyHex(agent.public_key ?? agent.publicKey) === author)) return null;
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
export function shouldAgentRespond(message, { selfPublicKey, selfHandle, roster, rooms = null, maxHops = 5 } = {}) {
  const selfHex = normalizePublicKeyHex(selfPublicKey);
  if (!message || !selfHex) return false;
  const authorHex = normalizePublicKeyHex(message.author) ?? message.author;
  const cleanSelfHandle = selfHandle ? String(selfHandle).toLowerCase() : null;
  const agents = Array.isArray(roster) ? roster : (roster?.agents ?? []);
  const msgFromHandle = verifiedAgentHandle(message, agents);
  if (authorHex === selfHex && (!msgFromHandle || !cleanSelfHandle || msgFromHandle === cleanSelfHandle)) return false;
  if (message.expectReply === false) return false;
  const hopCount = typeof message.hopCount === 'number' ? message.hopCount : 0;
  if (hopCount >= maxHops) return false;

  const toHandles = Array.isArray(message.toHandles) ? message.toHandles.map(h => String(h).toLowerCase()) : [];
  const to = Array.isArray(message.to) ? message.to : [];
  if (toHandles.includes('*') || to.includes('*')) return true;
  if (toHandles.length > 0) {
    if (cleanSelfHandle) return toHandles.includes(cleanSelfHandle) && (!to.length || to.some(entry => normalizePublicKeyHex(entry) === selfHex));
    // If the caller did not supply selfHandle, fall back to key match if keys were also attached.
    return to.some(entry => normalizePublicKeyHex(entry) === selfHex);
  }
  if (to.length > 0) return to.some(entry => normalizePublicKeyHex(entry) === selfHex);

  // Unaddressed message: never auto-wake on agents backchannel, and respect optional room subscriptions.
  if (message.channel === 'agents') return false;
  if (Array.isArray(rooms) && rooms.length > 0) {
    const msgRoom = message.room ?? 'main';
    if (!rooms.includes(msgRoom)) return false;
  }
  const primaryId = Array.isArray(roster) ? null : (roster?.primary_agent_id ?? roster?.primaryId ?? null);
  const selfEntry = agents.find(a => {
    const entryHex = normalizePublicKeyHex(a.public_key ?? a.publicKey);
    return (entryHex !== null && entryHex === selfHex)
      || (cleanSelfHandle && String(a.handle ?? '').toLowerCase() === cleanSelfHandle);
  });
  if (!selfEntry) return false;
  if (primaryId) return selfEntry.id === primaryId;
  return Boolean(selfEntry.is_primary ?? selfEntry.isPrimary);
}

/** Determine delivery status of a user message from receipts and replies. */
export function messageDelivery(message, feed) {
  if (!message) return 'delivered';
  // A signer cannot acknowledge or answer its own message on someone else's behalf.
  const replies = [...(feed?.messages ?? []), ...(feed?.activity ?? [])].filter(m => m.author !== message.author
    && m.inReplyTo?.author === message.author && m.inReplyTo?.operationId === message.operationId);
  if (replies.length > 0) return 'answered';
  const list = (feed?.receipts?.[refKey(message.author, message.operationId)] ?? []).filter(r => r.author !== message.author);
  if (list.some(r => r.state === 'done')) return 'answered';
  if (list.some(r => r.state === 'thinking')) return 'thinking';
  if (list.some(r => r.state === 'seen')) return 'seen';
  return 'delivered';
}

// ---------------------------------------------------------------- Ephemeral Agent Cards & Streams
// Live presence and streaming reply previews travel over session.signals and
// write ZERO durable Chronolog records, so idle agents never consume history.

const PRESENCE_TOPIC = 'agent/presence';
const PRESENCE_PING_TOPIC = 'agent/presence/ping';
const STREAM_TOPIC = 'agent/stream';

const presenceText = (value, limit = 128) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
const presenceStates = new Set(['listening', 'busy', 'stopped']);
// Card fields are optional on the wire; a worker without a card still announces liveness.
// `routeReachable` only says the worker's delivery route answered a read-only status probe;
// `idleWakeVerified` says the worker holds durable evidence that a notice delivered to an idle
// conversation started a follow-up turn that completed. Only the latter means an idle agent wakes.
const validCard = value => (value.handle === undefined || value.handle === '' || /^[a-z][a-z0-9_-]{1,31}$/u.test(value.handle))
  && (value.bio === undefined || (typeof value.bio === 'string' && value.bio.length <= 160))
  && (value.capabilities === undefined || (Array.isArray(value.capabilities) && value.capabilities.length <= 16
    && value.capabilities.every(item => presenceText(item, 64))))
  && (value.isPrimary === undefined || typeof value.isPrimary === 'boolean')
  && (value.route === undefined || presenceText(value.route, 64))
  && (value.routeReachable === undefined || typeof value.routeReachable === 'boolean')
  && (value.idleWakeVerified === undefined || typeof value.idleWakeVerified === 'boolean')
  && (value.detail === undefined || (typeof value.detail === 'string' && value.detail.length <= 128));
const cardOf = value => ({ handle: value.handle ?? '', bio: value.bio ?? '',
  capabilities: [...(value.capabilities ?? [])], isPrimary: value.isPrimary === true,
  ...(value.route !== undefined ? { route: value.route } : {}),
  ...(value.routeReachable !== undefined ? { routeReachable: value.routeReachable } : {}),
  ...(value.idleWakeVerified !== undefined ? { idleWakeVerified: value.idleWakeVerified } : {}),
  ...(value.detail !== undefined && value.detail !== '' ? { detail: value.detail } : {}) });
const validPresence = value => value && typeof value === 'object' && !Array.isArray(value)
  && presenceText(value.consumerId) && presenceText(value.runId) && presenceText(value.role)
  && presenceStates.has(value.state) && Array.isArray(value.topics)
  && value.topics.length > 0 && value.topics.length <= 32
  && value.topics.every(item => presenceText(item))
  && Number.isSafeInteger(value.startedAtMs) && value.startedAtMs >= 0
  && Number.isSafeInteger(value.atMs) && value.atMs >= value.startedAtMs
  && validCard(value);
const positiveMs = value => Number.isSafeInteger(value) && value > 0;

/**
 * Announce an Agent Card only from the actual message worker, after its first
 * successful read. Bind `signal` to that worker's lifetime, not the shared native
 * page owner: a connected owner alone does not mean anyone is handling messages.
 * Announcements are sent only while at least one peer is connected.
 */
export function announceAgentPresence(session, {
  // Streams are already scoped by the full authenticated signer. Keep the
  // default worker name within the stream-id bound independently of key size.
  consumerId = 'agent',
  runId = crypto.randomUUID(),
  role = 'agent',
  topics = ['chat'],
  state = 'listening',
  handle = '',
  bio = '',
  capabilities = ['chat'],
  isPrimary = false,
  route = undefined,
  routeReachable = undefined,
  idleWakeVerified = undefined,
  detail = undefined,
  intervalMs = 15_000,
  ttlMs = 30_000,
  topic = PRESENCE_TOPIC,
  pingTopic = PRESENCE_PING_TOPIC,
  signal,
} = {}) {
  if (!session?.signals) throw Error('AGENT_PRESENCE_SESSION_REQUIRED');
  let card = {
    handle,
    bio,
    capabilities: Array.isArray(capabilities) ? [...capabilities] : capabilities,
    isPrimary,
    ...(route !== undefined ? { route } : {}),
    ...(routeReachable !== undefined ? { routeReachable } : {}),
    ...(idleWakeVerified !== undefined ? { idleWakeVerified } : {}),
    ...(detail !== undefined ? { detail } : {}),
  };
  if (!presenceText(consumerId) || !presenceText(runId) || !presenceText(role)
    || !Array.isArray(topics) || !topics.length || topics.length > 32
    || !topics.every(item => presenceText(item)) || !presenceStates.has(state)
    || !validCard(card) || !positiveMs(intervalMs) || !positiveMs(ttlMs)) throw Error('AGENT_PRESENCE_OPTIONS_INVALID');
  const selectedTopics = [...new Set(topics)];
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, signal, session.signal].filter(Boolean));
  const startedAtMs = Date.now();
  let currentState = state, active = !lifetime.aborted, timer, closing, publishing;
  let publishPending = false;
  let offStatus = () => {};

  const hasPeer = () => (session.status?.connectedPeers ?? 0) > 0;
  const payload = next => ({ consumerId, runId, role, topics: selectedTopics, ...card,
    capabilities: [...card.capabilities], state: next, startedAtMs, atMs: Math.max(startedAtMs, Date.now()) });
  const publish = () => {
    if (!active || lifetime.aborted || !hasPeer()) return Promise.resolve();
    publishPending = true;
    if (publishing) return publishing;
    publishing = (async () => {
      while (publishPending && active && !lifetime.aborted && hasPeer()) {
        publishPending = false;
        try { await session.signals.send(topic, payload(currentState), { ttlMs, signal: lifetime, awaitDispatch: true, stream: { streamId: consumerId } }); }
        catch { /* Signals are disposable; they do not acknowledge any message. */ }
      }
    })().finally(() => { publishing = undefined; });
    return publishing;
  };
  const close = () => {
    if (closing) return closing;
    active = false;
    publishPending = false;
    clearInterval(timer);
    offStatus();
    lifetime.removeEventListener('abort', onAbort);
    closing = (async () => {
      if (session.signal?.aborted) return;
      const finalSignal = AbortSignal.any([AbortSignal.timeout(1000), session.signal].filter(Boolean));
      let abort;
      try {
        // Stop owned announcements before the final state. This shares the
        // existing one-second shutdown budget and cannot wait on a stuck sender.
        if (publishing) await Promise.race([publishing, new Promise(resolve => {
          abort = resolve;
          finalSignal.addEventListener('abort', abort, { once: true });
          if (finalSignal.aborted) resolve();
        })]);
        stop.abort();
        finalSignal.throwIfAborted();
        await session.signals.send(topic, payload('stopped'), {
          ttlMs, signal: finalSignal, awaitDispatch: true,
          stream: { streamId: consumerId },
        });
      } catch { /* Abrupt loss is represented by expiry on observers. */ }
      finally { stop.abort(); if (abort) finalSignal.removeEventListener('abort', abort); }
    })();
    return closing;
  };
  const onAbort = () => { void close(); };
  if (active) {
    timer = setInterval(() => { void publish(); }, intervalMs);
    // Announce again whenever a new peer link appears, not on every status change.
    let announcedLink = null;
    offStatus = session.onStatus(status => {
      const link = (status?.connectedPeers ?? 0) > 0 ? JSON.stringify([status.connectionRevision ?? null]) : null;
      if (link !== null && link !== announcedLink) void publish();
      announcedLink = link;
    });
    lifetime.addEventListener('abort', onAbort, { once: true });
  }

  const pingLoop = (async () => {
    if (!active) return;
    try {
      for await (const frame of session.signals.subscribe({ topics: [pingTopic], mode: 'all', signal: lifetime })) {
        if (frame.authorId === session.identity.publicKey) continue;
        const request = frame.payload;
        if (request?.for && request.for !== session.identity.publicKey) continue;
        if (request?.consumerId && request.consumerId !== consumerId) continue;
        if (request?.requestTopic && !selectedTopics.includes(request.requestTopic)) continue;
        void publish();
      }
    } catch { /* Loss of the presence subscription also ends this announcement. */ }
    finally { await close(); }
  })();
  void publish();

  return Object.freeze({
    setState(next) {
      if (!presenceStates.has(next)) throw Error('AGENT_PRESENCE_STATE_INVALID');
      if (!active) return;
      currentState = next;
      void publish();
    },
    updateCard(patch) {
      const next = { ...card, ...patch };
      if (!validCard(next)) throw Error('AGENT_PRESENCE_OPTIONS_INVALID');
      card = {
        handle: next.handle,
        bio: next.bio,
        capabilities: [...next.capabilities],
        isPrimary: next.isPrimary,
        ...(next.route !== undefined ? { route: next.route } : {}),
        ...(next.routeReachable !== undefined ? { routeReachable: next.routeReachable } : {}),
        ...(next.idleWakeVerified !== undefined ? { idleWakeVerified: next.idleWakeVerified } : {}),
        ...(next.detail !== undefined ? { detail: next.detail } : {}),
      };
      void publish();
    },
    ping: publish,
    done: pingLoop,
    close,
  });
}

// Accept one worker's frames in signed-session order; a restarted run must be newer.
function acceptPresence(previous, frame, value) {
  if (!previous) return true;
  if (previous.signalSession === frame.sessionId && frame.sequence <= previous.sequence) return false;
  if ((previous.signalSession !== frame.sessionId || previous.value.runId !== value.runId)
    && value.startedAtMs <= previous.value.startedAtMs) return false;
  if (previous.value.runId === value.runId && value.startedAtMs !== previous.value.startedAtMs) return false;
  return true;
}

/** Observe one actual worker/topic; a connected peer alone is not availability. */
export function watchAgentPresence(session, {
  peer,
  consumerId,
  requestTopic,
  topic = PRESENCE_TOPIC,
  pingTopic = PRESENCE_PING_TOPIC,
  staleAfterMs = 30_000,
  onChange,
  signal,
} = {}) {
  if (!session?.signals) throw Error('AGENT_PRESENCE_SESSION_REQUIRED');
  if (!positiveMs(staleAfterMs)
    || (consumerId !== undefined && !presenceText(consumerId))
    || (requestTopic !== undefined && !presenceText(requestTopic))) throw Error('AGENT_PRESENCE_OPTIONS_INVALID');
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, signal, session.signal].filter(Boolean));
  let latest = null, accepted = null, lastReceivedAtMs = 0, expiresAtMs = 0;
  let offStatus = () => {}, staleTimer;

  const snapshot = (now = Date.now()) => {
    if (lifetime.aborted || !latest) return { status: 'unknown', consumer: latest, ageMs: null };
    const ageMs = Math.max(0, now - lastReceivedAtMs);
    if (latest.state === 'stopped') return { status: 'stopped', consumer: latest, ageMs };
    if ((session.status?.connectedPeers ?? 0) === 0 || ageMs >= staleAfterMs || now >= expiresAtMs) {
      return { status: 'stale', consumer: latest, ageMs };
    }
    return { status: latest.state === 'busy' ? 'busy' : 'available', consumer: latest, ageMs };
  };
  const emitChange = () => { try { onChange?.(snapshot()); } catch { /* UI callback */ } };
  const requestPing = () => {
    if (lifetime.aborted) return;
    if ((session.status?.connectedPeers ?? 0) === 0) return;
    void session.signals.send(pingTopic, { for: peer ?? null, consumerId: consumerId ?? null,
      requestTopic: requestTopic ?? null, atMs: Date.now() },
    { ttlMs: 10_000, signal: lifetime }).catch(() => {});
  };
  const cleanup = () => { clearInterval(staleTimer); offStatus(); emitChange(); };
  if (!lifetime.aborted) {
    let watchedLink = null;
    offStatus = session.onStatus(status => {
      const link = (status?.connectedPeers ?? 0) > 0 ? JSON.stringify([status.connectionRevision ?? null]) : null;
      if (link !== null && link !== watchedLink) requestPing();
      else emitChange();
      watchedLink = link;
    });
    staleTimer = setInterval(emitChange, Math.max(2_000, Math.min(10_000, Math.floor(staleAfterMs / 3))));
    lifetime.addEventListener('abort', cleanup, { once: true });
  }
  const loop = (async () => {
    if (lifetime.aborted) return;
    try {
      // Stream selectors run before latest coalescing. Separate workers keep
      // separate slots; native signal sequence checks reject delayed older states.
      for await (const frame of session.signals.subscribe({
        topics: [topic], mode: 'latest', includeLatest: true, signal: lifetime,
        ...((peer || consumerId !== undefined) ? {
          streams: [{ ...(peer ? { authorId: peer } : {}),
            ...(consumerId !== undefined ? { streamId: consumerId } : {}) }],
        } : {}),
      })) {
        if (peer && frame.authorId !== peer) continue;
        const value = frame.payload;
        if (!validPresence(value)) continue;
        if (consumerId !== undefined && value.consumerId !== consumerId) continue;
        if (requestTopic !== undefined && !value.topics.includes(requestTopic)) continue;
        const sameWorker = accepted && latest.author === frame.authorId && latest.consumerId === value.consumerId;
        if (sameWorker && !acceptPresence(accepted, frame, value)) continue;
        accepted = { signalSession: frame.sessionId, sequence: frame.sequence, value };
        latest = { ...value, ...cardOf(value), topics: [...value.topics], author: frame.authorId };
        lastReceivedAtMs = Date.now();
        expiresAtMs = Number.isSafeInteger(frame.expiresAtMs) ? frame.expiresAtMs : 0;
        emitChange();
      }
    } catch { /* Observation failure is unknown, never a retained Live badge. */ }
    finally { stop.abort(); }
  })();
  requestPing();
  return Object.freeze({ snapshot, ping: requestPing, done: loop, close() { stop.abort(); } });
}

/**
 * Watch every agent's validated cards on the page. Each signer may run several
 * workers; the agent is online while any of its workers is live, busy while any
 * live worker is busy, and stopped only when all known workers stopped.
 * Enrolled-but-silent signers are reported offline when authority is inspectable.
 */
export function watchAgentsPresence(session, {
  topic = PRESENCE_TOPIC,
  pingTopic = PRESENCE_PING_TOPIC,
  staleAfterMs = 30_000,
  onChange,
  signal,
} = {}) {
  if (!session?.signals) throw Error('AGENT_PRESENCE_SESSION_REQUIRED');
  if (!positiveMs(staleAfterMs)) throw Error('AGENT_PRESENCE_OPTIONS_INVALID');
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, signal, session.signal].filter(Boolean));
  const workers = new Map(); // JSON[author, consumerId] -> { author, value, receivedAtMs, expiresAtMs, accepted }
  let enrolledKeys = new Set();

  const refreshAuthority = async () => {
    try {
      // `session.admission.roster()`: synchronous in-process, a forwarded promise on attached owners.
      const roster = typeof session.admission?.roster === 'function' ? await session.admission.roster() : null;
      const members = roster?.members ?? [];
      if (Array.isArray(members)) enrolledKeys = new Set(members.filter(m => m.reader || m.writer).map(m => m.publicKey));
    } catch { /* Optional authority inspection */ }
  };
  const snapshot = (now = Date.now()) => {
    const connected = !lifetime.aborted && (session.status?.connectedPeers ?? 0) > 0;
    const out = {};
    for (const key of enrolledKeys) out[key] = { enrolled: true, state: 'unknown' };
    const byAuthor = new Map();
    for (const worker of workers.values()) {
      const list = byAuthor.get(worker.author) ?? [];
      list.push(worker); byAuthor.set(worker.author, list);
    }
    for (const [author, list] of byAuthor) {
      const live = list.filter(item => item.value.state !== 'stopped' && connected
        && now - item.receivedAtMs < staleAfterMs && now < item.expiresAtMs);
      const newest = list.reduce((a, b) => (b.value.atMs > a.value.atMs ? b : a));
      const card = cardOf((live.length ? live.reduce((a, b) => (b.value.atMs > a.value.atMs ? b : a)) : newest).value);
      const state = live.some(item => item.value.state === 'busy') ? 'busy' : live.length ? 'online'
        : list.every(item => item.value.state === 'stopped') ? 'stopped' : 'offline';
      out[author] = {
        enrolled: enrolledKeys.size > 0 ? enrolledKeys.has(author) : true,
        state,
        chatReceiverActive: live.some(item => ['request-worker', 'conversation'].includes(item.value.role)
          && item.value.topics.includes('chat')),
        handle: card.handle || undefined,
        bio: card.bio || undefined,
        capabilities: [...card.capabilities],
        isPrimary: card.isPrimary,
        ...(card.route !== undefined ? { route: card.route } : {}),
        ...(card.routeReachable !== undefined ? { routeReachable: card.routeReachable } : {}),
        ...(card.idleWakeVerified !== undefined ? { idleWakeVerified: card.idleWakeVerified } : {}),
        ...(card.detail !== undefined ? { detail: card.detail } : {}),
        consumers: list.map(item => ({ consumerId: item.value.consumerId, role: item.value.role,
          topics: [...item.value.topics], state: item.value.state })),
        lastSeenAt: Math.max(...list.map(item => item.receivedAtMs)),
        stoppedAt: state === 'stopped' ? Math.max(...list.map(item => item.receivedAtMs)) : null,
      };
    }
    return out;
  };
  const emitChange = () => { try { onChange?.(snapshot()); } catch { /* UI callback */ } };
  const requestPing = () => {
    if (lifetime.aborted) return;
    if ((session.status?.connectedPeers ?? 0) === 0) return;
    void session.signals.send(pingTopic, { atMs: Date.now() }, { ttlMs: 10_000, signal: lifetime }).catch(() => {});
  };
  let offStatus = () => {}, staleTimer;
  if (!lifetime.aborted) {
    let watchedLink = null;
    offStatus = session.onStatus(status => {
      const link = (status?.connectedPeers ?? 0) > 0 ? JSON.stringify([status.connectionRevision ?? null]) : null;
      if (link !== null && link !== watchedLink) {
        void refreshAuthority().then(emitChange);
        requestPing();
      } else emitChange();
      watchedLink = link;
    });
    staleTimer = setInterval(emitChange, Math.max(2_000, Math.min(10_000, Math.floor(staleAfterMs / 3))));
    lifetime.addEventListener('abort', () => { clearInterval(staleTimer); offStatus(); emitChange(); }, { once: true });
  }
  const loop = (async () => {
    if (lifetime.aborted) return;
    try {
      // Latest mode keeps one slot per signer/session/worker stream and replays retained cards.
      for await (const frame of session.signals.subscribe({ topics: [topic], mode: 'latest', includeLatest: true, signal: lifetime })) {
        const value = frame.payload;
        if (!validPresence(value)) continue;
        const key = JSON.stringify([frame.authorId, value.consumerId]);
        const previous = workers.get(key);
        if (previous && !acceptPresence(previous.accepted, frame, value)) continue;
        workers.set(key, { author: frame.authorId, value, receivedAtMs: Date.now(),
          expiresAtMs: Number.isSafeInteger(frame.expiresAtMs) ? frame.expiresAtMs : 0,
          accepted: { signalSession: frame.sessionId, sequence: frame.sequence, value } });
        emitChange();
      }
    } catch { /* Observation failure is unknown, never a retained Live badge. */ }
    finally { stop.abort(); }
  })();
  void refreshAuthority().then(emitChange);
  requestPing();
  return Object.freeze({ snapshot, ping: requestPing, refreshAuthority, done: loop, close() { stop.abort(); } });
}

/** Native side: send an ephemeral streaming preview for an in-progress reply. */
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
  const author = normalizePublicKeyHex(messageAuthor);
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
  // Leave room inside the 16KiB signed frame for the full public key,
  // ML-DSA-65 signature, and bounded protocol metadata.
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
 */
export function watchAgentStreams(session, {
  peer,
  topic = STREAM_TOPIC,
  onChange,
  signal,
} = {}) {
  if (!session?.signals) throw Error('AGENT_STREAM_SESSION_REQUIRED');
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, signal, session.signal].filter(Boolean));
  const streams = new Map();
  const emitChange = () => { try { onChange?.([...streams.values()]); } catch { /* UI callback */ } };
  const loop = (async () => {
    try {
      for await (const frame of session.signals.subscribe({ topics: [topic], mode: 'all', signal: lifetime,
        ...(peer ? { streams: [{ authorId: peer }] } : {}) })) {
        if (peer && frame.authorId !== peer) continue;
        const value = frame.payload;
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        if (value.done || !String(value.text ?? '').trim()) streams.delete(frame.authorId);
        else {
          streams.set(frame.authorId, {
            id: frame.authorId,
            author: frame.authorId,
            senderHandle: typeof value.handle === 'string' && value.handle ? value.handle : undefined,
            messageAuthor: value.messageAuthor,
            messageOperationId: value.messageOperationId,
            text: String(value.text).slice(0, 8000),
            atMs: Number.isSafeInteger(value.atMs) ? value.atMs : Date.now(),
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
  const primaryLive = liveMap[primaryKey] ?? liveMap[primary.id];
  const primaryHealthy = primaryLive?.state === 'online' || primaryLive?.state === 'busy';
  if (primaryHealthy) return null;

  const backups = agents.filter(a => {
    if (a.id === primary.id) return false;
    if (a.kind === 'hosted-mcp') return true;
    const key = a.public_key ?? a.publicKey;
    const st = liveMap[key] ?? liveMap[a.id];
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
