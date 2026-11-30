// Node-only page bundling shared by the starter templates' build.mjs. Never bundled into a page.
//
// Boot shape (one network round trip for the whole code graph, no dependent waves):
// - page.mjs: built alone, so its critical graph is (nearly) one module and contains no
//   Worker/QuickJS code. Only code the page loads lazily (dynamic `import()`) is split out.
// - worker.mjs: built alone with code splitting. A single flat Worker module was measured
//   ~190 ms slower to start on every warm reload (the whole graph is compiled before the
//   Worker answers), so the Worker keeps its chunks and loads them itself. The session's own
//   lazy chunks (Chronolog's and QuickJS's `import()` splits: the session runtime, the
//   IndexedDB store, the QuickJS FFI and Emscripten loader) become static imports of
//   worker.mjs (`sessionChunks`), so they download with the Worker's first wave instead of
//   in sequential waves inside session creation.
// - index.html: `<link rel=preload as=fetch>` for configuration.json and `<link rel=modulepreload>`
//   for page.mjs and its first-level static imports only: what the document's main module
//   graph needs first.
// - tendriller-boot.json (`bootHints`): the same list plus worker.mjs, the WASM its first
//   module wave imports, and that wave itself (`workerModules`: worker.mjs's static import graph
//   with the session chunks). The host sends it as `Link` headers on the document response (so
//   the fetches start before the HTML is parsed, or with 103 Early Hints), and the page runtime
//   starts worker.mjs as soon as it runs and compiles that WASM from the document, handing both
//   to the page's `openBrowserOwner`. The host sends the Worker's module wave as `rel=prefetch`
//   (a document `preload` is never consumed by a Worker's own module fetch, so Chrome would warn
//   it unused); these files are immutable (max-age one year), so the prefetch fills the HTTP
//   cache the Worker's fetches then hit: its whole first wave downloads beside page.mjs
//   instead of after worker.mjs (measured: Worker ready 1.42 -> 0.75 s at 300 ms per request).
//   index.html carries no Worker hints: only the host's `Link` headers do.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve, sep } from 'node:path';

const SHARED_ROOT = dirname(fileURLToPath(import.meta.url));

/**
 * Resolves bare `@tendriller/kit` and `@tendriller/kit/*` imports to the workspace's
 * installed `@tendriller/kit` package or directly to the bundled `shared/` helpers,
 * eliminating relative `../../shared/*` coupling in self-hosted Tendril repos.
 */
export function createKitResolvePlugin(sharedDir = SHARED_ROOT) {
  return {
    name: 'tendriller-kit-resolve',
    setup(build) {
      build.onResolve({ filter: /^@tendriller\/kit(?:\/.*)?$/ }, args => {
        const subpath = args.path === '@tendriller/kit' ? 'index.mjs' : args.path.slice('@tendriller/kit/'.length);
        const candidates = [
          join(sharedDir, subpath),
          join(sharedDir, `${subpath}.mjs`),
          join(sharedDir, subpath, 'index.mjs'),
          ...(subpath === 'starter-bar' ? [join(sharedDir, 'ui/public-starter-bar.mjs')] : []),
        ];
        for (const candidate of candidates) {
          if (existsSync(candidate)) return { path: candidate };
        }
        return null;
      });
    },
  };
}

const common = {
  bundle: true,
  minify: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outExtension: { '.js': '.mjs' },
  chunkNames: 'chunks/[name]-[hash]',
  assetNames: 'assets/[name]-[hash]',
  loader: { '.wasm': 'file' },
  metafile: true,
};

const attr = value => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Output paths (relative to `outdir`, POSIX) of `entry` and the modules it statically imports directly. */
export function firstLevelImports(metafile, workdir, outdir, entryName) {
  if (!metafile?.outputs) return [];
  // esbuild reports metafile paths relative to absWorkingDir.
  const rel = path => relative(outdir, resolve(workdir, path)).split(sep).join('/');
  const outputs = new Map(Object.entries(metafile.outputs).map(([path, value]) => [rel(path), value]));
  const entry = `${entryName}.mjs`;
  if (!outputs.has(entry)) return [];
  const direct = (outputs.get(entry).imports ?? [])
    .filter(item => !item.external && item.kind === 'import-statement')
    .map(item => rel(item.path))
    .filter(path => outputs.has(path) && path.endsWith('.mjs'));
  return [entry, ...new Set(direct)];
}

