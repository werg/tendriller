import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { join } from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { defineApplication } from '@chronolog/peer-session';
import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.ts';
import {
  agentRequestCommands,
  agentRequestQueries,
  evaluateFailover,
  messageDelivery,
  normalizePublicKeyHex,
  parseAddressing,
  shouldAgentRespond,
  type AgentFeed,
  type AgentLiveState,
  type AgentMessage,
} from '../../docs/tutorial/shared/helpers/agent-requests.ts';
import { openConsumerCheckpoint, readFeedEvents } from '../../docs/tutorial/shared/helpers/agent-consumer.ts';
import { runRequestWorker, type WorkerSession } from '../../docs/tutorial/consumers/request-worker.ts';
import { pageClient, pageLogHost } from './page-log-fixture.ts';
import { tempDir } from './helpers/temp-dir.ts';
import { fake } from './helpers/fake.ts';
import type { Thrown } from './helpers/present.ts';

const pipe = agentPipe();

const definition = defineApplication({
  id: 'agent-bus-test',
  version: '1',
  commands: agentRequestCommands,
  queries: agentRequestQueries,
});

type Message = Partial<AgentMessage>;
type LiveMap = Record<string, { state: AgentLiveState['state'] }>;

/** One device of an agent-bus page log, which can close and open again from its store. */
async function fixture(t: TestContext) {
  const host = pageLogHost();
  t.after(() => host.close());
  const store = new MemoryBytesStore();
  const open = async () => pageClient(await host.open({ imports: pipe.imports, topics: pipe.topics, definition, store }), definition);
  let session = await open();
  return {
    get session() { return session; },
    async reopen() {
      await session.close();
      session = await open();
    },
    async command(name: string, input: Record<string, unknown>, operationId?: string) {
      const operation = await session.command(name, input, { operationId });
      const outcome = await operation.materialized({ signal: AbortSignal.timeout(5000) });
      assert.equal(outcome.outcome, 'accepted');
      return operation;
    },
  };
}

test('multi-agent bus retains chat messages, backchannel activity and receipts across reopen', { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  const author = f.session.id;
  const opId = 'msg-' + 'x'.repeat(100);
  const invalid = await f.session.command('agentMessage', { channel: 'chat', to: ['invalid-key'], text: 'Bad' }, { operationId: 'bad-1' });
  const rejected = await invalid.materialized();
  assert.equal(rejected.outcome, 'rejected');
  assert.equal(rejected.rejectionCode, 'AGENT_MESSAGE_RECIPIENT_INVALID');
  assert.equal((await f.session.operations.retry('bad-1')).id, invalid.id);

  // The feed names a message by the operation id its program saw (`tx.operationId`), which finds the write again
  await f.command('agentMessage', { channel: 'chat', to: [], text: 'Summarize the budget' }, opId);
  let feed = (await f.session.query('agentFeed', null)).value as AgentFeed;
  assert.equal(feed.messages.length, 1);
  assert.equal(feed.messages[0].author, author);
  const asked = feed.messages[0].operationId;
  assert.ok(await f.session.operations.get(asked), "the message's operation id finds the write");
  assert.equal(messageDelivery(feed.messages[0], feed), 'delivered');

  await f.command('agentReceipt', { messageAuthor: author, messageOperationId: asked, runId: 'run-1', state: 'seen' }, 'rcpt-1');
  feed = (await f.session.query('agentFeed', null)).value as AgentFeed;
  assert.equal(feed.receipts[`${author}:${asked}`].length, 1, 'the receipt is retained');
  assert.equal(messageDelivery(feed.messages[0], feed), 'delivered', 'a signer cannot acknowledge its own message');

  await f.command('agentMessage', {
    channel: 'agents',
    to: [author],
    text: 'Check row 4 totals',
    inReplyTo: { author, operationId: asked },
    hopCount: 1,
    expectReply: true,
  }, 'delegation-1');

  await f.command('agentMessage', {
    channel: 'chat',
    to: [],
    text: 'Budget summary: on track.',
    inReplyTo: { author, operationId: asked },
    expectReply: false,
  }, 'reply-1');

  await f.reopen();
  feed = (await f.session.query('agentFeed', null)).value as AgentFeed;
  assert.equal(feed.messages.length, 2);
  assert.equal(feed.activity.length, 1);
  assert.equal(feed.activity[0].hopCount, 1);
  assert.equal(feed.messages[1].inReplyTo?.operationId, asked);
  assert.equal(messageDelivery(feed.messages[0], feed), 'delivered', "nor answer it on another agent's behalf");
});

