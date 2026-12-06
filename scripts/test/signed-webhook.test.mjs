import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { shouldAgentRespond } from '../../docs/tutorial/shared/helpers/agent-requests.mjs';
import { postSignedWebhook, runSignedWebhook, webhookDestination } from '../../docs/tutorial/consumers/signed-webhook.mjs';

const url = 'https://receiver.example/hook', secret = 'fixture-secret-for-local-test-only-00000';
const agent = 'a'.repeat(3904), human = 'b'.repeat(3904), stranger = 'c'.repeat(3904);
const owner = { owner_account_id: 'account', id: 'page', handle: 'bot', primary_agent_id: 'agent',
  agents: [{ id: 'agent', public_key: agent, handle: 'bot' }] };
const admission = { value: { members: { [human]: { publicKey: human, writer: true, subject: 'device',
  attested: { subject: 'device', accountId: 'account', attestation: { payload: { publicKey: human } } } } } } };
const event = (operationId, author = human, payload = {}) => ({ topic: 'agent/message', author, operationId,
  payload: { channel: 'chat', text: operationId, ...payload } });

test('webhook signs the encoded body exactly and never follows a redirect', async () => {
  for (const bad of ['http://example.test/x', 'https://person@example.test', 'https://example.test/#oops'])
    assert.throws(() => webhookDestination(bad), { code: 'WEBHOOK_HTTPS_REQUIRED' });
  await postSignedWebhook(url, secret, { deliveryId: 'b'.repeat(64), text: 'héllo' }, {
    now: () => 1_000_000, fetch: async (target, call) => {
      assert.equal(target, url); assert.equal(call.redirect, 'error');
      assert.equal(call.headers['X-Tendriller-Timestamp'], '1000');
      assert.equal(call.headers['X-Tendriller-Signature'], 'sha256=' + createHmac('sha256', secret).update('1000.' + call.body).digest('hex'));
      assert.equal(JSON.parse(call.body).text, 'héllo');
      return new Response(null, { status: 204 });
    },
  });
});

test('owner-only webhook delivery retries acceptance without advancing or repeating a completed POST', async () => {
  let state = null; const sent = [], seen = new Map();
  let batch = { cursor: 'baseline', events: [event('private-history')], hasMore: false };
  const hooks = { shouldAgentRespond,
    async openConsumerCheckpoint() { return { read: () => state, async save(value) { state = structuredClone(value); }, async close() {} }; },
    announceAgentPresence(_session, { role, topics, route }) {
      assert.deepEqual([role, topics, route], ['conversation', ['chat'], 'signed-webhook']);
      return { setState() {}, async close() {} };
    },
    async consumeNativeEvents(_session, { commitBatch, loadCursor, onReady, signal }) {
      assert.equal(loadCursor(), state?.cursor); await onReady({ signal }); await commitBatch(batch, { signal }); signal.throwIfAborted();
    },
  };
  const session = { applicationId: 'application', identity: { publicKey: agent }, async query(topic) {
    assert.equal(topic, '$admission'); return admission;
  }, async command(name, value, { operationId }) {
    assert.equal(name, 'agentReceipt'); assert.equal(value.state, 'seen');
    if (seen.has(operationId)) assert.deepEqual(seen.get(operationId), value);
    seen.set(operationId, value);
    return { async materialized() { return { outcome: 'accepted' }; } };
  } };
  let failSecond = true;
  const options = { destination: url, secret, page: 'page', consumerId: 'bridge', checkpoint: '/unused',
    ownerAndRoster: async () => owner, hooks, fetch: async (_target, call) => {
      const row = JSON.parse(call.body); sent.push(row);
      return new Response(null, { status: failSecond && row.operationId === 'second' ? 502 : 204 });
    } };
  await assert.rejects(runSignedWebhook(session, options), { code: 'WEBHOOK_INIT_REQUIRED' });
  await runSignedWebhook(session, { ...options, init: true });
  assert.equal(state.cursor, 'baseline'); assert.deepEqual(sent, []);
  batch = { cursor: 'after', hasMore: false, events: [
    event('first'), event('visitor', stranger), event('no-reply', human, { expectReply: false }),
    event('not-this-worker', human, { to: [stranger] }),
    event('not-owner-request', human, { inReplyTo: { author: agent, operationId: 'x' } }), event('second'),
  ] };
  await assert.rejects(runSignedWebhook(session, options), { code: 'WEBHOOK_NOT_ACCEPTED' });
  assert.equal(state.cursor, 'baseline'); assert.equal(state.posted.length, 1);
  failSecond = false;
  await runSignedWebhook(session, options);
  assert.deepEqual(sent.map(row => row.operationId), ['first', 'second', 'second']);
  assert.equal(sent[1].deliveryId, sent[2].deliveryId);
  assert.deepEqual(state, { cursor: 'after', posted: [] });
  assert.deepEqual([...seen.values()].map(row => row.messageOperationId), ['first', 'second']);
});
