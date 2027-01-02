// Declarative Repo Tools discovery, bundling, reducer publishing, CAS preview sync,
// host-action execution, and managed source watchers (`.tendriller/tools/<id>/tool.json`).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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
const TOOL_KINDS = new Set(['interactive', 'editor', 'inspector', 'preview', 'dashboard', 'custom']);
const fail = (code: string, message: string, exit = 64): Error & { code: string; exit: number } =>
  Object.assign(Error(message), { code, exit });
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function resolveContained(rootDir: string, relPath: unknown, label: string): string {
  if (typeof relPath !== 'string' || !relPath.trim()) throw fail('tool_manifest_invalid', `${label} must be a relative path.`);
  const full = resolve(rootDir, relPath);
  const rel = relative(rootDir, full);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel.includes('\0')) {
    throw fail('tool_manifest_invalid', `${label} ("${relPath}") is outside ${rootDir}.`);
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
    const watchPaths = Array.isArray(raw.watch) ? raw.watch.map((p: unknown) => resolveContained(resolve(repoRoot), p, `${id}.watch`)) : [];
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
  /** Handles its own failures. */
  onTrigger?: (tool: RepoTool, actionName: string, info: { changedFile: string }) => void;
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
        if (!signal?.aborted) onTrigger?.(tool, tool.onWatchChange!, { changedFile: file });
      }, tool.watchDebounceMs));
    };

    // Group watched files by parent directory so atomic save/rename editors still fire events reliably.
    const byDir = new Map<string, Set<string>>();
    for (const target of tool.watchPaths) {
      if (!existsSync(target)) {
        console.error(`Tool ${tool.id} watches ${target}, which does not exist. "watch" takes file paths, not patterns.`);
        continue;
      }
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
        w.on('error', (error: Error) => console.error(`Tool ${tool.id} stopped watching ${dir}: ${error.message}`));
        watchers.push(w);
      } catch (error) {
        console.error(`Tool ${tool.id} cannot watch ${dir}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  return { toolCount: tools.length, close: stopAll };
}

// ---- Self-Building Repo Tools (`tendril hub tool new | docs | sync`) ----

export interface ScaffoldRepoToolOptions {
  readonly title?: string;
  readonly description?: string;
  readonly kind?: string;
  readonly withReducer?: boolean;
  readonly withActions?: boolean;
  readonly force?: boolean;
}

export interface ScaffoldedRepoTool {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
  readonly topic: string;
  readonly dir: string;
  readonly files: readonly string[];
  readonly next: string;
}

/** Scaffold a clean working `.tendriller/tools/<id>/` directory (`tendril hub tool new`). */
export async function scaffoldRepoTool(
  repoRoot: string,
  rawId: string,
  options: ScaffoldRepoToolOptions = {},
): Promise<ScaffoldedRepoTool> {
  const id = rawId.trim().toLowerCase();
  if (!TOOL_ID.test(id)) {
    throw fail('tool_id_invalid', `Invalid tool id "${rawId}". Use lowercase letters, digits, hyphens, or underscores (2–64 chars, starting with a letter).`);
  }
  const kind = (options.kind ?? 'interactive').trim().toLowerCase();
  if (!TOOL_KINDS.has(kind)) {
    throw fail('tool_kind_invalid', `Invalid --kind "${kind}". Use interactive, preview, dashboard, editor, inspector, or custom.`);
  }
  const oneLine = (text: string | undefined) => text?.replace(/\s+/gu, ' ').trim();
  const title = (oneLine(options.title) || id.split(/[-_]+/u).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '));
  const description = oneLine(options.description) || `${title} composable repo tool.`;
  const topic = `tool/${id}`;
  const dir = join(resolve(repoRoot), '.tendriller', 'tools', id);
  const manifestPath = join(dir, 'tool.json');
  if (existsSync(manifestPath) && !options.force) {
    throw fail('tool_already_exists', `Tool "${id}" already exists at ${dir}. Pass --force to overwrite.`);
  }

  await mkdir(dir, { recursive: true });
  const files: string[] = [];

  const manifest: Record<string, unknown> = {
    id,
    title,
    description,
    kind,
    topic,
    view: 'view.mjs',
    ...(options.withReducer ? { reducer: 'reducer.mjs' } : {}),
    ...(options.withActions ? { actions: 'actions.mjs' } : {}),
  };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  files.push(manifestPath);

  const viewPath = join(dir, 'view.mjs');
  const viewSource = options.withReducer
    ? [
        `// Composable browser view for "${title}" (${topic})`,
        'export async function mount({ root, session, topic, tool }) {',
        '  const wrap = document.createElement(\'section\');',
        '  wrap.style.cssText = \'padding:16px;font:14px/1.5 system-ui,sans-serif;display:grid;gap:12px;\';',
        '  const header = document.createElement(\'header\');',
        '  const h2 = document.createElement(\'h2\');',
        '  h2.style.margin = \'0\';',
        '  h2.textContent = tool?.title ?? ' + JSON.stringify(title) + ';',
        '  const p = document.createElement(\'p\');',
        '  p.style.cssText = \'margin:4px 0 0;opacity:.75\';',
        '  p.textContent = tool?.description ?? ' + JSON.stringify(description) + ';',
        '  header.append(h2, p);',
        '  const pre = document.createElement(\'pre\');',
        '  pre.style.cssText = \'margin:0;padding:12px;border-radius:8px;background:rgba(127,127,127,.12);overflow:auto;\';',
        '  const form = document.createElement(\'form\');',
        '  form.style.cssText = \'display:flex;gap:8px;\';',
        '  const input = document.createElement(\'input\');',
        '  input.placeholder = \'Add a note…\';',
        '  input.style.cssText = \'flex:1;padding:8px 10px;border-radius:6px;border:1px solid rgba(127,127,127,.35);\';',
        '  const btn = document.createElement(\'button\');',
        '  btn.type = \'submit\';',
        '  btn.textContent = \'Save\';',
        '  form.append(input, btn);',
        '  wrap.append(header, form, pre);',
        '  root.replaceChildren(wrap);',
        '',
        '  async function refresh() {',
        '    const view = await session.readView();',
        '    try {',
        '      const state = await view.query(topic, null).catch(() => ({ entries: [] }));',
        '      pre.textContent = JSON.stringify(state, null, 2);',
        '    } finally { view.release?.(); }',
        '  }',
        '  form.addEventListener(\'submit\', async ev => {',
        '    ev.preventDefault();',
        '    const text = input.value.trim();',
        '    if (!text) return;',
        '    input.value = \'\';',
        '    await session.submit({ updates: [{ topic, input: { action: \'note\', text } }] });',
        '    await refresh();',
        '  });',
        '  const off = session.onChange?.(() => { void refresh(); });',
        '  await refresh();',
        '  return () => { off?.(); };',
        '}',
        '',
      ].join('\n')
    : [
        `// Composable browser view for "${title}" (${kind})`,
        'export async function mount({ root, tool }) {',
        '  const wrap = document.createElement(\'section\');',
        '  wrap.style.cssText = \'padding:16px;font:14px/1.5 system-ui,sans-serif;display:grid;gap:10px;\';',
        '  const h2 = document.createElement(\'h2\');',
        '  h2.style.margin = \'0\';',
        '  h2.textContent = tool?.title ?? ' + JSON.stringify(title) + ';',
        '  const p = document.createElement(\'p\');',
        '  p.style.cssText = \'margin:0;opacity:.8;\';',
        '  p.textContent = tool?.description ?? ' + JSON.stringify(description) + ';',
        '  wrap.append(h2, p);',
        '  root.replaceChildren(wrap);',
        '  return () => {};',
        '}',
        '',
      ].join('\n');
  await writeFile(viewPath, viewSource, 'utf8');
  files.push(viewPath);

  if (options.withReducer) {
    const reducerPath = join(dir, 'reducer.mjs');
    const reducerSource = [
      `// Deterministic Chronolog reducer for topic "${topic}"`,
      'export default {',
      '  reduce(state, tx, ctx) {',
      '    if (tx.guest !== undefined || !ctx.can(\'write\')) return { ok: false, code: \'writer_required\' };',
      '    const cur = state && typeof state === \'object\' ? state : { entries: [], kv: {} };',
      '    const input = tx.payload;',
      '    if (!input || typeof input !== \'object\') return { ok: false, code: \'invalid_input\' };',
      '    if (input.action === \'note\') {',
      '      const text = String(input.text ?? \'\').trim().slice(0, 2000);',
      '      if (!text) return { ok: false, code: \'text_required\' };',
      '      const entries = [...(cur.entries ?? []), { id: tx.opId, text, author: tx.author, at: Number(tx.authorTimestampMs) }].slice(-200);',
      '      return { ok: true, state: { ...cur, entries } };',
      '    }',
      '    if (input.action === \'set\') {',
      '      const key = String(input.key ?? \'\').trim().slice(0, 64);',
      '      if (!key) return { ok: false, code: \'key_required\' };',
      '      return { ok: true, state: { ...cur, kv: { ...(cur.kv ?? {}), [key]: input.value ?? null } } };',
      '    }',
      '    return { ok: false, code: \'unknown_action\' };',
      '  },',
      '  query(state) {',
      '    return state && typeof state === \'object\' ? state : { entries: [], kv: {} };',
      '  },',
      '  describe() {',
      '    return {',
      `      id: ${JSON.stringify(id)},`,
      '      version: \'1\',',
      '      commands: [',
      '        { name: \'note\', description: \'Append a note entry ({ action: "note", text })\' },',
      '        { name: \'set\', description: \'Set a key/value entry ({ action: "set", key, value })\' },',
      '      ],',
      '      queries: [{ name: \'state\', description: \'Read current tool state\' }],',
      '    };',
      '  },',
      '};',
      '',
    ].join('\n');
    await writeFile(reducerPath, reducerSource, 'utf8');
    files.push(reducerPath);
  }

  if (options.withActions) {
    const actionsPath = join(dir, 'actions.mjs');
    const actionsSource = [
      `// Host-side actions for "${title}" — invoked via \`tendril hub tool run ${id} <action>\``,
      'export const actions = {',
      '  async status({ tool, queryTopic }) {',
      '    const state = await queryTopic().catch(() => null);',
      '    return { ok: true, id: tool.id, topic: tool.topic, state };',
      '  },',
      '  async refresh({ tool, payload, submitTopic }) {',
      '    const text = typeof payload?.text === \'string\' ? payload.text : `Refreshed ${tool.id} at ${new Date().toISOString()}`;',
      '    if (tool.reducerPath) {',
      '      await submitTopic({ action: \'note\', text });',
      '    }',
      '    return { ok: true, refreshed: true, text };',
      '  },',
      '};',
      '',
    ].join('\n');
    await writeFile(actionsPath, actionsSource, 'utf8');
    files.push(actionsPath);
  }

  const readmePath = join(dir, 'README.md');
  const readmeSource = [
    `# ${title}`,
    '',
    description,
    '',
    `- **ID:** \`${id}\``,
    `- **Kind:** \`${kind}\``,
    `- **Topic:** \`${topic}\``,
    `- **Deep link:** \`#/tools/${id}\``,
    '',
    '## Commands',
    '',
    '```sh',
    `tendril hub tool sync ${id}         # Validate manifest + ESM syntax and sync to Project Hub`,
    `tendril hub tool docs ${id}         # Show manifest, README, and declared host actions`,
    ...(options.withReducer ? [`tendril hub tool query ${id}        # Read current ${topic} state`, `tendril hub tool submit ${id} '{"action":"note","text":"Hello"}'`] : []),
    ...(options.withActions ? [`tendril hub tool run ${id} status   # Run host action`] : []),
    '```',
    '',
  ].join('\n');
  await writeFile(readmePath, readmeSource, 'utf8');
  files.push(readmePath);

  return {
    id,
    title,
    kind,
    topic,
    dir,
    files,
    next: `Edit ${dir}, then validate and publish with \`tendril hub tool sync ${id}\`.`,
  };
}

