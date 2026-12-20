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
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { reportProgress } from './progress.mjs';
import { isCompilerImport, NO_COMPILER_SOURCE, noContinuationCompiler } from './no-compiler.mjs';

// Chronolog loads lazily, like every CLI library: the tools archive runs without it installed.
let chronolog;
const kernel = () => chronolog ??= Promise.all([import('@chronolog/peer-session/kernel'), import('@tendriller/core/source')])
  .then(([k, source]) => ({ ...k, readPublicSourceTree: source.readPublicSourceTree }));

export const PAGE_BUILD_PROTOCOL = 'tendriller-page-build/v5';
export const PAGE_LOCK_FORMAT = 'tendriller-page-lock/v1';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const failure = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const casRef = hash => `cas:sha256-${hash}`;
const sortKeys = value => Array.isArray(value) ? value.map(sortKeys)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, sortKeys(value[k])])) : value;
const sortedJson = value => Array.isArray(value) ? `[${value.map(sortedJson).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${sortedJson(value[k])}`).join(',')}}`
    : JSON.stringify(value);

// The host and the browser consume the same publication-relative boot graph.
// Keep key order stable for pinned builds. Lazy imports stay out of both lists.
export function pageBootHints(modules, { wasm = [], builtins = {}, modules: workerModules = ['worker.mjs'] } = {}) {
  return {
    format: 'tendriller-boot/v1', document: 'index.html', configuration: 'configuration.json', modules,
    worker: 'worker.mjs', wasm, builtins, workerModules,
  };
}

export const BOOT_HINTS_FILE = 'tendriller-boot.json';
/** The bundler options of every page build (part of the protocol, never read from the host). */
const BUNDLER = Object.freeze({
  bundle: true, minify: true, format: 'esm', platform: 'browser', target: 'es2022',
  outExtension: { '.js': '.mjs' }, chunkNames: 'chunks/[name]-[hash]', assetNames: 'assets/[name]-[hash]',
  sourcemap: false, legalComments: 'none', charset: 'utf8', metafile: true, write: false, logLevel: 'silent',
});
const LOADERS = Object.freeze({ '.mjs': 'js', '.js': 'js', '.cjs': 'js', '.jsx': 'jsx', '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx', '.json': 'json', '.css': 'css', '.wasm': 'file', '.txt': 'text' });
const loaderOf = path => {
  const loader = LOADERS[posix.extname(path)];
  if (!loader) throw failure('page_build_loader_unknown', `The pinned page build has no loader for ${path}.`);
  return loader;
};
const GENERATED_WORKER = 'tendriller-generated-worker.mjs';
// A declarative page's Worker: its domain's definition and, when it exports them, its verified
// observations (exports and outbox), as a page with its own worker.mjs passes them
const generatedWorkerSource = `import { servePageWorker } from '@tendriller/kit/helpers/page-worker';\nimport * as domain from './domain.mjs';\nservePageWorker({ definition: domain.definition, observations: domain.observations ?? null });\n`;

let builder;
/** `{ esbuild, descriptor, ref }`: @chronolog/pack's pinned esbuild-wasm (each file hash-checked) under this protocol. */
export function loadPageBuilder() {
  builder ??= (async () => {
    const pack = await import('@chronolog/pack');
    let esbuild;
    try { esbuild = await pack.loadPinnedEsbuild(); }
    catch (cause) { throw failure('page_builder_unavailable', `The pinned esbuild-wasm ${pack.ESBUILD_WASM_VERSION} is not installed (${cause.message}).`, { cause }); }
    const bytes = encoder.encode(sortedJson({ format: 'chronolog-builder/v1', tool: 'tendriller-page-build', protocol: PAGE_BUILD_PROTOCOL, esbuild: JSON.parse(decoder.decode(pack.ESBUILD_BUILDER_DESCRIPTOR)) }));
    return { esbuild, descriptor: bytes, ref: casRef((await kernel()).computeCasHash(bytes, [])) };
  })().catch(error => { builder = undefined; throw error; });
  return builder;
}

// ---------------------------------------------------------------------------------------------
// The build itself: virtual inputs -> output files. Shared by the publisher and every verifier.

const outPath = p => posix.relative('dist', posix.normalize(p.replace(/^\/+/u, '')));
function outputsOf(metafile) {
  return new Map(Object.entries(metafile?.outputs ?? {}).map(([path, value]) => [outPath(path), value]));
}
const SESSION_PACKAGES = /(?:^|[/:])node_modules\/(?:@chronolog\/|@jitl\/quickjs-|quickjs-emscripten)/u;
const staticEdges = (outputs, path, kind) => (outputs.get(path)?.imports ?? [])
  .filter(item => !item.external && item.kind === kind).map(item => outPath(item.path)).filter(target => outputs.has(target));

/** `entry` and the modules it statically imports directly (what the document preloads). */
function firstLevelImports(outputs, entry) {
  if (!outputs.has(entry)) return [];
  return [entry, ...new Set(staticEdges(outputs, entry, 'import-statement').filter(p => p.endsWith('.mjs') && (outputs.get(p)?.bytes ?? 1) > 0))];
}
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
async function lowerEagerDynamicImports(source, esbuild) {
  if (!source.includes('import(')) return null;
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
export function rewriteChunkRootAssetUrls(out) {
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
export async function minifyHtmlStyles(html, esbuild) {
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
function sessionChunks(outputs, entry, lazyTargets) {
  if (!outputs.has(entry)) return [];
  const closure = (start, into) => {
    for (const stack = [...start]; stack.length;) {
      const path = stack.pop();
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
const LAZY_BUILTIN_WASM = Object.freeze({ 'chronolog:sqlite': /(?:^|\/)sqlite-cas-[^/]*\.wasm$/u });
/** WASM loaded strictly on explicit user action (e.g. proof verification), never preloaded at boot. */
const ON_DEMAND_WASM = /(?:^|\/)sequence-verifier-[^/]*\.wasm$/u;

/**
 * The Worker's static module graph from `entry`: its modules, the WASM it compiles at start
 * (`wasm`), and the WASM of builtins it loads on demand (`builtins`, by builtin name). The host
 * preloads a builtin's WASM only for a page whose programs use it (server/src/log-builtins.ts).
 */
function staticGraph(outputs, entry, eager) {
  const seen = new Set(), wasm = new Set(), builtins = {};
  for (const stack = [entry, ...eager]; stack.length;) {
    const path = stack.pop();
    if (seen.has(path) || !outputs.has(path)) continue;
    seen.add(path);
    for (const item of outputs.get(path).imports ?? []) {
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
  return { modules: [entry, ...modules.filter(p => p !== entry).sort()], wasm: [...wasm].sort(), builtins: sortKeys(builtins) };
}

const escapeHtml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const attr = value => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
function fillHtml(text, params, pageName) {
  return text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (match, key) => {
    const value = key === 'pageName' ? pageName : params[key];
    if (value === undefined || value === null) return key === 'title' ? escapeHtml(pageName) : '';
    return escapeHtml(Array.isArray(value) ? value.join(', ') : value);
  });
}

/** The virtual-file-system plugin: resolve only through `lock`, load only `files`. */
function vfsPlugin(files, lock) {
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

const isReservedPubPath = p => /^(?:_tendril|_publications)(?:\/|$)/u.test(p) || p.startsWith('~');

function entriesOf(params) {
  return {
    page: `${params.root}/${params.entry}`,
    worker: params.workerEntry ? `${params.root}/${params.workerEntry}` : `${params.root}/${GENERATED_WORKER}`,
  };
}

/**
 * Run the pinned build: `files` (virtual path -> bytes, the page source under `page/`), `lock`
 * and `params` -> `Map<published path, bytes>`.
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
  return bundlePage(files, params, esbuild, vfs => vfsPlugin(vfs, lock));
}

// Separate protocol. No changes to the v2 resolver or published v2 bytes.
export const RUNTIME_PAGE_PROTOCOL = 'tendriller-page-build/v3-sdk';
export async function runRuntimePageBuild({ files, params, esbuild, plugin, imports }) {
  if (params.protocol !== RUNTIME_PAGE_PROTOCOL) throw failure('page_build_protocol', 'Expected a pinned SDK page build.');
  return bundlePage(files, params, esbuild, plugin, imports, params.html?.path);
}

async function bundlePage(files, params, esbuild, plugin, imports, htmlEntry = 'index.html') {
  const out = new Map();
  const vfs = new Map(files);
  if (!params.workerEntry) vfs.set(`${params.root}/${GENERATED_WORKER}`, encoder.encode(generatedWorkerSource));
  // The pinned session SDK itself ships dozens of tiny ESM import()
  // boundaries. Lower only its bundled, synchronous module graph to lazy
  // initializers for the Worker (or combined sharedRuntime) build — never
  // for a split main-thread `page.mjs`, whose `@tendriller/core/*` helpers
  // keep `import('@chronolog/peer-session*')` dynamic specifically so the
  // main thread does not eagerly download the Worker engine!
  const workerVfs = params.runtimeGroups === 1 && !imports ? new Map(vfs) : vfs;
  if (params.runtimeGroups === 1 && !imports) {
    await Promise.all([...workerVfs].map(async ([path, bytes]) => {
      if (!/^node_modules\/(?:@chronolog\/|@jitl\/|quickjs-emscripten|@tendriller\/core\/).*\.mjs$/u.test(path)) return;
      const lowered = await lowerEagerDynamicImports(new TextDecoder().decode(bytes), esbuild);
      if (lowered !== null) workerVfs.set(path, new TextEncoder().encode(lowered));
    }));
  }
  const entries = entriesOf(params);
  const options = { ...BUNDLER, absWorkingDir: '/', outdir: '/dist', splitting: !imports, plugins: [plugin(workerVfs)] };
  const pageOptions = { ...BUNDLER, absWorkingDir: '/', outdir: '/dist', splitting: !imports, plugins: [plugin(vfs)] };
  const add = result => {
    for (const file of result.outputFiles) {
      const path = outPath(file.path);
      const prior = out.get(path);
      if (prior && Buffer.compare(prior, file.contents) !== 0) throw failure('page_build_collision', `${path} was built twice with different bytes.`);
      out.set(path, file.contents);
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
  add(page); if (!combined) add(worker);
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
  const pageOutputs = outputsOf(page.metafile), workerOutputs = outputsOf(worker.metafile);
  const lazyTargets = await collectLazyInputPaths(worker.metafile, inp => {
    const clean = inp.replace(/^[^:]+:/u, '').replace(/^\/+/u, '');
    const bytes = vfs.get(clean) ?? vfs.get(`/${clean}`);
    return bytes ? decoder.decode(bytes) : '';
  });
  const eager = combined ? [] : sessionChunks(workerOutputs, 'worker.mjs', lazyTargets);
  if (eager.length) out.set('worker.mjs', encoder.encode(eager.map(path => `import"./${path}";`).join('') + decoder.decode(out.get('worker.mjs'))));
  const modules = firstLevelImports(pageOutputs, 'page.mjs');
  const graph = staticGraph(workerOutputs, 'worker.mjs', eager);
  out.set(BOOT_HINTS_FILE, encoder.encode(JSON.stringify(pageBootHints(modules, {
    ...graph, builtins: combined ? {} : graph.builtins,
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
  const hints = map + ['<link rel="preload" href="./configuration.json" as="fetch" crossorigin>', ...modules.map(p => `<link rel="modulepreload" href="./${attr(p)}">`)].join('');
  const head = /<head(?:\s[^>]*)?>/i.exec(html), charset = /<meta\s+charset[^>]*>/i.exec(html);
  const at = charset && head && charset.index > head.index ? charset.index + charset[0].length : head ? head.index + head[0].length : 0;
  out.set('index.html', encoder.encode(html.slice(0, at) + hints + html.slice(at)));
  return new Map([...out].sort(([a], [b]) => a < b ? -1 : 1));
}

async function mapBounded(items, concurrency, fn) {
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
export async function putOutputTree(cas, files, partition = 'public') {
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
export function createPageBuildRunner({ esbuild, readSource } = {}) {
  return async (drv, inputs, cas, partition) => {
    const { decodeTreeNode, parseCasRef, readBlobDag, readPublicSourceTree } = await kernel();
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
    if (inputs.lock) lock = JSON.parse(decoder.decode(await readBlobDag(cas, parseCasRef(inputs.lock), 'any')));
    const built = await runPageBuild({ files, lock, params: drv.params }, { esbuild: esbuild ?? (await loadPageBuilder()).esbuild });
    return putOutputTree(cas, built, 'public');
  };
}

// ---------------------------------------------------------------------------------------------
// The publisher's side: record what the bundler reads (phase one, host file system).

const WASM_OS = /^@chronolog\/wasm-os(?:\/|$)/u;

/** Where a workspace without @chronolog/wasm-os has Chronolog OS: the kit's copy, in the workspace or the SEA runtime. */
function bundledWasmOsDirs(workspaceRoot, sharedDir) {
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
export async function bundledWasmOsModule(specifier, workspaceRoot, sharedDir) {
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

/**
 * Collect the virtual inputs of a bundle build of `rootDir` (the page folder, or an instance's
 * template folder) in `workspaceRoot`: `{ files, lock, root, pageSource }`. The page's source
 * (`rootDir`, wherever it is: the page folder, a workspace or repository template, the kit's
 * built-in copy) mounts at `page/`, so a template builds to the same bytes under the same names
 * whether a page copies it (`setup.mjs`, `page eject`) or follows it as an instance (`page new
 * --template`): esbuild's chunk names hash the virtual paths. Other workspace files map to their
 * workspace path (an instance's own folder among them), npm files to `node_modules/…`.
 * `pageSource`: the `page/` files are the page folder's own (committed), not a template's.
 */
export async function collectPageBuild({ esbuild, workspaceRoot, pageDir, rootDir, entry = 'page.mjs', workerEntry, modules = [], copy = [], sharedDir }) {
  const root = resolve(workspaceRoot), source = resolve(rootDir ?? pageDir);
  const toVirtual = abs => {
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
  const hostOf = new Map(), packageNames = new Map();
  // esbuild's resolver answers a specifier by the importing directory and import kind alone, so
  // each is resolved once for the whole collection. Resolution is most of a collection's time
  // under esbuild-wasm, which reaches the file system through Go-to-Node calls (minutes for a page
  // whose Worker and page share the session SDK); the lock records the same targets either way.
  const resolved = new Map();
  const resolveOnce = (build, path, kind, resolveDir) => {
    const key = `${resolveDir}\0${kind}\0${path}`;
    if (!resolved.has(key)) resolved.set(key, build.resolve(path, { kind, resolveDir, pluginData: { collect: true } }));
    return resolved.get(key);
  };
  /** Record the package (nearest package.json with a name) that holds `abs`. */
  const notePackage = async abs => {
    for (let dir = dirname(abs); dir !== dirname(dir); dir = dirname(dir)) {
      if (packageNames.has(dir)) return;
      const manifest = await readFile(join(dir, 'package.json'), 'utf8').then(JSON.parse, () => null);
      if (typeof manifest?.name === 'string') { packageNames.set(dir, manifest.name); return; }
    }
  };
  const vroot = toVirtual(resolve(rootDir));
  const files = new Map(), resolutions = {};
  const kitCandidates = spec => {
    if (!sharedDir) return [];
    const sub = spec === '@tendriller/kit' ? 'index.mjs' : spec.slice('@tendriller/kit/'.length);
    return [join(sharedDir, sub), join(sharedDir, `${sub}.mjs`), join(sharedDir, sub, 'index.mjs'), ...(sub === 'starter-bar' ? [join(sharedDir, 'ui/public-starter-bar.mjs')] : [])];
  };
  const generated = posix.join(vroot, GENERATED_WORKER);
  hostOf.set(generated, join(resolve(rootDir), GENERATED_WORKER));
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
          const found = await resolveOnce(build, args.path, args.kind, dirname(hostOf.get(args.importer)));
          if (found.errors.length) {
            // A workspace without @chronolog/wasm-os takes it from the kit's copy
            abs = WASM_OS.test(args.path) ? await bundledWasmOsModule(args.path, root, sharedDir) : null;
            if (!abs) return { errors: found.errors };
          } else if (found.external) { resolutions[key] = null; return { path: args.path, external: true }; }
          else abs = found.path;
        }
        // Only linked packages outside both the workspace and node_modules need a
        // package.json walk. Ordinary SDK imports already have a canonical virtual path.
        const rel = relative(root, abs);
        if ((rel.startsWith('..') || isAbsolute(rel)) && !abs.split(sep).includes('node_modules')) await notePackage(abs);
        const target = toVirtual(abs);
        hostOf.set(target, abs);
        resolutions[key] = target;
        return { path: target, namespace: 'vfs' };
      });
      build.onLoad({ filter: /.*/, namespace: 'vfs' }, async args => {
        const bytes = args.path === generated ? encoder.encode(generatedWorkerSource) : new Uint8Array(await readFile(hostOf.get(args.path)));
        if (args.path !== generated) files.set(args.path, bytes);
        reportProgress({ step: 'build:collect', modules: files.size, resolved: resolved.size });
        return { contents: bytes, loader: loaderOf(args.path) };
      });
    },
  };
  // Resolution only: no minification or metafile, which the output build alone needs.
  const seaNodeModules = process.env.TENDRIL_SEA_RUNTIME_DIR ? [join(process.env.TENDRIL_SEA_RUNTIME_DIR, 'node_modules')] : [];
  const options = { ...BUNDLER, minify: false, metafile: false, absWorkingDir: '/', outdir: '/dist', splitting: true, plugins: [plugin], nodePaths: [join(root, 'node_modules'), ...seaNodeModules] };
  const entries = entriesOf({ root: vroot, entry, workerEntry });
  // The page and its Worker in one pass: they share most of their graph (the session SDK)
  await esbuild.build({ ...options, entryPoints: { page: entries.page, worker: entries.worker } });
  for (const module of modules) await esbuild.build({ ...options, splitting: false, entryPoints: { [module.replace(/\.(?:m?js)$/u, '')]: posix.join(vroot, module) } });
  for (const file of ['index.html', ...copy]) files.set(posix.join(vroot, file), new Uint8Array(await readFile(join(resolve(rootDir), file))));
  const sorted = Object.fromEntries(Object.entries(resolutions).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  return { files, root: vroot, pageSource: source === resolve(pageDir), lock: { format: PAGE_LOCK_FORMAT, resolutions: sorted } };
}

