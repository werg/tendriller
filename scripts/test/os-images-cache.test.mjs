// The release's shared roots are cached under what they are computed from (scripts/lib/os-images.mjs):
// a package tarball swapped in place under an unchanged lockfile, then installed, computes new
// roots; an unchanged install reuses them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveWasmOsDir } from '../../tools/cli/lib/wasm-os-runtime.mjs';

const { releaseSharedRoots } = await import('../lib/os-images.mjs');

/**
 * A workspace with this checkout's wasm-os (its files copied, so it resolves packages from here),
 * and `companions` of tools, apps and peer-session linked beside it. Returns its @chronolog directory.
 */
function workspace(directory, companions = ['wasm-os-tools', 'wasm-os-apps', 'peer-session']) {
  const modules = join(directory, 'node_modules'), chronolog = join(modules, '@chronolog');
  mkdirSync(chronolog, { recursive: true });
  const source = resolveWasmOsDir();
  cpSync(join(source, 'src'), join(chronolog, 'wasm-os/src'), { recursive: true });
  cpSync(join(source, 'package.json'), join(chronolog, 'wasm-os/package.json'));
  cpSync(join(source, 'artifacts'), join(chronolog, 'wasm-os/artifacts'), { recursive: true });
  for (const name of companions) symlinkSync(join(source, '..', name), join(chronolog, name));
  for (const name of readdirSync(join(source, '../../'))) if (name !== '@chronolog' && name !== '.bin') symlinkSync(join(source, '../..', name), join(modules, name));
  return chronolog;
}

/** Run `fn` with TENDRIL_SANDBOX_ROOT at `dir`, then put it back. */
async function withSandboxRoot(dir, fn) {
  const saved = process.env.TENDRIL_SANDBOX_ROOT;
  process.env.TENDRIL_SANDBOX_ROOT = dir;
  try { return await fn(); } finally { if (saved === undefined) delete process.env.TENDRIL_SANDBOX_ROOT; else process.env.TENDRIL_SANDBOX_ROOT = saved; }
}

