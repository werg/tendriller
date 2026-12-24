// Declarative Repo Tools discovery, bundling, reducer publishing, CAS preview sync,
// host-action execution, and managed source watchers (`.tendriller/tools/<id>/tool.json`).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { publishReducers } from './reducer-publish.mjs';
import { localHubRunner } from './hub-launch.mjs';
import { noContinuationCompiler } from './no-compiler.mjs';
import { assertLoopbackTarget, sanitizeTunnelPath } from '@tendriller/core/tunnel';

/** @typedef {import('./workspace.mjs').Workspace} Workspace */
/** @typedef {import('./agent.mjs').AttachedSession} AttachedSession */
/** @typedef {import('./hub.mjs').ProjectHub} ProjectHub */
/** A tool as `tool.json` declares it, validated, with its paths resolved. @typedef {Awaited<ReturnType<typeof discoverRepoTools>>[number]} RepoTool */
/** Uploads a preview's files to the page's content store (the kit's `publishAssetTree`). @typedef {(session: AttachedSession, files: unknown, options?: unknown) => Promise<unknown>} PublishAssetTree */

const TOOL_ID = /^[a-z][a-z0-9_-]{1,63}$/u;
const TOOL_KINDS = new Set(['editor', 'inspector', 'preview', 'dashboard', 'custom']);
/** @param {string} code @param {string} message */
const fail = (code, message, exit = 64) => Object.assign(Error(message), { code, exit });
const sha256 = (/** @type {Uint8Array} */ bytes) => createHash('sha256').update(bytes).digest('hex');

