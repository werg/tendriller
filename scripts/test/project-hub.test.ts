// Project Command Center domain (`project-hub.ts`), multi-agent selective addressing
// (`agent-requests.ts`), and branch-safe intra-SPA router (`router.ts`).
import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import { defineApplication } from '@chronolog/peer-session';
import { askItems, parseAddressing, shouldAgentRespond, verifiedAgentHandle } from '../../docs/tutorial/shared/helpers/agent-requests.ts';
import type { AgentMessage } from '../../docs/tutorial/shared/helpers/agent-requests.ts';
import {
  createProjectHub,
  hubAgentAliases,
  projectHubCommands,
  projectHubImports,
  projectHubQueries,
  projectHubTopics,
  resolveHubIdentity,
  shapeHubView,
} from '../../docs/tutorial/shared/helpers/project-hub.ts';
import { conversationTopic, readFeedEvents } from '../../docs/tutorial/shared/helpers/agent-consumer.ts';
import { sessionCommands, sessionImports, sessionQueries, sessionTopics } from '../../docs/tutorial/shared/helpers/session-companion.ts';
import { bindLogTopics, logBindings } from '../../session/log-bindings.ts';
import { pageClient, pageLogHost } from './page-log-fixture.ts';

type HubViewSnapshot = ReturnType<typeof shapeHubView>;

const definition = defineApplication({
  id: 'project-hub-test',
  version: '1',
  commands: projectHubCommands,
  queries: projectHubQueries,
});

/** A Hub page log, opened by its owner or (`agentMember`) created by an agent account. */
async function fixture(t: TestContext, { agentMember = false }: { agentMember?: boolean } = {}) {
  const host = pageLogHost();
  t.after(() => host.close());
  const page = await host.open({ account: agentMember ? 'agent:hub' : undefined, imports: projectHubImports, topics: projectHubTopics, definition });
  const session = pageClient(page, definition);
  const settle = async (operation: unknown): Promise<{ outcome: string; rejectionCode?: string }> =>
    (operation as { materialized(opts?: { signal?: AbortSignal }): Promise<{ outcome: string; rejectionCode?: string }> }).materialized({ signal: AbortSignal.timeout(10_000) });
  return { session, settle };
}

