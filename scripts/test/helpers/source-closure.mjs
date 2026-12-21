// A test fixture that runs a repository script from a copy of it needs what that script really
// loads, not a list of file names someone keeps by hand: the list went stale the day a script
// gained an import (scripts/lib/owned-temp-dir.mjs, scripts/lib/temp-dir-guard.mjs) and every test
// that copied it failed with ERR_MODULE_NOT_FOUND.
//
// `copySourceClosure(root, entries, destination)` copies each entry and, transitively, every
// repository file it names by a relative specifier (`import … from './x.mjs'`, `export … from`,
// `import('./x.mjs')`, `new URL('./x.json', import.meta.url)`) to the same relative path under
// `destination`, so a script resolves its neighbours as it does in the repository. Bare
// specifiers (`node:fs`, packages) stay the fixture's to provide. A relative specifier that names
// no file is an error: an unreadable closure must not pass as a complete one.
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

// Comment lines and trailing comments are not code: blanked, keeping line numbers.
const code = text => text.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

const SPECIFIERS = [
  // import x from './a.mjs', import './a.mjs', export * from './a.mjs', export { x } from './a.mjs'
  /\b(?:import|export)\s*(?:[\w$*{}\s,]*?\s*from\s*)?(['"])(\.{1,2}\/[^'"\n]*)\1/g,
  // import('./a.mjs')
  /\bimport\s*\(\s*(['"])(\.{1,2}\/[^'"\n]*)\1\s*\)/g,
  // new URL('./a.json', import.meta.url)
  /\bnew\s+URL\s*\(\s*(['"])(\.{1,2}\/[^'"\n]*)\1\s*,\s*import\.meta\.url\s*\)/g,
];

/** The relative specifiers `text` names: strings such as './lib/x.mjs' or '../contract/y.mjs'. */
export function relativeSpecifiers(text) {
  const source = code(text);
  // (`new URL('../', import.meta.url)` names a location, such as the repository root, not a file)
  return [...new Set(SPECIFIERS.flatMap(pattern => [...source.matchAll(pattern)].map(match => match[2])))].filter(specifier => !specifier.endsWith('/'));
}

const isSource = path => /\.(?:mjs|js|cjs)$/.test(path);

/**
 * The repository files (absolute paths) `entries` (paths relative to `root`) load, the entries
 * included, in no particular order.
 */
export function sourceClosure(root, entries) {
  root = resolve(root);
  const seen = new Set(), pending = entries.map(entry => resolve(root, entry));
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    if (relative(root, file).startsWith('..')) throw new Error(`${file} lies outside ${root}`);
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`${relative(root, file)} is named but is no file`);
    seen.add(file);
    if (!isSource(file)) continue;
    for (const specifier of relativeSpecifiers(readFileSync(file, 'utf8'))) {
      const target = resolve(dirname(file), specifier);
      if (!existsSync(target)) throw new Error(`${relative(root, file)} names ${specifier}, which is no file`);
      pending.push(target);
    }
  }
  return [...seen];
}

/** Copies `entries` and their closure from `root` to the same relative paths under `destination`; returns the relative paths. */
export function copySourceClosure(root, entries, destination) {
  const copied = sourceClosure(root, entries).map(file => relative(resolve(root), file).split(sep).join('/')).sort();
  for (const path of copied) {
    mkdirSync(dirname(join(destination, path)), { recursive: true });
    copyFileSync(join(root, path), join(destination, path));
  }
  return copied;
}
