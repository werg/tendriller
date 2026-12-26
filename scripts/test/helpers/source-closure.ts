// A test fixture that runs a repository script from a copy of it needs what that script really
// loads, not a list of file names someone keeps by hand: the list went stale the day a script
// gained an import (scripts/lib/owned-temp-dir.ts, scripts/lib/temp-dir-guard.ts) and every test
// that copied it failed with ERR_MODULE_NOT_FOUND.
//
// `copySourceClosure(root, entries, destination)` copies each entry and, transitively, every
// repository file it names by a relative specifier (`import … from './x.ts'`, `export … from`,
// `import('./x.ts')`, `new URL('./x.json', import.meta.url)`) to the same relative path under
// `destination`, so a script resolves its neighbours as it does in the repository. Bare
// specifiers (`node:fs`, packages) stay the fixture's to provide. A relative specifier that names
// no file is an error: an unreadable closure must not pass as a complete one.
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

// Comment lines and trailing comments are not code: blanked, keeping line numbers.
const code = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

const SPECIFIERS: readonly RegExp[] = [
  // import x from './a.ts', import './a.ts', export * from './a.ts', export { x } from './a.ts'
  /\b(?:import|export)\s*(?:[\w$*{}\s,]*?\s*from\s*)?(['"])(\.{1,2}\/[^'"\n]*)\1/g,
  // import('./a.ts')
  /\bimport\s*\(\s*(['"])(\.{1,2}\/[^'"\n]*)\1\s*\)/g,
  // new URL('./a.json', import.meta.url)
  /\bnew\s+URL\s*\(\s*(['"])(\.{1,2}\/[^'"\n]*)\1\s*,\s*import\.meta\.url\s*\)/g,
];

/** The relative specifiers `text` names: strings such as './lib/x.ts' or '../contract/y.ts'. */
export function relativeSpecifiers(text: string): string[] {
  const source = code(text);
  // (`new URL('../', import.meta.url)` names a location, such as the repository root, not a file)
  return [...new Set(SPECIFIERS.flatMap(pattern => [...source.matchAll(pattern)].map(match => match[2])))].filter(
    specifier => !specifier.endsWith('/'),
  );
}

const isSource = (path: string): boolean => /\.(?:mjs|js|cjs|mts|cts|ts)$/.test(path) && !/\.d\.[mc]?ts$/.test(path);

/**
 * The repository files (absolute paths) `entries` (paths relative to `root`) load, the entries
 * included, in no particular order.
 */
export function sourceClosure(root: string, entries: readonly string[]): string[] {
  const resolvedRoot = resolve(root);
  const seen = new Set<string>();
  const pending = entries.map(entry => resolve(resolvedRoot, entry));
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    if (relative(resolvedRoot, file).startsWith('..')) throw new Error(`${file} lies outside ${resolvedRoot}`);
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`${relative(resolvedRoot, file)} is named but is no file`);
    seen.add(file);
    if (!isSource(file)) continue;
    for (const specifier of relativeSpecifiers(readFileSync(file, 'utf8'))) {
      const target = resolve(dirname(file), specifier);
      if (!existsSync(target)) throw new Error(`${relative(resolvedRoot, file)} names ${specifier}, which is no file`);
      pending.push(target);
    }
  }
  return [...seen];
}

/** Copies `entries` and their closure from `root` to the same relative paths under `destination`; returns the relative paths. */
export function copySourceClosure(root: string, entries: readonly string[], destination: string): string[] {
  const resolvedRoot = resolve(root);
  const copied = sourceClosure(resolvedRoot, entries)
    .map(file => relative(resolvedRoot, file).split(sep).join('/'))
    .sort();
  for (const path of copied) {
    mkdirSync(dirname(join(destination, path)), { recursive: true });
    copyFileSync(join(resolvedRoot, path), join(destination, path));
  }
  return copied;
}
