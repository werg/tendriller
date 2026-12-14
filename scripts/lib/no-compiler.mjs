import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

// Browsers and the Worker never compile Wasm continuations: they run programs compiled before they
// arrive (instrumented by a node device's `compileWasmContinuation`). Chronolog reaches its
// compiler and Binaryen through `import('binaryen')`; in these bundles that import throws, so the
// compiler (and Binaryen's `node:module`) is never bundled. `assertNoCompiler` checks the output.
export const noContinuationCompiler = { name: 'no-continuation-compiler', setup(builder) {
  builder.onResolve({ filter: /^binaryen$/ }, args => args.kind === 'dynamic-import' ? { path: args.path, namespace: 'no-compiler' } : undefined);
  builder.onLoad({ filter: /.*/, namespace: 'no-compiler' }, () => ({
    contents: "throw Object.assign(new Error('WASM_COMPILER_UNAVAILABLE: this bundle runs compiled programs and compiles none'), { code: 'WASM_COMPILER_UNAVAILABLE' });",
    loader: 'js',
  }));
} };
// A symbol only Binaryen's own library defines
const BINARYEN_MARK = 'BinaryenModuleCreate';
/** Refuse a browser or Worker build whose outputs carry Binaryen. */
export function assertNoCompiler(paths, root = process.cwd()) {
  const files = [];
  const walk = path => {
    if (!existsSync(path)) return;
    if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
    else if (/\.(m?js)$/u.test(path)) files.push(path);
  };
  for (const path of paths) walk(path);
  const carrying = files.filter(file => readFileSync(file, 'utf8').includes(BINARYEN_MARK));
  if (carrying.length) throw new Error(`The continuation compiler (Binaryen) reached a browser or Worker bundle: ${carrying.map(file => relative(root, file)).join(', ')}`);
}
