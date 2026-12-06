// One pinned implementation for messages, receipts, and their complete read projection.
export default `import { appendEvents, readFeed, collectEvents, contentResourceRoots } from 'tendriller/retained-feed';
const validRecipient = value => value === '*' || (typeof value === 'string' && /^[a-f0-9]{3904}$/u.test(value));
const validHandle = value => value === '*' || (typeof value === 'string' && /^[a-z][a-z0-9_-]{1,31}$/u.test(value));
const validRoom = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_:/-]{0,63}$/u.test(value);


const refKey = (author, operationId) => author + ':' + operationId;
function parseTimestamp(value) {
  if (typeof value !== 'string' || !/^\\d+$/.test(value)) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) ? result : null;
}


const commands = {
agentMessage: function(input) {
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
      return input;
    },
agentReceipt: function(input) {
      if (!/^[a-f0-9]{3904}$/u.test(input.messageAuthor)) {
        throw Error('AGENT_RECEIPT_AUTHOR_INVALID');
      }
      return input;
    }
};
export function projectAgentFeed(events) {
  const messages = [];
  const activity = [];
  const rooms = new Map();
  const receipts = {};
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
  return { messages, activity, rooms: Object.fromEntries(rooms), receipts };
}
const applicationProgram = {
  reduce(state, tx, ctx) {
    const { command, arguments: input } = tx.payload ?? {};
    let payload;
    try { payload = commands[command](input); } catch (error) { return { ok: false, code: String(error.message) }; }
    const topic = command === 'agentMessage' ? 'agent/message' : 'agent/receipt';
    return appendEvents(state, tx, ctx, [{ topic, payload }]);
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