/** @param {string} rootDir @param {unknown} relPath @param {string} label */
function resolveContained(rootDir, relPath, label) {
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
export async function discoverRepoTools(/** @type {string} */ repoRoot) {
  const toolsDir = join(resolve(repoRoot), '.tendriller', 'tools');
  if (!existsSync(toolsDir)) return [];
  const entries = readdirSync(toolsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  /** @type {{ id: string, title: string, description: string, icon: string, kind: string, topic: string, facetModule: string | null, dir: string, manifestPath: string,
   *   reducerPath: string | null, viewPath: string | null, actionsPath: string | null, watchPaths: string[], onWatchChange: string | null, watchDebounceMs: number,
   *   tunnel: { port: number, host: string, path: string, cmd: string | null, allowReaders: boolean } | null }[]} */
  const out = [];
  for (const dirent of entries) {
    if (!dirent.isDirectory()) continue;
    const dir = join(toolsDir, dirent.name);
    const manifestPath = join(dir, 'tool.json');
    if (!existsSync(manifestPath)) continue;
    let raw;
    try { raw = JSON.parse(await readFile(manifestPath, 'utf8')); }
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
    const watchPaths = Array.isArray(raw.watch) ? raw.watch.map((/** @type {unknown} */ p) => resolve(repoRoot, String(p))) : [];
    const onWatchChange = typeof raw.onWatchChange === 'string' && raw.onWatchChange.trim() ? raw.onWatchChange.trim() : null;
    const watchDebounceMs = Number.isFinite(raw.watchDebounceMs) ? Math.max(250, Math.min(60_000, Number(raw.watchDebounceMs))) : 1500;
    let tunnel = null;
    if (raw.tunnel && typeof raw.tunnel === 'object') {
      const target = assertLoopbackTarget({ host: raw.tunnel.host ?? '127.0.0.1', port: raw.tunnel.port });
      tunnel = {
        port: target.port,
        host: target.host,
        path: sanitizeTunnelPath(raw.tunnel.path ?? '/'),
        cmd: typeof raw.tunnel.cmd === 'string' && raw.tunnel.cmd.trim() ? raw.tunnel.cmd.trim() : null,
        allowReaders: Boolean(raw.tunnel.allowReaders),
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
 * Bundle a tool's browser `view.mjs` into one self-contained ESM bundle ready for CAS upload.
 * Uses `esbuild` when available in the workspace, and automatically falls back to zero-esbuild
 * bare-import rewriting against Tendriller's shared `/_tendril/sdk/*` importmap in SEA / Oxc-only environments.
 */
export async function bundleToolView(/** @type {string} */ viewPath) {
  let esbuildMod = null;
  try { esbuildMod = await import('esbuild'); } catch { /* fall back to zero-esbuild ESM rewrite */ }
  if (esbuildMod && typeof esbuildMod.build === 'function') {
    const result = await esbuildMod.build({
      entryPoints: [viewPath],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      logLevel: 'silent',
      plugins: [noContinuationCompiler],
    });
    const bytes = new Uint8Array(result.outputFiles[0].contents);
    return { bytes, sha256: sha256(bytes) };
  }
  const { defaultRuntimeImportmap } = await import('@tendriller/core/sandbox-build');
  const imports = defaultRuntimeImportmap().imports;
  const raw = await readFile(viewPath, 'utf8');
  const rewritten = raw
    .replace(/(\b(?:from|import)\s*['"])([^'"]+)(['"])/gu, (/** @type {string} */ m, /** @type {string} */ pre, /** @type {string} */ spec, /** @type {string} */ post) => (Object.hasOwn(imports, spec) ? `${pre}${imports[spec]}${post}` : m))
    .replace(/(\bimport\s*\(\s*['"])([^'"]+)(['"]\s*\))/gu, (/** @type {string} */ m, /** @type {string} */ pre, /** @type {string} */ spec, /** @type {string} */ post) => (Object.hasOwn(imports, spec) ? `${pre}${imports[spec]}${post}` : m));
  const bytes = new TextEncoder().encode(rewritten);
  return { bytes, sha256: sha256(bytes) };
}

/** Load a tool's optional host-side `actions.mjs` map. */
/**
 * @param {{ actionsPath?: string | null } | null | undefined} tool
 * @returns {Promise<Record<string, unknown>>}
 */
export async function loadToolActions(tool) {
  if (!tool?.actionsPath || !existsSync(tool.actionsPath)) return {};
  const mod = await import(`${pathToFileURL(tool.actionsPath).href}?t=${Date.now()}`);
  return mod.actions ?? mod.default ?? {};
}

/** Execute one named host action from a tool's `actions.mjs` with full hub + CAS context. */
export async function runToolAction(/** @type {RepoTool} */ tool, /** @type {string} */ actionName, /** @type {{ workspace?: Workspace, hub?: ProjectHub, session: AttachedSession, repoRoot?: string, machine?: unknown, payload?: unknown, publishAssetTree: PublishAssetTree, signal?: AbortSignal }} */ { workspace, hub, session, repoRoot, machine, payload = {}, publishAssetTree, signal }) {
  const actions = await loadToolActions(tool);
  const fn = Object.hasOwn(actions, actionName) ? actions[actionName] : null;
  if (typeof fn !== 'function') {
    throw fail('tool_action_unknown', `Tool "${tool.id}" has no action "${actionName}" in ${tool.actionsPath ?? 'actions.mjs'}.`);
  }
  const queryTopic = async (arg = null) => {
    const view = await session.readView();
    try { return await view.query(tool.topic, arg); }
    finally { await view.release?.(); }
  };
  const submitTopic = async (/** @type {unknown} */ input, /** @type {{ operationId?: string }} */ { operationId } = {}) => {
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
  return fn({
    workspace,
    hub,
    session,
    repoRoot,
    machine,
    tool,
    payload,
    publishAssetTree: (/** @type {unknown} */ files, /** @type {unknown} */ opts) => publishAssetTree(session, files, opts),
    queryTopic,
    submitTopic,
    signal,
  });
}

/**
 * Sync one or all `.tendriller/tools/<id>/` definitions onto the live Project Hub:
 * 1. Publishes/binds `reducer.mjs` onto `tool/<id>` (its code is public content on the log, its data encrypted on private logs).
 * 2. Bundles `view.mjs` and uploads to deduplicated Chronolog CAS (`session.content.put`).
 * 3. Registers/updates the tool in `hub.tools` so every browser immediately gets `#/tools/<id>`.
 * 4. Optionally runs `rebuild_preview` if present and requested (or on first sync).
 */
export async function syncRepoTools(/** @type {Workspace} */ workspace, /** @type {ProjectHub} */ hub, /** @type {AttachedSession} */ session, /** @type {{ repoRoot: string, toolIds?: string[] | null, withPreview?: boolean, publishAssetTree: PublishAssetTree, signal?: AbortSignal }} */ { repoRoot, toolIds = null, withPreview = false, publishAssetTree, signal }) {
  const discovered = await discoverRepoTools(repoRoot);
  const selected = Array.isArray(toolIds) && toolIds.length
    ? discovered.filter(t => toolIds.includes(t.id))
    : discovered;
  if (Array.isArray(toolIds) && toolIds.length && !selected.length) {
    throw fail('tool_not_found', `No repo tool matching ${toolIds.join(', ')} in ${join(repoRoot, '.tendriller/tools')}.`);
  }

  const requireAccepted = async (/** @type {{ materialized(options: { signal: AbortSignal }): Promise<{ outcome: string, rejectionCode?: string | null }> } | null | undefined} */ op, /** @type {string} */ step) => {
    if (!op) throw fail('tool_sync_failed', step + ' returned no operation.', 1);
    const outcome = await op.materialized({ signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]) });
    if (outcome.outcome !== 'accepted') throw fail(outcome.rejectionCode ?? 'tool_sync_failed', step + ' failed (' + (outcome.rejectionCode ?? outcome.outcome) + ').', 1);
  };
  const existingView = await hub.view();
  const results = [];

  for (const tool of selected) {
    let reducerPublished = false;
    if (tool.reducerPath && existsSync(tool.reducerPath)) {
      const source = await readFile(tool.reducerPath, 'utf8');
      const moduleSpec = `app/tool/${tool.id}`;
      // A tool topic the Hub's log does not have yet is bound into its default domain
      try {
        await publishReducers(session, {
          sources: { [moduleSpec]: source },
          topics: { [tool.topic]: { module: moduleSpec } },
        });
        reducerPublished = true;
      } catch (error) {
        const { code, message } = /** @type {{ code?: string, message?: string }} */ (error) ?? {};
        throw fail(code ?? 'tool_sync_failed', `Publishing the ${tool.id} reducer failed: ${message ?? error}`, 1);
      }
    }

    /** @type {unknown} */
    let viewRef = null;
    let viewSha = null;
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

    let previewResult = null;
    const prior = (/** @type {{ tools?: { id: string, previewRef?: unknown }[] }} */ (existingView).tools ?? []).find(t => t.id === tool.id);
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

/**
 * Start managed debounced file watchers for every repo tool that declares `watch` + `onWatchChange`.
 * Runs inside `tendril hub runner` so repos never need bespoke watcher daemons.
 */
export async function startRepoToolWatchers(/** @type {string} */ repoRoot, /** @type {{ onTrigger?: (tool: RepoTool, actionName: string, info: { changedFile: string }) => unknown, signal?: AbortSignal }} */ { onTrigger, signal } = {}) {
  const tools = (await discoverRepoTools(repoRoot)).filter(t => t.watchPaths.length > 0 && t.onWatchChange);
  /** @type {import('node:fs').FSWatcher[]} */
  const watchers = [];
  const timers = new Map();

  const stopAll = () => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const w of watchers) { try { w.close(); } catch {} }
    watchers.length = 0;
  };
  signal?.addEventListener('abort', stopAll, { once: true });

  for (const tool of tools) {
    const trigger = (/** @type {string} */ file) => {
      if (signal?.aborted) return;
      const prior = timers.get(tool.id);
      if (prior) clearTimeout(prior);
      timers.set(tool.id, setTimeout(() => {
        timers.delete(tool.id);
        if (!signal?.aborted) void Promise.resolve(onTrigger?.(tool, /** @type {string} */ (tool.onWatchChange), { changedFile: file })).catch(() => {});
      }, tool.watchDebounceMs));
    };

    // Group watched files by parent directory so atomic save/rename editors still fire events reliably.
    const byDir = new Map();
    for (const target of tool.watchPaths) {
      if (!existsSync(target)) continue;
      const dir = dirname(target);
      const name = basename(target);
      (byDir.get(dir) ?? byDir.set(dir, new Set()).get(dir)).add(name);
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
