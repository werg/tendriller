// The pinned, re-derivable page build. A release built from a page's source is the output of a
// `chronolog-drv/v2` derivation (`profile: 'wasi-cas-v1'`, Chronolog docs/DERIVATIONS.md):
//
//   fn      PAGE_BUILDER_REF: this protocol plus the pinned esbuild-wasm (`ESBUILD_BUILDER_DESCRIPTOR`)
//   source  the source commit's tree (`treeHash`; salted on private pages), mounted at `page/`
//   deps    a chronolog-tree/v1 of every other file the bundler read (template, kit, node_modules),
//           by workspace-relative path (npm files by their path under `node_modules/`)
//   lock    `tendriller-page-lock/v1`: each `importer\0specifier` -> the virtual file it resolved to
//   params  the build mode, entries (page, worker, standalone `modules`, `copy` files) and the
//           page's public configuration
//
// This is the one page build: `tendril page build` (buildPageDirectory) and `tendril source
// publish` (pinnedPageBuild) both run it, so a local dist/ is byte-identical to the published,
// derived release. Phase one (collect) only records what the bundler reads and how imports
// resolve; it uses the workspace's native esbuild of the pinned version when installed (the same
// resolver, ~15x faster than esbuild-wasm's file system bridge), because a resolution difference
// can only fail the pinned build, never change its output. Publishing and verifiers build with
// the pinned esbuild-wasm (one instance per process); `tendril page build` uses the native binary
// of the same version when installed, whose output is byte-identical (checked by the tests).
//
// The build runs over a virtual file system that serves only those inputs, so it reads no host
// path, environment or clock: every machine derives a byte-identical `chronolog-tree/v1`, and
// `createPageBuildRunner()` re-derives it from CAS alone. `mode: 'copy'` (a page with no build
// step) publishes the source files as they are. A custom `build.mjs` stays an `external` build.
// Changing anything below that affects output requires a new PAGE_BUILD_PROTOCOL.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { reportProgress } from './progress.mjs';
import { isCompilerImport, NO_COMPILER_SOURCE } from './no-compiler.mjs';
import { groupBundleChunks, staticMjsImportsOf } from './group-bundle-chunks.mjs';
import {
  BOOT_HINTS_FILE,
  assertNoOwnerLinks,
  guessAssetType,
  pageBootHints,
  pageConfiguration,
  pageStartupReport,
  writePageOutput,
} from './page-config.mjs';
export {
  BOOT_HINTS_FILE,
  assertNoOwnerLinks,
  guessAssetType,
  pageBootHints,
  pageConfiguration,
  pageStartupReport,
  writePageOutput,
};

/** @typedef {Map<string, Uint8Array>} BuildFiles file bytes by path (virtual inputs, or published outputs) */
/** `importer\0specifier` to the virtual file it resolved to; null stays an import. @typedef {{ format: string, resolutions: Record<string, string | null> }} PageLock */
/**
 * What a caller says about a build; `root` is filled in by the collection for bundles.
 * @typedef {{ root?: string, entry?: string, workerEntry?: string | null, modules?: string[], copy?: string[], configuration?: unknown,
 *   html?: { path?: string, pageName?: string, params?: object }, sharedRuntime?: boolean, runtimeGroups?: number, compactPage?: boolean,
 *   compactWorker?: boolean, worker?: unknown }} PageParams
 */
/** The full params a derivation records. @typedef {PageParams & { protocol: string, mode?: string }} PageBuildParams */
/** @typedef {Pick<typeof import('esbuild-wasm'), 'build' | 'transform'>} Esbuild */
/** Where the collection reads from (see `collectPageBuild`).
 * @typedef {{ workspaceRoot: string, pageDir: string, rootDir?: string, entry?: string, workerEntry?: string | null, sharedDir?: string | null, confined?: boolean }} CollectInputs */
/** @typedef {{ files: BuildFiles, deps: BuildFiles, lock: PageLock | null, params: PageBuildParams }} PreparedPageBuild */
/** @typedef {import('@chronolog/peer-session/log-service').ContentAddressedStore} Cas */
/** @typedef {import('esbuild-wasm').Metafile} Metafile */

// Chronolog loads lazily, like every CLI library: the tools archive runs without it installed.
/** @type {ReturnType<typeof loadKernel> | undefined} */
let chronolog;
const loadKernel = () => Promise.all([import('@chronolog/peer-session/kernel'), import('@tendriller/core/source')])
  .then(([k, source]) => ({ ...k, readPublicSourceTree: source.readPublicSourceTree }));
const kernel = () => chronolog ??= loadKernel();

