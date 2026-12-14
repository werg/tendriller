// The Git remote helper (bin/git-remote-tendril.mjs loads it after the Node check) for `tendril://...`, `tendril::...`, and `remote.<name>.vcs = tendril`.
import { execFileSync } from 'node:child_process';
import { openWorkspace, findWorkspace } from './workspace.mjs';
import { attachPage } from './agent.mjs';
import { withSession } from './session.mjs';
import { runGitRemoteHelper } from './source-git.mjs';
import { publishFromCommit } from './templates.mjs';

const remoteName = process.argv[2] || 'origin';
const remoteUrl = process.argv[3] || remoteName;

if (!remoteUrl) {
  process.stderr.write('Usage: git-remote-tendril <remote-name> [<tendril://... | https://...>]\n');
  process.exit(2);
}

const clean = url => String(url ?? '').replace(/[?#].*$/su, '').replace(/\/+$/u, '');
const pageIdFromUrl = url => {
  const m = /\/t\/([a-z2-7]{12})(?:\/|$)/u.exec(clean(url));
  return m ? m[1] : null;
};

/** Read `tendril.workspace` from the local Git repo config (works for clones outside the workspace). */
function configuredWorkspaceRoot() {
  try {
    const out = execFileSync('git', ['config', '--get', 'tendril.workspace'], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).trim();
    return out || null;
  } catch { return null; }
}

/** Resolve workspace root: env -> ancestor search -> local git config `tendril.workspace`. */
function discoverWorkspaceRoot() {
  if (process.env.TENDRIL_WORKSPACE) return process.env.TENDRIL_WORKSPACE;
  return findWorkspace({ cwd: process.cwd() }) || configuredWorkspaceRoot() || null;
}

/** Find a local workspace page matching `target` (slug, id, page_url, bare_url, open_url, or /t/<id>). */
async function matchWorkspacePage(workspace, target) {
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

/**
 * A page URL outside every workspace page: reading it means opening its page log as an anonymous
 * visitor, which the page log does not offer yet (anonymous public read). Fails without fetching.
 */
/**
 * A page outside the workspace: read its public log without signing in (`openPublicSource`, which
 * verifies what it is served and starts from the page's newest checkpoint). Fetch and clone only;
 * pushing needs a page of the workspace.
 */
async function withPublicPage(rawUrl, fn) {
  const { openPublicSource } = await import('@tendriller/core/log-public-source');
  let opened;
  try {
    opened = await openPublicSource(rawUrl);
  } catch (error) {
    if (error?.code === 'PUBLIC_LOG_PRIVATE') {
      throw Object.assign(new Error(`${clean(rawUrl)} is a private page and not one of this workspace's: ask its owner to grant this agent, then clone from the workspace.`), { code: 'page_private' });
    }
    throw error;
  }
  try { return await fn(opened.session, { slug: null, workspaceRoot: null, publicRead: true }); } finally { await opened.close(); }
}

try {
  let activeWorkspaceRoot = null;
  await runGitRemoteHelper({
    remoteName,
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
    async onPublish({ session, repo, branch, commitSha }) {
      if (!activeWorkspaceRoot) throw new Error('Publishing requires a workspace page.');
      const workspace = await openWorkspace({ root: activeWorkspaceRoot });
      const target = (await import('./source-git.mjs')).parseTendrilRemoteUrl(remoteUrl);
      const slug = await matchWorkspacePage(workspace, target);
      if (!slug) throw new Error('Cannot publish to a remote that is not in this workspace.');
      return publishFromCommit(workspace, slug, { session, repo, branch, commitSha });
    },
    async withTargetSession(target, fn) {
      const root = discoverWorkspaceRoot();
      if (root) {
        const workspace = await openWorkspace({ root });
        const slug = await matchWorkspacePage(workspace, target);
        if (slug) {
          activeWorkspaceRoot = workspace.root;
          return withSession(options => attachPage(workspace, slug, options), ({ session }) => fn(session, { slug, workspaceRoot: workspace.root }));
        }
      }
      if (target.kind === 'url') return withPublicPage(target.url, fn);
      if (!root) {
        throw Object.assign(new Error('No Tendriller workspace found (checked TENDRIL_WORKSPACE, parent folders, and `git config tendril.workspace`). Run from inside a workspace, set TENDRIL_WORKSPACE, or use `tendril git ...`.'), { code: 'workspace_required' });
      }
      throw Object.assign(new Error(`Page "${target.slug}" was not found in workspace ${root}. Run \`tendril page list\` to see registered pages.`), { code: 'page_unknown' });
    },
  });
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error);
  process.stderr.write(`git-remote-tendril: ${msg}\n`);
  process.exit(1);
}
