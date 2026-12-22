import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { shouldAgentRespond, normalizePublicKeyHex } from '../../docs/tutorial/shared/helpers/agent-requests.mjs';
import { consumeNativeEvents, openConsumerCheckpoint, conversationTopic } from '../../docs/tutorial/shared/helpers/agent-consumer.mjs';
import { postSignedWebhook, runSignedWebhook, webhookDestination } from '../../docs/tutorial/consumers/signed-webhook.mjs';
import { tempDir } from './helpers/temp-dir.mjs';
import { fake } from './helpers/fake.mjs';

const url = 'https://receiver.example/hook', secret = 'fixture-secret-for-local-test-only-00000';
const agent = 'a'.repeat(3904), human = 'b'.repeat(3904), stranger = 'c'.repeat(3904);
const owner = { owner_account_id: 'account', id: 'page', handle: 'bot', primary_agent_id: 'agent',
  agents: [{ id: 'agent', public_key: agent, handle: 'bot' }] };
// The page log's members: the owner's device, joined to the owner's account
const members = [{ principalHex: human, accountId: 'account', role: 'writer', capabilities: ['read', 'write'], wrapKey: true }];
// One retained-feed event (`tendriller/retained-feed`)
const event = (operationId, author = human, payload = {}) => ({ topic: 'agent/message', author, operationId,
  payload: { channel: 'chat', text: operationId, ...payload } });

test('webhook signs the encoded body exactly and never follows a redirect', async () => {
  for (const bad of ['http://example.test/x', 'https://person@example.test', 'https://example.test/#oops'])
    assert.throws(() => webhookDestination(bad), { code: 'WEBHOOK_HTTPS_REQUIRED' });
  // Only the delivery ID and the body's text matter to the signature
  await postSignedWebhook(url, secret, /** @type {typeof fake<Parameters<typeof postSignedWebhook>[2]>} */ (fake)({ deliveryId: 'b'.repeat(64), text: 'héllo' }), {
    now: () => 1_000_000, fetch: async (target, call) => {
      assert.equal(target, url); assert.equal(call.redirect, 'error');
      assert.equal(call.headers['X-Tendriller-Timestamp'], '1000');
      assert.equal(call.headers['X-Tendriller-Signature'], 'sha256=' + createHmac('sha256', secret).update('1000.' + call.body).digest('hex'));
      assert.equal(JSON.parse(call.body).text, 'héllo');
      return new Response(null, { status: 204 });
    },
  });
});

// Model only the page session boundary: a read view captures one revision, its topic's retained
// `feed` query pages through the events, and commands/peer writes notify subscribers. Use the actual
// cursor loop and locked on-disk checkpoint, and a synthetic HTTPS receiver (never a live endpoint).
function retainedSession(initial) {
  const events = [...initial], listeners = new Set(), receipts = new Map(), reads = [];
  let revision = 0, openedViews = 0, releasedViews = 0, failReceipt = false;
  const changed = () => { revision++; for (const listener of listeners) listener(); };
  const device = {
    applicationId: 'application', identity: { publicKey: agent }, signal: new AbortController().signal,
    receipts, reads, get openedViews() { return openedViews; }, get releasedViews() { return releasedViews; },
    add(...rows) { events.push(...rows); changed(); },
    interruptNextReceipt() { failReceipt = true; },
    members() { return members; },
    async *changes({ signal = new AbortController().signal } = {}) {
      while (!signal.aborted) {
        const wake = Promise.withResolvers();
        listeners.add(wake.resolve);
        signal.addEventListener('abort', wake.resolve, { once: true });
        if (signal.aborted) wake.resolve();
        try { await wake.promise; }
        finally { listeners.delete(wake.resolve); signal.removeEventListener('abort', wake.resolve); }
        if (!signal.aborted) yield revision;
      }
    },
    async readView() {
      const current = revision, snapshot = [...events];
      openedViews++;
      return {
        async release() { releasedViews++; },
        query(/** @type {string} */ topic, /** @type {{ query: string, arguments?: unknown }} */ { query, arguments: args }) {
          const { cursor, limit } = /** @type {{ cursor: string, limit: number }} */ (args);
          assert.equal(topic, 'agent/message');
          assert.equal(query, 'feed');
          const offset = Number(cursor);
          reads.push({ revision: current, offset });
          const end = Math.min(snapshot.length, offset + limit);
          return { events: snapshot.slice(offset, end).map((row, i) => ({ id: 'event-' + (offset + i), ...row })),
            cursor: String(end), hasMore: end < snapshot.length };
        },
      };
    },
    async command(/** @type {string} */ name, /** @type {unknown} */ value, /** @type {{ operationId: string }} */ { operationId }) {
      assert.equal(name, 'agentReceipt');
      assert.equal(/** @type {{ state: string }} */ (value).state, 'seen');
      if (failReceipt) { failReceipt = false; throw Error('Fixture stopped after POST before receipt'); }
      const previous = receipts.get(operationId);
      if (previous) assert.deepEqual(previous, value);
      else { receipts.set(operationId, value); changed(); }
      return { async materialized() { return { outcome: 'accepted' }; } };
    },
  };
  const checked = /** @type {typeof fake<Parameters<typeof runSignedWebhook>[0]>} */ (fake)(device);
  return /** @type {typeof device & typeof checked} */ (checked);
}