test('project-hub stores repos, machines, sessions, worktrees (with orphan detection), goals, plans, widgets, host actions and FTS5 search', { timeout: 60_000 }, async t => {
  const { session, settle } = await fixture(t);
  const hub = createProjectHub(session);

  await settle(await hub.project({ name: 'Tendriller Stack', description: 'Multi-repo coding command center', primaryRepo: 'tendriller', defaultHarness: 'codex' }));
  await settle(await hub.repos.upsert('tendriller', { name: 'tendriller', path: '/home/werg/tendriller', role: 'primary', defaultBranch: 'main' }));
  await settle(await hub.repos.upsert('chronolog', { name: 'chronolog', path: '/home/werg/chronolog', role: 'linked', defaultBranch: 'main' }));
  await settle(await hub.machines.report('devbox-1', {
    hostname: 'devbox-1', os: 'linux', arch: 'x64', cpuPct: 31.4, memUsedMb: 12400, memTotalMb: 32768, diskPct: 48,
    loadAvg: '1.42 1.18 0.95', harnesses: ['claude-code', 'codex', 'antigravity'],
    processes: [{ pid: 4120, name: 'vitest', cpu: 22.1, memMb: 640 }], runnerOnline: true,
  }));
  await settle(await hub.sessions.upsert('s-auth', {
    handle: 'claude-auth', harness: 'claude-code', machineId: 'devbox-1', repoId: 'tendriller',
    worktreePath: '/home/werg/tendriller-wt/auth', gitBranch: 'feat/auth-handles', uiBranch: 'conv-auth',
    channel: 'session-auth', title: 'Per-page agent handles', goal: 'Enforce distinct handles across server & CLI',
    phase: 'working', statusText: 'Running server public tests', progress: 0.7, state: 'active',
  }));
  await settle(await hub.worktrees.sync('tendriller', [
    { path: '/home/werg/tendriller-wt/auth', branch: 'feat/auth-handles', headSha: 'abc1234', dirty: false, ahead: 2, ownerSessionId: 's-auth', ownerHandle: 'claude-auth' },
    { path: '/home/werg/tendriller-wt/stale-fix', branch: 'fix/old-experiment', headSha: 'def5678', dirty: true, ahead: 1 },
  ], { machineId: 'devbox-1', prune: true }));
  await settle(await hub.goals.upsert('g-hub', { title: 'Ship Project Command Center', status: 'active', targetDate: '2026-12-10' }));
  await settle(await hub.goals.milestone('m-1', 'g-hub', { title: 'Refactor multi-agent chat & identity', done: true, ownerHandle: 'claude-auth' }));
  await settle(await hub.goals.milestone('m-2', 'g-hub', { title: 'Ship visual dashboard', done: false }));
  await settle(await hub.plans.publish('auth-rfc', {
    title: 'Per-Page Agent Handle RFC', repoId: 'tendriller', filePath: 'docs/plans/auth-rfc.md',
    contentMd: '# Per-Page Agent Handles\n\n- [x] Reject generic handles\n- [ ] Roll out to standing workspaces', status: 'approved', authorHandle: 'claude-auth', sessionId: 's-auth',
  }));
  await settle(await hub.widgets.publish('soak-latency', {
    title: 'Sync latency p95', kind: 'chart', sessionId: 's-auth', channel: 'session-auth',
    spec: { kind: 'line', unit: 'ms', series: [{ name: 'p95', points: [[1, 42], [2, 38], [3, 31]] }] },
  }));
  await settle(await hub.event('Synced 2 worktrees (1 orphaned)', { kind: 'info', repoId: 'tendriller', handle: 'claude-auth' }));

  const view = await hub.view();
  assert.equal(view.project.name, 'Tendriller Stack');
  assert.equal(view.repos.length, 2);
  assert.equal(view.machines[0].hostname, 'devbox-1');
  assert.equal(view.activeSessions.length, 1);
  assert.equal(view.activeSessions[0].uiBranch, 'conv-auth');
  assert.equal(view.channels.some((c: { id: string }) => c.id === 'session-auth'), true, 'non-main session channel auto-created');
  assert.equal(view.orphanedWorktrees.length, 1);
  assert.equal(view.orphanedWorktrees[0].branch, 'fix/old-experiment');
  assert.equal(view.goals[0].progress, 0.5);
  assert.equal(view.plans[0].slug, 'auth-rfc');
  assert.equal(view.plans[0].contentMd, null, 'hubView returns lightweight plan summary');
  const fullPlan = await hub.plans.get('auth-rfc');
  assert.ok(fullPlan);
  assert.match(fullPlan.contentMd, /Per-Page Agent Handles/);
  assert.equal(view.widgets[0].id, 'soak-latency');
  assert.equal(view.events[0].authorFingerprint, createHash('sha256').update(session.id).digest('hex'), 'activity summaries hash the complete authenticated ML-DSA identity');
  assert.equal(Object.hasOwn(view.events[0], 'author'), false, 'a display fingerprint is never presented as an authentication key');
  const audit = await hub.audit() as { ftsCount: number; ftsMapCount: number };
  assert.equal(audit.ftsCount, audit.ftsMapCount);

  // FTS5 search finds plans, sessions, goals, and worktrees cleanly.
  const search = await hub.search('Handle') as { hits: { kind: string; id: string }[] };
  assert.ok(search.hits.some(h => h.kind === 'plan' && h.id === 'auth-rfc'));
  assert.ok(search.hits.some(h => h.kind === 'session' && h.id === 's-auth'));

  // Humans can enqueue host actions (spawn_session / start_review); agents cannot enqueue arbitrary execution.
  const targetMachine = `runner-${'a'.repeat(64)}-${'1'.repeat(32)}`;
  const payload = { targetSession: 's-auth', harness: 'codex', handle: 'codex-review', channel: 'review-auth', repo: 'tendriller' };
  const action = await hub.actions.request('start_review', payload, { targetMachine });
  assert.equal((await settle(action.op)).outcome, 'accepted');
  assert.equal((await settle(await hub.actions.claim(action.id, targetMachine, 'claim-1'))).rejectionCode, 'action_runner_required');
  await settle(await hub.actions.update(action.id, 'cancelled'));
  assert.equal((await hub.view()).hostActions.find(item => item.id === action.id)?.status, 'cancelled');

  for (const [decision, status] of [['approve', 'queued'], ['deny', 'cancelled']] as const) {
    const proposed = await hub.actions.proposeReview('Review auth?', payload, { targetMachine });
    assert.equal((await settle(proposed.op)).outcome, 'accepted');
    assert.equal((await hub.view()).hostActions.find(item => item.id === proposed.id)?.status, 'awaiting_approval');
    // The approval is an ask in the conversation: a person's answer queues or cancels the review
    const ask = askItems((await session.query('agentFeed', null)).value).find(item => item.id === proposed.id);
    assert.ok(ask);
    assert.equal(ask.kind, 'approval');
    const answered = await session.command('agentDecide', { ...ask.ref, decision });
    assert.equal((await settle(answered)).outcome, 'accepted');
    assert.equal((await hub.view()).hostActions.find(item => item.id === proposed.id)?.status, status);
  }

  // Agents are refused when trying to request spawn_session or decide approvals.
  const agentFx = await fixture(t, { agentMember: true });
  const agentHub = createProjectHub(agentFx.session);
  const blockedSpawn = await agentHub.actions.request('spawn_session', { harness: 'codex' });
  assert.equal((await agentFx.settle(blockedSpawn.op)).rejectionCode, 'human_required_for_host_action');
  // Non-destructive scan_worktrees IS allowed from an agent.
  const allowedScan = await agentHub.actions.request('scan_worktrees', { repoId: 'tendriller' });
  assert.equal((await agentFx.settle(allowedScan.op)).outcome, 'accepted');
  const agentReview = await agentHub.actions.proposeReview('Review auth?', payload, { targetMachine });
  assert.equal((await agentFx.settle(agentReview.op)).outcome, 'accepted');
  const agentAsk = askItems((await agentFx.session.query('agentFeed', null)).value).find(item => item.id === agentReview.id);
  assert.ok(agentAsk);
  const attemptedApproval = await agentFx.session.command('agentDecide', { ...agentAsk.ref, decision: 'approve' });
  assert.equal((await agentFx.settle(attemptedApproval)).rejectionCode, 'AGENT_CANNOT_DECIDE');
  assert.equal((await agentHub.view()).hostActions.find(item => item.id === agentReview.id)?.status, 'awaiting_approval');
});

