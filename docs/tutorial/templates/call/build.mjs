import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildTemplatePage } from '../../shared/page-build.mjs';

async function bundleDynamicModules(bundle, root, output, folder) {
  const dir = new URL(`./${folder}/`, root);
  if (!existsSync(dir)) return;
  const entries = (await readdir(dir, { withFileTypes: true }))
    .filter(item => item.isFile() && /\.(mjs|js)$/.test(item.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!entries.length) return;
  const outDir = new URL(`./${folder}/`, output);
  await mkdir(outDir, { recursive: true });
  // Bundle each facet/slot module standalone (splitting: false) so editing one
  // facet changes only its own SHA-256 and triggers a live hot-swap, never a reload.
  for (const item of entries) {
    await bundle({
      absWorkingDir: fileURLToPath(root),
      entryPoints: [`${folder}/${item.name}`],
      outfile: fileURLToPath(new URL(item.name.replace(/\.js$/, '.mjs'), outDir)),
      bundle: true,
      minify: true,
      splitting: false,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      logLevel: 'warning',
    });
  }
}

/** Build the call room into its own dist/ (`output`), with hot-swappable facets and slots. */
export function buildPage(context, { root = new URL('./', import.meta.url), output, bundle, params, template } = {}) {
  return buildTemplatePage(context, {
    root, output, bundle, params, template, label: 'Call page',
    async after({ output: dist }) {
      if (existsSync(new URL('facets.json', root))) await copyFile(new URL('facets.json', root), new URL('facets.json', dist));
      await bundleDynamicModules(bundle, root, dist, 'facets');
      await bundleDynamicModules(bundle, root, dist, 'slots');
    },
  });
}
