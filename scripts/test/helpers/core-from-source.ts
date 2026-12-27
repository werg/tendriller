// The kit's helpers import `@tendriller/core/*` as a page's application does. Import this file first, and what a
// test imports with `import()` afterwards, or a helper loads later, gets this checkout's `session/` modules.
import { registerHooks } from 'node:module';

const SESSION = new URL('../../../session/', import.meta.url);
registerHooks({
  resolve: (specifier, context, next) => (specifier.startsWith('@tendriller/core/')
    ? { url: new URL(specifier.slice('@tendriller/core/'.length) + '.ts', SESSION).href, shortCircuit: true } : next(specifier, context)),
});
