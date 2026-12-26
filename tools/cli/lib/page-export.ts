// Readable JSON snapshots for pages and workspaces (`tendril page export`, `tendril workspace export`).
//
// Exports every zero-arg / readable query of a page to a 0600 file on disk while returning ONLY
// non-sensitive counts and paths to stdout — never printing private records to terminals or logs.
import { randomBytes } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { attachPage } from './agent.ts';
import type { Workspace } from './workspace.ts';

export const PAGE_EXPORT_FORMAT = 'tendriller-page-export/v1';

/** A query's input schema, as far as choosing its default input reads it. */
export interface QuerySchema {
  type?: unknown;
  required?: unknown;
}

/** What a query entry of a session's description says. */
export interface QueryEntry {
  name?: unknown;
  inputSchema?: unknown;
  input?: unknown;
}

export interface QueryDescriptor {
  name: string;
  inputSchema: unknown;
}

/** The attached page, as far as an export reads it. */
export interface ExportAttachment {
  session: {
    describe?: () => unknown;
    query(name: string, input: unknown): Promise<unknown>;
    applicationId?: unknown;
    extensions?: { call?: (name: string, args: unknown[]) => Promise<unknown> };
  };
  detach?: () => unknown;
  close?: () => unknown;
}

export type ExportValueSummary =
  | { kind: 'empty' }
  | { kind: 'array'; count: number }
  | { kind: 'object'; keys: number; fields: Record<string, unknown> }
  | { kind: string };

/** Extract normalized query descriptors `{ name, inputSchema }` from `session.describe()`. */
export function describeQueries(value: unknown): QueryDescriptor[] {
  const description = value as { queries?: unknown; definition?: { queries?: unknown } } | null | undefined;
  const raw: unknown = description?.queries ?? description?.definition?.queries ?? [];
  if (Array.isArray(raw)) {
    return raw
      .map((q: string | QueryEntry | null | undefined): QueryDescriptor => (typeof q === 'string'
        ? { name: q, inputSchema: null }
        : { name: q?.name as string, inputSchema: q?.inputSchema ?? q?.input ?? null }))
      .filter(q => typeof q.name === 'string' && q.name.length > 0);
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw)
      .map(([name, spec]) => {
        const entry = spec as QueryEntry | null | undefined;
        return { name, inputSchema: entry?.inputSchema ?? entry?.input ?? null };
      })
      .filter(q => typeof q.name === 'string' && q.name.length > 0);
  }
  return [];
}

/** Choose the default input (`null` vs `{}`) for a zero-arg query invocation based on its schema. */
export function defaultQueryInput(value: unknown): null | Record<string, never> | undefined {
  if (!value || typeof value !== 'object') return null;
  const inputSchema = value as QuerySchema;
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
export function summarizeExportValue(value: unknown): ExportValueSummary {
  if (value === null || value === undefined) return { kind: 'empty' };
  if (Array.isArray(value)) return { kind: 'array', count: value.length };
  if (typeof value === 'object') {
    const fields: Record<string, unknown> = {};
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

async function writePrivateAtomically(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(data, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n', { mode: 0o600 });
  await rename(tmp, filePath);
}

function defaultExportTimestamp(): string {
  return new Date().toISOString().replace(/[:.]/gu, '-');
}

/**
 * Export all readable zero-arg queries of one page to a 0600 JSON snapshot.
 * Returns ONLY non-sensitive metadata and counts.
 */
export async function exportPageData(
  workspace: Workspace,
  slug: string,
  { outPath, attach, signal }: {
    outPath?: string;
    attach?: (slug: string, options: { signal?: AbortSignal }) => Promise<ExportAttachment>;
    signal?: AbortSignal;
  } = {},
) {
  const page = await workspace.page(slug);
  const owned: ExportAttachment = await (attach ? attach(page.slug, { signal }) : attachPage(workspace, page.slug, { signal }));
  const detach = typeof owned?.detach === 'function' ? () => owned.detach?.() : () => owned?.close?.();
  try {
    const { session } = owned;
    const desc = (await Promise.resolve(session.describe?.() ?? null).catch(() => null)) as {
      id?: unknown;
      version?: unknown;
      definition?: { id?: unknown; version?: unknown };
    } | null;
    const queryList = describeQueries(desc);
    const groups = await session.extensions?.call?.('groups.status', []).catch(() => null) ?? null;
    const branches = await session.extensions?.call?.('branches.list', []).catch(() => null) ?? null;

    const queries: Record<string, { revision: unknown; value: unknown }> = {};
    const summary: Record<string, ExportValueSummary> = {};
    const skipped: Record<string, { reason: string; code?: string }> = {};

    for (const q of queryList) {
      signal?.throwIfAborted();
      const candidate = defaultQueryInput(q.inputSchema);
      if (candidate === undefined && q.inputSchema) {
        skipped[q.name] = { reason: 'requires_input' };
        continue;
      }
      const attempts = candidate === null ? [null] : candidate === undefined ? [null, {}] : [candidate, null];
      let done = false;
      let lastError: { code?: string; message?: string } | null | undefined = null;
      for (const arg of attempts) {
        try {
          const res = (await session.query(q.name, arg)) as { value?: unknown; revision?: unknown } | null | undefined;
          const value = res && typeof res === 'object' && Object.hasOwn(res, 'value') ? res.value : res;
          queries[q.name] = {
            revision: res?.revision ?? null,
            value: value ?? null,
          };
          summary[q.name] = summarizeExportValue(value);
          done = true;
          break;
        } catch (error) {
          lastError = error as { code?: string; message?: string } | null | undefined;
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
 */
export async function exportWorkspaceData(
  workspace: Workspace,
  { outDir, attach, signal }: {
    outDir?: string;
    attach?: (slug: string, options: { signal?: AbortSignal }) => Promise<ExportAttachment>;
    signal?: AbortSignal;
  } = {},
) {
  const dir = outDir
    ? resolve(outDir)
    : join(workspace.paths?.secret ?? join(workspace.root, '.tendriller'), 'exports', defaultExportTimestamp());
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const pages = await workspace.pages();
  const initialized = pages.filter(p => p.initialized);
  const exported: Awaited<ReturnType<typeof exportPageData>>[] = [];
  const failed: { slug: string; pageId: string; code: string; message: string }[] = [];
  for (const page of initialized) {
    signal?.throwIfAborted();
    try {
      exported.push(await exportPageData(workspace, page.slug, {
        outPath: join(dir, `${page.slug}.json`),
        attach,
        signal,
      }));
    } catch (thrown) {
      const error = thrown as { code?: string; message?: string } | null | undefined;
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
