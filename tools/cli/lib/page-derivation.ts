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
// step) publishes the source files as they are. A custom `build.mjs` / `build.ts` stays an `external` build.
// Changing anything below that affects output requires a new PAGE_BUILD_PROTOCOL.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import type { ImportKind, Loader, Metafile, OutputFile, Plugin, PluginBuild, ResolveResult } from 'esbuild-wasm';
import type { ContentAddressedStore as Cas } from '@chronolog/peer-session/log-service';
import type { CasPartition } from '@chronolog/peer-session/kernel';
import { reportProgress } from './progress.ts';
import { isCompilerImport, NO_COMPILER_SOURCE } from './no-compiler.ts';
import { groupBundleChunks, staticMjsImportsOf } from './group-bundle-chunks.ts';
import {
  BOOT_HINTS_FILE,
  SOURCE_MODULE_EXT_RE,
  assertNoOwnerLinks,
  guessAssetType,
  pageBootHints,
  pageConfiguration,
  pageStartupReport,
  resolveEntryFile,
  writePageOutput,
} from './page-config.ts';
export {
  BOOT_HINTS_FILE,
  assertNoOwnerLinks,
  guessAssetType,
  pageBootHints,
  pageConfiguration,
  pageStartupReport,
  writePageOutput,
};

/** File bytes by path (virtual inputs, or published outputs). */
export type BuildFiles = Map<string, Uint8Array>;
/** `importer\0specifier` to the virtual file it resolved to; null stays an import. */
export interface PageLock {
  format: string;
  resolutions: Record<string, string | null>;
}
/** What a caller says about a build; `root` is filled in by the collection for bundles. */
export interface PageParams {
  root?: string;
  entry?: string;
  workerEntry?: string | null;
  modules?: string[];
  copy?: string[];
  configuration?: unknown;
  html?: { path?: string; pageName?: string; params?: object };
  sharedRuntime?: boolean;
  runtimeGroups?: number;
  compactPage?: boolean;
  compactWorker?: boolean;
  worker?: unknown;
}
/** The full params a derivation records. */
export type PageBuildParams = PageParams & { protocol: string; mode?: string };
export type Esbuild = Pick<typeof import('esbuild-wasm'), 'build' | 'transform'>;
/** A builder that may lack `transform`, which only an import-mapped build does without. */
export type BundleBuilder = Pick<Esbuild, 'build'> & Partial<Pick<Esbuild, 'transform'>>;
/** Where the collection reads from (see `collectPageBuild`). */
export interface CollectInputs {
  workspaceRoot: string;
  pageDir: string;
  rootDir?: string;
  entry?: string;
  workerEntry?: string | null;
  sharedDir?: string | null;
  confined?: boolean;
}
export interface PreparedPageBuild {
  files: BuildFiles;
  deps: BuildFiles;
  lock: PageLock | null;
  params: PageBuildParams;
}

type OutputMeta = Metafile['outputs'][string];

// Chronolog loads lazily, like every CLI library: the tools archive runs without it installed.
let chronolog: ReturnType<typeof loadKernel> | undefined;
const loadKernel = () => Promise.all([import('@chronolog/peer-session/kernel'), import('@tendriller/core/source')])
  .then(([k, source]) => ({ ...k, readPublicSourceTree: source.readPublicSourceTree }));
const kernel = () => chronolog ??= loadKernel();

export const PAGE_BUILD_PROTOCOL = 'tendriller-page-build/v10';
export const PAGE_LOCK_FORMAT = 'tendriller-page-lock/v1';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const failure = (code: string, message: string, extra: Record<string, unknown> = {}): Error & { code: string } =>
  Object.assign(new Error(message), { code, ...extra });
const casRef = (hash: string): string => `cas:sha256-${hash}`;
const sortKeys = (value: unknown): unknown => Array.isArray(value)
  ? value.map(sortKeys)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, sortKeys((value as Record<string, unknown>)[k])]))
    : value;
const sortedJson = (value: unknown): string => Array.isArray(value)
  ? `[${value.map(sortedJson).join(',')}]`
  : value && typeof value === 'object'
    ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${sortedJson((value as Record<string, unknown>)[k])}`).join(',')}}`
    : JSON.stringify(value);