async function until(predicate) {
  const end = Date.now() + 4000;
  while (!predicate()) {
    if (Date.now() >= end) throw Error('Fixture did not reach expected state');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('real cursor loop resumes after acceptance and restart without reposting history or completed requests', { timeout: 15000 }, async t => {
  const directory = tempDir(t, 'tendriller-webhook-');
  const checkpoint = join(directory, 'checkpoint.json'), sent = [];
  const session = retainedSession(Array.from({ length: 68 }, (_, i) => event('private-history-' + i)));
  let handle = 'bot';
  const hooks = { shouldAgentRespond, normalizePublicKeyHex, openConsumerCheckpoint, consumeNativeEvents, conversationTopic,
    announceAgentPresence(/** @type {unknown} */ _session, /** @type {{ role?: string, topics?: readonly string[], route?: string }} */ { role, topics, route } = {}) {
      assert.deepEqual([role, topics, route], ['conversation', ['chat'], 'signed-webhook']);
      return { setState() {}, updateCard() {}, done: Promise.resolve(), async close() {} };
    },
  };
  let failSecond = true;
  const options = { destination: url, secret, page: 'page', consumerId: 'bridge', checkpoint, hooks,
    // Deliberately keep the stale page-level handle; the exact public key in
    // the live roster is authoritative for a renamed agent.
    ownerAndRoster: async () => ({ ...owner, agents: [{ ...owner.agents[0], handle }] }),
    fetch: async (_target, call) => {
      const row = JSON.parse(call.body); sent.push(row);
      return new Response(null, { status: failSecond && row.operationId === 'second' ? 502 : 204 });
    },
  };
  const saved = async () => JSON.parse(await readFile(checkpoint, 'utf8')).value;
  await assert.rejects(runSignedWebhook(session, options), { code: 'WEBHOOK_INIT_REQUIRED' });
  await runSignedWebhook(session, { ...options, init: true });
  assert.deepEqual(sent, []);

  // Add a new request to invalidate the baseline cursor and fail after the
  // HTTPS POST was durably recorded but before any local receipt.
  session.interruptNextReceipt();
  session.add(event('first'), event('visitor', stranger), event('no-reply', human, { expectReply: false }),
    event('no-route', human, { to: [stranger] }),
    event('previous-reply', human, { inReplyTo: { author: agent, operationId: 'x' } }));
  await assert.rejects(runSignedWebhook(session, options), /Fixture stopped after POST before receipt/);
  assert.deepEqual(sent.map(row => row.operationId), ['first']);
  assert.equal((await saved()).done.length, 68);
  assert.deepEqual((await saved()).posted, [sent[0].deliveryId]);
  assert.equal(session.receipts.size, 0);

  const firstRestart = new AbortController();
  const interruption = Error('End first recovered run');
  const recovered = runSignedWebhook(session, { ...options, signal: firstRestart.signal });
  const expectedStop = assert.rejects(recovered, error => error === interruption);
  try {
    await until(() => session.receipts.size === 1 && session.reads.some(read => read.revision === 2));
    assert.deepEqual(sent.map(row => row.operationId), ['first'], 'Only the receipt retries after stored HTTPS acceptance');
  } finally { firstRestart.abort(interruption); await expectedStop; }

  handle = 'renamed';
  session.add(event('second', human, { toHandles: ['renamed'] }));
  await assert.rejects(runSignedWebhook(session, options), { code: 'WEBHOOK_NOT_ACCEPTED' });
  assert.deepEqual(sent.map(row => row.operationId), ['first', 'second']);
  assert.ok(Number((await saved()).cursor.split(':')[0]) < 74, 'A non-2xx does not advance beyond the undelivered event');
  failSecond = false;
  const secondRestart = new AbortController();
  const resumed = runSignedWebhook(session, { ...options, signal: secondRestart.signal });
  const expectedEnd = assert.rejects(resumed, error => error === interruption);
  try {
    await until(() => session.receipts.size === 2 && session.reads.some(read => read.revision === 4));
    assert.deepEqual(sent.map(row => row.operationId), ['first', 'second', 'second']);
    assert.equal(sent[1].deliveryId, sent[2].deliveryId, 'Retry stays idempotent at the receiver');
    assert.deepEqual([...session.receipts.values()].map(row => row.messageOperationId), ['first', 'second']);
    assert.equal(session.openedViews, session.releasedViews, 'every read view is released');
  } finally { secondRestart.abort(interruption); await expectedEnd; }
});
