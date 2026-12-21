// The Chronolog archives a test world installs: the tarballs package.json pins (`file:` specs, e.g.
// test/artifacts/external/chronolog-peer-session-0.2.7.tgz), else the commit-named archives an
// earlier pin left in test/artifacts or a local build left in dist.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const NAMES = [['session', 'peer-session'], ['pack', 'pack']];

export function chronologArchives(root) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const specs = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies };
  const out = {};
  for (const [role, name] of NAMES) {
    const spec = specs[`@chronolog/${name}`];
    const candidates = [];
    if (typeof spec === 'string' && spec.startsWith('file:')) candidates.push(join(root, spec.slice('file:'.length)));
    const provenance = join(root, 'node_modules/@chronolog', name, 'provenance.json');
    if (existsSync(provenance)) {
      const { source, dirty } = JSON.parse(readFileSync(provenance, 'utf8'));
      if (source) candidates.push(
        join(root, 'test/artifacts', `chronolog-${name}-${source.slice(0, 8)}${dirty ? '-dirty' : ''}.tgz`),
        join(root, 'test/artifacts', `chronolog-${name}-${source.slice(0, 8)}-dirty.tgz`),
        join(root, 'dist', `chronolog-${name}-${source}.tgz`));
    }
    out[role] = candidates.find(path => existsSync(path));
    if (!out[role]) throw Error(`No archive for @chronolog/${name} (looked in ${candidates.join(', ') || 'nothing: no file: spec or provenance'})`);
  }
  return out;
}
