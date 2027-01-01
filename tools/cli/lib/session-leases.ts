// Ref-counted session leases & on-demand shared agent daemon lifecycle.
//
// Multiple agentic coding sessions (Claude Code, Codex, Antigravity, …) across one or more
// repositories share ONE `tendril agent run` client per workspace. When no standing service
// (systemd/launchd) is running, the first session spawns `tendril agent run --on-demand`.
// Each active session holds a small lease file in `.tendriller/sessions/leases/`. When all
// leases are released (via `SessionEnd` / `session end`) or evicted (dead PID, reboot, or
// idle TTL expiry), the on-demand daemon exits cleanly after a short grace period.
// A standing (non-on-demand) `tendril agent run` is always reused and never stopped.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, mkdir, open as openFd, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { connect as connectNet } from 'node:net';
import { dirname, join } from 'node:path';
import type { Workspace } from './workspace.ts';

export interface Lease {
  sessionId: string;
  host: string;
  slug: string | null;
  pid: number | null;
  bootId: string | null;
  acquiredAtMs: number;
  heartbeatAtMs: number;
  ttlMs: number;
}

/** `daemon.json`, with `alive` added on reading. */
export interface DaemonState {
  pid: number;
  mode: 'on-demand' | 'standing';
  alive?: boolean;
}

/**
 * The agent program's recorded attach endpoint (`<owner>/endpoint.json`, as `listenLocalIpc`
 * writes it), or null. The same checks as an attach (a regular private file of this user), read
 * here with node: modules only: the tools archive loads this module at startup and bundles no
 * `@tendriller/core`.
 */
async function readEndpoint(ownerDir: string): Promise<{ transport?: unknown; port?: unknown; address?: unknown } | null> {
  const path = join(ownerDir, 'endpoint.json');
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 4096) return null;
    if (process.platform !== 'win32' && ((process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o777) !== 0o600)) return null;
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

const sha32 = (text: string): string => createHash('sha256').update(String(text)).digest('hex').slice(0, 32);

/** Stable OS boot identity on Linux (so leases from before a reboot evict immediately). */
export function currentBootId(): string | null {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** True when a local PID still exists (EPERM means alive under another user; ESRCH or Linux zombie means dead). */
export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      if (close !== -1) {
        const state = stat.slice(close + 2, close + 3);
        if (state === 'Z' || state === 'X' || state === 'x') return false;
      }
    } catch (error) {
      const { code } = (error as NodeJS.ErrnoException) ?? {};
      if (code === 'ENOENT' || code === 'ESRCH') return false;
    }
  }
  return true;
}

/** Directory holding active session lease files for this workspace. */
export const leasesDirectory = (workspace: Pick<Workspace, 'paths'>): string => join(workspace.paths.secret, 'sessions', 'leases');
export const leaseFilePath = (workspace: Pick<Workspace, 'paths'>, sessionId: string): string => join(leasesDirectory(workspace), `${sha32(sessionId)}.json`);
export const daemonStatePath = (workspace: Pick<Workspace, 'paths'>): string => join(workspace.paths.agent, 'daemon.json');
export const spawnLockPath = (workspace: Pick<Workspace, 'paths'>): string => join(workspace.paths.agent, 'spawn.lock');

/** Default lease TTLs: harnesses with SessionEnd get 4 h; harnesses without (Antigravity) get 20 min. */
export const DEFAULT_LEASE_TTL_MS = Object.freeze({
  'claude-code': 4 * 60 * 60_000,
  codex: 4 * 60 * 60_000,
  antigravity: 20 * 60_000,
  agent: 60 * 60_000,
});

async function writeAtomicJson(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(value) + '\n', { mode: 0o600 });
  await rename(tmp, path);
}

/** One of this module's own files, which each reader checks. */
async function readJsonSafe(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch { return null; }
}

/**
 * Record or refresh an active session lease.
 */
