// Whether dist/ was built from this checkout. A browser e2e unpacks its engine and kit from
// <root>/dist but copies page templates from the checkout, so a dist built from another commit runs
// one revision's pages on another's helpers and runtime, and its result says nothing about either
// (the Desktop e2e's wm17 and wm18 ran c06d21ca's pages on a kit built from 11ffcc43 with
// uncommitted changes). dist/provenance.json names the commit it was built from and whether that
// tree was clean (scripts/package-engine.mjs).
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

// Paths no dist artifact is built from: dist itself and server/public (build outputs, directories or
// links to another checkout's), the repository's
// scripts other than the build's own and the scripts/lib modules they import (no tarball ships
// scripts/), a package's own test directory (runtime/test, tools/cli/test; the top-level test/
// pins the artifacts the build installs, so it counts) and test files, CI workflows, and Markdown
// outside the tutorial. `buildLibs`: the scripts/lib paths the build imports.
const buildScript = path => /^scripts\/(build[^/]*|package-[^/]*)\.mjs$/u.test(path);
const testPath = path => path.split('/').slice(1, -1).some(part => part === 'test' || part === 'tests') ||
  /\.(test|spec)\.[cm]?[jt]s$/u.test(path);
export const notBuilt = (path, buildLibs = new Set()) => path === 'dist' || path.startsWith('dist/') ||
  path === 'server/public' || path.startsWith('server/public/') ||
  (path.startsWith('scripts/') && !buildScript(path) && !buildLibs.has(path)) || testPath(path) ||
  path.startsWith('.github/') || (path.endsWith('.md') && !path.startsWith('docs/tutorial/'));

/** The scripts/lib modules the build scripts import, directly or through one another, as the checkout holds them. */
export function buildLibs(root) {
  const read = path => { try { return readFileSync(join(root, path), 'utf8'); } catch { return ''; } };
  const libs = new Set();
  const visit = (text, base) => {
    for (const [, spec] of text.matchAll(/['"](\.{1,2}\/[^'"]+\.mjs)['"]/gu)) {
      const path = posix.normalize(posix.join(base, spec));
      if (path.startsWith('scripts/lib/') && !libs.has(path)) { libs.add(path); visit(read(path), posix.dirname(path)); }
    }
  };
  let scripts = [];
  try { scripts = readdirSync(join(root, 'scripts')).map(name => `scripts/${name}`).filter(buildScript); } catch {}
  for (const path of scripts) visit(read(path), 'scripts');
  return libs;
}

/**
 * Null when <root>/dist was built clean from a commit whose built files the checkout (commits and
 * uncommitted changes, untracked files) still holds unchanged; otherwise why not, naming the build,
 * the checkout and up to ten files that differ.
 */
export function staleDist(root, { built = (libs => path => !notBuilt(path, libs))(buildLibs(root)) } = {}) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  let provenance;
  try {
    provenance = JSON.parse(readFileSync(join(root, 'dist', 'provenance.json'), 'utf8'));
  } catch (error) {
    return `dist/provenance.json is unreadable (${/** @type {NodeJS.ErrnoException} */ (error).code ?? /** @type {Error} */ (error).message}): build dist at this checkout first`;
  }
  const source = typeof provenance?.source === 'string' ? provenance.source : '';
  if (provenance?.dirty !== false) return `dist was built from ${source.slice(0, 8) || 'an unnamed commit'} with uncommitted changes: rebuild it from a clean checkout`;
  try {
    git('cat-file', '-e', `${source}^{commit}`);
  } catch {
    return `dist was built from ${source.slice(0, 8) || 'an unnamed commit'}, which this repository does not have: rebuild dist at this checkout`;
  }
  // The packed host serves the runtime and the starter workspace from server/public (wrangler's
  // assets, another build output): it must hold the runtime dist names
  let runtime = null;
  try { runtime = JSON.parse(readFileSync(join(root, 'dist', 'runtime', 'package.json'), 'utf8'))?.tendriller?.runtime ?? null; } catch {}
  if (typeof runtime === 'string' && !existsSync(join(root, 'server', 'public', '_tendril', 'runtime', runtime, 'tendril.js')))
    return `server/public does not serve the runtime dist names (${runtime.slice(0, 8)}): build server/public with dist, or link the checkout's server/public that was built with it`;
  const head = git('rev-parse', '--short=8', 'HEAD');
  // Tracked files changed since the build, committed or not, and files the checkout adds untracked
  const differ = [...git('diff', '--name-only', source, '--').split('\n'), ...git('ls-files', '--others', '--exclude-standard').split('\n')]
    .filter(path => path && built(path));
  if (differ.length === 0) return null;
  return `dist was built from ${source.slice(0, 8)}, but this checkout (${head}, with its uncommitted changes) differs in ${differ.length} file(s) dist is built from: ` +
    `${differ.slice(0, 10).join(', ')}${differ.length > 10 ? ', …' : ''}. Rebuild dist at this checkout, or test at ${source.slice(0, 8)}`;
}
