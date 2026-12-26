import assert from 'node:assert/strict';

export interface FeedEvent {
  readonly id?: string;
}

export interface FeedQueryRequest {
  query: string;
  arguments: unknown;
}

export interface FeedQueryResult {
  events: (FeedEvent & { id: string })[];
  cursor: string;
  hasMore: boolean;
}

/**
 * A captured view's `query` for one topic's retained feed (`tendriller/retained-feed`): the
 * `feed` query pages `events` in order (an event without an `id` gets one from its position).
 * A late operation with an earlier author time is an event placed before ones read already.
 */
export function feedQuery(
  events: readonly FeedEvent[],
  { topic = 'agent/message' }: { topic?: string } = {},
): (name: string, request?: FeedQueryRequest) => Promise<FeedQueryResult> {
  const feed = events.map((event, index) => ({ ...event, id: event.id ?? `event-${index}` }));
  return async (name: string, request?: FeedQueryRequest): Promise<FeedQueryResult> => {
    assert.equal(name, topic);
    assert.equal(request?.query, 'feed');
    const args = (request?.arguments && typeof request.arguments === 'object' ? request.arguments : {}) as {
      cursor?: string | number;
      limit?: number;
    };
    const offset = Number(args.cursor ?? 0);
    const limit = args.limit ?? 128;
    const page = feed.slice(offset, offset + limit);
    return { events: page, cursor: String(offset + page.length), hasMore: offset + page.length < feed.length };
  };
}
