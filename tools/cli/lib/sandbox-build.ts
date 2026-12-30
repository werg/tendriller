// Builds of a page's own files with the compiler that Chronolog OS runs too. SDK selection, configuration and
// publication are owner-side decisions. Source code cannot opt itself into a host build hook.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type * as SourceModule from '@tendriller/core/source';
import type { packageEncryptedSandboxBuild as PackageEncryptedFn } from '@tendriller/core/sandbox-build';
import { pageConfiguration, pageStartupReport, resolveEntryFile, writePageOutput, type PageStartupReport } from './page-config.ts';
import { runPageBuild, PAGE_BUILD_PROTOCOL } from './page-derivation.ts';
import {
  createWasmPageExecutor,
  servedRuntime,
  buildRuntimeBundle,
  buildRuntimePage,
  loadRuntimeDirectory,
  RUNTIME_PAGE_PROTOCOL,
  type RecordInputs,
  type WasmPageExecutor,
} from './runtime-bundle.ts';
import type { BuildPlan, BundlePlan, CommitFiles } from './page-publish.ts';
import type { PageContext } from './workspace.ts';
import type { SdkRuntime } from './wasm-page-build.ts';

const failure = (code: string, message: string): Error & { code: string } => Object.assign(Error(message), { code });
const decoder = new TextDecoder('utf-8', { fatal: true });
/** A builder that starts now, for a page whose files come later. */
export function warmPageBuilder(workspaceRoot: string): ReturnType<typeof createWasmPageExecutor> {
  const builder = createWasmPageExecutor(undefined, workspaceRoot);
  builder.warm().catch(() => {}); // the build itself says what is wrong
  return builder;
}

/** Reuse the same SDK, including concurrent cold requests. Never cache page inputs or releases. */
export function workspaceRuntime(workspaceRoot: string): () => Promise<SdkRuntime> {
  let ready: Promise<SdkRuntime> | undefined;
  return () => ready ??= (async () => {
    if (process.env.TENDRIL_SDK_DIR || process.env.TENDRIL_SDK_TREE) {
      if (!process.env.TENDRIL_SDK_DIR) throw failure('runtime_directory_required', 'Set TENDRIL_SDK_DIR to the SDK mirror.');
      return loadRuntimeDirectory(process.env.TENDRIL_SDK_DIR, process.env.TENDRIL_SDK_TREE);
    }
    const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/log-service');
    const sharedDir = join(workspaceRoot, 'shared');
    return buildRuntimeBundle({
      workspaceRoot,
      sharedDir: existsSync(sharedDir) ? sharedDir : undefined,
      cas: new ContentAddressedStore({ store: new MemoryBytesStore() }),
    });
  })().catch(error => { ready = undefined; throw error; });
}

// Workspace builds and commit builds use the same Oxc inputs (public AND two-layer encrypted).
export function usePortableBuild(plan: BuildPlan): boolean {
  const { source, mode } = plan;
  const pub = source.manifest?.publication;
  const pubOk = pub == null || pub === 'public' || pub === 'auto' || pub === 'encrypted'
    || (typeof pub === 'object' && !Array.isArray(pub) && !(Array.isArray(pub.sharedDependencies) && pub.sharedDependencies.length > 0));
  const hasExtraModules = Array.isArray(source.manifest?.modules) && source.manifest.modules.length > 0;
  const defaultEntry = resolveEntryFile(source.directory, 'page') ?? 'page.mjs';
  return mode === 'bundle' && (source.kind === 'declarative' || (source.kind === 'instance' && Boolean(source.manifest))) &&
    !hasExtraModules &&
    !resolveEntryFile(source.directory, 'build') && !resolveEntryFile(source.directory, 'publish') &&
    /^page\.(?:m?js|jsx|tsx?)$/u.test(source.manifest!.entry ?? defaultEntry) &&
    (!source.manifest?.worker || typeof source.manifest.worker === 'object' || /^worker\.(?:ts|mjs)$/u.test(source.manifest.worker)) &&
    (resolveEntryFile(source.directory, 'worker') !== null || resolveEntryFile(source.directory, 'domain') !== null) &&
    pubOk;
}

export interface BuildPortablePageOptions {
  workspaceRoot: string;
  plan: BundlePlan;
  context: PageContext;
  commitFiles?: Map<string, Uint8Array>;
  signal?: AbortSignal;
  writeOutput?: boolean;
  allowEncrypted?: boolean;
  /** A builder that whoever made it closes. */
  wasm?: ReturnType<typeof createWasmPageExecutor>;
}

