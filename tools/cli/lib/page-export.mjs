// Readable JSON snapshots for pages and workspaces (`tendril page export`, `tendril workspace export`).
//
// Exports every zero-arg / readable query of a page to a 0600 file on disk while returning ONLY
// non-sensitive counts and paths to stdout — never printing private records to terminals or logs.
import { randomBytes } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { attachPage } from './agent.mjs';

export const PAGE_EXPORT_FORMAT = 'tendriller-page-export/v1';

/** @typedef {import('./workspace.mjs').Workspace} Workspace */
/** A query's input schema, as far as choosing its default input reads it. @typedef {{ type?: unknown, required?: unknown }} QuerySchema */
/** What a query entry of a session's description says. @typedef {{ name?: unknown, inputSchema?: unknown, input?: unknown }} QueryEntry */
/** The attached page, as far as an export reads it.
 * @typedef {{ session: { describe?: () => unknown, query(name: string, input: unknown): Promise<unknown>, applicationId?: unknown,
 *     extensions?: { call?: (name: string, args: unknown[]) => Promise<unknown> } },
 *   detach?: () => unknown, close?: () => unknown }} ExportAttachment */

/** Extract normalized query descriptors `{ name, inputSchema }` from `session.describe()`. */
export function describeQueries(/** @type {unknown} */ value) {
  const description = /** @type {{ queries?: unknown, definition?: { queries?: unknown } } | null | undefined} */ (value);
  /** @type {unknown} */
  const raw = description?.queries ?? description?.definition?.queries ?? [];
  if (Array.isArray(raw)) {
    return raw
      .map((/** @type {string | QueryEntry | null | undefined} */ q) => (typeof q === 'string' ? { name: q, inputSchema: null } : { name: /** @type {string} others are dropped next */ (q?.name), inputSchema: q?.inputSchema ?? q?.input ?? null }))
      .filter(q => typeof q.name === 'string' && q.name.length > 0);
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw)
      .map(([name, spec]) => {
        const entry = /** @type {QueryEntry | null | undefined} */ (spec);
        return { name, inputSchema: entry?.inputSchema ?? entry?.input ?? null };
      })
      .filter(q => typeof q.name === 'string' && q.name.length > 0);
  }
  return [];
}

/** Choose the default input (`null` vs `{}`) for a zero-arg query invocation based on its schema. */
export function defaultQueryInput(/** @type {unknown} */ value) {
  if (!value || typeof value !== 'object') return null;
  const inputSchema = /** @type {QuerySchema} */ (value);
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
export function summarizeExportValue(/** @type {unknown} */ value) {
  if (value === null || value === undefined) return { kind: 'empty' };
  if (Array.isArray(value)) return { kind: 'array', count: value.length };
  if (typeof value === 'object') {
    /** @type {Record<string, unknown>} */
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

async function writePrivateAtomically(/** @type {string} */ filePath, /** @type {unknown} */ data) {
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
 * @param {Workspace} workspace
 * @param {string} slug
 * @param {{ outPath?: string, attach?: (slug: string, options: { signal?: AbortSignal }) => Promise<ExportAttachment>, signal?: AbortSignal }} [options]
 */
export async function exportPageData(workspace, slug, { outPath, attach, signal } = {}) {
  const page = await workspace.page(slug);
  const owned = /** @type {ExportAttachment} */ (await (attach ? attach(page.slug, { signal }) : attachPage(workspace, page.slug, { signal })));
  const detach = typeof owned?.detach === 'function' ? () => owned.detach?.() : () => owned?.close?.();
  try {
    const { session } = owned;
    const desc = /** @type {{ id?: unknown, version?: unknown, definition?: { id?: unknown, version?: unknown } } | null} */ (await Promise.resolve(session.describe?.() ?? null).catch(() => null));
    const queryList = describeQueries(desc);
    const groups = await session.extensions?.call?.('groups.status', []).catch(() => null) ?? null;
    const branches = await session.extensions?.call?.('branches.list', []).catch(() => null) ?? null;

    /** @type {Record<string, { revision: unknown, value: unknown }>} */
    const queries = {};
    /** @type {Record<string, ReturnType<typeof summarizeExportValue>>} */
    const summary = {};
    /** @type {Record<string, { reason: string, code?: string }>} */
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
      /** @type {{ code?: string, message?: string } | null | undefined} */
      let lastError = null;
      for (const arg of attempts) {
        try {
          const res = /** @type {{ value?: unknown, revision?: unknown } | null | undefined} */ (await session.query(q.name, arg));
          const value = res && typeof res === 'object' && Object.hasOwn(res, 'value') ? res.value : res;
          queries[q.name] = {
            revision: res?.revision ?? null,
            value: value ?? null,
          };
          summary[q.name] = summarizeExportValue(value);
          done = true;
          break;
        } catch (error) {
          lastError = /** @type {{ code?: string, message?: string } | null | undefined} */ (error);
          const msg = String(lastError?.message ?? '');
          const retryableShape = /APPLICATION_INPUT_INVALID/u.test(msg) || lastError?.code === 'APPLICATION_INPUT_INVALID';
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
 * @param {Workspace} workspace
 * @param {{ outDir?: string, attach?: (slug: string, options: { signal?: AbortSignal }) => Promise<ExportAttachment>, signal?: AbortSignal }} [options]
 */
export async function exportWorkspaceData(workspace, { outDir, attach, signal } = {}) {
  const dir = outDir
    ? resolve(outDir)
    : join(workspace.paths?.secret ?? join(workspace.root, '.tendriller'), 'exports', defaultExportTimestamp());
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const pages = await workspace.pages();
  const initialized = pages.filter(p => p.initialized);
  /** @type {Awaited<ReturnType<typeof exportPageData>>[]} */
  const exported = [];
  /** @type {{ slug: string, pageId: string, code: string, message: string }[]} */
  const failed = [];
  for (const page of initialized) {
    signal?.throwIfAborted();
    try {
      exported.push(await exportPageData(workspace, page.slug, {
        outPath: join(dir, `${page.slug}.json`),
        attach,
        signal,
      }));
    } catch (thrown) {
      const error = /** @type {{ code?: string, message?: string } | null | undefined} */ (thrown);
      failed.push({
        slug: page.slug,
        pageId: page.id,
        code: error?.code ?? 'export_failed',
        message: String(error?.message ?? thrown).slice(0, 200),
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