/** A keyed page link's `/s/<key>/` segment: the link is the owner's or a guest's, never public. */
const KEYED_PAGE_LINK = /\/s\/[A-Za-z0-9_-]{8,}(?:\/|$)/u;

/**
 * Refuse a public artifact that names a keyed page link (`/s/<key>/`) or the page's own link key:
 * the published release is readable by anyone the page serves, so only the page's bare address
 * may appear. `secrets` are further strings (the page key) that may never appear anywhere.
 */
export function assertNoOwnerLinks(value, { secrets = [], where = 'configuration.json' } = {}) {
  const keys = secrets.filter(secret => typeof secret === 'string' && secret.length >= 8);
  const visit = (item, path) => {
    if (typeof item === 'string') {
      if (KEYED_PAGE_LINK.test(item) || keys.some(key => item.includes(key))) {
        throw failure('public_owner_link', `${where} ${path || 'value'} names a keyed page link; a public artifact may name only the page's bare address.`);
      }
    } else if (Array.isArray(item)) item.forEach((entry, index) => visit(entry, `${path}[${index}]`));
    else if (item && typeof item === 'object') for (const [name, entry] of Object.entries(item)) { visit(name, path); visit(entry, path ? `${path}.${name}` : name); }
  };
  visit(value, '');
  return value;
}

