// The release's shared roots are cached under what they are computed from (scripts/lib/os-images.mjs):
// a package tarball swapped in place under an unchanged lockfile, then installed, computes new
// roots; an unchanged install reuses them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveWasmOsDir } from '../../tools/cli/lib/wasm-os-runtime.mjs';
import { ownedTempDir } from './helpers/temp-dir.mjs';
import { fake } from './helpers/fake.mjs';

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
  const directory = ownedTempDir('os-images-cache-');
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
    const first = { osImages: ['a1'.repeat(32), 'b1'.repeat(32)], kitContent: ['c1'.repeat(32)], nixCatalogue: ['f1'.repeat(32)], osImageBuilds: ['d1'.repeat(32)] };
    const second = { osImages: ['a2'.repeat(32), 'b2'.repeat(32)], kitContent: ['c1'.repeat(32)], nixCatalogue: ['f1'.repeat(32)] };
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
  const directory = ownedTempDir('os-images-stale-');
  try {
    // A stale install: a wasm-os older than the release's, without osImageRoot
    const stale = join(directory, 'stale');
    const chronolog = workspace(stale);
    writeFileSync(join(chronolog, 'wasm-os/src/os.mjs'), 'export const PREINSTALLED_DIR = null;\n');
    await withSandboxRoot(join(chronolog, 'wasm-os'), () => assert.rejects(releaseSharedRoots(stale),
      (/** @type {Error & { code?: string }} */ error) => error.code === 'SHARED_ROOTS_UNAVAILABLE' && /has no osImageRoot/u.test(error.message) && /run npm ci/u.test(error.message)));
    assert.equal(existsSync(join(stale, '.cache/os-images.json')), false, 'nothing is cached');

    // Images, but no tools or apps installed: no kit content root
    const bare = join(directory, 'bare');
    const without = workspace(bare, ['peer-session']);
    writeFileSync(join(without, 'wasm-os/src/os.mjs'), `export const PREINSTALLED_DIR = null;
export async function osImageRoot(cas, { exceptions } = {}) { return { ref: 'cas:sha256-' + (exceptions ? 'e' : 'b').repeat(64) }; }\n`);
    await withSandboxRoot(join(without, 'wasm-os'), () => assert.rejects(releaseSharedRoots(bare),
      (/** @type {Error & { code?: string }} */ error) => error.code === 'SHARED_ROOTS_UNAVAILABLE' && /no kit content root/u.test(error.message) && /run npm ci/u.test(error.message)));
    assert.equal(existsSync(join(bare, '.cache/os-images.json')), false, 'nothing is cached');

    // A cache an older build wrote with empty lists is computed again, and refused
    await withSandboxRoot(join(chronolog, 'wasm-os'), async () => {
      const { sharedRootsInputs } = await import('../lib/os-images.mjs');
      mkdirSync(join(stale, '.cache'));
      writeFileSync(join(stale, '.cache/os-images.json'), JSON.stringify({ key: await sharedRootsInputs(), osImages: [], kitContent: [] }));
      await assert.rejects(releaseSharedRoots(stale), /SHARED_ROOTS_UNAVAILABLE/u);
      // An incomplete computation is refused too
      await assert.rejects(releaseSharedRoots(stale, { compute: async () => fake(({ osImages: [], kitContent: ['c'.repeat(64)], nixCatalogue: ['f'.repeat(64)] })) }), /incomplete roots/u);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Image preparation pins the coding tools' and Clang's prebuilt builds without storing them
// (wasm-os storeOsImageBuilds): a host image must store them, or the fill step has nothing to send
test('a host image stores the prebuilt tool builds its root pins, so the fill step can send them', async () => {
  const directory = ownedTempDir('os-images-builds-');
  try {
    const chronolog = workspace(directory, ['peer-session']);
    writeFileSync(join(chronolog, 'wasm-os/src/os.mjs'), `export const PREINSTALLED_DIR = null;
export async function osImageRoot(cas, { exceptions } = {}) { return { ref: 'cas:sha256-' + 'b'.repeat(64), builds: ['c'.repeat(64)] }; }
export async function storeOsImageBuilds(cas, { exceptions } = {}) {
  const hash = await cas.put(new TextEncoder().encode('a prebuilt tool build'), [], 'public');
  globalThis.__toolBuildsStored = { exceptions, hash };
  return [hash];
}\n`);
    await withSandboxRoot(join(chronolog, 'wasm-os'), async () => {
      const { osImage } = await import('../lib/os-images.mjs');
      const image = await osImage({ exceptions: 'wasm-eh-v1' });
      assert.equal(globalThis.__toolBuildsStored?.exceptions, 'wasm-eh-v1', 'the builds of the profile prepared are stored');
      assert.notEqual(await image.cas.get(globalThis.__toolBuildsStored.hash, 'public'), null, 'in the store the fill step sends from');
      assert.deepEqual(image.builds, ['c'.repeat(64)]);
    });
  } finally {
    delete globalThis.__toolBuildsStored;
    rmSync(directory, { recursive: true, force: true });
  }
});

// The key names the installed peer-session's version and files: its exports list no package.json,
// so resolving that left it null, a Chronolog pin bump kept the key, and a build baked the old pin's
// image roots while a fresh computation gave others (the Desktop e2e's fill could not provide them)
test('a Chronolog pin bump changes the key', async () => {
  const directory = ownedTempDir('os-images-pin-');
  try {
    const chronolog = workspace(directory, ['wasm-os-tools', 'wasm-os-apps']);
    const peerSession = join(chronolog, 'peer-session');
    cpSync(join(resolveWasmOsDir(), '..', 'peer-session'), peerSession, { recursive: true, dereference: true });
    const { packageDir, sharedRootsKey } = await import('../lib/os-images.mjs');
    let computed = 0;
    const compute = n => async () => { computed++; return { osImages: [`a${n}`.repeat(32), `b${n}`.repeat(32)], kitContent: ['c1'.repeat(32)], nixCatalogue: ['f1'.repeat(32)] }; };
    await withSandboxRoot(join(chronolog, 'wasm-os'), async () => {
      assert.equal(packageDir(join(chronolog, 'wasm-os'), '@chronolog/peer-session'), realpathSync(peerSession));
      assert.deepEqual((await sharedRootsKey()).missing, []);
      assert.deepEqual((await releaseSharedRoots(directory, { compute: fake(compute(1)) })).osImages, ['a1'.repeat(32), 'b1'.repeat(32)]);
      assert.deepEqual((await releaseSharedRoots(directory, { compute: fake(compute(2)) })).osImages, ['a1'.repeat(32), 'b1'.repeat(32)], 'an unchanged install reuses its roots');
      // A pin bump: another version of peer-session
      const manifest = JSON.parse(readFileSync(join(peerSession, 'package.json'), 'utf8'));
      writeFileSync(join(peerSession, 'package.json'), JSON.stringify({ ...manifest, version: `${manifest.version}-next` }));
      assert.deepEqual((await releaseSharedRoots(directory, { compute: fake(compute(2)) })).osImages, ['a2'.repeat(32), 'b2'.repeat(32)], 'a new peer-session version computes new roots');
      // The same version with other contents (a local build swapped in)
      writeFileSync(join(peerSession, 'kernel-encoding.mjs'), 'export const format = 2;\n');
      assert.deepEqual((await releaseSharedRoots(directory, { compute: fake(compute(3)) })).osImages, ['a3'.repeat(32), 'b3'.repeat(32)], 'new peer-session contents compute new roots');
      assert.equal(computed, 3);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a peer-session found nowhere is never keyed as absent: the roots are computed each time and not cached', async () => {
  const directory = ownedTempDir('os-images-unkeyed-');
  try {
    let computed = 0;
    const compute = async () => { computed++; return { osImages: ['a'.repeat(64), 'b'.repeat(64)], kitContent: ['c'.repeat(64)], nixCatalogue: ['f'.repeat(64)] }; };
    // A key computed without peer-session (an install where none resolves), and a cache written under it
    const keyOf = async () => ({ key: 'k'.repeat(64), missing: ['@chronolog/peer-session beside wasm-os'] });
    mkdirSync(join(directory, '.cache'));
    writeFileSync(join(directory, '.cache/os-images.json'), JSON.stringify({ key: 'k'.repeat(64), osImages: ['d'.repeat(64), 'e'.repeat(64)], kitContent: ['c'.repeat(64)], nixCatalogue: ['f'.repeat(64)] }));
    assert.deepEqual((await releaseSharedRoots(directory, { compute: fake(compute), keyOf })).osImages, ['a'.repeat(64), 'b'.repeat(64)], 'a key that cannot see peer-session is not trusted');
    rmSync(join(directory, '.cache/os-images.json'));
    await releaseSharedRoots(directory, { compute: fake(compute), keyOf });
    assert.equal(existsSync(join(directory, '.cache/os-images.json')), false, 'nothing is cached under such a key');
    assert.equal(computed, 2);
    // The same key with nothing missing is trusted
    writeFileSync(join(directory, '.cache/os-images.json'), JSON.stringify({ key: 'k'.repeat(64), osImages: ['d'.repeat(64), 'e'.repeat(64)], kitContent: ['c'.repeat(64)], nixCatalogue: ['f'.repeat(64)] }));
    assert.deepEqual((await releaseSharedRoots(directory, { compute: fake(compute), keyOf: async () => ({ key: 'k'.repeat(64), missing: [] }) })).osImages, ['d'.repeat(64), 'e'.repeat(64)]);
    assert.equal(computed, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
