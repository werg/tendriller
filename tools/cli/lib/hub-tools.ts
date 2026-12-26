// Declarative Repo Tools discovery, bundling, reducer publishing, CAS preview sync,
// host-action execution, and managed source watchers (`.tendriller/tools/<id>/tool.json`).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { publishReducers } from './reducer-publish.ts';
import { localHubRunner } from './hub-launch.ts';
import { noContinuationCompiler } from './no-compiler.ts';
import { assertLoopbackTarget, sanitizeTunnelPath } from '@tendriller/core/tunnel';
import type { Workspace } from './workspace.ts';
import type { AttachedSession } from './agent.ts';
import type { ProjectHub } from './hub.ts';

export interface RepoToolTunnel {
  port: number;
  host: string;
  path: string;
  cmd: string | null;
  allowReaders: boolean;
}

/** A tool as `tool.json` declares it, validated, with its paths resolved. */
export interface RepoTool {
  id: string;
  title: string;
  description: string;
  icon: string;
  kind: string;
  topic: string;
  facetModule: string | null;
  dir: string;
  manifestPath: string;
  reducerPath: string | null;
  viewPath: string | null;
  actionsPath: string | null;
  watchPaths: string[];
  onWatchChange: string | null;
  watchDebounceMs: number;
  tunnel: RepoToolTunnel | null;
}

/** Uploads a preview's files to the page's content store (the kit's `publishAssetTree`). */
export type PublishAssetTree = (session: AttachedSession, files: unknown, options?: unknown) => Promise<unknown>;

interface ToolActionContext {
  workspace?: Workspace;
  hub?: ProjectHub;
  session: AttachedSession;
  repoRoot?: string;
  machine?: unknown;
  tool: RepoTool;
  payload: unknown;
  publishAssetTree: (files: unknown, opts?: unknown) => Promise<unknown>;
  queryTopic: (arg?: unknown) => Promise<unknown>;
  submitTopic: (input: unknown, options?: { operationId?: string }) => Promise<{ op: unknown; materialized: { outcome: string; rejectionCode?: string | null } }>;
  signal?: AbortSignal;
}

type ToolActionFn = (context: ToolActionContext) => Promise<unknown> | unknown;

const TOOL_ID = /^[a-z][a-z0-9_-]{1,63}$/u;
const TOOL_KINDS = new Set(['editor', 'inspector', 'preview', 'dashboard', 'custom']);
const fail = (code: string, message: string, exit = 64): Error & { code: string; exit: number } =>
  Object.assign(Error(message), { code, exit });
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function resolveContained(rootDir: string, relPath: unknown, label: string): string {
  if (typeof relPath !== 'string' || !relPath.trim()) throw fail('tool_manifest_invalid', `${label} must be a relative path.`);
  const full = resolve(rootDir, relPath);
  const rel = relative(rootDir, full);
  if (!rel || rel.startsWith('..') || rel.includes('\0')) {
    throw fail('tool_manifest_invalid', `${label} ("${relPath}") escapes its tool directory.`);
  }
  return full;
}

/**
 * Discover and validate all repo-scoped tools under `<repoRoot>/.tendriller/tools/<id>/tool.json`.
 */
