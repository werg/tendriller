import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdir, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runAgent } from '../lib/agent.ts';
import type { Workspace } from '../lib/workspace.ts';
import { listenLocalIpc } from '@tendriller/core/ipc';
import {
  acquireLease, agentStartedWithin, ensureAgentRunning, inheritedNodeFlags, isAgentSocketReachable, readDaemonState, releaseLease, resolveTendrilSpawn, spawnLockPath, sweepLeases, takeOverOnDemandAgent, touchLease, writeDaemonState,
} from '../lib/session-leases.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';

/** A workspace the test `t` removes when it ends. */
async function fakeWorkspace(t: TestContext): Promise<Workspace> {
  const root = tempDir(t, 'leases-');
  const secret = join(root, '.tendriller');
  const agent = join(secret, 'agent');
  const owner = join(agent, 'owner');
  return fake<Workspace>({
    root,
    config: { agent: { id: 'ag_test1234', handle: 'tester', bio: '' }, service: 'https://service.test' },
    paths: { root, secret, agent, owner, attach: join(agent, 'attach.json'), broadcasts: join(agent, 'broadcasts.json'), pages: join(secret, 'pages') },
    async client() {
      return {
        hub: { events: () => () => {}, broadcasts: () => () => {}, onStatus: () => () => true, connect() {}, close() {} },
        pages: { async *all() {} },
      };
    },
    async attachBinding() { return { id: 'local-terminal', token: 'tok' }; },
    async pages() { return []; },
  });
}

test('a missing daemon executable rejects startup and releases the spawn lock', async t => {
  const ws = await fakeWorkspace(t);
  await assert.rejects(ensureAgentRunning(ws, { cli: join(ws.root, 'missing-tendril'), waitMs: 200 }), { code: 'ENOENT' });
  await assert.rejects(stat(spawnLockPath(ws)), { code: 'ENOENT' });
});

test('an agent program that ends at once is reported then, not after the whole wait for a slow one', async t => {
  const ws = await fakeWorkspace(t), cli = join(ws.root, 'ends.mjs'), started = Date.now();
  await writeFile(cli, 'process.exit(1);\n');
  assert.equal((await ensureAgentRunning(ws, { cli, waitMs: 120_000 })).running, false);
  assert.ok(Date.now() - started < 60_000);
});

test('a running agent program is found where it listens: a socket moved off a long workspace path, or loopback TCP', async t => {
  // owner/owner.sock past 100 bytes: the agent program binds its socket in the runtime directory
  const ws = await fakeWorkspace(t);
  const deep = join(ws.root, 'w'.repeat(60), 'x'.repeat(40));
  Object.assign(ws, { root: deep }, { paths: { ...ws.paths, owner: join(deep, '.tendriller', 'agent', 'owner'), agent: join(deep, '.tendriller', 'agent') } });
  await mkdir(ws.paths.owner, { recursive: true, mode: 0o700 });
  for (const preferredTransport of ['auto', 'loopback-tcp'] as const) {
    assert.equal(await isAgentSocketReachable(ws), false, 'nothing listens yet');
    const ipc = await listenLocalIpc(ws.paths.owner, socket => socket.destroy(), { preferredTransport, fence: { held: true } });
    try {
      assert.equal(ipc.descriptor.transport, preferredTransport === 'auto' ? 'unix-socket' : 'loopback-tcp');
      if (preferredTransport === 'auto') assert.notEqual(ipc.descriptor.address, join(ws.paths.owner, 'owner.sock'));
      assert.equal(await isAgentSocketReachable(ws), true);
      // Found at once: no spawn, no wait for a socket that will never appear at owner/owner.sock
      const started = Date.now();
      const ensured = await ensureAgentRunning(ws, { cli: join(ws.root, 'missing-tendril'), waitMs: 5_000 });
      assert.equal(ensured.running, true);
      assert.equal(ensured.spawned, false);
      assert.ok(Date.now() - started < 2_000, `found in ${Date.now() - started} ms`);
    } finally { await ipc.close(); }
    assert.equal(await isAgentSocketReachable(ws), false, 'a closed endpoint is not reachable');
  }
});

