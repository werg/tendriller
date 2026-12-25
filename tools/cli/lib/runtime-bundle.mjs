// Build the SDK once on a trusted builder, then mount its tree on any number of page builds.
// No page-supplied specifier ever reaches the host package resolver.
import { posix, resolve, relative, sep, join } from 'node:path';
import { existsSync } from 'node:fs';
import { noContinuationCompiler } from './no-compiler.mjs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { WASM_PAGE_PROTOCOL } from './wasm-page-build.mjs';
export { createWasmPageExecutor, WASM_PAGE_PROTOCOL } from './wasm-page-build.mjs';
import { loadPageBuilder, putOutputTree, runRuntimePageBuild, RUNTIME_PAGE_PROTOCOL } from './page-derivation.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
/** @typedef {import('./wasm-page-build.mjs').SdkRuntime} SdkRuntime */
/** A compiler whoever opened it closes. @typedef {Pick<ReturnType<typeof import('./wasm-page-build.mjs').createWasmPageExecutor>, 'compiler' | 'build'>} WasmPageExecutor */
/** @typedef {import('@chronolog/peer-session/log-service').ContentAddressedStore} Cas */
/**
 * @typedef {{ protocol: string, root: string, entry: string, workerEntry?: string | null, modules?: [],
 *   configuration: object, copy?: string[], html?: { path?: string, pageName?: string, params?: object } }} RuntimePageParams
 */
/** A recipe's public inputs; the wasm protocol records only `protocol` and `configuration`.
 * @typedef {{ files: Map<string, Uint8Array>, runtime: SdkRuntime, params: { protocol: string, configuration?: unknown }, wasm?: WasmPageExecutor }} RecordInputs */

const fail = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(Error(message), { code });
export { RUNTIME_PAGE_PROTOCOL };
const MAP = 'importmap.json';
const SDK = /^@(?:tendriller\/(?:core|kit)|chronolog\/(?:peer-session|wasm-os|browser))(?:\/[A-Za-z0-9_.-]+)*$/u;
const RUNTIME_FILE = /^runtime\/[A-Za-z0-9_.-]+\.(?:mjs|wasm|css)$/u;
const loaders = new Map([
  ['.mjs', 'js'], ['.js', 'js'], ['.ts', 'ts'], ['.tsx', 'tsx'], ['.jsx', 'jsx'],
  ['.json', 'json'], ['.css', 'css'], ['.wasm', 'file'], ['.txt', 'text'],
]);
// Browser and Worker imports used by the public starter graphs. Keep this list
// explicit: page source must never select host modules to add to a shared SDK.
const defaultModules = [
  '@chronolog/peer-session/browser', '@tendriller/core/browser-owner',
  '@tendriller/core/sandbox-build', '@tendriller/core/os-bridge', '@tendriller/core/view-protocol',
  '@tendriller/core/tool-discovery', '@tendriller/core/publication',
  '@tendriller/kit', '@tendriller/kit/connection',
  ...[
    'agent-pipe', 'agent-requests', 'boot-fetch', 'branch-view', 'browser-profile',
    'demand', 'dev-telemetry', 'devices-view', 'diagnostics-panel', 'forks-view', 'hub-tools',
    'lazy-media', 'markdown', 'member-names', 'name-line', 'operation-view', 'page-api', 'page-element',
    'page-storage', 'page-worker', 'persisted-view', 'pinned-interface', 'presence', 'project-hub',
    'retained-feed', 'router', 'session-companion', 'signal-request', 'submission-state',
    'tunnel', 'upstream-upgrade', 'verified-observations', 'view-renderer', 'xterm-terminal',
  ].map(name => '@tendriller/kit/helpers/' + name),
  '@tendriller/kit/media/panel', '@tendriller/kit/ui/charts', '@tendriller/kit/ui/foundation',
  '@tendriller/kit/ui/design', '@tendriller/kit/ui/session-components',
];

