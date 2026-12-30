// The pinned page build preloads only what the document's main module graph needs first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validatePageManifest } from '../../contract/source.ts';
import { buildPageDirectory, pageBootHints, pageStartupReport } from '../../tools/cli/lib/page-derivation.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';
import { fake } from './helpers/fake.ts';

interface BootHints {
  format: string;
  document: string;
  configuration: string;
  modules: string[];
  worker: string;
  wasm: string[];
  workerModules: string[];
  builtins: Record<string, unknown>;
}

interface WorkerGlobals {
  self?: {
    open?: () => Promise<string>;
    later?: () => Promise<{ default: string }>;
    [key: string]: unknown;
  };
  bootVal?: string;
  loadSession?: () => Promise<{
    start: () => string;
    a: () => Promise<{ default: () => string }>;
    b: () => Promise<{ default: () => string }>;
    c: () => Promise<{ default: () => string }>;
  }>;
  loadA?: () => Promise<{ default: () => string }>;
  loadB?: () => Promise<{ default: () => string }>;
  loadC?: () => Promise<{ default: () => string }>;
}

const globals = globalThis as unknown as WorkerGlobals;

/** Build `src` (the page folder) of workspace `dir` into `out` with the one pinned page build. */
const buildPage = (dir: string, src: string, out: string) =>
  buildPageDirectory(fake({ workspaceRoot: dir, pageDir: src, output: out, params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: {} } }));

