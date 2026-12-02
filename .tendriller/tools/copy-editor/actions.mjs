// Host-machine actions for the native Project Hub Site Copy Editor (`.tendriller/tools/copy-editor`).
// Executed either on-demand (`tendril hub tool run copy-editor rebuild_preview|apply_batch`)
// or automatically by `tendril hub runner` (via managed `watch` or human-authorized `tool_action`).
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function setByDotPath(obj, dotPath, value) {
  const parts = String(dotPath).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = /^\d+$/.test(parts[i]) ? Number(parts[i]) : parts[i];
    if (cur == null || !(k in cur)) throw Error(`Unknown copy key path: ${dotPath}`);
    cur = cur[k];
  }
  const last = /^\d+$/.test(parts.at(-1)) ? Number(parts.at(-1)) : parts.at(-1);
  if (cur == null || !(last in cur)) throw Error(`Unknown copy key path: ${dotPath}`);
  cur[last] = value;
}

/** Patch `server/src/site-copy.json` deterministically from a submitted batch's edits array. */
export function applyEditsToSiteCopy(copyJsonPath, edits) {
  const copy = JSON.parse(readFileSync(copyJsonPath, 'utf8'));
  const applied = [];
  for (const edit of edits ?? []) {
    if (!edit?.key || typeof edit.after !== 'string') continue;
    setByDotPath(copy, edit.key, edit.after.replace(/\u00a0/g, ' '));
    applied.push(edit.key);
  }
  writeFileSync(copyJsonPath, JSON.stringify(copy, null, 2) + '\n', 'utf8');
  return applied;
}

function currentGitSha(repoRoot) {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return null; }
}

export const actions = {
  /**
   * Compile Tendriller's live HTML pages (`server/src/*.ts` + `server/src/site-copy.json`) and
   * publish them as one deduplicated encrypted CAS asset tree (`tendril-asset-tree/v1`).
   * Zero `$publications` rebuild or browser page reload required!
   */
  async rebuild_preview({ hub, repoRoot, publishAssetTree, submitTopic, payload = {} }) {
    const { build: esbuild } = await import('esbuild');
    const buildModUrl = pathToFileURL(join(repoRoot, 'scripts/copy-editor-app/build.mjs')).href;
    const { renderEditableSitePages } = await import(buildModUrl);
    const displayOrigin = payload.displayOrigin || process.env.TENDRILLER_COPY_DISPLAY_ORIGIN || 'https://tendriller.dev';
    const rendered = await renderEditableSitePages({ repoRoot, displayOrigin, bundle: esbuild });
    const rawPages = Array.isArray(rendered) ? rendered : (rendered?.pages ?? []);

    const files = [];
    const pagesMeta = [];
    const usedIds = new Set();
    for (let i = 0; i < rawPages.length; i++) {
      const p = rawPages[i];
      const rawKey = p.id || p.slug || (p.path === '/' ? 'home' : String(p.path || p.label || `page-${i + 1}`).replace(/^\/+/, ''));
      let baseId = String(rawKey).replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase() || `page-${i + 1}`;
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
      action: 'setPreview',
      manifestRef: uploaded.manifestRef,
      treeId: uploaded.treeId,
      gitSha,
      pages: pagesMeta,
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
  async apply_batch(ctx) {
    const { repoRoot, payload = {}, queryTopic, submitTopic } = ctx;
    const state = await queryTopic();
    const batches = Array.isArray(state?.batches) ? state.batches : [];
    const target = payload.batchId
      ? batches.find(b => b.batchId === payload.batchId)
      : [...batches].reverse().find(b => !b.applied);
    if (!target) throw Error(payload.batchId ? `Batch "${payload.batchId}" not found.` : 'No unapplied copy batches found.');

    const copyJsonPath = join(repoRoot, 'server/src/site-copy.json');
    const appliedKeys = applyEditsToSiteCopy(copyJsonPath, target.edits);
    await submitTopic({ action: 'markApplied', batchId: target.batchId, keys: appliedKeys });
    const preview = payload.skipPreview ? null : await actions.rebuild_preview(ctx);
    return { batchId: target.batchId, appliedKeys, preview };
  },
};