// Export the public tree for air-gapped builders. Refuse to overwrite any existing directory.
export async function exportRuntimeBundle(/** @type {string} */ directory, /** @type {SdkRuntime} */ runtime) {
  describeRuntime(runtime.files);
  await mkdir(directory);
  await mkdir(join(directory, 'runtime'));
  for (const [path, bytes] of runtime.files) await writeFile(join(directory, path), bytes, { flag: 'wx' });
  return runtime.treeRoot;
}

/** An SDK mirror alone is insufficient. Check its complete public CAS tree against a trusted pin. */
export async function loadRuntimeDirectory(/** @type {string} */ directory, /** @type {string | undefined} */ treeRoot) {
  if (!treeRoot || !/^cas:sha256-[a-f0-9]{64}$/u.test(treeRoot)) throw fail('runtime_pin_required', 'Set TENDRIL_SDK_TREE to the approved SDK treeRoot.');
  const { preparePublication } = await import('@tendriller/core/publication');
  const entries = await readdir(join(directory, 'runtime'), { withFileTypes: true });
  const paths = [MAP];
  for (const entry of entries) {
    const path = 'runtime/' + entry.name;
    if (!entry.isFile() || !RUNTIME_FILE.test(path)) throw fail('invalid_runtime_file', path);
    paths.push(path);
  }
  const files = new Map();
  for (let start = 0; start < paths.length; start += 8) {
    const loaded = await Promise.all(paths.slice(start, start + 8).map(async path => [path, await readFile(join(directory, path))]));
    for (const [path, bytes] of loaded) files.set(path, bytes);
  }
  const tree = await preparePublication([...files].map(([path, bytes]) => ({ path, bytes })));
  if (tree.treeRoot !== treeRoot) throw fail('runtime_tree_mismatch', 'SDK files differ from the approved treeRoot.');
  return { ...describeRuntime(files), treeRoot };
}

// A served-runtime pin covers the import map. The deployed host supplies the
// corresponding SDK bytes. Air-gapped mirrors continue to pin every file.
export async function servedRuntime() {
  const [{ defaultRuntimeImportmap }, { preparePublication }] = await Promise.all([
    import('@tendriller/core/sandbox-build'), import('@tendriller/core/publication'),
  ]);
  const { imports } = defaultRuntimeImportmap();
  const bytes = encoder.encode(JSON.stringify({ imports }) + '\n');
  const { treeRoot } = await preparePublication([{ path: MAP, bytes }]);
  return { imports, files: new Map([[MAP, bytes]]), treeRoot, served: true };
}

/** @param {Map<string, Uint8Array>} files @returns {{ imports: Record<string, string>, files: Map<string, Uint8Array> }} */
function describeRuntime(files) {
  const { imports } = JSON.parse(decoder.decode(files.get(MAP)));
  if (!imports || typeof imports !== 'object' || Array.isArray(imports) || !Object.keys(imports).length) {
    throw fail('invalid_runtime_map', 'Expected an SDK import map.');
  }
  for (const [spec, target] of Object.entries(imports)) {
    if (!SDK.test(spec) || typeof target !== 'string' || !target.startsWith('./runtime/') ||
        !target.endsWith('.mjs') || !files.has(target.slice(2))) {
      throw fail('invalid_runtime_map', 'Invalid SDK import for ' + spec);
    }
  }
  for (const path of files.keys()) {
    if (path !== MAP && !RUNTIME_FILE.test(path)) throw fail('invalid_runtime_file', path);
  }
  return { imports, files };
}

/**
 * Only a trusted SDK builder calls this. `modules` is the explicit set of allowed bare imports.
 * @param {{ cas: import('@chronolog/peer-session/log-service').ContentAddressedStore,
 *   workspaceRoot: string, modules?: readonly string[], sharedDir?: string,
 *   esbuild?: Pick<typeof import('esbuild-wasm'), 'build'> }} options
 */
