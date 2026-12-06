// One topic owns participant profiles, transcript entries and notes.
export default `import { appendEvents, readFeed, collectEvents } from 'tendriller/retained-feed';
function parseMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\\d+$/.test(value)) return Number(value);
  return null;
}


function compareUtterances(a, b) {
  if (a.startedAtMs !== b.startedAtMs) return a.startedAtMs - b.startedAtMs;
  if (a.author !== b.author) return a.author < b.author ? -1 : 1;
  return (a.seq ?? 0) - (b.seq ?? 0);
}
const commands = {
callProfileSet: function(input) {
      return {
        displayName: input.displayName.trim(),
        ...(input.avatar ? { avatar: input.avatar } : {}),
      };
    },
callTranscriptAppend: function(input) {
      const text = input.text.trim();
      if (!text) throw Error('CALL_UTTERANCE_EMPTY');
      return { ...input, text };
    },
callNoteAdd: function(input) {
      const text = input.text.trim();
      if (!text) throw Error('CALL_NOTE_EMPTY');
      return { ...input, text };
    }
};
const eventTopics = { callProfileSet: 'call/profile', callTranscriptAppend: 'call/utterance', callNoteAdd: 'call/note' };
function projectCallState(events, input = null) {
  const callId = input?.callId || null;
  const sinceMs = typeof input?.sinceMs === 'number' ? input.sinceMs : null;
  const limit = typeof input?.limit === 'number' && input.limit > 0 ? Math.min(2000, input.limit) : null;
  const profiles = {};
  const utterancesById = new Map();
  const notes = [];
  for (const event of events) {
      const payload = event.payload ?? {};
      const atMs = parseMs(event.authorTimestampMs) ?? 0;
      if (event.topic === 'call/profile') {
        profiles[event.author] = {
          author: event.author,
          displayName: String(payload.displayName ?? '').trim() || event.author.slice(0, 8),
          ...(payload.avatar ? { avatar: String(payload.avatar) } : {}),
          updatedAtMs: atMs,
        };
      } else if (event.topic === 'call/utterance') {
        if (callId && payload.callId !== callId) continue;
        const startedAtMs = parseMs(payload.startedAtMs) ?? atMs;
        if (sinceMs !== null && startedAtMs < sinceMs) continue;
        const utteranceId = String(payload.utteranceId ?? event.operationId);
        utterancesById.set(utteranceId, {
          utteranceId,
          callId: String(payload.callId ?? 'main'),
          author: event.author,
          seq: typeof payload.seq === 'number' ? payload.seq : 0,
          text: String(payload.text ?? ''),
          startedAtMs,
          endedAtMs: parseMs(payload.endedAtMs) ?? startedAtMs,
          ...(payload.language ? { language: String(payload.language) } : {}),
          operationId: event.operationId,
          persisted: true,
        });
      } else if (event.topic === 'call/note') {
        if (callId && payload.callId !== callId) continue;
        notes.push({
          id: event.operationId,
          callId: String(payload.callId ?? 'main'),
          author: event.author,
          kind: ['note', 'decision', 'action'].includes(payload.kind) ? payload.kind : 'note',
          text: String(payload.text ?? ''),
          ...(payload.refUtteranceId ? { refUtteranceId: String(payload.refUtteranceId) } : {}),
          atMs,
        });
      }
  }
  let utterances = [...utterancesById.values()]
    .map(u => ({ ...u, displayName: profiles[u.author]?.displayName ?? u.author.slice(0, 8) }))
    .sort(compareUtterances);
  if (limit !== null && utterances.length > limit) {
    utterances = utterances.slice(-limit);
  }
  const enrichedNotes = notes.map(n => ({ ...n, displayName: profiles[n.author]?.displayName ?? n.author.slice(0, 8) }));
  return { profiles, utterances, notes: enrichedNotes };
}
const applicationProgram = {
  reduce(state, tx, ctx) {
    const { command, arguments: input } = tx.payload ?? {};
    if (command === 'callTranscriptAppend' && input.endedAtMs < input.startedAtMs) return { ok: false, code: 'CALL_UTTERANCE_INTERVAL_INVALID' };
    let payload;
    try { payload = commands[command](input); } catch (error) { return { ok: false, code: String(error.message) }; }
    if (command === 'callProfileSet' && !payload.displayName) return { ok: false, code: 'CALL_PROFILE_EMPTY' };
    return appendEvents(state, tx, ctx, [{ topic: eventTopics[command], payload }]);
  },
  query(state, request) {
    if (request?.query === 'feed') return readFeed(state, request.arguments);
    if (request?.query !== 'callState' && request?.query !== 'callTranscript') throw Error('unknown_query');
    const value = projectCallState(collectEvents(state), request.arguments);
    return request.query === 'callTranscript' ? value.utterances : value;
  },
};
`;
