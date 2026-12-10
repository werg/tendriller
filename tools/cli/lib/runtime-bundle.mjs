// Build the SDK once on a trusted builder, then mount its tree on any number of page builds.
// No page-supplied specifier ever reaches the host package resolver.
import { posix, resolve, relative, sep, join } from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
export { createWasmPageExecutor } from './wasm-page-build.mjs';
import { loadPageBuilder, putOutputTree, runRuntimePageBuild, RUNTIME_PAGE_PROTOCOL } from './page-derivation.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const fail = (code, message) => Object.assign(Error(message), { code });
export { RUNTIME_PAGE_PROTOCOL };
const MAP = 'importmap.json';
const SDK = /^@(?:tendriller\/(?:core|kit)|chronolog\/peer-session)(?:\/[A-Za-z0-9_-]+)*$/u;
const RUNTIME_FILE = /^runtime\/[A-Za-z0-9_.-]+\.(?:mjs|wasm|css)$/u;
const loaders = new Map([
  ['.mjs', 'js'], ['.js', 'js'], ['.ts', 'ts'], ['.tsx', 'tsx'], ['.jsx', 'jsx'],
  ['.json', 'json'], ['.css', 'css'], ['.wasm', 'file'], ['.txt', 'text'],
]);
const defaultModules = [
  '@chronolog/peer-session/browser', '@tendriller/core/browser-owner',
  '@tendriller/kit', '@tendriller/kit/helpers/page-worker',
];

// Export the public tree for air-gapped builders. Refuse to overwrite any existing directory.
export async function exportRuntimeBundle(directory, runtime) {
  describeRuntime(runtime.files);
  await mkdir(directory);
  await mkdir(join(directory, 'runtime'));
  for (const [path, bytes] of runtime.files) await writeFile(join(directory, path), bytes, { flag: 'wx' });
  return runtime.treeRoot;
}

/** An SDK mirror alone is insufficient. Check its complete public CAS tree against a trusted pin. */
export async function loadRuntimeDirectory(directory, treeRoot) {
  if (!/^cas:sha256-[a-f0-9]{64}$/u.test(treeRoot)) throw fail('runtime_pin_required', 'Set TENDRIL_SDK_TREE to the approved SDK treeRoot.');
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

/** Only a trusted SDK builder calls this. `modules` is the explicit set of allowed bare imports. */
export async function buildRuntimeBundle({ cas, workspaceRoot, modules = defaultModules, esbuild, sharedDir } = {}) {
  const root = resolve(workspaceRoot);
  const specs = [...new Set(modules)].sort();
  if (!specs.length || specs.some(spec => typeof spec !== 'string' || !SDK.test(spec))) {
    throw fail('invalid_runtime_module', 'Supply explicit SDK module names.');
  }
  const outdir = resolve(root, 'runtime');
  const entries = {}, imports = {};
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
    plugins: [{ name: 'tendriller-runtime', setup(build) {
      build.onResolve({ filter: /^node:/ }, args => args.kind === 'dynamic-import'
        ? { path: args.path, external: true } : undefined);
      if (kit) build.onResolve({ filter: /^@tendriller\/kit(?:\/|$)/ }, args => {
        const sub = args.path === '@tendriller/kit' ? 'index' : args.path.slice('@tendriller/kit/'.length);
        const candidates = [sub + '.mjs', sub + '/index.mjs', ...(sub === 'starter-bar' ? ['ui/public-starter-bar.mjs'] : [])];
        const path = candidates.map(p => resolve(kit, p)).find(existsSync);
        return path ? { path } : undefined;
      });
    } }],
  });
  const files = new Map(result.outputFiles.map(({ path, contents }) => [relative(root, path).split(sep).join('/'), contents]));
  files.set(MAP, encoder.encode(JSON.stringify({ imports }) + '\n'));
  const runtime = describeRuntime(files);
  return { ...runtime, treeRoot: await putOutputTree(cas, files) };
}

/** Reopen a pinned public SDK tree once per executor. Never fall back to its private CAS. */
export async function readRuntimeBundle(cas, treeRoot) {
  const { computeCasHash, computeBlobDagHash, decodeTreeNode, parseCasRef, readBlobDag } = await import('@chronolog/peer-session/kernel');
  const hash = parseCasRef(treeRoot);
  const node = await cas.get(hash, 'public');
  if (!node || computeCasHash(node.bytes, node.links) !== hash) throw fail('runtime_tree_mismatch', treeRoot);
  const entries = Object.entries(decodeTreeNode(node.bytes).entries);
  const files = new Map();
  for (let start = 0; start < entries.length; start += 8) {
    const batch = await Promise.all(entries.slice(start, start + 8).map(async ([path, ref]) => {
      if (path !== MAP && !RUNTIME_FILE.test(path)) throw fail('invalid_runtime_file', path);
      const expected = parseCasRef(ref);
      const bytes = await readBlobDag(cas, expected, 'public');
      if (!bytes || computeBlobDagHash(bytes) !== expected) throw fail('runtime_blob_mismatch', path);
      return [path, bytes];
    }));
    for (const [path, bytes] of batch) files.set(path, bytes);
  }
  return { ...describeRuntime(files), treeRoot };
}

/** A closed, in-memory loader for the page graph. No filesystem fallback, even on a miss. */
export function pageRuntimePlugin(files, imports) {
  return { name: 'tendriller-runtime-page', setup(build) {
    build.onResolve({ filter: /.*/ }, args => {
      if (args.kind === 'entry-point') return { namespace: 'page', path: args.path };
      if (Object.hasOwn(imports, args.path)) return { path: imports[args.path], external: true };
      if (/^\.{1,2}\//u.test(args.path)) {
        const path = posix.join(posix.dirname(args.importer), args.path);
        if (path.startsWith('page/') && files.has(path)) return { namespace: 'page', path };
      }
      return { errors: [{ text: 'Missing page or pinned SDK module: ' + args.path }] };
    });
    build.onLoad({ filter: /.*/, namespace: 'page' }, args => {
      const contents = files.get(args.path);
      const ext = posix.extname(args.path);
      const loader = loaders.get(ext);
      if (!contents || !loader) return { errors: [{ text: 'Unsupported page input: ' + args.path }] };
      return { contents, loader };
    });
  } };
}

/** Compile only the page graph. Injected SDK files stay byte-identical across page edits. */
export async function buildRuntimePage({ runtime, files, params, esbuild }) {
  if ((params.modules ?? []).length || params.root !== 'page') {
    throw fail('runtime_page_layout', 'Use a flat page/ mount without standalone modules.');
  }
  const { imports } = describeRuntime(runtime.files);
  const built = await runRuntimePageBuild({ files, params, imports,
    plugin: vfs => pageRuntimePlugin(vfs, imports), esbuild: esbuild ?? (await loadPageBuilder()).esbuild });
  for (const [path, bytes] of runtime.files) {
    if (built.has(path)) throw fail('runtime_collision', path);
    built.set(path, bytes);
  }
  return built;
}
