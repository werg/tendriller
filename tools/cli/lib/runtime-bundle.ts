// Build the SDK once on a trusted builder, then mount its tree on any number of page builds.
// No page-supplied specifier ever reaches the host package resolver.
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { posix, resolve, relative, sep, join } from 'node:path';
import type { ContentAddressedStore } from '@chronolog/peer-session/log-service';
import type { createPureBuildCache } from '@chronolog/peer-session/mirror';
import type { Loader, OnLoadArgs, OnResolveArgs, OutputFile, PluginBuild, build as esbuildBuild } from 'esbuild-wasm';
import { noContinuationCompiler } from './no-compiler.ts';
import { loadPageBuilder, putOutputTree, runRuntimePageBuild, RUNTIME_PAGE_PROTOCOL } from './page-derivation.ts';
import { WASM_PAGE_PROTOCOL } from './wasm-page-build.ts';
import type { createWasmPageExecutor, SdkRuntime } from './wasm-page-build.ts';

export { createWasmPageExecutor, WASM_PAGE_PROTOCOL } from './wasm-page-build.ts';
export { RUNTIME_PAGE_PROTOCOL };

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** A compiler whoever opened it closes. */
export type WasmPageExecutor = Pick<ReturnType<typeof createWasmPageExecutor>, 'compiler' | 'build'>;

type Cas = ContentAddressedStore;

export interface RuntimePageParams {
  protocol: string;
  root: string;
  entry: string;
  workerEntry?: string | null;
  modules?: [];
  configuration: object;
  copy?: string[];
  html?: { path?: string; pageName?: string; params?: object };
}

/** A recipe's public inputs; the wasm protocol records only `protocol` and `configuration`. */
export interface RecordInputs {
  files: Map<string, Uint8Array>;
  runtime: SdkRuntime;
  params: { protocol: string; configuration?: unknown };
  wasm?: WasmPageExecutor;
}

/** What a builder says of its own build, in the page's `$builders`. */
export interface BuildClaim { drvRef: string; outputRef: string; runtime: string }

export interface BuilderPolicy {
  claims: readonly { signer: string; kind: string; drvRef: string; outputRef: string; runtime: string }[];
  trustedSigners: string[];
  threshold: number;
  requireAudit?: boolean;
  disputedDerivations?: string[];
}

const fail = (code: string, message: string) => Object.assign(Error(message), { code });
const MAP = 'importmap.json';
const SDK = /^@(?:tendriller\/(?:core|kit)|chronolog\/(?:peer-session|wasm-os|browser))(?:\/[A-Za-z0-9_.-]+)*$/u;
const RUNTIME_FILE = /^runtime\/[A-Za-z0-9_.-]+\.(?:mjs|wasm|css)$/u;
const loaders = new Map<string, Loader>([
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
    'access-feedback', 'agent-pipe', 'agent-requests', 'attention', 'boot-fetch', 'branch-view', 'browser-profile',
    'demand', 'dev-telemetry', 'devices-view', 'diagnostics-panel', 'forks-view', 'hosted-mcp', 'hub-tools',
    'lazy-media', 'markdown', 'member-names', 'name-line', 'operation-view', 'page-api', 'page-element',
    'page-storage', 'page-view', 'page-worker', 'persisted-view', 'pinned-interface', 'presence', 'project-hub',
    'retained-feed', 'router', 'session-companion', 'signal-request', 'submission-state',
    'tunnel', 'upstream-upgrade', 'view-renderer', 'xterm-terminal',
  ].map(name => '@tendriller/kit/helpers/' + name),
  '@tendriller/kit/media/panel', '@tendriller/kit/ui/charts', '@tendriller/kit/ui/foundation',
  '@tendriller/kit/ui/design', '@tendriller/kit/ui/session-components',
  '@tendriller/kit/ui/palette', '@tendriller/kit/ui/mention-composer',
];

