// The Git remote helper (bin/git-remote-tendril.mjs loads it after the Node check) for `tendril://...`, `tendril::...`, and `remote.<name>.vcs = tendril`.
import { execFileSync } from 'node:child_process';
import { attachPage } from './agent.ts';
import { publishFromCommit } from './page-publish.ts';
import { withSession } from './session.ts';
import type { RemoteTarget } from './source-git.ts';
import { runGitRemoteHelper, stageGitRelease } from './source-git.ts';
import type { Workspace } from './workspace.ts';
import { findWorkspace, openWorkspace } from './workspace.ts';

const remoteName = process.argv[2] || 'origin';
const remoteUrl = process.argv[3] || remoteName;

if (!remoteUrl) {
  process.stderr.write('Usage: git-remote-tendril <remote-name> [<tendril://... | https://...>]\n');
  process.exit(2);
}

const clean = (url: string | null | undefined) => String(url ?? '').replace(/[?#].*$/su, '').replace(/\/+$/u, '');
const pageIdFromUrl = (url: string) => {
  const m = /\/t\/([a-z2-7]{12})(?:\/|$)/u.exec(clean(url));
  return m ? m[1] : null;
};

/** Read `tendril.workspace` from the local Git repo config (works for clones outside the workspace). */
function configuredWorkspaceRoot(): string | null {
  try {
    const out = execFileSync('git', ['config', '--get', 'tendril.workspace'], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).trim();
    return out || null;
  } catch { return null; }
}

/** Resolve workspace root: env -> ancestor search -> local git config `tendril.workspace`. */
function discoverWorkspaceRoot(): string | null {
  if (process.env.TENDRIL_WORKSPACE) return process.env.TENDRIL_WORKSPACE;
  return findWorkspace({ cwd: process.cwd() }) || configuredWorkspaceRoot() || null;
}

/** Find a local workspace page matching `target` (slug, id, page_url, bare_url, open_url, or /t/<id>). */
async function matchWorkspacePage(
  workspace: Workspace,
  target: Exclude<RemoteTarget, { kind: 'chronolog' }>,
): Promise<string | null> {
  if (target.kind === 'workspace-page') {
    const page = await workspace.page(target.slug);
    return page.slug;
  }
  const want = clean(target.url);
  const wantId = pageIdFromUrl(want);
  for (const { slug } of await workspace.pages()) {
    const page = await workspace.page(slug).catch(() => null);
    if (!page) continue;
    if (clean(page.page_url) === want || clean(page.bare_url) === want || clean(page.open_url) === want || (wantId && page.id === wantId)) {
      return slug;
    }
  }
  return null;
}

type RunOnSession = Parameters<Parameters<typeof runGitRemoteHelper>[0]['withTargetSession']>[1];
type TargetSession = Parameters<RunOnSession>[0];

/**
 * A page outside the workspace: read its public log without signing in (`openPublicSource`, which
 * verifies what it is served and starts from the page's newest checkpoint). Fetch and clone only;
 * pushing needs a page of the workspace.
 */
async function withPublicPage(rawUrl: string, fn: RunOnSession, logId?: string) {
  const { openPublicSource } = await import('@tendriller/core/log-public-source');
  let opened;
  try {
    opened = await openPublicSource(rawUrl, logId ? { logId } : {});
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'PUBLIC_LOG_PRIVATE') {
      throw Object.assign(
        new Error(`${clean(rawUrl)} is a private page and not one of this workspace's: ask its owner to grant this agent, then clone from the workspace.`),
        { code: 'page_private' },
      );
    }
    throw error;
  }
  try {
    // Read-only public session satisfies the read subset of TargetSession.
    return await fn(opened.session as unknown as TargetSession, { slug: null, workspaceRoot: null, readOnly: true });
  } finally {
    await opened.close();
  }
}

try {
  let activeWorkspaceRoot: string | null = null;
  let activeSlug: string | null = null;
  await runGitRemoteHelper({
    remoteUrl,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    async onCloning() {
      if (!activeWorkspaceRoot) return;
      execFileSync('git', ['config', 'tendril.workspace', activeWorkspaceRoot], { stdio: 'ignore' });
      // Ensure conflict refs are fetched automatically on subsequent `git fetch`.
      try {
        const existing = execFileSync('git', ['config', '--get-all', `remote.${remoteName}.fetch`], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
        if (!existing.includes('refs/conflicts/*')) {
          execFileSync('git', ['config', '--add', `remote.${remoteName}.fetch`, `+refs/conflicts/*:refs/remotes/${remoteName}/conflicts/*`], { stdio: 'ignore' });
        }
      } catch { /* best-effort */ }
    },
    async onPublish({ session, repo, branch, commitSha, runCommitScripts }) {
      if (!activeWorkspaceRoot || !activeSlug) throw new Error('Publishing requires a workspace page.');
      const workspace = await openWorkspace({ root: activeWorkspaceRoot });
      return publishFromCommit(workspace, activeSlug, { session, repo, branch, commitSha, runCommitScripts });
    },
    async onStage({ session, stream, entries }) {
      await stageGitRelease(session, stream, entries);
    },
    async withTargetSession(target, fn) {
      const root = discoverWorkspaceRoot();
      if (root) {
        const workspace = await openWorkspace({ root });
        const run = (slug: string, session: TargetSession) => {
          activeWorkspaceRoot = workspace.root;
          activeSlug = slug;
          return fn(session, { slug, workspaceRoot: workspace.root });
        };
        if (target.kind === 'chronolog') {
          // Ask already-open owners directly. This works when their host is offline and avoids
          // trusting a URL lookup or matching the page's application ID against a log ID.
          for (const { slug } of await workspace.pages()) {
            const attached = await attachPage(workspace, slug).catch((error: unknown) => {
              if ((error as { code?: string } | null)?.code === 'OWNER_UNREACHABLE') return null;
              throw error;
            });
            if (!attached) continue;
            const found = await withSession(async () => attached, async ({ session }) => {
              const details = (await session.extensions.call('source.meta')) as { logId?: string } | null;
              if (details?.logId !== target.logId) return false;
              await run(slug, session);
              return true;
            });
            if (found) return;
          }
        } else {
          const slug = await matchWorkspacePage(workspace, target);
          if (slug) return withSession(options => attachPage(workspace, slug, options), ({ session }) => run(slug, session));
        }
      }
      if (target.kind === 'url') return withPublicPage(target.url, fn);
      if (target.kind === 'chronolog' && target.transport === 'https' && target.hostUrl) {
        return withPublicPage(target.hostUrl, fn, target.logId);
      }
      if (target.kind === 'chronolog') {
        throw Object.assign(
          new Error(`No running workspace owner holds Chronolog log ${target.logId}. Open its page with the workspace agent, then retry.`),
          { code: 'chronolog_log_unavailable' },
        );
      }
      if (!root) {
        throw Object.assign(
          new Error('No Tendriller workspace found (checked TENDRIL_WORKSPACE, parent folders, and `git config tendril.workspace`). Run from inside a workspace, set TENDRIL_WORKSPACE, or use `tendril git ...`.'),
          { code: 'workspace_required' },
        );
      }
      throw Object.assign(
        new Error(`Page "${target.slug}" was not found in workspace ${root}. Run \`tendril page list\` to see registered pages.`),
        { code: 'page_unknown' },
      );
    },
  });
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error);
  process.stderr.write(`git-remote-tendril: ${msg}\n`);
  process.exit(1);
}
