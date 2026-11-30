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
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

// Chronolog loads lazily, like every CLI library: the tools archive runs without it installed.
let chronolog;
const kernel = () => chronolog ??= Promise.all([import('@chronolog/peer-session/kernel'), import('@tendriller/core/source')])
  .then(([k, source]) => ({ ...k, readPublicSourceTree: source.readPublicSourceTree }));

export const PAGE_BUILD_PROTOCOL = 'tendriller-page-build/v1';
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

/** The bundler options of every page build (part of the protocol, never read from the host). */
export const BOOT_HINTS_FILE = 'tendriller-boot.json';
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
const generatedWorkerSource = `import { servePageWorker } from '@tendriller/kit/helpers/page-worker';\nimport { definition } from './domain.mjs';\nservePageWorker({ definition });\n`;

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
  return [entry, ...new Set(staticEdges(outputs, entry, 'import-statement').filter(p => p.endsWith('.mjs')))];
}
/** The session's lazy chunks reachable from `entry` that it does not load statically. */
function sessionChunks(outputs, entry) {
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
  for (let grew = true; grew;) {
    grew = false;
    for (const path of [...loaded]) {
      for (const target of staticEdges(outputs, path, 'dynamic-import')) {
        if (loaded.has(target) || !SESSION_PACKAGES.test(outputs.get(target).entryPoint ?? '')) continue;
        closure([target], loaded);
        grew = true;
      }
    }
  }
  return [...loaded].filter(path => !initial.has(path)).sort();
}
function staticGraph(outputs, entry, eager) {
  const seen = new Set(), wasm = new Set();
  for (const stack = [entry, ...eager]; stack.length;) {
    const path = stack.pop();
    if (seen.has(path) || !outputs.has(path)) continue;
    seen.add(path);
    for (const item of outputs.get(path).imports ?? []) {
      if (item.external) continue;
      if (item.kind === 'import-statement') stack.push(outPath(item.path));
      else if (item.kind === 'file-loader' && item.path.endsWith('.wasm')) wasm.add(outPath(item.path));
    }
  }
  const modules = [...seen].filter(p => p.endsWith('.mjs'));
  return { modules: [entry, ...modules.filter(p => p !== entry).sort()], wasm: [...wasm].sort() };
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
        return target === null ? { path: args.path, external: true } : { path: target, namespace: 'vfs' };
      });
      build.onLoad({ filter: /.*/, namespace: 'vfs' }, args => {
        const bytes = files.get(args.path);
        if (bytes === undefined) return { errors: [{ text: `PAGE_INPUT_MISSING:${args.path}` }] };
        return { contents: bytes, loader: loaderOf(args.path) };
      });
    },
  };
}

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
  const isReservedPubPath = p => /^(?:_tendril|_publications)(?:\/|$)/u.test(p) || p.startsWith('~');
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
  const vfs = new Map(files);
  if (!params.workerEntry) vfs.set(`${params.root}/${GENERATED_WORKER}`, encoder.encode(generatedWorkerSource));
  const entries = entriesOf(params);
  const options = { ...BUNDLER, absWorkingDir: '/', outdir: '/dist', splitting: true, plugins: [vfsPlugin(vfs, lock)] };
  const add = result => {
    for (const file of result.outputFiles) {
      const path = outPath(file.path);
      const prior = out.get(path);
      if (prior && Buffer.compare(Buffer.from(prior), Buffer.from(file.contents)) !== 0) throw failure('page_build_collision', `${path} was built twice with different bytes.`);
      out.set(path, file.contents);
    }
  };
  const page = await esbuild.build({ ...options, entryPoints: { page: entries.page } });
  const worker = await esbuild.build({ ...options, entryPoints: { worker: entries.worker } });
  add(page); add(worker);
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
  const pageOutputs = outputsOf(page.metafile), workerOutputs = outputsOf(worker.metafile);
  const eager = sessionChunks(workerOutputs, 'worker.mjs');
  if (eager.length) out.set('worker.mjs', encoder.encode(eager.map(path => `import"./${path}";`).join('') + decoder.decode(out.get('worker.mjs'))));
  const modules = firstLevelImports(pageOutputs, 'page.mjs');
  const graph = staticGraph(workerOutputs, 'worker.mjs', eager);
  out.set(BOOT_HINTS_FILE, encoder.encode(JSON.stringify({
    format: 'tendriller-boot/v1', document: 'index.html', configuration: 'configuration.json', modules,
    worker: 'worker.mjs', wasm: graph.wasm, workerModules: graph.modules,
  }) + '\n'));
  // Key order is canonical: params round-trip through the drv node's canonical CBOR.
  out.set('configuration.json', encoder.encode(JSON.stringify(sortKeys(params.configuration), null, 2) + '\n'));
  const htmlBytes = vfs.get(`${params.root}/index.html`);
  if (!htmlBytes) throw failure('page_build_entry_missing', `${params.root}/index.html is missing.`);
  const html = fillHtml(decoder.decode(htmlBytes), params.html?.params ?? {}, params.html?.pageName ?? '');
  const hints = ['<link rel="preload" href="./configuration.json" as="fetch" crossorigin>', ...modules.map(p => `<link rel="modulepreload" href="./${attr(p)}">`)].join('');
  const head = /<head(?:\s[^>]*)?>/i.exec(html), charset = /<meta\s+charset[^>]*>/i.exec(html);
  const at = charset && head && charset.index > head.index ? charset.index + charset[0].length : head ? head.index + head[0].length : 0;
  out.set('index.html', encoder.encode(html.slice(0, at) + hints + html.slice(at)));
  return new Map([...out].sort(([a], [b]) => a < b ? -1 : 1));
}

