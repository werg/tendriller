// Host-machine actions for the native Project Hub Site Copy Editor (`.tendriller/tools/copy-editor`).
// Executed either on-demand (`tendril hub tool run copy-editor rebuild_preview|apply_batch`)
// or automatically by `tendril hub runner` (via managed `watch` or human-authorized `tool_action`).
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, isAbsolute, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface CopyEdit {
  key: string;
  before: string;
  after: string;
}

interface CopyBatch {
  batchId: string;
  edits: CopyEdit[];
  applied?: boolean;
  checkoutId?: string;
}

interface CopyEditorState {
  batches?: CopyBatch[];
}

interface CopyEditorMachine {
  id?: string | null;
}

interface UploadedAssetTree {
  manifestRef: Record<string, unknown>;
  treeId: string;
  fileCount: number;
  totalBytes: number;
}

interface CopyEditorActionPayload {
  batchId?: string;
  checkoutId?: string;
  displayOrigin?: string;
  skipPreview?: boolean;
}

export interface CopyEditorActionContext {
  hub?: {
    tools?: {
      setPreview?: (toolId: string, manifestRef: Record<string, unknown>, meta: Record<string, unknown>) => Promise<unknown>;
    };
  };
  repoRoot: string;
  machine?: CopyEditorMachine;
  publishAssetTree: (files: Array<{ path: string; bytes: string | Buffer; type?: string }>) => Promise<UploadedAssetTree>;
  queryTopic: () => Promise<CopyEditorState | null>;
  submitTopic: (tx: { command: string; arguments: Record<string, unknown> }) => Promise<unknown>;
  payload?: CopyEditorActionPayload;
}

interface RenderedSitePage {
  id?: string;
  slug?: string;
  path?: string;
  label?: string;
  title?: string;
  group?: string;
  section?: string;
  html?: string;
}

const normalizeCopy = (text: unknown): unknown => typeof text === 'string' ? text.replace(/\u00a0/g, ' ') : text;
const copyError = (code: string, message: string): Error & { code: string } => Object.assign(Error(message), { code });
const checkoutId = (root: string, machine?: CopyEditorMachine): string =>
  createHash('sha256').update(JSON.stringify([realpathSync(root), machine?.id ?? null])).digest('hex');

function editCopy(copy: Record<string, unknown>, { key, before, after }: CopyEdit): boolean {
  if (typeof key !== 'string' || typeof before !== 'string' || typeof after !== 'string') {
    throw copyError('invalid_copy_edit', 'An edit needs a key and both text values.');
  }
  const fields = key.split('.');
  const last = fields.pop() as string;
  let current: unknown = copy;
  for (const field of fields) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, field)) {
      throw copyError('unknown_copy_key', `Unknown copy key path: ${key}`);
    }
    current = (current as Record<string, unknown>)[field];
  }
  if (!current || typeof current !== 'object' || !Object.hasOwn(current, last)) {
    throw copyError('unknown_copy_key', `Unknown copy key path: ${key}`);
  }
  const record = current as Record<string, unknown>;
  const actual = normalizeCopy(record[last]);
  const replacement = normalizeCopy(after);
  if (actual === replacement) return false;
  if (actual !== normalizeCopy(before)) {
    throw copyError('copy_edit_conflict', `Copy changed since this batch was submitted: ${key}. Refresh the preview and review the current text.`);
  }
  record[last] = replacement;
  return true;
}