// Export the public tree for air-gapped builders. Refuse to overwrite any existing directory.
export async function exportRuntimeBundle(directory: string, runtime: SdkRuntime) {
  describeRuntime(runtime.files);
  await mkdir(directory);
  await mkdir(join(directory, 'runtime'));
  for (const [path, bytes] of runtime.files) await writeFile(join(directory, path), bytes, { flag: 'wx' });
  return runtime.treeRoot;
}

/** An SDK mirror alone is insufficient. Check its complete public CAS tree against a trusted pin. */
export async function loadRuntimeDirectory(directory: string, treeRoot: string | undefined) {
  if (!treeRoot || !/^cas:sha256-[a-f0-9]{64}$/u.test(treeRoot)) throw fail('runtime_pin_required', 'Set TENDRIL_SDK_TREE to the approved SDK treeRoot.');
  const { preparePublication } = await import('@tendriller/core/publication');
  const entries = await readdir(join(directory, 'runtime'), { withFileTypes: true });
  const paths = [MAP];
  for (const entry of entries) {
    const path = 'runtime/' + entry.name;
    if (!entry.isFile() || !RUNTIME_FILE.test(path)) throw fail('invalid_runtime_file', path);
    paths.push(path);
  }
  const files = new Map<string, Uint8Array>();
  for (let start = 0; start < paths.length; start += 8) {
    const loaded = await Promise.all(paths.slice(start, start + 8).map(async path => [path, await readFile(join(directory, path))] as const));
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

function describeRuntime(files: Map<string, Uint8Array>): { imports: Record<string, string>; files: Map<string, Uint8Array> } {
  const raw = files.get(MAP);
  if (!raw) throw fail('invalid_runtime_map', 'Expected an SDK import map.');
  const { imports } = JSON.parse(decoder.decode(raw)) as { imports?: unknown };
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
  return { imports: imports as Record<string, string>, files };
}

/**
 * Only a trusted SDK builder calls this. `modules` is the explicit set of allowed bare imports.
 */
export async function buildRuntimeBundle({ cas, workspaceRoot, modules = defaultModules, esbuild, sharedDir }: {
  cas: Cas;
  workspaceRoot: string;
  modules?: readonly string[];
  sharedDir?: string;
  esbuild?: { build: typeof esbuildBuild };
}) {
  const root = resolve(workspaceRoot);
  const specs = [...new Set(modules)].sort();
  if (!specs.length || specs.some(spec => typeof spec !== 'string' || !SDK.test(spec))) {
    throw fail('invalid_runtime_module', 'Supply explicit SDK module names.');
  }
  const outdir = resolve(root, 'runtime');
  const entries: Record<string, string> = {};
  const imports: Record<string, string> = {};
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
    plugins: [{ name: 'tendriller-runtime', setup(build: PluginBuild) {
      build.onResolve({ filter: /^node:/ }, (args: OnResolveArgs) => args.kind === 'dynamic-import'
        ? { path: args.path, external: true } : undefined);
      if (kit) build.onResolve({ filter: /^@tendriller\/kit(?:\/|$)/ }, (args: OnResolveArgs) => {
        const sub = args.path === '@tendriller/kit' ? 'index' : args.path.slice('@tendriller/kit/'.length);
        const candidates = [sub + '.mjs', sub + '/index.mjs', ...(sub === 'starter-bar' ? ['ui/public-starter-bar.mjs'] : [])];
        const path = candidates.map(p => resolve(kit, p)).find(existsSync);
        return path ? { path } : undefined;
      });
    } }, noContinuationCompiler],
  });
  const files = new Map<string, Uint8Array>(result.outputFiles.map(({ path, contents }: OutputFile) => [relative(root, path).split(sep).join('/'), contents] as const));
  files.set(MAP, encoder.encode(JSON.stringify({ imports }) + '\n'));
  const runtime = describeRuntime(files);
  return { ...runtime, treeRoot: await putOutputTree(cas, files) };
}

/** Reopen a pinned public SDK tree once per executor. Never fall back to its private CAS. */
export async function readRuntimeBundle(cas: Cas, treeRoot: string) {
  const files = await publicTree(cas, treeRoot, path => path === MAP || RUNTIME_FILE.test(path));
  if (files.size === 1) {
    const served = await servedRuntime();
    if (served.treeRoot !== treeRoot) throw fail('runtime_tree_mismatch', 'Unrecognized served SDK map.');
    return served;
  }
  return { ...describeRuntime(files), treeRoot };
}