export const PAGE_BUILD_PROTOCOL = 'tendriller-page-build/v7';
export const PAGE_LOCK_FORMAT = 'tendriller-page-lock/v1';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const failure = (/** @type {string} */ code, /** @type {string} */ message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const casRef = (/** @type {string} */ hash) => `cas:sha256-${hash}`;
/** @returns {unknown} */
const sortKeys = (/** @type {unknown} */ value) => Array.isArray(value) ? value.map(sortKeys)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, sortKeys(/** @type {Record<string, unknown>} */ (value)[k])])) : value;
/** @returns {string} */
const sortedJson = (/** @type {unknown} */ value) => Array.isArray(value) ? `[${value.map(sortedJson).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${sortedJson(/** @type {Record<string, unknown>} */ (value)[k])}`).join(',')}}`
    : JSON.stringify(value);

/** The bundler options of every page build (part of the protocol, never read from the host). */
const BUNDLER = Object.freeze({
  bundle: true, minify: true, format: 'esm', platform: 'browser', target: 'es2022',
  outExtension: { '.js': '.mjs' }, chunkNames: 'chunks/[name]-[hash]', assetNames: 'assets/[name]-[hash]',
  sourcemap: false, legalComments: 'none', charset: 'utf8', metafile: true, write: false, logLevel: 'silent',
});
/** @type {Readonly<Record<string, import('esbuild-wasm').Loader>>} */
const LOADERS = Object.freeze({ '.mjs': 'js', '.js': 'js', '.cjs': 'js', '.jsx': 'jsx', '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx', '.json': 'json', '.css': 'css', '.wasm': 'file', '.txt': 'text' });
const loaderOf = (/** @type {string} */ path) => {
  const loader = LOADERS[posix.extname(path)];
  if (!loader) throw failure('page_build_loader_unknown', `The pinned page build has no loader for ${path}.`);
  return loader;
};
const GENERATED_WORKER = 'tendriller-generated-worker.mjs';
// A declarative page's Worker: forwards its domain's definition, imports, topics, groups, and
// verified observations (plus optional `worker-extensions.mjs` and any `configuration.worker` options).
const generatedWorkerSource = (hasExtensions = false) => hasExtensions
  ? `import { servePageWorker } from '@tendriller/kit/helpers/page-worker';\nimport * as domain from './domain.mjs';\nimport registerExtensions from './worker-extensions.mjs';\nservePageWorker({\n  definition: domain.definition,\n  imports: domain.imports,\n  topics: domain.topics,\n  groups: domain.groups,\n  observations: domain.observations ?? null,\n  extensions: registerExtensions,\n});\n`
  : `import { servePageWorker } from '@tendriller/kit/helpers/page-worker';\nimport * as domain from './domain.mjs';\nservePageWorker({\n  definition: domain.definition,\n  imports: domain.imports,\n  topics: domain.topics,\n  groups: domain.groups,\n  observations: domain.observations ?? null,\n});\n`;

/** @type {Promise<{ esbuild: Esbuild, descriptor: Uint8Array, ref: string }> | undefined} */
let builder;
/** `{ esbuild, descriptor, ref }`: @chronolog/pack's pinned esbuild-wasm (each file hash-checked) under this protocol. */
export function loadPageBuilder() {
  builder ??= (async () => {
    const pack = await import('@chronolog/pack');
    let esbuild;
    try { esbuild = await pack.loadPinnedEsbuild(); }
    catch (cause) { throw failure('page_builder_unavailable', `The pinned esbuild-wasm ${pack.ESBUILD_WASM_VERSION} is not installed (${/** @type {Error} */ (cause).message}).`, { cause }); }
    const bytes = encoder.encode(sortedJson({ format: 'chronolog-builder/v1', tool: 'tendriller-page-build', protocol: PAGE_BUILD_PROTOCOL, esbuild: JSON.parse(decoder.decode(pack.ESBUILD_BUILDER_DESCRIPTOR)) }));
    return { esbuild, descriptor: bytes, ref: casRef((await kernel()).computeCasHash(bytes, [])) };
  })().catch(error => { builder = undefined; throw error; });
  return builder;
}

// ---------------------------------------------------------------------------------------------
// The build itself: virtual inputs -> output files. Shared by the publisher and every verifier.

const outPath = (/** @type {string} */ p) => posix.relative('dist', posix.normalize(p.replace(/^\/+/u, '')));
/** @typedef {Metafile['outputs'][string]} Output */
/** @returns {Map<string, Output>} */
function outputsOf(/** @type {Metafile | undefined} */ metafile) {
  return new Map(Object.entries(metafile?.outputs ?? {}).map(([path, value]) => [outPath(path), value]));
}
const SESSION_PACKAGES = /(?:^|[/:])node_modules\/(?:@chronolog\/|@jitl\/quickjs-|quickjs-emscripten)/u;
const staticEdges = (/** @type {Map<string, Output>} */ outputs, /** @type {string} */ path, /** @type {string} */ kind) => (outputs.get(path)?.imports ?? [])
  .filter(item => !item.external && item.kind === kind).map(item => outPath(item.path)).filter(target => outputs.has(target));
/**
 * Dynamic `import(...)` calls that stay strictly on-demand and are never lowered or force-preloaded:
 * - Any import explicitly marked by its package with `@chronolog-lazy` (Chronolog itself is the
 *   single source of truth for its optional heavy WASM/WebRTC/observation modules)
 * - External / Node / URL / optional compiler & sandbox-build modules
 */
const PRESERVED_IMPORT_CALL = /\bimport\(\s*(?:\/\*!?[^*]*@chronolog-lazy[^*]*\*\/\s*['"][^'"]+['"]|(?:\s*\/\*[^*]*\*\/\s*)*['"](?:node:|https?:|data:|binaryen|\.\/sandbox-build\.mjs|\.\/page-compute\.mjs|@tendriller\/core\/sandbox-build)['"])\s*\)/gu;
const LAZY_DYNAMIC_TARGET = /\bimport\(\s*\/\*!?[^*]*@chronolog-lazy[^*]*\*\/\s*['"]([^'"]+)['"]\s*\)/gu;

/**
 * Lower tiny internal dynamic `import()` boundaries inside bundled runtime packages into
 * synchronous chunks while preserving every `@chronolog-lazy` and external `import(...)`.
 */
async function lowerEagerDynamicImports(/** @type {string} */ source, /** @type {Esbuild} */ esbuild) {
  if (!source.includes('import(')) return null;
  /** @type {string[]} */
  const saved = [];
  const masked = source.replace(PRESERVED_IMPORT_CALL, match => {
    const idx = saved.push(match) - 1;
    return `__TENDRIL_KEEP_IMPORT_${idx}__()`;
  });
  if (!masked.includes('import(')) return null;
  const { code } = await esbuild.transform(masked, {
    format: 'esm', target: 'es2022', supported: { 'dynamic-import': false },
    legalComments: 'inline', charset: 'utf8',
  });
  return saved.length
    ? code.replace(/__TENDRIL_KEEP_IMPORT_(\d+)__\(\)/gu, (_, i) => saved[Number(i)])
    : code;
}

/**
 * Resolve input module paths targeted by `import(/* @chronolog-lazy *\/ ...)` in pre-minified
 * source files, using esbuild's metafile import graph (works for both relative and bare specifiers,
 * even when esbuild minification strips inline comments from emitted output).
 */
/** @param {Metafile | undefined} metafile @param {(input: string) => string | Promise<string>} readInput */
async function collectLazyInputPaths(metafile, readInput) {
  const lazy = new Set();
  for (const [inp, meta] of Object.entries(metafile?.inputs ?? {})) {
    const dynImports = (meta?.imports ?? []).filter(item => item.kind === 'dynamic-import' && !item.external && item.path);
    if (!dynImports.length) continue;
    const text = await readInput(inp);
    if (!text || !text.includes('@chronolog-lazy')) continue;
    const lazySpecs = new Set();
    for (const match of text.matchAll(LAZY_DYNAMIC_TARGET)) lazySpecs.add(match[1]);
    if (!lazySpecs.size) continue;
    for (const item of dynImports) {
      if (item.original && lazySpecs.has(item.original)) {
        lazy.add(item.path);
        continue;
      }
      const baseDir = inp.includes('/') ? inp.slice(0, inp.lastIndexOf('/') + 1) : '';
      for (const spec of lazySpecs) {
        if (!spec.startsWith('.')) continue;
        const resolved = new URL(spec, `https://tendril.local/${baseDir}`).pathname.replace(/^\/+/u, '');
        if (item.path === resolved || item.path.endsWith(`/${resolved}`)) lazy.add(item.path);
      }
    }
  }
  return lazy;
}

/**
 * Rewrite `new URL("./<asset>", import.meta.url)` inside `chunks/*.mjs` to `../<asset>` whenever
 * `<asset>` is a copied release-root asset (not present under `chunks/`), preventing split-chunk
 * 404s platform-wide across every Tendriller page.
 */
export function rewriteChunkRootAssetUrls(/** @type {BuildFiles} */ out) {
  /** @type {{ chunk: string, asset: string }[]} */
  const rewritten = [];
  for (const [path, bytes] of out) {
    if (!path.startsWith('chunks/') || !path.endsWith('.mjs')) continue;
    const text = decoder.decode(bytes);
    if (!text.includes('import.meta.url')) continue;
    let changed = false;
    const next = text.replace(
      /new URL\(\s*(['"])\.\/([^'"/][^'"]*)\1\s*,\s*import\.meta\.url\s*\)/gu,
      (full, q, rel) => {
        if (out.has(`chunks/${rel}`) || !out.has(rel)) return full;
        changed = true;
        rewritten.push({ chunk: path, asset: rel });
        return `new URL(${q}../${rel}${q}, import.meta.url)`;
      },
    );
    if (changed) out.set(path, encoder.encode(next));
  }
  return rewritten;
}

/**
 * Minify inline `<style>` blocks deterministically using the pinned esbuild CSS minifier.
 * Leaves non-CSS style tags untouched and falls back verbatim on any parse warning/error.
 */
export async function minifyHtmlStyles(/** @type {string} */ html, /** @type {Partial<Pick<Esbuild, 'transform'>> | undefined} */ esbuild) {
  if (!html || !esbuild?.transform || !/<style\b/iu.test(html)) return html;
  const parts = [];
  const re = /(<style\b([^>]*)>)([\s\S]*?)(<\/style>)/giu;
  let last = 0;
  for (const match of html.matchAll(re)) {
    const [full, open, attrs, css, close] = match;
    parts.push(html.slice(last, match.index));
    last = match.index + full.length;
    const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(attrs ?? '');
    const mime = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? '').trim().toLowerCase();
    if ((mime && mime !== 'text/css') || css.trim().length < 64) {
      parts.push(full);
      continue;
    }
    try {
      const result = await esbuild.transform(css, { loader: 'css', minify: true, legalComments: 'none', target: 'es2022' });
      const minified = result.code.trim();
      parts.push(minified.length < css.length ? `${open}${minified}${close}` : full);
    } catch {
      parts.push(full);
    }
  }
  if (last === 0) return html;
  parts.push(html.slice(last));
  return parts.join('');
}

