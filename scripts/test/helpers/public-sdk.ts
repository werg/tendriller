// Source-level tutorial tests resolve the public package through its actual built
// export map. Independent consumer tests separately install the packed archive.
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

interface PackageExportsMap {
  exports: Record<string, string | { default?: string }>;
}

const root = new URL('../../../dist/sdk/', import.meta.url);
const { exports: publicExports } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as PackageExportsMap;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@tendriller/core' || specifier.startsWith('@tendriller/core/')) {
      const path = specifier === '@tendriller/core' ? '.' : `.${specifier.slice('@tendriller/core'.length)}`;
      const entry = publicExports[path];
      const target = typeof entry === 'string' ? entry : entry?.default;
      if (target) return nextResolve(new URL(target, root).href, context);
    }
    return nextResolve(specifier, context);
  },
});
