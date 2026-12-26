// A local fixture host's shared OS images (docs/design/SHARED_OS_IMAGE.md), filled once per image
// set and then copied. Filling a fresh Miniflare host means hashing this checkout's OS images and
// sending some 23,000 nodes the host inflates and hashes again (half a minute to over a minute).
// The first host to hold a given set whole leaves its FILES bucket (Miniflare's `r2/` directory and
// the desktop-assets stamp beside it) in `.cache/host-images/<key>/`, with each file's SHA-256; a
// later host whose release admits the same roots starts from a copy of it instead.
//
// The key is the identity of what the bucket holds: the admitted roots (content addresses, so the
// same roots are the same bytes), the bucket's name, and the Miniflare version that lays the bucket
// out on disk. A copy is verified file by file against the recorded digests as it is made, and the
// host then answers for every root (`complete`, from its own records); a root it lacks is filled as
// usual and the set saved again. Records an older engine wrote are what a deployed host reads after
// an upgrade as well, so the engine is no part of the key.
//
// Only a bucket holding nothing but the shared image store and the Desktop's assets is saved or
// replaced: pages, logs and references never enter a copy, and a host already in use is refused.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPOSITORY = fileURLToPath(new URL('../..', import.meta.url));
/** Bumped when what a copy holds, or how its key is taken, changes. */
export const HOST_IMAGES_FORMAT = 'tendriller-fixture-host-images/v1';
/** Where copies live: one directory per key. */
export const HOST_IMAGES_DIR = join(REPOSITORY, '.cache/host-images');
/** Copies kept (most recently used first): each is the size of the images, some 270 MiB. */
export const HOST_IMAGES_KEEP = 2;
/** The FILES keys the Desktop's assets take (scripts/publish-runtime.ts ensureLocalDesktopAssets). */
const ASSET_KEY = /^assets\/[0-9a-f]{64}\//u;
const SHARED_KEY = /^shared\//u;
const MANIFEST = 'manifest.json';

const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

export interface HostImagesKeyInput {
  roots: string[];
  bucket: string;
  miniflare: string;
}

export interface SaveHostImagesOptions {
  stateDir: string;
  stamp: string;
  key: string;
  dir?: string;
  keep?: number;
}

export interface RestoreHostImagesOptions {
  stateDir: string;
  stamp: string;
  key: string;
  dir?: string;
}

export type RestoreOutcome = 'restored' | 'absent' | 'damaged';

export interface FixtureHostImageTarget {
  roots: () => Promise<string[]>;
  lacking: (roots: string[]) => Promise<string[]>;
  bucketKeys: () => Promise<string[]>;
  restart: <T>(whileStopped: () => T) => Promise<T>;
  stateDir: string;
  stamp: string;
  bucket: string;
  miniflare: string;
}

export interface ProvideHostImagesOptions {
  fill?: () => Promise<unknown> | unknown;
  log?: (line: string) => void;
  copy?: boolean;
  dir?: string;
  keep?: number;
  now?: () => number;
}

interface HostImagesManifest {
  format?: string;
  key?: string;
  files?: Record<string, string>;
}

/** The copy's key for a host whose release admits `roots`, its FILES bucket `bucket`, laid out by Miniflare `miniflare`. */
export function hostImagesKey({ roots, bucket, miniflare }: HostImagesKeyInput): string {
  if (!Array.isArray(roots) || roots.length === 0 || roots.some(root => !/^[0-9a-f]{64}$/u.test(root))) throw new Error('HOST_IMAGES_ROOTS: expected the admitted image roots');
  if (typeof bucket !== 'string' || !bucket || typeof miniflare !== 'string' || !miniflare) throw new Error('HOST_IMAGES_KEY: expected the bucket and Miniflare version');
  return sha256(JSON.stringify({ format: HOST_IMAGES_FORMAT, miniflare, bucket, roots: [...new Set(roots)].sort() }));
}

/** The FILES keys that are neither the shared image store nor the Desktop's assets: a bucket with any is never copied or replaced. */
export function foreignKeys(keys: string[]): string[] {
  return keys.filter(key => !SHARED_KEY.test(key) && !ASSET_KEY.test(key));
}

/** Every file under `dir`, as paths relative to it, in order. */
function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string): void => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else out.push(relative(dir, path));
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

/** The state files a copy holds: the bucket's directory and the assets stamp, relative to the host's state directory. */
function stateFiles(stateDir: string, stamp: string): string[] {
  return [...files(join(stateDir, 'r2')).map(path => join('r2', path)), ...(existsSync(join(stateDir, stamp)) ? [stamp] : [])];
}

/**
 * Save the stopped host's bucket (`stateDir`'s `r2/` and `stamp`) as the copy for `key`, unless one
 * is there already, and keep only the `keep` most recently used copies. Written beside and renamed
 * into place, so a reader never sees half a copy; a concurrent saver's copy is as good as this one.
 */