/** The session's eager chunks reachable from `entry` that it does not load statically. */
/** @param {Map<string, Output>} outputs @param {string} entry @param {Set<string>} [lazyTargets] */
function sessionChunks(outputs, entry, lazyTargets) {
  if (!outputs.has(entry)) return [];
  const closure = (/** @type {string[]} */ start, /** @type {Set<string>} */ into) => {
    for (const stack = [...start]; stack.length;) {
      const path = /** @type {string} */ (stack.pop());
      if (into.has(path) || !path.endsWith('.mjs')) continue;
      into.add(path);
      stack.push(...staticEdges(outputs, path, 'import-statement'));
    }
    return into;
  };
  const initial = closure([entry], new Set()), loaded = new Set(initial);
  // Set iteration visits additions, so each newly reachable module extends the worklist once.
  for (const path of loaded) {
    for (const target of staticEdges(outputs, path, 'dynamic-import')) {
      const ep = outputs.get(target)?.entryPoint ?? '';
      if (loaded.has(target) || !SESSION_PACKAGES.test(ep)) continue;
      if (!lazyTargets?.has(ep) && !lazyTargets?.has(target)) closure([target], loaded);
    }
  }
  return [...loaded].filter(path => !initial.has(path)).sort();
}
/** WASM of a heavy builtin the Worker loads only when a program needs it (never compiled at start). */
const LAZY_BUILTIN_WASM = /** @type {Readonly<Record<string, RegExp>>} */ (Object.freeze({ 'chronolog:sqlite': /(?:^|\/)sqlite-cas-[^/]*\.wasm$/u }));
/** WASM loaded strictly on explicit user action (e.g. proof verification), never preloaded at boot. */
const ON_DEMAND_WASM = /(?:^|\/)(?:sequence-verifier|receipt-verifier(?:-metered)?)-[^/]*\.wasm$/u;

/**
 * The Worker's static module graph from `entry`: its modules, the WASM it compiles at start
 * (`wasm`), and the WASM of builtins it loads on demand (`builtins`, by builtin name). The host
 * preloads a builtin's WASM only for a page whose programs use it (server/src/log-builtins.ts).
 */
function staticGraph(/** @type {Map<string, Output>} */ outputs, /** @type {string} */ entry, /** @type {string[]} */ eager) {
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Set<string>} */
  const wasm = new Set();
  /** @type {Record<string, string>} */
  const builtins = {};
  for (const stack = [entry, ...eager]; stack.length;) {
    const path = /** @type {string} */ (stack.pop());
    if (seen.has(path) || !outputs.has(path)) continue;
    seen.add(path);
    for (const item of /** @type {Output} */ (outputs.get(path)).imports ?? []) {
      if (item.external) continue;
      if (item.kind === 'import-statement') stack.push(outPath(item.path));
      else if (item.kind === 'file-loader' && item.path.endsWith('.wasm')) {
        const file = outPath(item.path), lazy = Object.keys(LAZY_BUILTIN_WASM).find(name => LAZY_BUILTIN_WASM[name].test(file));
        if (lazy) builtins[lazy] = file;
        else if (!ON_DEMAND_WASM.test(file)) wasm.add(file);
      }
    }
  }
  const modules = [...seen].filter(p => p.endsWith('.mjs'));
  return { modules: [entry, ...modules.filter(p => p !== entry).sort()], wasm: [...wasm].sort(), builtins: /** @type {Record<string, string>} */ (sortKeys(builtins)) };
}

const escapeHtml = (/** @type {unknown} */ value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const attr = (/** @type {string} */ value) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
function fillHtml(/** @type {string} */ text, /** @type {object} */ params, /** @type {string} */ pageName) {
  return text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_match, key) => {
    const value = key === 'pageName' ? pageName : /** @type {Record<string, unknown>} */ (params)[key];
    if (value === undefined || value === null) return key === 'title' ? escapeHtml(pageName) : '';
    return escapeHtml(Array.isArray(value) ? value.join(', ') : value);
  });
}

/** The virtual-file-system plugin: resolve only through `lock`, load only `files`. */
/** @returns {import('esbuild-wasm').Plugin} */
function vfsPlugin(/** @type {BuildFiles} */ files, /** @type {PageLock} */ lock) {
  return {
    name: 'tendriller-pinned-vfs',
    setup(build) {
      build.onResolve({ filter: /.*/ }, args => {
        if (args.kind === 'entry-point') return { path: args.path, namespace: 'vfs' };
        const key = `${args.importer}\0${args.path}`;
        if (!Object.hasOwn(lock.resolutions, key)) return { errors: [{ text: `PAGE_RESOLUTION_MISSING:${args.importer}:${args.path}` }] };
        const target = lock.resolutions[key];
        if (target === null && isCompilerImport(args)) return { path: args.path, namespace: 'no-compiler' };
        return target === null ? { path: args.path, external: true } : { path: target, namespace: 'vfs' };
      });
      build.onLoad({ filter: /.*/, namespace: 'no-compiler' }, () => ({ contents: NO_COMPILER_SOURCE, loader: 'js' }));
      let loaded = 0;
      build.onLoad({ filter: /.*/, namespace: 'vfs' }, args => {
        const bytes = files.get(args.path);
        if (bytes === undefined) return { errors: [{ text: `PAGE_INPUT_MISSING:${args.path}` }] };
        reportProgress({ step: 'build:bundle', modules: ++loaded });
        return { contents: bytes, loader: loaderOf(args.path) };
      });
    },
  };
}

const isReservedPubPath = (/** @type {string} */ p) => /^(?:_tendril|_publications)(?:\/|$)/u.test(p) || p.startsWith('~');

function entriesOf(/** @type {Pick<PageParams, 'root' | 'entry' | 'workerEntry'>} */ params) {
  return {
    page: `${params.root}/${params.entry}`,
    worker: params.workerEntry ? `${params.root}/${params.workerEntry}` : `${params.root}/${GENERATED_WORKER}`,
  };
}

/**
 * Run the pinned build: `files` (virtual path -> bytes, the page source under `page/`), `lock`
 * and `params` -> `Map<published path, bytes>`.
 * @param {{ files: BuildFiles, lock?: PageLock | null, params: PageBuildParams }} options
 * @param {{ esbuild?: Esbuild }} options2 a copy needs no builder
 * @returns {Promise<BuildFiles>}
 */
