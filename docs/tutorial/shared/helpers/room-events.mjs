import { requestKey, roomResult, directedRequest } from './room-protocol.mjs';
const prefix = 'tendril-room/v1 ';
export const reactions = ['👍', '❤️', '😂', '🎉', '👀'];
export function encodeRoom(event) {
  const body = prefix + JSON.stringify(event);
  if (body.length > 16384) throw Error('Message too large for this room.');
  return body;
}
// Rebuild from signed mail only. Folding a reply can never run a model or write a file.
// Scope ids and replies to the actual account. Neither the text nor a display handle confers authority.
export function roomView(mail, selfKey) {
  const messages = new Map(),
    marks = new Map(),
    files = new Map(),
    people = new Map(),
    legacy = new Map();
  for (const entry of mail) {
    const { body, from, timeMs } = entry;
    if (!from || typeof body !== 'string') continue;
    const actor = from.principal || from.author;
    const handle = from.user || 'member';
    const self = !!selfKey && selfKey === from.author;
    people.set(actor, { id: actor, handle, role: 'guest', is_self: self });
    const base = {
      senderId: actor,
      senderHandle: handle,
      role: 'user',
      senderRole: 'guest',
      isSelf: self,
      at: timeMs,
    };
    let event;
    if (body.startsWith(prefix)) {
      try {
        event = JSON.parse(body.slice(prefix.length));
      } catch {}
    }
    if (!event || typeof event.id !== 'string' || !requestKey.test(event.id)) {
      const stamp = actor + ':' + timeMs;
      const seq = legacy.get(stamp) ?? 0;
      legacy.set(stamp, seq + 1);
      const id = stamp + ':' + seq;
      messages.set(id, { ...base, id, text: body });
      continue;
    }
    const id = actor + ':' + event.id;
    if (
      event.kind === 'post' &&
      typeof event.text === 'string' &&
      event.text.length <= 4000 &&
      !messages.has(id)
    ) {
      messages.set(id, {
        ...base,
        id,
        text: event.text,
        ...(messages.has(event.replyTo) ? { replyTo: event.replyTo } : {}),
      });
    } else if (
      event.kind === 'reaction' &&
      messages.has(event.to) &&
      reactions.includes(event.emoji) &&
      typeof event.active === 'boolean'
    ) {
      const byEmoji = marks.get(event.to) ?? new Map(),
        byActor = byEmoji.get(event.emoji) ?? new Map();
      if (event.active) byActor.set(actor, self);
      else byActor.delete(actor);
      byEmoji.set(event.emoji, byActor);
      marks.set(event.to, byEmoji);
    } else if (event.kind === 'result') {
      const prompt = messages.get(id),
        answerId = id + ':reply';
      if (!prompt || messages.has(answerId)) continue;
      try {
        const { target } = directedRequest(prompt.text);
        const { answer, file } = roomResult(event, event.id);
        // A room participant relays this copy. Never represent it as a provider signature.
        const reply = {
          ...base,
          id: answerId,
          text: answer,
          replyTo: id,
          role: 'agent',
          senderRole: 'agent',
          isSelf: false,
          senderHandle: (target === 'cloud' ? 'Cloud' : 'Local') + ' · via ' + handle,
        };
        if (file) {
          const path = '/shared/proposals/' + event.id + '/' + file.name;
          reply.proposal = {
            id: answerId,
            title: file.name,
            path,
            summary: 'Creates one new file. Review before running.',
            status: 'pending',
            applyLabel: 'Save to shared files',
            preview: { code: file.content, language: file.name.split('.').pop() },
          };
          files.set(answerId, { path, text: file.content });
        }
        messages.set(answerId, reply);
      } catch {
        continue;
      }
    }
  }
  for (const [id, byEmoji] of marks) {
    messages.get(id).reactions = [...byEmoji]
      .filter(([, users]) => users.size)
      .map(([emoji, users]) => ({ emoji, count: users.size, isSelf: [...users.values()].some(Boolean) }));
  }
  return { messages: [...messages.values()], people: [...people.values()], files };
}
