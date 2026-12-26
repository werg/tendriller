// Browsers and the Worker never compile Wasm continuations: they run programs compiled before they
// arrive (instrumented by a node device's `compileWasmContinuation`). Chronolog reaches its
// compiler and Binaryen through a string-literal `import('binaryen')`; a bundler that follows it
// pulls Binaryen (and its `node:module`) into a browser build, which fails. Every browser and
// Worker bundle Tendriller makes (the kit's SDK, home and Worker builds, a page's builds, the
// pinned page SDK) keeps that one dynamic import out. A static import of binaryen is left alone, so
// it still fails the build loudly.
import type { Plugin } from 'esbuild-wasm';

/**
 * The stub module a browser or Worker bundle loads for `import('binaryen')`.
 *
 * Chronolog's WASI process runner calls `await loadWasmContinuationCompiler()` (`await import('binaryen')`)
 * eagerly before running any dynamic-main program such as CPython (`env.dlopen`), even when all
 * needed `.so` side modules are already pre-built in the OS image. Throwing at module-evaluation
 * time broke every browser CPython/Notebook run with `proc:wasi:run_failed` before the program
 * executed a single instruction. Returning a throwing Proxy lets `loadWasmContinuationCompiler()`
 * succeed for pre-built side modules while still throwing `WASM_COMPILER_UNAVAILABLE` the moment
 * anything actually tries to invoke Binaryen.
 */
export const NO_COMPILER_SOURCE = [
  "const unavailable = () => { throw Object.assign(new Error('WASM_COMPILER_UNAVAILABLE: this bundle runs compiled programs and compiles none'), { code: 'WASM_COMPILER_UNAVAILABLE' }); };",
  "export default new Proxy(function () {}, { get(_target, prop) { if (prop === 'then') return undefined; unavailable(); }, apply: unavailable, construct: unavailable });",
].join('\n');

/** Whether an import is Chronolog's dynamic `import('binaryen')`. */
export const isCompilerImport = (args: { kind: string; path: string }): boolean => args.kind === 'dynamic-import' && args.path === 'binaryen';

/** esbuild plugin: `import('binaryen')` loads a module that throws WASM_COMPILER_UNAVAILABLE. */
export const noContinuationCompiler: Plugin = { name: 'no-continuation-compiler', setup(builder) {
  builder.onResolve({ filter: /^binaryen$/ }, args => isCompilerImport(args) ? { path: args.path, namespace: 'no-compiler' } : undefined);
  builder.onLoad({ filter: /.*/, namespace: 'no-compiler' }, () => ({ contents: NO_COMPILER_SOURCE, loader: 'js' }));
} };