test('sweepLeases evicts dead PIDs, prior-boot leases, and expired TTLs while keeping active leases', async t => {
  const ws = await fakeWorkspace(t);
  const now = 1_000_000;
  await acquireLease(ws, { sessionId: 'alive-1', host: 'claude-code', pid: 4242, bootId: 'boot-A', ttlMs: 60_000, now });
  await acquireLease(ws, { sessionId: 'dead-pid', host: 'codex', pid: 9999, bootId: 'boot-A', ttlMs: 60_000, now });
  await acquireLease(ws, { sessionId: 'old-boot', host: 'antigravity', bootId: 'boot-OLD', ttlMs: 60_000, now });
  await acquireLease(ws, { sessionId: 'expired-ttl', host: 'antigravity', bootId: 'boot-A', ttlMs: 1000, now: now - 5000 });

  const swept = await sweepLeases(ws, { now, bootId: 'boot-A', isPidAlive: pid => pid === 4242 });
  assert.deepEqual(swept.active.map(l => l.sessionId), ['alive-1']);
  const reasons = Object.fromEntries(swept.evicted.map(e => [e.sessionId, e.reason]));
  assert.equal(reasons['dead-pid'], 'pid_dead');
  assert.equal(reasons['old-boot'], 'reboot');
  assert.equal(reasons['expired-ttl'], 'ttl_expired');

  await touchLease(ws, 'alive-1', { slug: 'session-abc', now: now + 500 });
  const afterTouch = await sweepLeases(ws, { now: now + 500, bootId: 'boot-A', isPidAlive: () => true });
  assert.equal(afterTouch.active[0].slug, 'session-abc');

  assert.equal(await releaseLease(ws, 'alive-1'), true);
  assert.equal(await releaseLease(ws, 'alive-1'), false);
  assert.equal((await sweepLeases(ws, { now: now + 500, bootId: 'boot-A' })).active.length, 0);
});

test('runAgent --on-demand stays alive across concurrent sessions, cancels countdown on new session, and exits cleanly once all leases release', async t => {
  const ws = await fakeWorkspace(t);
  await acquireLease(ws, { sessionId: 'sess-1', host: 'claude-code' });
  await acquireLease(ws, { sessionId: 'sess-2', host: 'codex' });

  const events: { running?: boolean; state?: string; reason?: string }[] = [];
  const supervisor = {
    socketPath: join(ws.paths.owner, 'owner.sock'),
    async addPage() { return {}; },
    async removePage() { return false; },
    async close() {},
  };
  const running = runAgent(ws, {
    onDemand: true,
    idleGraceMs: 300,
    leaseSweepMs: 100,
    openOwnerSupervisor: async () => fake(supervisor),
    report: value => events.push(value as { running?: boolean; state?: string; reason?: string }),
  });

  // Wait for running report & verify daemon.json is present.
  while (!events.some(e => e.running === true)) await new Promise(r => setTimeout(r, 20));
  const state = await readDaemonState(ws);
  assert.equal(state?.mode, 'on-demand');
  assert.equal(state?.alive, true);

  // Release first session: daemon MUST stay running (sess-2 still active).
  await releaseLease(ws, 'sess-1');
  await new Promise(r => setTimeout(r, 450));
  assert.equal(events.some(e => e.state === 'idle_shutdown'), false, 'must stay alive while sess-2 holds a lease');

  // Release second session -> triggers idle_countdown -> acquire sess-3 during grace -> cancels countdown!
  await releaseLease(ws, 'sess-2');
  while (!events.some(e => e.state === 'idle_countdown')) await new Promise(r => setTimeout(r, 20));
  await acquireLease(ws, { sessionId: 'sess-3', host: 'antigravity' });
  while (!events.some(e => e.state === 'idle_cancelled')) await new Promise(r => setTimeout(r, 20));
  await new Promise(r => setTimeout(r, 400));
  assert.equal(events.some(e => e.state === 'idle_shutdown'), false, 'new session cancelled idle shutdown');

  // Release last session (sess-3) -> daemon shuts down cleanly and clears daemon.json!
  await releaseLease(ws, 'sess-3');
  await running;
  assert.ok(events.some(e => e.state === 'idle_shutdown' && e.reason === 'no_active_sessions'));
  assert.equal(events.at(-1)?.running, false);
  assert.equal(await readDaemonState(ws), null, 'daemon.json removed on clean shutdown');
});