/**
 * WASM files (output paths relative to `outdir`, POSIX) that `entry`'s static module graph (with
 * `eager`, the chunks the build made static imports) imports with the file loader: what the
 * Worker fetches and compiles when its body runs.
 */
export function staticWasm(metafile, workdir, outdir, entryName, eager = []) {
  if (!metafile?.outputs) return [];
  const rel = path => relative(outdir, resolve(workdir, path)).split(sep).join('/');
  const outputs = new Map(Object.entries(metafile.outputs).map(([path, value]) => [rel(path), value]));
  const seen = new Set(), wasm = new Set();
  for (const stack = [`${entryName}.mjs`, ...eager]; stack.length;) {
    const path = stack.pop();
    if (seen.has(path) || !outputs.has(path)) continue;
    seen.add(path);
    for (const item of outputs.get(path).imports ?? []) {
      if (item.external) continue;
      const target = rel(item.path);
      if (item.kind === 'import-statement') stack.push(target);
      else if (item.kind === 'file-loader' && target.endsWith('.wasm')) wasm.add(target);
    }
  }
  return [...wasm].sort();
}

/**
 * Output paths (relative to `outdir`, POSIX) of `entry`'s static module graph, `entry` first:
 * with `eager` (chunks the build made static imports), every module the Worker fetches before its
 * body runs.
 */
export function staticModules(metafile, workdir, outdir, entryName, eager = []) {
  if (!metafile?.outputs) return [];
  const rel = path => relative(outdir, resolve(workdir, path)).split(sep).join('/');
  const outputs = new Map(Object.entries(metafile.outputs).map(([path, value]) => [rel(path), value]));
  const entry = `${entryName}.mjs`;
  if (!outputs.has(entry)) return [];
  const seen = new Set();
  for (const stack = [entry, ...eager]; stack.length;) {
    const path = stack.pop();
    if (seen.has(path) || !outputs.has(path) || !path.endsWith('.mjs')) continue;
    seen.add(path);
    for (const item of outputs.get(path).imports ?? []) if (!item.external && item.kind === 'import-statement') stack.push(rel(item.path));
  }
  return [entry, ...[...seen].filter(path => path !== entry).sort()];
}

/** Published path of the boot hints the host turns into `Link` headers (server/src/boot-hints.ts). */
export const BOOT_HINTS_FILE = 'tendriller-boot.json';

// Packages whose `import()` splits session creation always reaches. A page's own lazy code
// (and any other package's) stays lazy.
const SESSION_PACKAGES = /(?:^|\/)node_modules\/(?:@chronolog\/|@jitl\/quickjs-|quickjs-emscripten)/;

/**
 * Output paths (relative to `outdir`, POSIX) of the session's lazy chunks that `entry` does not
 * already load statically: every dynamic-import target built from a SESSION_PACKAGES module,
 * reachable from the entry, with its static imports.
 */
export function sessionChunks(metafile, workdir, outdir, entryName) {
  if (!metafile?.outputs) return [];
  const rel = path => relative(outdir, resolve(workdir, path)).split(sep).join('/');
  const outputs = new Map(Object.entries(metafile.outputs).map(([path, value]) => [rel(path), value]));
  const entry = `${entryName}.mjs`;
  if (!outputs.has(entry)) return [];
  const edges = (path, kind) => (outputs.get(path)?.imports ?? []).filter(item => !item.external && item.kind === kind)
    .map(item => rel(item.path)).filter(target => outputs.has(target) && target.endsWith('.mjs'));
  const closure = (start, into) => {
    for (const stack = [...start]; stack.length;) {
      const path = stack.pop();
      if (into.has(path)) continue;
      into.add(path);
      stack.push(...edges(path, 'import-statement'));
    }
    return into;
  };
  const initial = closure([entry], new Set()), loaded = new Set(initial);
  for (let grew = true; grew;) {
    grew = false;
    for (const path of [...loaded]) {
      for (const target of edges(path, 'dynamic-import')) {
        if (loaded.has(target) || !SESSION_PACKAGES.test(outputs.get(target).entryPoint ?? '')) continue;
        closure([target], loaded);
        grew = true;
      }
    }
  }
  return [...loaded].filter(path => !initial.has(path)).sort();
}

