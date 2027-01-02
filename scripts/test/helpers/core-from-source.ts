// The kit's helpers import `@tendriller/core/*` as a page's application does. Import this file first, and what a
// test imports with `import()` afterwards, or a helper loads later, gets this checkout's sources: the files that
// the type check reads for these names (tsconfig.base-paths.json), else the module of that name in `session/`.
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

const ROOT = new URL('../../../', import.meta.url);
const { compilerOptions: { paths } } = JSON.parse(readFileSync(new URL('tsconfig.base-paths.json', ROOT), 'utf8').replace(/^\s*\/\/.*$/gmu, '')) as
  { compilerOptions: { paths: Record<string, string[]> } };
/** The source file of a `@tendriller/core/*` name, for a test's own bundle as for its imports. */
export const coreSource = (specifier: string): URL => new URL(paths[specifier]?.[0] ?? `session/${specifier.slice('@tendriller/core/'.length)}.ts`, ROOT);
registerHooks({
  resolve: (specifier, context, next) => (specifier.startsWith('@tendriller/core/')
    ? { url: coreSource(specifier).href, shortCircuit: true }
    : next(specifier, context)),
});