/** The bundler options of every page build (part of the protocol, never read from the host). */
const BUNDLER = Object.freeze({
  bundle: true, minify: true, format: 'esm', platform: 'browser', target: 'es2022',
  outExtension: { '.js': '.mjs' }, chunkNames: 'chunks/[name]-[hash]', assetNames: 'assets/[name]-[hash]',
  sourcemap: false, legalComments: 'none', charset: 'utf8', metafile: true, write: false, logLevel: 'silent',
} as const);
const LOADERS: Readonly<Record<string, Loader>> = Object.freeze({
  '.mjs': 'js', '.js': 'js', '.cjs': 'js', '.jsx': 'jsx',
  '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx',
  '.json': 'json', '.css': 'css', '.wasm': 'file', '.txt': 'text',
});
const loaderOf = (path: string): Loader => {
  const loader = LOADERS[posix.extname(path)];
  if (!loader) throw failure('page_build_loader_unknown', `The pinned page build has no loader for ${path}.`);
  return loader;
};
const GENERATED_WORKER = 'tendriller-generated-worker.mjs';
// A declarative page's Worker: forwards its domain's definition, imports, topics, groups, and
// verified observations (plus optional `worker-extensions.ts` / `worker-extensions.mjs`).
const generatedWorkerSource = (domainFile = 'domain.mjs', extensionsFile: string | null = null): string => extensionsFile
  ? `import { servePageWorker } from '@tendriller/kit/helpers/page-worker';\nimport * as domain from './${domainFile}';\nimport registerExtensions from './${extensionsFile}';\nservePageWorker({\n  definition: domain.definition,\n  imports: domain.imports,\n  topics: domain.topics,\n  groups: domain.groups,\n  observations: domain.observations ?? null,\n  extensions: registerExtensions,\n});\n`
  : `import { servePageWorker } from '@tendriller/kit/helpers/page-worker';\nimport * as domain from './${domainFile}';\nservePageWorker({\n  definition: domain.definition,\n  imports: domain.imports,\n  topics: domain.topics,\n  groups: domain.groups,\n  observations: domain.observations ?? null,\n});\n`;

let builder: Promise<{ esbuild: Esbuild; descriptor: Uint8Array; ref: string }> | undefined;
/** `{ esbuild, descriptor, ref }`: @chronolog/pack's pinned esbuild-wasm (each file hash-checked) under this protocol. */
export function loadPageBuilder(): Promise<{ esbuild: Esbuild; descriptor: Uint8Array; ref: string }> {
  builder ??= (async () => {
    const pack = await import('@chronolog/pack');
    let esbuild: Esbuild;
    try { esbuild = await pack.loadPinnedEsbuild(); }
    catch (cause) {
      throw failure('page_builder_unavailable', `The pinned esbuild-wasm ${pack.ESBUILD_WASM_VERSION} is not installed (${(cause as Error).message}).`, { cause });
    }
    const bytes = encoder.encode(sortedJson({
      format: 'chronolog-builder/v1',
      tool: 'tendriller-page-build',
      protocol: PAGE_BUILD_PROTOCOL,
      esbuild: JSON.parse(decoder.decode(pack.ESBUILD_BUILDER_DESCRIPTOR)) as unknown,
    }));
    return { esbuild, descriptor: bytes, ref: casRef((await kernel()).computeCasHash(bytes, [])) };
  })().catch(error => { builder = undefined; throw error; });
  return builder;
}

// ---------------------------------------------------------------------------------------------
// The build itself: virtual inputs -> output files. Shared by the publisher and every verifier.

const outPath = (p: string): string => posix.relative('dist', posix.normalize(p.replace(/^\/+/u, '')));
function outputsOf(metafile: Metafile | undefined): Map<string, OutputMeta> {
  return new Map(Object.entries(metafile?.outputs ?? {}).map(([path, value]) => [outPath(path), value]));
}
const SESSION_PACKAGES = /(?:^|[/:])node_modules\/(?:@chronolog\/|quickjs-emscripten)/u;
const staticEdges = (outputs: Map<string, OutputMeta>, path: string, kind: string): string[] =>
  (outputs.get(path)?.imports ?? [])
    .filter(item => !item.external && item.kind === kind)
    .map(item => outPath(item.path))
    .filter(target => outputs.has(target));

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
async function lowerEagerDynamicImports(source: string, esbuild: Esbuild): Promise<string | null> {
  if (!source.includes('import(')) return null;
  const saved: string[] = [];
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
    ? code.replace(/__TENDRIL_KEEP_IMPORT_(\d+)__\(\)/gu, (_, i: string) => saved[Number(i)] ?? '')
    : code;
}

/**
 * Resolve input module paths targeted by `import(/* @chronolog-lazy *\/ ...)` in pre-minified
 * source files, using esbuild's metafile import graph (works for both relative and bare specifiers,
 * even when esbuild minification strips inline comments from emitted output).
 */