/**
 * Bundle `page.mjs` + `worker.mjs` from `root` into `output` and add preload hints to
 * `output/index.html` (copied there beforehand). `bundle` is esbuild's `build`.
 * `extra` overrides esbuild options for both builds (for example `logLevel`).
 */
export async function bundlePage(bundle, { root, output, extra = {}, entry = 'page.mjs', workerEntry = 'worker.mjs', htmlFile = 'index.html', nodePaths = undefined }) {
  const absWorkingDir = fileURLToPath(root), outdir = fileURLToPath(output);
  const kitPlugin = createKitResolvePlugin();
  const mergedPlugins = [kitPlugin, ...(extra.plugins ?? [])];
  const buildOpts = { ...common, ...extra, ...(nodePaths ? { nodePaths } : {}), plugins: mergedPlugins, absWorkingDir, outdir };
  const page = await bundle({ ...buildOpts, entryPoints: { page: entry }, splitting: true });
  const hasAuthoredWorker = workerEntry && existsSync(join(absWorkingDir, workerEntry));
  let worker;
  if (hasAuthoredWorker) {
    worker = await bundle({ ...buildOpts, entryPoints: { worker: workerEntry }, splitting: true });
  } else {
    // Declarative tendril.json pages can omit boilerplate worker.mjs; generate the 1-line default.
    const workerHelperSpec = ['@tendriller', 'kit', 'helpers', 'page-worker'].join('/');
    const domainSpec = ['.', 'domain.mjs'].join('/');
    worker = await bundle({
      ...buildOpts,
      stdin: {
        contents: `import { servePageWorker } from '${workerHelperSpec}';\nimport { definition } from '${domainSpec}';\nservePageWorker({ definition });\n`,
        resolveDir: absWorkingDir,
        sourcefile: 'worker.mjs',
        loader: 'js',
      },
      outfile: join(outdir, 'worker.mjs'),
      splitting: false,
      outdir: undefined,
    });
  }
  // Side-effect-only imports of library modules: they evaluate before worker.mjs's own body and
  // are the very modules the later `import()` calls resolve to.
  const eager = sessionChunks(worker?.metafile, absWorkingDir, outdir, 'worker');
  if (eager.length) {
    const workerUrl = new URL('worker.mjs', output);
    await writeFile(workerUrl, eager.map(path => `import"./${path}";`).join('') + await readFile(workerUrl, 'utf8'));
  }
  // The Worker fetches its own graph; the document preloads only its first modules.
  const modules = firstLevelImports(page?.metafile, absWorkingDir, outdir, 'page');
  const hints = [
    '<link rel="preload" href="./configuration.json" as="fetch" crossorigin>',
    ...modules.map(path => `<link rel="modulepreload" href="./${attr(path)}">`),
  ].join('');
  const hasWorker = Boolean(worker?.metafile && Object.keys(worker.metafile.outputs).some(path => path.endsWith('worker.mjs')));
  await writeFile(new URL(BOOT_HINTS_FILE, output), JSON.stringify({
    format: 'tendriller-boot/v1',
    document: 'index.html',
    configuration: 'configuration.json',
    modules,
    ...(hasWorker ? { worker: 'worker.mjs', wasm: staticWasm(worker.metafile, absWorkingDir, outdir, 'worker', eager),
      workerModules: staticModules(worker.metafile, absWorkingDir, outdir, 'worker', eager) } : {}),
  }) + '\n');
  const htmlUrl = new URL('index.html', output);
  let html;
  try { html = await readFile(htmlUrl, 'utf8'); } catch { return; }
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  // Hints follow the authored <head> start (after <meta charset> when it comes first).
  const charset = /<meta\s+charset[^>]*>/i.exec(html);
  const at = charset && head && charset.index > head.index ? charset.index + charset[0].length : head ? head.index + head[0].length : 0;
  await writeFile(htmlUrl, html.slice(0, at) + hints + html.slice(at));
}

