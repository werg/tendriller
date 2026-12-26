import assert from 'node:assert/strict';
import test from 'node:test';
import { unconfirmedChatDelivery } from '../../docs/tutorial/shared/helpers/agent-requests.ts';
import { fake } from './helpers/fake.ts';

// Each case gives only what it exercises.
type DeliveryMessage = NonNullable<Parameters<typeof unconfirmedChatDelivery>[0]>;
type DeliveryOptions = Parameters<typeof unconfirmedChatDelivery>[1];

const [owner, listener, other] = ['a', 'b', 'c'].map(s => s.repeat(3904));
const roster = {
  primary_agent_id: 'listener',
  agents: [
    { id: 'listener', handle: 'primary', public_key: listener },
    { id: 'other', handle: 'other', public_key: other },
  ],
};
const message: DeliveryMessage = {
  author: owner, operationId: 'message', atMs: 1_000, channel: 'chat', expectReply: true,
};
const active = { enrolled: true, state: 'online' as const, chatReceiverActive: true };
const seenReceipt = { author: listener, runId: 'r1', state: 'seen' as const, atMs: 2_000 };
const check = (input: DeliveryMessage = message, options: DeliveryOptions = {}) =>
  unconfirmedChatDelivery(fake<DeliveryMessage>(input), {
    roster, liveMap: {}, feed: {}, now: 15_000, ...options,
  });

test('unanswered stored chat notes lack of a qualified listener after a grace period', () => {
  assert.equal(check(), true);
  assert.equal(check(message, { now: 4_000 }), false);
  assert.equal(check({ ...message, expectReply: false }), false);
  assert.equal(check(message, { liveMap: { [listener]: { enrolled: true, state: 'online' } } }), true);
  assert.equal(check(message, { liveMap: { [other]: active } }), true);
  assert.equal(check({ ...message, to: [other], toHandles: ['other'] }, { liveMap: { [other]: active } }), false);
});

test('a live addressed worker or exact durable receipt suppresses the warning', () => {
  assert.equal(check(message, { liveMap: { [listener]: active } }), false);
  assert.equal(check(message, { feed: { receipts: { [owner + ':message']: [seenReceipt] } } }), false);
  assert.equal(check(message, { feed: { receipts: { [owner + ':unrelated']: [seenReceipt] } } }), true);
});

test('messages without a usable author time wait from stable local first observation', () => {
  const undated = { ...message, eventId: 'message-event', atMs: null };
  assert.equal(check(undated), false, 'no age before observing the message');
  assert.equal(check(undated, { firstObservedAt: 10_000, now: 19_999 }), false);
  assert.equal(check(undated, { firstObservedAt: 10_000, now: 20_000 }), true);
  assert.equal(check(undated, { firstObservedAt: 10_000, now: 20_000, liveMap: { [listener]: active } }), false);
  assert.equal(check(message, { firstObservedAt: 14_999 }), true, 'valid author time takes precedence');
});