export interface BuildPortablePageResult {
  mode: 'bundle';
  verifiable: true;
  protocol: string;
  engine: 'tendril-build.wasm';
  treeRoot: string;
  runtimeRoot?: string;
  compilerRef?: string;
  startup: PageStartupReport | undefined;
  built: Map<string, Uint8Array>;
  entries: { path: string; bytes: Uint8Array }[];
  commitFiles: Map<string, Uint8Array>;
}

export async function buildPortablePage({
  workspaceRoot,
  plan,
  context,
  commitFiles,
  signal,
  writeOutput = true,
  allowEncrypted = false,
  wasm: given,
}: BuildPortablePageOptions): Promise<BuildPortablePageResult> {
  const source = await import('@tendriller/core/source');
  const wasm = given ?? createWasmPageExecutor(undefined, workspaceRoot);
  try {
    if (!commitFiles) {
      const { collectDirectorySourceFiles } = await import('./source-git.ts');
      const { files, fileModes } = await collectDirectorySourceFiles(plan.source.directory);
      commitFiles = new Map(Object.entries(files).filter(([path]) => fileModes[path] !== '120000'));
    }
    const manifestBytes = commitFiles.get('tendril.json');
    if (!manifestBytes || JSON.stringify(JSON.parse(decoder.decode(manifestBytes))) !== JSON.stringify(plan.source.manifest)) {
      throw failure('page_build_uncommitted', 'The build manifest differs from the selected source snapshot.');
    }
    const result = await buildPublicSnapshot({
      commitFiles: new Map([...commitFiles].map(([path, bytes]) => [path, { bytes }])),
      runtime: servedRuntime,
      context,
      source,
      wasm,
      signal,
      configuration: plan.params.configuration,
      allowEncrypted,
    });
    if (result.built.has('index.html') && plan.params?.html) {
      const { interpolateHtml } = await import('@tendriller/core/sandbox-build');
      const filled = interpolateHtml(decoder.decode(result.built.get('index.html')), plan.params.html.params ?? {}, plan.params.html.pageName ?? '');
      result.built.set('index.html', Buffer.from(filled, 'utf8'));
    }
    const extFile = commitFiles.has('worker-extensions.ts')
      ? 'worker-extensions.ts'
      : commitFiles.has('worker-extensions.mjs') ? 'worker-extensions.mjs' : null;
    if (extFile && !result.built.has(extFile)) {
      result.built.set(extFile, commitFiles.get(extFile)!);
    }
    const { preparePublication } = await import('@tendriller/core/publication');
    const entries = [...result.built].map(([path, bytes]) => ({ path, bytes }));
    const { treeRoot } = await preparePublication(entries);
    signal?.throwIfAborted();
    if (writeOutput) await writePageOutput(plan.source.output, result.built);
    return {
      mode: plan.mode,
      verifiable: true,
      protocol: result.protocol,
      engine: 'tendril-build.wasm',
      treeRoot,
      runtimeRoot: result.runtimeRoot,
      compilerRef: result.compilerRef,
      startup: pageStartupReport(result.built),
      built: result.built,
      entries,
      commitFiles,
    };
  } catch (cause) {
    if (writeOutput) {
      const { rm } = await import('node:fs/promises');
      await rm(plan.source.output, { recursive: true, force: true });
    }
    throw cause;
  } finally {
    if (!given) await wasm.close();
  }
}

/**
 * Shared two-layer encrypted packager for both in-log (`buildPageOnSandbox`) and offline
 * (`buildPortablePage`) Oxc Wasm builds. Reads any extra copied/encrypted assets and
 * on-demand `encryptedBlobs` from the commit/directory and delegates to `packageEncryptedSandboxBuild`.
 */