export async function buildRuntimeBundle({ cas, workspaceRoot, modules = defaultModules, esbuild, sharedDir }) {
  const root = resolve(workspaceRoot);
  const specs = [...new Set(modules)].sort();
  if (!specs.length || specs.some(spec => typeof spec !== 'string' || !SDK.test(spec))) {
    throw fail('invalid_runtime_module', 'Supply explicit SDK module names.');
  }
  const outdir = resolve(root, 'runtime');
  /** @type {Record<string, string>} */
  const entries = {};
  /** @type {Record<string, string>} */
  const imports = {};
  for (const [index, spec] of specs.entries()) {
    const name = 'sdk-' + index;
    entries[name] = spec;
    imports[spec] = './runtime/' + name + '.mjs';
  }
  const kit = sharedDir && resolve(sharedDir);
  const engine = esbuild ?? (await loadPageBuilder()).esbuild;
  const result = await engine.build({
    absWorkingDir: root, entryPoints: entries, outdir, write: false, logLevel: 'silent',
    platform: 'browser', target: 'es2022', format: 'esm', bundle: true, splitting: true,
    minify: true, charset: 'utf8', legalComments: 'none', sourcemap: false,
    outExtension: { '.js': '.mjs' }, loader: { '.wasm': 'file' },
    // Flatten so browser and Worker entries share the same relative chunks and asset URLs.
    chunkNames: 'chunk-[hash]', assetNames: '[name]-[hash]',
    plugins: [{ name: 'tendriller-runtime', setup(/** @type {import('esbuild-wasm').PluginBuild} */ build) {
      build.onResolve({ filter: /^node:/ }, (/** @type {import('esbuild-wasm').OnResolveArgs} */ args) => args.kind === 'dynamic-import'
        ? { path: args.path, external: true } : undefined);
      if (kit) build.onResolve({ filter: /^@tendriller\/kit(?:\/|$)/ }, (/** @type {import('esbuild-wasm').OnResolveArgs} */ args) => {
        const sub = args.path === '@tendriller/kit' ? 'index' : args.path.slice('@tendriller/kit/'.length);
        const candidates = [sub + '.mjs', sub + '/index.mjs', ...(sub === 'starter-bar' ? ['ui/public-starter-bar.mjs'] : [])];
        const path = candidates.map(p => resolve(kit, p)).find(existsSync);
        return path ? { path } : undefined;
      });
    } }, noContinuationCompiler],
  });
  const files = new Map(result.outputFiles.map((/** @type {import('esbuild-wasm').OutputFile} */ { path, contents }) => [relative(root, path).split(sep).join('/'), contents]));
  files.set(MAP, encoder.encode(JSON.stringify({ imports }) + '\n'));
  const runtime = describeRuntime(files);
  return { ...runtime, treeRoot: await putOutputTree(cas, files) };
}

/** Reopen a pinned public SDK tree once per executor. Never fall back to its private CAS. */
export async function readRuntimeBundle(/** @type {Cas} */ cas, /** @type {string} */ treeRoot) {
  const files = await publicTree(cas, treeRoot, path => path === MAP || RUNTIME_FILE.test(path));
  if (files.size === 1) {
    const served = await servedRuntime();
    if (served.treeRoot !== treeRoot) throw fail('runtime_tree_mismatch', 'Unrecognized served SDK map.');
    return served;
  }
  return { ...describeRuntime(files), treeRoot };
}