export async function runPageBuild({ files, lock, params }, { esbuild }) {
  if (params?.protocol !== PAGE_BUILD_PROTOCOL) throw failure('page_build_protocol', `Unsupported page build ${params?.protocol}.`);
  const out = new Map();
  if (params.mode === 'copy') {
    const prefix = params.root ? `${params.root}/` : '';
    for (const [path, bytes] of [...files].sort(([a], [b]) => a < b ? -1 : 1)) {
      if (!path.startsWith(prefix)) continue;
      const rel = path.slice(prefix.length);
      if (isReservedPubPath(rel)) throw failure('page_build_reserved_path', `Published path ${rel} uses a reserved Tendriller prefix (_tendril, _publications, or ~).`);
      out.set(rel, bytes);
    }
    if (!out.has('index.html')) throw failure('page_build_entry_missing', `${params.root || 'The source'} has no index.html.`);
    return out;
  }
  if (params.mode !== 'bundle') throw failure('page_build_mode', `Unknown page build mode ${params.mode}.`);
  if (lock?.format !== PAGE_LOCK_FORMAT) throw failure('page_build_lock', 'The page build lock is missing or invalid.');
  return bundlePage(files, params, /** @type {Esbuild} */ (esbuild), (/** @type {BuildFiles} */ vfs) => vfsPlugin(vfs, lock));
}

// Separate protocol. No changes to the v2 resolver or published v2 bytes.
export const RUNTIME_PAGE_PROTOCOL = 'tendriller-page-build/v3-sdk';
/**
 * @param {{ files: BuildFiles, params: PageBuildParams, esbuild: BundleBuilder, plugin: (vfs: BuildFiles) => import('esbuild-wasm').Plugin, imports: Record<string, string> }} options
 */
export async function runRuntimePageBuild({ files, params, esbuild, plugin, imports }) {
  if (params.protocol !== RUNTIME_PAGE_PROTOCOL) throw failure('page_build_protocol', 'Expected a pinned SDK page build.');
  return bundlePage(files, params, esbuild, plugin, imports, params.html?.path);
}

/** A builder that may lack `transform`, which only an import-mapped build does without. @typedef {Pick<Esbuild, 'build'> & Partial<Pick<Esbuild, 'transform'>>} BundleBuilder */
/**
 * @param {BuildFiles} files @param {PageBuildParams} params @param {BundleBuilder} esbuild
 * @param {(vfs: BuildFiles) => import('esbuild-wasm').Plugin} plugin @param {Record<string, string>} [imports] the SDK import map of a runtime build
 */
async function bundlePage(files, params, esbuild, plugin, imports, htmlEntry = 'index.html') {
  /** @type {BuildFiles} */
  const out = new Map();
  const vfs = new Map(files);
  if (!params.workerEntry) vfs.set(`${params.root}/${GENERATED_WORKER}`, encoder.encode(generatedWorkerSource(vfs.has(`${params.root}/worker-extensions.mjs`))));
  // The pinned session SDK itself ships dozens of tiny ESM import()
  // boundaries. Lower only its bundled, synchronous module graph to lazy
  // initializers for the Worker (or combined sharedRuntime) build — never
  // for a split main-thread `page.mjs`, whose `@tendriller/core/*` helpers
  // keep `import('@chronolog/peer-session*')` dynamic specifically so the
  // main thread does not eagerly download the Worker engine!
  const workerVfs = params.runtimeGroups === 1 && !imports ? new Map(vfs) : vfs;
  if (params.runtimeGroups === 1 && !imports) {
    await Promise.all([...workerVfs].map(async ([path, bytes]) => {
      if (!/^node_modules\/(?:@chronolog\/|@jitl\/|quickjs-emscripten|@tendriller\/core\/).*\.m?js$/u.test(path)) return;
      const lowered = await lowerEagerDynamicImports(new TextDecoder().decode(bytes), /** @type {Esbuild} the pinned builder */ (esbuild));
      if (lowered !== null) workerVfs.set(path, new TextEncoder().encode(lowered));
    }));
  }
  const entries = entriesOf(params);
  const options = { ...BUNDLER, absWorkingDir: '/', outdir: '/dist', splitting: !imports, plugins: [plugin(workerVfs)] };
  const pageOptions = { ...BUNDLER, absWorkingDir: '/', outdir: '/dist', splitting: !imports, plugins: [plugin(vfs)] };
  const collectTo = (/** @type {BuildFiles} */ target, /** @type {{ outputFiles?: import('esbuild-wasm').OutputFile[] }} */ result) => {
    for (const file of /** @type {import('esbuild-wasm').OutputFile[]} BUNDLER sets write: false */ (result.outputFiles)) {
      const path = outPath(file.path);
      const prior = target.get(path);
      if (prior && Buffer.compare(prior, file.contents) !== 0) throw failure('page_build_collision', `${path} was built twice with different bytes.`);
      target.set(path, file.contents);
    }
  };
  const add = (/** @type {{ outputFiles?: import('esbuild-wasm').OutputFile[] }} */ result) => collectTo(out, result);
  const mergeMap = (/** @type {BuildFiles} */ source) => {
    for (const [path, bytes] of source) {
      const prior = out.get(path);
      if (prior && Buffer.compare(prior, bytes) !== 0) throw failure('page_build_collision', `${path} was built twice with different bytes.`);
      out.set(path, bytes);
    }
  };
  // Keep shared chunks beside both entries so import.meta.url also resolves copied assets.
  // Let esbuild assign one content-addressed URL to code needed by both
  // realms. SDK externals require flat entries with their original base URL.
  const combined = options.splitting && params.sharedRuntime
    ? await esbuild.build({ ...options, chunkNames: 'runtime-[name]-[hash]', entryPoints: { page: entries.page, worker: entries.worker } })
    : null;
  const [page, worker] = combined ? [combined, combined] : await Promise.all([
    esbuild.build({ ...pageOptions, splitting: options.splitting && !params.compactPage, entryPoints: { page: entries.page } }),
    esbuild.build({ ...options, splitting: options.splitting && !params.compactWorker, entryPoints: { worker: entries.worker } }),
  ]);
  const workerOutputs = outputsOf(worker.metafile);
  const lazyTargets = await collectLazyInputPaths(worker.metafile, inp => {
    const clean = inp.replace(/^[^:]+:/u, '').replace(/^\/+/u, '');
    const bytes = vfs.get(clean) ?? vfs.get(`/${clean}`);
    return bytes ? decoder.decode(bytes) : '';
  });
  const eager = combined ? [] : sessionChunks(workerOutputs, 'worker.mjs', lazyTargets);
  if (combined) {
    /** @type {BuildFiles} */
    const combinedFiles = new Map();
    collectTo(combinedFiles, combined);
    await groupBundleChunks(combinedFiles, { entries: ['page.mjs', 'worker.mjs'], roots: [['page.mjs'], ['worker.mjs']], esbuild, chunkPrefix: 'runtime-' });
    mergeMap(combinedFiles);
  } else {
    /** @type {BuildFiles} */
    const pageFiles = new Map();
    /** @type {BuildFiles} */
    const workerFiles = new Map();
    collectTo(pageFiles, page);
    collectTo(workerFiles, worker);
    if (eager.length) workerFiles.set('worker.mjs', encoder.encode(eager.map(path => `import"./${path}";`).join('') + decoder.decode(workerFiles.get('worker.mjs'))));
    await Promise.all([
      options.splitting && !params.compactPage
        ? groupBundleChunks(pageFiles, { entries: ['page.mjs'], roots: [['page.mjs']], esbuild, chunkPrefix: 'chunks/' })
        : Promise.resolve(),
      options.splitting && !params.compactWorker
        ? groupBundleChunks(workerFiles, { entries: ['worker.mjs'], roots: [['worker.mjs']], esbuild, chunkPrefix: 'chunks/' })
        : Promise.resolve(),
    ]);
    mergeMap(pageFiles);
    mergeMap(workerFiles);
  }
  // Standalone modules (hot-swappable facets/slots): each bundled alone, never split.
  for (const module of params.modules ?? []) {
    add(await esbuild.build({ ...options, splitting: false, entryPoints: { [module.replace(/\.(?:m?js)$/u, '')]: `${params.root}/${module}` } }));
  }
  for (const file of params.copy ?? []) {
    if (isReservedPubPath(file)) throw failure('page_build_reserved_path', `Published path ${file} uses a reserved Tendriller prefix (_tendril, _publications, or ~).`);
    const bytes = vfs.get(`${params.root}/${file}`);
    if (!bytes) throw failure('page_input_missing', `${params.root}/${file} is missing.`);
    out.set(file, bytes);
  }
  rewriteChunkRootAssetUrls(out);
  const modules = staticMjsImportsOf(out, 'page.mjs').firstLevel;
  const wasmGraph = staticGraph(workerOutputs, 'worker.mjs', eager);
  const workerModules = staticMjsImportsOf(out, 'worker.mjs').closure;
  out.set(BOOT_HINTS_FILE, encoder.encode(JSON.stringify(pageBootHints(modules, {
    modules: workerModules, wasm: wasmGraph.wasm, builtins: combined ? {} : wasmGraph.builtins,
  })) + '\n'));
  // Key order is canonical: params round-trip through the drv node's canonical CBOR.
  out.set('configuration.json', encoder.encode(JSON.stringify(sortKeys(params.configuration), null, 2) + '\n'));
  const htmlPath = `${params.root}/${htmlEntry}`;
  const htmlBytes = vfs.get(htmlPath);
  if (!htmlBytes) throw failure('page_build_entry_missing', `${htmlPath} is missing.`);
  const htmlRaw = fillHtml(decoder.decode(htmlBytes), params.html?.params ?? {}, params.html?.pageName ?? '');
  const html = await minifyHtmlStyles(htmlRaw, esbuild);
  // SDK pages emit two flat entry bundles. Relative externals therefore work in a Dedicated
  // Worker, which does not inherit the document import map, and under any /~branch/ prefix.
  const map = imports ? '<script type="importmap">' + JSON.stringify({ imports }).replaceAll('<', '\\u003c') + '</script>' : '';
  const hints = map + ['<link rel="preload" href="./configuration.json" as="fetch">', ...modules.map(p => `<link rel="modulepreload" href="./${attr(p)}">`)].join('');
  const head = /<head(?:\s[^>]*)?>/i.exec(html), charset = /<meta\s+charset[^>]*>/i.exec(html);
  const at = charset && head && charset.index > head.index ? charset.index + charset[0].length : head ? head.index + head[0].length : 0;
  out.set('index.html', encoder.encode(html.slice(0, at) + hints + html.slice(at)));
  return new Map([...out].sort(([a], [b]) => a < b ? -1 : 1));
}

