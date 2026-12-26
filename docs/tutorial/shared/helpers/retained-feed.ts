import { pinApplicationInterface } from './pinned-interface.ts';

/** Shared topic-owned event storage; application programs choose commands and projections. */
export const RETAINED_FEED_MODULE = 'tendriller/retained-feed';

export const retainedFeedInput = {
  type: 'object',
  properties: {
    cursor: { type: 'string', pattern: '^[0-9]+$', maxLength: 32 },
    limit: { type: 'integer', minimum: 1, maximum: 256 },
  },
  additionalProperties: false,
} as const;

export const RETAINED_FEED_REDUCER_SOURCE = pinApplicationInterface(String.raw`
import { withDb } from 'chronolog/sqlite-helpers';
const SCHEMA = 'CREATE TABLE feed (position INTEGER PRIMARY KEY, event_id TEXT UNIQUE NOT NULL, op_id TEXT NOT NULL, author TEXT NOT NULL, operation_id TEXT NOT NULL, ts TEXT NOT NULL, topic TEXT NOT NULL, payload TEXT NOT NULL)';

export function appendEvents(state, tx, ctx, events) {
  if (!tx.guest && !ctx.can('writer')) return { ok: false, code: 'writer_required' };
  if (!Array.isArray(events) || !events.length || events.length > 64
    || events.some(event => typeof event.topic !== 'string' || !event.topic || event.payload === undefined)) {
    return { ok: false, code: 'invalid_events' };
  }
  if (!Number.isSafeInteger(tx.updateIndex) || tx.updateIndex < 0) throw Error('RETAINED_FEED_COMMAND_CONTEXT_REQUIRED');
  const emitted = events.map((event, index) => ({
    ...event, slot: event.slot === undefined ? ('update/' + tx.updateIndex + '/event/' + index) : event.slot,
  }));
  const dbRoot = withDb(state?.dbRoot ?? null, db => {
    if (!state?.dbRoot) {
      db.exec(SCHEMA, [], { mode: 'admin' });
      // Programs read one topic's events (a room's controls, an ask's decisions) without a full scan
      db.exec('CREATE INDEX feed_topic ON feed (topic, position)', [], { mode: 'admin' });
    }
    const position = Number(db.query('SELECT COALESCE(MAX(position), -1) + 1 FROM feed', []).rows[0][0]);
    emitted.forEach((event, index) => db.exec('INSERT INTO feed VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [position + index, ctx.effectId(event.slot, event.generation === undefined ? 0 : event.generation), tx.opId, tx.author, tx.operationId,
        String(tx.authorTimestampMs), event.topic, JSON.stringify(event.payload)], { mode: 'admin' }));
    return db.commit();
  });
  return { ok: true, state: { dbRoot }, events: emitted };
}

export function readFeed(state, input = {}) {
  const offset = Number(input?.cursor ?? 0);
  const limit = input?.limit ?? 128;
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error('FEED_CURSOR_INVALID');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw Error('FEED_LIMIT_INVALID');
  if (!state?.dbRoot) return { events: [], cursor: String(offset), hasMore: false };
  return withDb(state.dbRoot, db => {
    // Position is the interpreted execution order, independent of signed author time.
    const rows = db.query('SELECT event_id, op_id, author, operation_id, ts, topic, payload FROM feed ORDER BY position LIMIT ? OFFSET ?', [limit + 1, offset]).rows;
    return {
      events: rows.slice(0, limit).map(row => ({ id: String(row[0]), opId: String(row[1]),
        author: String(row[2]), operationId: String(row[3]), authorTimestampMs: String(row[4]),
        topic: String(row[5]), payload: JSON.parse(String(row[6])) })),
      cursor: String(offset + Math.min(limit, rows.length)), hasMore: rows.length > limit,
    };
  });
}

export function collectEvents(state, topics) {
  const events = [];
  let cursor = '0';
  for (;;) {
    const batch = readFeed(state, { cursor, limit: 256 });
    events.push(...batch.events.filter(event => !topics || topics.includes(event.topic)));
    if (!batch.hasMore) return events;
    if (batch.cursor === cursor) throw Error('RETAINED_FEED_CURSOR_STALLED');
    cursor = batch.cursor;
  }
}

export function contentResourceRoots(values) {
  const roots = new Set();
  for (const value of values) {
    const hash = value?.profile === 'authored-content-v1' ? value.id
      : value?.profile === 'chronolog-blob-v2' ? value.hash : null;
    if (typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)) roots.add('cas:sha256-' + hash);
  }
  return [...roots].sort();
}

const applicationProgram = {
  reduce(state, tx, ctx) {
    if (tx.payload?.command !== 'append') return { ok: false, code: 'unknown_command' };
    const topic = ctx.config?.eventTopic;
    if (typeof topic !== 'string' || !topic) return { ok: false, code: 'event_topic_required' };
    return appendEvents(state, tx, ctx, [{ topic, payload: tx.payload.arguments }]);
  },
  query(state, request) {
    if (request?.query !== 'feed') throw Error('unknown_query');
    return readFeed(state, request.arguments);
  },
};
`.trimStart(), {
  topic: 'feed',
  commands: { append: { topic: 'feed', command: 'append', description: 'Append one event to the configured retained feed.', input: true } },
  queries: { feed: { topic: 'feed', query: 'feed', description: 'Read an ordered page from the retained event feed.', input: retainedFeedInput } },
});

