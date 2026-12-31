// The session companion domain (docs/tutorial/shared/helpers/session-companion.ts) on a page
// log: the pinned chronolog:sqlite reducer, the agent-side API, burn-down, bounds, decisions
// that agents may not make, and the page-message inbox.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import * as p from '@chronolog/peer-session';
import { createChatFeed } from '../../session/chat-feed.ts';
import { pageClient, pageLogHost } from './page-log-fixture.ts';
import {
  burndown,
  createCompanion,
  deriveSessionView,
  pendingMessages,
  sessionCommands,
  sessionImports,
  sessionQueries,
  sessionTopics,
} from '../../docs/tutorial/shared/helpers/session-companion.ts';
import type { AgentFeed, AgentMessage } from '../../docs/tutorial/shared/helpers/agent-requests.ts';

const definition = p.defineApplication({
  id: 'session-companion-test',
  version: '1',
  commands: sessionCommands,
  queries: sessionQueries,
});

/**
 * One device of a private session page log: the owner's, or (`agentMember`) an agent account's
 * device beside it. `groupChat` puts the session topic in a declared key group of the page, by its name.
 */
async function fixture(t: TestContext, { agentMember = false, groupChat = false } = {}) {
  const host = pageLogHost();
  t.after(() => host.close());
  const groups = groupChat ? { session: { members: ['owner'] } } : undefined;
  const open = (account: string) => host.open({ account, imports: sessionImports, topics: sessionTopics, definition, ...(groups ? { groups } : {}) });
  const owner = await open('acct:owner');
  let page = owner;
  if (agentMember) {
    page = await open('agent:assistant');
    await host.syncAll();
  }
  const session = pageClient(page, definition);
  const settle = async (operation: unknown) =>
    (operation as { materialized(options?: { signal?: AbortSignal }): Promise<{ outcome: string; rejectionCode?: string | null }> })
      .materialized({ signal: AbortSignal.timeout(10_000) });
  return { session, settle, chatGroup: groupChat ? session.groupOfTopic('session') : undefined };
}

test('fresh private Session has a valid empty dashboard before the first session command', { timeout: 15_000 }, async t => {
  const { session, settle } = await fixture(t);
  const c = createCompanion(session, { flushMs: 0 });
  const empty = await c.view();
  assert.equal(empty.session, null);
  assert.equal(empty.status, null);
  assert.deepEqual(empty.todos, []);
  assert.deepEqual(empty.progress, { done: 0, total: 0, points: 0, totalPoints: 0 });
  await settle(await c.session({ title: 'First update' }));
  assert.equal((await c.view()).session?.title, 'First update');
});

test('the agent-side API renders status, todos, burn-down, points, timeline, charts and artifacts from one snapshot', { timeout: 60_000 }, async t => {
  const { session, settle } = await fixture(t);
  const c = createCompanion(session, { flushMs: 0 });
  await settle(await c.session({ title: 'Fix login', goal: 'Users can sign in again', host: 'claude-code' }));
  await settle(await c.status('Reading the auth code', { phase: 'working', progress: 0.2 }));
  await settle(await c.todos.set([{ id: 'a', title: 'Reproduce', estimate: 1 }, { id: 'b', title: 'Fix', estimate: 3 }, 'Ship']));
  await settle(await c.todos.done('a'));
  await settle(await c.todos.start('b'));
  await settle(await c.notes.keyPoint('Session cookie is dropped on redirect', { kind: 'finding', meta: { severity: 'P1', file: 'server/src/auth.ts' } }));
  await settle(await c.log.event('Reproduced the failure', { kind: 'milestone', meta: { suite: 'auth' } }));
  await c.metrics.push('cpu', 42, { at: 1000, unit: '%' });
  await c.metrics.push('cpu', 55, { at: 2000 });
  await settle(await c.chart.series('tests', 'passed', [[1, 10], [2, 14]], { title: 'Tests', kind: 'bar' }));
  await settle(await c.artifact('PR #12', { url: 'https://example.test/pr/12', kind: 'pr', meta: { sha: 'abc1234' } }));
  await settle(await c.data.set('verdict', { status: 'changes_requested', blockers: 1 }));
  await settle(await c.data.set('checks', [{ name: 'vitest', pass: true }, { name: 'playwright', pass: false }]));
  const view = await c.view();
  assert.equal(view.session?.title, 'Fix login');
  assert.equal(view.status?.text, 'Reading the auth code');
  assert.equal(view.status?.progress, 0.2);
  assert.deepEqual(view.todos.map(todo => [todo.id, todo.state]), [['a', 'done'], ['b', 'active'], ['t3', 'pending']]);
  assert.deepEqual(view.progress, { done: 1, total: 3, points: 1, totalPoints: 5 });
  assert.equal(view.burndown.at(-1)?.remaining, 4);
  assert.equal(view.points[0].kind, 'finding');
  assert.deepEqual(view.points[0].meta, { severity: 'P1', file: 'server/src/auth.ts' });
  assert.equal(view.events[0].text, 'Reproduced the failure');
  assert.deepEqual(view.events[0].meta, { suite: 'auth' });
  const cpu = view.charts.find(chart => chart.id === 'machine.cpu');
  assert.ok(cpu);
  assert.deepEqual(cpu.series.cpu, [[1000, 42], [2000, 55]]);
  assert.equal(cpu.unit, '%');
  assert.equal(view.charts.find(chart => chart.id === 'tests')?.kind, 'bar');
  assert.equal(view.artifacts[0].kind, 'pr');
  assert.deepEqual(view.artifacts[0].meta, { sha: 'abc1234' });
  assert.deepEqual(view.data.verdict, { status: 'changes_requested', blockers: 1 });
  assert.equal((view.data.checks as unknown[]).length, 2);
  await settle(await c.data.delete('checks'));
  assert.equal((await c.view()).data.checks, undefined);

  // A full list that no longer names a task takes it out of the plan; the burn-down keeps the change.
  await settle(await c.todos.set([{ id: 'a', title: 'Reproduce' }, { id: 'b', title: 'Fix', estimate: 3 }]));
  const next = await c.view();
  assert.deepEqual(next.todos.map(todo => todo.id), ['a', 'b']);
  assert.equal(next.burndown.at(-1)?.remaining, 3);
  assert.equal(next.burndown.at(-1)?.scope, 4);
});