export function saveHostImages({ stateDir, stamp, key, dir = HOST_IMAGES_DIR, keep = HOST_IMAGES_KEEP }: SaveHostImagesOptions): string {
  const target = join(dir, key);
  if (!existsSync(join(target, MANIFEST))) {
    const temporary = join(dir, `.${key}.${process.pid}.${randomUUID()}`);
    try {
      mkdirSync(temporary, { recursive: true });
      const digests: Record<string, string> = {};
      for (const path of stateFiles(stateDir, stamp)) {
        const bytes = readFileSync(join(stateDir, path));
        mkdirSync(dirname(join(temporary, 'state', path)), { recursive: true });
        writeFileSync(join(temporary, 'state', path), bytes);
        digests[path] = sha256(bytes);
      }
      writeFileSync(join(temporary, MANIFEST), JSON.stringify({ format: HOST_IMAGES_FORMAT, key, files: digests }) + '\n');
      // What is there without a manifest is a copy cut short (a full disk): never one to keep
      if (existsSync(target) && !existsSync(join(target, MANIFEST))) rmSync(target, { recursive: true, force: true });
      try { renameSync(temporary, target); } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
      }
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
  touch(target);
  prune(dir, keep);
  return target;
}

/**
 * Replace the stopped host's bucket (`stateDir`'s `r2/` and `stamp`) with the copy for `key`:
 * `restored`, `absent` (no copy; the state is untouched) or `damaged` (a file differs from its
 * recorded digest: the copy is deleted and the host's bucket left empty, to be filled as usual).
 */
export function restoreHostImages({ stateDir, stamp, key, dir = HOST_IMAGES_DIR }: RestoreHostImagesOptions): RestoreOutcome {
  const source = join(dir, key);
  let manifest: HostImagesManifest;
  try { manifest = JSON.parse(readFileSync(join(source, MANIFEST), 'utf8')) as HostImagesManifest; } catch { return 'absent'; }
  rmSync(join(stateDir, 'r2'), { recursive: true, force: true });
  rmSync(join(stateDir, stamp), { force: true });
  const listed = manifest?.format === HOST_IMAGES_FORMAT && manifest.key === key && manifest.files && typeof manifest.files === 'object' ? manifest.files : null;
  const paths = listed ? Object.keys(listed) : [];
  const held = files(join(source, 'state'));
  if (!listed || paths.length !== held.length || paths.some(path => !(path.startsWith('r2/') || path === stamp) || path.split('/').includes('..'))) {
    rmSync(source, { recursive: true, force: true });
    return 'damaged';
  }
  const clear = (): void => { rmSync(join(stateDir, 'r2'), { recursive: true, force: true }); rmSync(join(stateDir, stamp), { force: true }); };
  for (const path of paths) {
    let bytes: Buffer;
    // Pruned by another run meanwhile: as if there were none
    try { bytes = readFileSync(join(source, 'state', path)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      clear();
      return 'absent';
    }
    if (sha256(bytes) !== listed[path]) {
      clear();
      rmSync(source, { recursive: true, force: true });
      return 'damaged';
    }
    mkdirSync(dirname(join(stateDir, path)), { recursive: true });
    writeFileSync(join(stateDir, path), bytes);
  }
  touch(source);
  return 'restored';
}

function touch(path: string): void {
  const now = new Date();
  try { utimesSync(path, now, now); } catch { /* pruned meanwhile */ }
}

function prune(dir: string, keep: number): void {
  let names: string[] = [];
  try { names = readdirSync(dir).filter(name => /^[0-9a-f]{64}$/u.test(name)); } catch { return; }
  const used = names.map(name => ({ name, at: statSync(join(dir, name)).mtimeMs })).sort((a, b) => b.at - a.at);
  for (const { name } of used.slice(keep)) rmSync(join(dir, name), { recursive: true, force: true });
}

/**
 * Make `host` hold every image root its release admits whole, from a copy when there is one, and
 * otherwise by filling it (`fill`) and saving the result. `host` is what the fixture provides:
 * `roots()` (admitted), `lacking(roots)` (those not `complete`), `bucketKeys()`, `restart(whileStopped)`
 * and `stateDir`, `stamp`, `bucket`, `miniflare`. Returns `{ source: 'copy'|'fill'|'held', key, roots, ms }`;
 * throws HOST_IMAGES_INCOMPLETE naming the roots still lacking after a fill.
 */
export async function provideHostImages(
  host: FixtureHostImageTarget,
  { fill, log = () => {}, copy = true, dir = HOST_IMAGES_DIR, keep = HOST_IMAGES_KEEP, now = Date.now }: ProvideHostImagesOptions = {},
): Promise<{ source: 'copy' | 'fill' | 'held'; key: string; roots: number; ms: number }> {
  const started = now();
  const roots = await host.roots();
  const key = hostImagesKey({ roots, bucket: host.bucket, miniflare: host.miniflare });
  const foreign = async (): Promise<void> => {
    const found = foreignKeys(await host.bucketKeys());
    if (found.length > 0) throw new Error(`HOST_IMAGES_HOST_IN_USE: the host's bucket holds ${found.length} other objects (${found.slice(0, 3).join(', ')}); provide its images before anything else writes`);
  };
  let source: 'copy' | 'fill' | 'held' = 'held';
  if (copy && existsSync(join(dir, key, MANIFEST))) {
    await foreign();
    const outcome = await host.restart(() => restoreHostImages({ stateDir: host.stateDir, stamp: host.stamp, key, dir }));
    log(outcome === 'restored' ? `restored the images of ${roots.length} roots from ${join(dir, key)}` : `the copy ${key} was ${outcome}; filling instead`);
    if (outcome === 'restored') source = 'copy';
  }
  let lacking = await host.lacking(roots);
  if (lacking.length > 0) {
    log(`filling ${lacking.length} of ${roots.length} roots`);
    await fill?.();
    lacking = await host.lacking(roots);
    if (lacking.length > 0) throw new Error(`HOST_IMAGES_INCOMPLETE: after the fill the host lacks ${lacking.length} roots: ${lacking.slice(0, 4).join(', ')}`);
    source = 'fill';
    if (copy) {
      await foreign();
      await host.restart(() => saveHostImages({ stateDir: host.stateDir, stamp: host.stamp, key, dir, keep }));
      log(`saved the images of ${roots.length} roots as ${join(dir, key)}`);
    }
  }
  return { source, key, roots: roots.length, ms: now() - started };
}
