import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { defineApplication } from '@chronolog/peer-session';
import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.ts';
import { deliveryPromise, openAsks, roomHushed, shouldAgentRespond, type AgentFeed } from '../../docs/tutorial/shared/helpers/agent-requests.ts';
import { pageClient, pageLogHost } from './page-log-fixture.ts';

const pipe = agentPipe();
const definition = defineApplication({ id: 'conversation-test', version: '1', commands: pipe.commands, queries: pipe.queries });

/** A person's device and an agent's device on one private page log. */
async function fixture(t: TestContext) {
  const host = pageLogHost();
  t.after(() => host.close());
  const open = (account: string) => host.open({ account, imports: pipe.imports, topics: pipe.topics, definition });
  const person = pageClient(await open('acct:owner'), definition);
  const agent = pageClient(await open('agent:helper'), definition);
  await host.syncAll();
  const run = async (session: typeof person, name: string, input: Record<string, unknown>, operationId: string) => {
    const op = await session.command(name, input, { operationId });
    return op.materialized({ signal: AbortSignal.timeout(10_000) });
  };
  const feed = async (session: typeof person): Promise<AgentFeed> => {
    await host.syncAll();
    return (await session.query('agentFeed', null)).value as AgentFeed;
  };
  return { host, person, agent, run, feed };
}

test('an agent asks, a person decides once, and the answer is a reply addressed to the asker', { timeout: 60_000 }, async (t: TestContext) => {
  const f = await fixture(t);
  const agentKey = f.agent.id;
  assert.equal((await f.run(f.agent, 'agentMessage', {
    channel: 'chat', to: [], fromHandle: 'helper', text: 'Adds one column to users.',
    ask: { kind: 'approval', id: 'migrate-1', title: 'Run the migration?' },
  }, 'ask-1')).outcome, 'accepted');
  let feed = await f.feed(f.person);
  assert.equal(openAsks(feed).length, 1);
  const ask = openAsks(feed)[0];
  assert.deepEqual(ask.ask, { kind: 'approval', id: 'migrate-1', title: 'Run the migration?', options: ['approve', 'deny'] });
  // An ask is for people: no agent answers it on its own
  assert.equal(shouldAgentRespond(ask, { selfPublicKey: 'a'.repeat(3904), roster: [{ handle: 'x', public_key: 'a'.repeat(3904), is_primary: true }] }), false);

  const ref = { messageAuthor: agentKey, messageOperationId: ask.operationId };
  assert.equal((await f.run(f.agent, 'agentDecide', { ...ref, decision: 'approve' }, 'self-approve')).rejectionCode, 'AGENT_CANNOT_DECIDE');
  assert.equal((await f.run(f.person, 'agentDecide', { ...ref, decision: 'maybe' }, 'bad-option')).rejectionCode, 'AGENT_DECIDE_OPTION_INVALID');
  assert.equal((await f.run(f.person, 'agentDecide', { ...ref, decision: 'approve', note: 'go ahead' }, 'decide-1')).outcome, 'accepted');
  assert.equal((await f.run(f.person, 'agentDecide', { ...ref, decision: 'deny' }, 'decide-2')).rejectionCode, 'AGENT_DECIDE_ALREADY_DECIDED');

  feed = await f.feed(f.agent);
  assert.equal(openAsks(feed).length, 0);
  assert.equal(feed.asks[0].decision?.decision, 'approve');
  assert.equal(feed.asks[0].decision?.author, f.person.id);
  const reply = feed.messages.find(m => m.inReplyTo?.operationId === ask.operationId);
  assert.ok(reply);
  assert.equal(reply.text, 'Approved “Run the migration?” — go ahead');
  assert.deepEqual(reply.to, [agentKey]);
  assert.deepEqual(reply.toHandles, ['helper']);
  assert.deepEqual(JSON.parse(reply.data ?? ''), { kind: 'decision', askId: 'migrate-1', decision: 'approve' });
  // The asker wakes for the answer like for any message addressed to it
  assert.equal(shouldAgentRespond(reply, { selfPublicKey: agentKey, selfHandle: 'helper', roster: [{ handle: 'helper', public_key: agentKey }] }), true);
});

test('a question takes a free answer; an unknown message cannot be decided', { timeout: 60_000 }, async (t: TestContext) => {
  const f = await fixture(t);
  await f.run(f.agent, 'agentMessage', { channel: 'chat', to: [], text: 'Which port?', ask: { kind: 'question', options: ['8080', '3000'] } }, 'q-1');
  const ask = openAsks(await f.feed(f.person))[0];
  const ref = { messageAuthor: f.agent.id, messageOperationId: ask.operationId };
  assert.equal((await f.run(f.person, 'agentDecide', { ...ref, decision: 'Use 5173' }, 'answer')).outcome, 'accepted');
  const feed = await f.feed(f.person);
  assert.equal(feed.asks[0].decision?.decision, 'Use 5173');
  assert.equal(feed.messages.at(-1)?.text, 'Answered: Use 5173');
  assert.equal((await f.run(f.person, 'agentDecide', { ...ref, messageOperationId: 'nope', decision: 'x' }, 'unknown')).rejectionCode, 'AGENT_DECIDE_UNKNOWN_ASK');
});

