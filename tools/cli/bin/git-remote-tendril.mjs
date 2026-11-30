#!/usr/bin/env node
// Git remote helper for `tendril://...`, `tendril::...`, and `remote.<name>.vcs = tendril`.
import { execFileSync } from 'node:child_process';
import { openWorkspace, findWorkspace } from '../lib/workspace.mjs';
import { attachPage } from '../lib/agent.mjs';
import { withSession } from '../lib/session.mjs';
import { runGitRemoteHelper } from '../lib/source-git.mjs';
import { publishFromCommit } from '../lib/templates.mjs';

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
 * Open an ephemeral read-only Chronolog session against a public `openRead` page URL as a viewer:
 * `GET _tendril/application?bootstrap=1` for the genesis, then `readPublicPage` (the host's state
 * snapshot when the session can adopt it, and one host round that fetches newer ops by sync-v3
 * and archived ones from history segments), with source trees and blobs read from the
 * `_tendril/cas` mirror (`casMirrorContentSource`). Needs neither a workspace nor `tendril agent run`.
 */
async function withPublicReadOnlySession(rawUrl, fn) {
  const baseUrl = `${clean(rawUrl)}/`;
  const origin = new URL(baseUrl).origin;
  const appUrl = new URL('_tendril/application?bootstrap=1', baseUrl).href;
  const res = await fetch(appUrl, { headers: { Accept: 'application/json' } });
  if (res.status === 401 || res.status === 403) {
    throw Object.assign(new Error(`${clean(rawUrl)} is private or not granted to this workspace. Fork it (\`tendril page fork\`) or ask its owner to grant this agent, then retry.`), { code: 'page_not_granted' });
  }
  if (!res.ok) {
    throw Object.assign(new Error(`Could not bootstrap ${clean(rawUrl)} (HTTP ${res.status}).`), { code: 'public_bootstrap_failed' });
  }
  const metadata = await res.json();
  if (!metadata?.genesis) {
    throw Object.assign(new Error(`${clean(rawUrl)} has not been initialized yet.`), { code: 'application_uninitialized' });
  }
  const [{ createApplicationSession, MemoryBytesStore, openApplicationDevice }, { createCasMirrorClient }, { authorityRecordBytes }, { casMirrorContentSource }, { createPeersClient }, { readPublicPage }] = await Promise.all([
    import('@chronolog/peer-session'),
    import('@chronolog/peer-session/mirror'),
    import('@tendriller/core/authority'),
    import('@tendriller/core/source'),
    import('@tendriller/core/peers'),
    import('@tendriller/core/participation'),
  ]);
  const genesisBytes = authorityRecordBytes(metadata.genesis, 1024 * 1024);
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const controlCas = Array.isArray(metadata.controlCas)
    ? metadata.controlCas.map(c => ({ hash: c.hash, bytes: authorityRecordBytes(c.bytes, 4 * 1024 * 1024), partition: 'public' }))
    : [];
  const session = await createApplicationSession({ device, genesis: genesisBytes, casNodes: controlCas });
  // Source trees and blobs are public content the page's CAS mirror serves (bootstrap carries
  // control CAS only).
  session.content.attachSource('tendril-cas-mirror', casMirrorContentSource(createCasMirrorClient(new URL('_tendril/', baseUrl).href)));
  try {
    if (session.genesis?.privateLog) {
      throw Object.assign(new Error(`${clean(rawUrl)} is a private encrypted page. Join or fork it in a Tendriller workspace first.`), { code: 'page_not_granted' });
    }
    const withOrigin = (url, init = {}) => fetch(url, { ...init, headers: { ...(init.headers ?? {}), Origin: origin } });
    const peers = createPeersClient({
      base: new URL('_tendril', baseUrl).href,
      fetch: withOrigin,
      request: async (path, { method = 'GET', body, signal } = {}) => {
        const reply = await withOrigin(new URL(`_tendril/${path}`, baseUrl).href, {
          method, ...(signal ? { signal } : {}),
          ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
        });
        if (!reply.ok) throw Object.assign(new Error(`HTTP ${reply.status} for ${path}`), { code: 'public_read_failed' });
        return reply.json();
      },
    });
    try {
      await readPublicPage(session, peers);
    } catch (error) {
      // A failed read must fail the fetch: control ops alone would list a stale or empty repository.
      throw Object.assign(new Error(`Could not sync ${clean(rawUrl)}: ${error?.message ?? error}`), { code: 'public_sync_failed' });
    }
    return await fn(session, { readOnly: true, url: clean(rawUrl) });
  } finally {
    await session.close();
  }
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
      const target = (await import('../lib/source-git.mjs')).parseTendrilRemoteUrl(remoteUrl);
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
      if (target.kind === 'url') {
        return withPublicReadOnlySession(target.url, fn);
      }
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