/**
 * @template T, R
 * @param {T[]} items @param {number} concurrency @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function mapBounded(items, concurrency, fn) {
  /** @type {R[]} */
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

/**
 * Store output files as public CAS blobs and their chronolog-tree/v1: the release `treeRoot`,
 * computed exactly as every publisher names it (`@tendriller/core/publication`).
 */
export async function putOutputTree(/** @type {Cas} */ cas, /** @type {BuildFiles} */ files, /** @type {import('@chronolog/peer-session/kernel').CasPartition} */ partition = 'public') {
  const { putBlobDag } = await kernel();
  const { preparePublication } = await import('@tendriller/core/publication');
  const release = await preparePublication([...files].map(([path, bytes]) => ({ path, bytes })));
  await mapBounded(release.blobs, 16, bytes => putBlobDag(cas, bytes, partition));
  const hash = await cas.put(release.tree.bytes, release.tree.links, partition);
  if (`cas:sha256-${hash}` !== release.treeRoot) throw failure('page_build_tree_mismatch', 'The stored tree is not the publication treeRoot.');
  return release.treeRoot;
}

/**
 * The verifier: a `runners['wasi-cas-v1'][PAGE_BUILDER_REF]` runner that re-derives a release from CAS alone.
 * A private page's source is not public CAS: pass `readSource(sourceRef)` (a member's
 * `Map<path, bytes>` of that tree) to verify one.
 * @param {{ esbuild?: Esbuild, readSource?: (sourceRef: string) => Promise<BuildFiles> }} [options]
 */
export function createPageBuildRunner({ esbuild, readSource } = {}) {
  return async (/** @type {{ params: PageBuildParams }} */ drv, /** @type {{ source: string, deps?: string, lock?: string }} */ inputs, /** @type {Cas} */ cas, /** @type {'public' | 'private'} */ partition) => {
    const { decodeTreeNode, parseCasRef, readBlobDag, readPublicSourceTree } = await kernel();
    /** @type {BuildFiles} */
    const files = new Map();
    const source = readSource ? await readSource(inputs.source) : new Map([...await readPublicSourceTree(cas, inputs.source)].map(([p, f]) => [p, f.bytes]));
    for (const [path, bytes] of source) files.set(`page/${path}`, bytes);
    let lock = null;
    if (inputs.deps) {
      const node = await cas.get(parseCasRef(inputs.deps), partition === 'private' ? 'any' : partition);
      if (!node) throw failure('page_input_missing', `deps ${inputs.deps}`);
      for (const [path, ref] of Object.entries(decodeTreeNode(node.bytes).entries)) {
        const bytes = await readBlobDag(cas, parseCasRef(ref), 'any');
        if (!bytes) throw failure('page_input_missing', `${path} ${ref}`);
        files.set(path, bytes);
      }
    }
    if (inputs.lock) lock = JSON.parse(decoder.decode(/** @type {Uint8Array} a missing blob fails the parse */ (await readBlobDag(cas, parseCasRef(inputs.lock), 'any'))));
    const built = await runPageBuild({ files, lock, params: drv.params }, { esbuild: esbuild ?? (await loadPageBuilder()).esbuild });
    return putOutputTree(cas, built, 'public');
  };
}

// ---------------------------------------------------------------------------------------------
// The publisher's side: record what the bundler reads (phase one, host file system).

const WASM_OS = /^@chronolog\/wasm-os(?:\/|$)/u;
const SHARED_BROWSER = /^@chronolog\/browser\/(?:viewer|domain)$/u;

/** Where a workspace without @chronolog/wasm-os has Chronolog OS: the kit's copy, in the workspace or the SEA runtime. */
function bundledWasmOsDirs(/** @type {string} */ workspaceRoot, /** @type {string | null | undefined} */ sharedDir) {
  const dirs = [...(sharedDir ? [join(sharedDir, 'wasm-os')] : []), join(workspaceRoot, 'node_modules/@tendriller/kit/wasm-os')];
  try { dirs.push(join(dirname(createRequire(join(workspaceRoot, 'package.json')).resolve('@tendriller/kit/package.json')), 'wasm-os')); } catch { /* no kit installed */ }
  if (process.env.TENDRIL_SEA_RUNTIME_DIR) dirs.push(join(process.env.TENDRIL_SEA_RUNTIME_DIR, 'node_modules/@tendriller/kit/wasm-os'));
  return [...new Set(dirs)];
}

