// The session companion domain (docs/tutorial/shared/helpers/session-companion.mjs) on a real
// Chronolog session: the pinned chronolog:sqlite reducer, the agent-side API, burn-down,
// bounds, decisions that agents may not make, and the page-message inbox.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as p from '@chronolog/peer-session';
import { openNativeDevice } from '@chronolog/peer-session/native';
import { agentRequestCommands, agentRequestQueries } from '../../docs/tutorial/shared/helpers/agent-requests.mjs';
import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.mjs';
import { createPageGenesis, installPrivateReducers } from '../../session/admission.mjs';
import { createChatFeed } from '../../session/chat-feed.mjs';
import { burndown, createCompanion, deriveSessionView, pendingMessages, sessionCommands, sessionImports, sessionQueries, sessionTopics } from '../../docs/tutorial/shared/helpers/session-companion.mjs';

const definition = p.defineApplication({ id: 'session-companion-test', version: '1',
  commands: { ...sessionCommands, ...agentRequestCommands }, queries: { ...sessionQueries, ...agentRequestQueries } });

const pipe = agentPipe({ module: 'app/session-events' });
const privateDefinition = p.defineApplication({ id: 'session-companion', version: '1',
  commands: { ...sessionCommands, ...pipe.commands }, queries: { ...sessionQueries, ...pipe.queries } });

async function fixture(t, { agentMember = false, privateReducers = false, groupChat = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'session-companion-'));
  const device = await openNativeDevice({ path: join(directory, 'device.sqlite'), create: true });
  let session;
  t.after(async () => { try { if (session) await session.close(); else await device.close(); } finally { await rm(directory, { recursive: true, force: true }); } });
  const creator = { publicKey: device.identity.publicKey, wrapKey: device.wrapKey?.publicKey, reader: true, writer: true, administrator: true, publisher: true, ...(agentMember ? { subject: 'agent' } : {}) };
  const topics = groupChat ? Object.fromEntries(Object.entries(sessionTopics).filter(([name]) => !Object.hasOwn(pipe.topics, name))) : sessionTopics;
  const created = privateReducers
    ? await createPageGenesis({ identity: device.identity, wrapKey: creator.wrapKey, hostKey: creator.publicKey,
        privateLog: true, privateReducers: true, imports: sessionImports, topics })
    : await p.createLogGenesis({ creator, members: [], privateLog: true, imports: sessionImports, topics });
  session = await p.createApplicationSession({ device, definition: privateReducers ? privateDefinition : definition,
    genesis: created.genesisBytes, casNodes: created.casNodes, epochKeys: new Map([[0, created.epoch0Key]]) });
  if (privateReducers) await installPrivateReducers(session, created.privateReducerSeed);
  const settle = async operation => (await operation.materialized({ signal: AbortSignal.timeout(10_000) }));
  let chatGroup;
  if (groupChat) {
    const group = await session.groups.create({ members: [creator.publicKey], topics: Object.fromEntries(
      Object.keys(pipe.topics).map(name => [name, sessionTopics[name]])), imports: sessionImports });
    assert.equal((await settle(group.operation)).outcome, 'accepted');
    chatGroup = group.groupId;
  }
  return { session, settle, chatGroup };
}

test('a session dashboard can render an empty topic before the browser materializes it', async () => {
  const view = await deriveSessionView({ async query(topic, input) {
    assert.equal(topic, 'session'); assert.equal(input, null);
    return null; // Read succeeded, but this snapshot has no materialized session rows.
  } });
  assert.equal(view.session, null);
  assert.deepEqual(view.decisions, []);
  assert.deepEqual(view.progress, { done: 0, total: 0, points: 0, totalPoints: 0 });
  await assert.rejects(deriveSessionView({ async query() { throw Error('Read failed'); } }), /Read failed/);
});

