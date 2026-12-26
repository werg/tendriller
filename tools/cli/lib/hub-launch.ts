import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { link, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const PRINCIPAL_HEAD = Buffer.concat([
  Buffer.from('chronolog/principal/v2'),
  Buffer.from([0x82, 0x69]),
  Buffer.from('ml-dsa-65'),
  Buffer.from([0x59, 0x07, 0xa0]),
]);

const errnoCode = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;

const error = (code: string, message: string): Error & { code: string } =>
  Object.assign(new Error(message), { code });

export const HUB_CHECK_IN_TIMEOUT_MS = 45_000;

export interface HubRunnerIdentity {
  id: string;
  directory: string;
}

/** What a launch action asks for. */
export interface LaunchRequest {
  harness?: string;
  prompt?: string;
  handle?: string;
  channel?: string;
  repo?: string;
  branch?: string;
  target?: string;
}

export interface HubCheckoutWorktree {
  path: string;
  branch: string | null;
  bare: boolean;
}

export interface LaunchedHarness {
  pid: number | undefined;
  exited(): { code: number | null; signal: NodeJS.Signals | null; at: number } | undefined;
}

/** One runner identity and claim store per local account, shared by its workspaces. */
export async function localHubRunner(
  publicKey: string,
  directory: string = join(homedir(), '.tendriller', 'hub-runner'),
): Promise<HubRunnerIdentity> {
  const identity = join(directory, 'identity');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let hostId: string | null = await readFile(identity, 'utf8').catch((err: unknown) => {
    if (errnoCode(err) !== 'ENOENT') throw err;
    return null;
  });
  if (hostId === null) {
    const temporary = join(directory, `identity-${randomBytes(16).toString('hex')}`);
    await writeFile(temporary, randomBytes(16).toString('hex'), { flag: 'wx', mode: 0o600, flush: true });
    try {
      await link(temporary, identity);
    } catch (err: unknown) {
      if (errnoCode(err) !== 'EEXIST') throw err;
    } finally {
      await unlink(temporary);
    }
    hostId = await readFile(identity, 'utf8');
  }
  if (!/^[a-f0-9]{32}$/.test(hostId) || !/^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/.test(publicKey)) {
    throw error('hub_runner_identity_invalid', 'The local Hub runner identity is invalid.');
  }
  const principal = publicKey.length === 3904
    ? createHash('sha256').update(PRINCIPAL_HEAD).update(Buffer.from(publicKey, 'hex')).digest('hex')
    : publicKey;
  return { id: `runner-${createHash('sha256').update(principal).digest('hex')}-${hostId}`, directory };
}

/** Filesystem exclusion also covers a restarted or replaying runner on this machine. */
export async function reserveHostAction(
  runner: HubRunnerIdentity,
  pageId: string,
  actionId: string,
): Promise<boolean> {
  const dir = join(runner.directory, 'claims');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(JSON.stringify([runner.id, pageId, actionId])).digest('hex');
  try {
    await writeFile(join(dir, key), '', { flag: 'wx', mode: 0o600, flush: true });
  } catch (err: unknown) {
    if (errnoCode(err) === 'EEXIST') return false;
    throw err;
  }
  return true;
}

export async function resolveHubCheckout(
  payload: LaunchRequest,
  repoPaths: Map<string, string>,
  listWorktrees: (path: string) => HubCheckoutWorktree[],
): Promise<{ cwd: string; branch?: string }> {
  const path = payload.repo !== undefined ? repoPaths.get(payload.repo) : undefined;
  if (!path) throw error('repo_not_configured', `Repository “${payload.repo}” is not configured on this runner.`);
  const worktrees = listWorktrees(path).filter(wt => !wt.bare);
  const target = String(payload.branch || payload.target || '').trim();
  const resolvedPaths = await Promise.all(worktrees.map(async wt => ({
    ...wt,
    canonical: await realpath(wt.path).catch(() => null),
  })));
  const candidates = resolvedPaths.filter((wt): wt is typeof wt & { canonical: string } => wt.canonical !== null);
  const requestedPath = await realpath(resolve(path, target)).catch(() => null);
  const matches = candidates.filter(wt => (target && wt.branch === target) || wt.canonical === requestedPath);
  const chosen = matches[0];
  if (matches.length !== 1 || !chosen) {
    const requested = target ? `“${target}”` : 'the configured checkout';
    throw error('worktree_unavailable', `Expected one checkout for ${requested} in ${payload.repo}. Select a branch checked out on this runner or its worktree path.`);
  }
  return { cwd: chosen.canonical, ...(chosen.branch ? { branch: chosen.branch } : {}) };
}

export async function launchHubHarness(
  payload: LaunchRequest,
  { cwd, workspaceRoot, slug, actionId, claim }: {
    cwd: string;
    workspaceRoot: string;
    slug: string;
    actionId: string;
    claim: string;
  },
): Promise<LaunchedHarness> {
  const harness = String(payload.harness || 'codex').toLowerCase();
  const task = payload.prompt || 'Check the Project Hub channel for instructions.';
  const prompt = `First run \`tendril hub join\` to check in using the Hub page and handle from your environment.\n\n${task}`;
  let executable: string;
  let args: string[];
  if (harness === 'claude' || harness === 'claude-code') {
    executable = 'claude';
    args = ['-p', '--', prompt];
  } else if (harness === 'antigravity' || harness === 'agy') {
    executable = 'agy';
    args = ['-p', '--', prompt];
  } else if (harness === 'codex') {
    executable = 'codex';
    args = ['exec', '--', prompt];
  } else {
    throw error('unknown_harness', `Unsupported coding harness “${harness}”.`);
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TENDRIL_WORKSPACE: workspaceRoot,
    TENDRIL_HUB_PAGE: slug,
    TENDRIL_HUB_HANDLE: payload.handle,
    TENDRIL_HUB_CHANNEL: payload.channel,
    TENDRIL_HUB_HARNESS: harness,
    TENDRIL_HUB_REPO: payload.repo,
    TENDRIL_HUB_ACTION: actionId,
    TENDRIL_HUB_CLAIM: claim,
  };
  for (const key of ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'TENDRIL_SESSION']) {
    delete env[key];
  }
  const child = spawn(executable, args, { cwd, env, detached: true, stdio: 'ignore' });
  let exit: { code: number | null; signal: NodeJS.Signals | null; at: number } | undefined;
  child.once('exit', (code, signal) => { exit = { code, signal, at: Date.now() }; });
  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    child.once('spawn', () => resolveSpawn());
    child.once('error', (err: unknown) => {
      const detail = errnoCode(err) ?? (err instanceof Error ? err.message : String(err));
      rejectSpawn(error('spawn_failed', `Could not start ${executable}: ${detail}.`));
    });
  });
  child.unref();
  return { pid: child.pid, exited: () => exit };
}

export async function waitForHubCheckIn(
  hub: { view(): Promise<{ hostActions: { id: string; status: string }[] }> },
  actionId: string,
  child: LaunchedHarness,
  { signal, timeoutMs = HUB_CHECK_IN_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    const action = (await hub.view()).hostActions.find(item => item.id === actionId);
    if (action?.status === 'connected') return;
    const exit = child.exited();
    if (exit && (exit.code !== 0 || exit.signal || Date.now() - exit.at >= 2000)) {
      throw error('exited_before_check_in', `Coding harness exited before checking in (${exit.signal ?? `exit ${exit.code}`}).`);
    }
    if (Date.now() >= deadline) {
      throw error('check_in_timeout', 'The session did not check in. Check the runner before requesting another launch.');
    }
    await delay(500, undefined, { signal });
  }
}