/**
 * Store output files as public CAS blobs and their chronolog-tree/v1: the release `treeRoot`,
 * computed exactly as every publisher names it (`@tendriller/core/publication`).
 */
export async function putOutputTree(cas, files, partition = 'public') {
  const { putBlobDag } = await kernel();
  const { preparePublication } = await import('@tendriller/core/publication');
  const release = await preparePublication([...files].map(([path, bytes]) => ({ path, bytes })));
  for (const bytes of release.blobs) await putBlobDag(cas, bytes, partition);
  const hash = await cas.put(release.tree.bytes, release.tree.links, partition);
  if (`cas:sha256-${hash}` !== release.treeRoot) throw failure('page_build_tree_mismatch', 'The stored tree is not the publication treeRoot.');
  return release.treeRoot;
}

/**
 * The verifier: a `wasiRunners[PAGE_BUILDER_REF]` runner that re-derives a release from CAS alone.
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

/**
 * Collect the virtual inputs of a bundle build of `rootDir` (the page folder, or an instance's
 * template folder) in `workspaceRoot`: `{ files, lock }`. Files of `pageDir` map to `page/`,
 * other workspace files to their workspace path, npm files to `node_modules/…`.
 */
export async function collectPageBuild({ esbuild, workspaceRoot, pageDir, rootDir, entry = 'page.mjs', workerEntry, modules = [], copy = [], sharedDir }) {
  const root = resolve(workspaceRoot), page = resolve(pageDir);
  const toVirtual = abs => {
    const posixAbs = abs.split(sep).join('/'), npm = posixAbs.lastIndexOf('/node_modules/');
    if (npm >= 0) return posixAbs.slice(npm + 1);
    const fromPage = relative(page, abs);
    if (!fromPage.startsWith('..') && !isAbsolute(fromPage)) return posix.join('page', fromPage.split(sep).join('/'));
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
        let abs = null;
        if (/^@tendriller\/kit(?:\/|$)/u.test(args.path)) {
          abs = kitCandidates(args.path).find(candidate => existsSync(candidate)) ?? null;
          if (!abs) return { errors: [{ text: `Cannot resolve ${args.path} in ${sharedDir}` }] };
        } else {
          const found = await build.resolve(args.path, { kind: args.kind, resolveDir: dirname(hostOf.get(args.importer)), pluginData: { collect: true } });
          if (found.errors.length) return { errors: found.errors };
          if (found.external) { resolutions[key] = null; return { path: args.path, external: true }; }
          abs = found.path;
        }
        await notePackage(abs);
        const target = toVirtual(abs);
        hostOf.set(target, abs);
        resolutions[key] = target;
        return { path: target, namespace: 'vfs' };
      });
      build.onLoad({ filter: /.*/, namespace: 'vfs' }, async args => {
        const bytes = args.path === generated ? encoder.encode(generatedWorkerSource) : new Uint8Array(await readFile(hostOf.get(args.path)));
        if (args.path !== generated) files.set(args.path, bytes);
        return { contents: bytes, loader: loaderOf(args.path) };
      });
    },
  };
  // Resolution only: no minification or metafile, which the output build alone needs.
  const options = { ...BUNDLER, minify: false, metafile: false, absWorkingDir: '/', outdir: '/dist', splitting: true, plugins: [plugin], nodePaths: [join(root, 'node_modules')] };
  const entries = entriesOf({ root: vroot, entry, workerEntry });
  await esbuild.build({ ...options, entryPoints: { page: entries.page } });
  await esbuild.build({ ...options, entryPoints: { worker: entries.worker } });
  for (const module of modules) await esbuild.build({ ...options, splitting: false, entryPoints: { [module.replace(/\.(?:m?js)$/u, '')]: posix.join(vroot, module) } });
  for (const file of ['index.html', ...copy]) files.set(posix.join(vroot, file), new Uint8Array(await readFile(join(resolve(rootDir), file))));
  const sorted = Object.fromEntries(Object.entries(resolutions).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  return { files, root: vroot, lock: { format: PAGE_LOCK_FORMAT, resolutions: sorted } };
}