test('signed hub snapshots intern complete identities and preserve paginated agent attribution', { timeout: 60_000 }, async t => {
  const { session, settle } = await fixture(t, { agentMember: true });
  const hub = createProjectHub(session);
  const publicKey = session.id;
  assert.equal(session.identity.publicKey.length, 3904);
  assert.equal(publicKey.length, 64);
  await settle(await hub.project({ name: 'Compact identities' }));
  for (let i = 0; i < 4; i++) {
    await settle(await hub.sessions.upsert(`session-${i}`, {
      handle: `worker-${i}`, state: i < 2 ? 'active' : 'ended', title: `Work ${i}`,
    }));
  }
  for (let i = 0; i < 12; i++) await settle(await hub.event(`Event ${i}`));
  await settle((await hub.decisions.approval('Review complete?')).op);
  await settle((await hub.actions.request('scan_worktrees')).op);

  /** The view as it crosses the serialized boundary. */
  const snapshot = JSON.parse(JSON.stringify(await hub.view())) as HubViewSnapshot;
  assert.deepEqual(snapshot.identities, [publicKey]);
  assert.equal(JSON.stringify(snapshot).split(publicKey).length - 1, 1, 'full key occurs once on the serialized boundary');
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 15_000, 'repeated identity rows remain compact');
  assert.equal(resolveHubIdentity(snapshot, snapshot.project.authorRef), publicKey);
  assert.ok(snapshot.events.every(row => resolveHubIdentity(snapshot, row.authorRef) === publicKey));
  assert.ok(snapshot.events.every(row => row.authorFingerprint === createHash('sha256').update(publicKey).digest('hex')));
  assert.equal(resolveHubIdentity(snapshot, snapshot.hostActions[0].requestedByRef), publicKey);
  assert.equal((snapshot as { decisions?: unknown }).decisions, undefined, 'asks live in the conversation, not the hub snapshot');
  const [asked] = askItems((await session.query('agentFeed', null)).value);
  assert.equal(asked.requestedBy, publicKey);
  assert.equal(asked.decidedBy, null);
  assert.equal(hubAgentAliases(snapshot).length, 4);
  assert.ok(hubAgentAliases(snapshot).every(row => row.publicKey === publicKey));
  assert.equal(verifiedAgentHandle({ author: publicKey, fromHandle: 'worker-0' }, [], hubAgentAliases(snapshot)), 'worker-0');

  const history = JSON.parse(JSON.stringify(await hub.history({ limit: 1 }))) as { total: number; hasMore: boolean; identities: string[]; sessions: { publicKeyRef: number }[] };
  assert.equal(history.total, 2);
  assert.equal(history.hasMore, true);
  assert.equal(resolveHubIdentity(history, history.sessions[0].publicKeyRef), publicKey, 'page dictionary retains exact authenticated session author');
  const read = await session.readView();
  try {
    const raw = await read.query('hub', null) as { identities: string[]; events: unknown[][] };
    assert.deepEqual(raw.identities, [publicKey]);
    assert.equal(JSON.stringify(raw).split(publicKey).length - 1, 1, 'reducer bridge is already compact');
    assert.ok(raw.events.every(row => row[9] === 0));
  } finally { read.release(); }
});

