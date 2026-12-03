#!/usr/bin/env node
/**
 * Publish canonical Tendriller official templates (`home`, `project-hub`, `session`,
 * `code-review`, `feature-run`, `release-ship`) as public `openRead` Template Tendrils
 * and emit a pinned `official-templates.json` manifest (URL + 64-hex `logId` + commit SHA).
 *
 * Usage:
 *   node scripts/publish-official-templates.mjs --workspace /path/to/workspace [--templates home,project-hub] [--dry-run] [--out official-templates.json]
 *
 * Keeps the host application-neutral: uses the standard `tendril` CLI (`page init`,
 * `source push`, `page publish`) over each template's own `chronolog/source` repository.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const ROOT = resolve(import.meta.dirname, '..');
const OFFICIAL_TEMPLATES = Object.freeze([
  { id: 'home', slug: 'template-home', dir: 'docs/tutorial/templates/home', title: 'Official Home Template' },
  { id: 'project-hub', slug: 'template-project-hub', dir: 'docs/tutorial/templates/project-hub', title: 'Official Project Command Center Template' },
  { id: 'session', slug: 'template-session', dir: 'docs/tutorial/templates/session', title: 'Official Session Companion Template' },
  { id: 'code-review', slug: 'template-code-review', dir: '.tendriller/templates/code-review', title: 'Official Code Review Template' },
  { id: 'feature-run', slug: 'template-feature-run', dir: '.tendriller/templates/feature-run', title: 'Official Feature Run Template' },
  { id: 'release-ship', slug: 'template-release-ship', dir: '.tendriller/templates/release-ship', title: 'Official Release Ship Template' },
]);

export function listOfficialTemplates(repoRoot = ROOT) {
  return OFFICIAL_TEMPLATES.map(item => ({
    ...item,
    absDir: resolve(repoRoot, item.dir),
    exists: existsSync(resolve(repoRoot, item.dir)),
  }));
}

export function buildOfficialTemplateManifest(entries, { sourceCommit = null, generatedAt = new Date().toISOString() } = {}) {
  return {
    format: 'tendriller-official-templates/v1',
    generatedAt,
    ...(sourceCommit ? { sourceCommit } : {}),
    templates: Object.fromEntries(entries.map(e => [e.id, {
      slug: e.slug,
      title: e.title,
      url: e.url,
      logId: e.logId,
      branch: e.branch || 'main',
      version: e.version ?? null,
      sourceCommit: e.sourceCommit ?? sourceCommit ?? null,
    }])),
  };
}

function runTendril(workspace, args) {
  return execFileSync('npx', ['tendril', ...args], {
    cwd: workspace,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function main() {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string' },
      templates: { type: 'string' },
      out: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  const selectedIds = values.templates
    ? new Set(values.templates.split(',').map(s => s.trim()).filter(Boolean))
    : null;
  const templates = listOfficialTemplates(ROOT).filter(t => t.exists && (!selectedIds || selectedIds.has(t.id)));
  const sourceCommit = (() => {
    try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { return null; }
  })();

  if (values['dry-run'] || !values.workspace) {
    const plan = templates.map(t => ({
      id: t.id,
      slug: t.slug,
      title: t.title,
      dir: t.dir,
      sourceCommit,
      dryRun: true,
    }));
    console.log(JSON.stringify({ dryRun: true, count: plan.length, templates: plan }, null, 2));
    return;
  }

  const workspace = resolve(values.workspace);
  const published = [];
  for (const tpl of templates) {
    const pageMetaPath = join(workspace, '.tendriller/pages', `${tpl.slug}.json`);
    if (!existsSync(pageMetaPath)) {
      runTendril(workspace, [
        'page', 'init', tpl.slug,
        '--template', tpl.id,
        '--title', tpl.title,
        '--visibility', 'public-read',
      ]);
    } else {
      runTendril(workspace, ['page', 'sync-template', tpl.slug]);
    }
    const meta = JSON.parse(readFileSync(pageMetaPath, 'utf8'));
    published.push({
      id: tpl.id,
      slug: tpl.slug,
      title: tpl.title,
      url: meta.bare_url || meta.page_url,
      logId: meta.log_id || meta.application?.id || null,
      branch: 'main',
      version: meta.version ?? null,
      sourceCommit,
    });
  }
  const manifest = buildOfficialTemplateManifest(published, { sourceCommit });
  if (values.out) {
    const outPath = resolve(values.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }
  console.log(JSON.stringify(manifest, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
