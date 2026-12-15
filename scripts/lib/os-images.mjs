// The shared roots a release admits (docs/design/SHARED_OS_IMAGE.md): its OS images
// (runtime-release.json `osImages`), the roots `@chronolog/wasm-os` computes from the installed
// `@chronolog/wasm-os-nixpkgs` for the base profile and the exceptions profile Desktops use, and
// its kit content (`kitContent`), the root over the installed `@chronolog/wasm-os-tools` and
// `@chronolog/wasm-os-apps` (docs/tutorial/shared/helpers/kit-content.mjs). Hashing them takes
// seconds, so the answer is kept in .cache/ under the packages' lockfile integrities: a build with
// the same packages reads it back.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveWasmOsDir } from '../../tools/cli/lib/wasm-os-runtime.mjs';

export const OS_IMAGE_PROFILES = Object.freeze([undefined, 'wasm-eh-v1']);
const PACKAGES = ['node_modules/@chronolog/wasm-os', 'node_modules/@chronolog/wasm-os-nixpkgs', 'node_modules/@chronolog/wasm-os-tools',
  'node_modules/@chronolog/wasm-os-apps'];
const KIT_CONTENT_MODULE = new URL('../../docs/tutorial/shared/helpers/kit-content.mjs', import.meta.url);

/** The image's nodes and root for one profile, stored in a fresh in-memory CAS (the fill step's input). */
export async function osImage({ exceptions } = {}) {
  const os = await import(pathToFileURL(join(resolveWasmOsDir(), 'src/os.mjs')).href);
  if (typeof os.osImageRoot !== 'function') return null;
  const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  try {
    return { cas, ref: (await os.osImageRoot(cas, { exceptions })).ref };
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

/**
 * The release's shared roots (64-hex hashes), `{ osImages, kitContent }`, from the cache when the
 * packages are unchanged.
 */
export async function releaseSharedRoots(root) {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  // What a root is computed from: the packages, and the wasm-os files that turn the image into nodes
  // (a sibling checkout's may differ from the lockfile's)
  const dir = resolveWasmOsDir();
  const files = [...['artifacts/chronolog-shell.wasm', ...['os.mjs', 'os-browser.mjs', 'jobs.mjs', 'preinstalled.mjs', 'clang-image.mjs', 'wasi-package.mjs'].map(f => 'src/' + f)]
    .map(f => join(dir, f)), fileURLToPath(KIT_CONTENT_MODULE)]
    .map(path => existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null);
  const key = createHash('sha256').update(JSON.stringify([PACKAGES.map(name => lock.packages?.[name]?.integrity ?? null), files,
    lock.packages?.['node_modules/@chronolog/peer-session']?.integrity ?? null])).digest('hex');
  const cachePath = join(root, '.cache/os-images.json');
  const cached = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) : null;
  if (cached?.key === key && Array.isArray(cached.osImages) && Array.isArray(cached.kitContent)) return { osImages: cached.osImages, kitContent: cached.kitContent };
  const osImages = [];
  for (const exceptions of OS_IMAGE_PROFILES) {
    const image = await osImage({ exceptions });
    if (image !== null) osImages.push(image.ref.slice('cas:sha256-'.length));
  }
  const kit = await kitContent();
  const kitContentRoots = kit === null ? [] : [kit.ref.slice('cas:sha256-'.length)];
  mkdirSync(join(root, '.cache'), { recursive: true });
  writeFileSync(cachePath, JSON.stringify({ key, osImages, kitContent: kitContentRoots }, null, 2) + '\n');
  return { osImages, kitContent: kitContentRoots };
}
