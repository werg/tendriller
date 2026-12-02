import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collectMachineMetrics, findHubConfig, hubCommand, listGitWorktrees, machineTopologyDigest, scanRepoWorktrees, worktreesDigest } from '../lib/hub.mjs';
import { localHubRunner, reserveHostAction, resolveHubCheckout } from '../lib/hub-launch.mjs';
import { harnessHook, readSessionRecord, writeSessionRecord } from '../lib/companion.mjs';
import { acquireLease, sweepLeases } from '../lib/session-leases.mjs';

test('scanRepoWorktrees detects primary checkout, owned worktrees, and dirty orphaned worktrees', async t => {
  const base = await mkdtemp(join(tmpdir(), 'tendril-hub-wt-'));
  const repo = join(base, 'repo');
  const wtOwned = join(base, 'wt-owned');
  const wtOrphan = join(base, 'wt-orphan');
  t.after(() => rm(base, { recursive: true, force: true }));

  await mkdir(repo, { recursive: true });
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.test']);
  git(repo, ['config', 'user.name', 'Test']);
  await writeFile(join(repo, 'README.md'), '# hello\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);

  git(repo, ['worktree', 'add', '-b', 'feat/owned', wtOwned]);
  git(repo, ['worktree', 'add', '-b', 'fix/orphan', wtOrphan]);
  await writeFile(join(wtOrphan, 'dirty.txt'), 'uncommitted change\n');

  const scanned = scanRepoWorktrees(repo, {
    activeSessions: [{ id: 's1', handle: 'claude-auth', worktreePath: wtOwned, gitBranch: 'feat/owned' }],
  });
  assert.equal(scanned.length, 3);
  const ownedEntry = scanned.find(w => w.branch === 'feat/owned');
  const orphanEntry = scanned.find(w => w.branch === 'fix/orphan');
  const mainEntry = scanned.find(w => w.branch === 'main');
  assert.equal(ownedEntry.ownerHandle, 'claude-auth');
  assert.equal(ownedEntry.orphaned, false);
  assert.equal(orphanEntry.dirty, true);
  assert.equal(orphanEntry.orphaned, true);
  assert.equal(mainEntry.orphaned, false);

  const repos = new Map([['repo', repo]]);
  assert.deepEqual(await resolveHubCheckout({ repo: 'repo', branch: 'feat/owned' }, repos, listGitWorktrees), { cwd: wtOwned, branch: 'feat/owned' });
  assert.deepEqual(await resolveHubCheckout({ repo: 'repo', branch: wtOrphan }, repos, listGitWorktrees), { cwd: wtOrphan, branch: 'fix/orphan' });
  await assert.rejects(resolveHubCheckout({ repo: 'repo', branch: 'missing' }, repos, listGitWorktrees), { code: 'worktree_unavailable' });
  await assert.rejects(resolveHubCheckout({ repo: 'unknown', branch: 'main' }, repos, listGitWorktrees), { code: 'repo_not_configured' });

  await mkdir(join(repo, '.tendriller'));
  await writeFile(join(repo, '.tendriller', 'hub.json'), JSON.stringify({ slug: 'original-alias', pageId: 'abcdef234567', repos: [{ id: 'repo', path: '.' }] }));
  assert.equal((await findHubConfig(wtOwned)).root, repo);
  const workspace = { async page(ref) {
    assert.equal(ref, 'abcdef234567', 'the stable page ID survives different local aliases');
    return { id: ref, slug: 'local-alias', page_url: 'https://test.localhost/hub/' };
  } };
  const reopened = await hubCommand(workspace, ['init'], { repo: wtOwned, 'no-auto-agent': true });
  assert.equal(reopened.resumed, true);
  assert.equal(reopened.slug, 'local-alias');
  await assert.rejects(hubCommand({ async page() { throw Object.assign(Error('unknown'), { code: 'page_unknown' }); } },
    ['init'], { repo: wtOwned, 'no-auto-agent': true }), { code: 'hub_page_unregistered', message: /tendril page grant original-alias abcdef234567/ });
});

test('one local runner identity and one launch reservation survive concurrent opens', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tendril-hub-runner-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runners = await Promise.all(Array.from({ length: 5 }, () => localHubRunner('a'.repeat(64), directory)));
  assert.equal(new Set(runners.map(runner => runner.id)).size, 1);
  const claimed = await Promise.all(runners.map(runner => reserveHostAction(runner, 'page', 'action')));
  assert.equal(claimed.filter(Boolean).length, 1);
  assert.equal(await reserveHostAction(await localHubRunner('a'.repeat(64), directory), 'page', 'action'), false);
  assert.equal(await reserveHostAction(runners[0], 'another-page', 'action'), true);
});

