// The runtime files a release's boot needs come from the runtime build's own module graph
// (scripts/lib/runtime-boot.ts): the Service Worker saves exactly them before a page switches.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from '../lib/esbuild.ts';
import { addRuntimeOutputs, runtimeBootClosure } from '../lib/runtime-boot.ts';
import { tempDir } from './helpers/temp-dir.ts';

test('the boot closure is the roots and what they import statically, not what loads on demand', async t => {
  const directory = tempDir(t, 'runtime-boot-');
  const assets = join(directory, 'assets');
  await writeFile(join(directory, 'shared.mjs'), 'export const shared = () => "shared";\n');
  await writeFile(join(directory, 'later.mjs'), 'export const later = () => "later";\n');
  await writeFile(join(directory, 'tendril.mjs'), 'import { shared } from "./shared.mjs";\nexport const boot = () => [shared(), import("./later.mjs")];\n');
  await writeFile(join(directory, 'kernel.mjs'), 'import { shared } from "./shared.mjs";\nexport const kernel = () => shared();\n');
  await writeFile(join(directory, 'sw.mjs'), 'self.addEventListener("fetch", () => {});\n');
  const graph: Record<string, string[]> = {};
  // An ES module build split into chunks: the boot entry imports the shared chunk, loads `later` on demand
  const split = await build({
    entryPoints: { tendril: join(directory, 'tendril.mjs'), kernel: join(directory, 'kernel.mjs'), later: join(directory, 'later.mjs') },
    bundle: true,
    splitting: true,
    format: 'esm',
    outdir: assets,
    chunkNames: 'chunk-[hash]',
    metafile: true,
    absWorkingDir: directory,
    logLevel: 'silent',
  });
  addRuntimeOutputs(graph, split.metafile, { assets, workingDirectory: directory });
  const sw = await build({
    entryPoints: [join(directory, 'sw.mjs')],
    bundle: true,
    format: 'iife',
    outfile: join(assets, 'sw.js'),
    metafile: true,
    absWorkingDir: directory,
    logLevel: 'silent',
  });
  addRuntimeOutputs(graph, sw.metafile, { assets, workingDirectory: directory });
  const chunks = Object.keys(graph).filter(path => path.startsWith('chunk-'));
  assert.equal(chunks.length, 1, JSON.stringify(graph));
  assert.deepEqual([...runtimeBootClosure(graph, ['tendril.js', 'sw.js'])].sort(), [chunks[0], 'sw.js', 'tendril.js'].sort());
  // A root the build did not produce is refused
  assert.throws(() => runtimeBootClosure(graph, ['tendril.js', 'missing.js']), /produced no missing\.js/);
});
