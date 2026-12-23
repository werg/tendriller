import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { build as scriptBuild } from '../lib/esbuild.mjs';
import { assertNoCompiler, noContinuationCompiler } from '../lib/no-compiler.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

const root = new URL('../../', import.meta.url).pathname;
// Chronolog's compiler path: a string-literal dynamic import of Binaryen, as in compileWasmContinuation
const stdin = { contents: "export const compile = () => import('binaryen');", resolveDir: root, loader: /** @type {const} */ ('js') };
const bundle = plugins => build({ stdin, bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022', logLevel: 'silent', plugins });

test('a browser bundle that reaches the compiler bundles no Binaryen, and the compiler refuses there', async t => {
  const { outputFiles: [out] } = await bundle([noContinuationCompiler]);
  assert.equal(out.text.includes('BinaryenModuleCreate'), false, 'no Binaryen in the bundle');
  const dir = tempDir(t, 'no-compiler-');
  const file = join(dir, 'bundle.mjs');
  writeFileSync(file, out.text);
  assert.doesNotThrow(() => assertNoCompiler([dir], dir));
  const { compile } = await import(file);
  const mod = await compile();
  assert.throws(() => mod.default.readBinary(new Uint8Array()), { code: 'WASM_COMPILER_UNAVAILABLE' });
});

test('without the plugin the browser build fails on Binaryen; a bundle carrying Binaryen is refused', async t => {
  await assert.rejects(bundle([]), /Could not resolve "module"/);
  const dir = tempDir(t, 'no-compiler-');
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
