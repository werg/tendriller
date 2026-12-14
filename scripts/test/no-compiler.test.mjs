import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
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
  await assert.rejects(compile(), { code: 'WASM_COMPILER_UNAVAILABLE' });
});

test('without the plugin the browser build fails on Binaryen; a bundle carrying Binaryen is refused', async t => {
  await assert.rejects(bundle([]), /Could not resolve "module"/);
  const dir = mkdtempSync(join(tmpdir(), 'no-compiler-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'chunk.mjs'), 'export const m = () => Module._BinaryenModuleCreate();');
  assert.throws(() => assertNoCompiler([dir], dir), /Binaryen\) reached a browser or Worker bundle: chunk\.mjs/);
});