test('a nixpkgs tarball swapped under an unchanged lockfile computes new roots, and an unchanged install reuses them', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'os-images-cache-'));
  const saved = process.env.TENDRIL_SANDBOX_ROOT;
  try {
    const chronolog = workspace(directory);
    const lock = { lockfileVersion: 3, packages: { 'node_modules/@chronolog/wasm-os-nixpkgs': { resolved: 'file:image.tgz', integrity: 'sha512-unchanged' } } };
    writeFileSync(join(directory, 'package-lock.json'), JSON.stringify(lock));

    const tarball = join(directory, 'image.tgz'), staging = join(directory, 'staging');
    const install = programs => {
      // npm packs every file with one fixed time; an install unpacks it
      rmSync(staging, { recursive: true, force: true });
      mkdirSync(join(staging, 'package/artifacts'), { recursive: true });
      writeFileSync(join(staging, 'package/package.json'), JSON.stringify({ name: '@chronolog/wasm-os-nixpkgs', version: '0.1.0' }));
      writeFileSync(join(staging, 'package/preinstalled.json'), JSON.stringify({ programs }));
      writeFileSync(join(staging, 'package/artifacts/program.wasm'), programs);
      for (const file of ['package/package.json', 'package/preinstalled.json', 'package/artifacts/program.wasm']) utimesSync(join(staging, file), 499162500, 499162500);
      execFileSync('tar', ['-czf', tarball, '-C', staging, 'package']);
      const target = join(chronolog, 'wasm-os-nixpkgs');
      rmSync(target, { recursive: true, force: true });
      mkdirSync(target);
      execFileSync('tar', ['-xzf', tarball, '-C', target, '--strip-components=1']);
    };
    process.env.TENDRIL_SANDBOX_ROOT = join(chronolog, 'wasm-os');
    assert.equal(resolveWasmOsDir(), process.env.TENDRIL_SANDBOX_ROOT);

    let computed = 0;
    const compute = roots => async () => { computed++; return roots; };
    // The builds the images pin are roots of the release too; a wasm-os that names none gives none
    const first = { osImages: ['a1'.repeat(32), 'b1'.repeat(32)], kitContent: ['c1'.repeat(32)], osImageBuilds: ['d1'.repeat(32)] };
    const second = { osImages: ['a2'.repeat(32), 'b2'.repeat(32)], kitContent: ['c1'.repeat(32)] };
    const secondRoots = { ...second, osImageBuilds: [] };

    install('version one');
    assert.deepEqual(await releaseSharedRoots(directory, { compute: compute(first) }), first);
    assert.deepEqual(await releaseSharedRoots(directory, { compute: compute(second) }), first, 'an unchanged install reuses its roots');
    assert.equal(computed, 1);

    // The same lockfile, the same sizes and times: another tarball's contents
    const size = statSync(tarball).size;
    install('version two');
    assert.ok(Math.abs(statSync(tarball).size - size) < 64);
    assert.deepEqual(await releaseSharedRoots(directory, { compute: compute(second) }), secondRoots, 'new image contents compute new roots');
    assert.equal(computed, 2);
    assert.deepEqual(await releaseSharedRoots(directory, { compute: compute(first) }), secondRoots);
    assert.equal(computed, 2);
  } finally {
    if (saved === undefined) delete process.env.TENDRIL_SANDBOX_ROOT; else process.env.TENDRIL_SANDBOX_ROOT = saved;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a build whose installed wasm-os cannot compute the image roots, or that has no tools or apps, fails naming the cause and caches nothing', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'os-images-stale-'));
  try {
    // A stale install: a wasm-os older than the release's, without osImageRoot
    const stale = join(directory, 'stale');
    const chronolog = workspace(stale);
    writeFileSync(join(chronolog, 'wasm-os/src/os.mjs'), 'export const PREINSTALLED_DIR = null;\n');
    await withSandboxRoot(join(chronolog, 'wasm-os'), () => assert.rejects(releaseSharedRoots(stale),
      error => error.code === 'SHARED_ROOTS_UNAVAILABLE' && /has no osImageRoot/u.test(error.message) && /run npm ci/u.test(error.message)));
    assert.equal(existsSync(join(stale, '.cache/os-images.json')), false, 'nothing is cached');

    // Images, but no tools or apps installed: no kit content root
    const bare = join(directory, 'bare');
    const without = workspace(bare, ['peer-session']);
    writeFileSync(join(without, 'wasm-os/src/os.mjs'), `export const PREINSTALLED_DIR = null;
export async function osImageRoot(cas, { exceptions } = {}) { return { ref: 'cas:sha256-' + (exceptions ? 'e' : 'b').repeat(64) }; }\n`);
    await withSandboxRoot(join(without, 'wasm-os'), () => assert.rejects(releaseSharedRoots(bare),
      error => error.code === 'SHARED_ROOTS_UNAVAILABLE' && /no kit content root/u.test(error.message) && /run npm ci/u.test(error.message)));
    assert.equal(existsSync(join(bare, '.cache/os-images.json')), false, 'nothing is cached');

    // A cache an older build wrote with empty lists is computed again, and refused
    await withSandboxRoot(join(chronolog, 'wasm-os'), async () => {
      const { sharedRootsInputs } = await import('../lib/os-images.mjs');
      mkdirSync(join(stale, '.cache'));
      writeFileSync(join(stale, '.cache/os-images.json'), JSON.stringify({ key: await sharedRootsInputs(), osImages: [], kitContent: [] }));
      await assert.rejects(releaseSharedRoots(stale), /SHARED_ROOTS_UNAVAILABLE/u);
      // An incomplete computation is refused too
      await assert.rejects(releaseSharedRoots(stale, { compute: async () => ({ osImages: [], kitContent: ['c'.repeat(64)] }) }), /incomplete roots/u);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