test('people hush agents in a room; the reducer refuses agent posts there until resumed', { timeout: 60_000 }, async (t: TestContext) => {
  const f = await fixture(t);
  const post = (session: typeof f.person, id: string, room?: string) =>
    f.run(session, 'agentMessage', { channel: 'chat', to: [], text: 'hello ' + id, ...(room ? { room } : {}) }, id);
  assert.equal((await f.run(f.agent, 'agentRoom', { room: 'main', hushed: true }, 'agent-hush')).rejectionCode, 'AGENT_ROOM_PEOPLE_ONLY');
  assert.equal((await f.run(f.person, 'agentRoom', { room: 'main', hushed: true, note: 'Too chatty' }, 'hush')).outcome, 'accepted');
  await f.host.syncAll();
  assert.equal((await post(f.agent, 'a-1')).rejectionCode, 'AGENT_ROOM_HUSHED');
  assert.equal((await post(f.agent, 'a-2', 'review')).outcome, 'accepted', 'other rooms stay open');
  assert.equal((await post(f.person, 'p-1')).outcome, 'accepted', 'people keep talking');
  // The backchannel is not a room people read, so it stays open
  assert.equal((await f.run(f.agent, 'agentMessage', { channel: 'agents', to: [], text: 'noted' }, 'a-3')).outcome, 'accepted');
  let feed = await f.feed(f.person);
  assert.equal(roomHushed(feed.controls, 'main'), true);
  assert.equal(feed.controls.main.note, 'Too chatty');
  assert.equal(shouldAgentRespond({ channel: 'chat', room: 'main', to: ['*'], author: 'b'.repeat(3904) }, { selfPublicKey: 'a'.repeat(3904), controls: feed.controls }), false);

  await f.run(f.person, 'agentRoom', { room: '*', hushed: true }, 'hush-all');
  await f.host.syncAll();
  assert.equal((await post(f.agent, 'a-4', 'review')).rejectionCode, 'AGENT_ROOM_HUSHED');
  await f.run(f.person, 'agentRoom', { room: '*', hushed: false }, 'resume-all');
  await f.host.syncAll();
  assert.equal((await post(f.agent, 'a-5')).outcome, 'accepted');
  feed = await f.feed(f.person);
  assert.equal(roomHushed(feed.controls, 'main'), false);
});

test('reactions are one per signer and emoji; relays are a person\'s copy; files ride a message', { timeout: 60_000 }, async (t: TestContext) => {
  const f = await fixture(t);
  await f.run(f.person, 'agentMessage', { channel: 'chat', to: [], text: '@cloud write a haiku' }, 'm-1');
  let feed = await f.feed(f.person);
  const message = feed.messages[0];
  const ref = { messageAuthor: message.author, messageOperationId: message.operationId };
  const reactionSteps: [typeof f.person, string, boolean][] = [
    [f.person, 'r-1', true], [f.agent, 'r-2', true], [f.person, 'r-3', true], [f.agent, 'r-4', false],
  ];
  for (const [session, id, active] of reactionSteps) {
    assert.equal((await f.run(session, 'agentReaction', { ...ref, emoji: '🎉', active }, id)).outcome, 'accepted');
  }
  await assert.rejects(f.run(f.person, 'agentReaction', { ...ref, emoji: '💩', active: true }, 'r-bad'), /emoji/u);
  const relay = {
    channel: 'chat', to: [], text: 'Leaves fall softly', relay: { handle: 'cloud', label: 'Workers AI' },
    inReplyTo: { author: message.author, operationId: message.operationId },
    file: { name: 'haiku.txt', content: 'Leaves fall softly\n' },
  };
  assert.equal((await f.run(f.agent, 'agentMessage', relay, 'relay-agent')).rejectionCode, 'AGENT_RELAY_PEOPLE_ONLY');
  assert.equal((await f.run(f.person, 'agentMessage', relay, 'relay-person')).outcome, 'accepted');
  feed = await f.feed(f.agent);
  assert.deepEqual(feed.messages[0].reactions, [{ emoji: '🎉', count: 1, authors: [f.person.id] }]);
  assert.deepEqual(feed.messages[1].relay, { handle: 'cloud', label: 'Workers AI' });
  assert.equal(feed.messages[1].file?.name, 'haiku.txt');
});

test('the delivery promise follows the declared wake and its evidence', () => {
  assert.equal(deliveryPromise(null).mode, 'unknown');
  assert.equal(deliveryPromise({ state: 'offline', wake: 'live' }).mode, 'offline');
  assert.equal(deliveryPromise({ state: 'online', wake: 'live', idleWakeVerified: true }).mode, 'live');
  assert.equal(deliveryPromise({ state: 'online', wake: 'live', idleWakeVerified: false }).mode, 'turn');
  assert.equal(deliveryPromise({ state: 'busy', wake: 'turn' }).mode, 'turn');
  assert.equal(deliveryPromise({ state: 'online', wake: 'inbox' }).mode, 'inbox');
  assert.equal(deliveryPromise({ state: 'online', chatReceiverActive: true }).mode, 'turn');
  assert.equal(deliveryPromise({ state: 'online' }).mode, 'inbox');
});
