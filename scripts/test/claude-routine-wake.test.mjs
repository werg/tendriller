import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { shouldAgentRespond, normalizePublicKeyHex } from '../../docs/tutorial/shared/helpers/agent-requests.mjs';
import { consumeNativeEvents, openConsumerCheckpoint } from '../../docs/tutorial/shared/helpers/agent-consumer.mjs';
import { postRoutineFire, routineFireDestination, routineNotice, runClaudeRoutineWake }
  from '../../docs/tutorial/consumers/claude-routine-wake.mjs';

const fireUrl = 'https://api.anthropic.com/v1/claude_code/routines/trig_01FixtureRoutine0000/fire';
const token = 'fixture-routine-token-for-local-test-only';
const deliveryId = 'd'.repeat(64);
const message = { deliveryId, page: 'page', author: 'b'.repeat(3904), operationId: 'op-1', room: 'main', text: 'private request' };

test('only an exact routine fire URL is accepted', () => {
  assert.equal(routineFireDestination(fireUrl), fireUrl);
  for (const bad of [
    'http://api.anthropic.com/v1/claude_code/routines/trig_01FixtureRoutine0000/fire',
    'https://api.anthropic.com.example/v1/claude_code/routines/trig_01FixtureRoutine0000/fire',
    'https://user@api.anthropic.com/v1/claude_code/routines/trig_01FixtureRoutine0000/fire',
    fireUrl + '?x=1', fireUrl + '#x', fireUrl.replace('trig_', 'routine_'), 'not a url',
  ]) assert.throws(() => routineFireDestination(bad), { code: 'ROUTINE_FIRE_URL_INVALID' }, bad);
});

test('the notice carries routing identity and leaves chat text out unless asked', () => {
  const plain = routineNotice(message);
  assert.match(plain, /page: page/u);
  assert.match(plain, new RegExp(`delivery: ${deliveryId}`, 'u'));
  assert.doesNotMatch(plain, /private request/u);
  assert.doesNotMatch(plain, /b{32}/u, 'the author key is not copied whole');
  assert.match(routineNotice(message, { includeText: true }), /--- request text ---\nprivate request$/u);
  const long = routineNotice({ ...message, text: 'x'.repeat(100_000) }, { includeText: true });
  assert.ok(long.length <= 65_536);
});

test('a fire sends the bearer token and version, never follows a redirect, and waits out a 429', async () => {
  const calls = [], waits = [];
  const result = await postRoutineFire(fireUrl, token, message, {
    wait: async ms => { waits.push(ms); },
    fetch: async (target, call) => {
      calls.push(call);
      assert.equal(target, fireUrl);
      assert.equal(call.redirect, 'error');
      assert.equal(call.headers.Authorization, 'Bearer ' + token);
      assert.equal(call.headers['anthropic-version'], '2023-06-01');
      assert.doesNotMatch(JSON.parse(call.body).text, /private request/u);
      return calls.length === 1
        ? new Response(null, { status: 429, headers: { 'retry-after': '7' } })
        : Response.json({ type: 'routine_fire', claude_code_session_id: 'session_fixture' });
    },
  });
  assert.deepEqual(result, { session: 'session_fixture' });
  assert.equal(calls.length, 2);
  assert.deepEqual(waits, [7000]);
});

test('a paused routine or a wrong token is reported, not retried', async () => {
  for (const status of [400, 401, 404]) {
    let count = 0;
    await assert.rejects(postRoutineFire(fireUrl, token, message, {
      fetch: async () => { count++; return new Response(null, { status }); },
    }), error => error.code === 'ROUTINE_FIRE_NOT_ACCEPTED' && error.status === status);
    assert.equal(count, 1);
  }
  await assert.rejects(postRoutineFire(fireUrl, 'short', message, { fetch: async () => assert.fail() }), { code: 'ROUTINE_TOKEN_REQUIRED' });
});

// The cursor loop, checkpoint and receipts are the signed webhook's and are covered by
// signed-webhook.test.mjs; this checks that the routine route plugs into them.
test('a new owner request after the baseline fires the routine once and is receipted', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tendriller-routine-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const agent = 'a'.repeat(3904), human = 'b'.repeat(3904);
  const events = [{ topic: 'agent/message', author: human, operationId: 'history', payload: { channel: 'chat', text: 'old' } }];
  const listeners = new Set(), receipts = [];
  let revision = 0;
  const changed = () => { revision++; for (const listener of listeners) listener(); };
  const session = {
    applicationId: 'application', identity: { publicKey: agent }, signal: new AbortController().signal,
    async members() { return [{ principalHex: human, accountId: 'account', role: 'writer', capabilities: ['read', 'write'], wrapKey: true }]; },
    async *changes({ signal }) {
      while (!signal.aborted) {
        const wake = Promise.withResolvers();
        listeners.add(wake.resolve);
        signal.addEventListener('abort', wake.resolve, { once: true });
        try { await wake.promise; } finally { listeners.delete(wake.resolve); }
        if (!signal.aborted) yield revision;
      }
    },
    async readView() {
      const snapshot = [...events];
      return { async release() {}, query(_topic, { arguments: { cursor, limit } }) {
        const offset = Number(cursor), end = Math.min(snapshot.length, offset + limit);
        return { events: snapshot.slice(offset, end).map((row, i) => ({ id: 'event-' + (offset + i), ...row })),
          cursor: String(end), hasMore: end < snapshot.length };
      } };
    },
    async command(name, value) {
      assert.equal(name, 'agentReceipt');
      receipts.push(value.messageOperationId); changed();
      return { async materialized() { return { outcome: 'accepted' }; } };
    },
  };
  const fires = [], routes = [];
  const options = { fireUrl, token, page: 'page', consumerId: 'routine', checkpoint: join(directory, 'checkpoint.json'),
    ownerAndRoster: async () => ({ owner_account_id: 'account', id: 'page', handle: 'bot', primary_agent_id: 'agent',
      agents: [{ id: 'agent', public_key: agent, handle: 'bot' }] }),
    hooks: { shouldAgentRespond, normalizePublicKeyHex, openConsumerCheckpoint, consumeNativeEvents,
      announceAgentPresence(_session, { route }) { routes.push(route); return { setState() {}, async close() {} }; } },
    fetch: async (_target, call) => { fires.push(JSON.parse(call.body).text); return Response.json({ claude_code_session_id: 'session_fixture' }); },
  };
  await runClaudeRoutineWake(session, { ...options, init: true });
  assert.deepEqual(fires, []);
  const stop = new AbortController(), reason = Error('fixture done');
  const running = runClaudeRoutineWake(session, { ...options, signal: stop.signal });
  const ended = assert.rejects(running, error => error === reason);
  events.push({ topic: 'agent/message', author: human, operationId: 'new-request', payload: { channel: 'chat', text: 'secret words' } });
  changed();
  const end = Date.now() + 4000;
  while (!receipts.includes('new-request') && Date.now() < end) await new Promise(done => setTimeout(done, 5));
  stop.abort(reason); await ended;
  assert.deepEqual(routes, ['claude-routine']);
  assert.equal(fires.length, 1);
  assert.match(fires[0], /operation: new-request/u);
  assert.doesNotMatch(fires[0], /secret words|old/u);
  assert.deepEqual(receipts, ['new-request']);
});