function acquireCopyLock(lock: string): void {
  const marker = `${lock}.${randomUUID()}`;
  writeFileSync(marker, `${process.pid}:${randomUUID()}`, { flag: 'wx', mode: 0o600 });
  const busy = () => copyError('copy_checkout_busy', 'Another copy apply owns this checkout. Retry when it finishes.');
  try {
    try { linkSync(marker, lock); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = readFileSync(lock, 'utf8');
      const match = /^(\d+):([a-f0-9-]{36})$/u.exec(owner);
      if (!match) throw busy();
      try { process.kill(Number(match[1]), 0); throw busy(); }
      catch (check) { if ((check as NodeJS.ErrnoException).code !== 'ESRCH') throw busy(); }
      // Only one contender may retire this generation of the abandoned lock.
      const recovery = `${lock}.recover-${match[2]}`;
      try { linkSync(marker, recovery); }
      catch (check) { if ((check as NodeJS.ErrnoException).code === 'EEXIST') throw busy(); throw check; }
      try {
        if (readFileSync(lock, 'utf8') !== owner) throw busy();
        rmSync(lock);
        try { linkSync(marker, lock); }
        catch (check) { if ((check as NodeJS.ErrnoException).code === 'EEXIST') throw busy(); throw check; }
      } finally { rmSync(recovery, { force: true }); }
    }
  } finally { rmSync(marker, { force: true }); }
}

/** Validate every edit before atomically updating the checkout. */
export function applyEditsToSiteCopy(path: string, edits: readonly CopyEdit[] | undefined): string[] {
  const copyJsonPath = realpathSync(path);
  const lock = copyJsonPath + '.copy-editor.lock';
  const temp = copyJsonPath + `.copy-editor-${randomUUID()}.tmp`;
  acquireCopyLock(lock);
  try {
    const original = readFileSync(copyJsonPath, 'utf8');
    const copy = JSON.parse(original) as Record<string, unknown>;
    const keys = new Set<string>();
    let changed = false;
    for (const edit of edits ?? []) {
      if (keys.has(edit.key)) throw copyError('duplicate_copy_key', 'A copy batch may edit each key once.');
      changed = editCopy(copy, edit) || changed;
      keys.add(edit.key);
    }
    if (changed) {
      writeFileSync(temp, JSON.stringify(copy, null, 2) + '\n', { flag: 'wx', mode: statSync(copyJsonPath).mode & 0o777 });
      if (readFileSync(copyJsonPath, 'utf8') !== original) {
        throw copyError('copy_edit_conflict', 'Copy changed while applying this batch. Review the current text and retry.');
      }
      renameSync(temp, copyJsonPath);
    }
    return [...keys];
  } finally {
    rmSync(temp, { force: true });
    rmSync(lock, { force: true });
  }
}

function currentGitSha(repoRoot: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return null; }
}

