import { defineQuery } from '@chronolog/peer-session/browser';

/**
 * A feed that is part of application state. Emitted events still notify live
 * consumers, while this SQL projection survives checkpoints and state forks.
 */
export const RETAINED_FEED_REDUCER_SOURCE = String.raw`
import { withDb } from 'chronolog/sqlite-helpers';
const SCHEMA = 'CREATE TABLE feed (op_id TEXT PRIMARY KEY NOT NULL, author TEXT NOT NULL, operation_id TEXT NOT NULL, ts TEXT NOT NULL, topic TEXT NOT NULL, payload TEXT NOT NULL)';
export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer')) return { ok: false, code: 'writer_required' };
    const topic = ctx.config && typeof ctx.config.eventTopic === 'string' ? ctx.config.eventTopic : ctx.topic;
    const dbRoot = withDb(state && state.dbRoot || null, db => {
      if (!state || !state.dbRoot) db.exec(SCHEMA, [], { mode: 'admin' });
      db.exec('INSERT INTO feed VALUES (?, ?, ?, ?, ?, ?)',
        [tx.opId, tx.author, tx.operationId, String(tx.authorTimestampMs), topic, JSON.stringify(tx.payload)], { mode: 'admin' });
      return db.commit();
    });
    return { ok: true, state: { dbRoot }, events: [{ topic, payload: tx.payload }] };
  },
  query(state, input) {
    const offset = input && input.cursor === undefined ? 0 : Number(input && input.cursor || 0);
    const limit = input && Number.isSafeInteger(input.limit) ? Math.max(1, Math.min(256, input.limit)) : 128;
    if (!Number.isSafeInteger(offset) || offset < 0) throw Error('FEED_CURSOR_INVALID');
    if (!state || !state.dbRoot) return { events: [], cursor: String(offset), hasMore: false };
    return withDb(state.dbRoot, db => {
      const rows = db.query('SELECT op_id, author, operation_id, ts, topic, payload FROM feed ORDER BY length(ts), ts, author, op_id LIMIT ? OFFSET ?', [limit + 1, offset]).rows;
      return { events: rows.slice(0, limit).map(row => ({ id: String(row[0]) + ':0', opId: String(row[0]), author: String(row[1]), operationId: String(row[2]), authorTimestampMs: String(row[3]), topic: String(row[4]), payload: JSON.parse(String(row[5])) })),
        cursor: String(offset + Math.min(limit, rows.length)), hasMore: rows.length > limit };
    });
  },
};
`.trimStart();

/** Read a topic's complete retained feed from one immutable view. */
export async function readRetainedTopicEvents(view, topic) {
  const events = [];
  let cursor;
  for (;;) {
    const batch = await view.query(topic, { kind: 'feed', limit: 128, ...(cursor === undefined ? {} : { cursor }) });
    if (!Array.isArray(batch?.events)) throw Error('RETAINED_FEED_INVALID');
    events.push(...batch.events);
    if (!batch.hasMore) return events;
    if (batch.cursor === cursor) throw Error('RETAINED_FEED_CURSOR_STALLED');
    cursor = batch.cursor;
  }
}

/** Adapt an event-derived domain query to the feed retained in its topic state. */
export function retainedFeedQuery(query, topics) {
  return defineQuery({ ...query, async read(view, input) {
    const events = (await Promise.all(topics.map(topic => readRetainedTopicEvents(view, topic)))).flat();
    events.sort((a, b) => {
      const aa = BigInt(a.authorTimestampMs), bb = BigInt(b.authorTimestampMs);
      return aa < bb ? -1 : aa > bb ? 1 : a.author.localeCompare(b.author) || a.opId.localeCompare(b.opId);
    });
    return query.read({ readEvents({ topics: selected = topics, cursor = '0', limit = 128 } = {}) {
      const filtered = events.filter(event => selected.includes(event.topic));
      const offset = Number(cursor), end = Math.min(filtered.length, offset + limit);
      if (!Number.isSafeInteger(offset) || offset < 0) throw Error('FEED_CURSOR_INVALID');
      return { events: filtered.slice(offset, end), cursor: String(end), hasMore: end < filtered.length };
    } }, input);
  } });
}

/** Extract only typed content references supplied by the application selector. */
export function contentResourceRoots(values) {
  const roots = new Set();
  for (const value of values) {
    const hash = value?.profile === 'authored-content-v1' ? value.id
      : value?.profile === 'chronolog-blob-v2' ? value.hash : null;
    if (typeof hash === 'string' && /^[0-9a-f]{64}$/u.test(hash)) roots.add(`cas:sha256-${hash}`);
  }
  return [...roots].sort();
}

export async function feedResourceRoots(view, selectedTopics) {
  if (!selectedTopics.includes('agent/message')) return [];
  const events = await readRetainedTopicEvents(view, 'agent/message');
  const refs = [];
  for (const event of events) {
    if (typeof event.payload?.data !== 'string') continue;
    let data;
    try { data = JSON.parse(event.payload.data); } catch { continue; }
    if (data?.attachmentRefs && typeof data.attachmentRefs === 'object') refs.push(...Object.values(data.attachmentRefs));
  }
  return contentResourceRoots(refs);
}

export const forkResourcesInput = { type: 'object', properties: { topics: { type: 'array', items: { type: 'string' } } }, required: ['topics'], additionalProperties: false };
