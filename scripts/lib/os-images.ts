// The shared roots a release admits (docs/design/SHARED_OS_IMAGE.md): its OS images
// (runtime-release.json `osImages`), the roots `@chronolog/wasm-os` computes from the installed
// `@chronolog/wasm-os-nixpkgs` for the base profile and the exceptions profile Desktops use, and
// its kit content (`kitContent`), the root over the installed `@chronolog/wasm-os-tools` and
// `@chronolog/wasm-os-apps` (docs/tutorial/shared/helpers/kit-content.ts), and the builds the OS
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
import { resolveWasmOsDir, wasmOsModulePath } from '../../tools/cli/lib/wasm-os-runtime.ts';

export const OS_IMAGE_PROFILES: readonly (undefined)[] = Object.freeze([undefined]);
/** Bumped when what the cache holds, or how its digest is taken, changes. */
const CACHE_FORMAT = 'tendriller-shared-roots-cache/v6';
const KIT_CONTENT_MODULE = new URL('../../docs/tutorial/shared/helpers/kit-content.ts', import.meta.url);

export interface SharedRoots {
  osImages: string[];
  kitContent: string[];
  nixCatalogue: string[];
  osImageBuilds: string[];
}

export interface OsImageResult {
  cas: unknown;
  ref: string;
  builds: string[];
}

export interface KitContentResult {
  cas: unknown;
  ref: string;
}

export interface NixCatalogueResult {
  ref: string;
  store: () => Promise<unknown>;
}

interface WasmOsModule {
  PREINSTALLED_DIR?: string;
  osImageRoot?: (cas: unknown) => Promise<{ ref: string; builds?: string[] }>;
  storeOsImageBuilds?: (cas: unknown) => Promise<void>;
  osImageDigest: (options: { image: string }) => string;
}

/**
 * The image's nodes and root, stored in a fresh in-memory CAS (the fill step's input), and the
 * roots of the builds its packages pin (`builds`; none from a wasm-os that names none).
 */
export async function osImage(): Promise<OsImageResult | null> {
  const osPath = wasmOsModulePath(resolveWasmOsDir(), 'os');
  if (!osPath) return null;
  const os = await import(pathToFileURL(osPath).href) as WasmOsModule;
  if (typeof os.osImageRoot !== 'function') return null;
  const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  try {
    const root = await os.osImageRoot(cas);
    // The coding tools' and Clang's prebuilt builds the root pins are pinned, not stored, by image
    // preparation: store them here so the fill step can send them (a wasm-os without it has none).
    await os.storeOsImageBuilds?.(cas);
    return { cas, ref: root.ref, builds: Array.isArray(root.builds) ? root.builds : [] };
  } catch (error) {
    if (String(error instanceof Error ? error.message : error).startsWith('PREINSTALLED_IMAGE_MISSING')) return null;
    throw error;
  }
}

