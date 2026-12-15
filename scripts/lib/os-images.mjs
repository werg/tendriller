// The shared roots a release admits (docs/design/SHARED_OS_IMAGE.md): its OS images
// (runtime-release.json `osImages`), the roots `@chronolog/wasm-os` computes from the installed
// `@chronolog/wasm-os-nixpkgs` for the base profile and the exceptions profile Desktops use, and
// its kit content (`kitContent`), the root over the installed `@chronolog/wasm-os-tools` and
// `@chronolog/wasm-os-apps` (docs/tutorial/shared/helpers/kit-content.mjs), and the builds the OS
// images' packages pin (`osImageBuilds`: the Python image's one-shot builds, which no image's
// closure carries, so the host holds each as a root of its own). Computing them takes
// half a minute, so the answer is kept in .cache/ under a digest of what they are computed from: the
// installed files of every package that goes into them (wasm-os, the image, the tools and apps,
// peer-session's CAS encoding) and this builder's own code. A package swapped in place under an
// unchanged lockfile (a local override, fetch-artifacts bringing a new release) changes the digest,
// so the roots are computed again, never reused.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveWasmOsDir } from '../../tools/cli/lib/wasm-os-runtime.mjs';

export const OS_IMAGE_PROFILES = Object.freeze([undefined, 'wasm-eh-v1']);
/** Bumped when what the cache holds, or how its digest is taken, changes. */
const CACHE_FORMAT = 'tendriller-shared-roots-cache/v3';
const KIT_CONTENT_MODULE = new URL('../../docs/tutorial/shared/helpers/kit-content.mjs', import.meta.url);

/**
 * The image's nodes and root for one profile, stored in a fresh in-memory CAS (the fill step's
 * input), and the roots of the builds its packages pin (`builds`; none from a wasm-os that names
 * none).
 */
export async function osImage({ exceptions } = {}) {
  const os = await import(pathToFileURL(join(resolveWasmOsDir(), 'src/os.mjs')).href);
  if (typeof os.osImageRoot !== 'function') return null;
  const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  try {
    const root = await os.osImageRoot(cas, { exceptions });
    return { cas, ref: root.ref, builds: Array.isArray(root.builds) ? root.builds : [] };
  } catch (error) {
    if (String(error?.message).startsWith('PREINSTALLED_IMAGE_MISSING')) return null;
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

const packageDir = (from, name) => {
  try { return dirname(createRequire(join(from, 'package.json')).resolve(`${name}/package.json`)); } catch { return null; }
};

/**
 * What the release's roots are computed from, as one digest: the installed files of wasm-os, of
 * the image it reads (its `PREINSTALLED_DIR`), of the tools and apps beside it, of the peer-session
 * it encodes nodes with, and this builder's own modules.
 */
export async function sharedRootsInputs() {
  const wasmOsDir = resolveWasmOsDir();
  const os = await import(pathToFileURL(join(wasmOsDir, 'src/os.mjs')).href);
  const inputs = {
    format: CACHE_FORMAT,
    wasmOs: directoryDigest(wasmOsDir),
    image: directoryDigest(typeof os.PREINSTALLED_DIR === 'string' ? os.PREINSTALLED_DIR : null),
    tools: directoryDigest(join(dirname(wasmOsDir), 'wasm-os-tools')),
    apps: directoryDigest(join(dirname(wasmOsDir), 'wasm-os-apps')),
    peerSession: directoryDigest(packageDir(wasmOsDir, '@chronolog/peer-session') ?? packageDir(fileURLToPath(new URL('../..', import.meta.url)), '@chronolog/peer-session')),
    builder: [fileURLToPath(import.meta.url), fileURLToPath(KIT_CONTENT_MODULE)].map(path => createHash('sha256').update(readFileSync(path)).digest('hex')),
  };
  return createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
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
  return { osImages, kitContent: [kit.ref.slice('cas:sha256-'.length)], osImageBuilds: [...builds].sort() };
}

const HEX = /^[0-9a-f]{64}$/u;
/** Whether `roots` names a root for every OS image profile and one kit content root. */
const builds = roots => (Array.isArray(roots?.osImageBuilds) ? roots.osImageBuilds : []).filter(r => HEX.test(r));
const complete = roots => Array.isArray(roots?.osImages) && roots.osImages.length === OS_IMAGE_PROFILES.length && roots.osImages.every(r => HEX.test(r))
  && Array.isArray(roots?.kitContent) && roots.kitContent.length === 1 && HEX.test(roots.kitContent[0]);

/**
 * The release's shared roots (64-hex hashes), `{ osImages, kitContent, osImageBuilds }`: from `root`'s cache when
 * what they are computed from is unchanged (`sharedRootsInputs`), otherwise computed (`compute`)
 * and cached. Every OS image profile's root and the kit content root, or a SHARED_ROOTS_UNAVAILABLE
 * error naming what is missing: never an empty list a deploy would ship.
 */
export async function releaseSharedRoots(root, { compute = computeSharedRoots } = {}) {
  const key = await sharedRootsInputs();
  const cachePath = join(root, '.cache/os-images.json');
  const cached = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) : null;
  // An incomplete cache (written before builds refused one) is computed again
  if (cached?.key === key && complete(cached)) return { osImages: cached.osImages, kitContent: cached.kitContent, osImageBuilds: builds(cached) };
  const computed = await compute();
  if (!complete(computed)) throw unavailable('incomplete roots', `computed ${JSON.stringify(computed)}`);
  const { osImages, kitContent: kitContentRoots } = computed;
  const osImageBuilds = builds(computed);
  mkdirSync(join(root, '.cache'), { recursive: true });
  writeFileSync(cachePath, JSON.stringify({ key, osImages, kitContent: kitContentRoots, osImageBuilds }, null, 2) + '\n');
  return { osImages, kitContent: kitContentRoots, osImageBuilds };
}
