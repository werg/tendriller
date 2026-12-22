import assert from 'node:assert/strict';
import test from 'node:test';
import { unconfirmedChatDelivery as unconfirmedChatDeliveryImpl } from '../../docs/tutorial/shared/helpers/agent-requests.mjs';
// Each case gives only what it exercises.
const unconfirmedChatDelivery = /** @type {(...args: any[]) => ReturnType<typeof unconfirmedChatDeliveryImpl>} */ (unconfirmedChatDeliveryImpl);

const [owner, listener, other] = ['a', 'b', 'c'].map(s => s.repeat(3904));
const roster = { primary_agent_id: 'listener', agents: [
  { id: 'listener', handle: 'primary', public_key: listener },
  { id: 'other', handle: 'other', public_key: other },
] };
const message = { author: owner, operationId: 'message', atMs: 1_000, channel: 'chat', expectReply: true };
const active = { enrolled: true, chatReceiverActive: true };
const check = (input = message, options = {}) => unconfirmedChatDelivery(input, {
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
  assert.equal(check(message, { feed: { receipts: { [owner + ':message']: [{ author: listener, state: 'seen' }] } } }), false);
  assert.equal(check(message, { feed: { receipts: { [owner + ':unrelated']: [{ author: listener, state: 'seen' }] } } }), true);
});

test('messages without a usable author time wait from stable local first observation', () => {
  const undated = { ...message, eventId: 'message-event', atMs: null };
  assert.equal(check(undated), false, 'no age before observing the message');
  assert.equal(check(undated, { firstObservedAt: 10_000, now: 19_999 }), false);
  assert.equal(check(undated, { firstObservedAt: 10_000, now: 20_000 }), true);
  assert.equal(check(undated, { firstObservedAt: 10_000, now: 20_000, liveMap: { [listener]: active } }), false);
  assert.equal(check(message, { firstObservedAt: 14_999 }), true, 'valid author time takes precedence');
});