/** The page's public address: its origin, without the `/s/<key>/` link the agent holds. */
function barePageAddress(pageUrl) {
  return typeof pageUrl === 'string' && pageUrl ? `${new URL(pageUrl).origin}/` : pageUrl;
}

/** The page link key in `pageUrl`, if it is a keyed link. */
function pageLinkKey(pageUrl) {
  try { return /^\/s\/([A-Za-z0-9_-]+)\//u.exec(new URL(pageUrl).pathname)?.[1] ?? null; } catch { return null; }
}

/**
 * The page's public `configuration.json`: its identity (the bare address, never the agent's keyed
 * link), passkey offer, template and params (after `prepared.json` proves this agent prepared this
 * exact page). Refuses a configuration that names a keyed page link.
 */
export async function pageConfiguration(context, { configuration = {}, template, params = {} } = {}) {
  const prepared = await context.readPrivate('prepared.json');
  if (prepared.applicationId !== context.page.applicationId || prepared.publisherKey !== context.signer.publicKey) {
    throw failure('page_not_prepared', 'Resume preparation for this exact workspace page first.');
  }
  const passkey = (await context.readPrivate('passkey.json', true).catch(() => null))?.scope;
  return assertNoOwnerLinks({
    applicationId: context.page.applicationId,
    page_url: barePageAddress(context.page.pageUrl),
    serviceOrigin: context.service,
    pageId: context.page.id,
    ...(['page', 'off'].includes(passkey) ? { passkey } : {}),
    ...configuration,
    ...(template ? { template: { name: template.name, version: template.version } } : {}),
    ...(Object.keys(params).length ? { params } : {}),
  }, { secrets: [pageLinkKey(context.page.pageUrl)] });
}

let natives;
const nativeBuilders = new WeakSet();
/** Which builder runs: the workspace's native esbuild (`native-esbuild`, seconds) or the pinned wasm (`esbuild-wasm`, minutes on a large page). */
export async function pageBuilderEngine(workspaceRoot) {
  return nativeBuilders.has(await localEsbuild(resolve(workspaceRoot))) ? 'native-esbuild' : 'esbuild-wasm';
}
/**
 * The workspace's native esbuild when it is the pinned version, else the pinned esbuild-wasm:
 * it collects inputs (resolution only) and runs `fast` builds. The wasm loads only when needed.
 */
async function localEsbuild(workspaceRoot) {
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
export async function preparePageBuild({ pageFiles, mode, collect, params }) {
  const files = new Map([...pageFiles].map(([path, bytes]) => [`page/${path}`, bytes]));
  const deps = new Map();
  const full = { protocol: PAGE_BUILD_PROTOCOL, mode, ...params };
  if (mode !== 'bundle') return { files, deps, lock: null, params: full };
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
 */
export async function runPreparedBuild(prepared, { engine = 'pinned', workspaceRoot } = {}) {
  const esbuild = engine === 'fast' && workspaceRoot ? await localEsbuild(resolve(workspaceRoot)) : (await loadPageBuilder()).esbuild;
  return runPageBuild(prepared, { esbuild });
}

/** Store a prepared build's builder descriptor, `deps` tree and `lock` in `cas`: the derivation's `fn` and inputs. */
export async function recordPageBuild(cas, prepared) {
  const { encodeTreeNode, putBlobDag } = await kernel();
  const { descriptor, ref: fn } = await loadPageBuilder();
  await cas.put(descriptor, [], 'public');
  if (prepared.params.mode !== 'bundle') return { fn, inputs: {} };
  const deps = {};
  const depPairs = await mapBounded([...prepared.deps], 16, async ([path, bytes]) => [path, casRef((await putBlobDag(cas, bytes, 'public')).hash)]);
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
export async function pinnedPageBuild({ cas, commitFiles, mode, collect, params }) {
  const prepared = await preparePageBuild({ pageFiles: commitFiles, mode, collect, params });
  const [{ fn, inputs }, built] = await Promise.all([recordPageBuild(cas, prepared), runPreparedBuild(prepared)]);
  return { fn, params: prepared.params, inputs, files: built, treeRoot: await putOutputTree(cas, built) };
}

// Diagnostic only. Do not write measurements into a reproducible publication.
// Count each local path once, even if the document and Worker both import it.
export function pageStartupReport(files) {
  const hints = files.get(BOOT_HINTS_FILE);
  if (!hints) return files.has('worker.mjs') ? { warnings:['No boot hints. Check worker startup in a cold browser.'] } : undefined;
  let boot;
  try { boot = JSON.parse(decoder.decode(hints)); } catch {}
  if (boot?.format !== 'tendriller-boot/v1') return { warnings:['Invalid boot hints. The runtime cannot start the worker early.'] };
  const list = value => Array.isArray(value) ? value : [];
  const portable = boot.protocol === 'tendriller-page-build/v3-wasm';
  const configuration = boot.configuration ?? (portable ? 'configuration.json' : undefined);
  const paths = new Set([boot.document ?? 'index.html', configuration, portable ? boot.entry : undefined,
    ...list(boot.modules), boot.worker, ...list(boot.workerModules), ...list(boot.wasm)].filter(path => typeof path === 'string'));
  const missing = [...paths].filter(path => !files.has(path));
  const assets = [...paths].filter(path => files.has(path)).map(path => ({ path, bytes:files.get(path).byteLength }));
  assets.sort((a,b) => b.bytes - a.bytes);
  const warnings = [];
  if (missing.length) warnings.push('Missing startup files: ' + missing.join(', '));
  if (!boot.worker && files.has('worker.mjs')) warnings.push('The worker can only start after the page opens it.');
  if (!configuration && files.has('configuration.json')) warnings.push('The host cannot preload configuration from these hints.');
  if (list(boot.modules).length > 16) warnings.push('Only the first 16 page modules receive host preload hints.');
  return {
    hintedFiles:assets.length, hintedBytes:assets.reduce((sum, item) => sum + item.bytes, 0),
    largest:assets.slice(0, 3), ...(warnings.length ? {warnings} : {}),
  };
}

/** Write built files to `output` (replacing it). */
export async function writePageOutput(output, files) {
  const { mkdir, rm, writeFile } = await import('node:fs/promises');
  await rm(output, { recursive: true, force: true });
  for (const [path, bytes] of files) {
    await mkdir(dirname(join(output, path)), { recursive: true });
    await writeFile(join(output, path), bytes);
  }
}

function guessAssetType(path) {
  const ext = posix.extname(path).toLowerCase();
  return ({
    '.mjs': 'text/javascript; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.md': 'text/markdown; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.wasm': 'application/wasm',
  })[ext] ?? 'application/octet-stream';
}

/**
 * Generate the generic preloaded public boot shell HTML for a two-layer private Tendril.
 * Contains zero bespoke app logic, copy, or private template params; optional opt-in
 * `publicBranding` (`{ title, icon, themeColor }`) is omitted when false or in Paranoid Mode.
 */
export function generatePrivateShellHtml({
  publicBranding = false,
  importMap = {},
  preloads = [],
} = {}) {
  const branding = publicBranding && typeof publicBranding === 'object' ? publicBranding : null;
  const title = typeof branding?.title === 'string' && branding.title.trim() ? escapeHtml(branding.title.trim()) : 'Tendril';
  const themeTag = typeof branding?.themeColor === 'string' && branding.themeColor.trim()
    ? `<meta name="theme-color" content="${attr(branding.themeColor.trim())}">`
    : '';
  const iconTag = typeof branding?.icon === 'string' && branding.icon.trim()
    ? `<link rel="icon" href="${attr(branding.icon.trim())}">`
    : '';
  const appleIconTag = typeof branding?.appleTouchIcon === 'string' && branding.appleTouchIcon.trim()
    ? `<link rel="apple-touch-icon" href="${attr(branding.appleTouchIcon.trim())}">`
    : '';
  const preloadTags = [
    '<link rel="preload" href="./configuration.json" as="fetch" crossorigin>',
    ...preloads.map(p => `<link rel="modulepreload" href="./${attr(p)}">`),
  ].join('');
  const mapTag = Object.keys(importMap).length > 0
    ? `<script type="importmap">${JSON.stringify({ imports: importMap })}</script>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
${themeTag}${iconTag}${appleIconTag}${mapTag}${preloadTags}
<style id="tendril-shell-style">
  html,body{margin:0;padding:0;min-height:100%;font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e6e8ef}
  #tendril-private-shell{display:grid;place-items:center;min-height:100vh;padding:24px;text-align:center}
  .tendril-shell-card{max-width:380px;padding:24px;border-radius:14px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.09)}
  .tendril-shell-card p{margin:8px 0 0;font-size:14px;opacity:.75}
</style>
</head>
<body>
<div id="app"><div id="tendril-private-shell"><div class="tendril-shell-card"><strong>Unlocking encrypted page…</strong><p>Loading the secure page reader…</p></div></div></div>
<script type="module" src="./shell.mjs"></script>
</body>
</html>
`;
}

const PRIVATE_GENERIC_WORKER_SOURCE = `import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
servePageWorker();
`;

const PRIVATE_SHELL_SOURCE = `import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { bootPrivateApp, waitForEncryptedPublication } from '@tendriller/kit/helpers/private-app-loader';
import { observeAdmission } from '@tendriller/kit/connection';

function setShellStatus(heading, detail) {
  const root = document.getElementById('app') || document.body;
  if (!root) return;
  const card = root.querySelector('.tendril-shell-card');
  if (card) {
    const strong = card.querySelector('strong');
    const p = card.querySelector('p');
    if (strong) strong.textContent = heading;
    if (p) p.textContent = detail;
    return;
  }
  root.innerHTML = '<div id="tendril-private-shell"><div class="tendril-shell-card"><strong></strong><p></p></div></div>';
  const strong = root.querySelector('strong');
  const p = root.querySelector('p');
  if (strong) strong.textContent = heading;
  if (p) p.textContent = detail;
}

async function start() {
  // Capture and strip any #invite=<64-hex> fragment before the app mounts so an
  // invited guest is auto-admitted and receives their group key to unlock the encrypted UI.
  const inviteFragment = typeof location !== 'undefined' && /^invite=[0-9a-f]{64}$/u.test(location.hash.slice(1))
    ? location.hash.slice(1)
    : null;
  if (inviteFragment && typeof history !== 'undefined') {
    history.replaceState(history.state, '', location.pathname + location.search);
  }
  const phase = (name, detail) => {
    globalThis.performance?.mark?.('tendriller.private.' + name);
    setShellStatus('Unlocking encrypted page…', detail);
  };
  phase('configuration', 'Reading page settings…');
  const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
  phase('owner', 'Opening your device’s local copy…');
  const profileId = browserProfileId(configuration.applicationId);
  const attachment = await openBrowserOwner({
    workerUrl: new URL('./worker.mjs', import.meta.url),
    profileId,
    applicationId: configuration.applicationId,
    configuration,
    timeoutMs: 30_000,
    onProgress: ({ elapsedMs, stage }) => {
      if (stage === 'creating-log') {
        setShellStatus('Setting up your encrypted page…', 'Creating your private page log and keys on this device…');
        return;
      }
      setShellStatus('Opening encrypted page…', 'Preparing your device session · ' + Math.floor(elapsedMs / 1000) + ' s');
    },
    onRetry: ({ delayMs }) => setShellStatus('Reconnecting…', \`Retrying in \${Math.ceil(delayMs / 1000)} s…\`),
  });
  phase('access', 'Checking access to the encrypted release…');
  if (inviteFragment) {
    setShellStatus('Accepting invite…', 'Verifying invite link and unlocking encrypted page.');
    void attachment.session.extensions?.call?.('admission.redeem', [inviteFragment]).catch(() => {});
  }
  const root = document.getElementById('app') || document.body;
  let unlockDevicesHandle = null;
  let unlockDevicesHost = null;
  let unlockRequested = false, unlockDevicesLoading = null;
  const cleanupUnlockDevices = () => {
    unlockRequested = false;
    try { unlockDevicesHandle?.close?.(); } catch {}
    unlockDevicesHandle = null;
    unlockDevicesHost?.remove?.();
    unlockDevicesHost = null;
  };
  const maybeMountUnlockDevices = st => {
    // An admitted device still without the page keys (the Home-unlock case) needs the access view too:
    // the sealed app cannot load to say so
    const needsUnlock = st && (st.phase === 'waiting-admission' || st.phase === 'waiting-approval' || st.phase === 'waiting-keys' || st.phase === 'removed' ||
      (st.phase === 'admitted' && (st.waitingForKeys === true || st.homeUnlock === true)));
    if (!needsUnlock) {
      cleanupUnlockDevices();
      return;
    }
    if (st.phase === 'waiting-approval') setShellStatus('Approval required', 'Approve this browser on one of your devices to unlock this page.');
    else if (st.phase === 'waiting-keys' || (st.phase === 'admitted' && (st.waitingForKeys === true || st.homeUnlock === true))) {
      setShellStatus('Waiting for page keys…', 'This browser is admitted and waiting for the encrypted page keys.');
    } else if (st.phase === 'removed') setShellStatus('Device removed', 'This browser no longer has access to this page.');
    else setShellStatus('Waiting for access…', 'This browser is waiting to be let in to this encrypted page.');
    unlockRequested = true;
    if (unlockDevicesHandle || unlockDevicesLoading) return;
    unlockDevicesLoading = Promise.all([import('@tendriller/kit/helpers/devices-view'), import('@tendriller/kit/helpers/page-api')]).then(([{mountDevices}, {pageApiBase}]) => {
      if (!unlockRequested || attachment.session.signal?.aborted) return;
      const shell = root.querySelector('#tendril-private-shell') || root;
      unlockDevicesHost = document.createElement('div');
      // Give the access view its own themed surface so cards, banners and links stay legible in both light and dark modes.
      unlockDevicesHost.style.cssText = 'width:min(100%,34rem);margin:1rem auto 0;padding:1.15rem;border-radius:16px;text-align:left;background:var(--ds-paper,#101113);border:1px solid var(--ds-line,rgba(255,255,255,.12));color:var(--ds-ink,#f1f1ef)';
      shell.append(unlockDevicesHost);
      unlockDevicesHandle = mountDevices({root:unlockDevicesHost, session:attachment.session, pageUrl:configuration?.page_url ? pageApiBase(configuration) : location.href, configuration});
    }).catch(() => {
      if (!unlockRequested) return;
      setShellStatus('Access controls could not load', 'Reload to try again. Your saved page data stays on this device.');
      const retry = document.createElement('button');
      retry.textContent = 'Reload'; retry.type = 'button'; retry.onclick = () => location.reload();
      (root.querySelector('.tendril-shell-card') || root).append(retry);
    }).finally(() => { unlockDevicesLoading = null; });
  };
  const unsubUnlock = observeAdmission(attachment.session, maybeMountUnlockDevices);
  try {
    while (!attachment.session.signal?.aborted) {
      const publicationsByGroup = await waitForEncryptedPublication(attachment.session, {
        timeoutMs: 90_000,
        onStatus: detail => setShellStatus('Unlocking encrypted page…', detail),
      });
      if (!publicationsByGroup) {
        setShellStatus('Waiting for encrypted release', 'This page will open automatically when your device has access.');
        continue;
      }
      try {
        phase('release', 'Opening encrypted files and starting the app…');
        if (await bootPrivateApp({session:attachment.session, attachment, configuration, root, publicationsByGroup})) {
          globalThis.performance?.mark?.('tendriller.private.mounted');
          return;
        }
      } catch (error) {
        if (!/CONTENT_KEY_MISSING/u.test(String(error?.message ?? error))) throw error;
        setShellStatus('Unlocking encrypted page…', 'Retrieving the keys for this release…');
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  } finally { unsubUnlock(); cleanupUnlockDevices(); }
}

start().catch(err => {
  const msg = err && typeof err.message === 'string' ? err.message : String(err);
  setShellStatus('Could not unlock encrypted page', msg);
});
`;

/**
 * Build a two-layer private page from committed files:
 * - `publicFiles`: generic shell (`index.html`, `shell.mjs`, generic `worker.mjs` with zero
 *   app `domain.mjs`/schemas, WASM, preloaded `@tendriller/kit` + `@chronolog/peer-session/browser`
 *   + `@tendriller/core/browser-owner` + optional `sharedDependencies`, `tendriller-boot.json`,
 *   minimal non-sensitive `configuration.json`, plus only explicitly allowlisted `publicAssets`).
 * - `encryptedFiles`: decrypted `app.html` (with private params interpolated), bespoke `app.mjs`
 *   (externalizing core shared modules onto the shell's import map and auto-registering
 *   `domain.definition`), custom CSS, standalone `modules`, copied files not in `publicAssets`,
 *   and `encryptedAssets`.
 * - `externalBlobs`: explicitly declared `encryptedBlobs` fetched on-demand by hash.
 * - `encryptedParams`: private template params (stripped out of public `configuration.json`).
 */
export const BUNDLE_RECEIPT_PATH = 'tendriller-build.json';

// The encrypted release authenticates this publisher statement with the files.
// A native engine is explicitly identified. No claim of Wasm fuel equivalence.
export async function bundleReceipt(files, {engine, version, source = null}) {
  const {createHash}=await import('node:crypto');
  const seen=new Set([BUNDLE_RECEIPT_PATH]);
  const outputs=files.map(({path,bytes})=>{
    if(seen.has(path)) throw Error('Duplicate or reserved bundle path '+path);
    seen.add(path);
    return {path,size:bytes.byteLength,sha256:createHash('sha256').update(bytes).digest('hex')};
  }).sort((a,b)=>a.path<b.path?-1:1);
  return {format:'tendriller/bundle-receipt/v1',authority:'release-publisher',engine,version,
    source:typeof source==='string'?source:null,outputs};
}

export async function buildTwoLayerPrivatePage({
  workspaceRoot,
  pageDir,
  rootDir = pageDir,
  entry = 'page.mjs',
  modules = [],
  copy = [],
  pageName = '',
  sharedDir,
  configuration = {},
  params = {},
  publication = {},
  paranoid = false,
  sourceDerivation = null,
} = {}) {
  const esbuild = paranoid ? (await loadPageBuilder()).esbuild : await localEsbuild(resolve(workspaceRoot));
  const engine = nativeBuilders.has(esbuild) ? 'native-esbuild' : 'esbuild-wasm';
  const resolvedSharedDir = sharedDir ? resolve(sharedDir) : null;
  const publicBranding = paranoid ? false : (publication.publicBranding ?? false);
  const publicDeps = paranoid ? false : (publication.publicDependencies !== false);
  const publicAssets = Array.isArray(publication.publicAssets) ? publication.publicAssets : [];
  const publicAssetSet = new Set(publicAssets);
  const encryptedAssets = Array.isArray(publication.encryptedAssets) ? publication.encryptedAssets : [];
  const encryptedBlobsMap = publication.encryptedBlobs && typeof publication.encryptedBlobs === 'object' ? publication.encryptedBlobs : {};
  const extraSharedDeps = publicDeps && Array.isArray(publication.sharedDependencies)
    ? publication.sharedDependencies.filter(s => typeof s === 'string' && s.trim())
    : [];

  const publicFiles = new Map();
  const encryptedFiles = [];
  const encryptedFilePaths = new Set();
  const addEncryptedFile = (path, bytes, type = guessAssetType(path)) => {
    if (encryptedFilePaths.has(path)) return;
    encryptedFilePaths.add(path);
    encryptedFiles.push({ path, bytes, type });
  };
  const externalBlobs = [];
  const cssPaths = [];

  const kitResolvePlugin = {
    name: 'tendriller-kit-resolve',
    setup(build) {
      build.onResolve({ filter: /^@tendriller\/kit(?:\/|$)/ }, args => {
        if (!resolvedSharedDir) return undefined;
        const sub = args.path === '@tendriller/kit' ? 'index.mjs' : args.path.slice('@tendriller/kit/'.length);
        const candidates = [
          join(resolvedSharedDir, sub),
          join(resolvedSharedDir, `${sub}.mjs`),
          join(resolvedSharedDir, sub, 'index.mjs'),
          ...(sub === 'starter-bar' ? [join(resolvedSharedDir, 'ui/public-starter-bar.mjs')] : []),
        ];
        const hit = candidates.find(c => existsSync(c));
        return hit ? { path: hit } : { errors: [{ text: `Cannot resolve ${args.path} in ${resolvedSharedDir}` }] };
      });
    },
  };

  // 1. Build public layer: generic shell + generic Worker (ZERO domain.mjs) + preloaded shared deps + WASM.
  const seaNodeModules = process.env.TENDRIL_SEA_RUNTIME_DIR ? [join(process.env.TENDRIL_SEA_RUNTIME_DIR, 'node_modules')] : [];
  const nodePaths = [join(resolve(workspaceRoot), 'node_modules'), ...seaNodeModules];
  const publicEntryPoints = {
    shell: 'virtual:tendril-shell',
    kit: '@tendriller/kit',
    'chronolog-browser': '@chronolog/peer-session/browser',
    'browser-owner': '@tendriller/core/browser-owner',
  };
  const importMap = {
    '@tendriller/kit': './kit.mjs',
    '@chronolog/peer-session/browser': './chronolog-browser.mjs',
    '@tendriller/core/browser-owner': './browser-owner.mjs',
  };
  const sharedExternalSpecs = [
    '@tendriller/kit',
    '@chronolog/peer-session/browser',
    '@tendriller/core/browser-owner',
  ];
  for (let i = 0; i < extraSharedDeps.length; i++) {
    const spec = extraSharedDeps[i];
    const safeName = `dep-${i}-${spec.replace(/[^a-zA-Z0-9_-]+/gu, '_')}`;
    publicEntryPoints[safeName] = spec;
    importMap[spec] = `./${safeName}.mjs`;
    sharedExternalSpecs.push(spec);
  }

  const publicPlugins = [
    kitResolvePlugin,
    noContinuationCompiler,
    {
      name: 'tendriller-virtual-shell',
      setup(build) {
        build.onResolve({ filter: /^virtual:tendril-(?:shell|generic-worker)$/ }, args => ({ path: args.path, namespace: 'virt' }));
        build.onLoad({ filter: /^virtual:tendril-shell$/, namespace: 'virt' }, () => ({ contents: PRIVATE_SHELL_SOURCE, loader: 'js', resolveDir: resolve(rootDir) }));
        build.onLoad({ filter: /^virtual:tendril-generic-worker$/, namespace: 'virt' }, () => ({ contents: PRIVATE_GENERIC_WORKER_SOURCE, loader: 'js', resolveDir: resolve(rootDir) }));
      },
    },
  ];
  // Build shell+shared chunks and worker separately (matching `runPageBuild`) so `page-worker.mjs`
  // stays inside `worker.mjs` and its `./assets/*.wasm` imports resolve relative to `worker.mjs`.
  const pubOutDir = join(resolve(rootDir), 'dist');
  const [publicBuild, workerBuild] = await Promise.all([
    esbuild.build({
      ...BUNDLER,
      loader: { '.wasm': 'file' },
      splitting: true,
      outdir: pubOutDir,
      absWorkingDir: resolve(rootDir),
      nodePaths,
      plugins: publicPlugins,
      entryPoints: publicEntryPoints,
    }),
    esbuild.build({
      ...BUNDLER,
      loader: { '.wasm': 'file' },
      splitting: true,
      outdir: pubOutDir,
      absWorkingDir: resolve(rootDir),
      nodePaths,
      plugins: publicPlugins,
      entryPoints: { worker: 'virtual:tendril-generic-worker' },
    }),
  ]);
  for (const file of [...publicBuild.outputFiles, ...workerBuild.outputFiles]) {
    const rel = relative(pubOutDir, file.path).split(sep).join('/');
    publicFiles.set(rel, file.contents);
  }
  rewriteChunkRootAssetUrls(publicFiles);
  const pubOutputs = outputsOf(publicBuild.metafile);
  const workerOutputs = outputsOf(workerBuild.metafile);
  // Keep optional verification and guest execution import() boundaries intact.
  // Their bytes still ship and are verified when the corresponding operation runs.
  const workerLazyInputs = await collectLazyInputPaths(workerBuild.metafile, async inp => {
    if (inp.includes(':')) return '';
    return readFile(resolve(rootDir, inp), 'utf8').catch(() => '');
  });
  const eager = sessionChunks(workerOutputs, 'worker.mjs', workerLazyInputs);
  if (eager.length) {
    publicFiles.set('worker.mjs', encoder.encode(eager.map(p => `import"./${p}";`).join('') + decoder.decode(publicFiles.get('worker.mjs'))));
  }
  const shellModules = firstLevelImports(pubOutputs, 'shell.mjs');
  // The broad kit remains importable by app code, but loading every optional
  // helper before the owner can open competes with the actual boot graph.
  const preloadedShared = Object.entries(importMap).filter(([spec]) => spec !== '@tendriller/kit').map(([,path]) => path.replace(/^\.\//u, ''));
  const allPreloads = [...new Set([...shellModules, ...preloadedShared])];
  const graph = staticGraph(workerOutputs, 'worker.mjs', eager);
  publicFiles.set(BOOT_HINTS_FILE, encoder.encode(JSON.stringify(pageBootHints(allPreloads, graph)) + '\n'));

  // Minimal public configuration (NEVER includes private template `params`!).
  const publicConfig = { ...configuration, privateApp: true };
  delete publicConfig.params;
  publicFiles.set('configuration.json', encoder.encode(JSON.stringify(sortKeys(publicConfig), null, 2) + '\n'));

  publicFiles.set('index.html', encoder.encode(generatePrivateShellHtml({
    publicBranding,
    importMap,
    preloads: allPreloads,
  })));

  for (const assetPath of publicAssets) {
    const abs = existsSync(join(resolve(pageDir), assetPath)) ? join(resolve(pageDir), assetPath) : join(resolve(rootDir), assetPath);
    if (existsSync(abs)) publicFiles.set(assetPath, new Uint8Array(await readFile(abs)));
  }

  // 2. Build encrypted app layer:
  //    - app.html (from index.html with private params interpolated)
  //    - app.mjs (auto-registers domain.definition if domain.mjs exists, externalizing core shared chunks)
  //    - standalone modules, non-public copy files, encryptedAssets, and external encryptedBlobs.
  const indexHtmlPath = join(resolve(rootDir), 'index.html');
  if (existsSync(indexHtmlPath)) {
    const rawHtml = await readFile(indexHtmlPath, 'utf8');
    const filledHtml = fillHtml(rawHtml, params ?? {}, pageName || '');
    addEncryptedFile('app.html', encoder.encode(filledHtml), 'text/html; charset=utf-8');
  }

  const hasDomain = existsSync(join(resolve(rootDir), 'domain.mjs'));
  const entrySpec = `./${entry.replace(/^\.\//u, '')}`;
  const appPlugins = [kitResolvePlugin, noContinuationCompiler];
  let appEntryPoint = join(resolve(rootDir), entry);
  if (hasDomain) {
    appEntryPoint = 'virtual:tendril-private-entry';
    appPlugins.push({
      name: 'tendriller-private-entry',
      setup(build) {
        build.onResolve({ filter: /^virtual:tendril-(?:private-entry|register-def)$/ }, args => ({ path: args.path, namespace: 'virt' }));
        build.onLoad({ filter: /^virtual:tendril-register-def$/, namespace: 'virt' }, () => ({
          contents: `import * as __domain from './domain.mjs';\nif (__domain.definition && globalThis.__TENDRIL_PRIVATE__?.registerDefinition) {\n  globalThis.__TENDRIL_PRIVATE__.registerDefinition(__domain.definition);\n}\n`,
          loader: 'js',
          resolveDir: resolve(rootDir),
        }));
        build.onLoad({ filter: /^virtual:tendril-private-entry$/, namespace: 'virt' }, () => ({
          contents: `import 'virtual:tendril-register-def';\nimport * as __app from ${JSON.stringify(entrySpec)};\nexport const mount = __app.mount;\nexport default __app.default;\n`,
          loader: 'js',
          resolveDir: resolve(rootDir),
        }));
      },
    });
  }

  const appBuild = await esbuild.build({
    ...BUNDLER,
    loader: { '.wasm': 'file' },
    splitting: false,
    outdir: '/enc',
    absWorkingDir: resolve(rootDir),
    nodePaths,
    external: sharedExternalSpecs,
    plugins: appPlugins,
    entryPoints: { app: appEntryPoint },
  });
  for (const file of appBuild.outputFiles) {
    const rel = posix.relative('enc', posix.normalize(file.path.replace(/^\/+/u, '')));
    if (rel.endsWith('.css')) cssPaths.push(rel);
    addEncryptedFile(rel, file.contents, guessAssetType(rel));
  }
  for (const modPath of modules ?? []) {
    const modBuild = await esbuild.build({
      ...BUNDLER,
      loader: { '.wasm': 'file' },
      splitting: false,
      outdir: '/enc',
      absWorkingDir: resolve(rootDir),
      nodePaths,
      external: sharedExternalSpecs,
      plugins: [kitResolvePlugin, noContinuationCompiler],
      entryPoints: { [modPath.replace(/\.(?:m?js)$/u, '')]: join(resolve(rootDir), modPath) },
    });
    for (const file of modBuild.outputFiles) {
      const rel = posix.relative('enc', posix.normalize(file.path.replace(/^\/+/u, '')));
      addEncryptedFile(rel, file.contents, guessAssetType(rel));
    }
  }
  // Any copied file NOT explicitly listed in `publicAssets` is encrypted automatically!
  for (const relPath of [...(copy ?? []), ...encryptedAssets]) {
    if (publicAssetSet.has(relPath)) continue;
    const abs = existsSync(join(resolve(pageDir), relPath)) ? join(resolve(pageDir), relPath) : join(resolve(rootDir), relPath);
    if (existsSync(abs)) {
      addEncryptedFile(relPath, new Uint8Array(await readFile(abs)), guessAssetType(relPath));
    }
  }
  for (const [blobKey, relPath] of Object.entries(encryptedBlobsMap)) {
    const abs = existsSync(join(resolve(pageDir), relPath)) ? join(resolve(pageDir), relPath) : join(resolve(rootDir), relPath);
    if (existsSync(abs)) {
      externalBlobs.push({ path: blobKey, bytes: new Uint8Array(await readFile(abs)), type: guessAssetType(relPath) });
    }
  }

  const receipt=await bundleReceipt(encryptedFiles,{engine,version:esbuild.version,source:sourceDerivation});
  addEncryptedFile(BUNDLE_RECEIPT_PATH,encoder.encode(JSON.stringify(receipt)+'\n'),'application/json');
  return {
    receipt,
    publicFiles: new Map([...publicFiles].sort(([a], [b]) => (a < b ? -1 : 1))),
    encryptedFiles,
    externalBlobs,
    entry: 'app.mjs',
    css: cssPaths,
    encryptedParams: sortKeys(params ?? {}),
  };
}

/**
 * Build a page folder into `output` (`tendril page build`). `pageFiles` defaults to the folder's
 * files a commit would hold, so the result is byte-identical to `source publish` of that commit.
 * Fails closed: on any error no `output` remains.
 */
export async function buildPageDirectory({ workspaceRoot, pageDir, rootDir = pageDir, output, mode = 'bundle', params, pageFiles, sharedDir, label = 'Page', engine = 'fast' }) {
  try {
    const built = await buildPageFiles({ workspaceRoot, pageDir, rootDir, mode, params, pageFiles, sharedDir, engine });
    await writePageOutput(output, built.files);
    return { output, ...built };
  } catch (cause) {
    const { rm } = await import('node:fs/promises');
    await rm(output, { recursive: true, force: true });
    throw Object.assign(new Error(`${label} build failed; no publishable dist/ remains. ${cause.message}`, { cause }), { code: cause.code ?? 'page_build_failed' });
  }
}

export async function buildPageFiles({ workspaceRoot, pageDir, rootDir = pageDir, mode = 'bundle', params, pageFiles, sharedDir, engine = 'fast' }) {
  if (!pageFiles) {
    const { collectDirectorySourceFiles } = await import('./source-git.mjs');
    const { files, fileModes } = await collectDirectorySourceFiles(pageDir);
    pageFiles = new Map(Object.entries(files).filter(([path]) => fileModes[path] !== '120000'));
  }
  const prepared = await preparePageBuild({ pageFiles, mode, params,
    collect: { workspaceRoot, pageDir, rootDir, entry: params.entry ?? 'page.mjs', workerEntry: params.workerEntry ?? null, sharedDir } });
  const files = await runPreparedBuild(prepared, { engine, workspaceRoot });
  return { files, params: prepared.params, engine: engine === 'fast' ? await pageBuilderEngine(workspaceRoot) : 'esbuild-wasm' };
}
