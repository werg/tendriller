#!/usr/bin/env node
// Build release artifacts (dist/, the first-app kits) from a clean snapshot of this
// working tree, without committing or touching the checkout. Release composition
// requires a clean exact commit, and several agents may share one dirty checkout; the
// snapshot is the tracked and untracked (not ignored) files as they are now, committed
// once in a private repository under --out.
//
//   npm run artifacts:snapshot -- --out DIR        # then: npm run test:chaos -- --artifact-root DIR
//
// A snapshot of an unchanged tree is reused (the tree hash is recorded in DIR/.snapshot-tree).
import { execFileSync, spawnSync } from 'node:child_process';
import type { ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const repository = resolve(import.meta.dirname, '../..');
const { values } = parseArgs({ options: { out: { type: 'string' }, force: { type: 'boolean' }, help: { type: 'boolean' } } });
if (values.help || !values.out) {
  console.log('Usage: npm run artifacts:snapshot -- --out DIR [--force]');
  process.exit(values.help ? 0 : 1);
}
const out = resolve(values.out);
if (out === repository || out.startsWith(repository + '/')) throw Error('--out must be outside the repository');

const git = (args: string[], options: Partial<ExecFileSyncOptionsWithStringEncoding> = {}): string =>
  execFileSync('git', args, { cwd: repository, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options }).trim();
const run = (command: string, args: string[], cwd: string): void => {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.status !== 0) throw Error(`${command} ${args.join(' ')} failed (${result.status ?? result.signal})`);
};

// The working tree as a git tree object, through a private copy of the index.
const index = join(tmpdir(), `tendriller-snapshot-index-${process.pid}`);
await copyFile(join(repository, '.git/index'), index);
let tree: string;
try {
  const env = { ...process.env, GIT_INDEX_FILE: index };
  git(['add', '-A'], { env });
  tree = git(['write-tree'], { env });
} finally {
  await rm(index, { force: true });
}

const marker = join(out, '.snapshot-tree');
const version = (JSON.parse(await readFile(join(repository, 'package.json'), 'utf8')) as { version: string }).version;
const built = existsSync(join(out, 'dist', `tendriller-first-app-${version}.tgz`)) && existsSync(join(out, 'dist/manifest.json'));
if (!values.force && built && (await readFile(marker, 'utf8').catch(() => '')).trim() === tree) {
  console.log(`artifacts snapshot: tree ${tree} already built in ${out}`);
  process.exit(0);
}

console.log(`artifacts snapshot: tree ${tree} -> ${out}`);
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const archive = spawnSync('git', ['archive', '--format=tar', tree], { cwd: repository, maxBuffer: 1024 * 1024 * 1024 });
if (archive.status !== 0) throw Error(`git archive failed: ${archive.stderr}`);
const extract = spawnSync('tar', ['-x', '-C', out], { input: archive.stdout, maxBuffer: 1024 * 1024 * 1024 });
if (extract.status !== 0) throw Error(`tar failed: ${extract.stderr}`);
run('git', ['init', '-q'], out);
run('git', ['add', '-A'], out);
run('git', ['-c', 'user.name=artifact-snapshot', '-c', 'user.email=artifact-snapshot@example.invalid', 'commit', '-q', '-m', `Working-tree snapshot of tree ${tree}`], out);
// Dependencies: hard links to the checkout's installed node_modules (no download); a copy across file systems.
const linked = spawnSync('cp', ['-al', join(repository, 'node_modules'), join(out, 'node_modules')]);
if (linked.status !== 0) run('cp', ['-a', join(repository, 'node_modules'), join(out, 'node_modules')], repository);
run('npm', ['run', 'build:artifacts'], out);
run('npm', ['run', 'release:artifacts'], out);
run('npm', ['--prefix', 'tools', 'ci', '--ignore-scripts'], out);
await writeFile(marker, tree + '\n');
console.log(`artifacts snapshot: built ${out} (tree ${tree}); run chaos with --artifact-root ${out}`);
