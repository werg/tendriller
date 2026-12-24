// Local MCP builds a verified source snapshot in memory. SDK selection, configuration and
// publication are owner-side decisions. Source code cannot opt itself into a host build hook.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pageConfiguration, pageStartupReport, writePageOutput } from './page-config.mjs';
import { runPageBuild, PAGE_BUILD_PROTOCOL } from './page-derivation.mjs';
import { buildPureRuntimePage, createWasmPageExecutor, servedRuntime, buildRuntimeBundle, buildRuntimePage, loadRuntimeDirectory, recordRuntimeBuild, RUNTIME_PAGE_PROTOCOL } from './runtime-bundle.mjs';

/** @typedef {import('./page-publish.mjs').BuildPlan} BuildPlan */
/** @typedef {import('./page-publish.mjs').BundlePlan} BundlePlan */
/** @typedef {import('./page-publish.mjs').CommitFiles} CommitFiles */
/** @typedef {import('./workspace.mjs').PageContext} PageContext */
/** @typedef {import('./runtime-bundle.mjs').WasmPageExecutor} WasmPageExecutor */
/** @typedef {import('./wasm-page-build.mjs').SdkRuntime} SdkRuntime */

const failure = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(Error(message), { code });
const decoder = new TextDecoder('utf-8', { fatal: true });
const engine = { type: 'string', enum: ['sdk', 'wasm'], description: 'wasm (default) uses the local /pkg/tendril-build Oxc compiler on a fresh fork. Use sdk for pinned esbuild.' };
const ref = { type: 'string', minLength: 1, maxLength: 256 };

export const buildTools = [
  {
    name: 'page_os_preview',
    description: 'Inspect outputs staged by chronolog preview on a public or private page. Supply the reviewed treeRoot to publish that exact branch release (encrypted automatically on private pages).',
    inputSchema: { type: 'object', properties: {
      osName: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,63}$' },
      branch: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,47}$' },
      group: { type: 'string', minLength: 1, maxLength: 128 },
      treeRoot: { type: 'string', pattern: '^cas:sha256-[a-f0-9]{64}$' },
    }, required: ['branch'], additionalProperties: false },
  },
  {
    name: 'page_build',
    description: 'Build a public static or declarative source commit in memory. Returns the commit SHA and release treeRoot for review. Does not publish.',
    inputSchema: { type: 'object', properties: { ref, engine }, additionalProperties: false },
  },
  {
    name: 'page_preview',
    description: 'Publish the exact public build reviewed with page_build to a non-default UI branch. This signs a real release. It does not change the page default route.',
    inputSchema: { type: 'object', properties: {
      engine, commitSha: { type: 'string', pattern: '^[a-f0-9]{40}$' },
      treeRoot: { type: 'string', pattern: '^cas:sha256-[a-f0-9]{64}$' },
      branch: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,47}$' },
    }, required: ['commitSha', 'treeRoot', 'branch'], additionalProperties: false },
  },
];

/**
 * @param {string} name @param {Record<string, unknown>} args a tool call's arguments, as sent
 * @returns {asserts args is Record<string, string>}
 */
function validate(name, args) {
  const schema = buildTools.find(tool => tool.name === name)?.inputSchema;
  if (!schema || (schema.required ?? []).some(key => !Object.hasOwn(args, key))) throw failure('invalid_arguments', 'Missing build arguments.');
  for (const [key, value] of Object.entries(args)) {
    const field = /** @type {Record<string, { enum?: string[], pattern?: string }>} */ (/** @type {unknown} */ (schema.properties))[key];
    if (!Object.hasOwn(schema.properties, key) || typeof value !== 'string' || !value.trim() || value.length > 256 ||
        (field.enum && !field.enum.includes(value)) || (field.pattern && !new RegExp(field.pattern, 'u').test(value))) throw failure('invalid_arguments', 'Invalid ' + key);
  }
}