export async function discoverRepoTools(repoRoot: string): Promise<RepoTool[]> {
  const toolsDir = join(resolve(repoRoot), '.tendriller', 'tools');
  if (!existsSync(toolsDir)) return [];
  const entries = readdirSync(toolsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out: RepoTool[] = [];
  for (const dirent of entries) {
    if (!dirent.isDirectory()) continue;
    const dir = join(toolsDir, dirent.name);
    const manifestPath = join(dir, 'tool.json');
    if (!existsSync(manifestPath)) continue;
    let raw: Record<string, unknown>;
    try { raw = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>; }
    catch { throw fail('tool_manifest_invalid', `${manifestPath} is not valid JSON.`); }
    const id = String(raw.id ?? dirent.name).trim().toLowerCase();
    if (!TOOL_ID.test(id)) throw fail('tool_manifest_invalid', `${manifestPath}: invalid tool id "${id}".`);
    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : id;
    const kind = raw.kind === undefined ? 'custom' : String(raw.kind);
    if (!TOOL_KINDS.has(kind)) throw fail('tool_manifest_invalid', `${manifestPath}: invalid kind "${kind}".`);
    const topic = raw.topic ? String(raw.topic).trim() : `tool/${id}`;
    const reducerPath = raw.reducer ? resolveContained(dir, raw.reducer, `${id}.reducer`) : null;
    const viewPath = raw.view ? resolveContained(dir, raw.view, `${id}.view`) : null;
    const actionsPath = raw.actions ? resolveContained(dir, raw.actions, `${id}.actions`) : null;
    const watchPaths = Array.isArray(raw.watch) ? raw.watch.map((p: unknown) => resolve(repoRoot, String(p))) : [];
    const onWatchChange = typeof raw.onWatchChange === 'string' && raw.onWatchChange.trim() ? raw.onWatchChange.trim() : null;
    const watchDebounceMs = typeof raw.watchDebounceMs === 'number' && Number.isFinite(raw.watchDebounceMs)
      ? Math.max(250, Math.min(60_000, raw.watchDebounceMs))
      : 1500;
    let tunnel: RepoToolTunnel | null = null;
    if (raw.tunnel && typeof raw.tunnel === 'object') {
      const t = raw.tunnel as Record<string, unknown>;
      const target = assertLoopbackTarget({ host: (t.host as string | undefined) ?? '127.0.0.1', port: t.port as number });
      tunnel = {
        port: target.port,
        host: target.host,
        path: sanitizeTunnelPath((t.path as string | undefined) ?? '/'),
        cmd: typeof t.cmd === 'string' && t.cmd.trim() ? t.cmd.trim() : null,
        allowReaders: Boolean(t.allowReaders),
      };
    }
    out.push({
      id,
      title,
      description: typeof raw.description === 'string' ? raw.description.trim() : '',
      icon: typeof raw.icon === 'string' ? raw.icon.trim() : '',
      kind,
      topic,
      facetModule: typeof raw.facetModule === 'string' && raw.facetModule.trim() ? raw.facetModule.trim() : null,
      dir,
      manifestPath,
      reducerPath,
      viewPath,
      actionsPath,
      watchPaths,
      onWatchChange,
      watchDebounceMs,
      tunnel,
    });
  }
  return out;
}

/**
 * Bundle a tool's browser `view.ts` / `view.mjs` into one self-contained ESM bundle ready for CAS upload.
 * Uses `esbuild` when available in the workspace, and automatically falls back to zero-esbuild
 * bare-import rewriting against Tendriller's shared `/_tendril/sdk/*` importmap in SEA / Oxc-only environments.
 */
export async function bundleToolView(viewPath: string): Promise<{ bytes: Uint8Array; sha256: string }> {
  type EsbuildModule = { build?: (options: Record<string, unknown>) => Promise<{ outputFiles: { contents: Uint8Array }[] }> };
  let esbuildMod: EsbuildModule | null = null;
  try { esbuildMod = (await import('esbuild')) as unknown as EsbuildModule; } catch { /* fall back to zero-esbuild ESM rewrite */ }
  const buildFn = esbuildMod?.build;
  if (typeof buildFn === 'function') {
    const result = await buildFn({
      entryPoints: [viewPath],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      logLevel: 'silent',
      plugins: [noContinuationCompiler],
    });
    const first = result.outputFiles[0];
    if (!first) throw new Error(`esbuild produced no output for ${viewPath}`);
    const bytes = new Uint8Array(first.contents);
    return { bytes, sha256: sha256(bytes) };
  }
  const { defaultRuntimeImportmap } = await import('@tendriller/core/sandbox-build');
  const imports = defaultRuntimeImportmap().imports;
  const raw = await readFile(viewPath, 'utf8');
  const rewritten = raw
    .replace(/(\b(?:from|import)\s*['"])([^'"]+)(['"])/gu, (m, pre: string, spec: string, post: string) =>
      (Object.hasOwn(imports, spec) ? `${pre}${imports[spec]}${post}` : m))
    .replace(/(\bimport\s*\(\s*['"])([^'"]+)(['"]\s*\))/gu, (m, pre: string, spec: string, post: string) =>
      (Object.hasOwn(imports, spec) ? `${pre}${imports[spec]}${post}` : m));
  const bytes = new TextEncoder().encode(rewritten);
  return { bytes, sha256: sha256(bytes) };
}

/** Load a tool's optional host-side `actions.ts` / `actions.mjs` map. */
export async function loadToolActions(tool: { actionsPath?: string | null } | null | undefined): Promise<Record<string, unknown>> {
  if (!tool?.actionsPath || !existsSync(tool.actionsPath)) return {};
  const mod = await import(`${pathToFileURL(tool.actionsPath).href}?t=${Date.now()}`) as {
    actions?: Record<string, unknown>;
    default?: Record<string, unknown>;
  };
  return mod.actions ?? mod.default ?? {};
}

export interface RunToolActionOptions {
  workspace?: Workspace;
  hub?: ProjectHub;
  session: AttachedSession;
  repoRoot?: string;
  machine?: unknown;
  payload?: unknown;
  publishAssetTree: PublishAssetTree;
  signal?: AbortSignal;
}

/** Execute one named host action from a tool's `actions.ts` / `actions.mjs` with full hub + CAS context. */
export async function runToolAction(
  tool: RepoTool,
  actionName: string,
  { workspace, hub, session, repoRoot, machine, payload = {}, publishAssetTree, signal }: RunToolActionOptions,
): Promise<unknown> {
  const actions = await loadToolActions(tool);
  const fn = Object.hasOwn(actions, actionName) ? actions[actionName] : null;
  if (typeof fn !== 'function') {
    throw fail('tool_action_unknown', `Tool "${tool.id}" has no action "${actionName}" in ${tool.actionsPath ?? 'actions.mjs'}.`);
  }
  const queryTopic = async (arg: unknown = null): Promise<unknown> => {
    const view = await session.readView();
    try { return await view.query(tool.topic, arg); }
    finally { await view.release?.(); }
  };
  const submitTopic = async (input: unknown, { operationId }: { operationId?: string } = {}) => {
    const op = await session.submit({
      updates: [{ topic: tool.topic, input }],
      ...(operationId ? { operationId } : {}),
    });
    const res = await op.materialized({ signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]) });
    if (res.outcome !== 'accepted') {
      throw fail(res.rejectionCode ?? 'tool_op_rejected', `Tool op rejected (${res.rejectionCode ?? res.outcome}).`, 1);
    }
    return { op, materialized: res };
  };
  return (fn as ToolActionFn)({
    workspace,
    hub,
    session,
    repoRoot,
    machine,
    tool,
    payload,
    publishAssetTree: (files, opts) => publishAssetTree(session, files, opts),
    queryTopic,
    submitTopic,
    signal,
  });
}

