// Project Command Center domain (`project-hub.mjs`), multi-agent selective addressing
// (`agent-requests.mjs`), and branch-safe intra-SPA router (`router.mjs`).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as p from '@chronolog/peer-session';
import { openNativeDevice } from '@chronolog/peer-session/native';
import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.mjs';
import { parseAddressing, shouldAgentRespond } from '../../docs/tutorial/shared/helpers/agent-requests.mjs';
import { createProjectHub, projectHubCommands, projectHubImports, projectHubQueries, projectHubTopics } from '../../docs/tutorial/shared/helpers/project-hub.mjs';
import { branchRouteUrl, formatRouteHash, parseRouteHash } from '../../docs/tutorial/shared/helpers/router.mjs';

const pipe = agentPipe({ module: 'app/hub-events' });
const definition = p.defineApplication({
  id: 'project-hub-test',
  version: '1',
  commands: { ...projectHubCommands, ...pipe.commands },
  queries: { ...projectHubQueries, ...pipe.queries },
});

async function fixture(t, { agentMember = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'project-hub-'));
  const device = await openNativeDevice({ path: join(directory, 'device.sqlite'), create: true });
  let session;
  t.after(async () => {
    try { if (session) await session.close(); else await device.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const creator = {
    publicKey: device.identity.publicKey,
    wrapKey: device.wrapKey?.publicKey,
    reader: true,
    writer: true,
    administrator: true,
    publisher: true,
    ...(agentMember ? { subject: 'agent' } : {}),
  };
  const created = await p.createLogGenesis({ creator, members: [], privateLog: true, imports: projectHubImports, topics: projectHubTopics });
  session = await p.createApplicationSession({ device, definition, genesis: created.genesisBytes, casNodes: created.casNodes, epochKeys: new Map([[0, created.epoch0Key]]) });
  const settle = async operation => operation.materialized({ signal: AbortSignal.timeout(10_000) });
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
  assert.equal(view.channels.some(c => c.id === 'session-auth'), true, 'non-main session channel auto-created');
  assert.equal(view.orphanedWorktrees.length, 1);
  assert.equal(view.orphanedWorktrees[0].branch, 'fix/old-experiment');
  assert.equal(view.goals[0].progress, 0.5);
  assert.equal(view.plans[0].slug, 'auth-rfc');
  assert.equal(view.plans[0].contentMd, null, 'hubView returns lightweight plan summary');
  const fullPlan = await hub.plans.get('auth-rfc');
  assert.match(fullPlan.contentMd, /Per-Page Agent Handles/);
  assert.equal(view.widgets[0].id, 'soak-latency');
  assert.equal(view.events[0].authorFingerprint, createHash('sha256').update(session.identity.publicKey).digest('hex'), 'activity summaries hash the complete authenticated ML-DSA identity');
  assert.equal(Object.hasOwn(view.events[0], 'author'), false, 'a display fingerprint is never presented as an authentication key');
  const audit = await hub.audit();
  assert.equal(audit.ftsCount, audit.ftsMapCount);

  // FTS5 search finds plans, sessions, goals, and worktrees cleanly.
  const search = await hub.search('Handle');
  assert.ok(search.hits.some(h => h.kind === 'plan' && h.id === 'auth-rfc'));
  assert.ok(search.hits.some(h => h.kind === 'session' && h.id === 's-auth'));

  // Humans can enqueue host actions (spawn_session / start_review); agents cannot enqueue arbitrary execution.
  const targetMachine = `runner-${'a'.repeat(64)}-${'1'.repeat(32)}`;
  const payload = { targetSession: 's-auth', harness: 'codex', handle: 'codex-review', channel: 'review-auth', repo: 'tendriller' };
  const action = await hub.actions.request('start_review', payload, { targetMachine });
  assert.equal((await settle(action.op)).outcome, 'accepted');
  assert.equal((await settle(await hub.actions.claim(action.id, targetMachine, 'claim-1'))).rejectionCode, 'action_runner_required');
  await settle(await hub.actions.update(action.id, 'cancelled'));
  assert.equal((await hub.view()).hostActions.find(item => item.id === action.id).status, 'cancelled');

  for (const [decision, status] of [['approve', 'queued'], ['deny', 'cancelled']]) {
    const proposed = await hub.actions.proposeReview('Review auth?', payload, { targetMachine });
    assert.equal((await settle(proposed.op)).outcome, 'accepted');
    assert.equal((await hub.view()).hostActions.find(item => item.id === proposed.id).status, 'awaiting_approval');
    const answered = await session.command('decide', { id: proposed.id, decision });
    assert.equal((await settle(answered)).outcome, 'accepted');
    assert.equal((await hub.view()).hostActions.find(item => item.id === proposed.id).status, status);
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
  const attemptedApproval = await agentFx.session.command('decide', { id: agentReview.id, decision: 'approve' });
  assert.equal((await agentFx.settle(attemptedApproval)).rejectionCode, 'agent_cannot_decide');
  assert.equal((await agentHub.view()).hostActions.find(item => item.id === agentReview.id).status, 'awaiting_approval');
});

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
  const msg = { author: humanKey, channel: 'chat', room: 'main', to: parsed.to, toHandles: parsed.toHandles, text: '@codex-review audit', hopCount: 0, expectReply: true };
  assert.equal(shouldAgentRespond(msg, { selfPublicKey: sharedKey, selfHandle: 'codex-review', roster }), true);
  assert.equal(shouldAgentRespond(msg, { selfPublicKey: sharedKey, selfHandle: 'claude-auth', roster }), false);
  assert.equal(shouldAgentRespond(msg, { selfPublicKey: remoteKey, selfHandle: 'gpu-trainer', roster }), false);

  // Agent-to-agent direct message on #agents between two sessions sharing the SAME machine key!
  const a2a = {
    author: sharedKey, fromHandle: 'claude-auth', channel: 'agents', room: 'agents',
    to: [sharedKey], toHandles: ['codex-review'], text: '@codex-review diff ready at sha abc1234',
    data: JSON.stringify({ sha: 'abc1234' }), hopCount: 1, expectReply: true,
  };
  assert.equal(shouldAgentRespond(a2a, { selfPublicKey: sharedKey, selfHandle: 'codex-review', roster }), true);
  assert.equal(shouldAgentRespond(a2a, { selfPublicKey: sharedKey, selfHandle: 'claude-auth', roster }), false);
  assert.equal(shouldAgentRespond(a2a, { selfPublicKey: remoteKey, selfHandle: 'gpu-trainer', roster }), false);

  // Unaddressed message on #agents wakes nobody.
  const chatter = { author: sharedKey, fromHandle: 'claude-auth', channel: 'agents', room: 'agents', to: [], toHandles: [], text: 'fyi finished lint', hopCount: 0, expectReply: true };
  assert.equal(shouldAgentRespond(chatter, { selfPublicKey: sharedKey, selfHandle: 'codex-review', roster }), false);
  assert.equal(shouldAgentRespond(chatter, { selfPublicKey: sharedKey, selfHandle: 'claude-auth', roster }), false);
});

