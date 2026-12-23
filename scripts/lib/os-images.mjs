// The shared roots a release admits (docs/design/SHARED_OS_IMAGE.md): its OS images
// (runtime-release.json `osImages`), the roots `@chronolog/wasm-os` computes from the installed
// `@chronolog/wasm-os-nixpkgs` for the base profile and the exceptions profile Desktops use, and
// its kit content (`kitContent`), the root over the installed `@chronolog/wasm-os-tools` and
// `@chronolog/wasm-os-apps` (docs/tutorial/shared/helpers/kit-content.mjs), and the builds the OS
// images' packages pin (`osImageBuilds`: the Python image's, the coding tools' and Clang's one-shot
// builds, which no image's closure carries, so the host holds each as a root of its own), and the
// catalogue of converted nixpkgs packages wasm-os ships the index of (`nixCatalogue`). Computing them takes
// half a minute, so the answer is kept in .cache/ under a digest of what they are computed from: the
// installed files of every package that goes into them (wasm-os, the image, the tools and apps,
// peer-session's CAS encoding) and this builder's own code. A package swapped in place under an
// unchanged lockfile (a local override, fetch-artifacts bringing a new release) changes the digest,
// so the roots are computed again, never reused. A package found nowhere is no input: the key
// would not change when it does, so the roots are then computed every time and never cached (a
// peer-session its exports kept unresolved left a Chronolog pin bump keyed as before, and a build
// baked the old pin's roots).
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveWasmOsDir } from '../../tools/cli/lib/wasm-os-runtime.mjs';

export const OS_IMAGE_PROFILES = Object.freeze([undefined, 'wasm-eh-v1']);
/** Bumped when what the cache holds, or how its digest is taken, changes. */
const CACHE_FORMAT = 'tendriller-shared-roots-cache/v5';
const KIT_CONTENT_MODULE = new URL('../../docs/tutorial/shared/helpers/kit-content.mjs', import.meta.url);

/**
 * The image's nodes and root for one profile, stored in a fresh in-memory CAS (the fill step's
 * input), and the roots of the builds its packages pin (`builds`; none from a wasm-os that names
 * none).
 */
export async function osImage(/** @type {{ exceptions?: string }} */ { exceptions } = {}) {
  const os = await import(pathToFileURL(join(resolveWasmOsDir(), 'src/os.mjs')).href);
  if (typeof os.osImageRoot !== 'function') return null;
  const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  try {
    const root = await os.osImageRoot(cas, { exceptions });
    // The coding tools' and Clang's prebuilt builds the root pins are pinned, not stored, by image
    // preparation: store them here so the fill step can send them (a wasm-os without it has none).
    await os.storeOsImageBuilds?.(cas, { exceptions });
    return { cas, ref: root.ref, builds: Array.isArray(root.builds) ? root.builds : [] };
  } catch (error) {
    if (String(/** @type {Error} */ (error)?.message).startsWith('PREINSTALLED_IMAGE_MISSING')) return null;
    throw error;
  }
}

/** The kit content root over this checkout's tools and apps, stored in a fresh in-memory CAS (the fill step's input), or null. */
export async function kitContent() {
  const { kitContentRoot } = await import(KIT_CONTENT_MODULE.href);
  const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const kit = await kitContentRoot(cas, { wasmOsDir: resolveWasmOsDir() });
  return kit === null ? null : { cas, ref: kit.ref };
}

/**
 * The nixpkgs catalogue's root. It comes from the index in wasm-os alone; `store()` also brings the
 * packages (the archive of the release the index names, kept in the machine's cache) into a fresh CAS,
 * the fill step's input. Null from a wasm-os without a catalogue.
 */
export async function nixCatalogue() {
  const path = join(resolveWasmOsDir(), 'src/nix-catalogue-node.mjs');
  if (!existsSync(path)) return null;
  const { loadNixCatalogue, storeNixCatalogue } = await import(pathToFileURL(path).href);
  const source = await loadNixCatalogue();
  return { ref: source.catalogue.root, store: async () => {
    const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
    // One dropped connection to the release's archive must not fail a deploy
    for (let attempt = 1; ; attempt++) {
      try { await storeNixCatalogue(cas, { source }); break; } catch (error) {
        if (attempt >= 5 || !String(/** @type {Error} */ (error).message).startsWith('NIX_CATALOGUE_UNAVAILABLE')) throw error;
        await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
      }
    }
    return cas;
  } };
}