async function publicTree(cas: Cas, treeRoot: string, validPath: (path: string) => boolean): Promise<Map<string, Uint8Array>> {
  const { computeCasHash, computeBlobDagHash, decodeTreeNode, parseCasRef, readBlobDag } = await import('@chronolog/peer-session/kernel');
  const hash = parseCasRef(treeRoot);
  const node = await cas.get(hash, 'public');
  if (!node || computeCasHash(node.bytes, node.links) !== hash) throw fail('runtime_tree_mismatch', treeRoot);
  const entries = Object.entries(decodeTreeNode(node.bytes).entries);
  const files = new Map<string, Uint8Array>();
  for (let start = 0; start < entries.length; start += 8) {
    const batch = await Promise.all(entries.slice(start, start + 8).map(async ([path, ref]) => {
      if (!validPath(path)) throw fail('invalid_runtime_file', path);
      const expected = parseCasRef(ref);
      const bytes = await readBlobDag(cas, expected, 'public');
      if (!bytes || computeBlobDagHash(bytes) !== expected) throw fail('runtime_blob_mismatch', path);
      return [path, bytes] as const;
    }));
    for (const [path, bytes] of batch) files.set(path, bytes);
  }
  return files;
}

/** A closed, in-memory loader for the page graph. No filesystem fallback, even on a miss. */
export function pageRuntimePlugin(files: Map<string, Uint8Array>, imports: Record<string, string>) {
  return { name: 'tendriller-runtime-page', setup(build: PluginBuild) {
    build.onResolve({ filter: /.*/ }, (args: OnResolveArgs) => {
      if (args.kind === 'entry-point') return { namespace: 'page', path: args.path };
      if (Object.hasOwn(imports, args.path)) return { path: imports[args.path], external: true };
      if (/^\.{1,2}\//u.test(args.path)) {
        const path = posix.join(posix.dirname(args.importer), args.path);
        if (path.startsWith('page/') && files.has(path)) return { namespace: 'page', path };
      }
      return { errors: [{ text: 'Missing page or pinned SDK module: ' + args.path }] };
    });
    build.onLoad({ filter: /.*/, namespace: 'page' }, (args: OnLoadArgs) => {
      const contents = files.get(args.path);
      const ext = posix.extname(args.path);
      const loader = loaders.get(ext);
      if (!contents || !loader) return { errors: [{ text: 'Unsupported page input: ' + args.path }] };
      return { contents, loader };
    });
  } };
}

/**
 * Compile only the page graph. Injected SDK files stay byte-identical across page edits.
 */
