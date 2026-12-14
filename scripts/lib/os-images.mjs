// The OS image roots a release admits (runtime-release.json `osImages`; docs/design/SHARED_OS_IMAGE.md):
// the roots `@chronolog/wasm-os` computes from the installed `@chronolog/wasm-os-nixpkgs`, for the
// base profile and the exceptions profile Desktops use. Hashing the image takes seconds, so the
// answer is kept in .cache/ under the two packages' lockfile integrities: a build with the same
// packages reads it back.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveWasmOsDir } from '../../tools/cli/lib/wasm-os-runtime.mjs';

export const OS_IMAGE_PROFILES = Object.freeze([undefined, 'wasm-eh-v1']);
const PACKAGES = ['node_modules/@chronolog/wasm-os', 'node_modules/@chronolog/wasm-os-nixpkgs'];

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

/** The release's image roots (64-hex hashes), from the cache when the packages are unchanged. */
export async function releaseOsImages(root) {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  // What a root is computed from: the packages, and the wasm-os files that turn the image into nodes
  // (a sibling checkout's may differ from the lockfile's)
  const dir = resolveWasmOsDir();
  const files = ['artifacts/chronolog-shell.wasm', ...['os.mjs', 'os-browser.mjs', 'jobs.mjs', 'preinstalled.mjs', 'clang-image.mjs', 'wasi-package.mjs'].map(f => 'src/' + f)]
    .map(f => existsSync(join(dir, f)) ? createHash('sha256').update(readFileSync(join(dir, f))).digest('hex') : null);
  const key = createHash('sha256').update(JSON.stringify([PACKAGES.map(name => lock.packages?.[name]?.integrity ?? null), files,
    lock.packages?.['node_modules/@chronolog/peer-session']?.integrity ?? null])).digest('hex');
  const cachePath = join(root, '.cache/os-images.json');
  const cached = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) : null;
  if (cached?.key === key && Array.isArray(cached.images)) return cached.images;
  const images = [];
  for (const exceptions of OS_IMAGE_PROFILES) {
    const image = await osImage({ exceptions });
    if (image !== null) images.push(image.ref.slice('cas:sha256-'.length));
  }
  mkdirSync(join(root, '.cache'), { recursive: true });
  writeFileSync(cachePath, JSON.stringify({ key, images }, null, 2) + '\n');
  return images;
}
