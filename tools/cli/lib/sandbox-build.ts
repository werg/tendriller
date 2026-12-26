// Local MCP builds a verified source snapshot in memory. SDK selection, configuration and
// publication are owner-side decisions. Source code cannot opt itself into a host build hook.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type * as SourceModule from '@tendriller/core/source';
import type * as PublicationModule from '@tendriller/core/publication';
import type { packageEncryptedSandboxBuild as PackageEncryptedFn } from '@tendriller/core/sandbox-build';
import { pageConfiguration, pageStartupReport, resolveEntryFile, writePageOutput, type PageStartupReport } from './page-config.ts';
import { runPageBuild, PAGE_BUILD_PROTOCOL } from './page-derivation.ts';
import {
  buildPureRuntimePage,
  createWasmPageExecutor,
  servedRuntime,
  buildRuntimeBundle,
  buildRuntimePage,
  loadRuntimeDirectory,
  recordRuntimeBuild,
  RUNTIME_PAGE_PROTOCOL,
  type BuilderPolicy,
  type RecordInputs,
  type WasmPageExecutor,
} from './runtime-bundle.ts';
import type { BuildPlan, BundlePlan, CommitFiles, PublishSession } from './page-publish.ts';
import type { PageContext } from './workspace.ts';
import type { SdkRuntime } from './wasm-page-build.ts';

const failure = (code: string, message: string): Error & { code: string } => Object.assign(Error(message), { code });
const decoder = new TextDecoder('utf-8', { fatal: true });
const engine = {
  type: 'string',
  enum: ['sdk', 'wasm'],
  description: 'wasm (default) uses the local /pkg/tendril-build Oxc compiler on a fresh fork. Use sdk for pinned esbuild.',
};
const ref = { type: 'string', minLength: 1, maxLength: 256 };

interface BuildToolProperty {
  enum?: readonly string[];
  pattern?: string;
}

export const buildTools = [
  {
    name: 'page_os_preview',
    description: 'Inspect outputs staged by chronolog preview on a public or private page. Supply the reviewed treeRoot to publish that exact branch release (encrypted automatically on private pages).',
    inputSchema: {
      type: 'object',
      properties: {
        osName: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,63}$' },
        branch: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,47}$' },
        group: { type: 'string', minLength: 1, maxLength: 128 },
        treeRoot: { type: 'string', pattern: '^cas:sha256-[a-f0-9]{64}$' },
      },
      required: ['branch'],
      additionalProperties: false,
    },
  },
  {
    name: 'page_build',
    description: 'Build a public static or declarative source commit in memory. Returns the commit SHA and release treeRoot for review. Does not publish.',
    inputSchema: { type: 'object', properties: { ref, engine }, additionalProperties: false },
  },
  {
    name: 'page_preview',
    description: 'Publish the exact public build reviewed with page_build to a non-default UI branch. This signs a real release. It does not change the page default route.',
    inputSchema: {
      type: 'object',
      properties: {
        engine,
        commitSha: { type: 'string', pattern: '^[a-f0-9]{40}$' },
        treeRoot: { type: 'string', pattern: '^cas:sha256-[a-f0-9]{64}$' },
        branch: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,47}$' },
      },
      required: ['commitSha', 'treeRoot', 'branch'],
      additionalProperties: false,
    },
  },
] as const;

