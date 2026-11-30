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

const clean = url => String(url ?? '').replace(/[?#].*$/su, '').replace(/\/+$/u, '');

/**
 * The workspace page a remote names: a slug or id, or a page URL of this workspace, or a page of
 * another account that was granted to this agent (registered on first use under its id).
 */
async function resolvePage(workspace, target) {
  if (target.kind === 'workspace-page') return target.slug;
  for (const { slug } of await workspace.pages()) {
    const page = await workspace.page(slug).catch(() => null);
    if (page && clean(page.page_url) === clean(target.url)) return slug;
  }
  const client = await workspace.client();
  for await (const page of client.pages.all()) {
    if (clean(page.page_url) !== clean(target.url)) continue;
    await workspace.page(page.id).catch(error => error.code === 'page_unknown' ? workspace.registerPage(page.id, page) : Promise.reject(error));
    return page.id;
  }
  throw Object.assign(new Error(`${clean(target.url)} is not a page of this workspace or granted to this agent. Fork it (tendril page fork) or ask its owner to grant this agent, then retry.`), { code: 'page_not_granted' });
}

await runGitRemoteHelper({
  remoteName,
  remoteUrl,
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  async withTargetSession(target, fn) {
    const workspace = await openWorkspace({ root: process.env.TENDRIL_WORKSPACE || undefined });
    const slug = await resolvePage(workspace, target);
    return withSession(options => attachPage(workspace, slug, options), ({ session }) => fn(session));
  },
});
