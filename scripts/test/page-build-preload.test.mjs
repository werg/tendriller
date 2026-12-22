// The pinned page build preloads only what the document's main module graph needs first.
import test from 'node:test';
import { validatePageManifest } from '../../contract/source.mjs';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildPageDirectory, pageBootHints, pageStartupReport } from '../../tools/cli/lib/page-derivation.mjs';
import { ownedTempDir } from './helpers/temp-dir.mjs';

/** Build `src` (the page folder) of workspace `dir` into `out` with the one pinned page build. */
const buildPage = (dir, src, out) => buildPageDirectory(/** @type {any} */ ({ workspaceRoot: dir, pageDir: src, output: out, params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: {} } }));

test('index.html preloads configuration.json, page.mjs and its first-level imports, never the Worker graph or WASM; the boot hints add worker.mjs and its WASM', async () => {
  const dir = ownedTempDir('page-build-');
  try {
    const src = join(dir, 'src'), out = join(dir, 'dist');
    await mkdir(src); await mkdir(out);
    const files = {
      // `shared.mjs` is imported by page.mjs and its lazy chunk, so it becomes a first-level chunk;
      // `deep.mjs` is shared by the lazy chunks only, so it is not on the document's first path.
      'page.mjs': "import { shared } from './shared.mjs'; shared(); document.onclick = () => import('./lazy.mjs'); globalThis.later = () => import('./lazier.mjs');",
      'shared.mjs': "export const shared = () => 'shared';",
      'lazy.mjs': "import { shared } from './shared.mjs'; import { deep } from './deep.mjs'; export default shared() + deep();",
      'lazier.mjs': "import { deep } from './deep.mjs'; export default deep();",
      'deep.mjs': "export const deep = () => 'deep';",
      'worker.mjs': "import wasm from './engine.wasm'; import { helper } from './helper.mjs'; helper(wasm); import('./worker-lazy.mjs');",
      'helper.mjs': "export const helper = value => value;",
      'worker-lazy.mjs': "import { helper } from './helper.mjs'; export default helper(1);",
      'engine.wasm': new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
    };
    for (const [name, body] of Object.entries(files)) await writeFile(join(src, name), body);
    await writeFile(join(src, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body></body></html>');
    await buildPage(dir, src, out);
    const html = await readFile(join(out, 'index.html'), 'utf8');
    const hints = [...html.matchAll(/<link rel="([^"]+)" href="\.\/([^"]+)"[^>]*>/g)].map(([, rel, href]) => ({ rel, href }));
    assert.deepEqual(hints[0], { rel: 'preload', href: 'configuration.json' });
    const modules = hints.filter(hint => hint.rel === 'modulepreload').map(hint => hint.href);
    assert.equal(modules[0], 'page.mjs');
    assert.equal(modules.length, 2, `page.mjs and one first-level chunk: ${modules.join(', ')}`);
    assert.match(modules[1], /^chunks\/.+\.mjs$/);
    assert.match(await readFile(join(out, modules[1]), 'utf8'), /shared/);
    assert.equal(hints.length, 3, `no other hints: ${JSON.stringify(hints)}`);
    assert.ok(!hints.some(hint => /worker|\.wasm$/.test(hint.href)), 'no Worker module or WASM preload');
    // The boot hints the host sends as Link headers and the runtime starts the Worker from.
    const boot = JSON.parse(await readFile(join(out, 'tendriller-boot.json'), 'utf8'));
    assert.equal(boot.format, 'tendriller-boot/v1');
    assert.equal(boot.document, 'index.html');
    assert.equal(boot.configuration, 'configuration.json');
    assert.deepEqual(boot.modules, modules);
    assert.equal(boot.worker, 'worker.mjs');
    assert.equal(boot.wasm.length, 1);
    assert.match(boot.wasm[0], /^assets\/engine-.+\.wasm$/);
    // The Worker's first module wave, preloaded by the host so it downloads beside the document's:
    // worker.mjs first, then its static chunk (helper.mjs, shared with the lazy chunk), never its lazy code.
    assert.equal(boot.workerModules[0], 'worker.mjs');
    assert.equal(boot.workerModules.length, 2, `worker.mjs and its static chunk: ${boot.workerModules.join(', ')}`);
    assert.match(boot.workerModules[1], /^chunks\/.+\.mjs$/);
    assert.match(await readFile(join(out, boot.workerModules[1]), 'utf8'), /=>/);
    const lazy = /import\(\s*["']\.\/([^"']+)["']\s*\)/.exec(await readFile(join(out, 'worker.mjs'), 'utf8'))?.[1];
    assert.ok(lazy, 'worker.mjs keeps its lazy import');
    assert.ok(!boot.workerModules.includes(lazy), `the lazy chunk ${lazy} is not preloaded`);
    const compact = join(dir,'compact');
    await mkdir(compact);
    await buildPageDirectory(/** @type {any} */ ({workspaceRoot:dir,pageDir:src,output:compact,
      params:{entry:'page.mjs',workerEntry:'worker.mjs',configuration:{},compactWorker:true}}));
    const bundled = JSON.parse(await readFile(join(compact,'tendriller-boot.json'),'utf8'));
    assert.deepEqual(bundled.workerModules,['worker.mjs']);
    assert.equal(bundled.modules.length,2);
    assert.throws(() => validatePageManifest({ format: 'tendriller-page/v1', name: 'demo', compactPage: 'false' }), /boolean/);
    const /** @type {any} */ { compactPage } = validatePageManifest({ format: 'tendriller-page/v1', name: 'demo', compactPage: true });
    const flat = join(dir,'flat');
    await mkdir(flat);
    await buildPageDirectory(/** @type {any} */ ({workspaceRoot:dir,pageDir:src,output:flat,
      params:{entry:'page.mjs',workerEntry:'worker.mjs',configuration:{},compactPage,compactWorker:true}}));
    const flatBoot=JSON.parse(await readFile(join(flat,'tendriller-boot.json'),'utf8'));
    assert.deepEqual(flatBoot.modules,['page.mjs']);
    assert.deepEqual(flatBoot.workerModules,['worker.mjs']);
    assert.match(await readFile(join(flat,'page.mjs'),'utf8'),/deep/);
    assert.doesNotMatch(await readFile(join(flat,'index.html'),'utf8'),/chunks\//);
    assert.doesNotMatch(await readFile(join(compact,'worker.mjs'),'utf8'), /import\(/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the Worker loads the session packages\' lazy chunks with its first wave; its own lazy code stays lazy', async () => {
  const dir = ownedTempDir('page-build-');
  try {
    const src = join(dir, 'src'), out = join(dir, 'dist'), pkg = join(dir, 'node_modules/@chronolog/fake');
    await mkdir(pkg, { recursive: true }); await mkdir(src);
    const files = {
      'page.mjs': "document.title = 'page';",
      'worker.mjs': "import { open } from '@chronolog/fake'; self.open = open; self.later = () => import('./own-lazy.mjs');",
      'own-lazy.mjs': "export default 'own';",
      '../node_modules/@chronolog/fake/package.json': JSON.stringify({ name: '@chronolog/fake', type: 'module', exports: { '.': './index.mjs' } }),
      '../node_modules/@chronolog/fake/index.mjs': "export const open = async () => (await import('./runtime.mjs')).run();",
      '../node_modules/@chronolog/fake/runtime.mjs': "import { helper } from './helper.mjs'; export const run = () => helper('session runtime');",
      '../node_modules/@chronolog/fake/helper.mjs': "export const helper = value => value;",
    };
    for (const [name, body] of Object.entries(files)) await writeFile(join(src, name), body);
    await writeFile(join(src, 'index.html'), '<!doctype html><html><head><style>/* big comment */\n  .desktop-shell {\n    display: grid;\n    gap: 12px;\n    padding: 16px;\n  }\n</style></head><body></body></html>');
    await buildPage(dir, src, out);
    const worker = await readFile(join(out, 'worker.mjs'), 'utf8');
    const statics = [...worker.matchAll(/import\s*"\.\/([^"]+)"/g)].map(match => match[1]);
    assert.equal(statics.length, 1, `one eager session chunk: ${statics.join(', ')}`);
    assert.match(statics[0], /^chunks\/runtime-.+\.mjs$/);
    assert.match(await readFile(join(out, statics[0]), 'utf8'), /session runtime/);
    assert.match(worker, /import\("\.\/chunks\/own-lazy-[^"]+\.mjs"\)/, 'the page\'s own lazy module stays an import()');
    assert.ok(!statics.some(path => path.includes('own-lazy')));
    const grouped = join(dir,'grouped');
    await buildPageDirectory(/** @type {any} */ ({workspaceRoot:dir,pageDir:src,output:grouped,
      params:{entry:'page.mjs',workerEntry:'worker.mjs',configuration:{},sharedRuntime:true,runtimeGroups:1}}));
    const bundled = await readFile(join(grouped,'worker.mjs'),'utf8');
    assert.match(bundled,/session runtime/);
    assert.match(bundled,/import\("\.\/runtime-own-lazy-/);
    const previous = globalThis.self;
    try {
      globalThis.self = /** @type {any} */ ({});
      await import(join(grouped,'worker.mjs'));
      assert.equal(await self.open(),'session runtime');
      assert.equal((await self.later()).default,'own');
    } finally { if (previous === undefined) delete globalThis.self; else globalThis.self=previous; }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('shared runtime builds ship one copy of the deferred runtime and wait for SQL demand', async () => {
  const dir = ownedTempDir('shared-build-');
  try {
    const src = join(dir, 'src'), output = join(dir, 'out');
    await mkdir(src); await mkdir(output);
    for (const [file, body] of Object.entries({
      'index.html': '<html><head></head><body></body></html>',
      'page.mjs': 'document.onclick=()=>import("./session.mjs")',
      'session.mjs': 'import {start} from "./engine.mjs";start()',
      'engine.mjs': 'export const start=()=>console.log("one-engine")',
      'worker.mjs': 'import {start} from "./engine.mjs";import sql from "./sqlite-cas.wasm";start();self.getSQL=()=>sql',
      'sqlite-cas.wasm': new Uint8Array([0,97,115,109,1,0,0,0]),
    })) await writeFile(join(src,file),body);
    const /** @type {any} */ { sharedRuntime } = validatePageManifest({ format: 'tendriller-page/v1', name: 'demo', sharedRuntime: true });
    await buildPageDirectory(/** @type {any} */ ({workspaceRoot:dir,pageDir:src,output,
      params:{entry:'page.mjs',workerEntry:'worker.mjs',configuration:{},sharedRuntime}}));
    const boot = JSON.parse(await readFile(join(output,'tendriller-boot.json'),'utf8'));
    assert.deepEqual(boot.modules,['page.mjs']);
    assert.deepEqual(boot.builtins,{});
    const runtime = boot.workerModules.find(path=>path.startsWith('runtime-'));
    assert.ok(runtime);
    assert.match(await readFile(join(output,runtime),'utf8'),/one-engine/);
    const lazy = /import\("\.\/(.*?)"\)/.exec(await readFile(join(output,'page.mjs'),'utf8'))[1];
    assert.ok((await readFile(join(output,lazy),'utf8')).includes(runtime.split('/').pop()));
    assert.throws(() => validatePageManifest({ format: 'tendriller-page/v1', name: 'demo', sharedRuntime: true, compactPage: true }), /compactPage/);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('startup report counts shared imports once, excludes optional code and flags missing files', () => {
  const hints = pageBootHints(['page.mjs','shared.mjs'], {modules:['worker.mjs','shared.mjs']});
  const files = new Map(['index.html','configuration.json','page.mjs','shared.mjs','worker.mjs','lazy.mjs']
    .map((name,i) => [name, new Uint8Array(i+1)]));
  files.set('tendriller-boot.json', Buffer.from(JSON.stringify(hints)));
  const /** @type {any} */ report = pageStartupReport(files);
  assert.equal(report.hintedBytes, 15);
  assert.equal(report.hintedFiles, 5);
  assert.deepEqual(report.largest.map(item => item.path), ['worker.mjs','shared.mjs','page.mjs']);
  files.delete('worker.mjs');
  assert.match(pageStartupReport(files).warnings[0], /worker.mjs/);
  files.set('tendriller-boot.json', Buffer.from('{'));
  assert.match(pageStartupReport(files).warnings[0], /Invalid boot hints/);
});

test('page-derivation preserves /*! @chronolog-lazy */ imports and rewrites root asset URLs inside chunks/', async () => {
  const dir = ownedTempDir('page-build-lazy-');
  try {
    const src = join(dir, 'src'), out = join(dir, 'dist'), pkg = join(dir, 'node_modules/@chronolog/fake');
    await mkdir(pkg, { recursive: true }); await mkdir(src);
    await writeFile(join(src, 'index.html'), '<!doctype html><html><head><style>/* big comment */\n  .desktop-shell {\n    display: grid;\n    gap: 12px;\n    padding: 16px;\n  }\n</style></head><body></body></html>');
    await writeFile(join(src, 'page.mjs'), "import { asset } from './shared.mjs'; console.log(asset); document.onclick = () => import('./other.mjs');");
    await writeFile(join(src, 'shared.mjs'), "export const asset = new URL('./widget.json', import.meta.url).href;");
    await writeFile(join(src, 'other.mjs'), "import { asset } from './shared.mjs'; export default asset;");
    await writeFile(join(src, 'widget.json'), '{"ok":true}');
    await writeFile(join(src, 'worker.mjs'), "import { eager, optional } from '@chronolog/fake'; self.run = () => [eager(), optional()];");
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@chronolog/fake', type: 'module', exports: { '.': './index.mjs' } }));
    await writeFile(join(pkg, 'index.mjs'), [
      "export const eager = async () => (await import('./eager-sub.mjs')).value;",
      "export const optional = async () => (await import(/*! @chronolog-lazy */ './heavy-opt.mjs')).heavy;",
    ].join('\n'));
    await writeFile(join(pkg, 'eager-sub.mjs'), "export const value = 'eager-sub';");
    await writeFile(join(pkg, 'heavy-opt.mjs'), "export const heavy = 'heavy-opt';");

    await buildPageDirectory(/** @type {any} */ ({
      workspaceRoot: dir,
      pageDir: src,
      output: out,
      params: { entry: 'page.mjs', workerEntry: 'worker.mjs', copy: ['widget.json'], configuration: {} },
    }));
    const chunksDir = join(out, 'chunks');
    const sharedChunk = (await import('node:fs/promises')).readdir(chunksDir);
    const chunkNames = await sharedChunk;
    const chunkSources = await Promise.all(chunkNames.map(n => readFile(join(chunksDir, n), 'utf8')));
    assert.ok(
      chunkSources.some(s => s.includes('../widget.json')),
      `Expected chunk-relative root asset URL to be rewritten to ../widget.json; chunks: ${chunkNames.join(', ')}`,
    );
    const builtHtml = await readFile(join(out, 'index.html'), 'utf8');
    assert.match(builtHtml, /<style>\.desktop-shell\{display:grid;gap:12px;padding:16px\}<\/style>/u, 'inline <style> CSS is minified deterministically');
    const workerOut = await readFile(join(out, 'worker.mjs'), 'utf8');
    assert.match(workerOut, /eager-sub/, 'non-annotated internal session dynamic import is still eagerly lowered');
    assert.match(workerOut, /import\(["']\.\/chunks\/heavy-opt-[^"']+\.mjs["']\)/, '/*! @chronolog-lazy */ dynamic import stays lazy without a hardcoded filename list');
    assert.doesNotMatch(workerOut, /heavy-opt-payload/, 'heavy optional code is not inlined');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