export interface SyncRepoToolsOptions {
  repoRoot: string;
  toolIds?: string[] | null;
  withPreview?: boolean;
  publishAssetTree: PublishAssetTree;
  signal?: AbortSignal;
}

export interface SyncedRepoTool {
  id: string;
  title: string;
  topic: string;
  reducerPublished: boolean;
  viewSha: string | null;
  deepLink: string;
  markdownLink: string;
  preview?: unknown;
}

/**
 * Sync one or all `.tendriller/tools/<id>/` definitions onto the live Project Hub:
 * 1. Publishes/binds `reducer.ts` / `reducer.mjs` onto `tool/<id>` (its code is public content on the log, its data encrypted on private logs).
 * 2. Bundles `view.ts` / `view.mjs` and uploads to deduplicated Chronolog CAS (`session.content.put`).
 * 3. Registers/updates the tool in `hub.tools` so every browser immediately gets `#/tools/<id>`.
 * 4. Optionally runs `rebuild_preview` if present and requested (or on first sync).
 */
export async function syncRepoTools(
  workspace: Workspace,
  hub: ProjectHub,
  session: AttachedSession,
  { repoRoot, toolIds = null, withPreview = false, publishAssetTree, signal }: SyncRepoToolsOptions,
): Promise<SyncedRepoTool[]> {
  const discovered = await discoverRepoTools(repoRoot);
  const selected = Array.isArray(toolIds) && toolIds.length
    ? discovered.filter(t => toolIds.includes(t.id))
    : discovered;
  if (Array.isArray(toolIds) && toolIds.length && !selected.length) {
    throw fail('tool_not_found', `No repo tool matching ${toolIds.join(', ')} in ${join(repoRoot, '.tendriller/tools')}.`);
  }

  const requireAccepted = async (
    op: { materialized(options: { signal: AbortSignal }): Promise<{ outcome: string; rejectionCode?: string | null }> } | null | undefined,
    step: string,
  ): Promise<void> => {
    if (!op) throw fail('tool_sync_failed', step + ' returned no operation.', 1);
    const outcome = await op.materialized({ signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]) });
    if (outcome.outcome !== 'accepted') throw fail(outcome.rejectionCode ?? 'tool_sync_failed', step + ' failed (' + (outcome.rejectionCode ?? outcome.outcome) + ').', 1);
  };
  const existingView = await hub.view() as { tools?: { id: string; previewRef?: unknown }[] };
  const results: SyncedRepoTool[] = [];

  for (const tool of selected) {
    let reducerPublished = false;
    if (tool.reducerPath && existsSync(tool.reducerPath)) {
      const rawSource = await readFile(tool.reducerPath, 'utf8');
      const source = /\.(?:ts|mts)$/u.test(tool.reducerPath)
        ? stripTypeScriptTypes(rawSource, { mode: 'strip' })
        : rawSource;
      const moduleSpec = `app/tool/${tool.id}`;
      // A tool topic the Hub's log does not have yet is bound into its default domain
      try {
        await publishReducers(session, {
          sources: { [moduleSpec]: source },
          topics: { [tool.topic]: { module: moduleSpec } },
        });
        reducerPublished = true;
      } catch (error) {
        const { code, message } = (error ?? {}) as { code?: string; message?: string };
        throw fail(code ?? 'tool_sync_failed', `Publishing the ${tool.id} reducer failed: ${message ?? error}`, 1);
      }
    }

    let viewRef: unknown = null;
    let viewSha: string | null = null;
    if (tool.viewPath && existsSync(tool.viewPath)) {
      const bundled = await bundleToolView(tool.viewPath);
      viewSha = bundled.sha256;
      viewRef = await session.content.put(bundled.bytes, {
        mediaType: 'text/javascript; charset=utf-8',
        deduplicate: true,
      });
    }

    const op = await hub.tools.upsert(tool.id, {
      title: tool.title,
      ...(tool.description ? { description: tool.description } : {}),
      ...(tool.icon ? { icon: tool.icon } : {}),
      kind: tool.kind,
      topic: tool.topic,
      ...(tool.facetModule ? { facetModule: tool.facetModule } : {}),
      ...(viewRef ? { viewRef, viewSha } : {}),
      status: 'ready',
    });
    await requireAccepted(op, `Registering ${tool.id}`);

    let previewResult: unknown = null;
    const prior = (existingView.tools ?? []).find(t => t.id === tool.id);
    if ((withPreview || !prior?.previewRef) && tool.actionsPath && existsSync(tool.actionsPath)) {
      const actions = await loadToolActions(tool);
      const previewHook = typeof actions.rebuild_preview === 'function' ? 'rebuild_preview'
        : typeof actions.buildPreview === 'function' ? 'buildPreview' : null;
      if (previewHook) {
        previewResult = await runToolAction(tool, previewHook, {
          workspace, hub, session, repoRoot, machine: await localHubRunner(session.identity.publicKey), publishAssetTree, signal,
        });
      }
    }

    results.push({
      id: tool.id,
      title: tool.title,
      topic: tool.topic,
      reducerPublished,
      viewSha,
      deepLink: `#/tools/${tool.id}`,
      markdownLink: `[${tool.title}](#/tools/${tool.id})`,
      ...(previewResult ? { preview: previewResult } : {}),
    });
  }

  return results;
}