/** @param {Cas} cas @param {string} treeRoot @param {(path: string) => boolean} validPath @returns {Promise<Map<string, Uint8Array>>} */
async function publicTree(cas, treeRoot, validPath) {
  const { computeCasHash, computeBlobDagHash, decodeTreeNode, parseCasRef, readBlobDag } = await import('@chronolog/peer-session/kernel');
  const hash = parseCasRef(treeRoot);
  const node = await cas.get(hash, 'public');
  if (!node || computeCasHash(node.bytes, node.links) !== hash) throw fail('runtime_tree_mismatch', treeRoot);
  const entries = Object.entries(decodeTreeNode(node.bytes).entries);
  const files = new Map();
  for (let start = 0; start < entries.length; start += 8) {
    const batch = await Promise.all(entries.slice(start, start + 8).map(async ([path, ref]) => {
      if (!validPath(path)) throw fail('invalid_runtime_file', path);
      const expected = parseCasRef(ref);
      const bytes = await readBlobDag(cas, expected, 'public');
      if (!bytes || computeBlobDagHash(bytes) !== expected) throw fail('runtime_blob_mismatch', path);
      return [path, bytes];
    }));
    for (const [path, bytes] of batch) files.set(path, bytes);
  }
  return files;
}

/** A closed, in-memory loader for the page graph. No filesystem fallback, even on a miss. */
export function pageRuntimePlugin(/** @type {Map<string, Uint8Array>} */ files, /** @type {Record<string, string>} */ imports) {
  return { name: 'tendriller-runtime-page', setup(/** @type {import('esbuild-wasm').PluginBuild} */ build) {
    build.onResolve({ filter: /.*/ }, (/** @type {import('esbuild-wasm').OnResolveArgs} */ args) => {
      if (args.kind === 'entry-point') return { namespace: 'page', path: args.path };
      if (Object.hasOwn(imports, args.path)) return { path: imports[args.path], external: true };
      if (/^\.{1,2}\//u.test(args.path)) {
        const path = posix.join(posix.dirname(args.importer), args.path);
        if (path.startsWith('page/') && files.has(path)) return { namespace: 'page', path };
      }
      return { errors: [{ text: 'Missing page or pinned SDK module: ' + args.path }] };
    });
    build.onLoad({ filter: /.*/, namespace: 'page' }, (/** @type {import('esbuild-wasm').OnLoadArgs} */ args) => {
      const contents = files.get(args.path);
      const ext = posix.extname(args.path);
      const loader = loaders.get(ext);
      if (!contents || !loader) return { errors: [{ text: 'Unsupported page input: ' + args.path }] };
      return { contents, loader: /** @type {import('esbuild-wasm').Loader} */ (loader) };
    });
  } };
}

/**
 * Compile only the page graph. Injected SDK files stay byte-identical across page edits.
 * @param {{ runtime: Pick<SdkRuntime, 'files'>,
 *   files: Map<string, Uint8Array>,
 *   params: RuntimePageParams,
 *   esbuild?: Pick<typeof import('esbuild-wasm'), 'build'> }} options
 */
export async function buildRuntimePage({ runtime, files, params, esbuild }) {
  if ((params.modules ?? []).length || params.root !== 'page') {
    throw fail('runtime_page_layout', 'Use a page/ mount without standalone modules.');
  }
  const { imports } = describeRuntime(runtime.files);
  const built = await runRuntimePageBuild({ files, params, imports,
    plugin: (/** @type {Map<string, Uint8Array>} */ vfs) => pageRuntimePlugin(vfs, imports), esbuild: esbuild ?? (await loadPageBuilder()).esbuild });
  const { kitImportProblem } = await import('@tendriller/core/sandbox-build');
  for (const [path, bytes] of built) {
    const problem = path.endsWith('.mjs') && await kitImportProblem(path, decoder.decode(bytes), imports['@tendriller/kit']);
    if (problem) throw fail('kit_import_unknown', problem);
  }
  for (const [path, bytes] of runtime.files) {
    if (built.has(path)) throw fail('runtime_collision', path);
    built.set(path, bytes);
  }
  return built;
}

