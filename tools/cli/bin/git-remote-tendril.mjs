#!/usr/bin/env node
// Git remote helper for `tendril://...` URLs (`git clone|fetch|push tendril://...`).
import { openWorkspace } from '../lib/workspace.mjs';
import { attachPage } from '../lib/agent.mjs';
import { withSession } from '../lib/session.mjs';
import { runGitRemoteHelper } from '../lib/source-git.mjs';

const [, , remoteName = 'origin', remoteUrl = ''] = process.argv;

if (!remoteUrl) {
  process.stderr.write('Usage: git-remote-tendril <remote-name> <tendril://...>\n');
  process.exit(2);
}

await runGitRemoteHelper({
  remoteName,
  remoteUrl,
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  async withTargetSession(target, fn) {
    const workspaceRoot = process.env.TENDRIL_WORKSPACE || process.cwd();
    const workspace = await openWorkspace({ cwd: workspaceRoot });
    let slug = target.kind === 'workspace-page' ? target.slug : null;
    if (target.kind === 'url') {
      const desc = await workspace.describe?.().catch(() => null);
      const list = desc?.pages ?? [];
      const clean = u => String(u ?? '').replace(/\/+$/u, '');
      const matched = list.find(p => clean(p.page_url) === clean(target.url));
      if (!matched) {
        throw new Error(`No local workspace page matches ${target.url}. Run from the workspace owning that page or fork it first.`);
      }
      slug = matched.slug;
    }
    if (!slug) throw new Error(`Unsupported tendril remote target: ${remoteUrl}`);
    return withSession(options => attachPage(workspace, slug, options), ({ session }) => fn(session));
  },
});
