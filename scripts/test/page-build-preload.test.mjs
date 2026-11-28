// The starter page build preloads only what the document's main module graph needs first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { bundlePage } from '../../docs/tutorial/shared/page-build.mjs';

test('index.html preloads configuration.json, page.mjs and its first-level imports, never the Worker graph or WASM', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'page-build-'));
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
    await writeFile(join(out, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body></body></html>');
    await bundlePage(build, { root: pathToFileURL(src + '/'), output: pathToFileURL(out + '/'), extra: { logLevel: 'silent' } });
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
  } finally { await rm(dir, { recursive: true, force: true }); }
});
