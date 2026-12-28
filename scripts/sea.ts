// The single-file executable (SEA) release artifacts: `tendril` and `git-remote-tendril` for every pinned platform, one release role each
// (`sea-<platform>`, shipped as tendriller-sea-<platform>-<version>.tgz holding the executable).
//
// Built only from verified inputs:
//   - the release's own sdk, kit, tools and session archives, each hashed against the release component record and extracted
//     with extractVerifiedTarGz (nothing is copied from the checkout's dist trees or node_modules);
//   - the third-party packages those archives declare (quickjs, esbuild-wasm), each fetched by the exact version and SRI integrity in
//     package-lock.json;
//   - the official Node binary of the version pinned in scripts/sea-node.json, accepted only when it hashes to the pinned SHA-256
//     (the pin itself was taken from Node's signed SHASUMS256.txt, see scripts/pin-sea-node.ts).
// The executable is not stripped or modified beyond the SEA injection (and, for darwin, the ad-hoc re-signature macOS requires, made by a
// pinned signing tool and verified page by page); the release asset is a gzip tarball of it.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chronologArchives } from './lib/chronolog-archives.ts';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gunzipSync } from 'node:zlib';
import { packTarGz, unpackTarGz } from '../contract/archive.ts';
import { extractVerifiedTarGz } from '../contract/release-verify.ts';
import { SEA_PLATFORMS, fetchPinnedNode, readSeaNodePin, sha256Hex, type SeaNodePin } from './sea-node-pin.ts';
import { adhocSignMacho } from './sea-codesign.ts';
import { ownedTempDir } from './lib/owned-temp-dir.ts';

export const SEA_SENTINEL = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

/** A release archive the executable is built from: its record, and its path when it is not under `dist`. */
export interface SeaComponent {
  role: string;
  file: string;
  sha256: string;
  size?: number;
  path?: string;
}

/** What is read of `package-lock.json`. */
export interface PackageLock {
  packages?: Record<string, { version: string; resolved?: string; integrity?: string; dependencies?: Record<string, string> }>;
}

export interface SeaPlatformAsset {
  role: string;
  file: string;
  sha256: string;
  size: number;
  platform: string;
  executable: string;
  node: string;
  runtimeBytes: number;
}

export interface SeaBuildOptions {
  root?: string;
  dist?: string;
  output?: string;
  version: string;
  components: SeaComponent[];
  only?: string[];
  cacheDirectory?: string;
  fetcher?: typeof fetch;
}

/** The release components the executable is built from, and the package each one installs as. */
export const SEA_INPUT_PACKAGES: Readonly<Record<string, string>> = Object.freeze({
  sdk: '@tendriller/core',
  kit: '@tendriller/kit',
  tools: '@tendriller/tools',
  session: '@chronolog/peer-session',
});
export const seaRole = (platform: string): string => `sea-${platform}`;
export const seaFile = (version: string, platform: string): string => `tendriller-sea-${platform}-${version}.tgz`;
export const seaPlatforms = (): string[] => Object.keys(SEA_PLATFORMS);

const fail = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });
const noDevJunk = (path: string): boolean => !/\.(?:map|d\.m?ts|tsbuildinfo)$/u.test(path) && !/(?:^|\/)test\//u.test(path);
/** The headless CLI needs neither the browser preview nor its 27 MB speech bundle. */
const headlessOnly = (path: string): boolean => noDevJunk(path) && !/(?:^|\/)(?:lib\/preview\.mjs|bin\/tendril-preview\.mjs)$/u.test(path);
/** The single-file executable embeds core templates and the sandbox builder (`chronolog-shell.wasm`, `tendril-build.wasm`), omitting ~63 MB of desktop game/CAD/Qt payloads and non-builder Wasm OS binaries so each platform archive stays well under the 64 MiB release bound. */
const seaKitOnly = (path: string): boolean =>
  noDevJunk(path)
  && !/(?:^|\/)templates\/desktop\//u.test(path)
  && (!/(?:^|\/)wasm-os\/artifacts\//u.test(path) || /(?:^|\/)wasm-os\/artifacts\/(?:chronolog-shell|tendril-build)\.wasm$/u.test(path));

/**
 * Third-party packages the executable embeds only in part, by what the CLI runs of them.
 * - esbuild-wasm: its Wasm build and the Node driver.
 * - binaryen (Chronolog's continuation compiler, reached by `import('binaryen')`): the library
 *   alone. Its `bin/` holds the wasm-opt, wasm-merge, … command-line tools (84 MB, 23 MiB gzipped),
 *   which nothing calls; with them each platform archive exceeded the 64 MiB release bound.
 */
const SEA_KEEP: Readonly<Record<string, (path: string) => boolean>> = Object.freeze({
  'esbuild-wasm': path => ['package.json', 'esbuild.wasm', 'lib/main.js', 'bin/esbuild', 'wasm_exec.js', 'wasm_exec_node.js', 'LICENSE.md'].includes(path),
  binaryen: path => ['package.json', 'index.js', 'LICENSE'].includes(path),
});

function listFiles(directory: string, prefix: string = ''): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? listFiles(join(directory, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]);
}