const html = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** `{{param}}` in index.html becomes the HTML-escaped param value; `{{pageName}}` is the page's name. */
export function fillTemplateHtml(text, params = {}, { pageName = '' } = {}) {
  return text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (match, key) => {
    const value = key === 'pageName' ? pageName : params[key];
    if (value === undefined || value === null) return key === 'title' ? html(pageName) : '';
    return html(Array.isArray(value) ? value.join(', ') : value);
  });
}

/**
 * The whole build of a template page: `output/configuration.json` (the page's public
 * identity, plus `template` and `params` for an instance), `index.html` with `{{param}}`
 * filled in, and the page/Worker bundles. `root` is the template's (or page's) source folder,
 * `output` the page's own dist/ folder. `configuration` adds public fields; `after` copies
 * extra assets (facets, slots). Fails closed: no partial dist/ remains.
 */
export async function buildTemplatePage(context, { root, output = new URL('./dist/', root), bundle, params = {}, template, configuration = {}, after, label = 'Page', nodePaths = undefined }) {
  await rm(output, { recursive: true, force: true });
  try {
    const prepared = await context.readPrivate('prepared.json');
    if (prepared.applicationId !== context.page.applicationId || prepared.publisherKey !== context.signer.publicKey) {
      throw Error('Resume preparation for this exact workspace page; no native initialization is required');
    }
    const pageUrl = new URL(context.page.pageUrl);
    if (!['https:', 'http:'].includes(pageUrl.protocol) || pageUrl.username || pageUrl.password || pageUrl.search || pageUrl.hash) {
      throw Error('Invalid public page URL');
    }
    // `tendril page passkey <slug> account|page|off` records how this page offers passkey unlock.
    const passkey = (await context.readPrivate('passkey.json', true).catch(() => null))?.scope;
    await mkdir(output, { recursive: true });
    await writeFile(new URL('configuration.json', output), JSON.stringify({
      applicationId: context.page.applicationId,
      page_url: context.page.pageUrl,
      serviceOrigin: context.service,
      pageId: context.page.id,
      ...(['page', 'off'].includes(passkey) ? { passkey } : {}),
      ...configuration,
      ...(template ? { template: { name: template.name, version: template.version } } : {}),
      ...(Object.keys(params).length ? { params } : {}),
    }, null, 2) + '\n');
    await writeFile(new URL('index.html', output), fillTemplateHtml(await readFile(new URL('index.html', root), 'utf8'), params, { pageName: context.page.name ?? '' }));
    await bundlePage(bundle, { root, output, extra: { logLevel: 'warning' }, ...(nodePaths ? { nodePaths } : {}) });
    if (after) await after({ root, output });
    return fileURLToPath(output);
  } catch (cause) {
    await rm(output, { recursive: true, force: true });
    throw new Error(`${label} build failed; no publishable dist/ remains. ${cause.message}`, { cause });
  }
}

/**
 * A template's (or page's) standard build: `buildTemplatePage` with no extra steps. Declaring it
 * (rather than writing a custom buildPage) lets `tendril source publish` run the same build as a
 * pinned, re-derivable derivation (tools/cli/lib/page-derivation.mjs); a custom build.mjs is
 * published as an `external`, trust-only build. `configuration(context)` adds public
 * configuration.json fields.
 */
export function defineStandardBuild({ label = 'Page', configuration } = {}, root) {
  const buildPage = (context, { root: from = root, output, bundle, params, template } = {}) =>
    buildTemplatePage(context, { root: from, output, bundle, params, template, label, ...(configuration ? { configuration: configuration(context) } : {}) });
  return Object.assign(buildPage, { standard: Object.freeze({ label, ...(configuration ? { configuration } : {}) }) });
}
