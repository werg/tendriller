import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { build as scriptBuild } from '../lib/esbuild.mjs';
import { assertNoCompiler, noContinuationCompiler } from '../lib/no-compiler.mjs';

const root = new URL('../../', import.meta.url).pathname;
// Chronolog's compiler path: a string-literal dynamic import of Binaryen, as in compileWasmContinuation
const stdin = { contents: "export const compile = () => import('binaryen');", resolveDir: root, loader: 'js' };
const bundle = plugins => build({ stdin, bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022', logLevel: 'silent', plugins });

test('a browser bundle that reaches the compiler bundles no Binaryen, and the compiler refuses there', async t => {
  const { outputFiles: [out] } = await bundle([noContinuationCompiler]);
  assert.equal(out.text.includes('BinaryenModuleCreate'), false, 'no Binaryen in the bundle');
  const dir = mkdtempSync(join(tmpdir(), 'no-compiler-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'bundle.mjs');
  writeFileSync(file, out.text);
  assert.doesNotThrow(() => assertNoCompiler([dir], dir));
  const { compile } = await import(file);
  const mod = await compile();
  assert.throws(() => mod.default.readBinary(new Uint8Array()), { code: 'WASM_COMPILER_UNAVAILABLE' });
});

test('without the plugin the browser build fails on Binaryen; a bundle carrying Binaryen is refused', async t => {
  await assert.rejects(bundle([]), /Could not resolve "module"/);
  const dir = mkdtempSync(join(tmpdir(), 'no-compiler-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'chunk.mjs'), 'export const m = () => Module._BinaryenModuleCreate();');
  assert.throws(() => assertNoCompiler([dir], dir), /Binaryen\) reached a browser or Worker bundle: chunk\.mjs/);
});

test('a script or test bundle keeps the compiler out by itself, and a Node bundle keeps it', async () => {
  const options = { stdin, bundle: true, write: false, format: 'esm', target: 'es2022', logLevel: 'silent' };
  for (const platform of ['browser', 'neutral', undefined]) {
    const { outputFiles: [out] } = await scriptBuild({ ...options, ...(platform && { platform }), plugins: [] });
    assert.equal(out.text.includes('WASM_COMPILER_UNAVAILABLE'), true, `${platform ?? 'default'}: the compiler is stubbed`);
  }
  const { outputFiles: [node] } = await scriptBuild({ ...options, platform: 'node', external: ['binaryen'] });
  assert.equal(node.text.includes('WASM_COMPILER_UNAVAILABLE'), false, 'a Node bundle may compile');
});

// Product builds add the plugin themselves and are checked by assertNoCompiler; the build cache is
// theirs. Everything else bundles through scripts/lib/esbuild.mjs, so no test bundle drifts.
const DIRECT_ESBUILD = new Set(['scripts/lib/esbuild.mjs', 'scripts/lib/build-cache.mjs', 'scripts/test/no-compiler.test.mjs']);
const sources = dir => readdirSync(root + dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
  ? (entry.name === 'node_modules' || entry.name.startsWith('.') ? [] : sources(dir + '/' + entry.name))
  : /\.(mjs|cjs|js|ts|mts)$/u.test(entry.name) ? [dir + '/' + entry.name] : []);

test('scripts and tests (runtime and server tests too) bundle only through scripts/lib/esbuild.mjs', () => {
  const direct = /import\s*\{([^}]*)\}\s*from\s*['"]esbuild['"]|import\s*\*\s*as\s*\w+\s*from\s*['"]esbuild['"]|import\(\s*['"]esbuild['"]\s*\)|require\(\s*['"]esbuild['"]\s*\)/gu;
  const offenders = [];
  for (const file of ['scripts', 'test', 'runtime/test', 'server/test'].flatMap(sources)) {
    if (DIRECT_ESBUILD.has(file)) continue;
    for (const match of readFileSync(root + file, 'utf8').matchAll(direct)) {
      // transform and transformSync bundle nothing
      const names = match[1]?.split(',').map(name => name.trim().split(/\s+as\s+/u)[0]).filter(Boolean);
      if (!names || names.some(name => !['transform', 'transformSync', 'version'].includes(name))) offenders.push(file);
    }
  }
  assert.deepEqual(offenders, [], 'bundle through scripts/lib/esbuild.mjs (it keeps Chronolog\'s compiler out of browser bundles)');
});