export interface RepoToolDocEntry {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly kind: string;
  readonly topic: string;
  readonly dir: string;
  readonly manifestPath: string;
  readonly hasView: boolean;
  readonly hasReducer: boolean;
  readonly hasActions: boolean;
  readonly hasReadme: boolean;
  readonly actions: readonly string[];
  readonly watchPaths: readonly string[];
  readonly tunnel: RepoToolTunnel | null;
  readonly readme?: string;
  readonly manifest?: Record<string, unknown>;
}

/** Inspect repo tools documentation (`tendril hub tool docs [id]`). */
export async function docsRepoTools(
  repoRoot: string,
  toolId?: string,
): Promise<{ tools: RepoToolDocEntry[]; selected: RepoToolDocEntry | null; text: string }> {
  const discovered = await discoverRepoTools(repoRoot);
  const selectedList = toolId ? discovered.filter(t => t.id === toolId) : discovered;
  if (toolId && selectedList.length === 0) {
    throw fail('tool_not_found', `No repo tool "${toolId}" found in ${join(resolve(repoRoot), '.tendriller', 'tools')}.`);
  }

  const entries: RepoToolDocEntry[] = [];
  for (const tool of selectedList) {
    const readmePath = join(tool.dir, 'README.md');
    const hasReadme = existsSync(readmePath);
    let actionNames: string[] = [];
    if (tool.actionsPath && existsSync(tool.actionsPath)) {
      try {
        const actionsObj = await loadToolActions(tool);
        actionNames = Object.keys(actionsObj).filter(k => typeof actionsObj[k] === 'function').sort();
      } catch {
        actionNames = [];
      }
    }
    const entry: RepoToolDocEntry = {
      id: tool.id,
      title: tool.title,
      description: tool.description,
      kind: tool.kind,
      topic: tool.topic,
      dir: tool.dir,
      manifestPath: tool.manifestPath,
      hasView: Boolean(tool.viewPath && existsSync(tool.viewPath)),
      hasReducer: Boolean(tool.reducerPath && existsSync(tool.reducerPath)),
      hasActions: Boolean(tool.actionsPath && existsSync(tool.actionsPath)),
      hasReadme,
      actions: actionNames,
      watchPaths: tool.watchPaths,
      tunnel: tool.tunnel,
      ...(toolId && hasReadme ? { readme: await readFile(readmePath, 'utf8') } : {}),
      ...(toolId ? { manifest: JSON.parse(await readFile(tool.manifestPath, 'utf8')) as Record<string, unknown> } : {}),
    };
    entries.push(entry);
  }

  if (toolId) {
    const doc = entries[0]!;
    const sections = [
      doc.readme ? doc.readme.trimEnd() : `# ${doc.title}\n\n${doc.description || '(no README.md)'}`,
      '',
      '---',
      'Manifest (`tool.json`):',
      JSON.stringify(doc.manifest ?? {}, null, 2),
      '',
      `Declared host actions: ${doc.actions.length ? doc.actions.join(', ') : '(none)'}`,
    ];
    return { tools: entries, selected: doc, text: sections.join('\n') };
  }

  if (entries.length === 0) {
    return {
      tools: [],
      selected: null,
      text: 'No repo tools found in .tendriller/tools/. Scaffold one with `tendril hub tool new <id> --title "..."`.',
    };
  }

  const width = Math.max(12, ...entries.map(e => e.id.length));
  const lines = [
    `Repo Tools (${entries.length}):`,
    ...entries.map(e => {
      const caps = [e.hasView ? 'view' : null, e.hasReducer ? 'reducer' : null, e.hasActions ? `actions(${e.actions.join(',') || '0'})` : null]
        .filter(Boolean)
        .join(', ');
      return `  ${e.id.padEnd(width)}  [${e.kind.padEnd(11)}]  ${e.title} — ${e.description || e.topic}${caps ? ` (${caps})` : ''}`;
    }),
  ];
  return { tools: entries, selected: null, text: lines.join('\n') };
}