test('messageDelivery counts only receipts and replies from other signers', () => {
  const user = 'a'.repeat(3904);
  const agent = 'b'.repeat(3904);
  const message = { author: user, operationId: 'm1' };
  // Partial messages and receipts: delivery reads their authors and references only
  const feedOf = (standIn: unknown): AgentFeed => fake<AgentFeed>(standIn as Parameters<typeof fake<AgentFeed>>[0]);
  const feed = (receipts: Array<{ author: string; state: string }>, messages: Array<Partial<AgentMessage>> = [message]) =>
    feedOf({ messages, activity: [], receipts: { [`${user}:m1`]: receipts } });
  assert.equal(messageDelivery(message, feed([])), 'delivered');
  assert.equal(messageDelivery(message, feed([{ author: user, state: 'done' }])), 'delivered');
  assert.equal(messageDelivery(message, feed([{ author: agent, state: 'seen' }])), 'seen');
  assert.equal(messageDelivery(message, feed([{ author: agent, state: 'thinking' }])), 'thinking');
  assert.equal(messageDelivery(message, feed([{ author: agent, state: 'done' }])), 'answered');
  assert.equal(
    messageDelivery(message, feedOf({
      messages: [message],
      receipts: {},
      activity: [{ author: agent, inReplyTo: { author: user, operationId: 'm1' } }],
    })),
    'answered',
    'a backchannel reply answers too',
  );
  assert.equal(
    messageDelivery(message, feed([], [message, fake<AgentMessage>({ author: user, inReplyTo: { author: user, operationId: 'm1' } })])),
    'delivered',
  );
});

test('parseAddressing resolves @handles, @all and voice prefixes against the roster', () => {
  const roster = {
    primary_agent_id: 'ag_1',
    agents: [
      { id: 'ag_1', handle: 'atlas', public_key: 'a'.repeat(3904), is_primary: true },
      { id: 'ag_2', handle: 'reviewer', public_key: 'b'.repeat(3904), is_primary: false },
    ],
  };
  assert.deepEqual(parseAddressing('General question', roster), { to: [], toHandles: [], handles: [], explicit: false, broadcast: false });
  assert.deepEqual(parseAddressing('@reviewer check this diff', roster), { to: ['b'.repeat(3904)], toHandles: ['reviewer'], handles: ['reviewer'], explicit: true, broadcast: false });
  assert.deepEqual(parseAddressing('Hey reviewer, check this', roster), { to: ['b'.repeat(3904)], toHandles: ['reviewer'], handles: ['reviewer'], explicit: true, broadcast: false });
  assert.deepEqual(parseAddressing('@all please weigh in', roster), { to: ['*'], toHandles: ['*'], handles: ['*'], explicit: true, broadcast: true });
});

test('shouldAgentRespond enforces primary step-back, secondary silence, @all, expectReply and hopCount guardrails', () => {
  const userKey = '0'.repeat(3904);
  const atlasKey = 'a'.repeat(3904);
  const reviewerKey = 'b'.repeat(3904);
  const roster = {
    primary_agent_id: 'ag_1',
    agents: [
      { id: 'ag_1', handle: 'atlas', public_key: atlasKey, is_primary: true },
      { id: 'ag_2', handle: 'reviewer', public_key: reviewerKey, is_primary: false },
    ],
  };
  const general: Message = { author: userKey, channel: 'chat', to: [], text: 'Hello' };
  assert.equal(shouldAgentRespond(general, { selfPublicKey: atlasKey, roster }), true);
  assert.equal(shouldAgentRespond(general, { selfPublicKey: reviewerKey, roster }), false);

  const directSecondary: Message = { author: userKey, channel: 'chat', to: [reviewerKey], text: '@reviewer help' };
  assert.equal(shouldAgentRespond(directSecondary, { selfPublicKey: atlasKey, roster }), false, 'primary steps back on direct secondary mention');
  assert.equal(shouldAgentRespond(directSecondary, { selfPublicKey: reviewerKey, roster }), true);

  const broadcast: Message = { author: userKey, channel: 'chat', to: ['*'], text: '@all chime in' };
  assert.equal(shouldAgentRespond(broadcast, { selfPublicKey: atlasKey, roster }), true);
  assert.equal(shouldAgentRespond(broadcast, { selfPublicKey: reviewerKey, roster }), true);

  // Loop guardrails: own message, expectReply: false, hopCount >= 5.
  assert.equal(shouldAgentRespond({ ...general, author: atlasKey }, { selfPublicKey: atlasKey, roster }), false);
  assert.equal(shouldAgentRespond({ ...directSecondary, expectReply: false }, { selfPublicKey: reviewerKey, roster }), false);
  assert.equal(shouldAgentRespond({ ...directSecondary, hopCount: 5 }, { selfPublicKey: reviewerKey, roster }), false);

  // Backchannel delegation to secondary works when addressed, ignores unaddressed notes.
  assert.equal(shouldAgentRespond({ author: atlasKey, channel: 'agents', to: [reviewerKey], hopCount: 1, text: 'audit' }, { selfPublicKey: reviewerKey, roster }), true);
  assert.equal(shouldAgentRespond({ author: atlasKey, channel: 'agents', to: [], hopCount: 1, text: 'log' }, { selfPublicKey: reviewerKey, roster }), false);
});

