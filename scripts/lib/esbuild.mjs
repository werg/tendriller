// esbuild as Tendriller's scripts and tests bundle with it. Chronolog reaches its Wasm continuation
// compiler through a dynamic `import('binaryen')`, which a browser or Worker bundle must never
// follow (tools/cli/lib/no-compiler.mjs). The product's own builds add `noContinuationCompiler`
// themselves (scripts/build.mjs, scripts/package-engine.mjs, tools/cli/lib); every other bundle a
// script or test makes (scripts/, test/, runtime/test, server/test) goes through here, which adds
// it to each build not for Node, so a test bundle cannot drift from what ships.
// scripts/test/no-compiler.test.mjs refuses a direct import.
import * as esbuild from 'esbuild';
import { noContinuationCompiler } from '../../tools/cli/lib/no-compiler.mjs';

/** `options` as a bundle for a browser or Worker (any platform but Node) is built: without the compiler. */
export const withoutCompiler = options => options.platform === 'node' ? options
  : { ...options, plugins: [...(options.plugins ?? []), noContinuationCompiler] };

/** esbuild's `build`, keeping Chronolog's compiler out of a browser or Worker bundle. */
export const build = options => esbuild.build(withoutCompiler(options));

/** esbuild's `context`, keeping Chronolog's compiler out of a browser or Worker bundle. */
export const context = options => esbuild.context(withoutCompiler(options));

/** esbuild's `buildSync`, which takes no plugins: for Node bundles only. */
export function buildSync(options) {
  if (options.platform !== 'node') throw new Error('buildSync takes no plugins, so it bundles for Node only: use build for a browser or Worker bundle.');
  return esbuild.buildSync(options);
}

export const { transform, transformSync, version } = esbuild;