export interface ToolValidationError {
  readonly toolId: string;
  readonly file: string;
  readonly message: string;
}

async function checkJsSyntax(filePath: string): Promise<string | null> {
  const raw = await readFile(filePath, 'utf8');
  let jsSource = raw;
  if (/\.(?:ts|mts)$/u.test(filePath)) {
    try {
      jsSource = stripTypeScriptTypes(raw, { mode: 'strip' });
    } catch (error) {
      return `TypeScript syntax error: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  try {
    const acorn = await import('acorn');
    acorn.parse(jsSource, { ecmaVersion: 'latest', sourceType: 'module' });
    return null;
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === 'ERR_MODULE_NOT_FOUND') {
      // Fall back to esbuild transform if acorn is unavailable (e.g. standalone SEA binary)
      try {
        const esbuild = await import('esbuild') as { transform?(src: string, opts: Record<string, unknown>): Promise<unknown> };
        if (typeof esbuild.transform === 'function') {
          await esbuild.transform(jsSource, { loader: 'js', format: 'esm' });
        }
        return null;
      } catch (esErr) {
        return esErr instanceof Error ? esErr.message : String(esErr);
      }
    }
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Pre-flight validate one or all repo tools (`tool.json`, referenced files exist, valid ESM/TS syntax,
 * and expected exports) before syncing to the live Project Hub.
 */
export async function validateRepoTools(
  repoRoot: string,
  toolIds?: string[] | null,
): Promise<{ ok: boolean; checked: string[]; errors: ToolValidationError[] }> {
  const discovered = await discoverRepoTools(repoRoot);
  const selected = Array.isArray(toolIds) && toolIds.length > 0
    ? discovered.filter(t => toolIds.includes(t.id))
    : discovered;
  if (Array.isArray(toolIds) && toolIds.length > 0 && selected.length === 0) {
    throw fail('tool_not_found', `No repo tool matching ${toolIds.join(', ')} in ${join(resolve(repoRoot), '.tendriller', 'tools')}.`);
  }

  const errors: ToolValidationError[] = [];
  const checked: string[] = [];

  for (const tool of selected) {
    checked.push(tool.id);
    const filesToCheck: { label: string; path: string | null }[] = [
      { label: 'view', path: tool.viewPath },
      { label: 'reducer', path: tool.reducerPath },
      { label: 'actions', path: tool.actionsPath },
    ];
    for (const item of filesToCheck) {
      if (!item.path) continue;
      if (!existsSync(item.path)) {
        errors.push({ toolId: tool.id, file: item.path, message: `Declared ${item.label} file does not exist.` });
        continue;
      }
      const syntaxError = await checkJsSyntax(item.path);
      if (syntaxError) {
        errors.push({ toolId: tool.id, file: item.path, message: syntaxError });
      }
    }
    if (tool.viewPath && existsSync(tool.viewPath) && !errors.some(e => e.file === tool.viewPath)) {
      const src = await readFile(tool.viewPath, 'utf8');
      if (!/\bexport\s+(?:async\s+)?function\s+mount\b|\bexport\s+(?:const|let|var)\s+mount\b|\bexport\s+default\b|\bexport\s*\{[^}]*\bmount\b/u.test(src)) {
        errors.push({ toolId: tool.id, file: tool.viewPath, message: 'View module must export `mount` or a default export.' });
      }
    }
    if (tool.reducerPath && existsSync(tool.reducerPath) && !errors.some(e => e.file === tool.reducerPath)) {
      const src = await readFile(tool.reducerPath, 'utf8');
      if (!/\bexport\s+default\b|\bexport\s+(?:const|function)\s+reduce\b/u.test(src)) {
        errors.push({ toolId: tool.id, file: tool.reducerPath, message: 'Reducer module must export `default` or `reduce`.' });
      }
    }
  }

  return { ok: errors.length === 0, checked, errors };
}