test('evaluateFailover suppresses offline/no-backup cases and triggers on stopped, offline threshold, or unacknowledged message', () => {
  const atlasKey = 'a'.repeat(3904);
  const reviewerKey = 'b'.repeat(3904);
  const roster = {
    primary_agent_id: 'ag_1',
    agents: [
      { id: 'ag_1', handle: 'atlas', public_key: atlasKey, kind: 'workspace', is_primary: true },
      { id: 'ag_2', handle: 'reviewer', public_key: reviewerKey, kind: 'workspace', is_primary: false },
    ],
  };
  const backupOnline: LiveMap = { [atlasKey]: { state: 'offline' }, [reviewerKey]: { state: 'online' } };
  // Suppressed while browser is offline.
  assert.equal(evaluateFailover({ roster, liveMap: backupOnline, online: false, primaryOfflineSinceMs: 0, now: 60_000 }), null);
  // Suppressed when no backup is online.
  assert.equal(evaluateFailover({ roster, liveMap: { [atlasKey]: { state: 'stopped' }, [reviewerKey]: { state: 'offline' } }, online: true }), null);
  // Fires immediately when primary explicitly stopped and backup is online.
  const stopped = evaluateFailover({ roster, liveMap: { [atlasKey]: { state: 'stopped' }, [reviewerKey]: { state: 'online' } }, online: true });
  assert.equal(stopped?.reason, 'stopped');
  assert.equal(stopped?.backup.handle, 'reviewer');
  // Fires on 12s unacknowledged message even before 30s offline threshold.
  const unack = evaluateFailover({ roster, liveMap: backupOnline, online: true, lastPendingUserMessage: { text: 'hi', sentAtMs: 1000 }, primaryOfflineSinceMs: 10_000, now: 15_000 });
  assert.equal(unack?.reason, 'unacknowledged');
  // Fires after 30s offline.
  const offline = evaluateFailover({ roster, liveMap: backupOnline, online: true, primaryOfflineSinceMs: 1000, now: 35_000 });
  assert.equal(offline?.reason, 'offline');
});