test('index.html preloads configuration.json, page.mjs and its first-level imports, never the Worker graph or WASM; the boot hints add worker.mjs and its WASM', async () => {
  const dir = ownedTempDir('page-build-');
  try {
    const src = join(dir, 'src');
    const out = join(dir, 'dist');
    await mkdir(src);
    await mkdir(out);
    const files: Record<string, string | Uint8Array> = {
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
    const boot = JSON.parse(await readFile(join(out, 'tendriller-boot.json'), 'utf8')) as BootHints;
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
    const compact = join(dir, 'compact');
    await mkdir(compact);
    await buildPageDirectory(fake({
      workspaceRoot: dir,
      pageDir: src,
      output: compact,
      params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: {}, compactWorker: true },
    }));
    const bundled = JSON.parse(await readFile(join(compact, 'tendriller-boot.json'), 'utf8')) as BootHints;
    assert.deepEqual(bundled.workerModules, ['worker.mjs']);
    assert.equal(bundled.modules.length, 2);
    assert.throws(() => validatePageManifest({ format: 'tendriller-page/v1', name: 'demo', compactPage: 'false' }), /boolean/);
    const { compactPage } = validatePageManifest({ format: 'tendriller-page/v1', name: 'demo', compactPage: true });
    const flat = join(dir, 'flat');
    await mkdir(flat);
    await buildPageDirectory(fake({
      workspaceRoot: dir,
      pageDir: src,
      output: flat,
      params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: {}, compactPage, compactWorker: true },
    }));
    const flatBoot = JSON.parse(await readFile(join(flat, 'tendriller-boot.json'), 'utf8')) as BootHints;
    assert.deepEqual(flatBoot.modules, ['page.mjs']);
    assert.deepEqual(flatBoot.workerModules, ['worker.mjs']);
    assert.match(await readFile(join(flat, 'page.mjs'), 'utf8'), /deep/);
    assert.doesNotMatch(await readFile(join(flat, 'index.html'), 'utf8'), /chunks\//);
    assert.doesNotMatch(await readFile(join(compact, 'worker.mjs'), 'utf8'), /import\(/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the Worker loads the session packages\' lazy chunks with its first wave; its own lazy code stays lazy', async () => {
  const dir = ownedTempDir('page-build-');
  try {
    const src = join(dir, 'src');
    const out = join(dir, 'dist');
    const pkg = join(dir, 'node_modules/@chronolog/fake');
    await mkdir(pkg, { recursive: true });
    await mkdir(src);
    const files: Record<string, string> = {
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
    const grouped = join(dir, 'grouped');
    await buildPageDirectory(fake({
      workspaceRoot: dir,
      pageDir: src,
      output: grouped,
      params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: {}, sharedRuntime: true, runtimeGroups: 1 },
    }));
    const bundled = await readFile(join(grouped, 'worker.mjs'), 'utf8');
    assert.match(bundled, /session runtime/);
    assert.match(bundled, /import\("\.\/runtime-own-lazy-/);
    const previous = globals.self;
    try {
      globals.self = fake({});
      await import(join(grouped, 'worker.mjs'));
      assert.equal(await globals.self?.open?.(), 'session runtime');
      assert.equal((await globals.self?.later?.())?.default, 'own');
    } finally {
      if (previous === undefined) delete globals.self;
      else globals.self = previous;
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('shared runtime builds ship one copy of the deferred runtime and wait for SQL demand', async () => {
  const dir = ownedTempDir('shared-build-');
  try {
    const src = join(dir, 'src');
    const output = join(dir, 'out');
    await mkdir(src);
    await mkdir(output);
    for (const [file, body] of Object.entries({
      'index.html': '<html><head></head><body></body></html>',
      'page.mjs': 'document.onclick=()=>import("./session.mjs")',
      'session.mjs': 'import {start} from "./engine.mjs";start()',
      'engine.mjs': 'export const start=()=>console.log("one-engine")',
      'worker.mjs': 'import {start} from "./engine.mjs";import sql from "./sqlite-cas.wasm";start();self.getSQL=()=>sql',
      'sqlite-cas.wasm': new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
    })) await writeFile(join(src, file), body);
    const { sharedRuntime } = validatePageManifest({ format: 'tendriller-page/v1', name: 'demo', sharedRuntime: true });
    await buildPageDirectory(fake({
      workspaceRoot: dir,
      pageDir: src,
      output,
      params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: {}, sharedRuntime },
    }));
    const boot = JSON.parse(await readFile(join(output, 'tendriller-boot.json'), 'utf8')) as BootHints;
    assert.deepEqual(boot.modules, ['page.mjs']);
    assert.deepEqual(boot.builtins, {});
    const runtime = boot.workerModules.find(path => path.startsWith('runtime-'));
    assert.ok(runtime);
    assert.match(await readFile(join(output, runtime), 'utf8'), /one-engine/);
    const lazy = /import\("\.\/(.*?)"\)/.exec(await readFile(join(output, 'page.mjs'), 'utf8'))?.[1];
    assert.ok(lazy);
    const runtimeBase = runtime.split('/').pop();
    assert.ok(runtimeBase && (await readFile(join(output, lazy), 'utf8')).includes(runtimeBase));
    assert.throws(() => validatePageManifest({ format: 'tendriller-page/v1', name: 'demo', sharedRuntime: true, compactPage: true }), /compactPage/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('startup report counts shared imports once, excludes optional code and flags missing files', () => {
  const hints = pageBootHints(['page.mjs', 'shared.mjs'], { modules: ['worker.mjs', 'shared.mjs'] });
  const files = new Map<string, Uint8Array>(['index.html', 'configuration.json', 'page.mjs', 'shared.mjs', 'worker.mjs', 'lazy.mjs']
    .map((name, i) => [name, new Uint8Array(i + 1)]));
  files.set('tendriller-boot.json', Buffer.from(JSON.stringify(hints)));
  const report = pageStartupReport(files);
  assert.ok(report && 'largest' in report && report.largest);
  assert.equal(report.hintedBytes, 15);
  assert.equal(report.hintedFiles, 5);
  assert.deepEqual(report.largest.map(item => item.path), ['worker.mjs', 'shared.mjs', 'page.mjs']);
  files.delete('worker.mjs');
  assert.match(pageStartupReport(files)?.warnings?.[0] ?? '', /worker.mjs/);
  files.set('tendriller-boot.json', Buffer.from('{'));
  assert.match(pageStartupReport(files)?.warnings?.[0] ?? '', /Invalid boot hints/);
});

test('page-derivation preserves /*! @chronolog-lazy */ imports and rewrites root asset URLs inside chunks/', async () => {
  const dir = ownedTempDir('page-build-lazy-');
  try {
    const src = join(dir, 'src');
    const out = join(dir, 'dist');
    const pkg = join(dir, 'node_modules/@chronolog/fake');
    await mkdir(pkg, { recursive: true });
    await mkdir(src);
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

    await buildPageDirectory({
      workspaceRoot: dir,
      pageDir: src,
      output: out,
      params: { entry: 'page.mjs', workerEntry: 'worker.mjs', copy: ['widget.json'], configuration: {} },
    });
    const chunksDir = join(out, 'chunks');
    const chunkNames = await readdir(chunksDir);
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

test('the page and its Worker load the code they both import from one URL; a flat Worker shares nothing', async () => {
  const dir = ownedTempDir('page-build-shared-');
  try {
    const src = join(dir, 'src');
    await mkdir(src, { recursive: true });
    const files: Record<string, string> = {
      'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>shared</title></head><body></body></html>',
      'both.mjs': "export const both = () => 'code both of them run';",
      'page.mjs': "import { both } from './both.mjs'; globalThis.fromPage = both();",
      'worker.mjs': "import { both } from './both.mjs'; self.fromWorker = both();",
    };
    for (const [name, body] of Object.entries(files)) await writeFile(join(src, name), body);
    const build = async (name: string, params: Record<string, unknown>) => {
      const out = join(dir, name);
      await buildPageDirectory(fake({ workspaceRoot: dir, pageDir: src, output: out, params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: {}, ...params } }));
      const boot = JSON.parse(await readFile(join(out, 'tendriller-boot.json'), 'utf8')) as BootHints;
      const holds = async (path: string) => (await readFile(join(out, path), 'utf8')).includes('code both of them run');
      const holding = [];
      for (const path of new Set([...boot.modules, ...boot.workerModules])) if (await holds(path)) holding.push(path);
      return { boot, holding };
    };
    const together = await build('together', {});
    assert.equal(together.holding.length, 1, `one copy: ${together.holding.join(', ')}`);
    assert.ok(together.boot.modules.includes(together.holding[0]!) && together.boot.workerModules.includes(together.holding[0]!));
    const flat = await build('flat', { compactWorker: true });
    assert.deepEqual(flat.boot.workerModules, ['worker.mjs']);
    assert.equal(flat.holding.length, 2, 'a flat entry has its own copy');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a page built with its Worker still loads on demand what it asked to load on demand', async () => {
  const dir = ownedTempDir('page-build-deferred-');
  try {
    const src = join(dir, 'src');
    const files: Record<string, string> = {
      'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>deferred</title></head><body></body></html>',
      // The page reaches the session only through a runtime helper that imports it on demand
      'page.mjs': "import { load } from '@tendriller/core/session'; globalThis.loadSession = load;",
      'worker.mjs': "import { engine } from '@chronolog/peer-session'; self.engine = engine;",
      '../node_modules/@tendriller/core/package.json': JSON.stringify({ name: '@tendriller/core', type: 'module', exports: { './session': './session.mjs' } }),
      '../node_modules/@tendriller/core/session.mjs': "export const load = () => import('@chronolog/peer-session');",
      '../node_modules/@chronolog/peer-session/package.json': JSON.stringify({ name: '@chronolog/peer-session', type: 'module', exports: { '.': './index.mjs' } }),
      '../node_modules/@chronolog/peer-session/index.mjs': "export const engine = 'the session engine';",
    };
    for (const [name, body] of Object.entries(files)) {
      await mkdir(join(src, name, '..'), { recursive: true });
      await writeFile(join(src, name), body);
    }
    const out = join(dir, 'dist');
    await buildPageDirectory(fake({ workspaceRoot: dir, pageDir: src, output: out, params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: {}, runtimeGroups: 1 } }));
    const boot = JSON.parse(await readFile(join(out, 'tendriller-boot.json'), 'utf8')) as BootHints;
    const holds = async (paths: string[]) => {
      const holding = [];
      for (const path of new Set(paths)) if ((await readFile(join(out, path), 'utf8')).includes('the session engine')) holding.push(path);
      return holding;
    };
    assert.deepEqual(await holds(['page.mjs', ...boot.modules]), [], 'the page starts without it');
    assert.equal((await holds(['worker.mjs', ...boot.workerModules])).length, 1, 'the Worker starts with it');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a page built with its Worker names SQLite-CAS under builtins, not startup WASM', async () => {
  const dir = ownedTempDir('page-build-builtins-');
  try {
    const src = join(dir, 'src');
    await mkdir(src, { recursive: true });
    const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
    const files: Record<string, string | Uint8Array> = {
      'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>builtins</title></head><body></body></html>',
      'page.mjs': "document.title = 'page';",
      'worker.mjs': "import engine from './engine.wasm'; import sql from './sqlite-cas.wasm'; self.engines = [engine, sql];",
      'engine.wasm': wasm,
      'sqlite-cas.wasm': new Uint8Array([...wasm, 0, 1, 0]),
    };
    for (const [name, body] of Object.entries(files)) await writeFile(join(src, name), body);
    // What `source publish` passes for a page by default, and for one that flattens its page or Worker
    for (const [name, params] of Object.entries({ split: { runtimeGroups: 1 }, flatPage: { compactPage: true }, flatWorker: { compactWorker: true } })) {
      const out = join(dir, name);
      await buildPageDirectory(fake({ workspaceRoot: dir, pageDir: src, output: out, params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: {}, ...params } }));
      const boot = JSON.parse(await readFile(join(out, 'tendriller-boot.json'), 'utf8')) as BootHints;
      assert.match(String(boot.builtins['chronolog:sqlite']), /^assets\/sqlite-cas-[^/]+\.wasm$/u, name);
      assert.equal(boot.wasm.length, 1, `${name}: ${boot.wasm.join(', ')}`);
      assert.match(boot.wasm[0]!, /^assets\/engine-.+\.wasm$/u, name);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('groupBundleChunks collapses multi-chunk eager and lazy-subgraph explosions while keeping lazy imports split', async () => {
  const dir = ownedTempDir('page-build-group-');
  try {
    const src = join(dir, 'src');
    const out = join(dir, 'dist');
    await mkdir(src, { recursive: true });
    // Create 4 eager shared modules imported by different subsets of lazy chunks (forces esbuild
    // to emit 4+ separate eager micro-chunks) AND a lazy `session.mjs` that imports 4 lazy-only
    // shared modules across its own sub-lazy imports (forces 4+ lazy-subgraph micro-chunks).
    const files: Record<string, string> = {
      'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>group</title></head><body></body></html>',
      'e1.mjs': "export const e1 = () => 'e1';",
      'e2.mjs': "export const e2 = () => 'e2';",
      'e3.mjs': "export const e3 = () => 'e3';",
      'e4.mjs': "export const e4 = () => 'e4';",
      'l1.mjs': "export const l1 = () => 'l1';",
      'l2.mjs': "export const l2 = () => 'l2';",
      'l3.mjs': "export const l3 = () => 'l3';",
      'l4.mjs': "export const l4 = () => 'l4';",
      'subA.mjs': "import { l1 } from './l1.mjs'; import { l2 } from './l2.mjs'; export default () => l1() + l2();",
      'subB.mjs': "import { l2 } from './l2.mjs'; import { l3 } from './l3.mjs'; export default () => l2() + l3();",
      'subC.mjs': "import { l3 } from './l3.mjs'; import { l4 } from './l4.mjs'; export default () => l3() + l4();",
      'session.mjs': "import { e1 } from './e1.mjs'; import { l1 } from './l1.mjs'; import { l2 } from './l2.mjs'; import { l3 } from './l3.mjs'; import { l4 } from './l4.mjs'; export const start = () => e1() + l1() + l2() + l3() + l4(); export const a = () => import('./subA.mjs'); export const b = () => import('./subB.mjs'); export const c = () => import('./subC.mjs');",
      'appA.mjs': "import { e1 } from './e1.mjs'; import { e2 } from './e2.mjs'; export default () => e1() + e2();",
      'appB.mjs': "import { e2 } from './e2.mjs'; import { e3 } from './e3.mjs'; export default () => e2() + e3();",
      'appC.mjs': "import { e3 } from './e3.mjs'; import { e4 } from './e4.mjs'; export default () => e3() + e4();",
      'page.mjs': "import { e1 } from './e1.mjs'; import { e2 } from './e2.mjs'; import { e3 } from './e3.mjs'; import { e4 } from './e4.mjs'; globalThis.bootVal = e1()+e2()+e3()+e4(); globalThis.loadSession = () => import('./session.mjs'); globalThis.loadA = () => import('./appA.mjs'); globalThis.loadB = () => import('./appB.mjs'); globalThis.loadC = () => import('./appC.mjs');",
      'worker.mjs': "import { e1 } from './e1.mjs'; self.w = e1();",
    };
    for (const [name, body] of Object.entries(files)) await writeFile(join(src, name), body);
    await buildPageDirectory(fake({ workspaceRoot: dir, pageDir: src, output: out, params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: {} } }));

    const boot = JSON.parse(await readFile(join(out, 'tendriller-boot.json'), 'utf8')) as BootHints;
    // The 4 eager micro-chunks collapse into the page's own group; e1, which the Worker imports too, keeps
    // the one URL both load
    assert.equal(boot.modules.length, 3, `expected page.mjs, its group and the chunk it shares: ${boot.modules.join(', ')}`);
    assert.equal(boot.modules.filter(path => boot.workerModules.includes(path)).length, 1);

    // Lazy session.mjs stays dynamic and its 4 lazy-only micro-chunks collapse into 1 group chunk!
    const pageSrc = await readFile(join(out, 'page.mjs'), 'utf8');
    const sessionMatch = /import\("\.\/(chunks\/session-[^"]+\.mjs)"\)/u.exec(pageSrc);
    assert.ok(sessionMatch, 'session.mjs must remain a dynamic import');
    const sessionSrc = await readFile(join(out, sessionMatch[1]), 'utf8');
    const sessionStaticImports = [...new Set([...sessionSrc.matchAll(/from"\.\/([^"]+\.mjs)"/gu)].map(m => m[1]))];
    assert.ok(sessionStaticImports.length <= 2, `expected session.mjs static imports to be coalesced (<=2 unique files), got: ${sessionStaticImports.join(', ')}`);
    // Verify runtime evaluation produces exact expected results across eager and lazy boundaries
    await import(join(out, 'page.mjs'));
    assert.equal(globals.bootVal, 'e1e2e3e4');
    assert.ok(globals.loadSession && globals.loadA && globals.loadB && globals.loadC);
    const sess = await globals.loadSession();
    assert.equal(sess.start(), 'e1l1l2l3l4');
    assert.equal((await sess.a()).default(), 'l1l2');
    assert.equal((await sess.b()).default(), 'l2l3');
    assert.equal((await sess.c()).default(), 'l3l4');
    assert.equal((await globals.loadA()).default(), 'e1e2');
    assert.equal((await globals.loadB()).default(), 'e2e3');
    assert.equal((await globals.loadC()).default(), 'e3e4');
  } finally {
    delete globals.bootVal;
    delete globals.loadSession;
    delete globals.loadA;
    delete globals.loadB;
    delete globals.loadC;
    await rm(dir, { recursive: true, force: true });
  }
});