/** SHA-256 over every file under `dir` (paths and contents, in path order); null for no directory. */
export function directoryDigest(dir) {
  if (dir === null || !existsSync(dir)) return null;
  const hash = createHash('sha256');
  const walk = (at, prefix) => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name), rel = prefix + name;
      if (statSync(path).isDirectory()) walk(path, rel + '/');
      else hash.update(`${rel}\0${createHash('sha256').update(readFileSync(path)).digest('hex')}\n`);
    }
  };
  walk(realpathSync(dir), '');
  return hash.digest('hex');
}

/**
 * The installed package `name` as Node resolves it from `from` (the nearest node_modules/<name> up
 * the tree), its real path so a linked install hashes its own files; null when none is installed.
 * Not through the package's exports, which need not list package.json.
 */
export function packageDir(from, name) {
  for (let at = realpathSync(from); ; at = dirname(at)) {
    const dir = join(at, 'node_modules', name);
    if (existsSync(join(dir, 'package.json'))) return realpathSync(dir);
    if (dirname(at) === at) return null;
  }
}

/** A package's installed version and files, or null for none. */
const installed = dir => dir === null ? null : {
  version: (() => { try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version ?? null; } catch { return null; } })(),
  files: directoryDigest(dir),
};

/**
 * What the release's roots are computed from: the installed files of wasm-os, of the image it
 * reads (its `PREINSTALLED_DIR`), of the tools and apps beside it, the version and files of the
 * peer-session wasm-os encodes the images with and of the one this builder stores them with, and
 * this builder's own modules. `key` is their digest; `missing` names a package that must be an
 * input and was found nowhere (the key cannot see it change).
 */
export async function sharedRootsKey() {
  const wasmOsDir = resolveWasmOsDir();
  const os = await import(pathToFileURL(join(wasmOsDir, 'src/os.mjs')).href);
  const peerSession = packageDir(wasmOsDir, '@chronolog/peer-session');
  const builderPeerSession = packageDir(fileURLToPath(new URL('../..', import.meta.url)), '@chronolog/peer-session');
  const inputs = {
    format: CACHE_FORMAT,
    wasmOs: installed(realpathSync(wasmOsDir)),
    image: directoryDigest(typeof os.PREINSTALLED_DIR === 'string' ? os.PREINSTALLED_DIR : null),
    tools: directoryDigest(join(dirname(wasmOsDir), 'wasm-os-tools')),
    apps: directoryDigest(join(dirname(wasmOsDir), 'wasm-os-apps')),
    peerSession: installed(peerSession),
    builderPeerSession: builderPeerSession === peerSession ? 'same' : installed(builderPeerSession),
    builder: [fileURLToPath(import.meta.url), fileURLToPath(KIT_CONTENT_MODULE)].map(path => createHash('sha256').update(readFileSync(path)).digest('hex')),
  };
  const missing = [...(peerSession === null ? ['@chronolog/peer-session beside wasm-os'] : []),
    ...(builderPeerSession === null ? ['@chronolog/peer-session beside this builder'] : [])];
  return { key: createHash('sha256').update(JSON.stringify(inputs)).digest('hex'), missing };
}

/** The digest of what the release's roots are computed from (`sharedRootsKey`). */
export async function sharedRootsInputs() {
  return (await sharedRootsKey()).key;
}

/** A build that cannot compute a root fails, naming why: a release without it ships no shared copy. */
const unavailable = (what, why) => Object.assign(new Error(`SHARED_ROOTS_UNAVAILABLE: ${what}: ${why}. `
  + 'The installed packages do not match package-lock.json: run npm ci (after node scripts/fetch-artifacts.mjs if test/artifacts/external lacks a tarball).'), { code: 'SHARED_ROOTS_UNAVAILABLE' });

