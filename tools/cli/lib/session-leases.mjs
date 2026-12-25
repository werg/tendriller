// Ref-counted session leases & on-demand shared agent daemon lifecycle.
//
// Multiple agentic coding sessions (Claude Code, Codex, Antigravity, …) across one or more
// repositories share ONE `tendril agent run` client per workspace. When no standing service
// (systemd/launchd) is running, the first session spawns `tendril agent run --on-demand`.
// Each active session holds a small lease file in `.tendriller/sessions/leases/`. When all
// leases are released (via `SessionEnd` / `session end`) or evicted (dead PID, reboot, or
// idle TTL expiry), the on-demand daemon exits cleanly after a short grace period.
// A standing (non-on-demand) `tendril agent run` is always reused and never stopped.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { connect as connectNet } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open as openFd } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * The agent program's recorded attach endpoint (`<owner>/endpoint.json`, as `listenLocalIpc`
 * writes it), or null. The same checks as an attach (a regular private file of this user), read
 * here with node: modules only: the tools archive loads this module at startup and bundles no
 * `@tendriller/core`.
 */
/** @typedef {import('./workspace.mjs').Workspace} Workspace */
/**
 * @typedef {{ sessionId: string, host: string, slug: string | null, pid: number | null, bootId: string | null, acquiredAtMs: number, heartbeatAtMs: number, ttlMs: number }} Lease
 */
/** @typedef {{ pid: number, mode: 'on-demand' | 'standing', alive?: boolean }} DaemonState `daemon.json`, with `alive` added on reading */

/** @param {string} ownerDir @returns {Promise<{ transport?: unknown, port?: unknown, address?: unknown } | null>} */
async function readEndpoint(ownerDir) {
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

const sha32 = (/** @type {string} */ text) => createHash('sha256').update(String(text)).digest('hex').slice(0, 32);

/** Stable OS boot identity on Linux (so leases from before a reboot evict immediately). */
export function currentBootId() {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** True when a local PID still exists (EPERM means alive under another user; ESRCH or Linux zombie means dead). */
export function defaultIsPidAlive(/** @type {number} */ pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error)?.code === 'EPERM';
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
      const { code } = /** @type {NodeJS.ErrnoException} */ (error) ?? {};
      if (code === 'ENOENT' || code === 'ESRCH') return false;
    }
  }
  return true;
}

/** Directory holding active session lease files for this workspace. */
export const leasesDirectory = (/** @type {Pick<Workspace, 'paths'>} */ workspace) => join(workspace.paths.secret, 'sessions', 'leases');
export const leaseFilePath = (/** @type {Pick<Workspace, 'paths'>} */ workspace, /** @type {string} */ sessionId) => join(leasesDirectory(workspace), `${sha32(sessionId)}.json`);
export const daemonStatePath = (/** @type {Pick<Workspace, 'paths'>} */ workspace) => join(workspace.paths.agent, 'daemon.json');
export const spawnLockPath = (/** @type {Pick<Workspace, 'paths'>} */ workspace) => join(workspace.paths.agent, 'spawn.lock');

/** Default lease TTLs: harnesses with SessionEnd get 4 h; harnesses without (Antigravity) get 20 min. */
export const DEFAULT_LEASE_TTL_MS = Object.freeze({
  'claude-code': 4 * 60 * 60_000,
  codex: 4 * 60 * 60_000,
  antigravity: 20 * 60_000,
  agent: 60 * 60_000,
});

/** @param {string} path @param {unknown} value */
async function writeAtomicJson(path, value) {
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(value) + '\n', { mode: 0o600 });
  await rename(tmp, path);
}

/** @returns {Promise<unknown>} one of this module's own files, which each reader checks */
async function readJsonSafe(/** @type {string} */ path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch { return null; }
}

/**
 * Record or refresh an active session lease.
 * @param {Workspace} workspace
 * @param {{ sessionId?: string | null, host?: string, slug?: string | null, pid?: number | null, ttlMs?: number, now?: number, bootId?: string | null }} [options]
 * @returns {Promise<Lease | null>}
 */