export async function acquireLease(workspace: Workspace, {
  sessionId,
  host = 'agent',
  slug = null,
  pid = null,
  ttlMs,
  now = Date.now(),
  bootId = currentBootId(),
}: {
  sessionId?: string | null;
  host?: string;
  slug?: string | null;
  pid?: number | null;
  ttlMs?: number;
  now?: number;
  bootId?: string | null;
} = {}): Promise<Lease | null> {
  if (!sessionId) return null;
  const dir = leasesDirectory(workspace);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = leaseFilePath(workspace, sessionId);
  const existing = (await readJsonSafe(path)) as Partial<Lease> | null;
  const resolvedTtl = ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0
    ? Math.round(ttlMs)
    : (existing?.ttlMs ?? DEFAULT_LEASE_TTL_MS[host as keyof typeof DEFAULT_LEASE_TTL_MS] ?? DEFAULT_LEASE_TTL_MS.agent);
  const lease: Lease = {
    sessionId,
    host: host || existing?.host || 'agent',
    slug: slug ?? existing?.slug ?? null,
    pid: pid !== null && Number.isInteger(pid) && pid > 1 ? pid : (existing?.pid ?? null),
    bootId: bootId ?? existing?.bootId ?? null,
    acquiredAtMs: existing?.acquiredAtMs ?? now,
    heartbeatAtMs: now,
    ttlMs: resolvedTtl,
  };
  await writeAtomicJson(path, lease);
  return lease;
}

/**
 * Refresh an existing lease (no-op if no lease exists unless `create` is true).
 */
export async function touchLease(workspace: Workspace, sessionId: string | null | undefined, {
  slug,
  ttlMs,
  host,
  pid,
  bootId,
  create = false,
  now = Date.now(),
}: {
  slug?: string | null;
  ttlMs?: number;
  host?: string;
  pid?: number | null;
  bootId?: string | null;
  create?: boolean;
  now?: number;
} = {}): Promise<Lease | null> {
  if (!sessionId) return null;
  const path = leaseFilePath(workspace, sessionId);
  const existing = (await readJsonSafe(path)) as Partial<Lease> | null;
  if (!existing && !create) return null;
  return acquireLease(workspace, {
    sessionId,
    host: host ?? existing?.host ?? 'agent',
    slug: slug !== undefined ? slug : (existing?.slug ?? null),
    pid: pid !== undefined ? pid : (existing?.pid ?? null),
    ttlMs: ttlMs !== undefined ? ttlMs : existing?.ttlMs,
    bootId: bootId !== undefined ? bootId : (existing?.bootId ?? currentBootId()),
    now,
  });
}