export async function buildRuntimePage({ runtime, files, params, esbuild }: {
  runtime: Pick<SdkRuntime, 'files'>;
  files: Map<string, Uint8Array>;
  params: RuntimePageParams;
  esbuild?: { build: typeof esbuildBuild };
}) {
  if ((params.modules ?? []).length || params.root !== 'page') {
    throw fail('runtime_page_layout', 'Use a page/ mount without standalone modules.');
  }
  const { imports } = describeRuntime(runtime.files);
  const built = await runRuntimePageBuild({ files, params, imports,
    plugin: (vfs: Map<string, Uint8Array>) => pageRuntimePlugin(vfs, imports), esbuild: esbuild ?? (await loadPageBuilder()).esbuild });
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
async function builderPin(protocol: string, wasm?: WasmPageExecutor, cas?: Cas): Promise<string> {
  const { parseCasRef, computeCasHash, putBlobDag } = await import('@chronolog/peer-session/kernel');
  let compiler: string;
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

const pagePath = (path: string): boolean => path.startsWith('page/') && path.split('/').every(part => part && part !== '.' && part !== '..');

/** Record only public inputs. Never import the page owner's log, credentials or signing authority. */
export async function recordRuntimeBuild(cas: Cas, { files, runtime, params, wasm }: RecordInputs) {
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
 */
export function createRuntimePageRunner({ wasm }: { wasm?: WasmPageExecutor } = {}) {
  return async (drv: { fn: string; params: RuntimePageParams }, inputs: { source: string; sdk: string }, cas: Cas, partition: string) => {
    const { params } = drv;
    if (partition !== 'public' || drv.fn !== await builderPin(params.protocol, wasm)) {
      throw fail('compiler_pin_mismatch', 'Unapproved public builder or partition.');
    }
    const [files, runtime] = await Promise.all([
      publicTree(cas, inputs.source, pagePath), readRuntimeBundle(cas, inputs.sdk),
    ]);
    const built = params.protocol === WASM_PAGE_PROTOCOL
      ? (await (wasm as WasmPageExecutor).build({ files, runtime, configuration: params.configuration })).built
      : await buildRuntimePage({ files, params, runtime });
    return putOutputTree(cas, built, 'public');
  };
}

/**
 * An explicit public build pool. The owner supplies readPolicy and the mirror.
 * A publisher claims only the output it just compiled locally. A consumer needs
 * a previously reviewed treeRoot as well as the live claims of an unsanctioned quorum.
 */
export async function buildPureRuntimePage(
  { files, runtime, configuration, wasm, signal }: {
    files: Map<string, Uint8Array>;
    runtime: SdkRuntime;
    configuration?: unknown;
    wasm: WasmPageExecutor;
    signal?: AbortSignal;
  },
  { mirror, readPolicy, claim, expectedTreeRoot }: {
    mirror: Parameters<typeof createPureBuildCache>[0]['mirror'];
    readPolicy: () => Promise<BuilderPolicy>;
    /** Makes this device a publisher: writes the claim to the page's `$builders`, with the recipe and the output from `cas` (`claimPageBuild`). */
    claim?: (claim: BuildClaim, cas: Cas) => Promise<unknown>;
    expectedTreeRoot?: string;
  },
) {
  const [{ createPureBuildCache: openCache }, { ContentAddressedStore: CasCtor, MemoryBytesStore }] = await Promise.all([
    import('@chronolog/peer-session/mirror'), import('@chronolog/peer-session/log-service'),
  ]);
  const cas = new CasCtor({ store: new MemoryBytesStore() });
  const params = { protocol: WASM_PAGE_PROTOCOL, configuration };
  const { drvRef } = await recordRuntimeBuild(cas, { files, runtime, params, wasm });
  const pin = (outputRef: string) => ({ pure: true as const, drvRef, outputRef });
  const cache = openCache({ mirror });
  signal?.throwIfAborted();
  // Enough trusted builders claim the reviewed tree. A recipe with an open or refuted claim is
  // built again, whichever output that claim named.
  const reusable = (p: BuilderPolicy, outputRef: string): boolean => {
    if (p.requireAudit || new Set(p.disputedDerivations).has(drvRef)) return false;
    const trusted = new Set(p.trustedSigners);
    const builders = p.claims.filter(c => trusted.has(c.signer) && c.kind === 'build' && c.drvRef === drvRef
      && c.outputRef === outputRef && c.runtime === WASM_PAGE_PROTOCOL).map(c => c.signer);
    return new Set(builders).size >= p.threshold;
  };
  if (!claim && expectedTreeRoot && reusable(await readPolicy(), expectedTreeRoot) && await cache.restore(cas, pin(expectedTreeRoot))) {
    if (reusable(await readPolicy(), expectedTreeRoot)) {
      const built = await publicTree(cas, expectedTreeRoot, path => !/^(?:_tendril|_publications)(?:\/|$)|^~/u.test(path)
        && path.split('/').every(part => part && part !== '.' && part !== '..'));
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
  if (claim) {
    await cache.publish(cas, pin(treeRoot));
    await claim({ drvRef, outputRef: treeRoot, runtime: WASM_PAGE_PROTOCOL }, cas);
  }
  return { ...result, treeRoot, drvRef, cacheHit: false };
}
