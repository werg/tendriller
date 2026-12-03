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
import { parseAddressing, shouldAgentRespond, verifiedAgentHandle } from '../../docs/tutorial/shared/helpers/agent-requests.mjs';
import { createProjectHub, hubAgentAliases, projectHubCommands, projectHubImports, projectHubQueries, projectHubTopics, resolveHubIdentity, shapeHubView } from '../../docs/tutorial/shared/helpers/project-hub.mjs';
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

test('signed hub snapshots intern complete identities and preserve paginated agent attribution', { timeout: 60_000 }, async t => {
  const { session, settle } = await fixture(t, { agentMember: true });
  const hub = createProjectHub(session), publicKey = session.identity.publicKey;
  assert.equal(publicKey.length, 3904);
  await settle(await hub.project({ name: 'Compact identities' }));
  for (let i = 0; i < 4; i++) await settle(await hub.sessions.upsert(`session-${i}`, {
    handle: `worker-${i}`, state: i < 2 ? 'active' : 'ended', title: `Work ${i}`,
  }));
  for (let i = 0; i < 12; i++) await settle(await hub.event(`Event ${i}`));
  await settle((await hub.decisions.approval('Review complete?')).op);
  await settle((await hub.actions.request('scan_worktrees')).op);

  const snapshot = JSON.parse(JSON.stringify(await hub.view()));
  assert.deepEqual(snapshot.identities, [publicKey]);
  assert.equal(JSON.stringify(snapshot).split(publicKey).length - 1, 1, 'full key occurs once on the serialized boundary');
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 15_000, 'repeated identity rows remain compact');
  assert.equal(resolveHubIdentity(snapshot, snapshot.project.authorRef), publicKey);
  assert.ok(snapshot.events.every(row => resolveHubIdentity(snapshot, row.authorRef) === publicKey));
  assert.ok(snapshot.events.every(row => row.authorFingerprint === createHash('sha256').update(publicKey).digest('hex')));
  assert.equal(resolveHubIdentity(snapshot, snapshot.decisions[0].requestedByRef), publicKey);
  assert.equal(resolveHubIdentity(snapshot, snapshot.hostActions[0].requestedByRef), publicKey);
  assert.equal(snapshot.decisions[0].decidedByRef, null);
  assert.equal(hubAgentAliases(snapshot).length, 4);
  assert.ok(hubAgentAliases(snapshot).every(row => row.publicKey === publicKey));
  assert.equal(verifiedAgentHandle({ author: publicKey, fromHandle: 'worker-0' }, [], hubAgentAliases(snapshot)), 'worker-0');

  const history = JSON.parse(JSON.stringify(await hub.history({ limit: 1 })));
  assert.equal(history.total, 2);
  assert.equal(history.hasMore, true);
  assert.equal(resolveHubIdentity(history, history.sessions[0].publicKeyRef), publicKey, 'page dictionary retains exact authenticated session author');
  const read = await session.readView();
  try {
    const raw = await read.query('hub', null);
    assert.deepEqual(raw.identities, [publicKey]);
    assert.equal(JSON.stringify(raw).split(publicKey).length - 1, 1, 'reducer bridge is already compact');
    assert.ok(raw.events.every(row => row[9] === 0));
  } finally { read.release(); }
});

test('snapshot references distinguish full-key tails and reject missing or malformed identity references', () => {
  const first = 'a'.repeat(3904), second = `${'a'.repeat(3902)}bb`;
  const row = (id, authorRef) => [id, 1, 'info', id, null, null, null, null, null, authorRef,
    createHash('sha256').update(authorRef === 1 ? second : first).digest('hex')];
  const view = JSON.parse(JSON.stringify(shapeHubView({ identities: [first, second], events: [row('first', 0), row('second', 1)] })));
  assert.equal(resolveHubIdentity(view, view.events[0].authorRef), first);
  assert.equal(resolveHubIdentity(view, view.events[1].authorRef), second);
  assert.notEqual(resolveHubIdentity(view, 0), resolveHubIdentity(view, 1));
  assert.notEqual(view.events[0].authorFingerprint, view.events[1].authorFingerprint);
  assert.equal(resolveHubIdentity(view, null), null);
  assert.equal(resolveHubIdentity(view, undefined), null);
  for (const ref of [-1, 2, 0.5, '0', first]) assert.throws(() => resolveHubIdentity(view, ref), /hub_identity_reference_invalid/);
  assert.throws(() => shapeHubView({ identities: [first], events: [row('unbound', 1)] }), /hub_identity_reference_invalid/);
  assert.throws(() => shapeHubView({ identities: [first.slice(0, 64)], events: [row('truncated', 0)] }), /hub_identity_invalid/);
  assert.throws(() => shapeHubView({ identities: [first, first] }), /hub_identity_invalid/);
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