export interface StartRepoToolWatchersOptions {
  onTrigger?: (tool: RepoTool, actionName: string, info: { changedFile: string }) => unknown;
  signal?: AbortSignal;
}

/**
 * Start managed debounced file watchers for every repo tool that declares `watch` + `onWatchChange`.
 * Runs inside `tendril hub runner` so repos never need bespoke watcher daemons.
 */
export async function startRepoToolWatchers(
  repoRoot: string,
  { onTrigger, signal }: StartRepoToolWatchersOptions = {},
): Promise<{ toolCount: number; close(): void }> {
  const tools = (await discoverRepoTools(repoRoot)).filter(t => t.watchPaths.length > 0 && t.onWatchChange);
  const watchers: FSWatcher[] = [];
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const stopAll = (): void => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const w of watchers) { try { w.close(); } catch { /* ignore */ } }
    watchers.length = 0;
  };
  signal?.addEventListener('abort', stopAll, { once: true });

  for (const tool of tools) {
    const trigger = (file: string): void => {
      if (signal?.aborted) return;
      const prior = timers.get(tool.id);
      if (prior) clearTimeout(prior);
      timers.set(tool.id, setTimeout(() => {
        timers.delete(tool.id);
        if (!signal?.aborted) void Promise.resolve(onTrigger?.(tool, tool.onWatchChange!, { changedFile: file })).catch(() => {});
      }, tool.watchDebounceMs));
    };

    // Group watched files by parent directory so atomic save/rename editors still fire events reliably.
    const byDir = new Map<string, Set<string>>();
    for (const target of tool.watchPaths) {
      if (!existsSync(target)) continue;
      const dir = dirname(target);
      const name = basename(target);
      let names = byDir.get(dir);
      if (!names) {
        names = new Set<string>();
        byDir.set(dir, names);
      }
      names.add(name);
    }
    for (const [dir, names] of byDir) {
      try {
        const w = watch(dir, { persistent: false }, (_ev, filename) => {
          if (!filename || names.has(String(filename))) trigger(join(dir, String(filename ?? '')));
        });
        w.on('error', () => {});
        watchers.push(w);
      } catch { /* ignore unsupported watch paths */ }
    }
  }

  return { toolCount: tools.length, close: stopAll };
}