export async function acquireLease(workspace, {
  sessionId,
  host = 'agent',
  slug = null,
  pid = null,
  ttlMs,
  now = Date.now(),
  bootId = currentBootId(),
} = {}) {
  if (!sessionId) return null;
  const dir = leasesDirectory(workspace);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = leaseFilePath(workspace, sessionId);
  const existing = /** @type {Partial<Lease> | null} */ (await readJsonSafe(path));
  const resolvedTtl = ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0
    ? Math.round(ttlMs)
    : (existing?.ttlMs ?? DEFAULT_LEASE_TTL_MS[/** @type {keyof typeof DEFAULT_LEASE_TTL_MS} */ (host)] ?? DEFAULT_LEASE_TTL_MS.agent);
  const lease = {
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
 * @param {Workspace} workspace
 * @param {string | null | undefined} sessionId
 * @param {{ slug?: string | null, ttlMs?: number, host?: string, pid?: number | null, bootId?: string | null, create?: boolean, now?: number }} [options]
 */
export async function touchLease(workspace, sessionId, { slug, ttlMs, host, pid, bootId, create = false, now = Date.now() } = {}) {
  if (!sessionId) return null;
  const path = leaseFilePath(workspace, sessionId);
  const existing = /** @type {Partial<Lease> | null} */ (await readJsonSafe(path));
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
export async function releaseLease(/** @type {Workspace} */ workspace, /** @type {string | null | undefined} */ sessionId) {
  if (!sessionId) return false;
  try {
    await unlink(leaseFilePath(workspace, sessionId));
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Inspect all leases in `.tendriller/sessions/leases/`, evicting stale entries
 * (previous OS boot, dead owner PID, expired TTL, or corrupt JSON).
 */
export async function sweepLeases(/** @type {Workspace} */ workspace, {
  now = Date.now(),
  bootId = currentBootId(),
  isPidAlive = defaultIsPidAlive,
} = {}) {
  const dir = leasesDirectory(workspace);
  let names;
  try { names = await readdir(dir); }
  catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return { active: [], evicted: [] };
    throw error;
  }
  /** @type {Lease[]} */
  const active = [];
  /** @type {{ sessionId: string, reason: string }[]} */
  const evicted = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    const lease = /** @type {Partial<Lease> | null} */ (await readJsonSafe(path));
    let reason = null;
    if (!lease || typeof lease.sessionId !== 'string') reason = 'corrupt';
    else if (bootId && lease.bootId && lease.bootId !== bootId) reason = 'reboot';
    else if (Number.isInteger(lease.pid) && /** @type {number} */ (lease.pid) > 1 && !isPidAlive(/** @type {number} */ (lease.pid))) reason = 'pid_dead';
    else if (Number.isFinite(lease.heartbeatAtMs) && Number.isFinite(lease.ttlMs) && now - /** @type {number} */ (lease.heartbeatAtMs) > /** @type {number} */ (lease.ttlMs)) reason = 'ttl_expired';
    if (reason) {
      await unlink(path).catch(() => {});
      evicted.push({ sessionId: lease?.sessionId ?? name, reason });
    } else {
      active.push(/** @type {Lease} */ (lease));
    }
  }
  active.sort((a, b) => (a.acquiredAtMs ?? 0) - (b.acquiredAtMs ?? 0));
  return { active, evicted };
}

/** Write/clear the on-demand daemon state marker in `.tendriller/agent/daemon.json`. */
export async function writeDaemonState(/** @type {Workspace} */ workspace, /** @type {Record<string, unknown>} */ info) {
  await mkdir(workspace.paths.agent, { recursive: true, mode: 0o700 });
  await writeAtomicJson(daemonStatePath(workspace), info);
}

export async function clearDaemonState(/** @type {Workspace} */ workspace, pid = process.pid) {
  const path = daemonStatePath(workspace);
  const existing = /** @type {Partial<Lease> | null} */ (await readJsonSafe(path));
  if (existing && pid !== null && existing.pid !== pid) return false;
  await unlink(path).catch(() => {});
  return true;
}

/**
 * A standing `tendril agent run` takes over from an on-demand agent that a CLI command started
 * (a deploy, an attach): it asks that agent to stop (SIGTERM ends its run and closes its
 * supervisor) and waits until it has, so the user never meets "already has a live supervisor".
 * Returns the pid it stopped, or null when there was none. A standing agent is left alone.
 * @param {Workspace} workspace
 * @param {{ timeoutMs?: number, kill?: (pid: number, signal: NodeJS.Signals) => unknown, signal?: AbortSignal }} [options]
 */
export async function takeOverOnDemandAgent(workspace, { timeoutMs = 20_000, kill = (pid, sig) => process.kill(pid, sig), signal } = {}) {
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

/** @param {Workspace} workspace @returns {Promise<DaemonState | null>} */
export async function readDaemonState(workspace) {
  const state = /** @type {Partial<DaemonState> | null} */ (await readJsonSafe(daemonStatePath(workspace)));
  if (!state) return null;
  const alive = Number.isInteger(state.pid) && defaultIsPidAlive(/** @type {number} */ (state.pid));
  return /** @type {DaemonState} this module's own file */ ({ ...state, alive });
}

/**
 * Whether the agent program that serves now started within the last `ms`. It records its endpoint anew each
 * time, before anyone can reach it; `daemon.json` comes later, and until then holds a program that has ended.
 */
export async function agentStartedWithin(/** @type {Workspace} */ workspace, /** @type {number} */ ms) {
  const info = await lstat(join(workspace.paths.owner, 'endpoint.json')).catch(() => null);
  return Boolean(info) && Date.now() - /** @type {import('node:fs').Stats} */ (info).mtimeMs < ms;
}

/**
 * Fast non-destructive probe: is the workspace's `tendril agent run` attach endpoint listening?
 * It connects where the agent program recorded it (`endpoint.json`, as an attach does): a socket
 * path past 100 bytes lives in the runtime directory instead of `owner/owner.sock`, and a
 * restricted container listens on loopback TCP.
 */
export async function isAgentSocketReachable(/** @type {Workspace} */ workspace, { timeoutMs = 400 } = {}) {
  const descriptor = await readEndpoint(workspace.paths.owner);
  const target = descriptor?.transport === 'loopback-tcp' && Number.isInteger(descriptor.port)
    ? { host: '127.0.0.1', port: /** @type {number} */ (descriptor.port) }
    : typeof descriptor?.address === 'string' && existsSync(descriptor.address) ? descriptor.address : null;
  if (!target) return false;
  return new Promise(resolve => {
    let settled = false;
    const finish = (/** @type {boolean} */ ok) => {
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
export function isStandaloneBinary() {
  try { return /** @type {any} */ (process).getBuiltinModule?.('node:sea')?.isSea?.() === true; }
  catch { return false; }
}

/**
 * Node flags a daemon started with this same Node keeps: preloads (`--import`, `--require`),
 * `--use-system-ca`, `--conditions` and the like, so it reaches the hosts this process reaches
 * (a proxy or corporate CA preload, a test's local network). Debugger flags stay behind: a second
 * process on the same inspector port fails to start.
 */
export function inheritedNodeFlags(execArgv = process.execArgv) {
  const flags = [];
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
 * @param {Pick<Workspace, 'root'>} workspace
 * @param {{ cli?: string, execArgv?: string[] }} [options]
 */
export function resolveTendrilSpawn(workspace, { cli, execArgv = process.execArgv } = {}) {
  const node = (/** @type {string} */ script) => ({ command: process.execPath, prefixArgs: [...inheritedNodeFlags(execArgv), script] });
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

const shellWord = (/** @type {string} */ value) => `'${String(value).replaceAll("'", `'\\''`)}'`;

/**
 * A directory for the front of a harness's PATH, holding `tendril` and `git-remote-tendril`
 * launchers that start exactly this CLI on the runtime it is running on. The workspace's
 * `node_modules/.bin` cannot stand in for it: those scripts run on whichever `node` the shell
 * finds, which may be too old for the CLI, and they hide a standalone binary that needs none.
 * Null when this process does not know its own CLI, so the shell's PATH stays as it is.
 * @param {{ root: string }} workspace
 * @param {{ cli?: string, execArgv?: string[] }} [options]
 */
export async function writeCliLaunchers(workspace, options = {}) {
  const { command, prefixArgs } = resolveTendrilSpawn(workspace, options);
  if (command === 'tendril') return null;
  const script = prefixArgs.at(-1);
  const helper = script ? join(dirname(script), 'git-remote-tendril.mjs') : null;
  /** @type {{ name: string, words: string[], environment: string }[]} */
  const launchers = [{ name: 'tendril', words: [command, ...prefixArgs], environment: '' }];
  if (!script) launchers.push({ name: 'git-remote-tendril', words: [command], environment: 'TENDRIL_SEA_ENTRY=git-remote-tendril ' });
  else if (helper && existsSync(helper)) launchers.push({ name: 'git-remote-tendril', words: [command, ...prefixArgs.slice(0, -1), helper], environment: '' });
  const directory = join(workspace.root, '.tendriller', 'bin');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const { name, words, environment } of launchers) {
    // Replaced whole: another session may be starting this launcher now
    const path = join(directory, name), next = `${path}.${process.pid}.${randomBytes(4).toString('hex')}`;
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
 * @param {Workspace} workspace
 * @param {{ cli?: string, idleGraceSec?: number, waitMs?: number, signal?: AbortSignal, spawnProcess?: typeof spawn }} [options]
 */
export async function ensureAgentRunning(workspace, {
  cli,
  idleGraceSec = 60,
  waitMs = 15_000,
  signal,
  spawnProcess = spawn,
} = {}) {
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
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'EEXIST') throw error;
      const lock = /** @type {{ at?: number, pid?: number } | null} */ (await readJsonSafe(lockPath));
      const stale = !lock || (Date.now() - (lock.at ?? 0) > 10 * 60_000) || (Number.isInteger(lock.pid) && !defaultIsPidAlive(/** @type {number} */ (lock.pid)));
      if (stale) await unlink(lockPath).catch(() => {});
      else break;
    }
  }

  let spawnedPid = null, exited = false;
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