// Bind each v3 protocol to its actual compiler. The local executor is chosen by the
// verifier and must match the descriptor, even when the caller uses a wildcard runner.
/** @param {string} protocol @param {WasmPageExecutor} [wasm] @param {Cas} [cas] records the builder there too */
async function builderPin(protocol, wasm, cas) {
  const { parseCasRef, computeCasHash, putBlobDag } = await import('@chronolog/peer-session/kernel');
  let compiler;
  if (protocol === WASM_PAGE_PROTOCOL && wasm) {
    const { ref, bytes } = await wasm.compiler();
    compiler = ref;
    if (cas && (await putBlobDag(cas, bytes, 'public')).hash !== parseCasRef(ref)) throw fail('compiler_pin_mismatch', ref);
  } else if (protocol === RUNTIME_PAGE_PROTOCOL) {
    const { ref, descriptor } = await loadPageBuilder();
    compiler = ref;
    if (cas) await cas.put(descriptor, [], 'public');
  } else throw fail('page_build_protocol', 'No approved runner for ' + protocol);
  const descriptor = encoder.encode(JSON.stringify({ format: 'chronolog-builder/v1', protocol, compiler }));
  const links = [parseCasRef(compiler)];
  return 'cas:sha256-' + (cas ? await cas.put(descriptor, links, 'public') : computeCasHash(descriptor, links));
}

const pagePath = (/** @type {string} */ path) => path.startsWith('page/') && path.split('/').every((/** @type {string} */ part) => part && part !== '.' && part !== '..');

/** Record only public inputs. Never import the page owner's log, credentials or signing authority. */
/** @param {Cas} cas @param {RecordInputs} inputs */
export async function recordRuntimeBuild(cas, { files, runtime, params, wasm }) {
  if (![...files.keys()].every(pagePath)) throw fail('runtime_page_layout', 'Expected a public page/ source mount.');
  const { derivationInputs, putDerivationNode, putTreeDag } = await import('@chronolog/peer-session/kernel');
  const fn = await builderPin(params.protocol, wasm, cas);
  const sdk = await putTreeDag(cas, Object.fromEntries(runtime.files), 'public');
  if (sdk.ref !== runtime.treeRoot) throw fail('runtime_tree_mismatch', 'SDK inputs differ from the pin');
  const source = await putTreeDag(cas, Object.fromEntries(files), 'public');
  // A publication derivation: the public source tree and SDK in, the published tree out (verifiable: its builder is pinned)
  const { ref } = await putDerivationNode(cas, {
    format: 'chronolog-drv/v2', profile: 'wasi-cas-v1', fn,
    inputs: await derivationInputs([{ name: 'source', ref: source.ref }, { name: 'sdk', ref: sdk.ref }]),
    params, limits: { maxMemoryBytes: 256 * 1024 * 1024, maxFuel: 10_000_000 }, verifiable: true,
  }, 'public');
  return { drvRef: ref, builderRef: fn, sourceRoot: source.ref };
}

/**
 * Register under `runners: { 'wasi-cas-v1': { [builderRef]: runner } }`. Loads the entire source and SDK from public CAS.
 * @param {{ wasm?: WasmPageExecutor }} [options]
 */
export function createRuntimePageRunner({ wasm } = {}) {
  return async (/** @type {{ fn: string, params: RuntimePageParams }} */ drv, /** @type {{ source: string, sdk: string }} */ inputs, /** @type {Cas} */ cas, /** @type {string} */ partition) => {
    const { params } = drv;
    if (partition !== 'public' || drv.fn !== await builderPin(params.protocol, wasm)) {
      throw fail('compiler_pin_mismatch', 'Unapproved public builder or partition.');
    }
    const [files, runtime] = await Promise.all([
      publicTree(cas, inputs.source, pagePath), readRuntimeBundle(cas, inputs.sdk),
    ]);
    const built = params.protocol === WASM_PAGE_PROTOCOL
      ? (await /** @type {WasmPageExecutor} its builder pin was checked above */ (wasm).build({ files, runtime, configuration: params.configuration })).built
      : await buildRuntimePage({ files, params, runtime });
    return putOutputTree(cas, built, 'public');
  };
}