export const actions = {
  /**
   * Compile Tendriller's live HTML pages (`server/src/*.ts` + `server/src/site-copy.json`) and
   * publish them as one deduplicated encrypted CAS asset tree (`tendril-asset-tree/v1`).
   * Zero release rebuild or browser page reload required!
   */
  async rebuild_preview({ hub, repoRoot, machine, publishAssetTree, submitTopic, payload = {} }: CopyEditorActionContext) {
    const { build: esbuild } = await import('esbuild');
    const buildModUrl = pathToFileURL(join(repoRoot, 'scripts/copy-editor-app/site-preview.ts')).href;
    const { renderEditableSitePages } = await import(buildModUrl) as {
      renderEditableSitePages: (opts: { repoRoot: string; displayOrigin: string; bundle: typeof esbuild }) => Promise<RenderedSitePage[] | { pages?: RenderedSitePage[] }>;
    };
    const displayOrigin = payload.displayOrigin || process.env.TENDRILLER_COPY_DISPLAY_ORIGIN || 'https://tendriller.dev';
    const rendered = await renderEditableSitePages({ repoRoot, displayOrigin, bundle: esbuild });
    const rawPages = Array.isArray(rendered) ? rendered : (rendered?.pages ?? []);

    const files: Array<{ path: string; bytes: string | Buffer; type?: string }> = [];
    const pagesMeta: Array<{ id: string; title: string; group: string; route: string; path: string }> = [];
    const usedIds = new Set<string>();
    for (let i = 0; i < rawPages.length; i++) {
      const p = rawPages[i];
      const rawKey = p.id || p.slug || (p.path === '/' ? 'home' : String(p.path || p.label || `page-${i + 1}`).replace(/^\/+/, ''));
      const baseId = String(rawKey).replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase() || `page-${i + 1}`;
      let id = baseId;
      for (let n = 2; usedIds.has(id); n++) id = `${baseId}-${n}`;
      usedIds.add(id);
      const path = `pages/${id}.html`;
      files.push({ path, bytes: String(p.html ?? ''), type: 'text/html; charset=utf-8' });
      pagesMeta.push({
        id,
        title: String(p.title ?? p.label ?? id),
        group: String(p.group ?? p.section ?? 'Pages'),
        route: typeof p.path === 'string' ? p.path : `/${id}`,
        path,
      });
    }

    // Include brand assets so rendered previews show real logos/illustrations inside the iframe.
    for (const relDir of ['server/public/_tendril/brand', 'server/public/brand']) {
      const brandDir = join(repoRoot, relDir);
      if (!existsSync(brandDir)) continue;
      for (const name of readdirSync(brandDir)) {
        const full = join(brandDir, name);
        try { files.push({ path: `pages/brand/${name}`, bytes: readFileSync(full) }); } catch {}
      }
      break;
    }

    const uploaded = await publishAssetTree(files);
    const gitSha = currentGitSha(repoRoot);
    await submitTopic({
      command: 'setPreview',
      arguments: {
        manifestRef: uploaded.manifestRef,
        treeId: uploaded.treeId,
        gitSha,
        checkoutId: checkoutId(repoRoot, machine),
        runnerId: machine?.id ?? null,
        pages: pagesMeta,
      },
    });
    if (hub?.tools?.setPreview) {
      await hub.tools.setPreview('copy-editor', uploaded.manifestRef, {
        treeId: uploaded.treeId,
        pageCount: pagesMeta.length,
        totalBytes: uploaded.totalBytes,
        gitSha,
      });
    }
    return {
      treeId: uploaded.treeId,
      pageCount: pagesMeta.length,
      fileCount: uploaded.fileCount,
      totalBytes: uploaded.totalBytes,
      gitSha,
    };
  },

  /**
   * Apply a submitted batch (by `payload.batchId`, or latest unapplied batch) directly into
   * `server/src/site-copy.json`, mark the batch applied on `tool/copy-editor`, and refresh CAS previews.
   */
  async apply_batch(ctx: CopyEditorActionContext) {
    const { repoRoot, machine, payload = {}, queryTopic, submitTopic } = ctx;
    const state = await queryTopic();
    const batches = Array.isArray(state?.batches) ? state.batches : [];
    const target = payload.batchId
      ? batches.find(b => b.batchId === payload.batchId)
      : [...batches].reverse().find(b => !b.applied);
    if (!target) throw Error(payload.batchId ? `Batch "${payload.batchId}" not found.` : 'No unapplied copy batches found.');

    if (target.applied) return { batchId: target.batchId, alreadyApplied: true };
    const expectedCheckout = target.checkoutId ?? payload.checkoutId;
    if (expectedCheckout && checkoutId(repoRoot, machine) !== expectedCheckout) {
      throw copyError('copy_checkout_mismatch', 'This batch belongs to another checkout. Select the runner that built its preview.');
    }
    const root = realpathSync(repoRoot);
    const copyJsonPath = realpathSync(join(root, 'server/src/site-copy.json'));
    const pathInCheckout = relative(root, copyJsonPath);
    if (pathInCheckout === '..' || pathInCheckout.startsWith('..' + sep) || isAbsolute(pathInCheckout)) {
      throw copyError('copy_path_outside_checkout', 'The copy file resolves outside the selected checkout.');
    }
    const appliedKeys = applyEditsToSiteCopy(copyJsonPath, target.edits);
    await submitTopic({ command: 'markApplied', arguments: { batchId: target.batchId, keys: appliedKeys } });
    let preview: Awaited<ReturnType<typeof actions.rebuild_preview>> | null = null;
    let previewError: string | null = null;
    if (!payload.skipPreview) {
      try { preview = await actions.rebuild_preview(ctx); }
      catch (error) { previewError = String(error instanceof Error ? error.message : error).slice(0, 500); }
    }
    return { batchId: target.batchId, appliedKeys, preview, ...(previewError ? { previewError } : {}) };
  },
};