test('an on-demand daemon started with this Node keeps its preloads and CA flags, not its debugger', () => {
  // Regression: the auto-started agent dropped `--import`, so a CLI run under a network preload
  // (a proxy or CA shim, the Desktop e2e's local host mapping) spawned a daemon whose fetches failed.
  const execArgv = ['--import', '/tmp/net.mjs', '--use-system-ca', '--inspect-brk=0', '--inspect-port', '9230', '--conditions=dev', '--inspect'];
  assert.deepEqual(inheritedNodeFlags(execArgv), ['--import', '/tmp/net.mjs', '--use-system-ca', '--conditions=dev']);
  const spawned = resolveTendrilSpawn({ root: '/nowhere' }, { cli: '/opt/tendril/bin/tendril.mjs', execArgv });
  assert.equal(spawned.command, process.execPath);
  assert.deepEqual(spawned.prefixArgs, ['--import', '/tmp/net.mjs', '--use-system-ca', '--conditions=dev', '/opt/tendril/bin/tendril.mjs']);
  // A standalone binary carries its own Node: nothing to forward
  assert.deepEqual(resolveTendrilSpawn({ root: '/nowhere' }, { cli: '/usr/local/bin/tendril', execArgv }).prefixArgs, []);
});

test('a standing agent run stops an on-demand agent first, and leaves a standing one alone', async t => {
  // Regression: after `tendril deploy` auto-started an on-demand agent, `tendril agent run`
  // failed with OWNER_BUSY ("already has a live supervisor") until the idle grace ran out.
  const workspace = await fakeWorkspace(t);
  await mkdir(workspace.paths.agent, { recursive: true });
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  assert.ok(child.pid);
  await writeDaemonState(workspace, { pid: child.pid, mode: 'standing', startedAt: new Date().toISOString() });
  assert.equal(await takeOverOnDemandAgent(workspace, { timeoutMs: 500 }), null, 'a standing agent is not stopped');
  assert.equal(child.exitCode, null);
  await writeDaemonState(workspace, { pid: child.pid, mode: 'on-demand', startedAt: new Date().toISOString() });
  assert.equal(await takeOverOnDemandAgent(workspace, { timeoutMs: 5_000 }), child.pid);
  assert.equal((await readDaemonState(workspace))?.alive, false);
  assert.equal(await takeOverOnDemandAgent(workspace), null, 'nothing left to stop');
});

test('an agent program that has just opened its socket counts as started, whatever the ended one before it left behind', async t => {
  const ws = await fakeWorkspace(t), endpoint = join(ws.paths.owner, 'endpoint.json');
  assert.equal(await agentStartedWithin(ws, 15_000), false);
  await mkdir(ws.paths.owner, { recursive: true });
  await writeDaemonState(ws, { pid: 2 ** 30, mode: 'on-demand', startedAt: '2020-01-01T00:00:00.000Z' });
  await writeFile(endpoint, '{}');
  assert.equal(await agentStartedWithin(ws, 15_000), true);
  const before = new Date(Date.now() - 60_000);
  await utimes(endpoint, before, before);
  assert.equal(await agentStartedWithin(ws, 15_000), false);
});
