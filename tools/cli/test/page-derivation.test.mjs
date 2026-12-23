import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { join } from 'node:path';
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { parseCasRef } from '@chronolog/peer-session/kernel';
import { buildPageDirectory, collectPageBuild, createPageBuildRunner, loadPageBuilder, pinnedPageBuild, preparePageBuild, runPreparedBuild } from '../lib/page-derivation.mjs';
import { onProgress } from '../lib/progress.mjs';
import { INSTANCE_FORMAT, copyTemplateToPage, pageSource } from '../lib/template-registry.mjs';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

// The pinned esbuild-wasm ships with @chronolog/pack.
const builder = await loadPageBuilder();

/** A workspace: a page with a local module, an npm package, a kit import, WASM and a lazy chunk. */
function workspace(root) {
  const page = join(root, 'pages', 'demo');
  mkdirSync(join(page, 'lib'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'left-pad'), { recursive: true });
  mkdirSync(join(root, 'shared', 'helpers'), { recursive: true });
  writeFileSync(join(page, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>{{title}}</title></head><body></body></html>\n');
  writeFileSync(join(page, 'page.mjs'), "import { pad } from 'left-pad';\nimport { label } from './lib/label.mjs';\nimport wasm from './lib/tiny.wasm';\ndocument.title = pad(label, 8) + wasm;\nexport const later = () => import('./lib/lazy.mjs');\n");
  writeFileSync(join(page, 'lib', 'label.mjs'), "export const label = 'demo';\n");
  writeFileSync(join(page, 'lib', 'lazy.mjs'), "export const lazy = 42;\n");
  writeFileSync(join(page, 'lib', 'tiny.wasm'), Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  writeFileSync(join(page, 'worker.mjs'), "import { serve } from '@tendriller/kit/helpers/serve';\nserve();\n");
  writeFileSync(join(root, 'shared', 'helpers', 'serve.mjs'), 'export function serve() { globalThis.ready = true; }\n');
  writeFileSync(join(root, 'node_modules', 'left-pad', 'package.json'), '{"name":"left-pad","version":"1.0.0","main":"index.js"}\n');
  writeFileSync(join(root, 'node_modules', 'left-pad', 'index.js'), 'exports.pad = (s, n) => String(s).padStart(n);\n');
  writeFileSync(join(root, 'package.json'), '{"name":"ws","private":true}\n');
  return page;
}

const PAGE_FILES = ['index.html', 'page.mjs', 'worker.mjs', 'lib/label.mjs', 'lib/lazy.mjs', 'lib/tiny.wasm'];
const params = { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: { applicationId: 'a'.repeat(64), page_url: 'https://demo.example/' }, html: { params: { title: 'Demo' }, pageName: 'Demo' } };

const scratchCas = () => new ContentAddressedStore({ store: new MemoryBytesStore() });

/** Run the pinned build of pages/demo in `root`, recording its inputs in a fresh store. */
async function buildIn(root) {
  const page = workspace(root);
  const commitFiles = new Map(PAGE_FILES.map(path => [path, new Uint8Array(readFileSync(join(page, path)))]));
  const cas = scratchCas();
  const build = await pinnedPageBuild({
    cas, commitFiles, mode: 'bundle', params,
    collect: { workspaceRoot: root, pageDir: page, rootDir: page, entry: 'page.mjs', workerEntry: 'worker.mjs', sharedDir: join(root, 'shared') },
  });
  return { cas, build, commitFiles };
}

/**
 * A verifier's re-derivation: from a fresh store holding only the build's recorded inputs (`deps`
 * and `lock`, copied with their link graphs) and the committed source files.
 */
async function rederive(from, build, commitFiles) {
  const to = scratchCas();
  const copy = async hash => {
    if (to.hasSync(hash, 'public')) return;
    const node = await from.get(hash, 'public');
    for (const link of node.links) await copy(link);
    await to.put(node.bytes, node.links, 'public');
  };
  for (const ref of Object.values(build.inputs)) await copy(parseCasRef(ref));
  const runner = createPageBuildRunner({ esbuild: builder.esbuild, readSource: async () => commitFiles });
  return runner({ params: build.params }, { source: null, ...build.inputs }, to, 'public');
}

/** The page runner narrows the node's params itself, which its type does not show the evaluator.
 * @param {ReturnType<typeof import('../lib/runtime-bundle.mjs').createRuntimePageRunner>} runner */
const asRunner = runner => /** @type {NonNullable<Parameters<typeof import('@chronolog/peer-session/kernel').evaluateDerivation>[0]['runners']['wasi-cas-v1']>[string]} */ (/** @type {unknown} */ (runner));

test('a page build from the same commit is byte-identical in another folder and re-derives from its recorded inputs alone', async () => {
  const a = ownedTempDir('tendril-build-a-'), b = ownedTempDir('other-place-');
  try {
    const first = await buildIn(a);
    const second = await buildIn(join(b, 'nested', 'workspace'));
    assert.equal(first.build.treeRoot, second.build.treeRoot, 'identical treeRoot');
    assert.deepEqual(first.build.inputs, second.build.inputs, 'identical recorded inputs');
    assert.equal(first.build.fn, second.build.fn);
    const files = [...first.build.files.keys()];
    for (const expected of ['index.html', 'page.mjs', 'worker.mjs', 'configuration.json', 'tendriller-boot.json']) assert.ok(files.includes(expected), expected);
    assert.ok(files.some(path => /^assets\/tiny-.*\.wasm$/u.test(path)), 'the WASM asset is emitted');
    assert.ok(files.some(path => path.startsWith('chunks/')), 'the lazy import is a chunk');
    assert.match(new TextDecoder().decode(first.build.files.get('index.html')), /modulepreload.*<title>Demo<\/title>/su);
    assert.equal(await rederive(first.cas, first.build, first.commitFiles), first.build.treeRoot, 'a verifier holding only the inputs derives the published tree');
  } finally {
    rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true });
  }
});

/** A page folder's regular files, as its commit holds them. */
function folderFiles(dir, prefix = '', out = new Map()) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.isDirectory()) folderFiles(join(dir, item.name), `${prefix}${item.name}/`, out);
    else out.set(prefix + item.name, new Uint8Array(readFileSync(join(dir, item.name))));
  }
  return out;
}

