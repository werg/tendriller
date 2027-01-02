// The page's one conversation: messages, receipts, reactions, asks and their decisions, and room
// controls, with their complete read projection. People and agents write the same signed facts.
export default `import { appendEvents, readFeed, collectEvents, contentResourceRoots } from 'tendriller/retained-feed';
import { withDb } from 'chronolog/sqlite-helpers';
const AUTHOR = /^[a-f0-9]{64}$/u;
// A recipient may be named by its signing key, as the page's list of agents gives it
const RECIPIENT = /^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/u;
const validRecipient = value => value === '*' || (typeof value === 'string' && RECIPIENT.test(value));
const validHandle = value => value === '*' || (typeof value === 'string' && /^[a-z][a-z0-9_-]{1,31}$/u.test(value));
const validRoom = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_:/-]{0,63}$/u.test(value);
const REACTIONS = ['👍', '❤️', '😂', '🎉', '👀', '✅', '🙏', '🚀'];
const ALL_ROOMS = '*';

const refKey = (author, operationId) => author + ':' + operationId;
function parseTimestamp(value) {
  if (typeof value !== 'string' || !/^\\d+$/.test(value)) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) ? result : null;
}
const fail = code => { throw Error(code); };
const isAgent = (ctx, author) => typeof ctx?.can === 'function' && ctx.can('agent', author) === true;

// Events of one topic, in log order, read from the retained feed without the whole projection.
function topicPayloads(state, topic, where = null, args = []) {
  if (!state?.dbRoot) return [];
  return withDb(state.dbRoot, db => db.query('SELECT author, operation_id, ts, payload FROM feed WHERE topic = ?' + (where ? ' AND ' + where : '') + ' ORDER BY position', [topic, ...args]).rows
    .map(row => ({ author: String(row[0]), operationId: String(row[1]), atMs: parseTimestamp(String(row[2])), payload: JSON.parse(String(row[3])) })));
}

/** Room controls in log order: the last one for a room (or for every room) holds. */
function hushedRoom(state, room) {
  let hushed = false;
  for (const { payload } of topicPayloads(state, 'agent/room')) {
    if (payload.room === room || payload.room === ALL_ROOMS) hushed = payload.hushed === true;
  }
  return hushed;
}

function validateMessage(input, state, tx, ctx) {
  if (!Array.isArray(input.to) || input.to.some(item => !validRecipient(item))) fail('AGENT_MESSAGE_RECIPIENT_INVALID');
  if (input.room !== undefined && !validRoom(input.room)) fail('AGENT_MESSAGE_ROOM_INVALID');
  if (input.fromHandle !== undefined && !/^[a-z][a-z0-9_-]{1,31}$/u.test(input.fromHandle)) fail('AGENT_MESSAGE_FROM_HANDLE_INVALID');
  if (input.toHandles !== undefined && (!Array.isArray(input.toHandles) || input.toHandles.some(item => !validHandle(item)))) fail('AGENT_MESSAGE_TO_HANDLES_INVALID');
  if (input.inReplyTo && !AUTHOR.test(input.inReplyTo.author)) fail('AGENT_MESSAGE_REPLY_AUTHOR_INVALID');
  if (input.ask) {
    if (input.channel !== 'chat') fail('AGENT_ASK_CHANNEL_INVALID');
    const options = input.ask.options ?? (input.ask.kind === 'approval' ? ['approve', 'deny'] : []);
    if (input.ask.kind === 'approval' && options.length < 2) fail('AGENT_ASK_OPTIONS_INVALID');
    if (new Set(options).size !== options.length) fail('AGENT_ASK_OPTIONS_INVALID');
  }
  if (input.file && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}\\.[a-zA-Z0-9]{1,10}$/u.test(input.file.name)) fail('AGENT_FILE_NAME_INVALID');
  // A relayed copy is a person's: an agent speaks for itself
  if (input.relay && isAgent(ctx, tx.author)) fail('AGENT_RELAY_PEOPLE_ONLY');
  if (input.channel === 'chat' && isAgent(ctx, tx.author) && hushedRoom(state, input.room ?? 'main')) fail('AGENT_ROOM_HUSHED');
  return input;
}

function askOf(state, author, operationId) {
  const [message] = topicPayloads(state, 'agent/message', 'author = ? AND operation_id = ?', [author, operationId]);
  return message?.payload?.ask ? message : null;
}

const decisionText = (ask, decision, note) => {
  const subject = ask.payload.ask.title ? ' “' + ask.payload.ask.title + '”' : '';
  const word = /^approve$/i.test(decision) ? 'Approved' : /^deny$/i.test(decision) ? 'Denied' : 'Answered';
  return (word + subject + (word === 'Answered' ? ': ' + decision : '') + (note ? ' — ' + note : '')).slice(0, 8000);
};

const commands = {
  agentMessage(input, state, tx, ctx) {
    return [{ topic: 'agent/message', payload: validateMessage(input, state, tx, ctx) }];
  },
  agentReceipt(input) {
    if (!AUTHOR.test(input.messageAuthor)) fail('AGENT_RECEIPT_AUTHOR_INVALID');
    return [{ topic: 'agent/receipt', payload: input }];
  },
  agentReaction(input) {
    if (!AUTHOR.test(input.messageAuthor)) fail('AGENT_REACTION_AUTHOR_INVALID');
    if (!REACTIONS.includes(input.emoji)) fail('AGENT_REACTION_EMOJI_INVALID');
    return [{ topic: 'agent/reaction', payload: input }];
  },
  agentDecide(input, state, tx, ctx) {
    if (isAgent(ctx, tx.author)) fail('AGENT_CANNOT_DECIDE');
    if (!AUTHOR.test(input.messageAuthor)) fail('AGENT_DECIDE_AUTHOR_INVALID');
    const ask = askOf(state, input.messageAuthor, input.messageOperationId);
    if (!ask) fail('AGENT_DECIDE_UNKNOWN_ASK');
    // The earliest decision in log order wins; a later one is refused, never merged
    if (topicPayloads(state, 'agent/decision').some(({ payload }) => payload.messageAuthor === input.messageAuthor
      && payload.messageOperationId === input.messageOperationId)) fail('AGENT_DECIDE_ALREADY_DECIDED');
    const options = ask.payload.ask.options ?? (ask.payload.ask.kind === 'approval' ? ['approve', 'deny'] : []);
    if (ask.payload.ask.kind === 'approval' && !options.includes(input.decision)) fail('AGENT_DECIDE_OPTION_INVALID');
    const decision = { ...input, ...(ask.payload.ask.id ? { askId: ask.payload.ask.id } : {}) };
    // The answer is also a reply to the asker, so every route that wakes on messages wakes on it
    const reply = {
      channel: 'chat', to: [ask.author],
      ...(ask.payload.fromHandle ? { toHandles: [ask.payload.fromHandle] } : {}),
      ...(ask.payload.room ? { room: ask.payload.room } : {}),
      text: decisionText(ask, input.decision, input.note),
      data: JSON.stringify({ kind: 'decision', ...(ask.payload.ask.id ? { askId: ask.payload.ask.id } : {}), decision: input.decision }),
      inReplyTo: { author: ask.author, operationId: ask.operationId },
    };
    return [{ topic: 'agent/decision', payload: decision }, { topic: 'agent/message', payload: reply }];
  },
  agentRoom(input, state, tx, ctx) {
    if (isAgent(ctx, tx.author)) fail('AGENT_ROOM_PEOPLE_ONLY');
    if (input.room !== ALL_ROOMS && !validRoom(input.room)) fail('AGENT_ROOM_INVALID');
    return [{ topic: 'agent/room', payload: input }];
  },
};

export function projectAgentFeed(events) {
  const messages = [];
  const activity = [];
  const rooms = new Map();
  const receipts = {};
  const byRef = new Map();
  const reactions = new Map();
  const decisions = new Map();
  const controls = {};
  for (const event of events) {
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
        ...(payload.ask ? { ask: { kind: payload.ask.kind, ...(payload.ask.id ? { id: payload.ask.id } : {}), ...(payload.ask.title ? { title: payload.ask.title } : {}),
          options: payload.ask.options ?? (payload.ask.kind === 'approval' ? ['approve', 'deny'] : []) } } : {}),
        ...(payload.relay ? { relay: payload.relay } : {}),
        ...(payload.file ? { file: payload.file } : {}),
        hopCount: typeof payload.hopCount === 'number' ? payload.hopCount : 0,
        expectReply: payload.expectReply !== false,
        replyToUser: payload.replyToUser === true,
      };
      byRef.set(refKey(entry.author, entry.operationId), entry);
      if (!rooms.has(room)) rooms.set(room, []);
      rooms.get(room).push(entry);
      if (entry.channel === 'agents') activity.push(entry);
      else messages.push(entry);
    } else if (event.topic === 'agent/receipt') {
      const key = refKey(payload.messageAuthor, payload.messageOperationId);
      const list = (receipts[key] ??= []);
      const item = { author: event.author, operationId: event.operationId, eventId: event.id, runId: payload.runId, state: payload.state ?? 'seen', atMs };
      const existingIdx = list.findIndex(r => r.author === item.author && r.runId === item.runId);
      if (existingIdx >= 0) list[existingIdx] = item;
      else list.push(item);
    } else if (event.topic === 'agent/reaction') {
      const key = refKey(payload.messageAuthor, payload.messageOperationId);
      const byEmoji = reactions.get(key) ?? new Map();
      const authors = byEmoji.get(payload.emoji) ?? new Set();
      if (payload.active) authors.add(event.author);
      else authors.delete(event.author);
      byEmoji.set(payload.emoji, authors);
      reactions.set(key, byEmoji);
    } else if (event.topic === 'agent/decision') {
      const key = refKey(payload.messageAuthor, payload.messageOperationId);
      if (!decisions.has(key)) decisions.set(key, { decision: payload.decision, ...(payload.note ? { note: payload.note } : {}), author: event.author, operationId: event.operationId, atMs });
    } else if (event.topic === 'agent/room') {
      if (payload.room === ALL_ROOMS) for (const room of Object.keys(controls)) delete controls[room];
      controls[payload.room] = { hushed: payload.hushed === true, author: event.author, atMs, ...(payload.note ? { note: payload.note } : {}) };
    }
  }
  const asks = [];
  for (const [key, entry] of byRef) {
    const byEmoji = reactions.get(key);
    if (byEmoji) {
      const list = [...byEmoji].filter(([, authors]) => authors.size).map(([emoji, authors]) => ({ emoji, count: authors.size, authors: [...authors] }));
      if (list.length) entry.reactions = list;
    }
    if (entry.ask) {
      const decision = decisions.get(key);
      if (decision) entry.decision = decision;
      asks.push(entry);
    }
  }
  return { messages, activity, rooms: Object.fromEntries(rooms), receipts, asks, controls };
}

const applicationProgram = {
  reduce(state, tx, ctx) {
    const { command, arguments: input } = tx.payload ?? {};
    if (!Object.hasOwn(commands, command)) return { ok: false, code: 'unknown_command' };
    let events;
    try { events = commands[command](input, state, tx, ctx); } catch (error) { return { ok: false, code: String(error.message) }; }
    return appendEvents(state, tx, ctx, events);
  },
  query(state, request, ctx) {
    switch (request?.query) {
      case 'feed': return readFeed(state, request.arguments);
      case 'agentFeed': return projectAgentFeed(collectEvents(state));
      case 'forkResources': {
        if (!Array.isArray(request.arguments?.topics)) throw Error('invalid_topics');
        if (!request.arguments.topics.includes(ctx?.config?.agentTopic ?? 'agent/message')) return [];
        const refs = [];
        for (const event of collectEvents(state, ['agent/message'])) {
          if (typeof event.payload?.data !== 'string') continue;
          let data;
          try { data = JSON.parse(event.payload.data); } catch { continue; }
          if (data?.attachmentRefs && typeof data.attachmentRefs === 'object') refs.push(...Object.values(data.attachmentRefs));
        }
        return contentResourceRoots(refs);
      }
      default: throw Error('unknown_query');
    }
  },
};
`;