/** The kit content root over this checkout's tools and apps, stored in a fresh in-memory CAS (the fill step's input), or null. */
export async function kitContent(): Promise<KitContentResult | null> {
  const { kitContentRoot } = await import(KIT_CONTENT_MODULE.href) as { kitContentRoot: (cas: unknown, opts: { wasmOsDir: string }) => Promise<{ ref: string } | null> };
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
export async function nixCatalogue(): Promise<NixCatalogueResult | null> {
  const path = wasmOsModulePath(resolveWasmOsDir(), 'nix-catalogue-node');
  if (!path) return null;
  const { loadNixCatalogue, storeNixCatalogue } = await import(pathToFileURL(path).href) as {
    loadNixCatalogue: () => Promise<{ catalogue: { root: string } }>;
    storeNixCatalogue: (cas: unknown, opts: { source: { catalogue: { root: string } } }) => Promise<void>;
  };
  const source = await loadNixCatalogue();
  return { ref: source.catalogue.root, store: async () => {
    const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
    // One dropped connection to the release's archive must not fail a deploy
    for (let attempt = 1; ; attempt++) {
      try { await storeNixCatalogue(cas, { source }); break; } catch (error) {
        if (attempt >= 5 || !String(error instanceof Error ? error.message : error).startsWith('NIX_CATALOGUE_UNAVAILABLE')) throw error;
        await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
      }
    }
    return cas;
  } };
}

/** SHA-256 over every file under `dir` (paths and contents, in path order); null for no directory. */
export function directoryDigest(dir: string | null): string | null {
  if (dir === null || !existsSync(dir)) return null;
  const hash = createHash('sha256');
  const walk = (at: string, prefix: string): void => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      const rel = prefix + name;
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
export function packageDir(from: string, name: string): string | null {
  for (let at = realpathSync(from); ; at = dirname(at)) {
    const dir = join(at, 'node_modules', name);
    if (existsSync(join(dir, 'package.json'))) return realpathSync(dir);
    if (dirname(at) === at) return null;
  }
}

/** A package's installed version and files, or null for none. */
const installed = (dir: string | null): { version: string | null; files: string | null } | null => dir === null ? null : {
  version: (() => { try { return (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: string }).version ?? null; } catch { return null; } })(),
  files: directoryDigest(dir),
};

/**
 * What the release's roots are computed from: the installed files of wasm-os, of the image it
 * reads (its `PREINSTALLED_DIR`), of the tools and apps beside it, the version and files of the
 * peer-session wasm-os encodes the images with and of the one this builder stores them with, and
 * this builder's own modules. `key` is their digest; `missing` names a package that must be an
 * input and was found nowhere (the key cannot see it change).
 */
export async function sharedRootsKey(): Promise<{ key: string; missing: string[] }> {
  const wasmOsDir = resolveWasmOsDir();
  const osPath = wasmOsModulePath(wasmOsDir, 'os');
  const os = (osPath ? await import(pathToFileURL(osPath).href) : {}) as WasmOsModule;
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
export async function sharedRootsInputs(): Promise<string> {
  return (await sharedRootsKey()).key;
}

/** A build that cannot compute a root fails, naming why: a release without it ships no shared copy. */
const unavailable = (what: string, why: string): Error & { code: string } => Object.assign(new Error(`SHARED_ROOTS_UNAVAILABLE: ${what}: ${why}. `
  + 'The installed packages do not match package-lock.json: run npm ci (after node scripts/fetch-artifacts.ts if test/artifacts/external lacks a tarball).'), { code: 'SHARED_ROOTS_UNAVAILABLE' });

/** Compute the release's roots from the installed packages; throws when one cannot be computed. */
async function computeSharedRoots(): Promise<SharedRoots> {
  const wasmOsDir = resolveWasmOsDir();
  const osPath = wasmOsModulePath(wasmOsDir, 'os');
  const os = (osPath ? await import(pathToFileURL(osPath).href) : {}) as WasmOsModule;
  const version = (() => { try { return (JSON.parse(readFileSync(join(wasmOsDir, 'package.json'), 'utf8')) as { version?: string }).version ?? 'unknown'; } catch { return 'unknown'; } })();
  if (typeof os.osImageRoot !== 'function')
    throw unavailable('no OS image roots', `the installed @chronolog/wasm-os ${version} (${wasmOsDir}) has no osImageRoot, so it is older than the release's`);
  const osImages: string[] = [];
  const builds = new Set<string>();
  const image = await osImage();
  if (image === null) throw unavailable('no OS image root', `@chronolog/wasm-os-nixpkgs is not installed beside @chronolog/wasm-os ${version} (${wasmOsDir})`);
  osImages.push(image.ref.slice('cas:sha256-'.length));
  for (const build of image.builds) builds.add(build);
  const kit = await kitContent();
  if (kit === null) throw unavailable('no kit content root', `neither @chronolog/wasm-os-tools nor @chronolog/wasm-os-apps has artifacts beside ${wasmOsDir}`);
  const catalogue = await nixCatalogue();
  if (catalogue === null) throw unavailable('no nixpkgs catalogue', `the installed @chronolog/wasm-os ${version} (${wasmOsDir}) has none, so it is older than the release's`);
  return { osImages, kitContent: [kit.ref.slice('cas:sha256-'.length)], nixCatalogue: [catalogue.ref.slice('cas:sha256-'.length)], osImageBuilds: [...builds].sort() };
}

const HEX = /^[0-9a-f]{64}$/u;
const builds = (roots: Partial<SharedRoots> | null | undefined): string[] =>
  (Array.isArray(roots?.osImageBuilds) ? roots.osImageBuilds : []).filter(r => HEX.test(r));
const releaseRoots = (roots: SharedRoots): SharedRoots => ({ osImages: roots.osImages, kitContent: roots.kitContent, nixCatalogue: roots.nixCatalogue, osImageBuilds: builds(roots) });
const one = (list: unknown): list is [string] => Array.isArray(list) && list.length === 1 && typeof list[0] === 'string' && HEX.test(list[0]);
/** Whether `roots` names a root for every OS image profile, one kit content root and one catalogue. */
const complete = (roots: unknown): roots is SharedRoots => {
  const candidate = roots as Partial<SharedRoots> | null | undefined;
  return Array.isArray(candidate?.osImages)
    && candidate.osImages.length === OS_IMAGE_PROFILES.length
    && candidate.osImages.every(r => typeof r === 'string' && HEX.test(r))
    && one(candidate?.kitContent)
    && one(candidate?.nixCatalogue);
};

/**
 * The release's shared roots (64-hex hashes), `{ osImages, kitContent, nixCatalogue, osImageBuilds }`: from `root`'s cache when
 * what they are computed from is unchanged (`sharedRootsInputs`), otherwise computed (`compute`)
 * and cached. Every OS image profile's root, the kit content root and the catalogue's, or a SHARED_ROOTS_UNAVAILABLE
 * error naming what is missing: never an empty list a deploy would ship.
 */
export async function releaseSharedRoots(
  root: string,
  { compute = computeSharedRoots, keyOf = sharedRootsKey }: {
    compute?: () => Promise<SharedRoots>;
    keyOf?: () => Promise<{ key: string; missing: string[] }>;
  } = {},
): Promise<SharedRoots> {
  const { key, missing } = await keyOf();
  const cachePath = join(root, '.cache/os-images.json');
  const cached = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) as Partial<SharedRoots> & { key?: string } : null;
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
export async function releaseOsImageDigest(root: string): Promise<string> {
  const { osImages } = await releaseSharedRoots(root);
  const osPath = wasmOsModulePath(resolveWasmOsDir(), 'os')!;
  const { osImageDigest } = await import(pathToFileURL(osPath).href) as WasmOsModule;
  return osImageDigest({ image: 'cas:sha256-' + osImages[0] });
}
