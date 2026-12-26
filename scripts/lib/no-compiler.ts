import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

// The plugin lives with the tools package, whose page builds use it too; `assertNoCompiler` checks
// the kit's own browser and Worker outputs.
export { noContinuationCompiler } from '../../tools/cli/lib/no-compiler.ts';
// A symbol only Binaryen's own library defines
const BINARYEN_MARK = 'BinaryenModuleCreate';

/** Refuse a browser or Worker build whose outputs carry Binaryen. */
export function assertNoCompiler(paths: string[], root: string = process.cwd()): void {
  const files: string[] = [];
  const walk = (path: string): void => {
    if (!existsSync(path)) return;
    if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
    else if (/\.(m?js)$/u.test(path)) files.push(path);
  };
  for (const path of paths) walk(path);
  const carrying = files.filter(file => readFileSync(file, 'utf8').includes(BINARYEN_MARK));
  if (carrying.length) throw new Error(`The continuation compiler (Binaryen) reached a browser or Worker bundle: ${carrying.map(file => relative(root, file)).join(', ')}`);
}
