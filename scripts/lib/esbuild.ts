// esbuild as Tendriller's scripts and tests bundle with it. Chronolog reaches its Wasm continuation
// compiler through a dynamic `import('binaryen')`, which a browser or Worker bundle must never
// follow (tools/cli/lib/no-compiler.ts). The product's own builds add `noContinuationCompiler`
// themselves (scripts/build.mjs, scripts/package-engine.ts, tools/cli/lib); every other bundle a
// script or test makes (scripts/, test/, runtime/test, server/test) goes through here, which adds
// it to each build not for Node, so a test bundle cannot drift from what ships.
import * as esbuild from 'esbuild';
import { noContinuationCompiler } from '../../tools/cli/lib/no-compiler.ts';

/** `options` as a bundle for a browser or Worker (any platform but Node) is built: without the compiler. */
export function withoutCompiler<T extends esbuild.BuildOptions>(options: T): T {
  return options.platform === 'node'
    ? options
    : { ...options, plugins: [...(options.plugins ?? []), noContinuationCompiler] };
}

/** esbuild's `build`, keeping Chronolog's compiler out of a browser or Worker bundle. */
export function build<T extends esbuild.BuildOptions>(options: T): Promise<esbuild.BuildResult<T>> {
  return esbuild.build(withoutCompiler(options) as esbuild.BuildOptions) as Promise<esbuild.BuildResult<T>>;
}

/** esbuild's `context`, keeping Chronolog's compiler out of a browser or Worker bundle. */
export function context<T extends esbuild.BuildOptions>(options: T): Promise<esbuild.BuildContext<T>> {
  return esbuild.context(withoutCompiler(options) as esbuild.BuildOptions) as Promise<esbuild.BuildContext<T>>;
}

/** esbuild's `buildSync`, which takes no plugins: for Node bundles only. */
export function buildSync<T extends esbuild.BuildOptions>(options: T): esbuild.BuildResult<T> {
  if (options.platform !== 'node') throw new Error('buildSync takes no plugins, so it bundles for Node only: use build for a browser or Worker bundle.');
  return esbuild.buildSync(options as esbuild.BuildOptions) as esbuild.BuildResult<T>;
}

export const { transform, transformSync, version } = esbuild;