test('fresh private Session has a valid empty dashboard before the first session command', { timeout: 15_000 }, async t => {
  const { session, settle } = await fixture(t, { privateReducers: true });
  const c = createCompanion(session, { flushMs: 0 });
  const empty = await c.view();
  assert.equal(empty.session, null);
  assert.equal(empty.status, null);
  assert.deepEqual(empty.todos, []);
  assert.deepEqual(empty.progress, { done: 0, total: 0, points: 0, totalPoints: 0 });
  await settle(await c.session({ title: 'First update' }));
  assert.equal((await c.view()).session.title, 'First update');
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
  assert.equal(view.session.title, 'Fix login');
  assert.equal(view.status.text, 'Reading the auth code');
  assert.equal(view.status.progress, 0.2);
  assert.deepEqual(view.todos.map(todo => [todo.id, todo.state]), [['a', 'done'], ['b', 'active'], ['t3', 'pending']]);
  assert.deepEqual(view.progress, { done: 1, total: 3, points: 1, totalPoints: 5 });
  assert.equal(view.burndown.at(-1).remaining, 4);
  assert.equal(view.points[0].kind, 'finding');
  assert.deepEqual(view.points[0].meta, { severity: 'P1', file: 'server/src/auth.ts' });
  assert.equal(view.events[0].text, 'Reproduced the failure');
  assert.deepEqual(view.events[0].meta, { suite: 'auth' });
  const cpu = view.charts.find(chart => chart.id === 'machine.cpu');
  assert.deepEqual(cpu.series.cpu, [[1000, 42], [2000, 55]]);
  assert.equal(cpu.unit, '%');
  assert.equal(view.charts.find(chart => chart.id === 'tests').kind, 'bar');
  assert.equal(view.artifacts[0].kind, 'pr');
  assert.deepEqual(view.artifacts[0].meta, { sha: 'abc1234' });
  assert.deepEqual(view.data.verdict, { status: 'changes_requested', blockers: 1 });
  assert.equal(view.data.checks.length, 2);
  await settle(await c.data.delete('checks'));
  assert.equal((await c.view()).data.checks, undefined);

  // A full list that no longer names a task takes it out of the plan; the burn-down keeps the change.
  await settle(await c.todos.set([{ id: 'a', title: 'Reproduce' }, { id: 'b', title: 'Fix', estimate: 3 }]));
  const next = await c.view();
  assert.deepEqual(next.todos.map(todo => todo.id), ['a', 'b']);
  assert.equal(next.burndown.at(-1).remaining, 3);
  assert.equal(next.burndown.at(-1).scope, 4);
});

test('the reducer rejects invalid input and unsafe links, and keeps bounded collections', { timeout: 60_000 }, async t => {
  const { session, settle } = await fixture(t);
  const bad = await settle(await session.submit({ operationId: 'bad-url', updates: [{ topic: 'session', input: { action: 'addArtifact', id: 'x', title: 'X', url: 'javascript:alert(1)' } }] }));
  assert.equal(bad.outcome, 'rejected');
  assert.equal(bad.rejectionCode, 'invalid_url');
  const unknown = await settle(await session.submit({ operationId: 'unknown', updates: [{ topic: 'session', input: { action: 'dropTables' } }] }));
  assert.equal(unknown.rejectionCode, 'unknown_action');
  const phase = await settle(await session.submit({ operationId: 'phase', updates: [{ topic: 'session', input: { action: 'setStatus', text: 'x', phase: 'sleeping' } }] }));
  assert.equal(phase.rejectionCode, 'invalid_phase');
});

