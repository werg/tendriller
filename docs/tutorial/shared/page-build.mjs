// Node-only page bundling shared by the starter templates' build.mjs. Never bundled into a page.
//
// Boot shape (one network round trip for the whole code graph, no dependent waves):
// - page.mjs: built alone, so its critical graph is (nearly) one module and contains no
//   Worker/QuickJS code. Only code the page loads lazily (dynamic `import()`) is split out.
// - worker.mjs: built alone with code splitting. A single flat Worker module was measured
//   ~190 ms slower to start on every warm reload (the whole graph is compiled before the
//   Worker answers), so the Worker keeps its chunks and loads them itself.
// - index.html: `<link rel=preload as=fetch>` for configuration.json and `<link rel=modulepreload>`
//   for page.mjs and its first-level static imports only: what the document's main module
//   graph needs first. The Worker graph and the WASM get no document preload: a document
//   preload does not match a Worker module or WASM fetch, so on a slow first visit those
//   hints only competed for bandwidth and were reported "preloaded but not used".
import { readFile, writeFile } from 'node:fs/promises';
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

/**
 * Bundle `page.mjs` + `worker.mjs` from `root` into `output` and add preload hints to
 * `output/index.html` (copied there beforehand). `bundle` is esbuild's `build`.
 * `extra` overrides esbuild options for both builds (for example `logLevel`).
 */
export async function bundlePage(bundle, { root, output, extra = {} }) {
  const absWorkingDir = fileURLToPath(root), outdir = fileURLToPath(output);
  const page = await bundle({ ...common, ...extra, absWorkingDir, outdir, entryPoints: { page: 'page.mjs' }, splitting: true });
  await bundle({ ...common, ...extra, absWorkingDir, outdir, entryPoints: { worker: 'worker.mjs' }, splitting: true });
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