test('the reducer rejects invalid input and unsafe links, and keeps bounded collections', { timeout: 60_000 }, async t => {
  const { session, settle } = await fixture(t);
  const bad = await settle(await session.submit({
    operationId: 'bad-url',
    updates: [{ topic: 'session', input: { command: 'addArtifact', arguments: { id: 'x', title: 'X', url: 'javascript:alert(1)' } } }],
  }));
  assert.equal(bad.outcome, 'rejected');
  assert.equal(bad.rejectionCode, 'invalid_url');
  const unknown = await settle(await session.submit({
    operationId: 'unknown',
    updates: [{ topic: 'session', input: { command: 'dropTables', arguments: {} } }],
  }));
  assert.match(unknown.rejectionCode ?? '', /^unknown_command\b/);
  const phase = await settle(await session.submit({
    operationId: 'phase',
    updates: [{ topic: 'session', input: { command: 'setStatus', arguments: { text: 'x', phase: 'sleeping' } } }],
  }));
  assert.match(phase.rejectionCode ?? '', /^schema:enum\b/);
});

test('people answer asks in one operation that also reaches the agent inbox; an agent cannot decide', { timeout: 60_000 }, async t => {
  const person = await fixture(t);
  const c = createCompanion(person.session, { flushMs: 0 });
  const { id } = await c.approval('Run the database migration?', { detail: 'Adds one column' });
  const [item] = (await deriveSessionView({ query: (_topic, input) => person.session.query(input.query, null).then((r: { value: unknown }) => r.value) })).decisions;
  assert.equal(item.id, id);
  assert.equal(item.detail, 'Adds one column');
  const decided = await person.settle(await person.session.command('agentDecide', { ...item.ref, decision: 'approve', note: 'go ahead' }, { operationId: 'decide-1' }));
  assert.equal(decided.outcome, 'accepted');
  const feed = (await person.session.query('agentFeed', null)).value as AgentFeed;
  assert.equal(feed.asks[0].decision?.decision, 'approve');
  const second = await person.settle(await person.session.command('agentDecide', { ...item.ref, decision: 'deny' }, { operationId: 'decide-2' }));
  assert.equal(second.rejectionCode, 'AGENT_DECIDE_ALREADY_DECIDED');
  // The answer is a reply addressed to the asker. Seen from the asker (here the reply is re-signed
  // by another key, as when a person answers an agent), it is in its inbox; the ask is for people
  const asker = person.session.id;
  const answers: AgentMessage[] = feed.messages.filter(message => message.inReplyTo).map(message => ({ ...message, author: 'e'.repeat(64) }));
  assert.deepEqual(answers[0].to, [asker]);
  const inbox = pendingMessages({ ...feed, messages: [...feed.messages.filter(message => message.ask), ...answers] }, { selfPublicKey: asker });
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].kind, 'decision');
  assert.deepEqual(inbox[0].decision, { id, decision: 'approve' });
  assert.match(inbox[0].text, /^Approved “Run the database migration\?” — go ahead$/);

  const agent = await fixture(t, { agentMember: true });
  const ac = createCompanion(agent.session, { flushMs: 0 });
  await ac.approval('Delete the cache?');
  const [own] = ((await agent.session.query('agentFeed', null)).value as AgentFeed).asks;
  const refused = await agent.settle(await agent.session.command('agentDecide', { messageAuthor: own.author, messageOperationId: own.operationId, decision: 'approve' }, { operationId: 'self-approve' }));
  assert.equal(refused.rejectionCode, 'AGENT_CANNOT_DECIDE');
});