async function collectLazyInputPaths(
  metafile: Metafile | undefined,
  readInput: (input: string) => string | Promise<string>,
): Promise<Set<string>> {
  const lazy = new Set<string>();
  for (const [inp, meta] of Object.entries(metafile?.inputs ?? {})) {
    const dynImports = (meta?.imports ?? []).filter(item => item.kind === 'dynamic-import' && !item.external && item.path);
    if (!dynImports.length) continue;
    const text = await readInput(inp);
    if (!text || !text.includes('@chronolog-lazy')) continue;
    const lazySpecs = new Set<string>();
    for (const match of text.matchAll(LAZY_DYNAMIC_TARGET)) {
      if (match[1]) lazySpecs.add(match[1]);
    }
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
export function rewriteChunkRootAssetUrls(out: BuildFiles): { chunk: string; asset: string }[] {
  const rewritten: { chunk: string; asset: string }[] = [];
  for (const [path, bytes] of out) {
    if (!path.startsWith('chunks/') || !path.endsWith('.mjs')) continue;
    const text = decoder.decode(bytes);
    if (!text.includes('import.meta.url')) continue;
    let changed = false;
    const next = text.replace(
      /new URL\(\s*(['"])\.\/([^'"/][^'"]*)\1\s*,\s*import\.meta\.url\s*\)/gu,
      (full, q: string, rel: string) => {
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
export async function minifyHtmlStyles(
  html: string,
  esbuild: Partial<Pick<Esbuild, 'transform'>> | undefined,
): Promise<string> {
  if (!html || !esbuild?.transform || !/<style\b/iu.test(html)) return html;
  const parts: string[] = [];
  const re = /(<style\b([^>]*)>)([\s\S]*?)(<\/style>)/giu;
  let last = 0;
  for (const match of html.matchAll(re)) {
    const [full, open = '', attrs, css = '', close = ''] = match;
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
function sessionChunks(outputs: Map<string, OutputMeta>, entry: string, lazyTargets?: Set<string>): string[] {
  if (!outputs.has(entry)) return [];
  const closure = (start: string[], into: Set<string>): Set<string> => {
    for (const stack = [...start]; stack.length;) {
      const path = stack.pop()!;
      if (into.has(path) || !path.endsWith('.mjs')) continue;
      into.add(path);
      stack.push(...staticEdges(outputs, path, 'import-statement'));
    }
    return into;
  };
  const initial = closure([entry], new Set());
  const loaded = new Set(initial);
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
const LAZY_BUILTIN_WASM: Readonly<Record<string, RegExp>> = Object.freeze({ 'chronolog:sqlite': /(?:^|\/)sqlite-cas-[^/]*\.wasm$/u });
/** WASM loaded strictly on explicit user action (e.g. proof verification), never preloaded at boot. */
const ON_DEMAND_WASM = /(?:^|\/)(?:sequence-verifier|zk-seat)-[^/]*\.wasm$/u;

/**
 * The Worker's static module graph from `entry`: its modules, the WASM it compiles at start
 * (`wasm`), and the WASM of builtins it loads on demand (`builtins`, by builtin name). The host
 * preloads a builtin's WASM only for a page whose programs use it (server/src/log-builtins.ts).
 */
function staticGraph(outputs: Map<string, OutputMeta>, entry: string, eager: string[]) {
  const seen = new Set<string>();
  const wasm = new Set<string>();
  const builtins: Record<string, string> = {};
  for (const stack = [entry, ...eager]; stack.length;) {
    const path = stack.pop()!;
    if (seen.has(path) || !outputs.has(path)) continue;
    seen.add(path);
    for (const item of outputs.get(path)!.imports ?? []) {
      if (item.external) continue;
      if (item.kind === 'import-statement') stack.push(outPath(item.path));
      else if (item.kind === 'file-loader' && item.path.endsWith('.wasm')) {
        const file = outPath(item.path);
        const lazy = Object.keys(LAZY_BUILTIN_WASM).find(name => LAZY_BUILTIN_WASM[name]?.test(file));
        if (lazy) builtins[lazy] = file;
        else if (!ON_DEMAND_WASM.test(file)) wasm.add(file);
      }
    }
  }
  const modules = [...seen].filter(p => p.endsWith('.mjs'));
  return {
    modules: [entry, ...modules.filter(p => p !== entry).sort()],
    wasm: [...wasm].sort(),
    builtins: sortKeys(builtins) as Record<string, string>,
  };
}

const escapeHtml = (value: unknown): string => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const attr = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
function fillHtml(text: string, params: object, pageName: string): string {
  return text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_match, key: string) => {
    const value = key === 'pageName' ? pageName : (params as Record<string, unknown>)[key];
    if (value === undefined || value === null) return key === 'title' ? escapeHtml(pageName) : '';
    return escapeHtml(Array.isArray(value) ? value.join(', ') : value);
  });
}

/** The virtual-file-system plugin: resolve only through `lock`, load only `files`. */
function vfsPlugin(files: BuildFiles, lock: PageLock): Plugin {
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

const isReservedPubPath = (p: string): boolean => /^(?:_tendril|_publications)(?:\/|$)/u.test(p) || p.startsWith('~');

function entriesOf(params: Pick<PageParams, 'root' | 'entry' | 'workerEntry'>): { page: string; worker: string } {
  return {
    page: `${params.root}/${params.entry}`,
    worker: params.workerEntry ? `${params.root}/${params.workerEntry}` : `${params.root}/${GENERATED_WORKER}`,
  };
}

/**
 * Run the pinned build: `files` (virtual path -> bytes, the page source under `page/`), `lock`
 * and `params` -> `Map<published path, bytes>`.
 */
export async function runPageBuild(
  { files, lock, params }: { files: BuildFiles; lock?: PageLock | null; params: PageBuildParams },
  { esbuild }: { esbuild?: Esbuild },
): Promise<BuildFiles> {
  if (params?.protocol !== PAGE_BUILD_PROTOCOL) throw failure('page_build_protocol', `Unsupported page build ${params?.protocol}.`);
  const out: BuildFiles = new Map();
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
  return bundlePage(files, params, esbuild!, vfs => vfsPlugin(vfs, lock));
}

// Separate protocol. No changes to the v2 resolver or published v2 bytes.
export const RUNTIME_PAGE_PROTOCOL = 'tendriller-page-build/v3-sdk';

export async function runRuntimePageBuild({
  files,
  params,
  esbuild,
  plugin,
  imports,
}: {
  files: BuildFiles;
  params: PageBuildParams;
  esbuild: BundleBuilder;
  plugin: (vfs: BuildFiles) => Plugin;
  imports: Record<string, string>;
}): Promise<BuildFiles> {
  if (params.protocol !== RUNTIME_PAGE_PROTOCOL) throw failure('page_build_protocol', 'Expected a pinned SDK page build.');
  return bundlePage(files, params, esbuild, plugin, imports, params.html?.path);
}

async function bundlePage(
  files: BuildFiles,
  params: PageBuildParams,
  esbuild: BundleBuilder,
  plugin: (vfs: BuildFiles) => Plugin,
  imports?: Record<string, string>,
  htmlEntry = 'index.html',
): Promise<BuildFiles> {
  const out: BuildFiles = new Map();
  const vfs = new Map(files);
  if (!params.workerEntry) {
    const domainFile = vfs.has(`${params.root}/domain.ts`) ? 'domain.ts' : 'domain.mjs';
    const extFile = vfs.has(`${params.root}/worker-extensions.ts`)
      ? 'worker-extensions.ts'
      : vfs.has(`${params.root}/worker-extensions.mjs`) ? 'worker-extensions.mjs' : null;
    vfs.set(`${params.root}/${GENERATED_WORKER}`, encoder.encode(generatedWorkerSource(domainFile, extFile)));
  }
  // Where neither entry is flat, one build assigns one content-addressed URL to code that both the
  // page and its Worker need, so a visit downloads it once.
  const together = !imports && !params.compactPage && !params.compactWorker;
  // The pinned session SDK itself ships dozens of tiny ESM import()
  // boundaries. Lower only its bundled, synchronous module graph to lazy
  // initializers for the Worker (or combined sharedRuntime) build — never
  // for a split main-thread `page.mjs`, whose `@tendriller/core/*` helpers
  // keep `import('@chronolog/peer-session*')` dynamic specifically so the
  // main thread does not eagerly download the Worker engine! A build the page
  // shares with its Worker therefore lowers only inside the SDK.
  const lowers = together && !params.sharedRuntime
    ? /^node_modules\/(?:@chronolog\/peer-session|quickjs-emscripten).*\.m?js$/u
    : /^node_modules\/(?:@chronolog\/|quickjs-emscripten|@tendriller\/core\/).*\.m?js$/u;
  const workerVfs = params.runtimeGroups === 1 && !imports ? new Map(vfs) : vfs;
  if (params.runtimeGroups === 1 && !imports) {
    await Promise.all([...workerVfs].map(async ([path, bytes]) => {
      if (!lowers.test(path)) return;
      const lowered = await lowerEagerDynamicImports(new TextDecoder().decode(bytes), esbuild as Esbuild);
      if (lowered !== null) workerVfs.set(path, new TextEncoder().encode(lowered));
    }));
  }
  const entries = entriesOf(params);
  const options = { ...BUNDLER, absWorkingDir: '/', outdir: '/dist', splitting: !imports, plugins: [plugin(workerVfs)] };
  const pageOptions = { ...BUNDLER, absWorkingDir: '/', outdir: '/dist', splitting: !imports, plugins: [plugin(vfs)] };
  const collectTo = (target: BuildFiles, result: { outputFiles?: OutputFile[] }): void => {
    for (const file of result.outputFiles!) {
      const path = outPath(file.path);
      const prior = target.get(path);
      if (prior && Buffer.compare(prior, file.contents) !== 0) throw failure('page_build_collision', `${path} was built twice with different bytes.`);
      target.set(path, file.contents);
    }
  };
  const add = (result: { outputFiles?: OutputFile[] }): void => collectTo(out, result);
  const mergeMap = (source: BuildFiles): void => {
    for (const [path, bytes] of source) {
      const prior = out.get(path);
      if (prior && Buffer.compare(prior, bytes) !== 0) throw failure('page_build_collision', `${path} was built twice with different bytes.`);
      out.set(path, bytes);
    }
  };
  // Built apart, a Desktop fetched 2 MB of the session twice. A flat entry (`compactPage`,
  // `compactWorker`) shares nothing, and SDK externals require flat entries with their original base
  // URL. A sharedRuntime page keeps its chunks beside both entries, so that import.meta.url also
  // resolves copied assets.
  const chunkPrefix = params.sharedRuntime ? 'runtime-' : 'chunks/';
  const combined = together
    ? await esbuild.build({ ...options, chunkNames: `${chunkPrefix}[name]-[hash]`, entryPoints: { page: entries.page, worker: entries.worker } })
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
  // The Worker names the session's chunks in its first wave. A sharedRuntime page leaves them out
  const eager = params.sharedRuntime ? [] : sessionChunks(workerOutputs, 'worker.mjs', lazyTargets);
  const withEager = (files: BuildFiles): void => {
    if (eager.length) files.set('worker.mjs', encoder.encode(eager.map(path => `import"./${path}";`).join('') + decoder.decode(files.get('worker.mjs'))));
  };
  if (combined) {
    const combinedFiles: BuildFiles = new Map();
    collectTo(combinedFiles, combined);
    withEager(combinedFiles);
    await groupBundleChunks(combinedFiles, { entries: ['page.mjs', 'worker.mjs'], roots: [['page.mjs'], ['worker.mjs']], esbuild, chunkPrefix });
    mergeMap(combinedFiles);
  } else {
    const pageFiles: BuildFiles = new Map();
    const workerFiles: BuildFiles = new Map();
    collectTo(pageFiles, page);
    collectTo(workerFiles, worker);
    withEager(workerFiles);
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
    add(await esbuild.build({ ...options, splitting: false, entryPoints: { [module.replace(SOURCE_MODULE_EXT_RE, '')]: `${params.root}/${module}` } }));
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
    modules: workerModules, wasm: wasmGraph.wasm, builtins: params.sharedRuntime ? {} : wasmGraph.builtins,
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
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  const charset = /<meta\s+charset[^>]*>/i.exec(html);
  const at = charset && head && charset.index > head.index ? charset.index + charset[0].length : head ? head.index + head[0].length : 0;
  out.set('index.html', encoder.encode(html.slice(0, at) + hints + html.slice(at)));
  return new Map([...out].sort(([a], [b]) => a < b ? -1 : 1));
}

async function mapBounded<T, R>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      const item = items[i];
      if (item !== undefined) out[i] = await fn(item, i);
    }
  }));
  return out;
}

/**
 * Store output files as public CAS blobs and their chronolog-tree/v1: the release `treeRoot`,
 * computed exactly as every publisher names it (`@tendriller/core/publication`).
 */
export async function putOutputTree(cas: Cas, files: BuildFiles, partition: CasPartition = 'public'): Promise<string> {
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
 */
export function createPageBuildRunner({
  esbuild,
  readSource,
}: { esbuild?: Esbuild; readSource?: (sourceRef: string) => Promise<BuildFiles> } = {}) {
  return async (
    drv: { params: PageBuildParams },
    inputs: { source: string; deps?: string; lock?: string },
    cas: Cas,
    partition: 'public' | 'private',
  ): Promise<string> => {
    const { decodeTreeNode, parseCasRef, readBlobDag, readPublicSourceTree } = await kernel();
    const files: BuildFiles = new Map();
    const source = readSource
      ? await readSource(inputs.source)
      : new Map([...await readPublicSourceTree(cas, inputs.source)].map(([p, f]) => [p, f.bytes]));
    for (const [path, bytes] of source) files.set(`page/${path}`, bytes);
    let lock: PageLock | null = null;
    if (inputs.deps) {
      const node = await cas.get(parseCasRef(inputs.deps), partition === 'private' ? 'any' : partition);
      if (!node) throw failure('page_input_missing', `deps ${inputs.deps}`);
      for (const [path, ref] of Object.entries(decodeTreeNode(node.bytes).entries)) {
        const bytes = await readBlobDag(cas, parseCasRef(ref), 'any');
        if (!bytes) throw failure('page_input_missing', `${path} ${ref}`);
        files.set(path, bytes);
      }
    }
    if (inputs.lock) {
      lock = JSON.parse(decoder.decode((await readBlobDag(cas, parseCasRef(inputs.lock), 'any'))!)) as PageLock;
    }
    const built = await runPageBuild({ files, lock, params: drv.params }, { esbuild: esbuild ?? (await loadPageBuilder()).esbuild });
    return putOutputTree(cas, built, 'public');
  };
}

// ---------------------------------------------------------------------------------------------
// The publisher's side: record what the bundler reads (phase one, host file system).

const WASM_OS = /^@chronolog\/wasm-os(?:\/|$)/u;
const SHARED_BROWSER = /^@chronolog\/browser\/(?:viewer|domain)$/u;

/** Where a workspace without @chronolog/wasm-os has Chronolog OS: the kit's copy, in the workspace or the SEA runtime. */
function bundledWasmOsDirs(workspaceRoot: string, sharedDir: string | null | undefined): string[] {
  const dirs = [...(sharedDir ? [join(sharedDir, 'wasm-os')] : []), join(workspaceRoot, 'node_modules/@tendriller/kit/wasm-os')];
  try { dirs.push(join(dirname(createRequire(join(workspaceRoot, 'package.json')).resolve('@tendriller/kit/package.json')), 'wasm-os')); } catch { /* no kit installed */ }
  if (process.env.TENDRIL_SEA_RUNTIME_DIR) dirs.push(join(process.env.TENDRIL_SEA_RUNTIME_DIR, 'node_modules/@tendriller/kit/wasm-os'));
  return [...new Set(dirs)];
}

/**
 * `@chronolog/wasm-os[/<subpath>]` for a workspace that does not install the package: from the
 * Chronolog OS the kit ships (`@tendriller/kit/wasm-os`, with the package's own `package.json` and
 * exports; scripts/build.mjs), of the same release as the kit's templates.
 */
export async function bundledWasmOsModule(
  specifier: string,
  workspaceRoot: string,
  sharedDir: string | null | undefined = undefined,
): Promise<string | null> {
  const subpath = `.${specifier.slice('@chronolog/wasm-os'.length)}`;
  for (const dir of bundledWasmOsDirs(workspaceRoot, sharedDir)) {
    const manifest = await readFile(join(dir, 'package.json'), 'utf8').then(JSON.parse, () => null) as { name?: string; exports?: Record<string, string | { browser?: string; import?: string; default?: string }> } | null;
    if (manifest?.name !== '@chronolog/wasm-os') continue;
    const target = manifest.exports?.[subpath];
    const file = typeof target === 'string' ? target : target?.browser ?? target?.import ?? target?.default;
    if (typeof file === 'string' && file.startsWith('./') && existsSync(join(dir, file))) return join(dir, file);
  }
  return null;
}

/** Where a workspace without @chronolog/browser has the shared-browser view: the kit's copy. */
function bundledSharedBrowserDirs(workspaceRoot: string, sharedDir: string | null | undefined): string[] {
  const dirs = [...(sharedDir ? [join(sharedDir, 'chronolog-browser')] : []), join(workspaceRoot, 'node_modules/@tendriller/kit/chronolog-browser')];
  try { dirs.push(join(dirname(createRequire(join(workspaceRoot, 'package.json')).resolve('@tendriller/kit/package.json')), 'chronolog-browser')); } catch { /* no kit installed */ }
  if (process.env.TENDRIL_SEA_RUNTIME_DIR) dirs.push(join(process.env.TENDRIL_SEA_RUNTIME_DIR, 'node_modules/@tendriller/kit/chronolog-browser'));
  return [...new Set(dirs)];
}

/**
 * `@chronolog/browser/viewer` and `@chronolog/browser/domain` for a workspace that does not install
 * the package: from the copy the kit ships, of the same release as the kit's templates.
 */
export async function bundledSharedBrowserModule(
  specifier: string,
  workspaceRoot: string,
  sharedDir: string | null | undefined = undefined,
): Promise<string | null> {
  const subpath = `.${specifier.slice('@chronolog/browser'.length)}`;
  for (const dir of bundledSharedBrowserDirs(workspaceRoot, sharedDir)) {
    const manifest = await readFile(join(dir, 'package.json'), 'utf8').then(JSON.parse, () => null) as { name?: string; exports?: Record<string, string | { browser?: string; import?: string; default?: string }> } | null;
    if (manifest?.name !== '@chronolog/browser') continue;
    const target = manifest.exports?.[subpath];
    const file = typeof target === 'string' ? target : target?.browser ?? target?.import ?? target?.default;
    if (typeof file === 'string' && file.startsWith('./') && existsSync(join(dir, file))) return join(dir, file);
  }
  return null;
}

/**
 * Collect the virtual inputs of a bundle build of `rootDir` (the page folder, or an instance's
 * template folder) in `workspaceRoot`: `{ files, lock, root, pageSource }`.
 */
export async function collectPageBuild({
  esbuild,
  workspaceRoot,
  pageDir,
  rootDir = pageDir,
  entry,
  workerEntry,
  modules = [],
  copy = [],
  sharedDir,
  confined = false,
}: CollectInputs & { esbuild: Pick<Esbuild, 'build'>; modules?: string[]; copy?: string[]; confined?: boolean }): Promise<{
  files: BuildFiles;
  root: string;
  pageSource: boolean;
  lock: PageLock;
}> {
  const root = resolve(workspaceRoot);
  const source = resolve(rootDir ?? pageDir);
  const resolvedEntry = entry ?? resolveEntryFile(source, 'page') ?? 'page.mjs';
  const packageNames = new Map<string, string>();
  const toVirtual = (abs: string): string => {
    const fromSource = relative(source, abs);
    if (!fromSource.startsWith('..') && !isAbsolute(fromSource) && !fromSource.split(sep).includes('node_modules')) {
      return posix.join('page', fromSource.split(sep).join('/'));
    }
    const posixAbs = abs.split(sep).join('/');
    const npm = posixAbs.lastIndexOf('/node_modules/');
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
  const hostOf = new Map<string, string>();
  const resolved = new Map<string, Promise<ResolveResult>>();
  const resolveOnce = (build: PluginBuild, path: string, kind: ImportKind, resolveDir: string): Promise<ResolveResult> => {
    const key = `${resolveDir}\0${kind}\0${path}`;
    if (!resolved.has(key)) resolved.set(key, build.resolve(path, { kind, resolveDir, pluginData: { collect: true } }));
    return resolved.get(key)!;
  };
  /** Record the package (nearest package.json with a name) that holds `abs`. */
  const notePackage = async (abs: string): Promise<void> => {
    for (let dir = dirname(abs); dir !== dirname(dir); dir = dirname(dir)) {
      if (packageNames.has(dir)) return;
      const manifest = await readFile(join(dir, 'package.json'), 'utf8').then(JSON.parse, () => null) as { name?: unknown } | null;
      if (typeof manifest?.name === 'string') { packageNames.set(dir, manifest.name); return; }
    }
  };
  const vroot = toVirtual(source);
  const files: BuildFiles = new Map();
  const resolutions: Record<string, string | null> = {};
  const kitCandidates = (spec: string): string[] => {
    if (!sharedDir) return [];
    if (spec === '@tendriller/kit') {
      return [join(sharedDir, 'index.ts'), join(sharedDir, 'index.mjs')];
    }
    const sub = spec.slice('@tendriller/kit/'.length);
    return [
      join(sharedDir, sub),
      join(sharedDir, `${sub}.ts`),
      join(sharedDir, `${sub}.mjs`),
      join(sharedDir, sub, 'index.ts'),
      join(sharedDir, sub, 'index.mjs'),
      ...(sub === 'starter-bar' ? [join(sharedDir, 'ui/public-starter-bar.ts'), join(sharedDir, 'ui/public-starter-bar.mjs')] : []),
    ];
  };
  const generated = posix.join(vroot, GENERATED_WORKER);
  hostOf.set(generated, join(source, GENERATED_WORKER));
  const plugin: Plugin = {
    name: 'tendriller-page-collect',
    setup(build) {
      build.onResolve({ filter: /.*/ }, async args => {
        if ((args.pluginData as { collect?: boolean } | undefined)?.collect) return undefined;
        if (args.kind === 'entry-point') {
          if (args.path !== generated) hostOf.set(args.path, join(source, posix.relative(vroot, args.path)));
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
        let abs: string | null = null;
        if (/^@tendriller\/kit(?:\/|$)/u.test(args.path)) {
          abs = kitCandidates(args.path).find(candidate => existsSync(candidate)) ?? null;
          if (!abs) return { errors: [{ text: `Cannot resolve ${args.path} in ${sharedDir}` }] };
        } else {
          const found = await resolveOnce(build, args.path, args.kind, dirname(hostOf.get(args.importer)!));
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
        const bytes = args.path === generated
          ? encoder.encode(generatedWorkerSource(resolveEntryFile(source, 'domain') ?? 'domain.mjs', resolveEntryFile(source, 'worker-extensions')))
          : new Uint8Array(await readFile(hostOf.get(args.path)!));
        if (args.path !== generated) files.set(args.path, bytes);
        reportProgress({ step: 'build:collect', modules: files.size, resolved: resolved.size });
        return { contents: bytes, loader: loaderOf(args.path) };
      });
    },
  };
  // Resolution only: no minification or metafile, which the output build alone needs.
  // No tsconfig.json either: esbuild reads the nearest one to each importer and applies its `paths` to
  // JavaScript importers too.
  const seaNodeModules = process.env.TENDRIL_SEA_RUNTIME_DIR ? [join(process.env.TENDRIL_SEA_RUNTIME_DIR, 'node_modules')] : [];
  const options = { ...BUNDLER, minify: false, metafile: false, absWorkingDir: '/', outdir: '/dist', splitting: true, plugins: [plugin], nodePaths: [join(root, 'node_modules'), ...seaNodeModules], tsconfigRaw: '{}' };
  const entries = entriesOf({ root: vroot, entry: resolvedEntry, workerEntry });
  // The page and its Worker in one pass: they share most of their graph (the session SDK)
  await esbuild.build({ ...options, entryPoints: { page: entries.page, worker: entries.worker } });
  for (const module of modules) await esbuild.build({ ...options, splitting: false, entryPoints: { [module.replace(SOURCE_MODULE_EXT_RE, '')]: posix.join(vroot, module) } });
  for (const file of ['index.html', ...copy]) files.set(posix.join(vroot, file), new Uint8Array(await readFile(join(source, file))));
  const sorted = Object.fromEntries(Object.entries(resolutions).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  return { files, root: vroot, pageSource: source === resolve(pageDir), lock: { format: PAGE_LOCK_FORMAT, resolutions: sorted } };
}

let natives: Map<string, Promise<Esbuild | null>> | undefined;
const nativeBuilders = new WeakSet<object>();
/** Which builder runs: the workspace's native esbuild (`native-esbuild`, seconds) or the pinned wasm (`esbuild-wasm`, minutes on a large page). */
export async function pageBuilderEngine(workspaceRoot: string): Promise<'native-esbuild' | 'esbuild-wasm'> {
  return nativeBuilders.has(await localEsbuild(resolve(workspaceRoot))) ? 'native-esbuild' : 'esbuild-wasm';
}

/**
 * The workspace's native esbuild when it is the pinned version, else the pinned esbuild-wasm:
 * it collects inputs (resolution only) and runs `fast` builds. The wasm loads only when needed.
 */
async function localEsbuild(workspaceRoot: string): Promise<Esbuild> {
  natives ??= new Map();
  if (!natives.has(workspaceRoot)) {
    natives.set(workspaceRoot, (async () => {
      try {
        const [{ createRequire: cr }, { pathToFileURL }, { ESBUILD_WASM_VERSION }] = await Promise.all([import('node:module'), import('node:url'), import('@chronolog/pack')]);
        const native = await import(pathToFileURL(cr(join(workspaceRoot, 'package.json')).resolve('esbuild')).href) as Esbuild & { version?: string };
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
export async function preparePageBuild({
  pageFiles,
  mode,
  collect: from,
  params,
}: {
  pageFiles: BuildFiles;
  mode?: string;
  collect?: CollectInputs;
  params: PageParams;
}): Promise<PreparedPageBuild> {
  const files: BuildFiles = new Map([...pageFiles].map(([path, bytes]) => [`page/${path}`, bytes]));
  const deps: BuildFiles = new Map();
  const full: PageBuildParams = { protocol: PAGE_BUILD_PROTOCOL, mode, ...params };
  if (mode !== 'bundle') return { files, deps, lock: null, params: full };
  const collect = from!;
  const collected = await collectPageBuild({
    esbuild: await localEsbuild(resolve(collect.workspaceRoot)),
    ...collect,
    modules: params.modules ?? [],
    copy: params.copy ?? [],
  });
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

/**
 * Run a prepared build: `engine: 'pinned'` (the derivation's esbuild-wasm: what publishing and
 * verifiers run) or `'fast'` (the workspace's native esbuild when it is the pinned version, else
 * the pinned one). Both compile the same esbuild source deterministically, so their output is
 * byte-identical (page-derivation.test checks this); `tendril page build` uses `fast`.
 */
export async function runPreparedBuild(
  prepared: Pick<PreparedPageBuild, 'files' | 'lock' | 'params'>,
  { engine = 'pinned', workspaceRoot }: { engine?: string; workspaceRoot?: string } = {},
): Promise<BuildFiles> {
  const esbuild = engine === 'fast' && workspaceRoot ? await localEsbuild(resolve(workspaceRoot)) : (await loadPageBuilder()).esbuild;
  return runPageBuild(prepared, { esbuild });
}

/** Store a prepared build's builder descriptor, `deps` tree and `lock` in `cas`: the derivation's `fn` and inputs. */
export async function recordPageBuild(cas: Cas, prepared: PreparedPageBuild) {
  const { encodeTreeNode, putBlobDag } = await kernel();
  const { descriptor, ref: fn } = await loadPageBuilder();
  await cas.put(descriptor, [], 'public');
  if (prepared.params.mode !== 'bundle') return { fn, inputs: {} };
  const deps: Record<string, string> = {};
  const depPairs = await mapBounded([...prepared.deps], 16, async ([path, bytes]) =>
    [path, casRef((await putBlobDag(cas, bytes, 'public')).hash)] as const);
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
export async function pinnedPageBuild({
  cas,
  commitFiles,
  mode,
  collect,
  params,
}: {
  cas: Cas;
  commitFiles: BuildFiles;
  mode?: string;
  collect?: CollectInputs;
  params: PageParams;
}) {
  const prepared = await preparePageBuild({ pageFiles: commitFiles, mode, collect, params });
  const [{ fn, inputs }, built] = await Promise.all([recordPageBuild(cas, prepared), runPreparedBuild(prepared)]);
  return { fn, params: prepared.params, inputs, files: built, treeRoot: await putOutputTree(cas, built) };
}

/**
 * Build a page folder into `output` (`tendril page build`). `pageFiles` defaults to the folder's
 * files a commit would hold, so the result is byte-identical to `source publish` of that commit.
 * Fails closed: on any error no `output` remains.
 */
export async function buildPageDirectory({
  workspaceRoot,
  pageDir,
  rootDir = pageDir,
  output,
  mode = 'bundle',
  params,
  pageFiles,
  sharedDir,
  confined,
  label = 'Page',
  engine = 'fast',
}: {
  workspaceRoot: string;
  pageDir: string;
  rootDir?: string;
  output: string;
  mode?: string;
  params: PageParams;
  pageFiles?: BuildFiles;
  sharedDir?: string | null;
  confined?: boolean;
  label?: string;
  engine?: string;
}) {
  try {
    const built = await buildPageFiles({ workspaceRoot, pageDir, rootDir, mode, params, pageFiles, sharedDir, confined, engine });
    await writePageOutput(output, built.files);
    return { output, ...built };
  } catch (thrown) {
    const cause = thrown as Error & { code?: string };
    const { rm } = await import('node:fs/promises');
    await rm(output, { recursive: true, force: true });
    throw Object.assign(new Error(`${label} build failed; no publishable dist/ remains. ${cause.message}`, { cause }), { code: cause.code ?? 'page_build_failed' });
  }
}

export async function buildPageFiles({
  workspaceRoot,
  pageDir,
  rootDir = pageDir,
  mode = 'bundle',
  params,
  pageFiles,
  sharedDir,
  confined,
  engine = 'fast',
}: {
  workspaceRoot: string;
  pageDir: string;
  rootDir?: string;
  mode?: string;
  params: PageParams;
  pageFiles?: BuildFiles;
  sharedDir?: string | null;
  engine?: string;
  entry?: string;
  workerEntry?: string | null;
  confined?: boolean;
}) {
  if (!pageFiles) {
    const { collectDirectorySourceFiles } = await import('./source-git.ts');
    const { files, fileModes } = await collectDirectorySourceFiles(pageDir);
    pageFiles = new Map(Object.entries(files).filter(([path]) => fileModes[path] !== '120000'));
  }
  const entry = params.entry ?? resolveEntryFile(rootDir, 'page') ?? 'page.mjs';
  const prepared = await preparePageBuild({
    pageFiles,
    mode,
    params,
    collect: { workspaceRoot, pageDir, rootDir, entry, workerEntry: params.workerEntry ?? null, sharedDir, confined },
  });
  const files = await runPreparedBuild(prepared, { engine, workspaceRoot });
  return { files, params: prepared.params, engine: engine === 'fast' ? await pageBuilderEngine(workspaceRoot) : 'esbuild-wasm' };
}