export async function packageEncryptedPlanBuild(
  plan: BundlePlan,
  built: Parameters<typeof PackageEncryptedFn>[0],
  { commitFiles = null, paranoid = false, sourceDerivation = null, branch = 'main' }: { commitFiles?: CommitFiles | null; paranoid?: boolean; sourceDerivation?: string | null; branch?: string } = {},
) {
  const { readFile } = await import('node:fs/promises');
  const { packageEncryptedSandboxBuild } = await import('@tendriller/core/sandbox-build');
  const rootDir = plan.collect?.rootDir ?? plan.pageDir;
  const filesMap = commitFiles instanceof Map ? commitFiles : null;
  const rawHtmlBytes = filesMap?.get('index.html');
  const rawHtml = rawHtmlBytes
    ? decoder.decode(rawHtmlBytes instanceof Uint8Array ? rawHtmlBytes : rawHtmlBytes.bytes)
    : (existsSync(join(rootDir, 'index.html')) ? await readFile(join(rootDir, 'index.html'), 'utf8') : null);
  const builtPaths = new Set((built.entries ?? []).map(e => e.path));
  const extraEncryptedFiles: { path: string; bytes: Uint8Array }[] = [];
  for (const relPath of [...(plan.params.copy ?? []), ...(plan.publication?.encryptedAssets ?? [])]) {
    if (builtPaths.has(relPath)) continue;
    const fromCommit = filesMap?.get(relPath);
    if (fromCommit) {
      extraEncryptedFiles.push({ path: relPath, bytes: fromCommit instanceof Uint8Array ? fromCommit : fromCommit.bytes });
      continue;
    }
    const abs = existsSync(join(plan.pageDir, relPath)) ? join(plan.pageDir, relPath) : join(rootDir, relPath);
    if (existsSync(abs)) extraEncryptedFiles.push({ path: relPath, bytes: new Uint8Array(await readFile(abs)) });
  }
  const externalBlobs: { name: string; path: string; bytes: Uint8Array }[] = [];
  for (const [name, relPath] of Object.entries(plan.publication?.encryptedBlobs ?? {})) {
    const abs = existsSync(join(plan.pageDir, relPath)) ? join(plan.pageDir, relPath) : join(rootDir, relPath);
    if (existsSync(abs)) externalBlobs.push({ name, path: relPath, bytes: new Uint8Array(await readFile(abs)) });
  }
  return packageEncryptedSandboxBuild(built, {
    configuration: plan.params.configuration,
    params: plan.params.html?.params ?? {},
    pageName: plan.params.html?.pageName ?? '',
    publication: plan.publication ?? {},
    branch,
    paranoid,
    sourceDerivation,
    rawHtml,
    entry: plan.params.entry ?? 'page.mjs',
    extraEncryptedFiles,
    externalBlobs,
  });
}

export interface BuildPortableEncryptedPageOptions {
  workspaceRoot: string;
  plan: BundlePlan;
  context: PageContext;
  commitFiles?: Map<string, Uint8Array>;
  paranoid?: boolean;
  sourceDerivation?: string | null;
  branch?: string;
  signal?: AbortSignal;
  wasm?: ReturnType<typeof createWasmPageExecutor>;
}

/**
 * Offline/local Oxc Wasm two-layer encrypted build: compiles with `buildPortablePage` (zero esbuild)
 * and packages into `{ publicFiles, encryptedFiles, externalBlobs, entry, css, encryptedParams, receipt }`
 * via the shared `packageEncryptedPlanBuild` helper.
 */
export async function buildPortableEncryptedPage({
  workspaceRoot,
  plan,
  context,
  commitFiles,
  paranoid = false,
  sourceDerivation = null,
  branch,
  signal,
  wasm,
}: BuildPortableEncryptedPageOptions) {
  const portable = await buildPortablePage({ workspaceRoot, plan, context, commitFiles, signal, wasm, writeOutput: false, allowEncrypted: true });
  const packaged = await packageEncryptedPlanBuild(
    plan,
    { ok: true, entries: portable.entries, treeRoot: portable.treeRoot },
    { commitFiles: portable.commitFiles, paranoid, sourceDerivation, branch },
  );
  return { ...packaged, protocol: portable.protocol, compilerRef: portable.compilerRef, runtimeRoot: portable.runtimeRoot };
}

export interface BuildPublicSnapshotOptions {
  commitFiles: Map<string, { bytes: Uint8Array }>;
  runtime: () => Promise<SdkRuntime>;
  context: PageContext;
  source: typeof SourceModule;
  wasm?: WasmPageExecutor;
  signal?: AbortSignal;
  configuration?: unknown;
  allowEncrypted?: boolean;
}

export interface BuildPublicSnapshotResult {
  built: Map<string, Uint8Array>;
  protocol: string;
  runtimeRoot?: string;
  compilerRef?: string;
  inputs?: RecordInputs;
}