/** Release a session's lease immediately. Idempotent. */
export async function releaseLease(workspace: Workspace, sessionId: string | null | undefined): Promise<boolean> {
  if (!sessionId) return false;
  try {
    await unlink(leaseFilePath(workspace, sessionId));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Hold a lease of its own for a command that waits for messages, and keep the lease of the `session`
 * it waits for alive. The answer ends both the lease and the renewing.
 */
export async function waiterLease(workspace: Workspace, { waiter, session, host, slug, timeoutMs }: {
  waiter: string;
  session?: string | null;
  host: string;
  slug: string;
  timeoutMs: number;
}): Promise<() => Promise<void>> {
  const sessionId = `${waiter}:${process.pid}`;
  await acquireLease(workspace, { sessionId, host, slug, pid: process.pid, ttlMs: Math.max(timeoutMs + 60_000, 120_000) }).catch(() => {});
  const renew = setInterval(() => {
    for (const held of [session, sessionId]) void touchLease(workspace, held, { slug }).catch(() => {});
  }, 60_000);
  renew.unref();
  return async () => {
    clearInterval(renew);
    await releaseLease(workspace, sessionId).catch(() => {});
  };
}

/**
 * Inspect all leases in `.tendriller/sessions/leases/`, evicting stale entries
 * (previous OS boot, dead owner PID, expired TTL, or corrupt JSON).
 */
export async function sweepLeases(workspace: Workspace, {
  now = Date.now(),
  bootId = currentBootId(),
  isPidAlive = defaultIsPidAlive,
}: {
  now?: number;
  bootId?: string | null;
  isPidAlive?: (pid: number) => boolean;
} = {}): Promise<{ active: Lease[]; evicted: { sessionId: string; reason: string }[] }> {
  const dir = leasesDirectory(workspace);
  let names: string[];
  try { names = await readdir(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { active: [], evicted: [] };
    throw error;
  }
  const active: Lease[] = [];
  const evicted: { sessionId: string; reason: string }[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    const lease = (await readJsonSafe(path)) as Partial<Lease> | null;
    let reason: string | null = null;
    if (!lease || typeof lease.sessionId !== 'string') reason = 'corrupt';
    else if (bootId && lease.bootId && lease.bootId !== bootId) reason = 'reboot';
    else if (Number.isInteger(lease.pid) && (lease.pid as number) > 1 && !isPidAlive(lease.pid as number)) reason = 'pid_dead';
    else if (Number.isFinite(lease.heartbeatAtMs) && Number.isFinite(lease.ttlMs) && now - (lease.heartbeatAtMs as number) > (lease.ttlMs as number)) reason = 'ttl_expired';
    if (reason) {
      await unlink(path).catch(() => {});
      evicted.push({ sessionId: lease?.sessionId ?? name, reason });
    } else {
      active.push(lease as Lease);
    }
  }
  active.sort((a, b) => (a.acquiredAtMs ?? 0) - (b.acquiredAtMs ?? 0));
  return { active, evicted };
}

/** Write/clear the on-demand daemon state marker in `.tendriller/agent/daemon.json`. */
export async function writeDaemonState(workspace: Workspace, info: Record<string, unknown>): Promise<void> {
  await mkdir(workspace.paths.agent, { recursive: true, mode: 0o700 });
  await writeAtomicJson(daemonStatePath(workspace), info);
}

export async function clearDaemonState(workspace: Workspace, pid: number | null = process.pid): Promise<boolean> {
  const path = daemonStatePath(workspace);
  const existing = (await readJsonSafe(path)) as Partial<Lease> | null;
  if (existing && pid !== null && existing.pid !== pid) return false;
  await unlink(path).catch(() => {});
  return true;
}

/**
 * A standing `tendril agent run` takes over from an on-demand agent that a CLI command started
 * (a deploy, an attach): it asks that agent to stop (SIGTERM ends its run and closes its
 * supervisor) and waits until it has, so the user never meets "already has a live supervisor".
 * Returns the pid it stopped, or null when there was none. A standing agent is left alone.
 */
export async function takeOverOnDemandAgent(
  workspace: Workspace,
  { timeoutMs = 20_000, kill = (pid, sig) => process.kill(pid, sig), signal }: {
    timeoutMs?: number;
    kill?: (pid: number, signal: NodeJS.Signals) => unknown;
    signal?: AbortSignal;
  } = {},
): Promise<number | null> {
  const state = await readDaemonState(workspace);
  if (!state?.alive || state.mode !== 'on-demand' || state.pid === process.pid) return null;
  try { kill(state.pid, 'SIGTERM'); } catch { return null; }
  const startedAt = Date.now();
  const graceMs = Math.min(5_000, Math.max(250, Math.floor(timeoutMs / 2)));
  const deadline = startedAt + timeoutMs;
  let escalated = false;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (!defaultIsPidAlive(state.pid)) return state.pid;
    if (!escalated && Date.now() - startedAt >= graceMs) {
      escalated = true;
      try { kill(state.pid, 'SIGKILL'); } catch { return state.pid; }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Object.assign(Error(`The on-demand agent (pid ${state.pid}) did not stop within ${Math.round(timeoutMs / 1000)} s; stop it, then run again.`), { code: 'OWNER_BUSY' });
}

export async function readDaemonState(workspace: Workspace): Promise<DaemonState | null> {
  const state = (await readJsonSafe(daemonStatePath(workspace))) as Partial<DaemonState> | null;
  if (!state) return null;
  const alive = Number.isInteger(state.pid) && defaultIsPidAlive(state.pid as number);
  return { ...state, alive } as DaemonState;
}

/**
 * Whether the agent program that serves now started within the last `ms`. It records its endpoint anew each
 * time, before anyone can reach it; `daemon.json` comes later, and until then holds a program that has ended.
 */
export async function agentStartedWithin(workspace: Workspace, ms: number): Promise<boolean> {
  const info = await lstat(join(workspace.paths.owner, 'endpoint.json')).catch(() => null);
  return Boolean(info) && Date.now() - info!.mtimeMs < ms;
}

/**
 * Fast non-destructive probe: is the workspace's `tendril agent run` attach endpoint listening?
 * It connects where the agent program recorded it (`endpoint.json`, as an attach does): a socket
 * path past 100 bytes lives in the runtime directory instead of `owner/owner.sock`, and a
 * restricted container listens on loopback TCP.
 */
export async function isAgentSocketReachable(workspace: Workspace, { timeoutMs = 400 } = {}): Promise<boolean> {
  const descriptor = await readEndpoint(workspace.paths.owner);
  const target = descriptor?.transport === 'loopback-tcp' && Number.isInteger(descriptor.port)
    ? { host: '127.0.0.1', port: descriptor.port as number }
    : typeof descriptor?.address === 'string' && existsSync(descriptor.address) ? descriptor.address : null;
  if (!target) return false;
  return new Promise<boolean>(resolve => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const socket = typeof target === 'string' ? connectNet(target) : connectNet(target);
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/** Whether this process is the standalone binary, asked of Node itself: the binary's environment is inherited by any Node it starts. */
export function isStandaloneBinary(): boolean {
  try {
    const proc = process as { getBuiltinModule?: (id: string) => { isSea?: () => boolean } | undefined };
    return proc.getBuiltinModule?.('node:sea')?.isSea?.() === true;
  } catch {
    return false;
  }
}

/**
 * Node flags a daemon started with this same Node keeps: preloads (`--import`, `--require`),
 * `--use-system-ca`, `--conditions` and the like, so it reaches the hosts this process reaches
 * (a proxy or corporate CA preload, a test's local network). Debugger flags stay behind: a second
 * process on the same inspector port fails to start.
 */
export function inheritedNodeFlags(execArgv: string[] = process.execArgv): string[] {
  const flags: string[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const arg = String(execArgv[i]);
    if (/^--(?:inspect|debug)(?:-brk|-wait|-port|-publish-uid)?(?:=|$)/u.test(arg)) {
      if (!arg.includes('=') && /^--inspect-port$|^--debug-port$|^--inspect-publish-uid$/u.test(arg)) i++;
      continue;
    }
    flags.push(arg);
  }
  return flags;
}

/**
 * How to start this same `tendril` again, on the runtime it is running on.
 */
export function resolveTendrilSpawn(
  workspace: Pick<Workspace, 'root'>,
  { cli, execArgv = process.execArgv }: { cli?: string; execArgv?: string[] } = {},
): { command: string; prefixArgs: string[] } {
  const node = (script: string) => ({ command: process.execPath, prefixArgs: [...inheritedNodeFlags(execArgv), script] });
  if (cli) {
    return /\.[mc]?js$/iu.test(cli)
      ? node(cli)
      : { command: cli, prefixArgs: [] };
  }
  if (isStandaloneBinary()) return { command: process.execPath, prefixArgs: [] };
  // Prefer the current CLI script when invoked via `node .../tendril.mjs` (or symlink to it),
  // else the workspace's installed CLI.
  if (typeof process.argv[1] === 'string' && existsSync(process.argv[1])) {
    let resolvedArgv = process.argv[1];
    try { resolvedArgv = realpathSync(resolvedArgv); } catch {}
    if (/tendril\.mjs$/iu.test(resolvedArgv)) return node(resolvedArgv);
  }
  const wsCli = join(workspace.root, 'node_modules', '@tendriller', 'tools', 'bin', 'tendril.mjs');
  if (existsSync(wsCli)) return node(wsCli);
  return { command: 'tendril', prefixArgs: [] };
}

const shellWord = (value: string): string => `'${String(value).replaceAll("'", `'\\''`)}'`;

/**
 * A directory for the front of a harness's PATH, holding `tendril` and `git-remote-tendril`
 * launchers that start exactly this CLI on the runtime it is running on. The workspace's
 * `node_modules/.bin` cannot stand in for it: those scripts run on whichever `node` the shell
 * finds, which may be too old for the CLI, and they hide a standalone binary that needs none.
 * Null when this process does not know its own CLI, so the shell's PATH stays as it is.
 */
export async function writeCliLaunchers(
  workspace: { root: string },
  options: { cli?: string; execArgv?: string[] } = {},
): Promise<string | null> {
  const { command, prefixArgs } = resolveTendrilSpawn(workspace, options);
  if (command === 'tendril') return null;
  const script = prefixArgs.at(-1);
  const helper = script ? join(dirname(script), 'git-remote-tendril.mjs') : null;
  const launchers: { name: string; words: string[]; environment: string }[] = [
    { name: 'tendril', words: [command, ...prefixArgs], environment: '' },
  ];
  if (!script) launchers.push({ name: 'git-remote-tendril', words: [command], environment: 'TENDRIL_SEA_ENTRY=git-remote-tendril ' });
  else if (helper && existsSync(helper)) launchers.push({ name: 'git-remote-tendril', words: [command, ...prefixArgs.slice(0, -1), helper], environment: '' });
  const directory = join(workspace.root, '.tendriller', 'bin');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const { name, words, environment } of launchers) {
    // Replaced whole: another session may be starting this launcher now
    const path = join(directory, name);
    const next = `${path}.${process.pid}.${randomBytes(4).toString('hex')}`;
    await writeFile(next, `#!/bin/sh\n${environment}exec ${words.map(shellWord).join(' ')} "$@"\n`, { mode: 0o755 });
    await rename(next, path);
  }
  return directory;
}

/**
 * Ensure a shared `tendril agent run` is listening for this workspace.
 * - Reuses an already-running daemon (standing systemd/launchd OR an existing on-demand daemon).
 * - Otherwise atomically spawns one detached `tendril agent run --on-demand --idle-grace <sec>`
 *   and waits until its attach socket is ready.
 */
export async function ensureAgentRunning(workspace: Workspace, {
  cli,
  idleGraceSec = 60,
  waitMs = 15_000,
  signal,
  spawnProcess = spawn,
}: {
  cli?: string;
  idleGraceSec?: number;
  waitMs?: number;
  signal?: AbortSignal;
  spawnProcess?: typeof spawn;
} = {}): Promise<{ running: boolean; spawned: boolean; mode: 'on-demand' | 'standing'; pid: number | null }> {
  if (await isAgentSocketReachable(workspace)) {
    const state = await readDaemonState(workspace);
    return { running: true, spawned: false, mode: state?.alive ? state.mode : 'standing', pid: state?.alive ? state.pid : null };
  }
  await mkdir(workspace.paths.agent, { recursive: true, mode: 0o700 });
  const lockPath = spawnLockPath(workspace);
  let acquiredLock = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n', { flag: 'wx', mode: 0o600 });
      acquiredLock = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      const lock = (await readJsonSafe(lockPath)) as { at?: number; pid?: number } | null;
      const stale = !lock || (Date.now() - (lock.at ?? 0) > 10 * 60_000) || (Number.isInteger(lock.pid) && !defaultIsPidAlive(lock.pid as number));
      if (stale) await unlink(lockPath).catch(() => {});
      else break;
    }
  }

  let spawnedPid: number | null = null;
  let exited = false;
  try {
    if (acquiredLock && !(await isAgentSocketReachable(workspace))) {
      const { command, prefixArgs } = resolveTendrilSpawn(workspace, { cli });
      const logPath = join(workspace.paths.agent, 'on-demand.log');
      const logHandle = await openFd(logPath, 'a', 0o600);
      try {
        const child = spawnProcess(command, [
          ...prefixArgs,
          '--workspace', workspace.root,
          'agent', 'run',
          '--on-demand',
          '--idle-grace', String(Math.max(1, Math.round(idleGraceSec))),
        ], {
          cwd: workspace.root,
          detached: true,
          stdio: ['ignore', logHandle.fd, logHandle.fd],
          env: { ...process.env, TENDRIL_WORKSPACE: workspace.root },
        });
        child.once('exit', () => { exited = true; });
        await once(child, 'spawn');
        spawnedPid = child.pid ?? null;
        child.unref?.();
      } finally {
        await logHandle.close().catch(() => {});
      }
    }
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const ended = exited; // read before the socket: a program that lost to another one ends while that one serves
      if (await isAgentSocketReachable(workspace)) {
        const state = await readDaemonState(workspace);
        return { running: true, spawned: Boolean(spawnedPid), mode: state?.alive ? state.mode : 'on-demand', pid: state?.alive ? state.pid : spawnedPid };
      }
      if (ended) break;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return { running: false, spawned: Boolean(spawnedPid), mode: 'on-demand', pid: spawnedPid };
  } finally {
    if (acquiredLock) await unlink(lockPath).catch(() => {});
  }
}
