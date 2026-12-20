// The esbuild cache writes back the exact bytes of an earlier build only while every input is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDirSync } from './helpers/temp-dir.mjs';
import { createBuildCache } from '../lib/build-cache.mjs';
import { compareDigests } from '../build-output.mjs';

function fixture(t) {
  const root = tempDirSync(t, 'build-cache-');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/entry.ts'), "import { b } from './b';\nexport const a: number = b + 1;\n");
  writeFileSync(join(root, 'src/b.ts'), 'export const b = 1;\n');
  writeFileSync(join(root, 'build.mjs'), '// the build script that defines plugins\n');
  const cache = () => createBuildCache({ root, scripts: [join(root, 'build.mjs')], dir: join(root, '.cache/build'), enabled: true });
  const options = { entryPoints: [join(root, 'src/entry.ts')], outfile: join(root, 'out/entry.js'), bundle: true, format: 'esm', logLevel: 'silent' };
  return { root, cache, options, out: () => readFileSync(join(root, 'out/entry.js'), 'utf8') };
}

test('a build is reused byte for byte until a bundled file, a shadowing sibling or the build script changes', async t => {
  const fx = fixture(t);
  let cache = fx.cache();
  await cache.build(fx.options);
  const first = fx.out();
  assert.deepEqual(cache.stats, { hits: 0, misses: 1, uncached: 0 });

  writeFileSync(join(fx.root, 'out/entry.js'), 'stale');
  cache = fx.cache();
  const hit = await cache.build({ ...fx.options, metafile: true });
  assert.equal(cache.stats.hits, 0, 'asking for a metafile is a different build');
  cache = fx.cache();
  await cache.build(fx.options);
  assert.equal(cache.stats.hits, 1);
  assert.equal(fx.out(), first, 'a hit restores the stored bytes');
  assert.ok(hit.metafile.inputs['src/b.ts'] ?? Object.keys(hit.metafile.inputs).some(path => path.endsWith('src/b.ts')));

  writeFileSync(join(fx.root, 'src/b.ts'), 'export const b = 2;\n');
  cache = fx.cache();
  await cache.build(fx.options);
  assert.equal(cache.stats.misses, 1, 'an edited import is rebuilt');
  assert.match(fx.out(), /\b2\b/);

  writeFileSync(join(fx.root, 'src/b.tsx'), 'export const b = 3;\n');
  cache = fx.cache();
  await cache.build(fx.options);
  assert.equal(cache.stats.misses, 1, 'a new sibling that could shadow an import is rebuilt');

  writeFileSync(join(fx.root, 'build.mjs'), '// plugins changed\n');
  cache = fx.cache();
  await cache.build(fx.options);
  assert.equal(cache.stats.misses, 1, 'a changed build script is rebuilt');
});

test('a plugin without a declared key is never cached; a hashbang output keeps its executable mode', async t => {
  const fx = fixture(t);
  const plugin = { name: 'closure', setup() {} };
  let cache = fx.cache();
  await cache.build({ ...fx.options, plugins: [plugin] });
  await cache.build({ ...fx.options, plugins: [plugin] });
  assert.deepEqual(cache.stats, { hits: 0, misses: 0, uncached: 2 });

  writeFileSync(join(fx.root, 'src/cli.ts'), "#!/usr/bin/env node\nimport { b } from './b';\nconsole.log(b);\n");
  const options = { ...fx.options, entryPoints: [join(fx.root, 'src/cli.ts')], outfile: join(fx.root, 'out/cli.js'), plugins: [plugin] };
  cache = fx.cache();
  await cache.build(options, { pluginKeys: { closure: 'v1' } });
  const mode = statSync(join(fx.root, 'out/cli.js')).mode & 0o777;
  assert.ok(mode & 0o100, 'esbuild creates a hashbang output executable');
  rmSync(join(fx.root, 'out/cli.js'));
  writeFileSync(join(fx.root, 'out/cli.js'), 'stale', { mode: 0o644 });
  cache = fx.cache();
  await cache.build(options, { pluginKeys: { closure: 'v1' } });
  assert.equal(cache.stats.hits, 1);
  assert.equal(statSync(join(fx.root, 'out/cli.js')).mode & 0o777, mode);
});

test('the build audit names every file that differs, is missing or is extra', () => {
  assert.deepEqual(compareDigests({ a: '1', b: '2', c: '3 +x' }, { a: '1', b: '9', c: '3', d: '4' }), [
    'differs: b (cached 2, fresh 9)', 'differs: c (cached 3 +x, fresh 3)', 'only in the fresh build: d']);
  assert.deepEqual(compareDigests({ a: '1' }, {}), ['missing from the fresh build: a']);
});

// A plugin's own source and anything it embeds without esbuild reading it are not in the metafile, so the
// product builds must declare them or a stale bundle is replayed after an edit.
test('the product builds declare the no-continuation-compiler source and the home worker options as cache inputs', () => {
  const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
  for (const name of ['build.mjs', 'package-engine.mjs'])
    assert.match(read(name), /createBuildCache\(\{[^\n]*tools\/cli\/lib\/no-compiler\.mjs/, `${name} hashes the plugin that defines its no-compiler stub`);
  assert.match(read('build.mjs'), /name: "home-bundle"[\s\S]*?inputs: \(\) => \[[^\]]*join\(homeSrc, "tendril\.json"\)\]/, 'the home bundle embeds tendril.json worker options');
});