function validate(name: string, args: Record<string, unknown>): asserts args is Record<string, string> {
  const schema = buildTools.find(tool => tool.name === name)?.inputSchema;
  const required: readonly string[] = schema && 'required' in schema ? schema.required : [];
  if (!schema || required.some(key => !Object.hasOwn(args, key))) {
    throw failure('invalid_arguments', 'Missing build arguments.');
  }
  const properties = schema.properties as Record<string, BuildToolProperty>;
  for (const [key, value] of Object.entries(args)) {
    const field = properties[key];
    if (!field || !Object.hasOwn(properties, key) || typeof value !== 'string' || !value.trim() || value.length > 256 ||
        (field.enum && !field.enum.includes(value)) || (field.pattern && !new RegExp(field.pattern, 'u').test(value))) {
      throw failure('invalid_arguments', 'Invalid ' + key);
    }
  }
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
}: BuildPortablePageOptions): Promise<BuildPortablePageResult> {
  const source = await import('@tendriller/core/source');
  const wasm = createWasmPageExecutor(undefined, workspaceRoot);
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
    await wasm.close();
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
  { commitFiles = null, paranoid = false, sourceDerivation = null }: { commitFiles?: CommitFiles | null; paranoid?: boolean; sourceDerivation?: string | null } = {},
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
  signal?: AbortSignal;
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
  signal,
}: BuildPortableEncryptedPageOptions) {
  const portable = await buildPortablePage({ workspaceRoot, plan, context, commitFiles, signal, writeOutput: false, allowEncrypted: true });
  const packaged = await packageEncryptedPlanBuild(
    plan,
    { ok: true, entries: portable.entries, treeRoot: portable.treeRoot },
    { commitFiles: portable.commitFiles, paranoid, sourceDerivation },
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
  cache?: Awaited<ReturnType<typeof previewCache>>;
  allowEncrypted?: boolean;
}

export interface BuildPublicSnapshotResult {
  built: Map<string, Uint8Array>;
  protocol: string;
  runtimeRoot?: string;
  compilerRef?: string;
  cacheHit?: boolean;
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
  cache,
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
      ...(manifest.sources !== undefined ? { sources: manifest.sources, namlu: manifest.configuration?.namlu } : {}),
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
    const domainFile = files.has('page/domain.ts') ? 'domain.ts' : files.has('page/domain.mjs') ? 'domain.mjs' : null;
    if (!workerPath && !detectedWorker && domainFile) {
      const extraLines = workerConfig
        ? Object.entries(workerConfig).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},\n`).join('')
        : '';
      const generatedWorker =
        `import { servePageWorker } from '@tendriller/kit/helpers/page-worker';\n` +
        `import * as domain from './${domainFile}';\n` +
        (extFile ? `import registerExtensions from './${extFile}';\n` : '') +
        `servePageWorker({\n` +
        `  definition: domain.definition,\n` +
        `  imports: domain.imports,\n` +
        `  topics: domain.topics,\n` +
        `  groups: domain.groups,\n` +
        `  observations: domain.observations ?? null,\n` +
        `${extraLines}${extFile ? '  extensions: registerExtensions,\n' : ''}});\n`;
      files.set('page/worker.mjs', new TextEncoder().encode(generatedWorker));
    }
    const job = { files, runtime: sdk, configuration, signal, wasm };
    let result;
    if (cache) {
      try { result = await buildPureRuntimePage(job, cache); }
      catch (cause) {
        signal?.throwIfAborted();
        if ((cause as { code?: string })?.code === 'preview_tree_mismatch') throw cause;
        // Unavailable mirror or unsettled policy. Recompute locally.
      }
    }
    result ??= await wasm.build({ files, runtime: sdk, configuration, signal });
    return { ...result, inputs: { files, runtime: sdk, params: { protocol: result.protocol, configuration }, wasm } };
  }
  const built = await buildRuntimePage({ runtime: sdk, files, params });
  return { built, protocol: params.protocol, runtimeRoot: sdk.treeRoot, inputs: { files, runtime: sdk, params } };
}

// This optional public store is owned by the operator, separate from the page's device DB.
async function record(inputs: Parameters<typeof recordRuntimeBuild>[1], path: string) {
  const { NativeBytesStore, ContentAddressedStore } = await import('@chronolog/peer-session/native');
  const store = await NativeBytesStore.open(path);
  try { return await recordRuntimeBuild(new ContentAddressedStore({ store }), inputs); }
  finally { await store.close(); }
}

// Mirror selection belongs to the local agent operator, never the page or MCP arguments.
async function previewCache(session: PublishSession, expectedTreeRoot: string, signal?: AbortSignal) {
  const url = process.env.TENDRIL_BUILD_MIRROR;
  if (!url || !session.extensions?.call) return;
  const { createCasMirrorClient } = await import('@chronolog/peer-session/mirror');
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) {
    throw failure('invalid_build_mirror', 'Expected an HTTPS build mirror.');
  }
  const timeout = AbortSignal.timeout(10_000);
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return {
    expectedTreeRoot,
    readPolicy: () => session.extensions!.call('builders.policy') as Promise<BuilderPolicy>,
    mirror: createCasMirrorClient(endpoint.href, {
      fetch: (targetUrl: string | URL | Request, init?: RequestInit) =>
        fetch(targetUrl, { ...init, redirect: 'error', signal: bounded }),
    }),
  };
}

export interface RunBuildToolOptions {
  repo: import('./page-publish.ts').SourceRepo | null;
  context: PageContext;
  runtime?: () => Promise<SdkRuntime>;
  session: PublishSession;
  signal?: AbortSignal;
  source: typeof SourceModule;
  publication: typeof PublicationModule;
  wasm?: WasmPageExecutor;
}

/** Check the named immutable commit and tree before any upload. */
export async function runBuildTool(
  name: string,
  args: Record<string, unknown>,
  { repo, context, runtime, session, signal, source, publication, wasm }: RunBuildToolOptions,
) {
  validate(name, args);
  if (name === 'page_os_preview') {
    const { handleOsPreview } = await import('@tendriller/core/sandbox-build');
    const result = await handleOsPreview(session as Parameters<typeof handleOsPreview>[0], {
      ...args,
      signal,
      request: (path, init) => context.host.request(path, { ...init, signal }),
    });
    const url = result.published
      ? (result.encrypted ? new URL(`#~${result.branch}`, context.page.pageUrl).href : new URL('~' + result.branch + '/', context.page.pageUrl).href)
      : undefined;
    return { ...result, ...(url ? { url } : {}) };
  }
  // Only the OS preview above goes without a repository
  const sources = repo!;
  if (await sources.isPrivateLog() !== false) {
    throw failure('private_source', 'Use the encrypted workspace publication workflow for private pages.');
  }
  const preview = name === 'page_preview';
  if (preview && (!args.branch || args.branch === 'main' || args.branch === (await sources.branches()).defaultBranch)) {
    throw failure('preview_branch_required', 'Select a non-default preview branch.');
  }
  signal?.throwIfAborted();
  const { readBuildFiles } = await import('@tendriller/core/source-upstreams');
  const { files: commitFiles, commit } = await readBuildFiles(sources, preview ? args.commitSha : args.ref);
  if (preview && commit.sha !== args.commitSha) throw failure('preview_commit_mismatch', 'Commit changed.');
  if (args.engine === 'wasm' && !wasm) throw failure('page_build_unsupported', 'Missing local Wasm executor.');
  const portable = args.engine !== 'sdk' && wasm;
  const { built, protocol, runtimeRoot, compilerRef, inputs, cacheHit } = await buildPublicSnapshot({
    ...(preview && portable && args.treeRoot ? { cache: await previewCache(session, args.treeRoot, signal) } : {}),
    commitFiles,
    runtime: portable && !args.engine && !process.env.TENDRIL_SDK_DIR && !process.env.TENDRIL_SDK_TREE
      ? servedRuntime
      : runtime!,
    context,
    source,
    signal,
    ...(portable ? { wasm } : {}),
  });
  const release = await publication.preparePublication([...built].map(([path, bytes]) => ({ path, bytes })));
  const startup = pageStartupReport(built);
  const receipt = {
    commitSha: commit.sha,
    treeRoot: release.treeRoot,
    protocol,
    ...(cacheHit ? { cacheHit } : {}),
    ...(compilerRef ? { compilerRef } : {}),
    ...(runtimeRoot ? { runtimeRoot } : {}),
    ...(startup ? { startup } : {}),
    files: release.files.length,
    bytes: release.files.reduce((sum: number, file: { size: number }) => sum + file.size, 0),
  };
  signal?.throwIfAborted();
  if (!preview) {
    const derivation = inputs && process.env.TENDRIL_BUILD_STORE ? await record(inputs, process.env.TENDRIL_BUILD_STORE) : {};
    return { ...receipt, ...derivation, published: false };
  }
  if (release.treeRoot !== args.treeRoot) throw failure('preview_tree_mismatch', 'Build changed. Review a new page_build result.');
  // The owner signs the release. There is deliberately no fallback to a bootstrap upload.
  const uploaded = await publication.uploadReleaseAssets(
    (path: string, init: Parameters<typeof context.host.request>[1]) => context.host.request(path, { ...init, signal }),
    release.files,
    release.assets,
  );
  signal?.throwIfAborted();
  const branch = args.branch;
  if (!branch) throw failure('preview_branch_required', 'Select a non-default preview branch.');
  const publishingSession = session as unknown as {
    publishRelease(release: { branch: string; treeRoot: string; entry: string; files: Record<string, unknown> }): Promise<unknown>;
  };
  await publishingSession.publishRelease({
    branch,
    treeRoot: release.treeRoot,
    entry: 'index.html',
    files: publication.releaseFileRecord(release.files),
  });
  return {
    ...receipt,
    uploaded,
    published: true,
    branch,
    url: context.page.pageUrl.replace(/\/+$/u, '') + '/~' + branch + '/',
  };
}
