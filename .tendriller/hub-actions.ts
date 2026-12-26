// Programmable per-repo host-machine actions for `tendril hub runner` in this repository.
// Keeps host machine automation cleanly outside Tendriller's core server & runtime.
//
// Supported hooks: `spawn_session`, `start_review`, `scan_worktrees`, `custom`.
// Every action except `scan_worktrees` is enforced human-only by the `project-hub` reducer.
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

export interface HubActionPayload {
  repo?: string;
  branch?: string;
  worktree?: boolean;
  harness?: string;
  handle?: string;
  channel?: string;
  prompt?: string;
  target?: string;
  cwd?: string;
  [key: string]: unknown;
}

export interface HubActionContext {
  baseDir: string;
  launchHarness: (options: HubActionPayload & { cwd: string }) => unknown;
}

export const actions = {
  /** Launch a new coding session in a dedicated git worktree when `branch` is specified. */
  async spawn_session(payload: HubActionPayload, { baseDir, launchHarness }: HubActionContext): Promise<unknown> {
    const repoDir = payload.repo && existsSync(resolve(baseDir, '..', payload.repo))
      ? resolve(baseDir, '..', payload.repo)
      : baseDir;
    let cwd = repoDir;
    if (payload.branch && payload.worktree !== false) {
      const safeName = String(payload.branch).replace(/[^a-zA-Z0-9._-]+/g, '-');
      const wtDir = join(resolve(repoDir, '..'), `${payload.repo || 'tendriller'}-wt`, safeName);
      if (!existsSync(wtDir)) {
        try {
          execFileSync('git', ['worktree', 'add', '-b', payload.branch, wtDir], { cwd: repoDir, stdio: 'ignore' });
          cwd = wtDir;
        } catch {
          try {
            execFileSync('git', ['worktree', 'add', wtDir, payload.branch], { cwd: repoDir, stdio: 'ignore' });
            cwd = wtDir;
          } catch { /* fall back to repoDir */ }
        }
      } else {
        cwd = wtDir;
      }
    }
    return launchHarness({ ...payload, cwd });
  },

  /** Kick off a cross-harness review pre-wired to a dedicated `#review-*` channel. */
  async start_review(payload: HubActionPayload, { baseDir, launchHarness }: HubActionContext): Promise<unknown> {
    const repoDir = payload.repo && existsSync(resolve(baseDir, '..', payload.repo))
      ? resolve(baseDir, '..', payload.repo)
      : baseDir;
    return launchHarness({
      harness: payload.harness ?? 'codex',
      handle: payload.handle ?? 'codex-review',
      channel: payload.channel ?? `review-${payload.handle ?? 'audit'}`,
      prompt: payload.prompt ?? `Review ${payload.branch || payload.target || 'current changes'} and post findings to the Project Hub channel.`,
      cwd: repoDir,
    });
  },
};
