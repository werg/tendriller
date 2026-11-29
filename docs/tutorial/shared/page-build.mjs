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
//   graph needs first. The Worker graph and the WASM get no document preload: a document
//   preload does not match a Worker module or WASM fetch, so on a slow first visit those
//   hints only competed for bandwidth and were reported "preloaded but not used".
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { relative, resolve, sep } from 'node:path';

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
export async function bundlePage(bundle, { root, output, extra = {} }) {
  const absWorkingDir = fileURLToPath(root), outdir = fileURLToPath(output);
  const page = await bundle({ ...common, ...extra, absWorkingDir, outdir, entryPoints: { page: 'page.mjs' }, splitting: true });
  const worker = await bundle({ ...common, ...extra, absWorkingDir, outdir, entryPoints: { worker: 'worker.mjs' }, splitting: true });
  // Side-effect-only imports of library modules: they evaluate before worker.mjs's own body and
  // are the very modules the later `import()` calls resolve to.
  const eager = sessionChunks(worker?.metafile, absWorkingDir, outdir, 'worker');
  if (eager.length) {
    const workerUrl = new URL('worker.mjs', output);
    await writeFile(workerUrl, eager.map(path => `import"./${path}";`).join('') + await readFile(workerUrl, 'utf8'));
  }
  // The Worker fetches its own graph and WASM; the document preloads only its first modules.
  const hints = [
    '<link rel="preload" href="./configuration.json" as="fetch" crossorigin>',
    ...firstLevelImports(page?.metafile, absWorkingDir, outdir, 'page').map(path => `<link rel="modulepreload" href="./${attr(path)}">`),
  ].join('');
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
export async function buildTemplatePage(context, { root, output = new URL('./dist/', root), bundle, params = {}, template, configuration = {}, after, label = 'Page' }) {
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
    await mkdir(output, { recursive: true });
    await writeFile(new URL('configuration.json', output), JSON.stringify({
      applicationId: context.page.applicationId,
      page_url: context.page.pageUrl,
      serviceOrigin: context.service,
      pageId: context.page.id,
      ...configuration,
      ...(template ? { template: { name: template.name, version: template.version } } : {}),
      ...(Object.keys(params).length ? { params } : {}),
    }, null, 2) + '\n');
    await writeFile(new URL('index.html', output), fillTemplateHtml(await readFile(new URL('index.html', root), 'utf8'), params, { pageName: context.page.name ?? '' }));
    await bundlePage(bundle, { root, output, extra: { logLevel: 'warning' } });
    if (after) await after({ root, output });
    return fileURLToPath(output);
  } catch (cause) {
    await rm(output, { recursive: true, force: true });
    throw new Error(`${label} build failed; no publishable dist/ remains. ${cause.message}`, { cause });
  }
}