/**
 * An explicit public build pool. The owner supplies readPolicy and the mirror.
 * A publisher signs only the output it just compiled locally. A consumer needs
 * a previously reviewed treeRoot as well as the live, unsanctioned quorum.
 *
 * @typedef {{ trustedSigners: string[], threshold: number, requireAudit?: boolean, disputedDerivations?: string[] }} BuilderPolicy
 * @typedef {ReturnType<typeof import('@chronolog/peer-session/mirror').createPureBuildCache>} PureBuildCache
 * @param {{ files: Map<string, Uint8Array>, runtime: SdkRuntime, configuration?: unknown, wasm: WasmPageExecutor, signal?: AbortSignal }} job
 * @param {{ mirror: Parameters<typeof import('@chronolog/peer-session/mirror').createPureBuildCache>[0]['mirror'], readPolicy: () => Promise<BuilderPolicy>,
 *   signer?: { publicKey: string, privateKey: Parameters<PureBuildCache['publish']>[3] }, expectedTreeRoot?: string }} pool
 */
export async function buildPureRuntimePage({ files, runtime, configuration, wasm, signal },
  { mirror, readPolicy, signer, expectedTreeRoot }) {
  const [{ createPureBuildCache }, { ContentAddressedStore, MemoryBytesStore }] = await Promise.all([
    import('@chronolog/peer-session/mirror'), import('@chronolog/peer-session/log-service'),
  ]);
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const params = { protocol: WASM_PAGE_PROTOCOL, configuration };
  const { drvRef } = await recordRuntimeBuild(cas, { files, runtime, params, wasm });
  /** @returns {{ pure: true, drvRef: string, outputRef: string, runtime: string }} */
  const pin = (/** @type {string} */ outputRef) => ({ pure: true, drvRef, outputRef, runtime: WASM_PAGE_PROTOCOL });
  const policy = await readPolicy();
  const cache = createPureBuildCache({ mirror, trustedSigners: new Set(policy.trustedSigners), threshold: policy.threshold });
  signal?.throwIfAborted();
  // The mirror API returns only a hit flag. Without the exact voter set,
  // conservatively rebuild any recipe with an open or refuted claim.
  const reusable = (/** @type {BuilderPolicy} */ policy) => !policy.requireAudit && !new Set(policy.disputedDerivations).has(drvRef);
  if (!signer && expectedTreeRoot && reusable(policy) && await cache.restore(cas, pin(expectedTreeRoot))) {
    const current = await readPolicy(), active = new Set(current.trustedSigners);
    if (reusable(current) && current.threshold <= policy.threshold && [...policy.trustedSigners].every(key => active.has(key))) {
      const built = await publicTree(cas, expectedTreeRoot, path => !/^(?:_tendril|_publications)(?:\/|$)|^~/u.test(path)
        && path.split('/').every((/** @type {string} */ part) => part && part !== '.' && part !== '..'));
      const compiler = await wasm.compiler();
      signal?.throwIfAborted();
      return { built, protocol: WASM_PAGE_PROTOCOL, compilerRef: compiler.ref, runtimeRoot: runtime.treeRoot,
        treeRoot: expectedTreeRoot, drvRef, cacheHit: true };
    }
  }
  const result = await wasm.build({ files, runtime, configuration, signal });
  const treeRoot = await putOutputTree(cas, result.built);
  if (expectedTreeRoot && treeRoot !== expectedTreeRoot) throw fail('preview_tree_mismatch', 'The reviewed output changed.');
  signal?.throwIfAborted();
  if (signer) {
    const live = await readPolicy();
    if (!new Set(live.trustedSigners).has(signer.publicKey)) throw fail('builder_untrusted', 'The builder is not eligible.');
    await cache.publish(cas, pin(treeRoot), signer.publicKey, signer.privateKey);
  }
  return { ...result, treeRoot, drvRef, cacheHit: false };
}
