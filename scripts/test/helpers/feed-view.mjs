import assert from 'node:assert/strict';

/**
 * A captured view's `query` for one topic's retained feed (`tendriller/retained-feed`): the
 * `feed` query pages `events` in order (an event without an `id` gets one from its position).
 * A late operation with an earlier author time is an event placed before ones read already.
 */
export function feedQuery(events, { topic = 'agent/message' } = {}) {
  const feed = events.map((event, index) => ({ ...event, id: event.id ?? `event-${index}` }));
  return async (name, request) => {
    assert.equal(name, topic);
    assert.equal(request?.query, 'feed');
    const offset = Number(request.arguments?.cursor ?? 0), limit = request.arguments?.limit ?? 128;
    const page = feed.slice(offset, offset + limit);
    return { events: page, cursor: String(offset + page.length), hasMore: offset + page.length < feed.length };
  };
}