// A listener (`antigravity-bridge`, `request-worker`, …) finds the conversation's topic from the
// log's bindings and reads its retained feed. A hub and a session page keep it in their own topic.
for (const [name, app] of Object.entries({
  hub: { imports: projectHubImports, topics: projectHubTopics, commands: projectHubCommands, queries: projectHubQueries },
  session: { imports: sessionImports, topics: sessionTopics, commands: sessionCommands, queries: sessionQueries },
})) {
  test(`a listener reads the messages of a ${name} page, and the owner can bind its program again`, { timeout: 60_000 }, async t => {
    const host = pageLogHost();
    t.after(() => host.close());
    const appDef = defineApplication({ id: `listen-${name}`, version: '1', commands: app.commands, queries: app.queries });
    const page = await host.open({ imports: app.imports, topics: app.topics, definition: appDef });
    const session = pageClient(page, appDef);
    await (await session.command('agentMessage', { channel: 'chat', to: [], text: 'Is anyone there?' })).materialized({ signal: AbortSignal.timeout(10_000) });

    // As `tendril page sync-template` does through the running agent
    await bindLogTopics(page.app, { sources: app.imports, topics: app.topics });
    const topic = await conversationTopic({ extensions: { call: async () => logBindings(page.app) } });
    assert.equal(topic, Object.keys(app.topics)[0]);
    const view = await session.readView();
    try {
      const { events } = await readFeedEvents(view, topic);
      assert.deepEqual(events.filter(e => e.topic === 'agent/message').map(e => (e.payload as { text?: unknown }).text), ['Is anyone there?']);
    } finally { await view.release(); }
  });
}

test('multi-agent chat routes @handle selectively without waking siblings sharing a workspace key and supports agent-to-agent data', () => {
  const sharedKey = 'a'.repeat(3904);
  const remoteKey = 'b'.repeat(3904);
  const humanKey = 'c'.repeat(3904);
  const roster = {
    primary_agent_id: 's1',
    agents: [
      { id: 's1', handle: 'claude-auth', public_key: sharedKey, is_primary: true },
      { id: 's2', handle: 'codex-review', public_key: sharedKey, is_primary: false },
      { id: 's3', handle: 'gpu-trainer', public_key: remoteKey, is_primary: false },
    ],
  };

  // Human addresses @codex-review specifically: ONLY @codex-review wakes (NOT @claude-auth sharing the same key, NOT @gpu-trainer).
  const parsed = parseAddressing('@codex-review please audit [RFC](#/plans/auth-rfc)', roster);
  assert.deepEqual(parsed.toHandles, ['codex-review']);
  const msg: Partial<AgentMessage> = {
    author: humanKey, channel: 'chat', room: 'main', to: parsed.to, toHandles: parsed.toHandles, text: '@codex-review audit', hopCount: 0, expectReply: true,
  };
  assert.equal(shouldAgentRespond(msg, { selfPublicKey: sharedKey, selfHandle: 'codex-review', roster }), true);
  assert.equal(shouldAgentRespond(msg, { selfPublicKey: sharedKey, selfHandle: 'claude-auth', roster }), false);
  assert.equal(shouldAgentRespond(msg, { selfPublicKey: remoteKey, selfHandle: 'gpu-trainer', roster }), false);

  // Agent-to-agent direct message on #agents between two sessions sharing the SAME machine key!
  const a2a: Partial<AgentMessage> = {
    author: sharedKey, fromHandle: 'claude-auth', channel: 'agents', room: 'agents',
    to: [sharedKey], toHandles: ['codex-review'], text: '@codex-review diff ready at sha abc1234',
    data: JSON.stringify({ sha: 'abc1234' }), hopCount: 1, expectReply: true,
  };
  assert.equal(shouldAgentRespond(a2a, { selfPublicKey: sharedKey, selfHandle: 'codex-review', roster }), true);
  assert.equal(shouldAgentRespond(a2a, { selfPublicKey: sharedKey, selfHandle: 'claude-auth', roster }), false);
  assert.equal(shouldAgentRespond(a2a, { selfPublicKey: remoteKey, selfHandle: 'gpu-trainer', roster }), false);

  // Unaddressed message on #agents wakes nobody.
  const chatter: Partial<AgentMessage> = {
    author: sharedKey, fromHandle: 'claude-auth', channel: 'agents', room: 'agents', to: [], toHandles: [], text: 'fyi finished lint', hopCount: 0, expectReply: true,
  };
  assert.equal(shouldAgentRespond(chatter, { selfPublicKey: sharedKey, selfHandle: 'codex-review', roster }), false);
  assert.equal(shouldAgentRespond(chatter, { selfPublicKey: sharedKey, selfHandle: 'claude-auth', roster }), false);
});
