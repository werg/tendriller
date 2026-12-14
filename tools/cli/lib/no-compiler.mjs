// Browsers and the Worker never compile Wasm continuations: they run programs compiled before they
// arrive (instrumented by a node device's `compileWasmContinuation`). Chronolog reaches its
// compiler and Binaryen through a string-literal `import('binaryen')`; a bundler that follows it
// pulls Binaryen (and its `node:module`) into a browser build, which fails. Every browser and
// Worker bundle Tendriller makes (the kit's SDK, home and Worker builds, a page's builds, the
// pinned page SDK) keeps that one dynamic import out. A static import of binaryen is left alone, so
// it still fails the build loudly.

/** The error a browser or Worker bundle throws when something there asks for the compiler. */
export const NO_COMPILER_SOURCE = "throw Object.assign(new Error('WASM_COMPILER_UNAVAILABLE: this bundle runs compiled programs and compiles none'), { code: 'WASM_COMPILER_UNAVAILABLE' });";

/** Whether an import is Chronolog's dynamic `import('binaryen')`. */
export const isCompilerImport = args => args.kind === 'dynamic-import' && args.path === 'binaryen';

/** esbuild plugin: `import('binaryen')` loads a module that throws WASM_COMPILER_UNAVAILABLE. */
export const noContinuationCompiler = { name: 'no-continuation-compiler', setup(builder) {
  builder.onResolve({ filter: /^binaryen$/ }, args => isCompilerImport(args) ? { path: args.path, namespace: 'no-compiler' } : undefined);
  builder.onLoad({ filter: /.*/, namespace: 'no-compiler' }, () => ({ contents: NO_COMPILER_SOURCE, loader: 'js' }));
} };