test('quick actions are chat messages with structured data; a reply clears them from the inbox', { timeout: 60_000 }, async t => {
  const { session, settle } = await fixture(t);
  await settle(await session.command('sessionControl', { action: 'pause' }, { operationId: 'pause-1' }));
  await settle(await session.command('agentMessage', { channel: 'chat', to: [], text: 'Use port 8080' }, { operationId: 'chat-1' }));
  const other = 'e'.repeat(64);
  const feed = (await session.query('agentFeed', null)).value as AgentFeed;
  let inbox = pendingMessages(feed, { selfPublicKey: other });
  assert.deepEqual(inbox.map(item => [item.kind, item.action ?? null]), [['control', 'pause'], ['chat', null]]);
  // The device's own messages are not its inbox.
  assert.deepEqual(pendingMessages(feed, { selfPublicKey: session.id }), []);
  // A reply from the agent (simulated by marking with `inReplyTo` from the "agent" key) answers it.
  const answered: AgentFeed = {
    ...feed,
    messages: [
      ...feed.messages,
      {
        author: other,
        operationId: 'r1',
        eventId: 'r1',
        atMs: null,
        channel: 'chat',
        room: 'chat',
        to: [],
        text: 'Paused',
        inReplyTo: { author: inbox[0].author, operationId: inbox[0].operationId },
        hopCount: 0,
        expectReply: false,
        replyToUser: false,
      },
    ],
  };
  inbox = pendingMessages(answered, { selfPublicKey: other });
  assert.deepEqual(inbox.map(item => item.text), ['Use port 8080']);
});

test('the Assistant can send through a named group of the page', { timeout: 60_000 }, async t => {
  const { session, settle, chatGroup } = await fixture(t, { groupChat: true });
  // Every session topic sits in the one declared group, which this device holds
  assert.equal(typeof chatGroup, 'string');
  for (const topic of Object.keys(sessionTopics)) assert.equal(session.groupOfTopic(topic), chatGroup);
  assert.equal(session.holdsGroup(chatGroup), true);
  const feed = createChatFeed(session);
  assert.deepEqual(await feed.readiness(), { ready: true, reason: null, missing: [] });
  const sent = await feed.send({ channel: 'chat', to: [], text: 'Private session smoke test' }, { operationId: 'private-assistant-smoke' });
  assert.equal((await settle(sent.operation)).outcome, 'accepted');
  assert.equal((await feed.read())?.messages[0].text, 'Private session smoke test');
});

test('burn-down follows created, done and removed tasks', () => {
  const points = burndown([
    { createdAt: 10, doneAt: 30, removedAt: null, estimate: 2 },
    { createdAt: 10, doneAt: null, removedAt: 40, estimate: 1 },
    { createdAt: 20, doneAt: null, removedAt: null, estimate: 1 },
  ]);
  assert.deepEqual(points, [
    { at: 10, remaining: 3, scope: 3 },
    { at: 20, remaining: 4, scope: 4 },
    { at: 30, remaining: 2, scope: 4 },
    { at: 40, remaining: 1, scope: 3 },
  ]);
});

test('pendingMessages attaches sender name, role, and fromHandle from page members (#222)', () => {
  const selfKey = 'a'.repeat(64);
  const aliceKey = 'b'.repeat(64);
  const bobKey = 'c'.repeat(64);
  const inbox = pendingMessages({
    messages: [
      {
        author: aliceKey,
        operationId: 'm1',
        eventId: 'e1',
        atMs: 1000,
        channel: 'chat',
        room: 'chat',
        to: [],
        text: 'Ship v1',
        hopCount: 0,
        expectReply: true,
        replyToUser: false,
      },
      {
        author: bobKey,
        operationId: 'm2',
        eventId: 'e2',
        atMs: 2000,
        channel: 'chat',
        room: 'chat',
        fromHandle: 'bob-ops',
        to: [],
        text: 'Hold v1',
        hopCount: 0,
        expectReply: true,
        replyToUser: false,
      },
    ],
    receipts: {},
  }, {
    selfPublicKey: selfKey,
    members: [
      { principalHex: aliceKey, displayName: 'Alice', role: 'owner' },
      { principalHex: bobKey, role: 'writer' },
    ],
  });
  assert.equal(inbox.length, 2);
  assert.equal(inbox[0].authorName, 'Alice');
  assert.equal(inbox[0].authorRole, 'owner');
  assert.equal(inbox[1].fromHandle, 'bob-ops');
  assert.equal(inbox[1].authorRole, 'writer');
  assert.equal('authorName' in inbox[1], false);
});