export const RETAINED_FEED_IMPORTS = Object.freeze({ [RETAINED_FEED_MODULE]: RETAINED_FEED_REDUCER_SOURCE });

/** One event as the feed keeps it. */
export interface RetainedEvent {
  id: string;
  opId: string;
  author: string;
  operationId: string;
  authorTimestampMs: string;
  topic: string;
  payload: unknown;
}

/** Read a topic's complete feed from one immutable captured view. */
export async function readRetainedTopicEvents(
  view: { query: (topic: string, request: { query: 'feed'; arguments: { cursor: string; limit: number } }) => unknown },
  topic: string,
): Promise<RetainedEvent[]> {
  const events: RetainedEvent[] = [];
  let cursor = '0';
  for (;;) {
    const batch = (await view.query(topic, { query: 'feed', arguments: { cursor, limit: 256 } })) as {
      events: RetainedEvent[];
      cursor: string;
      hasMore: boolean;
    };
    if (!Array.isArray(batch?.events)) throw Error('RETAINED_FEED_INVALID');
    events.push(...batch.events);
    if (!batch.hasMore) return events;
    if (batch.cursor === cursor) throw Error('RETAINED_FEED_CURSOR_STALLED');
    cursor = batch.cursor;
  }
}

/** Host tooling can collect typed resource references without creating application authority. */
export function contentResourceRoots(values: Iterable<unknown>): string[] {
  const roots = new Set<string>();
  for (const item of values) {
    const value = item as { profile?: unknown; id?: unknown; hash?: unknown } | null | undefined;
    const hash = value?.profile === 'authored-content-v1' ? value.id
      : value?.profile === 'chronolog-blob-v2' ? value.hash : null;
    if (typeof hash === 'string' && /^[0-9a-f]{64}$/u.test(hash)) roots.add(`cas:sha256-${hash}`);
  }
  return [...roots].sort();
}

export const feedResourceRoots = (
  view: { query: (topic: string, request: { query: 'forkResources'; arguments: { topics: readonly string[] | undefined } }) => unknown },
  topics?: readonly string[],
) => view.query('agent/message', { query: 'forkResources', arguments: { topics } });

export const forkResourcesInput = {
  type: 'object',
  properties: { topics: { type: 'array', items: { type: 'string' } } },
  required: ['topics'],
  additionalProperties: false,
} as const;
