// Readable JSON snapshots for pages and workspaces (`tendril page export`, `tendril workspace export`).
//
// Exports every zero-arg / readable query of a page to a 0600 file on disk while returning ONLY
// non-sensitive counts and paths to stdout — never printing private records to terminals or logs.
import { randomBytes } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { attachPage } from './agent.mjs';

export const PAGE_EXPORT_FORMAT = 'tendriller-page-export/v1';

/** Extract normalized query descriptors `{ name, inputSchema }` from `session.describe()`. */
export function describeQueries(description) {
  const raw = description?.queries ?? description?.definition?.queries ?? [];
  if (Array.isArray(raw)) {
    return raw
      .map(q => (typeof q === 'string' ? { name: q, inputSchema: null } : { name: q?.name, inputSchema: q?.inputSchema ?? q?.input ?? null }))
      .filter(q => typeof q.name === 'string' && q.name.length > 0);
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw)
      .map(([name, spec]) => ({ name, inputSchema: spec?.inputSchema ?? spec?.input ?? null }))
      .filter(q => typeof q.name === 'string' && q.name.length > 0);
  }
  return [];
}

/** Choose the default input (`null` vs `{}`) for a zero-arg query invocation based on its schema. */
export function defaultQueryInput(inputSchema) {
  if (!inputSchema || typeof inputSchema !== 'object') return null;
  const t = inputSchema.type;
  if (t === 'null') return null;
  if (Array.isArray(t) && t.includes('null') && !t.includes('object')) return null;
  if (t === 'object') {
    const req = Array.isArray(inputSchema.required) ? inputSchema.required : [];
    if (req.length > 0) return undefined; // requires explicit fields; cannot call zero-arg
    return {};
  }
  return undefined;
}

/** Produce a non-sensitive shape/count summary of a query result value (never exposing record text). */
export function summarizeExportValue(value) {
  if (value === null || value === undefined) return { kind: 'empty' };
  if (Array.isArray(value)) return { kind: 'array', count: value.length };
  if (typeof value === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(value)) {
      if (Array.isArray(v)) fields[k] = v.length;
      else if (v && typeof v === 'object') fields[k] = Object.keys(v).length;
      else if (typeof v === 'number' || typeof v === 'boolean') fields[k] = v;
      else fields[k] = v === null || v === undefined ? null : typeof v;
    }
    return { kind: 'object', keys: Object.keys(value).length, fields };
  }
  return { kind: typeof value };
}

async function writePrivateAtomically(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n', { mode: 0o600 });
  await rename(tmp, filePath);
}

function defaultExportTimestamp() {
  return new Date().toISOString().replace(/[:.]/gu, '-');
}

/**
 * Export all readable zero-arg queries of one page to a 0600 JSON snapshot.
 * Returns ONLY non-sensitive metadata and counts.
 * @param {any} workspace
 * @param {any} slug
 * @param {{ outPath?: any, attach?: any, signal?: AbortSignal }} [options]
 */
export async function exportPageData(workspace, slug, { outPath, attach, signal } = {}) {
  const page = await workspace.page(slug);
  const owned = await (attach ? attach(page.slug, { signal }) : attachPage(workspace, page.slug, { signal }));
  const detach = typeof owned?.detach === 'function' ? () => owned.detach() : () => owned?.close?.();
  try {
    const { session } = owned;
    const desc = await Promise.resolve(session.describe?.() ?? null).catch(() => null);
    const queryList = describeQueries(desc);
    const groups = await session.extensions?.call?.('groups.status', []).catch(() => null) ?? null;
    const branches = await session.extensions?.call?.('branches.list', []).catch(() => null) ?? null;

    const queries = {};
    const summary = {};
    const skipped = {};

    for (const q of queryList) {
      signal?.throwIfAborted();
      const candidate = defaultQueryInput(q.inputSchema);
      if (candidate === undefined && q.inputSchema) {
        skipped[q.name] = { reason: 'requires_input' };
        continue;
      }
      const attempts = candidate === null ? [null] : candidate === undefined ? [null, {}] : [candidate, null];
      let done = false;
      let lastError = null;
      for (const arg of attempts) {
        try {
          const res = await session.query(q.name, arg);
          const value = res && typeof res === 'object' && Object.hasOwn(res, 'value') ? res.value : res;
          queries[q.name] = {
            revision: res?.revision ?? null,
            value: value ?? null,
          };
          summary[q.name] = summarizeExportValue(value);
          done = true;
          break;
        } catch (error) {
          lastError = error;
          const msg = String(error?.message ?? '');
          const retryableShape = /APPLICATION_INPUT_INVALID/u.test(msg) || error?.code === 'APPLICATION_INPUT_INVALID';
          if (!retryableShape) break;
        }
      }
      if (!done && lastError) {
        skipped[q.name] = {
          code: lastError?.code ?? 'query_failed',
          reason: /APPLICATION_INPUT_INVALID/u.test(String(lastError?.message ?? '')) ? 'requires_input' : String(lastError?.code ?? lastError?.message ?? 'unavailable').slice(0, 120),
        };
      }
    }

    const exportedAt = new Date().toISOString();
    const targetPath = outPath
      ? resolve(outPath)
      : join(workspace.paths?.secret ?? join(workspace.root, '.tendriller'), 'exports', defaultExportTimestamp(), `${page.slug}.json`);
    const payload = {
      format: PAGE_EXPORT_FORMAT,
      exportedAt,
      workspace: workspace.root,
      page: {
        slug: page.slug,
        id: page.id,
        name: page.name ?? page.slug,
        applicationId: page.application?.id ?? session.applicationId ?? null,
      },
      definition: desc ? { id: desc.id ?? desc.definition?.id ?? null, version: desc.version ?? desc.definition?.version ?? null } : null,
      ...(groups ? { groups } : {}),
      ...(branches ? { branches } : {}),
      queries,
      skipped,
    };
    await writePrivateAtomically(targetPath, payload);
    return {
      format: PAGE_EXPORT_FORMAT,
      slug: page.slug,
      pageId: page.id,
      outPath: targetPath,
      exportedAt,
      queryCount: Object.keys(queries).length,
      skippedCount: Object.keys(skipped).length,
      summary,
      skipped,
    };
  } finally {
    await Promise.resolve(detach?.()).catch(() => {});
  }
}

/**
 * Export all initialized pages in a workspace into `outDir` (0600 files).
 * Never fails the entire workspace export if one page is offline or uninitialized.
 * @param {any} workspace
 * @param {{ outDir?: any, attach?: any, signal?: AbortSignal }} [options]
 */
export async function exportWorkspaceData(workspace, { outDir, attach, signal } = {}) {
  const dir = outDir
    ? resolve(outDir)
    : join(workspace.paths?.secret ?? join(workspace.root, '.tendriller'), 'exports', defaultExportTimestamp());
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const pages = await workspace.pages();
  const initialized = pages.filter(p => p.initialized);
  const exported = [];
  const failed = [];
  for (const page of initialized) {
    signal?.throwIfAborted();
    try {
      exported.push(await exportPageData(workspace, page.slug, {
        outPath: join(dir, `${page.slug}.json`),
        attach,
        signal,
      }));
    } catch (error) {
      failed.push({
        slug: page.slug,
        pageId: page.id,
        code: error?.code ?? 'export_failed',
        message: String(error?.message ?? error).slice(0, 200),
      });
    }
  }
  return {
    format: PAGE_EXPORT_FORMAT,
    outDir: dir,
    exportedAt: new Date().toISOString(),
    exportedCount: exported.length,
    failedCount: failed.length,
    exported,
    ...(failed.length ? { failed } : {}),
  };
}