/** Reuse the same SDK, including concurrent cold requests. Never cache page inputs or releases. */
export function workspaceRuntime(/** @type {string} */ workspaceRoot) {
  /** @type {Promise<SdkRuntime> | undefined} */
  let ready;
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
export function usePortableBuild(/** @type {BuildPlan} */ plan) {
  const { source, mode } = plan;
  const pub = source.manifest?.publication;
  const pubOk = pub == null || pub === 'public' || pub === 'auto' || pub === 'encrypted'
    || (typeof pub === 'object' && !Array.isArray(pub) && !(Array.isArray(pub.sharedDependencies) && pub.sharedDependencies.length > 0));
  const hasExtraModules = Array.isArray(source.manifest?.modules) && source.manifest.modules.length > 0;
  return mode === 'bundle' && (source.kind === 'declarative' || (source.kind === 'instance' && Boolean(source.manifest))) &&
    !hasExtraModules &&
    !existsSync(join(source.directory, 'build.mjs')) && !existsSync(join(source.directory, 'publish.mjs')) &&
    /^page\.(mjs|jsx|tsx?)$/u.test(/** @type {NonNullable<typeof source.manifest>} declarative and kept instances carry one */ (source.manifest).entry ?? 'page.mjs') &&
    (!source.manifest?.worker || typeof source.manifest.worker === 'object' || source.manifest.worker === 'worker.mjs') &&
    (existsSync(join(source.directory, 'worker.mjs')) || existsSync(join(source.directory, 'domain.mjs'))) &&
    pubOk;
}

/**
 * @param {{ workspaceRoot: string, plan: BundlePlan, context: PageContext, commitFiles?: Map<string, Uint8Array>, signal?: AbortSignal, writeOutput?: boolean, allowEncrypted?: boolean }} options
 */
export async function buildPortablePage({ workspaceRoot, plan, context, commitFiles, signal, writeOutput = true, allowEncrypted = false }) {
  const source = await import('@tendriller/core/source');
  const wasm = createWasmPageExecutor(undefined, workspaceRoot);
  try {
    if (!commitFiles) {
      const { collectDirectorySourceFiles } = await import('./source-git.mjs');
      const { files, fileModes } = await collectDirectorySourceFiles(plan.source.directory);
      commitFiles = new Map(Object.entries(files).filter(([path]) => fileModes[path] !== '120000'));
    }
    const manifestBytes = commitFiles.get('tendril.json');
    if (!manifestBytes || JSON.stringify(JSON.parse(decoder.decode(manifestBytes))) !== JSON.stringify(plan.source.manifest)) {
      throw failure('page_build_uncommitted', 'The build manifest differs from the selected source snapshot.');
    }
    const result = await buildPublicSnapshot({
      commitFiles: new Map([...commitFiles].map(([path, bytes]) => [path, { bytes }])),
      runtime: servedRuntime, context, source, wasm, signal, configuration: plan.params.configuration, allowEncrypted,
    });
    if (result.built.has('index.html') && plan.params?.html) {
      const { interpolateHtml } = await import('@tendriller/core/sandbox-build');
      const filled = interpolateHtml(decoder.decode(result.built.get('index.html')), plan.params.html.params ?? {}, plan.params.html.pageName ?? '');
      result.built.set('index.html', Buffer.from(filled, 'utf8'));
    }
    if (commitFiles.has('worker-extensions.mjs') && !result.built.has('worker-extensions.mjs')) {
      result.built.set('worker-extensions.mjs', /** @type {Uint8Array} */ (commitFiles.get('worker-extensions.mjs')));
    }
    const { preparePublication } = await import('@tendriller/core/publication');
    const entries = [...result.built].map(([path, bytes]) => ({ path, bytes }));
    const { treeRoot } = await preparePublication(entries);
    signal?.throwIfAborted();
    if (writeOutput) await writePageOutput(plan.source.output, result.built);
    return { mode: plan.mode, verifiable: true, protocol: result.protocol, engine: 'tendril-build.wasm',
      treeRoot, runtimeRoot: result.runtimeRoot, compilerRef: result.compilerRef, startup: pageStartupReport(result.built),
      built: result.built, entries, commitFiles };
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
/**
 * @param {BundlePlan} plan
 * @param {Parameters<typeof import('@tendriller/core/sandbox-build').packageEncryptedSandboxBuild>[0]} built
 * @param {{ commitFiles?: CommitFiles | null, paranoid?: boolean, sourceDerivation?: string | null }} [options]
 */
export async function packageEncryptedPlanBuild(plan, built, { commitFiles = null, paranoid = false, sourceDerivation = null } = {}) {
  const { readFile } = await import('node:fs/promises');
  const { packageEncryptedSandboxBuild } = await import('@tendriller/core/sandbox-build');
  const rootDir = plan.collect?.rootDir ?? plan.pageDir;
  const filesMap = commitFiles instanceof Map ? commitFiles : null;
  const rawHtmlBytes = filesMap?.get('index.html');
  const rawHtml = rawHtmlBytes
    ? decoder.decode(rawHtmlBytes instanceof Uint8Array ? rawHtmlBytes : rawHtmlBytes.bytes)
    : (existsSync(join(rootDir, 'index.html')) ? await readFile(join(rootDir, 'index.html'), 'utf8') : null);
  const builtPaths = new Set((built.entries ?? []).map((/** @type {{ path: string }} */ e) => e.path));
  /** @type {{ path: string, bytes: Uint8Array }[]} */
  const extraEncryptedFiles = [];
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
  /** @type {{ name: string, path: string, bytes: Uint8Array }[]} */
  const externalBlobs = [];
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

/**
 * Offline/local Oxc Wasm two-layer encrypted build: compiles with `buildPortablePage` (zero esbuild)
 * and packages into `{ publicFiles, encryptedFiles, externalBlobs, entry, css, encryptedParams, receipt }`
 * via the shared `packageEncryptedPlanBuild` helper.
 * @param {{ workspaceRoot: string, plan: BundlePlan, context: PageContext, commitFiles?: Map<string, Uint8Array>, paranoid?: boolean, sourceDerivation?: string | null, signal?: AbortSignal }} options
 */
export async function buildPortableEncryptedPage({ workspaceRoot, plan, context, commitFiles, paranoid = false, sourceDerivation = null, signal }) {
  const portable = await buildPortablePage({ workspaceRoot, plan, context, commitFiles, signal, writeOutput: false, allowEncrypted: true });
  const packaged = await packageEncryptedPlanBuild(
    plan,
    { ok: true, entries: portable.entries, treeRoot: portable.treeRoot },
    { commitFiles: portable.commitFiles, paranoid, sourceDerivation },
  );
  return { ...packaged, protocol: portable.protocol, compilerRef: portable.compilerRef, runtimeRoot: portable.runtimeRoot };
}

/**
 * @param {{ commitFiles: Map<string, { bytes: Uint8Array }>, runtime: () => Promise<SdkRuntime>, context: PageContext, source: typeof import('@tendriller/core/source'),
 *   wasm?: WasmPageExecutor, signal?: AbortSignal, configuration?: unknown, cache?: Awaited<ReturnType<typeof previewCache>>, allowEncrypted?: boolean }} options
 * @returns {Promise<{ built: Map<string, Uint8Array>, protocol: string, runtimeRoot?: string, compilerRef?: string, cacheHit?: boolean,
 *   inputs?: import('./runtime-bundle.mjs').RecordInputs }>}
 */
export async function buildPublicSnapshot({ commitFiles, runtime, context, source, wasm, signal, configuration: prepared, cache, allowEncrypted = false }) {
  source.assertPublicSourceSafe(commitFiles.keys());
  for (const path of ['build.mjs', 'publish.mjs', 'instance.json']) {
    if (commitFiles.has(path)) throw failure('page_build_unsupported', 'Use the workspace CLI for ' + path + '.');
  }
  const files = new Map([...commitFiles].map(([path, { bytes }]) => ['page/' + path, bytes]));
  if (!files.has('page/tendril.json')) {
    const params = { mode: 'copy', root: 'page', protocol: PAGE_BUILD_PROTOCOL };
    return { built: await runPageBuild({ files, params }, {}), protocol: params.protocol };
  }
  const raw = JSON.parse(decoder.decode(files.get('page/tendril.json')));
  const manifest = source.validatePageManifest(raw);
  if (!allowEncrypted && raw.publication != null && raw.publication !== 'public' && raw.publication !== 'auto') {
    throw failure('publication_mode_unsupported', 'Use the workspace CLI for custom publication policies.');
  }
  // The SDK bundles arbitrary committed entries to fixed release names. Oxc preserves
  // source paths, so it still needs the conventional page and Worker names.
  const workerConfig = manifest.worker && typeof manifest.worker === 'object' && !Array.isArray(manifest.worker) ? { ...manifest.worker } : null;
  const workerPath = typeof manifest.worker === 'string' ? manifest.worker : null;
  if (wasm && (!/^page\.(mjs|jsx|tsx?)$/u.test(manifest.entry) || (workerPath && workerPath !== 'worker.mjs'))) {
    throw failure('page_build_unsupported', 'Use the SDK engine for custom module names.');
  }
  for (const [key, path] of /** @type {['html' | 'entry' | 'worker', string | null | undefined][]} */ ([['html', manifest.html], ['entry', manifest.entry], ['worker', workerPath]])) {
    // Oxc synthesizes the default index when no HTML path or file was supplied.
    if (path == null || (wasm && key === 'html' && raw.html == null)) continue;
    const supported = key === 'html' ? /\.html$/u : /\.(m?js|jsx|tsx?)$/u;
    if ((raw[key] != null && raw[key] !== path) || !supported.test(path)) {
      throw failure('page_build_unsupported', 'Expected a relative ' + key + ' source path with a supported extension.');
    }
    if (!commitFiles.has(path)) throw failure('page_build_entry_missing', path + ' is missing from the commit.');
  }
  if (!Array.isArray(raw.copy ?? [])) throw failure('invalid_arguments', 'copy must list files.');
  const copy = (raw.copy ?? []).map((/** @type {unknown} */ path) => {
    if (typeof path !== 'string' || path !== source.normalizeSourcePath(path) ||
        /^(?:index\.html|page\.mjs|worker\.mjs|configuration\.json|tendriller-boot\.json|importmap\.json|(?:runtime|assets)\/.*)$/u.test(path)) {
      throw failure('page_build_collision', 'Invalid copy target.');
    }
    return path;
  });
  const effectiveWorker = workerConfig || commitFiles.has('worker-extensions.mjs')
    ? { ...(workerConfig ?? {}), ...(commitFiles.has('worker-extensions.mjs') && !workerConfig?.extensions ? { extensions: './worker-extensions.mjs' } : {}) }
    : null;
  const configuration = /** @type {object} the public configuration */ (prepared ?? await pageConfiguration(context, { configuration: {
    ...(manifest.starter ? { starter: manifest.starter } : {}),
    ...(manifest.upstreamUrl ? { upstreamUrl: manifest.upstreamUrl } : {}),
    ...(effectiveWorker ? { worker: effectiveWorker } : {}),
    ...(manifest.sources !== undefined ? { sources: manifest.sources, namlu: manifest.configuration?.namlu } : {}),
  } }));
  const sdk = await runtime();
  const params = {
    protocol: RUNTIME_PAGE_PROTOCOL, entry: manifest.entry, root: 'page', copy, configuration,
    workerEntry: workerPath ?? (!workerConfig && files.has('page/worker.mjs') ? 'worker.mjs' : null),
    html: { pageName: context.page.name ?? '', ...(manifest.html !== 'index.html' ? { path: manifest.html } : {}) },
  };
  if (wasm) {
    // tendril-build.wasm synthesizes a minimal `servePageWorker({ definition })` stub when
    // worker.mjs is omitted, which omits `imports`, `topics`, `groups`, `observations`, and
    // declarative `worker` options needed by `--browser-first` pages. Provide the full
    // declarative Worker source before invoking tendril-build.wasm so Oxc rewrites its imports.
    if (!workerPath && !files.has('page/worker.mjs') && files.has('page/domain.mjs')) {
      const hasExt = files.has('page/worker-extensions.mjs');
      const extraLines = workerConfig
        ? Object.entries(workerConfig).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},\n`).join('')
        : '';
      const generatedWorker =
        `import { servePageWorker } from '@tendriller/kit/helpers/page-worker';\n` +
        `import * as domain from './domain.mjs';\n` +
        (hasExt ? `import registerExtensions from './worker-extensions.mjs';\n` : '') +
        `servePageWorker({\n` +
        `  definition: domain.definition,\n` +
        `  imports: domain.imports,\n` +
        `  topics: domain.topics,\n` +
        `  groups: domain.groups,\n` +
        `  observations: domain.observations ?? null,\n` +
        `${extraLines}${hasExt ? '  extensions: registerExtensions,\n' : ''}});\n`;
      files.set('page/worker.mjs', new TextEncoder().encode(generatedWorker));
    }
    const job = { files, runtime: sdk, configuration, signal, wasm };
    let result;
    if (cache) {
      try { result = await buildPureRuntimePage(job, cache); }
      catch (cause) {
        signal?.throwIfAborted();
        if (/** @type {{ code?: string }} */ (cause)?.code === 'preview_tree_mismatch') throw cause;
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
async function record(/** @type {Parameters<typeof recordRuntimeBuild>[1]} */ inputs, /** @type {string} */ path) {
  const { NativeBytesStore, ContentAddressedStore } = await import('@chronolog/peer-session/native');
  const store = await NativeBytesStore.open(path);
  try { return await recordRuntimeBuild(new ContentAddressedStore({ store }), inputs); }
  finally { await store.close(); }
}

// Mirror selection belongs to the local agent operator, never the page or MCP arguments.
/** @param {import('./page-publish.mjs').PublishSession} session @param {string} expectedTreeRoot @param {AbortSignal} [signal] */
async function previewCache(session, expectedTreeRoot, signal) {
  const url = process.env.TENDRIL_BUILD_MIRROR;
  if (!url || !session.extensions?.call) return;
  const { createCasMirrorClient } = await import('@chronolog/peer-session/mirror');
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) throw failure('invalid_build_mirror', 'Expected an HTTPS build mirror.');
  const timeout = AbortSignal.timeout(10_000);
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return {
    expectedTreeRoot, readPolicy: () => /** @type {Promise<import('./runtime-bundle.mjs').BuilderPolicy>} */ (session.extensions?.call('builders.policy')),
    mirror: createCasMirrorClient(endpoint.href, { fetch: (/** @type {string | URL | Request} */ url, /** @type {RequestInit | undefined} */ init) => fetch(url, { ...init, redirect: 'error', signal: bounded }) }),
  };
}

/** Check the named immutable commit and tree before any upload. */
/**
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {{ repo: import('./page-publish.mjs').SourceRepo | null, context: PageContext, runtime?: () => Promise<SdkRuntime>, session: import('./page-publish.mjs').PublishSession, signal?: AbortSignal,
 *   source: typeof import('@tendriller/core/source'), publication: typeof import('@tendriller/core/publication'), wasm?: WasmPageExecutor }} options
 */
export async function runBuildTool(name, args, { repo, context, runtime, session, signal, source, publication, wasm }) {
  validate(name, args);
  if (name === 'page_os_preview') {
    const { handleOsPreview } = await import('@tendriller/core/sandbox-build');
    const result = await handleOsPreview(/** @type {Parameters<typeof handleOsPreview>[0]} */ (session), { ...args, signal,
      request: (path, init) => context.host.request(path, { ...init, signal }) });
    const url = result.published
      ? (result.encrypted ? new URL(`#~${result.branch}`, context.page.pageUrl).href : new URL('~' + result.branch + '/', context.page.pageUrl).href)
      : undefined;
    return { ...result, ...(url ? { url } : {}) };
  }
  // Only the OS preview above goes without a repository
  const sources = /** @type {import('./page-publish.mjs').SourceRepo} */ (repo);
  if (await sources.isPrivateLog() !== false) throw failure('private_source', 'Use the encrypted workspace publication workflow for private pages.');
  const preview = name === 'page_preview';
  if (preview && (args.branch === 'main' || args.branch === (await sources.branches()).defaultBranch)) {
    throw failure('preview_branch_required', 'Select a non-default preview branch.');
  }
  signal?.throwIfAborted();
  const { readBuildFiles } = await import('@tendriller/core/source-upstreams');
  const { files: commitFiles, commit } = await readBuildFiles(sources, preview ? args.commitSha : args.ref);
  if (preview && commit.sha !== args.commitSha) throw failure('preview_commit_mismatch', 'Commit changed.');
  if (args.engine === 'wasm' && !wasm) throw failure('page_build_unsupported', 'Missing local Wasm executor.');
  const portable = args.engine !== 'sdk' && wasm;
  const { built, protocol, runtimeRoot, compilerRef, inputs, cacheHit } = await buildPublicSnapshot({
    ...(preview && portable ? { cache: await previewCache(session, args.treeRoot, signal) } : {}),
    commitFiles, runtime: portable && !args.engine && !process.env.TENDRIL_SDK_DIR && !process.env.TENDRIL_SDK_TREE ? servedRuntime : /** @type {() => Promise<SdkRuntime>} a workspace's build context comes with one */ (runtime),
    context, source, signal, ...(portable ? { wasm } : {}),
  });
  const release = await publication.preparePublication([...built].map(([path, bytes]) => ({ path, bytes })));
  const startup = pageStartupReport(built);
  const receipt = {
    commitSha: commit.sha, treeRoot: release.treeRoot, protocol, ...(cacheHit ? { cacheHit } : {}), ...(compilerRef ? { compilerRef } : {}), ...(runtimeRoot ? { runtimeRoot } : {}),
    ...(startup ? {startup} : {}),
    files: release.files.length, bytes: release.files.reduce((/** @type {number} */ sum, /** @type {{ size: number }} */ file) => sum + file.size, 0),
  };
  signal?.throwIfAborted();
  if (!preview) {
    const derivation = inputs && process.env.TENDRIL_BUILD_STORE ? await record(inputs, process.env.TENDRIL_BUILD_STORE) : {};
    return { ...receipt, ...derivation, published: false };
  }
  if (release.treeRoot !== args.treeRoot) throw failure('preview_tree_mismatch', 'Build changed. Review a new page_build result.');
  // The owner signs the release. There is deliberately no fallback to a bootstrap upload.
  const uploaded = await publication.uploadReleaseAssets(
    (/** @type {string} */ path, /** @type {Parameters<typeof context.host.request>[1]} */ init) => context.host.request(path, { ...init, signal }), release.files, release.assets);
  signal?.throwIfAborted();
  await (/** @type {Required<typeof session>} a session that publishes signs releases */ (session)).publishRelease({ branch: args.branch, treeRoot: release.treeRoot, entry: 'index.html',
    files: publication.releaseFileRecord(release.files) });
  return { ...receipt, uploaded, published: true, branch: args.branch,
    url: context.page.pageUrl.replace(/\/+$/u, '') + '/~' + args.branch + '/' };
}
