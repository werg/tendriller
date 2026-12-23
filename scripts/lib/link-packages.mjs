// The built @tendriller/core and @tendriller/kit as packages of this repo: its tests import templates
// and kit helpers from source, and those resolve both as an installed page's workspace does.
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

/** @param {string} root the checkout, with its build in `dist` */
export function linkBuiltPackages(root) {
  if (!existsSync(join(root, 'node_modules'))) return;
  const scope = join(root, 'node_modules/@tendriller');
  mkdirSync(scope, { recursive: true });
  for (const [name, built] of [['core', 'dist/sdk'], ['kit', 'dist/kit']]) {
    if (!existsSync(join(root, built))) continue;
    rmSync(join(scope, name), { recursive: true, force: true });
    symlinkSync(join(root, built), join(scope, name), 'dir');
  }
}