test('collectMachineMetrics returns bounded host telemetry and findHubConfig discovers .tendriller/hub.json upward', async t => {
  const m = collectMachineMetrics();
  assert.ok(m.id.length > 0);
  assert.ok(m.hostname.length > 0);
  assert.ok(m.memTotalMb > 0);
  assert.ok(Array.isArray(m.harnesses));
  assert.ok(Array.isArray(m.processes));

  const base = await mkdtemp(join(tmpdir(), 'tendril-hub-cfg-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(base, '.tendriller'), { recursive: true });
  await mkdir(join(base, 'packages', 'sub'), { recursive: true });
  await writeFile(join(base, '.tendriller', 'hub.json'), JSON.stringify({ slug: 'demo-hub', name: 'Demo' }));
  const found = await findHubConfig(join(base, 'packages', 'sub'));
  assert.equal(found.config.slug, 'demo-hub');
  assert.equal(found.root, base);
});

test('worktreesDigest and machineTopologyDigest gate unchanged runner ticks', () => {
  const a = [
    { path: '/repo/b', branch: 'feat/b', headSha: '222', dirty: true, ahead: 1, behind: 0, orphaned: true },
    { path: '/repo/a', branch: 'main', headSha: '111', dirty: false, ahead: 0, behind: 0, orphaned: false },
  ];
  const b = [a[1], { ...a[0] }];
  assert.equal(worktreesDigest(a), worktreesDigest(b), 'order-independent digest');
  assert.notEqual(worktreesDigest(a), worktreesDigest([a[1], { ...a[0], dirty: false }]), 'dirty flip changes digest');

  const m1 = { id: 'box-1', hostname: 'box-1', os: 'linux 6.8', arch: 'x64', memTotalMb: 32768, cpuPct: 12.1, memUsedMb: 8000, harnesses: ['codex', 'claude-code'], processes: [{ pid: 1 }] };
  const m2 = { ...m1, cpuPct: 87.9, memUsedMb: 24000, harnesses: ['claude-code', 'codex'], processes: [{ pid: 2 }] };
  assert.equal(machineTopologyDigest(m1, true), machineTopologyDigest(m2, true), 'CPU/RAM/process jitter keeps topology digest identical');
  assert.notEqual(machineTopologyDigest(m1, true), machineTopologyDigest({ ...m1, harnesses: ['codex'] }, true), 'harness change triggers durable update');
});

test('session-end hook cleans up hub-only sessions (marks ended and releases hub lease without a standalone page instance)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tendril-hub-hook-'));
  const secret = join(root, '.tendriller');
  await mkdir(secret, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const workspace = {
    root,
    paths: { secret },
    config: { agent: { handle: 'test-steward' } },
  };
  const sid = 'claude-sess-hub-only-42';
  await writeSessionRecord(workspace, sid, {
    id: sid,
    host: 'claude-code',
    delivered: [],
    hub: { slug: 'demo-hub', sessionId: sid, handle: 'claude-auth', channel: 'session-auth' },
  });
  await acquireLease(workspace, { sessionId: `hub:${sid}`, host: 'claude-code', slug: 'demo-hub' });
  assert.equal((await sweepLeases(workspace)).active.length, 1);

  await harnessHook(workspace, 'session-end', { harness: 'claude' }, { input: { session_id: sid, reason: 'exit' } });

  const afterRecord = await readSessionRecord(workspace, sid);
  assert.ok(afterRecord?.endedAt, 'hub-only session record marked endedAt on session-end');
  assert.equal((await sweepLeases(workspace)).active.length, 0, 'hub lease released cleanly on session-end');
});