test('a template builds to the same bytes under the same names whether a page follows it (page new --template, the official pages) or copies it (setup.mjs)', async () => {
  const root = ownedTempDir('tendril-build-t-');
  try {
    // The fixture page's source as a workspace template
    const fixture = workspace(root), template = join(root, 'templates', 'demo');
    mkdirSync(join(template, 'lib'), { recursive: true });
    for (const path of PAGE_FILES) writeFileSync(join(template, path), readFileSync(join(fixture, path)));
    // A declarative page source (tendril.json + domain.mjs), as templates are
    writeFileSync(join(template, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'demo' }));
    writeFileSync(join(template, 'domain.mjs'), 'export const imports = {}; export const topics = {};\n');
    writeFileSync(join(template, 'template.json'), JSON.stringify({ format: 'tendriller-template/v1', name: 'demo', version: '1.0.0', title: 'Demo', description: 'A test template.',
      params: { title: { type: 'string', default: 'Demo' } }, page: { name: '{{title}}' } }));
    rmSync(fixture, { recursive: true, force: true });
    // One page follows it, one copies it as setup.mjs does
    const official = join(root, 'pages', 'template-demo');
    mkdirSync(official, { recursive: true });
    writeFileSync(join(official, 'instance.json'), JSON.stringify({ format: INSTANCE_FORMAT, template: 'demo', templateVersion: '1.0.0', params: { title: 'Demo' } }));
    await copyTemplateToPage(root, 'mine', 'demo', { params: { title: 'Demo' } });
    const sources = { official: await pageSource(root, 'template-demo'), copied: await pageSource(root, 'mine') };
    assert.equal(sources.official.kind, 'instance');
    assert.equal(sources.copied.directory, join(root, 'pages', 'mine'));

    for (const runtime of [{}, { sharedRuntime: true, runtimeGroups: 1 }]) {
      const builds = {};
      for (const [name, slug] of [['official', 'template-demo'], ['copied', 'mine']]) {
        const pageDir = join(root, 'pages', slug), cas = scratchCas(), commitFiles = folderFiles(pageDir);
        builds[name] = { cas, commitFiles, build: await pinnedPageBuild({ cas, commitFiles, mode: 'bundle', params: { ...params, ...runtime },
          collect: { workspaceRoot: root, pageDir, rootDir: sources[name].directory, entry: 'page.mjs', workerEntry: 'worker.mjs', sharedDir: join(root, 'shared') } }) };
      }
      const [a, b] = [builds.official.build.files, builds.copied.build.files];
      assert.ok([...a.keys()].some(path => /^(?:chunks\/|runtime-)/u.test(path)), 'the build has hashed chunk names');
      assert.deepEqual([...a.keys()].sort(), [...b.keys()].sort(), 'the same names');
      for (const [path, bytes] of a) assert.equal(Buffer.compare(Buffer.from(bytes), Buffer.from(b.get(path))), 0, `the same bytes: ${path}`);
      assert.equal(builds.official.build.treeRoot, builds.copied.build.treeRoot);
      // The instance's template files are recorded inputs: a verifier derives its tree from them
      assert.equal(await rederive(builds.official.cas, builds.official.build, builds.official.commitFiles), builds.official.build.treeRoot);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a page with no build step is a pinned copy of its committed files', async () => {
  const cas = scratchCas();
  const commitFiles = new Map([['index.html', new TextEncoder().encode('<p>static</p>\n')], ['style.css', new TextEncoder().encode('p{}\n')]]);
  const build = await pinnedPageBuild(fake({ cas, commitFiles, mode: 'copy', params: { root: 'page' } }));
  assert.deepEqual([...build.files.keys()], ['index.html', 'style.css']);
  assert.equal(await rederive(cas, build, commitFiles), build.treeRoot);
});

test('a page build that reads an uncommitted page file is refused', async () => {
  const root = ownedTempDir('tendril-build-u-');
  try {
    const page = workspace(root);
    const commitFiles = new Map(PAGE_FILES.filter(p => p !== 'lib/label.mjs').map(path => [path, new Uint8Array(readFileSync(join(page, path)))]));
    await assert.rejects(pinnedPageBuild({ cas: scratchCas(), commitFiles, mode: 'bundle', params,
      collect: { workspaceRoot: root, pageDir: page, rootDir: page, entry: 'page.mjs', workerEntry: 'worker.mjs', sharedDir: join(root, 'shared') } }),
    (/** @type {Error & { code?: string, status?: number }} */ error) => error.code === 'page_build_uncommitted');
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('tendril page build (native esbuild) writes the bytes the pinned esbuild-wasm derives', async () => {
  const root = ownedTempDir('tendril-build-n-');
  try {
    const page = workspace(root);
    // The workspace installs the pinned esbuild version natively, as `npm ci` does.
    symlinkSync(dirname(createRequire(import.meta.url).resolve('esbuild/package.json')), join(root, 'node_modules', 'esbuild'));
    const pageFiles = new Map(PAGE_FILES.map(path => [path, new Uint8Array(readFileSync(join(page, path)))]));
    const collect = { workspaceRoot: root, pageDir: page, rootDir: page, entry: 'page.mjs', workerEntry: 'worker.mjs', sharedDir: join(root, 'shared') };
    const prepared = await preparePageBuild({ pageFiles, mode: 'bundle', params, collect });
    const pinned = await runPreparedBuild(prepared);
    const fast = await runPreparedBuild(prepared, { engine: 'fast', workspaceRoot: root });
    assert.deepEqual([...fast.keys()], [...pinned.keys()]);
    for (const [path, bytes] of pinned) assert.equal(Buffer.compare(Buffer.from(fast.get(path)), Buffer.from(bytes)), 0, path);
    const out = join(root, 'dist');
    await buildPageDirectory(fake({ workspaceRoot: root, pageDir: page, output: out, params, sharedDir: join(root, 'shared') }));
    for (const [path, bytes] of pinned) assert.equal(Buffer.compare(readFileSync(join(out, path)), Buffer.from(bytes)), 0, `dist/${path}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('declared standalone modules and copied files (the call template\'s facets) are part of the pinned build and re-derive', async () => {
  const root = ownedTempDir('tendril-build-m-');
  try {
    const page = workspace(root);
    mkdirSync(join(page, 'facets'));
    writeFileSync(join(page, 'facets', 'stage.mjs'), "import { label } from '../lib/label.mjs';\nexport default () => label;\n");
    writeFileSync(join(page, 'facets.json'), '{"facets":["stage"]}\n');
    const paths = [...PAGE_FILES, 'facets/stage.mjs', 'facets.json'];
    const commitFiles = new Map(paths.map(path => [path, new Uint8Array(readFileSync(join(page, path)))]));
    const cas = scratchCas();
    const build = await pinnedPageBuild({ cas, commitFiles, mode: 'bundle', params: { ...params, modules: ['facets/stage.mjs'], copy: ['facets.json'] },
      collect: { workspaceRoot: root, pageDir: page, rootDir: page, entry: 'page.mjs', workerEntry: 'worker.mjs', sharedDir: join(root, 'shared') } });
    assert.match(new TextDecoder().decode(build.files.get('facets/stage.mjs')), /demo/);
    assert.equal(new TextDecoder().decode(build.files.get('facets.json')), '{"facets":["stage"]}\n');
    assert.equal(await rederive(cas, build, commitFiles), build.treeRoot);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('prebuilt SDK reopens from CAS and builds a Worker from source bytes alone after SDK removal', async () => {
  const { buildRuntimeBundle, readRuntimeBundle, buildRuntimePage, recordRuntimeBuild,
    createRuntimePageRunner, RUNTIME_PAGE_PROTOCOL } = await import('../lib/runtime-bundle.mjs');
  const root = ownedTempDir('tendril-sdk-');
  try {
    workspace(root);
    const cas = scratchCas(), spec = '@tendriller/kit/helpers/serve';
    const sdk = await buildRuntimeBundle({ cas, workspaceRoot: root, sharedDir: join(root, 'shared'), modules: [spec], esbuild: builder.esbuild });
    rmSync(join(root, 'shared'), { recursive: true });
    const runtime = await readRuntimeBundle(cas, sdk.treeRoot);
    const files = new Map([
      ['page/index.html', Buffer.from('<head></head>')],
      ['page/page.mjs', Buffer.from('document.title="Hi"')],
      ['page/worker.mjs', Buffer.from("import {serve} from '@tendriller/kit/helpers/serve'; serve();")],
    ]);
    const inputs = { runtime, files, params: { ...params, root: 'page', protocol: RUNTIME_PAGE_PROTOCOL } };
    const page = await buildRuntimePage({ ...inputs, esbuild: builder.esbuild });
    assert.match(new TextDecoder().decode(page.get('worker.mjs')), /\.\/runtime\/sdk-0\.mjs/u);
    assert.deepEqual(page.get('runtime/sdk-0.mjs'), sdk.files.get('runtime/sdk-0.mjs'));
    const { evaluateDerivation } = await import('@chronolog/peer-session/kernel');
    const { putOutputTree } = await import('../lib/page-derivation.mjs');
    const { drvRef, builderRef } = await recordRuntimeBuild(cas, inputs);
    const replay = await evaluateDerivation({ cas, drvRefOrHash: drvRef, runners: { 'wasi-cas-v1': { [builderRef]: asRunner(createRuntimePageRunner()) } } });
    assert.equal(replay.outputRef, await putOutputTree(scratchCas(), page));
    await assert.rejects(readRuntimeBundle(scratchCas(), sdk.treeRoot), { code: 'runtime_tree_mismatch' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('public SDK builds pin nested HTML, TypeScript and Worker inputs with flat output URLs on replay', async () => {
  const [source, { buildPublicSnapshot }, { createRuntimePageRunner, recordRuntimeBuild },
    { evaluateDerivation }, { putOutputTree }] = await Promise.all([
    import('@tendriller/core/source'), import('../lib/sandbox-build.mjs'), import('../lib/runtime-bundle.mjs'),
    import('@chronolog/peer-session/kernel'), import('../lib/page-derivation.mjs'),
  ]);
  const cas = scratchCas();
  const files = new Map([
    ['importmap.json', Buffer.from(JSON.stringify({ imports: { '@tendriller/kit': './runtime/sdk.mjs' } }))],
    ['runtime/sdk.mjs', Buffer.from('export const syncState = "nested";')],
  ]);
  const sdk = { files, imports: { '@tendriller/kit': './runtime/sdk.mjs' }, treeRoot: await putOutputTree(cas, files) };
  const manifest = { format: 'tendriller-page/v1', name: 'sample',
    entry: 'src/main.ts', worker: 'src/worker/start.ts', html: 'views/shell.html' };
  const commitFiles = new Map();
  const put = (path, text) => commitFiles.set(path, { bytes: Buffer.from(text) });
  put('tendril.json', JSON.stringify(manifest));
  put('index.html', 'unused');
  put(manifest.html, '<head><title>{{pageName}}</title></head><script type="module" src="./page.mjs"></script>');
  put(manifest.entry, 'import { syncState } from "@tendriller/kit"; document.title = syncState;');
  put(manifest.worker, 'import { value } from "../data.ts"; import { syncState } from "@tendriller/kit"; postMessage(syncState + value);');
  put('src/data.ts', 'export const value: number = 42;');
  const context = { page: { applicationId: 'abc', name: 'Nested', id: 'id', pageUrl: 'https://sample.example/' },
    signer: { publicKey: 'key' }, readPrivate: async () => ({ applicationId: 'abc', publisherKey: 'key' }), service: 'https://example/' };
  const snapshot = { source, context: /** @type {import('../lib/workspace.mjs').PageContext} */ (fake(context)), commitFiles, runtime: async () => sdk };
  const { built, inputs } = await buildPublicSnapshot(snapshot);
  assert.match(Buffer.from(built.get('index.html')).toString(), /<title>Nested<\/title>/u);
  for (const path of ['page.mjs', 'worker.mjs']) assert.match(Buffer.from(built.get(path)).toString(), /\.\/runtime\/sdk\.mjs/u);
  const unknown = new Map(commitFiles).set(manifest.entry, { bytes: Buffer.from('import { mountDevices } from "@tendriller/kit"; mountDevices();') });
  await assert.rejects(buildPublicSnapshot({ ...snapshot, commitFiles: unknown }), { code: 'kit_import_unknown', message: /^page\.mjs imports mountDevices from/u });
  assert.equal(built.has(manifest.html), false);
  assert.equal(inputs.files.get('page/index.html').toString(), 'unused');
  const { drvRef, builderRef } = await recordRuntimeBuild(cas, inputs);
  const replay = await evaluateDerivation({ cas, drvRefOrHash: drvRef, runners: { 'wasi-cas-v1': { [builderRef]: asRunner(createRuntimePageRunner()) } } });
  assert.equal(replay.outputRef, await putOutputTree(scratchCas(), built));
  await assert.rejects(buildPublicSnapshot({ ...snapshot, wasm: /** @type {any} a deliberately empty executor */ ({}) }), { code: 'page_build_unsupported' });
  for (const [key, path, code] of [
    ['entry', '../outside.ts', 'source_path_invalid'], ['worker', '/src/main.ts', 'page_build_unsupported'],
    ['entry', 'src/data.json', 'page_build_unsupported'], ['html', 'views/missing.html', 'page_build_entry_missing'],
  ]) {
    put('tendril.json', JSON.stringify({ ...manifest, [key]: path }));
    await assert.rejects(buildPublicSnapshot(snapshot), { code });
  }
});

test('collecting a page and its Worker resolves each import once per directory, locks both graphs and reports progress', async () => {
  const root = ownedTempDir('tendril-build-c-');
  const events = [], stop = onProgress(event => events.push(event));
  try {
    const page = join(root, 'pages', 'shared-graph');
    mkdirSync(join(page, 'lib'), { recursive: true });
    mkdirSync(join(root, 'node_modules', 'left-pad'), { recursive: true });
    writeFileSync(join(page, 'index.html'), '<!doctype html><html><head></head><body></body></html>\n');
    // The page and its Worker share their graph, as a page and its Worker share the session SDK
    writeFileSync(join(page, 'page.mjs'), "import { pad } from 'left-pad';\nimport { label } from './lib/label.mjs';\nimport { more } from './lib/more.mjs';\ndocument.title = pad(label + more, 9);\n");
    writeFileSync(join(page, 'worker.mjs'), "import { pad } from 'left-pad';\nimport { label } from './lib/label.mjs';\nself.ready = pad(label, 9);\n");
    writeFileSync(join(page, 'lib', 'label.mjs'), "import { pad } from 'left-pad';\nexport const label = pad('demo', 5);\n");
    writeFileSync(join(page, 'lib', 'more.mjs'), "import { pad } from 'left-pad';\nexport const more = pad('more', 5);\n");
    writeFileSync(join(root, 'node_modules', 'left-pad', 'package.json'), '{"name":"left-pad","version":"1.0.0","main":"index.js"}\n');
    writeFileSync(join(root, 'node_modules', 'left-pad', 'index.js'), 'exports.pad = (s, n) => String(s).padStart(n);\n');
    writeFileSync(join(root, 'package.json'), '{"name":"ws","private":true}\n');
    // The pinned esbuild-wasm, counting the resolutions the collection asks of it
    const asked = [];
    const counting = { ...builder.esbuild, build: options => builder.esbuild.build({ ...options, plugins: options.plugins.map(plugin => ({ ...plugin, setup(build) {
      const resolve = build.resolve.bind(build);
      build.resolve = (path, opts) => { if (opts?.pluginData?.collect) asked.push(`${opts.resolveDir}\0${opts.kind}\0${path}`); return resolve(path, opts); };
      return plugin.setup(build);
    } })) }) };
    const collected = await collectPageBuild(fake({ esbuild: counting, workspaceRoot: root, pageDir: page, rootDir: page, entry: 'page.mjs', workerEntry: 'worker.mjs' }));
    // left-pad from pages/shared-graph and from its lib/, ./lib/label.mjs and ./lib/more.mjs: each asked once
    assert.deepEqual(asked.toSorted(), [...new Set(asked)].toSorted(), 'no resolution is asked twice');
    assert.equal(asked.length, 4);
    const r = collected.lock.resolutions;
    for (const importer of ['page/page.mjs', 'page/worker.mjs', 'page/lib/label.mjs', 'page/lib/more.mjs']) {
      assert.equal(r[`${importer}\0left-pad`], 'node_modules/left-pad/index.js', importer);
    }
    assert.equal(r['page/worker.mjs\0./lib/label.mjs'], 'page/lib/label.mjs');
    assert.ok(events.some(event => event.step === 'build:collect' && event.modules >= 1), 'the collection reports progress');
  } finally { stop(); rmSync(root, { recursive: true, force: true }); }
});

// A package that ships a module and its declarations (`x.mjs`, `x.d.mts`), and a tsconfig beside the
// kit that maps the package's subpath to the declarations, as the type-checking project docs/tutorial/tsconfig.json
// maps each `@tendriller/core/*` export. esbuild applies a tsconfig's `paths` to JavaScript importers too,
// so a collection that reads it resolved the import to `x.d.mts` ("No matching export in …sandbox-build.d.mts").
for (const [engine, esbuildOf] of /** @type {[string, () => Pick<typeof import('esbuild'), 'build'>][]} */ ([
  ['the pinned esbuild-wasm', () => builder.esbuild],
  ['the native esbuild', () => createRequire(import.meta.url)('esbuild')],
])) test(`a module with its declarations beside it resolves to the module at build time, whatever tsconfig sits beside the importer (${engine})`, async () => {
  const root = ownedTempDir('tendril-build-d-');
  const page = join(root, 'pages', 'typed');
  mkdirSync(page, { recursive: true });
  mkdirSync(join(root, 'node_modules', 'dual'), { recursive: true });
  mkdirSync(join(root, 'shared', 'helpers'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"name":"ws","private":true}\n');
  writeFileSync(join(root, 'node_modules', 'dual', 'package.json'), JSON.stringify({ name: 'dual', exports: { './sub': { types: './sub.d.mts', import: './sub.mjs' }, './plain': './plain.mjs' } }));
  for (const name of ['sub', 'plain']) {
    writeFileSync(join(root, 'node_modules', 'dual', `${name}.mjs`), `export const ${name} = '${name} module';\n`);
    writeFileSync(join(root, 'node_modules', 'dual', `${name}.d.mts`), `export declare const ${name}: string;\n`);
  }
  // The kit's type-checking project: each subpath through its declarations
  writeFileSync(join(root, 'shared', 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: {
    'dual/sub': ['../node_modules/dual/sub.d.mts'], 'dual/plain': ['../node_modules/dual/plain.d.mts'],
  } } }));
  writeFileSync(join(root, 'shared', 'helpers', 'typed.mjs'), "import { sub } from 'dual/sub';\nimport { plain } from 'dual/plain';\nimport { local } from './local.mjs';\nexport const text = [sub, plain, local].join(' + ');\n");
  writeFileSync(join(root, 'shared', 'helpers', 'local.mjs'), "export const local = 'local module';\n");
  writeFileSync(join(root, 'shared', 'helpers', 'local.d.mts'), 'export declare const local: string;\n');
  writeFileSync(join(page, 'page.mjs'), "import { text } from '@tendriller/kit/helpers/typed';\nimport { sub } from 'dual/sub';\ndocument.title = text + sub;\n");
  writeFileSync(join(page, 'worker.mjs'), "import { plain } from 'dual/plain';\nself.ready = plain;\n");
  writeFileSync(join(page, 'index.html'), '<!doctype html><html><head></head><body></body></html>\n');
  const collected = await collectPageBuild({ esbuild: (esbuildOf()), workspaceRoot: root, pageDir: page, rootDir: page, entry: 'page.mjs', workerEntry: 'worker.mjs', sharedDir: join(root, 'shared') });
  const resolutions = collected.lock.resolutions;
  assert.equal(resolutions['page/page.mjs\0dual/sub'], 'node_modules/dual/sub.mjs');
  assert.equal(resolutions['shared/helpers/typed.mjs\0dual/sub'], 'node_modules/dual/sub.mjs', 'the kit file beside the tsconfig resolves the export, not its declarations');
  assert.equal(resolutions['shared/helpers/typed.mjs\0dual/plain'], 'node_modules/dual/plain.mjs');
  assert.equal(resolutions['shared/helpers/typed.mjs\0./local.mjs'], 'shared/helpers/local.mjs');
  assert.deepEqual(Object.values(resolutions).filter(path => /\.d\.[cm]?ts$/u.test(path)), [], 'no import resolves to a declaration file');
  // The pinned build of the collection bundles the modules, not their declarations
  const pageFiles = new Map(['page.mjs', 'worker.mjs', 'index.html'].map(path => [path, new Uint8Array(readFileSync(join(page, path)))]));
  const prepared = await preparePageBuild({ pageFiles, mode: 'bundle', params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: { applicationId: 'a'.repeat(64), page_url: 'https://typed.example/' }, html: { params: {}, pageName: 'Typed' } },
    collect: { workspaceRoot: root, pageDir: page, rootDir: page, entry: 'page.mjs', workerEntry: 'worker.mjs', sharedDir: join(root, 'shared') } });
  const built = await runPreparedBuild(prepared);
  const bundle = new TextDecoder().decode(built.get('page.mjs'));
  for (const text of ['sub module', 'plain module', 'local module']) assert.ok(bundle.includes(text), `${text} is in the page`);
});