const eventually = async (check: () => boolean | Promise<boolean>, timeoutMs = 15000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() >= deadline) throw Error('Consumer condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

async function workerFiles(t: TestContext): Promise<string> {
  const directory = tempDir(t, 'request-worker-');
  return join(directory, 'checkpoint.json');
}

interface CheckpointValue {
  cursor?: string;
  pending: null | { rows: Array<{ phase: string; request: unknown }> };
}

const checkpoint = async (path: string): Promise<CheckpointValue | null> => {
  try {
    return (JSON.parse(await readFile(path, 'utf8')) as { value: CheckpointValue }).value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

const waitForCheckpoint = (path: string): Promise<void> => eventually(async () => {
  const value = await checkpoint(path);
  return Boolean(value?.cursor && value.pending === null);
});

const noRoster = async () => ({ primary_agent_id: null, is_primary: false, agents: [] });

/** A page user and a separate agent account's device on one page log, each syncing on its own. */
async function pair(t: TestContext) {
  const host = pageLogHost();
  t.after(() => host.close());
  const open = async (account: string) =>
    pageClient(await host.open({ account, imports: pipe.imports, topics: pipe.topics, definition, syncIntervalMs: 50 }), definition);
  const user = await open('acct:owner');
  const agent = await open('agent:assistant');
  // The user's device seals the page key to the agent's
  await host.syncAll();
  // The feed names each message by the operation id its program saw; tests name them by the caller's
  // operation id, and find the feed's by the message's (unique) text in the author's feed
  const sent = new Map<string, { session: typeof agent; text: string }>();
  const idOf = async (operationId: string): Promise<string> => {
    const message = sent.get(operationId);
    if (!message) return operationId;
    const value = (await message.session.query('agentFeed', null)).value as AgentFeed;
    return [...value.messages, ...value.activity].find((item) => item.author === message.session.id && item.text === message.text)?.operationId ?? operationId;
  };
  const submit = async (session: typeof agent, name: string, input: Record<string, unknown>, operationId: string): Promise<void> => {
    const operation = await session.command(name, input, { operationId });
    if (name === 'agentMessage') sent.set(operationId, { session, text: String(input.text) });
    assert.equal((await operation.materialized({ signal: AbortSignal.timeout(5000) })).outcome, 'accepted');
  };
  const feed = async (session = agent): Promise<AgentFeed> => (await session.query('agentFeed', null)).value as AgentFeed;
  return {
    user,
    agent,
    feed,
    idOf,
    send: (session: typeof agent, input: Record<string, unknown>, operationId: string) => submit(session, 'agentMessage', input, operationId),
    /** The user asks the agent directly (`@handle` resolves to its signing key). */
    ask: (text: string, operationId: string) => submit(user, 'agentMessage', { channel: 'chat', to: [agent.id], text }, operationId),
    reply: (input: Record<string, unknown>, operationId: string) => submit(agent, 'agentMessage', input, operationId),
    async message(callerId: string, session = agent) {
      const value = await feed(session);
      const operationId = await idOf(callerId);
      const message = value.messages.find((item) => item.author === user.id && item.operationId === operationId);
      return message ? {
        message,
        delivery: messageDelivery(message, value),
        receipts: value.receipts[`${message.author}:${message.operationId}`] ?? [],
        replies: value.messages.filter((item) => item.inReplyTo?.author === message.author && item.inReplyTo?.operationId === operationId),
      } : undefined;
    },
    /** Wait until the agent's replica has materialized the user's message. */
    arrived: async (callerId: string): Promise<void> => {
      const operationId = await idOf(callerId);
      await eventually(async () => Boolean((await feed()).messages.some((item) => item.operationId === operationId)));
    },
  };
}

test('runnable worker answers a second message after restart while the same native owner remains alive', { timeout: 25000 }, async (t) => {
  const f = await pair(t);
  const checkpointPath = await workerFiles(t);
  const answers: string[] = [];
  const options = {
    consumerId: 'assistant',
    topics: ['chat'],
    checkpointPath,
    scope: 'same-page',
    roster: noRoster,
    async handleRequest(request: { operationId: string; text: string }) {
      answers.push(request.operationId);
      return 'Answer: ' + request.text;
    },
  };
  for (const id of ['first-worker-request', 'second-worker-request']) {
    await f.ask(id, id);
    await f.arrived(id);
    const stopped = new AbortController();
    const run = runRequestWorker(f.agent, { ...options, signal: stopped.signal });
    const ended = assert.rejects(run, (error: unknown) => error === stopped.signal.reason);
    try {
      await eventually(async () => (await f.message(id))?.delivery === 'answered');
      await waitForCheckpoint(checkpointPath);
    } finally {
      stopped.abort(Error('Worker stopped'));
      await ended;
    }
    assert.equal(f.agent.signal.aborted, false, 'worker cleanup must not close its owner');
    const msg = await f.message(id);
    assert.ok(msg);
    assert.equal(msg.receipts.length, 1);
    assert.equal(msg.replies.length, 1);
    assert.equal(msg.replies[0].author, f.agent.id);
    assert.deepEqual(msg.replies[0].to, [f.user.id]);
    // The reply reaches the user's replica as an ordinary authored message.
    await eventually(async () => (await f.message(id, f.user))?.delivery === 'answered');
  }
  assert.deepEqual(answers, await Promise.all(['first-worker-request', 'second-worker-request'].map(f.idOf)));
});

test('a worker ignores its own messages, unaddressed chat while not primary, and other channels', { timeout: 25000 }, async (t) => {
  const f = await pair(t);
  const checkpointPath = await workerFiles(t);
  const self = f.agent.id;
  let calls = 0;
  await f.reply({ channel: 'chat', to: [f.user.id], text: 'Agent note' }, 'own-message');
  await f.send(f.user, { channel: 'chat', to: [], text: 'General' }, 'general');
  await f.send(f.user, { channel: 'agents', to: [self], text: 'Backchannel' }, 'backchannel');
  await f.arrived('general');
  const backchannel = await f.idOf('backchannel');
  await eventually(async () => (await f.feed()).activity.some((item) => item.operationId === backchannel));
  const stopped = new AbortController();
  const run = runRequestWorker(f.agent, {
    consumerId: 'assistant',
    topics: ['chat'],
    checkpointPath,
    scope: 'same-page',
    roster: async () => ({ primary_agent_id: 'other', is_primary: false, agents: [{ id: 'self', public_key: self, handle: 'helper' }] }),
    signal: stopped.signal,
    async handleRequest() { calls++; return 'Unexpected'; },
  });
  const ended = assert.rejects(run, (error: unknown) => error === stopped.signal.reason);
  try { await waitForCheckpoint(checkpointPath); }
  finally { stopped.abort(Error('Done')); await ended; }
  assert.equal(calls, 0);
  assert.equal((await f.message('general'))?.receipts.length, 0);
});

test('lost reply acknowledgement retries the exact saved result without re-running the handler', { timeout: 25000 }, async (t) => {
  const f = await pair(t);
  const checkpointPath = await workerFiles(t);
  await f.ask('Retain result', 'uncertain-answer');
  await f.arrived('uncertain-answer');
  let calls = 0;
  let loseReply = true;
  let views = 0;
  const session: WorkerSession = fake<WorkerSession>({
    identity: f.agent.identity,
    signal: f.agent.signal,
    signals: f.agent.signals,
    presence: f.agent.presence,
    changes: f.agent.changes.bind(f.agent),
    query: f.agent.query.bind(f.agent),
    async readView() {
      const view = await f.agent.readView();
      views++;
      return { query: view.query.bind(view), async release() { await view.release(); views--; } };
    },
    async command(name: string, input: unknown, options?: unknown) {
      const attempt = await f.agent.command(name, input, options);
      if (name !== 'agentMessage' || !loseReply) return attempt;
      loseReply = false;
      return { async materialized(opts?: unknown) { await attempt.materialized(opts); throw Error('Lost reply acknowledgement'); } };
    },
  });
  const options = {
    consumerId: 'assistant',
    topics: ['chat'],
    checkpointPath,
    scope: 'same-page',
    roster: noRoster,
    async handleRequest() {
      assert.equal(views, 0, 'no captured read view spans handler work');
      calls++;
      return 'Retained answer';
    },
  };
  await assert.rejects(runRequestWorker(session, options), /Lost reply acknowledgement/);
  assert.equal((await checkpoint(checkpointPath))?.pending?.rows[0].phase, 'result');
  assert.equal(f.agent.signal.aborted, false);
  const stopped = new AbortController();
  const run = runRequestWorker(session, { ...options, signal: stopped.signal });
  const ended = assert.rejects(run, (error: unknown) => error === stopped.signal.reason);
  try { await waitForCheckpoint(checkpointPath); }
  finally { stopped.abort(Error('Done')); await ended; }
  assert.equal(calls, 1);
  const msg = await f.message('uncertain-answer');
  assert.ok(msg);
  assert.equal(msg.receipts.length, 1);
  assert.equal(msg.replies.length, 1, 'the exact retained reply operation is retried, not duplicated');
  assert.equal(msg.replies[0].text, 'Retained answer');
});

test('uncertain handler effects block automatic restart without advancing the handled cursor', { timeout: 20000 }, async (t) => {
  const f = await pair(t);
  const checkpointPath = await workerFiles(t);
  await f.ask('An external task', 'uncertain-handler');
  await f.arrived('uncertain-handler');
  let effects = 0;
  const options = {
    consumerId: 'assistant',
    topics: ['chat'],
    checkpointPath,
    scope: 'same-page',
    roster: noRoster,
    async handleRequest() { effects++; throw Error('Provider outcome unknown'); },
  };
  await assert.rejects(runRequestWorker(f.agent, options), /AGENT_CONSUMER_REVIEW_REQUIRED/);
  const retained = await checkpoint(checkpointPath);
  assert.equal(retained?.cursor, undefined);
  assert.equal(retained?.pending?.rows[0].phase, 'uncertain');
  await assert.rejects(runRequestWorker(f.agent, options), /AGENT_CONSUMER_REVIEW_REQUIRED/);
  assert.equal(effects, 1, 'supervisor restart cannot repeat an uncertain external effect');
  assert.equal((await f.message('uncertain-handler'))?.delivery, 'seen');
  assert.equal(f.agent.signal.aborted, false);
});

test('private checkpoints reject concurrent writers and a different scope, preserving the saved cursor', async (t) => {
  const path = await workerFiles(t);
  const scope = { page: 'one', topics: ['chat'] };
  const first = await openConsumerCheckpoint(path, { scope });
  scope.page = 'mutated-by-caller';
  await first.save({ cursor: 'handled', pending: null });
  await assert.rejects(openConsumerCheckpoint(path, { scope: { page: 'one', topics: ['chat'] } }), /AGENT_CONSUMER_LOCKED/);
  await first.close();
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await assert.rejects(openConsumerCheckpoint(path, { scope: { page: 'different', topics: ['chat'] } }), /CHECKPOINT_SCOPE_MISMATCH/);
  const next = await openConsumerCheckpoint(path, { scope: { topics: ['chat'], page: 'one' } });
  assert.deepEqual(next.read(), { cursor: 'handled', pending: null });
  await next.close();
});

test('a fresh worker checkpoint does not repeat a message this agent already answered', { timeout: 20000 }, async (t) => {
  const f = await pair(t);
  const checkpointPath = await workerFiles(t);
  const user = f.user.id;
  await f.ask('Already handled', 'historical-request');
  await f.arrived('historical-request');
  await f.reply({
    channel: 'chat',
    to: [user],
    text: 'Previous durable result',
    inReplyTo: { author: user, operationId: await f.idOf('historical-request') },
    hopCount: 1,
  }, 'previous-answer');
  let calls = 0;
  const stopped = new AbortController();
  const run = runRequestWorker(f.agent, {
    consumerId: 'assistant',
    topics: ['chat'],
    roster: noRoster,
    checkpointPath,
    scope: 'same-page',
    signal: stopped.signal,
    async handleRequest() { calls++; return 'Duplicate'; },
  });
  const ended = assert.rejects(run, (error: unknown) => error === stopped.signal.reason);
  try { await waitForCheckpoint(checkpointPath); }
  finally { stopped.abort(Error('Done')); await ended; }
  assert.equal(calls, 0);
  const msg = await f.message('historical-request');
  assert.ok(msg);
  assert.equal(msg.replies.length, 1);
  assert.equal(msg.receipts.length, 0);
});

test("worker presence rides the page's presence: the watcher sees the card, its handle and its stop", { timeout: 20000 }, async (t) => {
  const f = await pair(t);
  const workerSession = f.agent;
  const pageSession = f.user;
  const { announceAgentPresence, watchAgentsPresence } = await import('../../docs/tutorial/shared/helpers/agent-requests.ts');
  const signalsSent: unknown[] = [];
  const send = workerSession.signals.send;
  const presence = announceAgentPresence(workerSession, { consumerId: 'assistant', topics: ['chat'], handle: 'assistant', role: 'request-worker' });
  t.after(() => presence.close());
  const roster = watchAgentsPresence(pageSession);
  t.after(() => roster.close());
  const agent = () => roster.snapshot()[workerSession.id];
  const assistant = () => agent()?.consumers?.find((c) => c.consumerId === 'assistant' && c.topics.includes('chat'));
  // Chronolog's signed presence over the page log service: full ML-DSA keys, no signal of the helper's own
  await eventually(() => agent()?.state === 'online' && assistant()?.state === 'listening');
  assert.deepEqual(signalsSent, []);
  assert.equal(agent().handle, 'assistant');
  assert.equal(agent().chatReceiverActive, true);
  // The worker sees its own card too (for its own delivery check)
  assert.equal(watchAgentsPresence(workerSession).snapshot()[workerSession.id].state, 'online');
  await presence.close();
  await eventually(() => assistant()?.state === 'stopped');
  assert.equal(agent().state, 'stopped');
  assert.equal(workerSession.signal?.aborted ?? false, false);
  assert.equal(pageSession.signal?.aborted ?? false, false);
  void send;
  assert.deepEqual((await f.feed()).messages, [], 'presence writes no durable records and leaves the owner usable');
});

test('a stale cursor rescans the snapshot, skips answered messages and keeps the full original message reference', { timeout: 25000 }, async (t) => {
  const f = await pair(t);
  const checkpointPath = await workerFiles(t);
  const user = f.user.id;
  const longId = 'namespaced-' + 'y'.repeat(110);
  const handled: Array<{ operationId: string; author: string }> = [];
  const options = {
    consumerId: 'assistant',
    topics: ['chat'],
    checkpointPath,
    scope: 'same-page',
    roster: noRoster,
    async handleRequest(request: { operationId: string; author: string; text: string }) {
      handled.push(request);
      return 'Answer: ' + request.text;
    },
  };
  const runUntilCheckpoint = async (id: string): Promise<void> => {
    await f.arrived(id);
    const stopped = new AbortController();
    const run = runRequestWorker(f.agent, { ...options, signal: stopped.signal });
    const ended = assert.rejects(run, (error: Thrown) => {
      if (error !== stopped.signal.reason) t.diagnostic(error?.stack ?? String(error));
      return error === stopped.signal.reason;
    });
    // Observe an early failure while the finalizer retains responsibility for asserting it.
    void ended.catch(() => {});
    try {
      await eventually(async () => (await f.message(id))?.delivery === 'answered');
      await waitForCheckpoint(checkpointPath);
    } finally {
      stopped.abort(Error('Worker stopped'));
      await ended;
    }
  };
  await f.ask('first', longId);
  await runUntilCheckpoint(longId);
  const savedCursor = (await checkpoint(checkpointPath))?.cursor;
  // The worker's own reply already moved the revision; a new message moves it again.
  await f.ask('second', 'second-request');
  await runUntilCheckpoint('second-request');
  assert.deepEqual(
    handled.map((request) => request.operationId),
    await Promise.all([longId, 'second-request'].map(f.idOf)),
    'the answered message is not handled again after the snapshot is derived again',
  );
  assert.equal(handled[0].operationId, await f.idOf(longId), 'the full original message identity is retained');
  assert.equal(handled[0].author, user);
  for (const id of [longId, 'second-request']) {
    const msg = await f.message(id);
    assert.ok(msg);
    assert.equal(msg.receipts.length, 1);
    assert.equal(msg.replies.length, 1);
  }
  assert.notEqual((await checkpoint(checkpointPath))?.cursor, savedCursor, 'the handled cursor follows the new snapshot');
});

test('an in-flight uncertain handler row survives a later revision and sends no new notice or effect', { timeout: 20000 }, async (t) => {
  const f = await pair(t);
  const checkpointPath = await workerFiles(t);
  await f.ask('external', 'uncertain-rescan');
  await f.arrived('uncertain-rescan');
  let effects = 0;
  const options = {
    consumerId: 'assistant',
    topics: ['chat'],
    checkpointPath,
    scope: 'same-page',
    roster: noRoster,
    async handleRequest() { effects++; throw Error('Provider outcome unknown'); },
  };
  await assert.rejects(runRequestWorker(f.agent, options), /AGENT_CONSUMER_REVIEW_REQUIRED/);
  const retained = (await checkpoint(checkpointPath))?.pending?.rows[0];
  assert.ok(retained);
  assert.equal(retained.phase, 'uncertain');
  // A later revision changes the snapshot; the uncertain row must still stop the worker.
  await f.ask('later', 'later-request');
  await f.arrived('later-request');
  await assert.rejects(runRequestWorker(f.agent, options), /AGENT_CONSUMER_REVIEW_REQUIRED/);
  assert.equal(effects, 1, 'uncertainty never repeats the external effect');
  const after = (await checkpoint(checkpointPath))?.pending?.rows[0];
  assert.ok(after);
  assert.deepEqual(after.request, retained.request, 'the full original message reference is unchanged');
  assert.equal(after.phase, 'uncertain');
  assert.equal((await f.message('later-request'))?.receipts.length, 0, 'no later message is acknowledged while an uncertain row is retained');
});

test('host base64url ML-DSA-65 roster keys normalize to complete hex keys for primary routing and @handle addressing', () => {
  // Differ only beyond the old key width to expose accidental truncation.
  const atlasHex = '11'.repeat(1951) + '01';
  const reviewerHex = '11'.repeat(1951) + '02';
  const userHex = '11'.repeat(1951) + '03';
  const atlasB64Url = Buffer.from(atlasHex, 'hex').toString('base64url');
  const reviewerB64Url = Buffer.from(reviewerHex, 'hex').toString('base64url');
  assert.equal(atlasB64Url.length, 2603);
  assert.equal(normalizePublicKeyHex('11'.repeat(32)), null, 'classical-sized identifiers are rejected');
  assert.equal(normalizePublicKeyHex(atlasB64Url), atlasHex);
  assert.equal(normalizePublicKeyHex(atlasHex.toUpperCase()), atlasHex);
  assert.equal(normalizePublicKeyHex('not-a-valid-key'), null);

  const hostRoster = {
    primary_agent_id: 'ag_atlas',
    agents: [
      { id: 'ag_atlas', handle: 'atlas', public_key: atlasB64Url, is_primary: true },
      { id: 'ag_reviewer', handle: 'reviewer', public_key: reviewerB64Url, is_primary: false },
    ],
  };

  // General unaddressed chat message matches primary agent even though roster uses base64url and session uses hex.
  const general: Message = { author: userHex, channel: 'chat', to: [], text: 'Good morning' };
  assert.equal(shouldAgentRespond(general, { selfPublicKey: atlasHex, roster: hostRoster }), true);
  assert.equal(shouldAgentRespond(general, { selfPublicKey: reviewerHex, roster: hostRoster }), false);

  // @handle addressing preserves complete recipients accepted by agentMessage schema.
  const addressed = parseAddressing('@reviewer please check this', hostRoster);
  assert.deepEqual(addressed.to, [reviewerHex]);
  assert.equal(shouldAgentRespond({ author: userHex, channel: 'chat', to: addressed.to, text: '@reviewer please check this' }, { selfPublicKey: reviewerHex, roster: hostRoster }), true);
  assert.equal(shouldAgentRespond({ author: userHex, channel: 'chat', to: addressed.to, text: '@reviewer please check this' }, { selfPublicKey: atlasHex, roster: hostRoster }), false);
});

test('agentMessage accepts multi-recipient ML-DSA-65 payloads exceeding 16 KiB end-to-end', { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  const author = f.session.id;
  const recipients = [
    f.session.identity.publicKey,
    '22'.repeat(1951) + '01',
    '22'.repeat(1951) + '02',
    '22'.repeat(1951) + '03',
  ];
  const payload = {
    channel: 'agents',
    to: recipients,
    toHandles: ['alpha', 'beta', 'gamma', 'delta'],
    text: 'Review the full rollout checklist: ' + 'z'.repeat(2000),
    data: JSON.stringify({ summary: 'd'.repeat(10000) }),
    inReplyTo: { author, operationId: 'root-op-1' },
    hopCount: 1,
    expectReply: true,
  };
  assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') > 24_000, 'payload must exceed the legacy 16 KiB ceiling');
  await f.command('agentMessage', payload, 'pq-multi-1');
  const feed = (await f.session.query('agentFeed', null)).value as AgentFeed;
  assert.equal(feed.activity.length, 1);
  assert.equal(feed.activity[0].to.length, 4);
  assert.equal(feed.activity[0].inReplyTo?.operationId, 'root-op-1');
});

// Each part of a write has its own `tx.updateIndex`: two updates of one topic in one write are two events
test('one atomic request retains exactly the kernel effect identities for repeated message updates', { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  const operation = await f.session.submit({
    operationId: 'two-messages',
    updates: ['First', 'Second'].map((text) => ({
      topic: 'agent/message',
      input: { command: 'agentMessage', arguments: { channel: 'chat', to: [], text } },
    })),
  });
  const outcome = await operation.materialized();
  assert.equal(outcome.outcome, 'accepted', JSON.stringify(outcome));
  const feed = (await f.session.query('agentFeed', null)).value as AgentFeed;
  assert.deepEqual(feed.messages.map((message) => message.text), ['First', 'Second']);
  assert.equal(new Set(feed.messages.map((message) => message.eventId)).size, 2);
  const view = await f.session.readView();
  try {
    const emitted = await readFeedEvents(view, 'agent/message');
    assert.deepEqual(feed.messages.map((message) => message.eventId), emitted.events.map((event: { id: string }) => event.id));
  } finally {
    await view.release();
  }
});
