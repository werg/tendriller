import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WORKTREES_SYNC_MAX_CHARS, capWorktreesForSync, findHubConfig, hubCommand, listGitWorktrees, machineTopologyDigest, scanRepoWorktrees, worktreeIdFor, worktreesDigest } from '../lib/hub.mjs';
import { localHubRunner, reserveHostAction, resolveHubCheckout } from '../lib/hub-launch.mjs';
import { harnessHook, readSessionRecord, writeSessionRecord } from '../lib/companion.mjs';
import { acquireLease, sweepLeases } from '../lib/session-leases.mjs';
import { ownedTempDir, tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

test('scanRepoWorktrees detects primary checkout, owned worktrees, and dirty orphaned worktrees', async t => {
  const base = ownedTempDir('tendril-hub-wt-');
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
  /** @type {import('../lib/workspace.mjs').Workspace} */
  const workspace = fake({ async page(ref) {
    assert.equal(ref, 'abcdef234567', 'the stable page ID survives different local aliases');
    return { id: ref, slug: 'local-alias', page_url: 'https://test.localhost/hub/' };
  } });
  const reopened = await hubCommand(workspace, ['init'], { repo: wtOwned, 'no-auto-agent': true });
  assert.equal(reopened.resumed, true);
  assert.equal(reopened.slug, 'local-alias');
  await assert.rejects(hubCommand(fake({ async page() { throw Object.assign(Error('unknown'), { code: 'page_unknown' }); } }),
    ['init'], { repo: wtOwned, 'no-auto-agent': true }), { code: 'hub_page_unregistered', message: /tendril page grant original-alias abcdef234567/ });
});

test('one local runner identity and one launch reservation survive concurrent opens', async t => {
  const directory = tempDir(t, 'tendril-hub-runner-');
  const runners = await Promise.all(Array.from({ length: 5 }, () => localHubRunner('a'.repeat(3904), directory)));
  assert.equal(new Set(runners.map(runner => runner.id)).size, 1);
  const claimed = await Promise.all(runners.map(runner => reserveHostAction(runner, 'page', 'action')));
  assert.equal(claimed.filter(Boolean).length, 1);
  assert.equal(await reserveHostAction(await localHubRunner('a'.repeat(3904), directory), 'page', 'action'), false);
  assert.equal(await reserveHostAction(runners[0], 'another-page', 'action'), true);
});

test('findHubConfig discovers .tendriller/hub.json upward', async t => {
  const base = tempDir(t, 'tendril-hub-cfg-');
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

  /** @type {import('../lib/hub.mjs').MachineMetrics} */
  const m1 = fake({ id: 'box-1', hostname: 'box-1', os: 'linux 6.8', arch: 'x64', memTotalMb: 32768, cpuPct: 12.1, memUsedMb: 8000, harnesses: ['codex', 'claude-code'], processes: [{ pid: 1 }] });
  const m2 = { ...m1, cpuPct: 87.9, memUsedMb: 24000, harnesses: ['claude-code', 'codex'], processes: /** @type {typeof m1.processes} */ (fake([{ pid: 2 }])) };
  assert.equal(machineTopologyDigest(m1, true), machineTopologyDigest(m2, true), 'CPU/RAM/process jitter keeps topology digest identical');
  assert.notEqual(machineTopologyDigest(m1, true), machineTopologyDigest({ ...m1, harnesses: ['codex'] }, true), 'harness change triggers durable update');
});

test('session-end hook cleans up hub-only sessions (marks ended and releases hub lease without a standalone page instance)', async t => {
  const root = ownedTempDir('tendril-hub-hook-');
  const secret = join(root, '.tendriller');
  await mkdir(secret, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  /** @type {import('../lib/workspace.mjs').Workspace} */
  const workspace = fake({
    root,
    paths: { secret },
    config: { agent: { handle: 'test-steward' } },
  });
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

test('hub connect writes git-excluded .tendriller/hub.local.json with highest precedence and auto-registers granted pages', async t => {
  const base = ownedTempDir('tendril-hub-connect-');
  const repo = join(base, 'myrepo');
  t.after(() => rm(base, { recursive: true, force: true }));

  await mkdir(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  await mkdir(join(repo, '.tendriller'), { recursive: true });
  await writeFile(join(repo, '.tendriller', 'hub.json'), JSON.stringify({ slug: 'team-hub', pageId: 'team11111111' }));

  const registered = [];
  /** @type {import('../lib/workspace.mjs').Workspace} */
  const workspace = fake({
    async page(ref) {
      const hit = registered.find(p => p.id === ref || p.slug === ref);
      if (hit) return hit;
      throw Object.assign(Error('unknown'), { code: 'page_unknown' });
    },
    async pages() { return registered; },
    async client() {
      return {
        pages: {
          async *all() {
            yield { id: 'priv22222222', slug: 'myrepo-hub', name: 'MyRepo Command Center', page_url: 'https://test.localhost/hub/' };
          },
        },
      };
    },
    async registerPage(slug, page) {
      const rec = { ...page, slug };
      registered.push(rec);
      return rec;
    },
  });

  const res = await hubCommand(workspace, ['connect'], { repo, 'no-auto-agent': true });
  assert.equal(res.connected, true);
  assert.equal(res.id, 'priv22222222');
  assert.equal(res.local, true);
  assert.ok(res.hubConfig.endsWith('.tendriller/hub.local.json'));

  const found = await findHubConfig(repo);
  assert.equal(found.config.pageId, 'priv22222222', 'hub.local.json takes precedence over shared hub.json');
  assert.equal(found.local, true);

  const exclude = await readFile(join(repo, '.git', 'info', 'exclude'), 'utf8');
  assert.match(exclude, /\.tendriller\/hub\.local\.json/, 'automatically added to .git/info/exclude');
});

test('Hub auto-discovery requires an exact project match and a Git-excluded pointer', async t => {
  const base = tempDir(t, 'tendril-hub-match-');
  const repo = join(base, 'api');
  await mkdir(repo);
  const related = { slug: 'payments-api-hub', name: 'Payments API Command Center', id: 'priv22222222' };
  /** @type {import('../lib/workspace.mjs').Workspace} */
  const workspace = fake({ async pages() { return [related]; }, async client() {
    return { pages: { async *all() { yield related; } } };
  } });
  const connect = () => hubCommand(workspace, ['connect'], { repo, 'no-auto-agent': true });
  await assert.rejects(connect, { code: 'hub_exclude_failed' });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  await assert.rejects(connect, { code: 'hub_connect_ambiguous' });
  await assert.rejects(readFile(join(repo, '.tendriller', 'hub.local.json')), { code: 'ENOENT' });
});

test('worktreeIdFor avoids 128-char prefix collisions with 104-char runner IDs', () => {
  const runnerId = `runner-${'a'.repeat(64)}-${'b'.repeat(32)}`;
  const id1 = worktreeIdFor('tendriller', runnerId, '/home/werg/tendriller');
  const id2 = worktreeIdFor('tendriller', runnerId, '/home/werg/tendriller-green');
  assert.notEqual(id1, id2, 'distinct paths sharing prefix must not collide');
  assert.ok(id1.length <= 128 && id2.length <= 128);
  assert.equal(id1, worktreeIdFor('tendriller', runnerId, '/home/werg/tendriller'), 'deterministic');
});

test('capWorktreesForSync keeps current worktree first and caps 60+ worktrees under the schema byte limit', () => {
  const runnerId = `runner-${'a'.repeat(64)}-${'b'.repeat(32)}`;
  const currentPath = '/home/werg/.cache/chronolog-release/wt-current-session';
  const worktrees = [
    ...Array.from({ length: 55 }, (_, i) => ({
      id: worktreeIdFor('chronolog', runnerId, `/home/werg/.cache/chronolog-release/clean-${String(i).padStart(2, '0')}`),
      path: `/home/werg/.cache/chronolog-release/clean-${String(i).padStart(2, '0')}`,
      branch: `feat/release-check-${String(i).padStart(2, '0')}`,
      headSha: `abc${String(i).padStart(4, '0')}99`,
      dirty: false,
      ahead: 0,
      behind: 0,
      orphaned: false,
    })),
    {
      id: worktreeIdFor('chronolog', runnerId, '/home/werg/.cache/chronolog-release/dirty-orphan'),
      path: '/home/werg/.cache/chronolog-release/dirty-orphan',
      branch: 'fix/orphan',
      headSha: 'def000111',
      dirty: true,
      ahead: 2,
      behind: 0,
      orphaned: true,
    },
    {
      id: worktreeIdFor('chronolog', runnerId, '/home/werg/.cache/chronolog-release/owned-peer'),
      path: '/home/werg/.cache/chronolog-release/owned-peer',
      branch: 'feat/peer-session',
      headSha: 'feed00222',
      dirty: false,
      ahead: 0,
      behind: 0,
      ownerSessionId: 'hub-peer01',
      ownerHandle: 'peer-agent',
      orphaned: false,
    },
    {
      id: worktreeIdFor('chronolog', runnerId, currentPath),
      path: currentPath,
      branch: 'feat/tendriller-followup',
      headSha: '04deb7c01234',
      dirty: true,
      ahead: 1,
      behind: 0,
      ownerSessionId: 'hub-self01',
      ownerHandle: 'self-agent',
      orphaned: false,
    },
  ];

  const capped = capWorktreesForSync(worktrees, { currentPath });
  const json = JSON.stringify(capped.worktrees);
  assert.equal(capped.truncated, true);
  assert.equal(capped.total, worktrees.length);
  assert.equal(capped.omitted, worktrees.length - capped.worktrees.length);
  assert.ok(capped.worktrees.length >= 3, 'keeps current, owned, and dirty worktrees');
  assert.ok(json.length <= WORKTREES_SYNC_MAX_CHARS, `serialized length ${json.length} exceeds ${WORKTREES_SYNC_MAX_CHARS}`);
  assert.ok(Buffer.byteLength(json, 'utf8') <= WORKTREES_SYNC_MAX_CHARS);
  assert.equal(capped.worktrees[0].path, currentPath, 'current worktree is always first');
  assert.equal(capped.worktrees[1].path, '/home/werg/.cache/chronolog-release/owned-peer', 'owned worktree prioritized before unowned');
  assert.equal(capped.worktrees[2].path, '/home/werg/.cache/chronolog-release/dirty-orphan', 'dirty/orphaned worktree prioritized before clean');
  assert.match(capped.worktrees[0].note ?? '', /\+\d+ additional worktrees? omitted \(showing \d+ of 58\)/u);

  const small = capWorktreesForSync(worktrees.slice(-3), { currentPath });
  assert.equal(small.truncated, false);
  assert.equal(small.omitted, 0);
  assert.equal(small.worktrees.length, 3);
  assert.equal(small.worktrees[0].path, currentPath);
  assert.equal(small.worktrees[0].note, undefined);
});