/** Extract one release archive under node_modules/<name>, hash-checked against the release record; `keep` filters what is installed. */
function installReleaseArchive(
  dist: string,
  component: SeaComponent,
  name: string,
  nodeModules: string,
  keep: (path: string) => boolean = noDevJunk,
): { dependencies?: Record<string, string> } {
  const bytes = readFileSync(component.path ?? join(dist, component.file));
  if ((component.size !== undefined && bytes.length !== component.size) || sha256Hex(bytes) !== component.sha256) {
    throw fail('sea_input_mismatch', `${component.file} does not match its release record; refusing to build the executable from it.`);
  }
  const entries = unpackTarGz(bytes, { maxTotalBytes: 512 * 1024 * 1024 });
  const stripPrefix = entries.has('package/package.json') ? 'package/' : '';
  const destination = join(nodeModules, name);
  extractVerifiedTarGz(bytes, destination, { expectedSha256: component.sha256, stripPrefix, maxTotalBytes: 512 * 1024 * 1024 });
  for (const file of listFiles(destination)) if (!keep(file)) rmSync(join(destination, file), { force: true });
  return JSON.parse(readFileSync(join(destination, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
}

/** The npm tarball of `name`, at the exact version and SRI integrity package-lock.json records. */
async function npmTarball(
  lock: PackageLock,
  name: string,
  { cacheDirectory, fetcher = globalThis.fetch }: { cacheDirectory?: string; fetcher?: typeof fetch } = {},
): Promise<{ entry: NonNullable<PackageLock['packages']>[string]; bytes: Buffer }> {
  const entry = lock.packages?.[`node_modules/${name}`];
  if (!entry?.resolved || !/^sha512-/u.test(entry.integrity ?? '')) {
    throw fail('sea_lock_missing', `package-lock.json does not record ${name} with a resolved URL and sha512 integrity.`);
  }
  const expected = Buffer.from(entry.integrity!.slice(7), 'base64').toString('hex');
  const cached = cacheDirectory ? join(cacheDirectory, `${expected}.tgz`) : null;
  const verified = (bytes: Uint8Array): boolean => createHash('sha512').update(bytes).digest('hex') === expected;
  if (cached && existsSync(cached)) {
    const bytes = readFileSync(cached);
    if (verified(bytes)) return { entry, bytes };
  }
  const response = await fetcher(entry.resolved, { signal: AbortSignal.timeout(120_000), redirect: 'error' });
  if (!response.ok) throw fail('sea_npm_unavailable', `Could not download ${entry.resolved} (HTTP ${response.status}).`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!verified(bytes)) throw fail('sea_npm_mismatch', `${name}@${entry.version} does not match the integrity in package-lock.json.`);
  if (cached) { mkdirSync(dirname(cached), { recursive: true }); writeFileSync(cached, bytes); }
  return { entry, bytes };
}

/** The runtime tree the executable embeds: verified release archives, then the third-party dependencies they declare, verified against the lock. Oxc Wasm (`tendril-build.wasm`) replaces `esbuild-wasm` in the standalone SEA binary by default. */
export async function stageSeaRuntime({ dist, components, lock, directory, cacheDirectory, fetcher, includeEsbuild = false }: {
  dist: string;
  components: SeaComponent[];
  lock: PackageLock;
  directory: string;
  cacheDirectory?: string;
  fetcher?: typeof fetch;
  includeEsbuild?: boolean;
}): Promise<{ packages: string[] }> {
  const nodeModules = join(directory, 'node_modules');
  mkdirSync(nodeModules, { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'tendriller-sea-runtime', private: true, type: 'module' }, null, 2) + '\n');
  const manifests: Record<string, { dependencies?: Record<string, string> }> = {};
  for (const [role, name] of Object.entries(SEA_INPUT_PACKAGES)) {
    const component = components.find(item => item.role === role);
    if (!component) throw fail('sea_input_missing', `The release has no ${role} archive to build the executable from.`);
    manifests[name] = installReleaseArchive(dist, component, name, nodeModules, role === 'tools' ? headlessOnly : role === 'kit' ? seaKitOnly : noDevJunk);
  }
  const wanted = new Map<string, string>();
  const pending: string[] = [];
  const want = (name: string, range: string, from: string): void => {
    if (name.startsWith('@tendriller/') || name.startsWith('@chronolog/')) return;
    if (!includeEsbuild && name === 'esbuild-wasm') return;
    const entry = lock.packages?.[`node_modules/${name}`];
    if (!entry) throw fail('sea_lock_missing', `${from} depends on ${name}, which package-lock.json does not record.`);
    if (/^\d+\.\d+\.\d+/u.test(range) && entry.version !== range) {
      throw fail('sea_lock_mismatch', `${from} pins ${name}@${range} but package-lock.json records ${entry.version}.`);
    }
    if (!wanted.has(name)) { wanted.set(name, from); pending.push(name); }
  };
  for (const [name, manifest] of Object.entries(manifests)) {
    for (const [dependency, range] of Object.entries(manifest.dependencies ?? {})) want(dependency, range, name);
  }
  while (pending.length) {
    const name = pending.shift()!;
    const { entry, bytes } = await npmTarball(lock, name, { cacheDirectory, fetcher });
    const keep = SEA_KEEP[name] ?? noDevJunk;
    const destination = join(nodeModules, name);
    extractVerifiedTarGz(bytes, destination, { stripPrefix: 'package/', maxTotalBytes: 512 * 1024 * 1024 });
    for (const file of listFiles(destination)) if (!keep(file)) rmSync(join(destination, file), { force: true });
    if (name === 'esbuild-wasm') chmodSync(join(destination, 'bin/esbuild'), 0o755);
    for (const [dependency, range] of Object.entries(entry.dependencies ?? {})) want(dependency, range, name);
  }
  return { packages: [...Object.values(SEA_INPUT_PACKAGES), ...wanted.keys()] };
}

/** The compressed runtime by the SHA-256 of its tar: every platform embeds the same one. */
const packedRuntimes = new Map<string, Buffer>();

/**
 * A directory tree as the executable embeds it and the launcher hydrates it: a deterministic tar, Brotli-compressed at quality 11.
 * Gzip left the linux executables over the 64 MiB release bound; Brotli makes the runtime a third smaller and takes minutes to do
 * it, so one build compresses it once.
 */
export function packSeaRuntime(directory: string): Buffer {
  const entries = listFiles(directory).sort().map(path => ({
    path,
    bytes: readFileSync(join(directory, path)),
    mode: (statSync(join(directory, path)).mode & 0o111) ? 0o755 : 0o644,
  }));
  const tar = gunzipSync(packTarGz(entries));
  const digest = sha256Hex(tar);
  let packed = packedRuntimes.get(digest);
  if (!packed) {
    packed = brotliCompressSync(tar, { params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY,
      [zlibConstants.BROTLI_PARAM_LGWIN]: zlibConstants.BROTLI_MAX_WINDOW_BITS,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: tar.length,
    } });
    packedRuntimes.set(digest, packed);
  }
  return packed;
}

/**
 * Build the release asset for one platform: `tendriller-sea-<platform>-<version>.tgz` in `dist`, holding the executable and the
 * third-party notices. `nodeBinary` is the verified Node binary (see fetchPinnedNode); it is the one the SEA blob is generated
 * with when it runs on this machine, otherwise this machine's Node must be exactly the pinned version.
 */
export async function buildSeaAsset({
  root = resolve(import.meta.dirname, '..'),
  dist = join(root, 'dist'),
  output = dist,
  version,
  platform,
  components,
  nodeBinary,
  pin = readSeaNodePin(),
  cacheDirectory,
  fetcher,
}: {
  root?: string;
  dist?: string;
  output?: string;
  version: string;
  platform: string;
  components: SeaComponent[];
  nodeBinary?: Buffer;
  pin?: Readonly<SeaNodePin>;
  cacheDirectory?: string;
  fetcher?: typeof fetch;
}): Promise<SeaPlatformAsset> {
  const spec = SEA_PLATFORMS[platform];
  if (!spec) throw fail('sea_platform_unknown', `Unknown SEA platform ${platform}.`);
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as PackageLock;
  const stage = ownedTempDir('tendril-sea-');
  try {
    const runtimeDirectory = join(stage, 'runtime');
    const work = join(stage, 'work');
    mkdirSync(work, { recursive: true });
    await stageSeaRuntime({ dist, components, lock, directory: runtimeDirectory, cacheDirectory, fetcher });
    const runtime = packSeaRuntime(runtimeDirectory);
    writeFileSync(join(work, 'runtime.tar.br'), runtime);
    const [targetPlatform, targetArch] = platform.split('-');
    nodeBinary ??= await fetchPinnedNode(pin, platform, { cacheDirectory, fetcher });
    if (!nodeBinary.includes(Buffer.from(SEA_SENTINEL, 'ascii'))) throw fail('sea_node_mismatch', `The pinned Node for ${platform} has no SEA fuse.`);
    const binary = join(work, spec.executable);
    writeFileSync(binary, nodeBinary, { mode: 0o755 });
    // The blob is generated by the pinned Node itself: the target binary when native, the pinned host binary when cross-building, or process.execPath if already on the pinned version.
    const native = targetPlatform === process.platform && targetArch === process.arch;
    let blobNode = native ? binary : process.execPath;
    if (!native && process.versions.node !== pin.version) {
      const hostPlatform = `${process.platform}-${process.arch}`;
      const hostSpec = SEA_PLATFORMS[hostPlatform];
      if (!hostSpec || !pin.platforms?.[hostPlatform]) {
        throw fail('sea_node_mismatch', `Building the ${platform} executable on ${process.platform}-${process.arch} needs Node v${pin.version} (this is v${process.versions.node}).`);
      }
      const hostBinary = await fetchPinnedNode(pin, hostPlatform, { cacheDirectory, fetcher });
      blobNode = join(work, `host-${hostSpec.executable}`);
      writeFileSync(blobNode, hostBinary, { mode: 0o755 });
    }
    const blob = join(work, 'sea-prep.blob');
    const config = join(work, 'sea-config.json');
    writeFileSync(config, JSON.stringify({
      main: join(root, 'tools/sea/launcher.cjs'),
      output: blob,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
      assets: { 'runtime.tar.br': join(work, 'runtime.tar.br') },
    }, null, 2) + '\n');
    execFileSync(blobNode, ['--experimental-sea-config', config], { stdio: 'inherit' });
    if (targetPlatform === 'darwin' && process.platform === 'darwin') execFileSync('codesign', ['--remove-signature', binary], { stdio: 'inherit' });
    const postject = createRequire(import.meta.url).resolve('postject/dist/cli.js');
    execFileSync(process.execPath, [
      postject, binary, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', SEA_SENTINEL,
      ...(targetPlatform === 'darwin' ? ['--macho-segment-name', 'NODE_SEA'] : []),
    ], { stdio: 'inherit' });
    // Injection invalidates Node's signature and macOS will not run an unsigned arm64 binary: re-sign ad hoc (system codesign on macOS, the
    // pinned rcodesign elsewhere) and verify that the signature covers every page before the executable is accepted.
    if (targetPlatform === 'darwin') await adhocSignMacho(binary, { arch: targetArch, cacheDirectory, fetcher });
    const notices = join(runtimeDirectory, 'node_modules/@tendriller/tools/THIRD_PARTY_NOTICES.txt');
    const asset = packTarGz([
      { path: spec.executable, bytes: readFileSync(binary), mode: 0o755 },
      ...(existsSync(notices) ? [{ path: 'THIRD_PARTY_NOTICES.txt', bytes: readFileSync(notices) }] : []),
    ]);
    const file = seaFile(version, platform);
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, file), asset);
    return {
      role: seaRole(platform),
      file,
      sha256: sha256Hex(asset),
      size: asset.length,
      platform,
      executable: spec.executable,
      node: pin.version,
      runtimeBytes: runtime.length,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Build the asset for every pinned platform (or `only`), returning the component records for the release manifest. */
export async function buildSeaAssets({
  root = resolve(import.meta.dirname, '..'),
  dist = join(root, 'dist'),
  output = dist,
  version,
  components,
  only,
  ...rest
}: SeaBuildOptions): Promise<{ node: string; platforms: SeaPlatformAsset[] }> {
  const pin = readSeaNodePin();
  const cacheDirectory = rest.cacheDirectory ?? join(root, '.cache', 'sea');
  const built: SeaPlatformAsset[] = [];
  for (const platform of only ?? seaPlatforms()) {
    built.push(await buildSeaAsset({ root, dist, output, version, platform, components, pin, ...rest, cacheDirectory }));
  }
  return { node: pin.version, platforms: built };
}

/**
 * The inputs of a local build (`npm run build:artifacts`, no release manifest): the SDK, kit and tools archives hashed against the
 * build's own provenance records, and the session archive named by the file: pin in package.json.
 */
export function localSeaComponents(root: string, dist: string = join(root, 'dist')): SeaComponent[] {
  const json = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
  for (const required of ['provenance.json', 'tools-manifest.json']) {
    if (!existsSync(join(dist, required))) throw fail('sea_input_missing', `Missing dist/${required}. Run \`npm run build:artifacts\` first.`);
  }
  const pkg = json<{ version: string; devDependencies?: Record<string, string> }>(join(root, 'package.json'));
  const core = json<{ artifacts: Array<{ file: string; sha256: string; size?: number }> }>(join(dist, 'provenance.json'));
  const tools = json<{ artifacts: Array<{ file: string; sha256: string; size?: number }> }>(join(dist, 'tools-manifest.json'));
  const recorded = (proof: { artifacts: Array<{ file: string; sha256: string; size?: number }> }, prefix: string): { file: string; sha256: string; size?: number } => {
    const record = proof.artifacts.find(item => item.file.startsWith(prefix));
    if (!record) throw fail('sea_input_missing', `No ${prefix} record in the build provenance.`);
    return { file: record.file, sha256: record.sha256, size: record.size };
  };
  const pinned = (name: string): { path: string; file: string; sha256: string; size: number } => {
    if (name === '@chronolog/peer-session') {
      const { session: path } = chronologArchives(root);
      const bytes = readFileSync(path);
      return { path, file: basename(path), sha256: sha256Hex(bytes), size: bytes.length };
    }
    const spec = pkg.devDependencies?.[name];
    if (typeof spec !== 'string' || !spec.startsWith('file:')) throw fail('sea_input_missing', `Pin ${name} as a file: archive in package.json.`);
    const path = resolve(root, spec.slice(5));
    const bytes = readFileSync(path);
    return { path, file: spec.slice(5), sha256: sha256Hex(bytes), size: bytes.length };
  };
  return [
    { role: 'sdk', ...recorded(core, `tendriller-sdk-${pkg.version}`) },
    { role: 'kit', ...recorded(core, `tendriller-kit-${pkg.version}`) },
    { role: 'tools', ...recorded(tools, `tendriller-tools-${pkg.version}`) },
    { role: 'session', ...pinned('@chronolog/peer-session') },
  ];
}
