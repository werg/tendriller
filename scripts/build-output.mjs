#!/usr/bin/env node
// The build outputs `npm run check:build` leaves for the tests and for packaging, moved between
// CI jobs as one archive, and compared against a from-scratch build.
//
//   node scripts/build-output.mjs pack <archive.tar>      archive the outputs of this checkout
//   node scripts/build-output.mjs unpack <archive.tar>    restore them (and the @tendriller/kit link)
//   node scripts/build-output.mjs compare <archive.tar>   fail unless this checkout's outputs have
//                                                          exactly the archive's files and bytes
//
// tar keeps modes and links, which CI's artifact upload does not.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ownedTempDir } from './lib/owned-temp-dir.mjs';

const root = resolve(import.meta.dirname, '..');
export const BUILD_OUTPUTS = ['dist', 'server/public', 'server/src/runtime-release.json'];

/** sha256 of every file under the outputs (links by target), keyed by repository-relative path. */
export function outputDigests(base) {
  const digests = {};
  const walk = path => {
    const stat = lstatSync(path);
    const rel = relative(base, path).split('\\').join('/');
    if (stat.isSymbolicLink()) digests[rel] = 'link:' + readlinkSync(path);
    else if (stat.isDirectory()) for (const name of readdirSync(path).sort()) walk(join(path, name));
    else digests[rel] = createHash('sha256').update(readFileSync(path)).digest('hex') + (stat.mode & 0o111 ? ' +x' : '');
  };
  for (const output of BUILD_OUTPUTS) if (existsSync(join(base, output))) walk(join(base, output));
  return digests;
}

export function compareDigests(expected, actual) {
  const problems = [];
  for (const [path, digest] of Object.entries(expected)) {
    if (!(path in actual)) problems.push(`missing from the fresh build: ${path}`);
    else if (actual[path] !== digest) problems.push(`differs: ${path} (cached ${digest.slice(0, 16)}, fresh ${actual[path].slice(0, 16)})`);
  }
  for (const path of Object.keys(actual)) if (!(path in expected)) problems.push(`only in the fresh build: ${path}`);
  return problems;
}

function linkKit() {
  // Mirrors scripts/build.mjs: tests of docs/tutorial resolve @tendriller/kit from the built kit.
  const kit = join(root, 'dist/kit');
  if (!existsSync(join(root, 'node_modules')) || !existsSync(kit)) return;
  const scope = join(root, 'node_modules/@tendriller');
  mkdirSync(scope, { recursive: true });
  rmSync(join(scope, 'kit'), { recursive: true, force: true });
  symlinkSync(kit, join(scope, 'kit'), 'dir');
}

function main(/** @type {string[]} */ [command, archive]) {
  if (!archive) throw Error('usage: node scripts/build-output.mjs pack|unpack|compare <archive.tar>');
  archive = resolve(archive);
  if (command === 'pack') {
    const missing = BUILD_OUTPUTS.filter(path => !existsSync(join(root, path)));
    if (missing.length) throw Error(`no build output at ${missing.join(', ')}: run npm run check:build first`);
    execFileSync('tar', ['-cf', archive, '-C', root, ...BUILD_OUTPUTS]);
    console.log(`Packed ${Object.keys(outputDigests(root)).length} build output files into ${archive}`);
  } else if (command === 'unpack') {
    for (const path of BUILD_OUTPUTS) rmSync(join(root, path), { recursive: true, force: true });
    execFileSync('tar', ['-xf', archive, '-C', root]);
    linkKit();
    console.log(`Restored ${Object.keys(outputDigests(root)).length} build output files from ${archive}`);
  } else if (command === 'compare') {
    const scratch = ownedTempDir('tendriller-build-output-');
    try {
      execFileSync('tar', ['-xf', archive, '-C', scratch]);
      const problems = compareDigests(outputDigests(scratch), outputDigests(root));
      if (problems.length) {
        console.error(`::error title=Build cache audit::The cached build differs from a from-scratch build in ${problems.length} file(s)`);
        for (const problem of problems) console.error(`  ${problem}`);
        return 1;
      }
      console.log(`The cached build and a from-scratch build have the same ${Object.keys(outputDigests(root)).length} files, byte for byte.`);
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  } else throw Error(`unknown command ${command}`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
