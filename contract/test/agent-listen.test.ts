import assert from 'node:assert/strict';
import test from 'node:test';
import { extractNewFeedMessages } from '../agent-listen.ts';

const message = (n: number, channel = 'chat') => ({ author: 'aa', operationId: `${channel}-${n}`, atMs: n * 1000, text: `${channel} ${n}`, channel });
const texts = (found: { messages: { text: string }[] }) => found.messages.map(({ text }) => text);

test('a look goes on from the last one, also when its message has left the feed', () => {
  const first = extractNewFeedMessages({ messages: [message(1), message(2)] });
  assert.deepEqual(texts(first), ['chat 1', 'chat 2']);
  const kept = extractNewFeedMessages({ messages: [message(1), message(2), message(3)] }, { afterKey: first.latestKey });
  assert.deepEqual(texts(kept), ['chat 3']);
  // Message 2 is gone: 1 is still not news
  const gone = extractNewFeedMessages({ messages: [message(1), message(3)] }, { afterKey: first.latestKey });
  assert.deepEqual([texts(gone), gone.latestKey], [['chat 3'], kept.latestKey]);
  assert.deepEqual(extractNewFeedMessages({ messages: [message(1)] }, { afterKey: first.latestKey }), { messages: [], latestKey: first.latestKey });
  assert.equal(extractNewFeedMessages({ messages: [] }).latestKey, null);
});

test('a look at the chat goes on from a place among the agents, and the newest of both channels is the last', () => {
  const feed = { messages: [message(1), message(4)], activity: [message(2, 'agents'), message(3, 'agents')] };
  const both = extractNewFeedMessages(feed, { includeAgentsChannel: true });
  assert.deepEqual(texts(both), ['chat 1', 'agents 2', 'agents 3', 'chat 4']);
  const until = extractNewFeedMessages({ messages: [message(1)], activity: feed.activity }, { includeAgentsChannel: true });
  assert.deepEqual(texts(extractNewFeedMessages(feed, { afterKey: until.latestKey })), ['chat 4']);
  // A message's own key does too
  assert.deepEqual(texts(extractNewFeedMessages(feed, { afterKey: 'aa:chat-1' })), ['chat 4']);
});
