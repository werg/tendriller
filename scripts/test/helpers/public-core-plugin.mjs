import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Resolve fixture imports through the built public contract. Deliberate fixture
// overrides can precede this plugin; new SDK imports need no duplicate path map.
export const publicCorePlugin = {
  name: 'built-public-core',
  setup(builder) {
    const root = new URL('../../../dist/sdk/', import.meta.url);
    const { exports: entries } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
    builder.onResolve({ filter: /^@tendriller\/core(\/.*)?$/ }, ({path}) => {
      const key = path === '@tendriller/core' ? '.' : '.' + path.slice('@tendriller/core'.length);
      const entry = entries[key];
      const target = typeof entry === 'string' ? entry : entry?.default;
      return target ? {path:fileURLToPath(new URL(target, root))}
        : {errors:[{text:'No runtime export for ' + path}]};
    });
  },
};
