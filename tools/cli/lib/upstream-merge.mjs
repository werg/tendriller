/**
 * Phase 3: Multi-hop template propagation & agent-assisted 3-way upstream merge
 * into Published Branch Views (`P~upgrade-upstream/`).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** @typedef {import('@tendriller/core/upstream').UpstreamSpec} UpstreamSpec */
/** A workspace page that may take a template's changes. @typedef {{ slug: string, title: string, pageUrl: string | null, upstream: UpstreamSpec | null }} PageNode */

function git(/** @type {string} */ cwd, /** @type {string[]} */ args, env = process.env) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tryGit(/** @type {string} */ cwd, /** @type {string[]} */ args, env = process.env) {
  try {
    return { ok: true, stdout: git(cwd, args, env), stderr: '' };
  } catch (thrown) {
    const err = /** @type {{ stdout?: unknown, stderr?: unknown, message?: unknown } | null | undefined} */ (thrown);
    return {
      ok: false,
      stdout: String(err?.stdout ?? ''),
      stderr: String(err?.stderr ?? err?.message ?? ''),
    };
  }
}

/**
 * Inspect workspace pages to build a multi-hop downstream propagation graph from `templateSlug`
 * (or a template URL), classifying each downstream page.
 */
export async function analyzeTemplatePropagation(/** @type {import('./workspace.mjs').Workspace} */ workspace, /** @type {string} */ templateSlugOrUrl, { fetcher = globalThis.fetch } = {}) {
  const { inspectUpstream, normalizeUpstreamSpec } = await import('@tendriller/core/upstream');
  const pagesRoot = join(workspace.root, 'pages');
  const entries = existsSync(pagesRoot)
    ? readdirSync(pagesRoot, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()
    : [];

  /** @type {PageNode[]} */
  const nodes = [];
  const byUrl = new Map();
  const bySlug = new Map();
  for (const slug of entries) {
    const manifestPath = join(pagesRoot, slug, 'tendril.json');
    if (!existsSync(manifestPath)) continue;
    /** @type {{ title?: string, upstream?: unknown, upstreamUrl?: string }} */
    let manifest;
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { continue; }
    const rawUp = (Array.isArray(manifest.upstream) ? null : manifest.upstream) || (manifest.upstreamUrl ? { url: manifest.upstreamUrl } : null);
    const upstream = rawUp ? normalizeUpstreamSpec(rawUp) : null;
    const pageId=workspace.config.pages?.[slug]?.id;
    const pageMetaPath = pageId?join(workspace.root,'.tendriller/pages',pageId,'page.json'):null;
    let pageUrl = null;
    if (pageMetaPath && existsSync(pageMetaPath)) {
      try {
        const meta = JSON.parse(readFileSync(pageMetaPath, 'utf8'));
        pageUrl = meta.bare_url || meta.page_url || null;
      } catch { /* optional */ }
    }
    const item = { slug, title: manifest.title || slug, pageUrl, upstream };
    nodes.push(item);
    bySlug.set(slug, item);
    if (pageUrl) byUrl.set(pageUrl.replace(/\/+$/u, ''), item);
  }

  const rootNode = bySlug.get(templateSlugOrUrl) ?? null;
  const rootTargetUrl = (rootNode?.pageUrl || (templateSlugOrUrl.startsWith('http') ? templateSlugOrUrl : null))?.replace(/\/+$/u, '') || null;

  // BFS multi-hop downstream discovery: Official Template -> Team Template -> Personal/Project Page
  const downstream = [];
  /** @type {{ node: PageNode, parent: string, hop: number }[]} */
  const queue = [];
  const seen = new Set();
  const targetMatchers = new Set([templateSlugOrUrl]);
  if (rootTargetUrl) targetMatchers.add(rootTargetUrl);

  const enqueueChildren = (/** @type {string} */ parentSlug, /** @type {string | null} */ parentUrl, /** @type {number} */ hop) => {
    for (const node of nodes) {
      if (seen.has(node.slug) || node.slug === templateSlugOrUrl) continue;
      const upUrl = node.upstream?.url?.replace(/\/+$/u, '') || null;
      const matches = (upUrl && parentUrl && upUrl === parentUrl)
        || (node.upstream?.name && node.upstream.name === parentSlug)
        || (upUrl && targetMatchers.has(upUrl) && hop === 1);
      if (matches) {
        seen.add(node.slug);
        queue.push({ node, parent: parentSlug, hop });
      }
    }
  };
  enqueueChildren(templateSlugOrUrl, rootTargetUrl, 1);

  while (queue.length) {
    const { node, parent, hop } = /** @type {(typeof queue)[number]} the queue is not empty */ (queue.shift());
    let inspection = null;
    if (node.upstream) {
      try {
        inspection = await inspectUpstream(null, { upstream: node.upstream, fetcher });
      } catch (err) {
        inspection = { status: 'error', fastForwardEligible: false, error: /** @type {{ message?: string } | null | undefined} */ (err)?.message || String(err) };
      }
    }
    const recommendedAction = inspection?.fastForwardEligible
      ? 'fast-forward-in-browser'
      : inspection?.status === 'diverged'
        ? `tendril source merge-upstream ${node.slug} --preview-branch upgrade-upstream --publish-preview`
        : inspection?.status === 'up-to-date'
          ? 'none'
          : 'inspect';
    downstream.push({
      slug: node.slug,
      title: node.title,
      parent,
      hop,
      upstreamUrl: node.upstream?.url ?? null,
      status: inspection?.status ?? 'untracked',
      fastForwardEligible: Boolean(inspection?.fastForwardEligible),
      ahead: inspection?.ahead ?? 0,
      behind: inspection?.behind ?? 0,
      recommendedAction,
    });
    enqueueChildren(node.slug, node.pageUrl?.replace(/\/+$/u, '') || null, hop + 1);
  }

  return {
    template: templateSlugOrUrl,
    templateUrl: rootTargetUrl,
    downstreamCount: downstream.length,
    downstream,
  };
}

/**
 * Perform a 3-way Git merge from an upstream template Tendril (or Git URL) into a preview branch
 * (`upgrade-upstream`), reporting clean merge vs conflicts for agent resolution.
 */
/** @param {{ originGitUrl: string, upstreamGitUrl: string, baseBranch?: string, upstreamBranch?: string, previewBranch?: string,
 *   dryRun?: boolean, keepWorkdirOnConflict?: boolean, env?: NodeJS.ProcessEnv }} request */
export async function mergeUpstreamInGit({
  originGitUrl,
  upstreamGitUrl,
  baseBranch = 'main',
  upstreamBranch = 'main',
  previewBranch = 'upgrade-upstream',
  dryRun = false,
  keepWorkdirOnConflict = true,
  env = process.env,
}) {
  const workdir = mkdtempSync(join(tmpdir(), 'tendril-upstream-merge-'));
  let keepDir = false;
  try {
    git(workdir, ['init', '-b', baseBranch], env);
    git(workdir, ['config', 'user.name', 'Tendriller Upstream Agent'], env);
    git(workdir, ['config', 'user.email', 'agent@tendriller.local'], env);
    git(workdir, ['remote', 'add', 'origin', originGitUrl], env);
    git(workdir, ['remote', 'add', 'upstream', upstreamGitUrl], env);

    git(workdir, ['fetch', 'origin', baseBranch], env);
    git(workdir, ['checkout', '-B', previewBranch, `origin/${baseBranch}`], env);
    git(workdir, ['fetch', 'upstream', upstreamBranch], env);

    const counts = git(workdir, ['rev-list', '--left-right', '--count', `${previewBranch}...upstream/${upstreamBranch}`], env);
    const [aheadStr, behindStr] = counts.split(/\s+/u);
    const ahead = Number(aheadStr || 0);
    const behind = Number(behindStr || 0);
    const localSha = git(workdir, ['rev-parse', previewBranch], env);
    const upstreamSha = git(workdir, ['rev-parse', `upstream/${upstreamBranch}`], env);

    if (behind === 0) {
      return {
        status: 'up-to-date',
        ahead,
        behind,
        localSha,
        upstreamSha,
        previewBranch,
        pushed: false,
      };
    }

    const mergeRes = tryGit(workdir, ['merge', '--no-edit', '--allow-unrelated-histories', `upstream/${upstreamBranch}`], env);
    if (!mergeRes.ok) {
      const conflictOut = tryGit(workdir, ['diff', '--name-only', '--diff-filter=U'], env).stdout;
      const conflicts = conflictOut ? conflictOut.split('\n').map(s => s.trim()).filter(Boolean) : [];
      if (keepWorkdirOnConflict && !dryRun) keepDir = true;
      return {
        status: 'conflicts',
        ahead,
        behind,
        localSha,
        upstreamSha,
        previewBranch,
        conflicts,
        ...(keepDir ? { workdir } : {}),
        stderr: mergeRes.stderr.trim(),
        next: `Resolve ${conflicts.length} conflicted file(s), commit, and run: git push -o publish origin ${previewBranch}`,
      };
    }

    const mergedSha = git(workdir, ['rev-parse', 'HEAD'], env);
    const fastForward = ahead === 0;
    if (dryRun) {
      return {
        status: fastForward ? 'fast-forward-ready' : 'merge-clean',
        dryRun: true,
        ahead,
        behind,
        localSha,
        upstreamSha,
        mergedSha,
        previewBranch,
        pushed: false,
      };
    }

    git(workdir, ['push', 'origin', `${previewBranch}:refs/heads/${previewBranch}`], env);
    return {
      status: fastForward ? 'fast-forward-merged' : 'merged-preview',
      ahead,
      behind,
      localSha,
      upstreamSha,
      mergedSha,
      previewBranch,
      pushed: true,
    };
  } finally {
    if (!keepDir) rmSync(workdir, { recursive: true, force: true });
  }
}

/** Update or write `upstream` metadata inside a local page's `tendril.json`. */
export async function updateLocalManifestUpstream(/** @type {string} */ pageDir, /** @type {Record<string, unknown>} */ upstreamPatch) {
  const { normalizeUpstreamSpec } = await import('@tendriller/core/upstream');
  const manifestPath = join(pageDir, 'tendril.json');
  const existing = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : { format: 'tendriller-page/v1', name: dirname(pageDir) };
  if (Array.isArray(existing.upstream)) throw Object.assign(new Error('This page builds on a list of upstreams; use `tendril source upstreams <slug> add|update|remove`.'), { code: 'upstream_list_tracked' });
  const merged = {
    ...(existing.upstream && typeof existing.upstream === 'object' ? existing.upstream : {}),
    ...upstreamPatch,
    updatedAt: Date.now(),
  };
  const normalized = normalizeUpstreamSpec(merged);
  if (!normalized) throw new Error('Invalid upstream configuration: an HTTPS URL is required.');
  const next = { ...existing, upstreamUrl: normalized.url, upstream: normalized };
  writeFileSync(manifestPath, JSON.stringify(next, null, 2) + '\n');
  return normalized;
}