/**
 * `@chronolog/wasm-os[/<subpath>]` for a workspace that does not install the package: from the
 * Chronolog OS the kit ships (`@tendriller/kit/wasm-os`, with the package's own `package.json` and
 * exports; scripts/build.mjs), of the same release as the kit's templates. A user's workspace
 * installs the SDK, the kit and the tools, never `@chronolog/wasm-os`, so the Desktop template's
 * page builds from the kit's copy. Only the workspace's own packages count, as for every other
 * input of the page's build. Returns the file, or null when no copy exports the subpath.
 */
export async function bundledWasmOsModule(/** @type {string} */ specifier, /** @type {string} */ workspaceRoot, /** @type {string | null | undefined} */ sharedDir = undefined) {
  const subpath = `.${specifier.slice('@chronolog/wasm-os'.length)}`;
  for (const dir of bundledWasmOsDirs(workspaceRoot, sharedDir)) {
    const manifest = await readFile(join(dir, 'package.json'), 'utf8').then(JSON.parse, () => null);
    if (manifest?.name !== '@chronolog/wasm-os') continue;
    const target = manifest.exports?.[subpath];
    const file = typeof target === 'string' ? target : target?.browser ?? target?.import ?? target?.default;
    if (typeof file === 'string' && file.startsWith('./') && existsSync(join(dir, file))) return join(dir, file);
  }
  return null;
}

/** Where a workspace without @chronolog/browser has the shared-browser view: the kit's copy. */
function bundledSharedBrowserDirs(/** @type {string} */ workspaceRoot, /** @type {string | null | undefined} */ sharedDir) {
  const dirs = [...(sharedDir ? [join(sharedDir, 'chronolog-browser')] : []), join(workspaceRoot, 'node_modules/@tendriller/kit/chronolog-browser')];
  try { dirs.push(join(dirname(createRequire(join(workspaceRoot, 'package.json')).resolve('@tendriller/kit/package.json')), 'chronolog-browser')); } catch { /* no kit installed */ }
  if (process.env.TENDRIL_SEA_RUNTIME_DIR) dirs.push(join(process.env.TENDRIL_SEA_RUNTIME_DIR, 'node_modules/@tendriller/kit/chronolog-browser'));
  return [...new Set(dirs)];
}

/**
 * `@chronolog/browser/viewer` and `@chronolog/browser/domain` for a workspace that does not install
 * the package: from the copy the kit ships, of the same release as the kit's templates.
 */
export async function bundledSharedBrowserModule(/** @type {string} */ specifier, /** @type {string} */ workspaceRoot, /** @type {string | null | undefined} */ sharedDir = undefined) {
  const subpath = `.${specifier.slice('@chronolog/browser'.length)}`;
  for (const dir of bundledSharedBrowserDirs(workspaceRoot, sharedDir)) {
    const manifest = await readFile(join(dir, 'package.json'), 'utf8').then(JSON.parse, () => null);
    if (manifest?.name !== '@chronolog/browser') continue;
    const target = manifest.exports?.[subpath];
    const file = typeof target === 'string' ? target : target?.browser ?? target?.import ?? target?.default;
    if (typeof file === 'string' && file.startsWith('./') && existsSync(join(dir, file))) return join(dir, file);
  }
  return null;
}

/**
 * Collect the virtual inputs of a bundle build of `rootDir` (the page folder, or an instance's
 * template folder) in `workspaceRoot`: `{ files, lock, root, pageSource }`. The page's source
 * (`rootDir`, wherever it is: the page folder, a workspace or repository template, the kit's
 * built-in copy) mounts at `page/`, so a template builds to the same bytes under the same names
 * whether a page copies it (`setup.mjs`, `page eject`) or follows it as an instance (`page new
 * --template`): esbuild's chunk names hash the virtual paths. Other workspace files map to their
 * workspace path (an instance's own folder among them), npm files to `node_modules/…`.
 * `pageSource`: the `page/` files are the page folder's own (committed), not a template's.
 * `confined`: the page holds other pages' files, so an import of any other workspace file (another
 * page, `.tendriller/`) is refused: it would carry that file into the page.
 */
/**
 * @param {CollectInputs & { esbuild: Pick<Esbuild, 'build'>, modules?: string[], copy?: string[], confined?: boolean }} options
 */