/** The page's public `configuration.json`: its identity, passkey offer, template and params (after `prepared.json` proves this agent prepared this exact page). */
export async function pageConfiguration(context, { configuration = {}, template, params = {} } = {}) {
  const prepared = await context.readPrivate('prepared.json');
  if (prepared.applicationId !== context.page.applicationId || prepared.publisherKey !== context.signer.publicKey) {
    throw failure('page_not_prepared', 'Resume preparation for this exact workspace page first.');
  }
  const passkey = (await context.readPrivate('passkey.json', true).catch(() => null))?.scope;
  return {
    applicationId: context.page.applicationId,
    page_url: context.page.pageUrl,
    serviceOrigin: context.service,
    pageId: context.page.id,
    ...(['page', 'off'].includes(passkey) ? { passkey } : {}),
    ...configuration,
    ...(template ? { template: { name: template.name, version: template.version } } : {}),
    ...(Object.keys(params).length ? { params } : {}),
  };
}

let natives;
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
        return native.version === ESBUILD_WASM_VERSION ? native : null;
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
    if (path.startsWith('page/')) {
      const committed = files.get(path);
      if (!committed || Buffer.compare(Buffer.from(committed), Buffer.from(bytes)) !== 0) {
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
  for (const [path, bytes] of prepared.deps) deps[path] = casRef((await putBlobDag(cas, bytes, 'public')).hash);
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

/** Write built files to `output` (replacing it). */
export async function writePageOutput(output, files) {
  const { mkdir, rm, writeFile } = await import('node:fs/promises');
  await rm(output, { recursive: true, force: true });
  for (const [path, bytes] of files) {
    await mkdir(dirname(join(output, path)), { recursive: true });
    await writeFile(join(output, path), bytes);
  }
}

/**
 * Build a page folder into `output` (`tendril page build`). `pageFiles` defaults to the folder's
 * files a commit would hold, so the result is byte-identical to `source publish` of that commit.
 * Fails closed: on any error no `output` remains.
 */
export async function buildPageDirectory({ workspaceRoot, pageDir, rootDir = pageDir, output, mode = 'bundle', params, pageFiles, sharedDir, label = 'Page', engine = 'fast' }) {
  try {
    if (!pageFiles) {
      const { collectDirectorySourceFiles } = await import('./source-git.mjs');
      const { files, fileModes } = await collectDirectorySourceFiles(pageDir);
      pageFiles = new Map(Object.entries(files).filter(([path]) => fileModes[path] !== '120000'));
    }
    const prepared = await preparePageBuild({ pageFiles, mode, params,
      collect: { workspaceRoot, pageDir, rootDir, entry: params.entry ?? 'page.mjs', workerEntry: params.workerEntry ?? null, sharedDir } });
    const built = await runPreparedBuild(prepared, { engine, workspaceRoot });
    await writePageOutput(output, built);
    return { output, files: built, params: prepared.params };
  } catch (cause) {
    const { rm } = await import('node:fs/promises');
    await rm(output, { recursive: true, force: true });
    throw Object.assign(new Error(`${label} build failed; no publishable dist/ remains. ${cause.message}`, { cause }), { code: cause.code ?? 'page_build_failed' });
  }
}