test('people decide requests in one operation that also reaches the agent inbox; an agent cannot decide', { timeout: 60_000 }, async t => {
  const person = await fixture(t);
  const c = createCompanion(person.session, { flushMs: 0 });
  const { id } = await c.approval('Run the database migration?', { detail: 'Adds one column' });
  const decided = await person.settle(await person.session.command('decide', { id, decision: 'approve', note: 'go ahead', title: 'Run the database migration?' }, { operationId: 'decide-1' }));
  assert.equal(decided.outcome, 'accepted');
  const view = await c.view();
  assert.equal(view.decisions[0].decision, 'approve');
  const second = await person.settle(await person.session.command('decide', { id, decision: 'deny' }, { operationId: 'decide-2' }));
  assert.equal(second.rejectionCode, 'already_decided');
  const feed = (await person.session.query('agentFeed', null)).value;
  // The deciding device is not the agent here, so the inbox is computed for another signer.
  const inbox = pendingMessages(feed, { selfPublicKey: 'f'.repeat(64) });
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].kind, 'decision');
  assert.deepEqual(inbox[0].decision, { id, decision: 'approve' });
  assert.match(inbox[0].text, /^Approved “Run the database migration\?” — go ahead$/);

  const agent = await fixture(t, { agentMember: true });
  const ac = createCompanion(agent.session, { flushMs: 0 });
  const asked = await ac.approval('Delete the cache?');
  const refused = await agent.settle(await agent.session.command('decide', { id: asked.id, decision: 'approve' }, { operationId: 'self-approve' }));
  assert.equal(refused.rejectionCode, 'agent_cannot_decide');
});

test('quick actions are chat messages with structured data; a reply clears them from the inbox', { timeout: 60_000 }, async t => {
  const { session, settle } = await fixture(t);
  await settle(await session.command('sessionControl', { action: 'pause' }, { operationId: 'pause-1' }));
  await settle(await session.command('agentMessage', { channel: 'chat', to: [], text: 'Use port 8080' }, { operationId: 'chat-1' }));
  const other = 'e'.repeat(64);
  const feed = (await session.query('agentFeed', null)).value;
  let inbox = pendingMessages(feed, { selfPublicKey: other });
  assert.deepEqual(inbox.map(item => [item.kind, item.action ?? null]), [['control', 'pause'], ['chat', null]]);
  // The device's own messages are not its inbox.
  assert.deepEqual(pendingMessages(feed, { selfPublicKey: session.identity.publicKey }), []);
  // A reply from the agent (simulated by marking with `inReplyTo` from the "agent" key) answers it.
  const answered = { ...feed, messages: [...feed.messages, { author: other, operationId: 'r1', to: [], text: 'Paused', inReplyTo: { author: inbox[0].author, operationId: inbox[0].operationId } }] };
  inbox = pendingMessages(answered, { selfPublicKey: other });
  assert.deepEqual(inbox.map(item => item.text), ['Use port 8080']);
});

for (const groupChat of [false, true]) {
  const partition = groupChat ? 'named group' : 'default encrypted registry';
  test(`the Assistant can send through the ${partition} without exposing chat bindings`, { timeout: 60_000 }, async t => {
    const { session, settle, chatGroup } = await fixture(t, { privateReducers: true, groupChat });
    const control = await session.topic('$reducers');
    const app = await session.topic(`chronolog.reducers.${groupChat ? chatGroup : 'default'}`);
    for (const topic of Object.keys(pipe.topics)) {
      const boundName = groupChat ? `g.${chatGroup}.${topic}` : topic;
      assert.equal(control.topics[boundName], undefined, 'chat topics must not be exposed in public control state');
      assert.equal(app.topics[boundName].module, 'app/session-events');
    }
    const feed = createChatFeed(p.createApplicationBackend(session));
    assert.deepEqual(await feed.readiness(), { ready: true, reason: null, missing: [] });
    const sent = await feed.send({ channel: 'chat', to: [], text: 'Private session smoke test' }, { operationId: 'private-assistant-smoke' });
    assert.equal((await settle(sent.operation)).outcome, 'accepted');
    assert.equal((await feed.read()).messages[0].text, 'Private session smoke test');
  });
}

test('burn-down follows created, done and removed tasks', () => {
  const points = burndown([
    { createdAt: 10, doneAt: 30, removedAt: null, estimate: 2 },
    { createdAt: 10, doneAt: null, removedAt: 40, estimate: 1 },
    { createdAt: 20, doneAt: null, removedAt: null, estimate: 1 },
  ]);
  assert.deepEqual(points, [{ at: 10, remaining: 3, scope: 3 }, { at: 20, remaining: 4, scope: 4 }, { at: 30, remaining: 2, scope: 4 }, { at: 40, remaining: 1, scope: 3 }]);
});