export async function collectPageBuild({ esbuild, workspaceRoot, pageDir, rootDir = pageDir, entry = 'page.mjs', workerEntry, modules = [], copy = [], sharedDir, confined = false }) {
  const root = resolve(workspaceRoot), source = resolve(rootDir ?? pageDir);
  /** @returns {string} */
  const toVirtual = (/** @type {string} */ abs) => {
    const fromSource = relative(source, abs);
    if (!fromSource.startsWith('..') && !isAbsolute(fromSource) && !fromSource.split(sep).includes('node_modules'))
      return posix.join('page', fromSource.split(sep).join('/'));
    const posixAbs = abs.split(sep).join('/'), npm = posixAbs.lastIndexOf('/node_modules/');
    if (npm >= 0) return posixAbs.slice(npm + 1);
    const rel = relative(root, abs);
    if (!rel.startsWith('..') && !isAbsolute(rel)) {
      const vpath = rel.split(sep).join('/');
      if (vpath === 'page' || vpath.startsWith('page/')) throw failure('page_build_input_ambiguous', `${abs} collides with the page mount.`);
      return vpath;
    }
    // A linked package outside any node_modules/ (npm link, file: installs) keeps its npm path.
    for (let dir = dirname(abs); dir !== dirname(dir); dir = dirname(dir)) {
      const name = packageNames.get(dir);
      if (name) return `node_modules/${name}/${relative(dir, abs).split(sep).join('/')}`;
    }
    throw failure('page_build_input_outside', `The page build reads ${abs}, outside the workspace and any package.`);
  };
  /** @type {Map<string, string>} virtual path to host path */
  const hostOf = new Map();
  /** @type {Map<string, string>} */
  const packageNames = new Map();
  // esbuild's resolver answers a specifier by the importing directory and import kind alone, so
  // each is resolved once for the whole collection. Resolution is most of a collection's time
  // under esbuild-wasm, which reaches the file system through Go-to-Node calls (minutes for a page
  // whose Worker and page share the session SDK); the lock records the same targets either way.
  /** @type {Map<string, Promise<import('esbuild-wasm').ResolveResult>>} */
  const resolved = new Map();
  const resolveOnce = (/** @type {import('esbuild-wasm').PluginBuild} */ build, /** @type {string} */ path, /** @type {import('esbuild-wasm').ImportKind} */ kind, /** @type {string} */ resolveDir) => {
    const key = `${resolveDir}\0${kind}\0${path}`;
    if (!resolved.has(key)) resolved.set(key, build.resolve(path, { kind, resolveDir, pluginData: { collect: true } }));
    return /** @type {Promise<import('esbuild-wasm').ResolveResult>} */ (resolved.get(key));
  };
  /** Record the package (nearest package.json with a name) that holds `abs`. */
  const notePackage = async (/** @type {string} */ abs) => {
    for (let dir = dirname(abs); dir !== dirname(dir); dir = dirname(dir)) {
      if (packageNames.has(dir)) return;
      const manifest = await readFile(join(dir, 'package.json'), 'utf8').then(JSON.parse, () => null);
      if (typeof manifest?.name === 'string') { packageNames.set(dir, manifest.name); return; }
    }
  };
  const vroot = toVirtual(resolve(rootDir));
  /** @type {BuildFiles} */
  const files = new Map();
  /** @type {Record<string, string | null>} */
  const resolutions = {};
  const kitCandidates = (/** @type {string} */ spec) => {
    if (!sharedDir) return [];
    const sub = spec === '@tendriller/kit' ? 'index.mjs' : spec.slice('@tendriller/kit/'.length);
    return [join(sharedDir, sub), join(sharedDir, `${sub}.mjs`), join(sharedDir, sub, 'index.mjs'), ...(sub === 'starter-bar' ? [join(sharedDir, 'ui/public-starter-bar.mjs')] : [])];
  };
  const generated = posix.join(vroot, GENERATED_WORKER);
  hostOf.set(generated, join(resolve(rootDir), GENERATED_WORKER));
  /** @type {import('esbuild-wasm').Plugin} */
  const plugin = {
    name: 'tendriller-page-collect',
    setup(build) {
      build.onResolve({ filter: /.*/ }, async args => {
        if (args.pluginData?.collect) return undefined;
        if (args.kind === 'entry-point') {
          if (args.path !== generated) hostOf.set(args.path, join(resolve(rootDir), posix.relative(vroot, args.path)));
          return { path: args.path, namespace: 'vfs' };
        }
        const key = `${args.importer}\0${args.path}`;
        reportProgress({ step: 'build:collect', modules: files.size, resolved: resolved.size });
        // A Node built-in a dependency imports dynamically (Chronolog's WASI process isolation,
        // guarded by try/catch) stays an import the browser never runs
        if (args.kind === 'dynamic-import' && args.path.startsWith('node:')) { resolutions[key] = null; return { path: args.path, external: true }; }
        // Chronolog's continuation compiler (`import('binaryen')`) only runs on a node device: a page
        // runs programs compiled there, so the import stays one the browser never runs
        if (isCompilerImport(args)) { resolutions[key] = null; return { path: args.path, external: true }; }
        let abs = null;
        if (/^@tendriller\/kit(?:\/|$)/u.test(args.path)) {
          abs = kitCandidates(args.path).find(candidate => existsSync(candidate)) ?? null;
          if (!abs) return { errors: [{ text: `Cannot resolve ${args.path} in ${sharedDir}` }] };
        } else {
          const found = await resolveOnce(build, args.path, args.kind, dirname(/** @type {string} every vfs importer was recorded */ (hostOf.get(args.importer))));
          if (found.errors.length) {
            // Emscripten output names Node's own modules without `node:`
            if (args.kind === 'dynamic-import' && isBuiltin(args.path)) { resolutions[key] = null; return { path: args.path, external: true }; }
            // A workspace without @chronolog/wasm-os takes it from the kit's copy
            abs = WASM_OS.test(args.path) ? await bundledWasmOsModule(args.path, root, sharedDir) : null;
            // A workspace without @chronolog/browser takes the shared-browser view from the kit's copy
            if (!abs && SHARED_BROWSER.test(args.path)) abs = await bundledSharedBrowserModule(args.path, root, sharedDir);
            if (!abs) return { errors: found.errors };
          } else if (found.external) { resolutions[key] = null; return { path: args.path, external: true }; }
          else abs = found.path;
        }
        // Only linked packages outside both the workspace and node_modules need a
        // package.json walk. Ordinary SDK imports already have a canonical virtual path.
        const rel = relative(root, abs);
        if ((rel.startsWith('..') || isAbsolute(rel)) && !abs.split(sep).includes('node_modules')) await notePackage(abs);
        const target = toVirtual(abs);
        if (confined && !/^(?:page|node_modules)\//u.test(target) && (!sharedDir || relative(sharedDir, abs).startsWith('..') || isAbsolute(relative(sharedDir, abs)))) {
          return { errors: [{ text: `${args.path} is outside the page. A page that builds on others reads its own folder, shared/ and packages only.` }] };
        }
        hostOf.set(target, abs);
        resolutions[key] = target;
        return { path: target, namespace: 'vfs' };
      });
      build.onLoad({ filter: /.*/, namespace: 'vfs' }, async args => {
        const bytes = args.path === generated ? encoder.encode(generatedWorkerSource(existsSync(join(resolve(rootDir), 'worker-extensions.mjs')))) : new Uint8Array(await readFile(/** @type {string} */ (hostOf.get(args.path))));
        if (args.path !== generated) files.set(args.path, bytes);
        reportProgress({ step: 'build:collect', modules: files.size, resolved: resolved.size });
        return { contents: bytes, loader: loaderOf(args.path) };
      });
    },
  };
  // Resolution only: no minification or metafile, which the output build alone needs.
  // No tsconfig.json either: esbuild reads the nearest one to each importer and applies its `paths` to
  // JavaScript importers too, so a kit that sits beside a type-checking project (docs/tutorial/tsconfig.json
  // maps each `@tendriller/core/*` export to its `.d.mts`) resolved imports to declarations, which hold no
  // exports. The pinned build reads none (it resolves through the lock), so the collection that makes the lock
  // must not depend on where the workspace and its packages happen to sit.
  const seaNodeModules = process.env.TENDRIL_SEA_RUNTIME_DIR ? [join(process.env.TENDRIL_SEA_RUNTIME_DIR, 'node_modules')] : [];
  const options = { ...BUNDLER, minify: false, metafile: false, absWorkingDir: '/', outdir: '/dist', splitting: true, plugins: [plugin], nodePaths: [join(root, 'node_modules'), ...seaNodeModules], tsconfigRaw: '{}' };
  const entries = entriesOf({ root: vroot, entry, workerEntry });
  // The page and its Worker in one pass: they share most of their graph (the session SDK)
  await esbuild.build({ ...options, entryPoints: { page: entries.page, worker: entries.worker } });
  for (const module of modules) await esbuild.build({ ...options, splitting: false, entryPoints: { [module.replace(/\.(?:m?js)$/u, '')]: posix.join(vroot, module) } });
  for (const file of ['index.html', ...copy]) files.set(posix.join(vroot, file), new Uint8Array(await readFile(join(resolve(rootDir), file))));
  const sorted = Object.fromEntries(Object.entries(resolutions).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  return { files, root: vroot, pageSource: source === resolve(pageDir), lock: { format: PAGE_LOCK_FORMAT, resolutions: sorted } };
}

/** @type {Map<string, Promise<Esbuild | null>> | undefined} */
let natives;
const nativeBuilders = new WeakSet();
/** Which builder runs: the workspace's native esbuild (`native-esbuild`, seconds) or the pinned wasm (`esbuild-wasm`, minutes on a large page). */
export async function pageBuilderEngine(/** @type {string} */ workspaceRoot) {
  return nativeBuilders.has(await localEsbuild(resolve(workspaceRoot))) ? 'native-esbuild' : 'esbuild-wasm';
}
/**
 * The workspace's native esbuild when it is the pinned version, else the pinned esbuild-wasm:
 * it collects inputs (resolution only) and runs `fast` builds. The wasm loads only when needed.
 */
/** @returns {Promise<Esbuild>} */
async function localEsbuild(/** @type {string} */ workspaceRoot) {
  natives ??= new Map();
  if (!natives.has(workspaceRoot)) {
    natives.set(workspaceRoot, (async () => {
      try {
        const [{ createRequire }, { pathToFileURL }, { ESBUILD_WASM_VERSION }] = await Promise.all([import('node:module'), import('node:url'), import('@chronolog/pack')]);
        const native = await import(pathToFileURL(createRequire(join(workspaceRoot, 'package.json')).resolve('esbuild')).href);
        if (native.version !== ESBUILD_WASM_VERSION) return null;
        nativeBuilders.add(native);
        return native;
      } catch { return null; }
    })());
  }
  return await natives.get(workspaceRoot) ?? (await loadPageBuilder()).esbuild;
}

/**
 * Phase one for `pageFiles` (the page folder's committed files, `Map<path, bytes>`): the virtual
 * file system, lock and full params. Each page file the bundler reads must be in `pageFiles`
 * byte for byte (`page_build_uncommitted`).
 */
/**
 * @param {{ pageFiles: BuildFiles, mode?: string, collect?: CollectInputs, params: PageParams }} options bundles need `collect`
 * @returns {Promise<PreparedPageBuild>}
 */
export async function preparePageBuild({ pageFiles, mode, collect: from, params }) {
  const files = new Map([...pageFiles].map(([path, bytes]) => [`page/${path}`, bytes]));
  /** @type {BuildFiles} */
  const deps = new Map();
  const full = { protocol: PAGE_BUILD_PROTOCOL, mode, ...params };
  if (mode !== 'bundle') return { files, deps, lock: null, params: full };
  const collect = /** @type {CollectInputs} */ (from);
  const collected = await collectPageBuild({ esbuild: await localEsbuild(resolve(collect.workspaceRoot)), ...collect, modules: params.modules ?? [], copy: params.copy ?? [] });
  full.root = collected.root;
  for (const [path, bytes] of collected.files) {
    // The page folder's own files must be committed as read; an instance's template files are
    // inputs like any other workspace file, recorded in `deps`
    if (path.startsWith('page/') && collected.pageSource) {
      const committed = files.get(path);
      if (!committed || Buffer.compare(committed, bytes) !== 0) {
        throw failure('page_build_uncommitted', `The build reads ${path.slice(5)}, which is not committed as it is on disk.`);
      }
      continue;
    }
    files.set(path, bytes);
    deps.set(path, bytes);
  }
  return { files, deps, lock: collected.lock, params: full };
}

/** Run a prepared build with the pinned esbuild-wasm: `Map<published path, bytes>`. */
/**
 * Run a prepared build: `engine: 'pinned'` (the derivation's esbuild-wasm: what publishing and
 * verifiers run) or `'fast'` (the workspace's native esbuild when it is the pinned version, else
 * the pinned one). Both compile the same esbuild source deterministically, so their output is
 * byte-identical (page-derivation.test checks this); `tendril page build` uses `fast`.
 * @param {Pick<PreparedPageBuild, 'files' | 'lock' | 'params'>} prepared
 * @param {{ engine?: string, workspaceRoot?: string }} [options]
 */
export async function runPreparedBuild(prepared, { engine = 'pinned', workspaceRoot } = {}) {
  const esbuild = engine === 'fast' && workspaceRoot ? await localEsbuild(resolve(workspaceRoot)) : (await loadPageBuilder()).esbuild;
  return runPageBuild(prepared, { esbuild });
}

/** Store a prepared build's builder descriptor, `deps` tree and `lock` in `cas`: the derivation's `fn` and inputs. */
export async function recordPageBuild(/** @type {Cas} */ cas, /** @type {PreparedPageBuild} */ prepared) {
  const { encodeTreeNode, putBlobDag } = await kernel();
  const { descriptor, ref: fn } = await loadPageBuilder();
  await cas.put(descriptor, [], 'public');
  if (prepared.params.mode !== 'bundle') return { fn, inputs: {} };
  /** @type {Record<string, string>} */
  const deps = {};
  const depPairs = await mapBounded([...prepared.deps], 16, async ([path, bytes]) => /** @type {const} */ ([path, casRef((await putBlobDag(cas, bytes, 'public')).hash)]));
  for (const [path, ref] of depPairs) deps[path] = ref;
  const tree = encodeTreeNode({ format: 'chronolog-tree/v1', entries: deps });
  return {
    fn,
    inputs: {
      deps: casRef(await cas.put(tree.bytes, tree.links, 'public')),
      lock: casRef((await putBlobDag(cas, encoder.encode(sortedJson(prepared.lock)), 'public')).hash),
    },
  };
}

/**
 * The publisher's whole pinned build for `commitFiles`: the derivation fields for
 * `repo.derivation()` (`fn`, `params`, `inputs`), the built files and their `treeRoot`.
 */
/** @param {{ cas: Cas, commitFiles: BuildFiles, mode?: string, collect?: CollectInputs, params: PageParams }} options */
export async function pinnedPageBuild({ cas, commitFiles, mode, collect, params }) {
  const prepared = await preparePageBuild({ pageFiles: commitFiles, mode, collect, params });
  const [{ fn, inputs }, built] = await Promise.all([recordPageBuild(cas, prepared), runPreparedBuild(prepared)]);
  return { fn, params: prepared.params, inputs, files: built, treeRoot: await putOutputTree(cas, built) };
}


/**
 * Build a page folder into `output` (`tendril page build`). `pageFiles` defaults to the folder's
 * files a commit would hold, so the result is byte-identical to `source publish` of that commit.
 * Fails closed: on any error no `output` remains.
 * @param {{ workspaceRoot: string, pageDir: string, rootDir?: string, output: string, mode?: string, params: PageParams, pageFiles?: BuildFiles, sharedDir?: string | null, confined?: boolean, label?: string, engine?: string }} options
 */
export async function buildPageDirectory({ workspaceRoot, pageDir, rootDir = pageDir, output, mode = 'bundle', params, pageFiles, sharedDir, confined, label = 'Page', engine = 'fast' }) {
  try {
    const built = await buildPageFiles({ workspaceRoot, pageDir, rootDir, mode, params, pageFiles, sharedDir, confined, engine });
    await writePageOutput(output, built.files);
    return { output, ...built };
  } catch (thrown) {
    const cause = /** @type {Error & { code?: string }} */ (thrown);
    const { rm } = await import('node:fs/promises');
    await rm(output, { recursive: true, force: true });
    throw Object.assign(new Error(`${label} build failed; no publishable dist/ remains. ${cause.message}`, { cause }), { code: cause.code ?? 'page_build_failed' });
  }
}

/**
 * @param {{ workspaceRoot: string, pageDir: string, rootDir?: string, mode?: string, params: PageParams, pageFiles?: BuildFiles, sharedDir?: string | null, engine?: string,
 *   entry?: string, workerEntry?: string | null, confined?: boolean }} options
 */
export async function buildPageFiles({ workspaceRoot, pageDir, rootDir = pageDir, mode = 'bundle', params, pageFiles, sharedDir, confined, engine = 'fast' }) {
  if (!pageFiles) {
    const { collectDirectorySourceFiles } = await import('./source-git.mjs');
    const { files, fileModes } = await collectDirectorySourceFiles(pageDir);
    pageFiles = new Map(Object.entries(files).filter(([path]) => fileModes[path] !== '120000'));
  }
  const prepared = await preparePageBuild({ pageFiles, mode, params,
    collect: { workspaceRoot, pageDir, rootDir, entry: params.entry ?? 'page.mjs', workerEntry: params.workerEntry ?? null, sharedDir, confined } });
  const files = await runPreparedBuild(prepared, { engine, workspaceRoot });
  return { files, params: prepared.params, engine: engine === 'fast' ? await pageBuilderEngine(workspaceRoot) : 'esbuild-wasm' };
}
