import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { noContinuationCompiler } from '../lib/no-compiler.ts';

test('a browser bundle that reaches Chronolog\'s compiler holds no Binaryen', async () => {
  const { outputFiles: [out] } = await build({
    stdin: { contents: "export const compile = () => import('binaryen');", resolveDir: new URL('../../', import.meta.url).pathname, loader: 'js' },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    logLevel: 'silent',
    plugins: [noContinuationCompiler],
  });
  assert.equal(out.text.includes('BinaryenModuleCreate'), false);
});