/** Compute the release's roots from the installed packages; throws when one cannot be computed. */
async function computeSharedRoots() {
  const wasmOsDir = resolveWasmOsDir();
  const os = await import(pathToFileURL(join(wasmOsDir, 'src/os.mjs')).href);
  const version = (() => { try { return JSON.parse(readFileSync(join(wasmOsDir, 'package.json'), 'utf8')).version; } catch { return 'unknown'; } })();
  if (typeof os.osImageRoot !== 'function')
    throw unavailable('no OS image roots', `the installed @chronolog/wasm-os ${version} (${wasmOsDir}) has no osImageRoot, so it is older than the release's`);
  const osImages = [], builds = new Set();
  for (const exceptions of OS_IMAGE_PROFILES) {
    const image = await osImage({ exceptions });
    if (image === null) throw unavailable(`no ${exceptions ?? 'base'} OS image root`, `@chronolog/wasm-os-nixpkgs is not installed beside @chronolog/wasm-os ${version} (${wasmOsDir})`);
    osImages.push(image.ref.slice('cas:sha256-'.length));
    for (const build of image.builds) builds.add(build);
  }
  const kit = await kitContent();
  if (kit === null) throw unavailable('no kit content root', `neither @chronolog/wasm-os-tools nor @chronolog/wasm-os-apps has artifacts beside ${wasmOsDir}`);
  const catalogue = await nixCatalogue();
  if (catalogue === null) throw unavailable('no nixpkgs catalogue', `the installed @chronolog/wasm-os ${version} (${wasmOsDir}) has none, so it is older than the release's`);
  return { osImages, kitContent: [kit.ref.slice('cas:sha256-'.length)], nixCatalogue: [catalogue.ref.slice('cas:sha256-'.length)], osImageBuilds: [...builds].sort() };
}

const HEX = /^[0-9a-f]{64}$/u;
const builds = roots => (Array.isArray(roots?.osImageBuilds) ? roots.osImageBuilds : []).filter(r => HEX.test(r));
const releaseRoots = roots => ({ osImages: roots.osImages, kitContent: roots.kitContent, nixCatalogue: roots.nixCatalogue, osImageBuilds: builds(roots) });
const one = list => Array.isArray(list) && list.length === 1 && HEX.test(list[0]);
/** Whether `roots` names a root for every OS image profile, one kit content root and one catalogue. */
const complete = roots => Array.isArray(roots?.osImages) && roots.osImages.length === OS_IMAGE_PROFILES.length && roots.osImages.every(r => HEX.test(r))
  && one(roots?.kitContent) && one(roots?.nixCatalogue);

/**
 * The release's shared roots (64-hex hashes), `{ osImages, kitContent, nixCatalogue, osImageBuilds }`: from `root`'s cache when
 * what they are computed from is unchanged (`sharedRootsInputs`), otherwise computed (`compute`)
 * and cached. Every OS image profile's root, the kit content root and the catalogue's, or a SHARED_ROOTS_UNAVAILABLE
 * error naming what is missing: never an empty list a deploy would ship.
 */
export async function releaseSharedRoots(root, { compute = computeSharedRoots, keyOf = sharedRootsKey } = {}) {
  const { key, missing } = await keyOf();
  const cachePath = join(root, '.cache/os-images.json');
  const cached = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) : null;
  // An incomplete cache (written before builds refused one) is computed again. A key that cannot
  // see a package change is never trusted, and never written
  if (missing.length === 0 && cached?.key === key && complete(cached)) return releaseRoots(cached);
  const computed = await compute();
  if (!complete(computed)) throw unavailable('incomplete roots', `computed ${JSON.stringify(computed)}`);
  const roots = releaseRoots(computed);
  if (missing.length > 0) return roots;
  mkdirSync(join(root, '.cache'), { recursive: true });
  writeFileSync(cachePath, JSON.stringify({ key, ...roots }, null, 2) + '\n');
  return roots;
}

/** The identity a page bound to a shared release image will report. */
export async function releaseOsImageDigest(root, exceptions) {
  const profile = OS_IMAGE_PROFILES.indexOf(exceptions);
  if (profile < 0) throw new Error('Unsupported Desktop OS profile ' + exceptions);
  const { osImages } = await releaseSharedRoots(root);
  const { osImageDigest } = await import(pathToFileURL(join(resolveWasmOsDir(), 'src/os.mjs')).href);
  return osImageDigest({ image: 'cas:sha256-' + osImages[profile], exceptions });
}