export async function buildPublicSnapshot({
  commitFiles,
  runtime,
  context,
  source,
  wasm,
  signal,
  configuration: prepared,
  allowEncrypted = false,
}: BuildPublicSnapshotOptions): Promise<BuildPublicSnapshotResult> {
  source.assertPublicSourceSafe(commitFiles.keys());
  for (const path of ['build.ts', 'build.mjs', 'publish.ts', 'publish.mjs', 'instance.json']) {
    if (commitFiles.has(path)) throw failure('page_build_unsupported', 'Use the workspace CLI for ' + path + '.');
  }
  const files = new Map([...commitFiles].map(([path, { bytes }]) => ['page/' + path, bytes]));
  if (!files.has('page/tendril.json')) {
    const params = { mode: 'copy', root: 'page', protocol: PAGE_BUILD_PROTOCOL };
    return { built: await runPageBuild({ files, params }, {}), protocol: params.protocol };
  }
  const raw = JSON.parse(decoder.decode(files.get('page/tendril.json'))) as Record<string, unknown>;
  const manifest = source.validatePageManifest(raw);
  if (!allowEncrypted && raw.publication != null && raw.publication !== 'public' && raw.publication !== 'auto') {
    throw failure('publication_mode_unsupported', 'Use the workspace CLI for custom publication policies.');
  }
  // The SDK bundles arbitrary committed entries to fixed release names. Oxc preserves
  // source paths, so it still needs the conventional page and Worker names.
  const workerConfig = manifest.worker && typeof manifest.worker === 'object' && !Array.isArray(manifest.worker) ? { ...manifest.worker } : null;
  const workerPath = typeof manifest.worker === 'string' ? manifest.worker : null;
  if (wasm && (!/^page\.(?:m?js|jsx|tsx?)$/u.test(manifest.entry) || (workerPath && !/^worker\.(?:ts|mjs)$/u.test(workerPath)))) {
    throw failure('page_build_unsupported', 'Use the SDK engine for custom module names.');
  }
  for (const [key, path] of [['html', manifest.html], ['entry', manifest.entry], ['worker', workerPath]] as ['html' | 'entry' | 'worker', string | null | undefined][]) {
    // Oxc synthesizes the default index when no HTML path or file was supplied.
    if (path == null || (wasm && key === 'html' && raw.html == null)) continue;
    const supported = key === 'html' ? /\.html$/u : /\.(?:m?js|jsx|tsx?)$/u;
    if ((raw[key] != null && raw[key] !== path) || !supported.test(path)) {
      throw failure('page_build_unsupported', 'Expected a relative ' + key + ' source path with a supported extension.');
    }
    if (!commitFiles.has(path)) throw failure('page_build_entry_missing', path + ' is missing from the commit.');
  }
  if (!Array.isArray(raw.copy ?? [])) throw failure('invalid_arguments', 'copy must list files.');
  const copy = ((raw.copy ?? []) as unknown[]).map(path => {
    if (typeof path !== 'string' || path !== source.normalizeSourcePath(path) ||
        /^(?:index\.html|page\.mjs|worker\.mjs|configuration\.json|tendriller-boot\.json|importmap\.json|(?:runtime|assets)\/.*)$/u.test(path)) {
      throw failure('page_build_collision', 'Invalid copy target.');
    }
    return path;
  });
  const extFile = commitFiles.has('worker-extensions.ts')
    ? 'worker-extensions.ts'
    : commitFiles.has('worker-extensions.mjs') ? 'worker-extensions.mjs' : null;
  const effectiveWorker = workerConfig || extFile
    ? { ...(workerConfig ?? {}), ...(extFile && !workerConfig?.extensions ? { extensions: `./${extFile}` } : {}) }
    : null;
  const configuration = (prepared ?? await pageConfiguration(context, {
    configuration: {
      ...(manifest.starter ? { starter: manifest.starter } : {}),
      ...(manifest.upstreamUrl ? { upstreamUrl: manifest.upstreamUrl } : {}),
      ...(effectiveWorker ? { worker: effectiveWorker } : {}),
    },
  })) as object;
  const sdk = await runtime();
  const detectedWorker = files.has('page/worker.ts') ? 'worker.ts' : files.has('page/worker.mjs') ? 'worker.mjs' : null;
  const params = {
    protocol: RUNTIME_PAGE_PROTOCOL,
    entry: manifest.entry,
    root: 'page',
    copy,
    configuration,
    workerEntry: workerPath ?? (!workerConfig ? detectedWorker : null),
    html: { pageName: context.page.name ?? '', ...(manifest.html !== 'index.html' ? { path: manifest.html } : {}) },
  };
  if (wasm) {
    // tendril-build.wasm synthesizes a minimal `servePageWorker({ definition })` stub when
    // worker.mjs is omitted, which omits `imports`, `topics`, `groups`, `observations`, and
    // declarative `worker` options needed by `--browser-first` pages. Provide the full
    // declarative Worker source before invoking tendril-build.wasm so Oxc rewrites its imports.
    const { generatedPageWorker } = await import('@tendriller/core/sandbox-build');
    const generated = generatedPageWorker(path => files.has('page/' + path), manifest.worker);
    if (generated !== null) files.set('page/worker.mjs', new TextEncoder().encode(generated));
    const job = { files, runtime: sdk, configuration, signal };
    const result = await wasm.build(job);
    return { ...result, inputs: { files, runtime: sdk, params: { protocol: result.protocol, configuration }, wasm } };
  }
  const built = await buildRuntimePage({ runtime: sdk, files, params });
  return { built, protocol: params.protocol, runtimeRoot: sdk.treeRoot, inputs: { files, runtime: sdk, params } };
}
