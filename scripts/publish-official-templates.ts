#!/usr/bin/env node
/**
 * Publish canonical Tendriller official templates (`home`, `project-hub`, `session`, `desktop`,
 * `code-review`, `feature-run`, `release-ship`) as public `openRead` Template Tendrils
 * and emit a pinned `official-templates.json` manifest (URL + 64-hex `logId` + commit SHA).
 *
 * Usage:
 *   node scripts/publish-official-templates.ts --workspace /path/to/workspace [--templates home,project-hub] [--dry-run] [--out official-templates.json]
 *
 * Keeps the host application-neutral: uses the standard `tendril` CLI (`page init`,
 * `source push`, `page publish`) over each template's own `chronolog/source` repository.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const ROOT = resolve(import.meta.dirname, '..');

export interface OfficialTemplateSpec {
  id: string;
  slug: string;
  dir: string;
  title: string;
  workspaceCopy?: boolean;
}

export interface OfficialTemplateEntry {
  id: string;
  slug: string;
  tendrilId?: string | null;
  title: string;
  url: string;
  logId: string | null;
  branch?: string;
  version?: string | null;
  sourceCommit?: string | null;
  directoryUrl?: string;
  releaseUrl?: string;
}

const OFFICIAL_TEMPLATES: readonly OfficialTemplateSpec[] = Object.freeze([
  { id: 'home', slug: 'template-home', dir: 'docs/tutorial/templates/home', title: 'Official Home Template' },
  { id: 'project-hub', slug: 'template-project-hub', dir: 'docs/tutorial/templates/project-hub', title: 'Official Project Command Center Template' },
  { id: 'session', slug: 'template-session', dir: 'docs/tutorial/templates/session', title: 'Official Session Companion Template' },
  // An open Desktop page: its release makes the template's files public, so a Desktop any account
  // creates on the host takes them from the host unsent (docs/design/SHARED_OS_IMAGE.md#publication-files).
  // The kit ships the Desktop without its game payloads: the workspace takes the checkout's copy.
  { id: 'desktop', slug: 'template-desktop', dir: 'docs/tutorial/templates/desktop', title: 'Official Chronolog Desktop Template', workspaceCopy: true },
  { id: 'code-review', slug: 'template-code-review', dir: '.tendriller/templates/code-review', title: 'Official Code Review Template' },
  { id: 'feature-run', slug: 'template-feature-run', dir: '.tendriller/templates/feature-run', title: 'Official Feature Run Template' },
  { id: 'release-ship', slug: 'template-release-ship', dir: '.tendriller/templates/release-ship', title: 'Official Release Ship Template' },
]);

export function listOfficialTemplates(repoRoot: string = ROOT): Array<OfficialTemplateSpec & { absDir: string; exists: boolean }> {
  return OFFICIAL_TEMPLATES.map(item => ({
    ...item,
    absDir: resolve(repoRoot, item.dir),
    exists: existsSync(resolve(repoRoot, item.dir)),
  }));
}

export function buildOfficialTemplateManifest(
  entries: OfficialTemplateEntry[],
  { sourceCommit = null, generatedAt = new Date().toISOString() }: { sourceCommit?: string | null; generatedAt?: string } = {},
) {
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

/**
 * Put the checkout's copy of `tpl` in the workspace's templates/ (where `page new --template` and
 * `page sync-template` find it first after the repository's own) when the kit's built-in copy is
 * not the whole template (`workspaceCopy`). Returns whether it copied.
 */
export function syncWorkspaceTemplate(workspace: string, tpl: OfficialTemplateSpec, repoRoot: string = ROOT): boolean {
  if (!tpl.workspaceCopy) return false;
  const target = join(workspace, 'templates', tpl.id);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(dirname(target), { recursive: true });
  cpSync(resolve(repoRoot, tpl.dir), target, { recursive: true });
  return true;
}

export function officialTemplateCreateArgs(tpl: OfficialTemplateSpec): string[] {
  return ['page', 'new', tpl.slug, '--template', tpl.id, '--name', tpl.title,
    '--repo', ROOT, '--agent-handle', tpl.slug, '--access', 'read'];
}

export function readOfficialPageMetadata(workspace: string, slug: string): {
  id?: string;
  application?: { id?: string };
  page_url?: string;
  bare_url?: string;
  log_id?: string;
  version?: string;
} | null {
  const config = JSON.parse(readFileSync(join(workspace, 'tendriller.json'), 'utf8')) as { pages?: Record<string, { id?: string }> };
  const id = config.pages?.[slug]?.id;
  if (!id) return null;
  return JSON.parse(readFileSync(join(workspace, '.tendriller/pages', id, 'page.json'), 'utf8')) as {
    id?: string;
    application?: { id?: string };
    page_url?: string;
    bare_url?: string;
    log_id?: string;
    version?: string;
  };
}

function runTendril(workspace: string, args: string[]): string {
  return execFileSync('npx', ['tendril', ...args], {
    cwd: workspace,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    // A release job publishes read-only template pages and ends: it leaves no agent program behind.
    env: { ...process.env, TENDRIL_NO_AUTO_AGENT: '1' },
  }).trim();
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string' },
      templates: { type: 'string' },
      out: { type: 'string' },
      'register-origin': { type: 'string' },
      'admin-token': { type: 'string' },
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
  const published: OfficialTemplateEntry[] = [];
  for (const tpl of templates) {
    syncWorkspaceTemplate(workspace, tpl);
    if (!readOfficialPageMetadata(workspace, tpl.slug)) {
      runTendril(workspace, officialTemplateCreateArgs(tpl));
    } else {
      runTendril(workspace, ['page', 'sync-template', tpl.slug]);
      runTendril(workspace, ['page', 'publish', tpl.slug]);
    }
    const meta = readOfficialPageMetadata(workspace, tpl.slug);
    if (!meta?.application?.id || !meta.page_url) throw Error(`Missing initialized page metadata for ${tpl.slug}`);
    const entry: OfficialTemplateEntry = {
      id: tpl.id,
      slug: tpl.slug,
      tendrilId: meta.id || null,
      title: tpl.title,
      url: meta.bare_url || meta.page_url,
      logId: meta.log_id || meta.application?.id || null,
      branch: 'main',
      version: meta.version ?? null,
      sourceCommit,
    };
    const registerOrigin = values['register-origin']?.replace(/\/+$/u, '');
    const adminToken = values['admin-token'] || process.env.TENDRILLER_BROADCAST_ADMIN_TOKEN || '';
    if (registerOrigin && entry.tendrilId) {
      if (!adminToken) throw new Error('--register-origin requires --admin-token or TENDRILLER_BROADCAST_ADMIN_TOKEN');
      const regRes = await fetch(`${registerOrigin}/api/admin/templates`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          name: tpl.id,
          tendrilId: entry.tendrilId,
          logId: entry.logId,
          title: tpl.title,
          description: `Official Tendriller ${tpl.id} template`,
        }),
      });
      if (!regRes.ok) {
        const body = await regRes.text().catch(() => '');
        throw new Error(`Failed to register /templates/${tpl.id} at ${registerOrigin} (${regRes.status}): ${body}`);
      }
      entry.directoryUrl = `${registerOrigin}/templates/${tpl.id}`;
      entry.releaseUrl = `${registerOrigin}/templates/${tpl.id}/_tendril/upstream/release`;
    }
    published.push(entry);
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
