import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { exportFile, resolvePackageExport } from '../lib/package-exports.mjs';

// Chronolog OS names its files beside their declarations (`{ types, default }`), the Tendriller
// core as `{ types, import }`, the kit as plain strings: a bundle resolves all three.
test('a package export resolves to its file, however the package writes it', () => {
  const pkg = { exports: { '.': './index.mjs', './os': { types: './types/os.d.mts', default: './src/os.mjs' }, './setup': { types: './setup.d.mts', import: './setup.mjs' },
    './helpers/*': './helpers/*.mjs', './types-only': { types: './only.d.mts' } } };
  assert.equal(resolvePackageExport('pkg', pkg), join('pkg', 'index.mjs'));
  assert.equal(resolvePackageExport('pkg', pkg, 'os'), join('pkg', 'src/os.mjs'));
  assert.equal(resolvePackageExport('pkg', pkg, 'setup'), join('pkg', 'setup.mjs'));
  assert.equal(resolvePackageExport('pkg', pkg, 'helpers/tunnel'), join('pkg', 'helpers/tunnel.mjs'));
  assert.equal(exportFile(pkg.exports['./types-only']), null);
  assert.equal(resolvePackageExport('pkg', pkg, 'missing'), null);
});
