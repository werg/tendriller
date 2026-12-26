// Tests, scripts, benches and fixtures make temporary directories only through
// scripts/lib/owned-temp-dir.ts (`ownedTempDir`, `privateTmpdir`) or the test helper built on it
// (scripts/test/helpers/temp-dir.ts `tempDir`): a raw `mkdtemp(join(tmpdir(), …))` is deleted in
// an `after()` or `finally` that never runs when the process is killed, and such leftovers once
// filled the disk. `rawTempDirs` finds the raw ones; scripts/check-boundaries.mjs fails on any.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RawTempDirCall {
  line: number;
  call: string;
}

export interface RawTempDirFinding extends RawTempDirCall {
  path: string;
}

/** Shipped code (the CLI, the SEA launcher, the host, the runtime, the participants): not tests or scripts. */
const SHIPPED = /^(?:tools\/cli\/lib|tools\/sea|contract|server\/src|runtime\/src|session)\//;
const ALLOWED = new Map<string, string>([
  ['scripts/lib/owned-temp-dir.ts', 'the primitive itself'],
]);
const SOURCE = /\.(?:mjs|cjs|js|mts|ts)$/;

/** The calls in `text` that make a directory under the system's temporary directory without owning it: `{ line, call }`. */
export function rawTempDirCalls(text: string): RawTempDirCall[] {
  // (comment lines are not code: blanked, keeping line numbers)
  text = text.replace(/^[ \t]*(?:\/\/|\/?\*).*$/gm, '');
  // mkdtemp under another name (`{ mkdtemp: temp }`), and names bound to the temporary directory (`const scratch = tmpdir()`)
  const makers = new Set(['mkdtemp', 'mkdtempSync', ...[...text.matchAll(/\bmkdtemp(?:Sync)?\s*:\s*([\w$]+)/g)].map(match => match[1])]);
  const temporary = ['tmpdir(', 'TMPDIR', ...[...text.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:await\s+)?(?:realpath(?:Sync)?\()?(?:os\.)?tmpdir\(\)/g)].map(match => match[1])];
  const found: RawTempDirCall[] = [];
  for (const match of text.matchAll(/(?<![\w$])([\w$]+)\s*\(/g)) {
    const matchName = match[1];
    if (!matchName || !makers.has(matchName)) continue;
    // the call's arguments, to its closing parenthesis
    let depth = 0;
    let end = match.index + match[0].length - 1;
    for (; end < text.length; end++) {
      if (text[end] === '(') depth++;
      else if (text[end] === ')' && --depth === 0) break;
    }
    const call = text.slice(match.index, end + 1);
    const args = call.slice(match[0].length);
    if (temporary.some(name => name !== undefined && (name.endsWith('(') || name === 'TMPDIR' ? args.includes(name) : new RegExp(`(?<![\\w$.])${name.replace('$', '\\$')}(?![\\w$])`).test(args)))) {
      found.push({ line: text.slice(0, match.index).split('\n').length, call });
    }
  }
  return found;
}

/** Every raw temporary directory in the tracked tests, scripts, benches and fixtures under `root`: `{ path, line, call }`. */
export function rawTempDirs(root: string): RawTempDirFinding[] {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0')
    .filter(path => SOURCE.test(path) && !SHIPPED.test(path) && !ALLOWED.has(path) && !/(?:^|\/)(?:node_modules|dist)\//.test(path));
  return files.flatMap(path => {
    let text: string;
    try { text = readFileSync(join(root, path), 'utf8'); } catch { return []; }
    return text.includes('mkdtemp') ? rawTempDirCalls(text).map(found => ({ path, ...found })) : [];
  });
}