test('branch-safe SPA router preserves confidential #~<branch>/... prefixes and never collides with #invite=', () => {
  assert.deepEqual(parseRouteHash('#/plans/auth-rfc?tab=diff'), {
    branch: null, path: '/plans/auth-rfc', segments: ['plans', 'auth-rfc'], query: { tab: 'diff' }, reserved: null,
  });
  assert.deepEqual(parseRouteHash('#~review-42/plans/auth-rfc?line=10'), {
    branch: 'review-42', path: '/plans/auth-rfc', segments: ['plans', 'auth-rfc'], query: { line: '10' }, reserved: null,
  });
  assert.equal(parseRouteHash('#invite=deadbeef').reserved, 'invite');
  assert.equal(formatRouteHash('/widgets/soak', { branch: 'review-42', query: { window: '1h' } }), '#~review-42/widgets/soak?window=1h');
  assert.equal(formatRouteHash('/worktrees'), '#/worktrees');
  assert.equal(branchRouteUrl('conv-auth', '/overview', { runtime: { identity: { base: 'https://tendriller.dev/t/abc/' } } }), 'https://tendriller.dev/t/abc/~conv-auth/#/overview');
  assert.equal(branchRouteUrl('secret-rev', '/plans/rfc', { runtime: { privateApp: { available: [{ branch: 'secret-rev' }] } } }), '#~secret-rev/plans/rfc');
});
