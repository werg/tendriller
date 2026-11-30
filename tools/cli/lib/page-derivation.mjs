// The pinned, re-derivable page build. A release built from a page's source is the output of a
// `chronolog-drv/v2` derivation (`profile: 'wasi-cas-v1'`, Chronolog docs/DERIVATIONS.md):
//
//   fn      PAGE_BUILDER_REF: this protocol plus the pinned esbuild-wasm (`ESBUILD_BUILDER_DESCRIPTOR`)
//   source  the source commit's tree (`treeHash`; salted on private pages), mounted at `page/`
//   deps    a chronolog-tree/v1 of every other file the bundler read (template, kit, node_modules),
//           by workspace-relative path (npm files by their path under `node_modules/`)
//   lock    `tendriller-page-lock/v1`: each `importer\0specifier` -> the virtual file it resolved to
//   params  the build mode, entries and the page's public configuration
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
  if (params.mode === 'copy') {
    const prefix = params.root ? `${params.root}/` : '';
    for (const [path, bytes] of [...files].sort(([a], [b]) => a < b ? -1 : 1)) if (path.startsWith(prefix)) out.set(path.slice(prefix.length), bytes);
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
  const pageOutputs = outputsOf(page.metafile), workerOutputs = outputsOf(worker.metafile);
  const eager = sessionChunks(workerOutputs, 'worker.mjs');
  if (eager.length) out.set('worker.mjs', encoder.encode(eager.map(path => `import"./${path}";`).join('') + decoder.decode(out.get('worker.mjs'))));
  const modules = firstLevelImports(pageOutputs, 'page.mjs');
  const graph = staticGraph(workerOutputs, 'worker.mjs', eager);
  out.set('tendriller-boot.json', encoder.encode(JSON.stringify({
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

/** Store output files as public blobs and their chronolog-tree/v1 (the release `treeRoot`). */
export async function putOutputTree(cas, files, partition = 'public') {
  const { encodeTreeNode, putBlobDag } = await kernel();
  const entries = {};
  for (const [path, bytes] of files) entries[path] = casRef((await putBlobDag(cas, bytes, partition)).hash);
  const tree = encodeTreeNode({ format: 'chronolog-tree/v1', entries });
  return casRef(await cas.put(tree.bytes, tree.links, partition));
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
export async function collectPageBuild({ esbuild, workspaceRoot, pageDir, rootDir, entry = 'page.mjs', workerEntry, sharedDir }) {
  const root = resolve(workspaceRoot), page = resolve(pageDir);
  const toVirtual = abs => {
    const fromPage = relative(page, abs);
    if (!fromPage.startsWith('..') && !isAbsolute(fromPage)) return posix.join('page', fromPage.split(sep).join('/'));
    const rel = relative(root, abs);
    if (!rel.startsWith('..') && !isAbsolute(rel)) {
      const vpath = rel.split(sep).join('/');
      if (vpath === 'page' || vpath.startsWith('page/')) throw failure('page_build_input_ambiguous', `${abs} collides with the page mount.`);
      return vpath;
    }
    const at = abs.split(sep).join('/').indexOf('/node_modules/');
    if (at >= 0) return abs.split(sep).join('/').slice(at + 1);
    throw failure('page_build_input_outside', `The page build reads ${abs}, outside the workspace.`);
  };
  const hostOf = new Map();
  const vroot = toVirtual(resolve(rootDir));
  const files = new Map(), resolutions = {};
  const kitCandidates = spec => {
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
  const options = { ...BUNDLER, absWorkingDir: '/', outdir: '/dist', splitting: true, plugins: [plugin], nodePaths: [join(root, 'node_modules')] };
  const entries = entriesOf({ root: vroot, entry, workerEntry });
  await esbuild.build({ ...options, entryPoints: { page: entries.page } });
  await esbuild.build({ ...options, entryPoints: { worker: entries.worker } });
  const html = join(resolve(rootDir), 'index.html');
  files.set(posix.join(vroot, 'index.html'), new Uint8Array(await readFile(html)));
  const sorted = Object.fromEntries(Object.entries(resolutions).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  return { files, root: vroot, lock: { format: PAGE_LOCK_FORMAT, resolutions: sorted } };
}

/** The page's public `configuration.json` (what the kit's buildTemplatePage writes). */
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

/**
 * Plan and run a page's pinned build for `commitFiles` (the committed page folder, `Map<path,
 * bytes>`): stores `deps`, `lock` and the builder descriptor in `cas`, and returns the derivation
 * fields for `repo.derivation()` plus the built files and their `treeRoot`. Each page file the
 * bundler reads must be committed byte for byte.
 */
export async function pinnedPageBuild({ cas, commitFiles, mode, collect, params }) {
  const { encodeTreeNode, putBlobDag } = await kernel();
  const { esbuild, descriptor, ref: fn } = await loadPageBuilder();
  await cas.put(descriptor, [], 'public');
  const files = new Map([...commitFiles].map(([path, bytes]) => [`page/${path}`, bytes]));
  let lock = null, inputs = {};
  const full = { protocol: PAGE_BUILD_PROTOCOL, mode, ...params };
  if (mode === 'bundle') {
    const collected = await collectPageBuild({ esbuild, ...collect });
    full.root = collected.root;
    const deps = {};
    for (const [path, bytes] of collected.files) {
      if (path.startsWith('page/')) {
        const committed = files.get(path);
        if (!committed || Buffer.compare(Buffer.from(committed), Buffer.from(bytes)) !== 0) {
          throw failure('page_build_uncommitted', `The build reads ${path.slice(5)}, which is not committed as it is on disk.`);
        }
        continue;
      }
      files.set(path, bytes);
      deps[path] = casRef((await putBlobDag(cas, bytes, 'public')).hash);
    }
    const tree = encodeTreeNode({ format: 'chronolog-tree/v1', entries: deps });
    lock = collected.lock;
    inputs = {
      deps: casRef(await cas.put(tree.bytes, tree.links, 'public')),
      lock: casRef((await putBlobDag(cas, encoder.encode(sortedJson(lock)), 'public')).hash),
    };
  }
  const built = await runPageBuild({ files, lock, params: full }, { esbuild });
  return { fn, params: full, inputs, files: built, treeRoot: await putOutputTree(cas, built) };
}
