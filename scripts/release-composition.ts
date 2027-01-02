import { buildPlugin } from '../plugin/build.ts';
import { packArchive } from './archive-metadata.ts';
// Bind exact public packages and first-app inputs before release publication.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { TUTORIAL_DOWNLOAD, TUTORIAL_FILES, tutorialSource, copyTutorialSources } from './onboarding.ts';
import { verifyRuntimeManifest } from './runtime-manifest.ts';
import { isDeepStrictEqual } from 'node:util';
import { RELEASE_DOWNLOAD_LIMITS } from '../contract/release-verify.ts';
import { unpackTarGz } from '../contract/archive.ts';
import { SEA_PLATFORMS, readSeaNodePin, type SeaPlatformSpec } from './sea-node-pin.ts';
import { SEA_SENTINEL, seaFile, seaRole } from './sea.ts';
import { verifyAdhocMachoSignature } from './macho-signature.ts';
import { macCpu } from './sea-codesign.ts';
import { chronologArchives } from './lib/chronolog-archives.ts';

export interface SourceIdentity {
  repository: string;
  source: string;
  sourceTree: string;
  dirty: boolean;
}

export interface ReleaseComponent {
  role: string;
  file: string;
  sha256: string;
  size: number;
}

export interface ReleaseArtifact extends ReleaseComponent {
  url: string;
  type: string;
}

export interface ReleaseProvenance {
  repository?: string;
  source?: string;
  source_commit?: string;
  sourceTree?: string;
  source_tree?: string;
  dirty?: boolean;
  version?: string;
  contract?: number;
  runtime?: string;
  profile?: string;
  format?: string;
  zeroNativeBuild?: boolean;
  nativeRtc?: boolean;
  bundledNativeRtc?: string;
  files?: Record<string, string>;
  artifacts?: Array<{ file: string; sha256: string; size?: number }>;
}

export interface FirstAppProfileSpec {
  readonly session: string;
  readonly packages: readonly string[];
}

export interface ReleaseCompositionBody {
  format: string;
  version: string;
  contract: number;
  core: SourceIdentity;
  runtime: string;
  chronolog: { session: SourceIdentity };
  profiles: Record<string, FirstAppProfileSpec>;
  components: ReleaseComponent[];
}

export interface ReleaseComposition extends ReleaseCompositionBody {
  id: string;
}

export interface FirstAppManifestInfo {
  file: string;
  profile: string;
  packages: string[];
  build_dependency: string;
}

export interface ReleaseManifest {
  format: string;
  version: string;
  contract: number;
  source_commit: string;
  source_tree: string;
  runtime: string;
  composition: { id: string; file: string };
  chronolog: { source: string; packSha256: string };
  first_app: FirstAppManifestInfo;
  sea?: { node?: string; platforms?: string[] };
  artifacts: ReleaseArtifact[];
}

export interface KitFilesManifest {
  format: 'tendriller-kit-files-v1';
  compositionId: string;
  files: Record<string, string>;
}

export interface PackedPackageJson {
  name?: string;
  version?: string;
  exports?: Record<string, unknown>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, unknown>;
  bin?: Record<string, string>;
  engines?: { node?: string };
  tendriller?: { contract?: number; runtime?: string };
}

export interface PackedArchiveHandle {
  read: (name: string) => Buffer;
  json: <T = Record<string, unknown>>(name: string) => T;
  package: PackedPackageJson;
  has: (name: string) => boolean;
}

export interface PrepareReleaseOptions {
  root: string;
  version: string;
  contract: number;
}

const UNIVERSAL_PACKAGES = Object.freeze(['sdk', 'kit', 'tools', 'session']);
export const FIRST_APP_PROFILES = Object.freeze({
  events: Object.freeze({ session: 'session', packages: UNIVERSAL_PACKAGES }),
  sql: Object.freeze({ session: 'session', packages: UNIVERSAL_PACKAGES }),
}) satisfies Record<string, FirstAppProfileSpec>;

/** What the first-app kit owns: the workspace upgrader replaces only files whose local bytes
 * still equal this record and never deletes a file it does not list. */
export const KIT_FILES = 'kit-files.json';
export function kitFilesManifest(directory: string, compositionId: string): KitFilesManifest {
  return { format: 'tendriller-kit-files-v1', compositionId,
    files: Object.fromEntries([...TUTORIAL_FILES].sort().map(file => [file, digest(readFileSync(join(directory, file)))])) };
}

export const FIRST_APP_BUILD_DEPENDENCY = 'esbuild-wasm@0.28.2';
const ACCEPTED_BUILD_DEPENDENCIES = new Set([FIRST_APP_BUILD_DEPENDENCY, 'esbuild@0.28.2']);

export function verifyFirstAppProfiles(
  composition: { profiles?: unknown; chronolog?: { session?: Partial<SourceIdentity> } },
  manifest: { version?: string; first_app?: Partial<FirstAppManifestInfo>; artifacts?: Array<{ role: string; file: string }> },
): void {
  if (!isDeepStrictEqual(composition.profiles, FIRST_APP_PROFILES))
    throw Error('The current release requires exact events and browser SQL composition profiles.');
  cleanIdentity(composition.chronolog?.session ?? {}, 'werg/chronolog', 'Composition session');
  const kit = manifest.first_app;
  const file = `tendriller-first-app-${manifest.version}.tgz`;
  if (kit?.profile !== 'universal' || kit.file !== file ||
      !isDeepStrictEqual(kit.packages, UNIVERSAL_PACKAGES) ||
      !kit.build_dependency || !ACCEPTED_BUILD_DEPENDENCIES.has(kit.build_dependency) ||
      manifest.artifacts?.filter(item => item.role === 'first-app' && item.file === file).length !== 1)
    throw Error('Release discovery must bind its exact universal first-app kit and selected packages.');
}

const digest = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const json = <T = Record<string, unknown>>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
const writeJson = (path: string, value: unknown): void => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
function fail(message: string): never {
  throw Error(message);
}
const sha = /^[0-9a-f]{40}$/;
const roles = ['sdk', 'runtime', 'engine', 'tools', 'kit'] as const;
export const REQUIRED_SDK_EXPORTS = ['.', './contract', './onboarding', './setup', './authority', './application', './signals',
  './archive', './release-verify', './platform-manifest', './platform-release', './probe', './serverless',
  './browser-owner', './worker-owner', './log-page', './log-admission', './page-session', './native-owner', './ipc',
  './transport-diagnostics', './diagnostics', './schema'];
/** `@tendriller/kit`: the page helpers the docs tell agents to import (`docs/tutorial/shared/`). */
export const REQUIRED_KIT_EXPORTS = ['.', './starter-bar', './publish', './local', './connection'];

export function sourceIdentity(root: string): SourceIdentity {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  return { repository: 'werg/tendriller', source: git('rev-parse', 'HEAD'), sourceTree: git('rev-parse', 'HEAD^{tree}'),
    dirty: git('status', '--porcelain', '--untracked-files=normal').length !== 0 };
}

function cleanIdentity(
  proof: Partial<SourceIdentity>,
  repository: string,
  label: string,
  expected?: SourceIdentity,
): SourceIdentity {
  if (proof.repository !== repository || proof.dirty !== false || !sha.test(proof.source ?? '') || !sha.test(proof.sourceTree ?? ''))
    fail(`${label} must identify a clean exact source commit and tree.`);
  if (expected && (proof.source !== expected.source || proof.sourceTree !== expected.sourceTree))
    fail(`${label} does not match the checked-out source; rebuild all artifacts from the same clean checkpoint.`);
  return { repository, source: proof.source!, sourceTree: proof.sourceTree!, dirty: false };
}

export function packedArchive(path: string): PackedArchiveHandle {
  const entries = execFileSync('tar', ['-tzf', path], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim().split('\n');
  const roots = ['package/', './', ''].filter(prefix => entries.includes(prefix + 'package.json'));
  if (roots.length !== 1) fail(`Archive must have one package root: ${path}`);
  const prefix = roots[0];
  const read = (name: string): Buffer => {
    if (!entries.includes(prefix + name)) fail(`Packed file is missing: ${path}: ${name}`);
    return execFileSync('tar', ['-xOf', path, prefix + name], { maxBuffer: 32 * 1024 * 1024 });
  };
  const parsed = <T = Record<string, unknown>>(name: string): T => JSON.parse(read(name).toString('utf8')) as T;
  return { read, json: parsed, package: parsed<PackedPackageJson>('package.json'), has: (name: string) => entries.includes(prefix + name) };
}

function packageExports(archive: PackedArchiveHandle, required: readonly string[], label: string): void {
  const exports = archive.package.exports;
  if (!exports || required.some(name => {
    const value = exports[name] as string | { import?: string; default?: string } | undefined;
    return typeof value !== 'string' && !(value && typeof value === 'object' &&
      (typeof value.import === 'string' || typeof value.default === 'string'));
  })) fail(`${label} is missing an advertised public export.`);
  function target(value: unknown): void {
    if (typeof value === 'string') {
      if (!value.startsWith('./') || value.split('/').includes('..')) fail(`${label} has an invalid public export target.`);
      if (!value.includes('*') && !archive.has(value.slice(2))) fail(`${label} export points to an unpackaged file: ${value}`);
    } else if (value && typeof value === 'object') Object.values(value).forEach(target);
  }
  Object.values(exports).forEach(target);
}

function component(dist: string, role: string, file: string): ReleaseComponent {
  const bytes = readFileSync(join(dist, file));
  return { role, file, sha256: digest(bytes), size: bytes.length };
}

function matchesRecorded(comp: ReleaseComponent, proof: ReleaseProvenance, label: string): void {
  const record = proof.artifacts?.find(item => item.file === comp.file);
  if (!record || record.sha256 !== comp.sha256 || (record.size !== undefined && record.size !== comp.size))
    fail(`${label} does not match recorded artifact bytes: ${comp.file}`);
}

// Publication is a separate process from preparation. Recheck its complete
// local graph before contacting GitHub, even if an earlier build was qualified.
/**
 * The single-file executables a release declares (`manifest.sea`): one `sea-<platform>` artifact per pinned platform, built on the pinned
 * Node, each a gzip tarball of the executable (with the SEA fuse injected) and the third-party notices. Returns the role names.
 * With `require`, a release that declares none is refused.
 */
export function verifySeaManifest(
  manifest: { sea?: { node?: string; platforms?: string[] }; artifacts?: Array<{ role: string; file: string; size?: number; type?: string }> },
  version: string,
  { require = false }: { require?: boolean } = {},
): string[] {
  if (manifest.sea === undefined) {
    if (require) fail('The release must carry the single-file executables (manifest.sea).');
    return [];
  }
  const pin = readSeaNodePin(), platforms = Object.keys(SEA_PLATFORMS);
  if (manifest.sea?.node !== pin.version || !isDeepStrictEqual([...(manifest.sea?.platforms ?? [])].sort(), [...platforms].sort()))
    fail(`The release executables must be built on the pinned Node v${pin.version} for exactly: ${platforms.join(', ')}.`);
  const maxExecutableBytes = RELEASE_DOWNLOAD_LIMITS.executableBytes ?? RELEASE_DOWNLOAD_LIMITS.artifactBytes;
  for (const platform of platforms) {
    const item = manifest.artifacts?.find(artifact => artifact.role === seaRole(platform));
    if (!item || item.file !== seaFile(version, platform) || item.type !== 'application/gzip')
      fail(`The release must carry ${seaRole(platform)} as ${seaFile(version, platform)}.`);
    if (item.size !== undefined && item.size > maxExecutableBytes) fail(`${item.file} exceeds the executable asset bound.`);
  }
  return platforms.map(seaRole);
}

/** Open one executable asset: exactly the executable (SEA fuse and blob injected) and optional notices, nothing else. */
function verifySeaAsset(dist: string, item: ReleaseArtifact, platform: string): void {
  const spec: SeaPlatformSpec | undefined = SEA_PLATFORMS[platform];
  if (!spec) fail(`Unknown SEA platform: ${platform}`);
  const files = unpackTarGz(readFileSync(join(dist, item.file)), { maxTotalBytes: 512 * 1024 * 1024 });
  const names = [...files.keys()].sort();
  if (!isDeepStrictEqual(names, [spec.executable, 'THIRD_PARTY_NOTICES.txt'].filter(name => files.has(name)).sort()) || !files.has(spec.executable))
    fail(`${item.file} must hold exactly ${spec.executable} and its notices.`);
  const binary = Buffer.from(files.get(spec.executable)!);
  if (!binary.includes(Buffer.from(SEA_SENTINEL, 'ascii')) || !binary.includes(Buffer.from('NODE_SEA_BLOB', 'ascii')))
    fail(`${spec.executable} is not a Node single-executable application (no SEA fuse or injected blob).`);
  // macOS runs no binary whose signature does not cover its pages: a darwin executable must carry a valid ad-hoc signature.
  if (platform.startsWith('darwin-')) {
    try { verifyAdhocMachoSignature(binary, { cpu: macCpu(platform.slice('darwin-'.length)) }); }
    catch (error) { fail(`${spec.executable} has no valid ad-hoc code signature: ${error instanceof Error ? error.message : String(error)}`); }
  }
}

function chronologPins(root: string, session: SourceIdentity): { source: string; packSha256: string } {
  const packPin = json<PackedPackageJson>(join(root, 'package.json')).devDependencies?.['@chronolog/pack'];
  if (typeof packPin !== 'string' || (!packPin.startsWith('file:') && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(packPin))) {
    fail('Pin the Chronolog pack archive.');
  }
  const packPath = chronologArchives(root).pack;
  const packArchive = packedArchive(packPath);
  if (packArchive.package.name !== '@chronolog/pack') fail('Wrong Chronolog pack archive.');
  cleanIdentity(packArchive.json<Partial<SourceIdentity>>('provenance.json'), 'werg/chronolog', 'Chronolog pack', session);
  return { source: session.source, packSha256: digest(readFileSync(packPath)) };
}

export function verifyReleaseArtifacts(root: string, manifest: ReleaseManifest, { requireSea = false }: { requireSea?: boolean } = {}): SourceIdentity {
  const identity = sourceIdentity(root), dist = join(root, 'dist');
  cleanIdentity(identity, 'werg/tendriller', 'Release checkout');
  if (manifest.format !== 'tendriller-core-release' || manifest.source_commit !== identity.source ||
      manifest.source_tree !== identity.sourceTree || !Number.isSafeInteger(manifest.contract) ||
      manifest.contract < 1 || !/^[a-f0-9]{64}$/.test(manifest.runtime ?? ''))
    fail('Release manifest must identify the exact clean source tree, contract and runtime.');
  const seaRoles = verifySeaManifest(manifest, manifest.version, { require: requireSea });
  const required = [...seaRoles, ...roles, 'session', 'starter', 'composition', 'first-app', 'core-provenance', 'tools-provenance', 'plugin'];
  const optionalSealed = ['shell', 'deployment', 'platform-manifest'].filter(role => manifest.artifacts.some(item => item.role === role));
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length !== required.length + optionalSealed.length ||
      [...required, ...optionalSealed].some(role => manifest.artifacts.filter(item => item.role === role).length !== 1))
    fail('Release manifest must contain the complete SDK/runtime/engine/tools/kit/session/starter composition and its proofs.');
  const names = new Set<string>();
  for (const item of manifest.artifacts) {
    if (typeof item.file !== 'string' || item.file !== basename(item.file) || !/^[a-zA-Z0-9._-]+$/.test(item.file) ||
        names.has(item.file) || !Number.isSafeInteger(item.size) || item.size < 0 || !/^[a-f0-9]{64}$/.test(item.sha256 ?? ''))
      fail('Release artifact records require unique safe filenames, sizes and SHA-256 hashes.');
    if (item.url !== `https://github.com/werg/tendriller/releases/download/source-${identity.source}/${item.file}`)
      fail('Release artifacts must use canonical source-qualified URLs.');
    names.add(item.file);
    const bytes = readFileSync(join(dist, item.file));
    if (bytes.length !== item.size || digest(bytes) !== item.sha256)
      fail(`Built release asset does not match manifest: ${item.file}`);
    if (seaRoles.includes(item.role)) verifySeaAsset(dist, item, item.role.slice('sea-'.length));
  }
  const byRole = Object.fromEntries(manifest.artifacts.map(item => [item.role, item]));
  const compositionArtifact = byRole.composition;
  const firstAppArtifact = byRole['first-app'];
  if (!compositionArtifact || !firstAppArtifact ||
      manifest.composition?.file !== compositionArtifact.file || manifest.first_app?.file !== firstAppArtifact.file ||
      manifest.first_app?.profile !== 'universal' || JSON.stringify(manifest.first_app?.packages) !== JSON.stringify(UNIVERSAL_PACKAGES))
    fail('Release discovery must reference its exact composition and complete first-app kit.');
  const composition = json<ReleaseComposition>(join(dist, compositionArtifact.file));
  const { id, ...body } = composition;
  if (id !== digest(JSON.stringify(body)) || id !== manifest.composition.id ||
      composition.format !== 'tendriller-release-composition-v1' || composition.version !== manifest.version ||
      composition.contract !== manifest.contract || composition.runtime !== manifest.runtime)
    fail('Release composition identity does not match the manifest and its contents.');
  cleanIdentity(composition.core ?? {}, 'werg/tendriller', 'Release composition source', identity);
  cleanIdentity(composition.chronolog?.session ?? {}, 'werg/chronolog', 'Release composition session');
  if (!isDeepStrictEqual(manifest.chronolog, chronologPins(root, composition.chronolog.session)))
    fail('Release Chronolog pins differ from the qualified archives.');
  verifyFirstAppProfiles(composition, manifest);
  const componentRoles = [...roles, 'session', 'starter'];
  if (!Array.isArray(composition.components) || composition.components.length !== componentRoles.length ||
      componentRoles.some(role => {
        const entries = composition.components.filter(item => item.role === role);
        const first = entries[0];
        const expectedRole = byRole[role];
        return entries.length !== 1 || !first || !expectedRole || (['file', 'size', 'sha256'] as const).some(key => first[key] !== expectedRole[key]);
      })) fail('Release manifest and composition must bind the same complete component graph.');
  const coreProvenanceArtifact = byRole['core-provenance'];
  const toolsProvenanceArtifact = byRole['tools-provenance'];
  if (!coreProvenanceArtifact || !toolsProvenanceArtifact) fail('Release manifest is missing provenance artifacts.');
  const core = json<ReleaseProvenance>(join(dist, coreProvenanceArtifact.file));
  const tools = json<ReleaseProvenance>(join(dist, toolsProvenanceArtifact.file));
  cleanIdentity(core, 'werg/tendriller', 'Release core provenance', identity);
  cleanIdentity({ repository: 'werg/tendriller', source: tools.source_commit, sourceTree: tools.source_tree, dirty: tools.dirty },
    'werg/tendriller', 'Release tools provenance', identity);
  for (const role of roles) {
    const artifact = byRole[role];
    if (!artifact) fail(`Release manifest is missing ${role} artifact.`);
    matchesRecorded(artifact, role === 'tools' ? tools : core, 'Release provenance');
  }
  if (tools.version !== manifest.version || tools.contract !== manifest.contract || tools.runtime !== manifest.runtime)
    fail('Release tools provenance must match its version, contract and runtime.');
  return identity;
}

export function prepareRelease({ root, version, contract }: PrepareReleaseOptions): ReleaseManifest {
  const dist = join(root, 'dist'), identity = sourceIdentity(root);
  cleanIdentity(identity, 'werg/tendriller', 'Release checkout');
  const expected = roles.map(role => `tendriller-${role}-${version}.tgz`);
  const actual = readdirSync(dist).filter(name => /^tendriller-(sdk|runtime|engine|tools|kit)-.*\.tgz$/.test(name));
  if (JSON.stringify(actual.sort()) !== JSON.stringify([...expected].sort()))
    fail('Build exactly one matching SDK/runtime/engine/tools/kit release before publication.');
  const core = json<ReleaseProvenance>(join(dist, 'provenance.json')), tools = json<ReleaseProvenance>(join(dist, 'tools-manifest.json'));
  cleanIdentity(core, 'werg/tendriller', 'Core provenance', identity);
  cleanIdentity({ repository: 'werg/tendriller', source: tools.source_commit, sourceTree: tools.source_tree, dirty: tools.dirty },
    'werg/tendriller', 'Tools provenance', identity);
  const components = roles.map((role, index) => component(dist, role, expected[index]!));
  for (const item of components) matchesRecorded(item, item.role === 'tools' ? tools : core, 'Build provenance');
  const packages = Object.fromEntries(components.map(item => [item.role, packedArchive(join(dist, item.file))])) as Record<typeof roles[number], PackedArchiveHandle>;
  const names: Record<string, string> = { sdk: '@tendriller/core', runtime: '@tendriller/runtime', engine: '@tendriller/engine', tools: '@tendriller/tools', kit: '@tendriller/kit' };
  for (const item of components) {
    const pkg = packages[item.role as typeof roles[number]]!.package;
    if (pkg.name !== names[item.role] || pkg.version !== version || pkg.tendriller?.contract !== contract)
      fail(`Packed ${item.role} name, version or contract does not match the release.`);
  }
  const sdkPkg = packages.sdk!;
  const runtimePkg = packages.runtime!;
  const enginePkg = packages.engine!;
  const toolsPkg = packages.tools!;
  const kitPkg = packages.kit!;
  packageExports(sdkPkg, REQUIRED_SDK_EXPORTS, 'SDK');
  packageExports(runtimePkg, ['./kernel', './voice', './manifest'], 'Runtime');
  packageExports(enginePkg, ['.', './provenance', './session-provenance'], 'Engine');
  packageExports(toolsPkg, ['./pack', './session', './preview'], 'Tools');
  packageExports(kitPkg, REQUIRED_KIT_EXPORTS, 'Kit');
  if (kitPkg.package.peerDependencies?.['@tendriller/core'] !== version)
    fail('The kit must pair with the exact @tendriller/core of its release.');
  // The npm kit's CLI: the tendril executable, for Node 24+ only (the standalone binary is the route for anything older).
  if (toolsPkg.package.bin?.tendril !== 'bin/tendril.mjs' || toolsPkg.package.engines?.node !== '>=24' || !toolsPkg.has('bin/tendril.mjs'))
    fail('The tools package must ship the tendril executable and require Node 24 or newer.');
  const runtime = verifyRuntimeManifest(runtimePkg.json('assets/manifest.json'));
  const runtimeAssets = runtime.assets as Array<{ path: string; sha256: string; size: number }>;
  for (const asset of runtimeAssets) {
    const bytes = runtimePkg.read(`assets/${asset.path}`);
    if (digest(bytes) !== asset.sha256 || bytes.length !== asset.size)
      fail(`Packed runtime asset does not match its immutable manifest: ${asset.path}`);
  }
  if (runtime.version !== version || runtime.contract !== contract || tools.version !== version ||
      tools.contract !== contract || tools.runtime !== runtime.id || runtimePkg.package.tendriller?.runtime !== runtime.id ||
      toolsPkg.package.tendriller?.runtime !== runtime.id)
    fail('Packed runtime and tools identities must match the release.');
  const hostProof = enginePkg.json<ReleaseProvenance>('provenance.json');
  cleanIdentity(hostProof, 'werg/tendriller', 'Packed engine provenance', identity);
  for (const [file, hash] of Object.entries(hostProof.files ?? {}))
    if (digest(enginePkg.read(file)) !== hash) fail(`Packed engine provenance mismatch: ${file}`);
  const compiledBytes = enginePkg.read('session-provenance.json');
  const compiledProof = JSON.parse(compiledBytes.toString('utf8')) as { sha256?: unknown };
  const compiledInputBytes = enginePkg.read('session-inputs.json');
  const compiledInputs = JSON.parse(compiledInputBytes.toString('utf8')) as { provenanceSha256?: string; files?: unknown };
  if (hostProof.files?.['session-provenance.json'] !== digest(compiledBytes) ||
      hostProof.files?.['session-inputs.json'] !== digest(compiledInputBytes) ||
      compiledInputs.provenanceSha256 !== digest(compiledBytes) ||
      JSON.stringify(compiledInputs.files) !== JSON.stringify(compiledProof.sha256))
    fail('The engine must bind the exact Chronolog session bytes used when compiling its Worker.');

  const pin = json<PackedPackageJson>(join(root, 'package.json')).devDependencies?.['@chronolog/peer-session'];
  if (typeof pin !== 'string' || (!pin.startsWith('file:') && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(pin))) {
    fail('Pin the public Chronolog session archive in package.json.');
  }
  const sessionPath = chronologArchives(root).session, sessionArchive = packedArchive(sessionPath);
  const sessionProof = sessionArchive.json<ReleaseProvenance>('provenance.json');
  const session = cleanIdentity(sessionProof, 'werg/chronolog', 'Chronolog session dependency');
  if (sessionArchive.package.name !== '@chronolog/peer-session' || sessionProof.profile !== 'chronolog-interpretation-v1' ||
      sessionProof.format !== 'chronolog-peer-session-package/v3' || sessionProof.zeroNativeBuild !== true)
    fail('The first-app composition requires the pinned zero-native-build Chronolog session package.');
  if (digest(sessionArchive.read('provenance.json')) !== digest(compiledBytes))
    fail('The first-app session archive must exactly match the Chronolog session compiled into the Worker.');
  packageExports(sessionArchive, ['.', './native', './browser', './worker', './kernel', './webrtc', './webrtc-native'], 'Chronolog session');
  const hasBundledWerift = sessionProof.nativeRtc === true && sessionProof.bundledNativeRtc === 'werift@0.27.0' && sessionArchive.package.dependencies?.werift === undefined;
  const hasPinnedWerift = sessionArchive.package.dependencies?.werift === '0.27.0';
  if ((!hasBundledWerift && !hasPinnedWerift) ||
      sessionArchive.package.peerDependencies?.werift !== undefined || sessionArchive.package.peerDependenciesMeta?.werift !== undefined)
    fail('The default session must include native RTC with bundled or pinned werift@0.27.0.');
  const chronolog = chronologPins(root, session);
  const sessionFile = `chronolog-peer-session-${session.source}.tgz`;
  copyFileSync(sessionPath, join(dist, sessionFile));
  components.push(component(dist, 'session', sessionFile));

  const starterFile = `tendriller-starter-${version}.tgz`;
  const starterPath = join(root, 'server/public', TUTORIAL_DOWNLOAD);
  const entries = execFileSync('tar', ['-tzf', starterPath], { encoding: 'utf8' }).trim().split('\n');
  if (JSON.stringify(entries.sort()) !== JSON.stringify([...TUTORIAL_FILES].sort()))
    fail('The starter must contain exactly the maintained source allowlist. Rebuild onboarding assets.');
  for (const file of TUTORIAL_FILES) {
    const bytes = execFileSync('tar', ['-xOf', starterPath, file]);
    if (digest(bytes) !== digest(readFileSync(tutorialSource(root, file)))) fail(`Starter source is stale: ${file}`);
  }
  copyFileSync(starterPath, join(dist, starterFile));
  components.push(component(dist, 'starter', starterFile));
  const compositionBody: ReleaseCompositionBody = { format: 'tendriller-release-composition-v1', version, contract, core: identity,
    runtime: runtime.id, chronolog: { session }, profiles: FIRST_APP_PROFILES, components };
  const composition: ReleaseComposition = { ...compositionBody, id: digest(JSON.stringify(compositionBody)) };
  writeJson(join(dist, 'composition.json'), composition);

  const firstAppFile = `tendriller-first-app-${version}.tgz`;
  const directory = mkdtempSync(join(dist, 'first-app-'));
  let firstApp: FirstAppManifestInfo;
  try {
    // One universal zero-native-build kit: lazy-loaded sqlite-cas.wasm + pure-JS WebRTC.
    copyTutorialSources(root, directory);
    copyFileSync(join(dist, 'composition.json'), join(directory, 'composition.json'));
    writeJson(join(directory, 'first-app-profile.json'), { profile: 'universal', session: 'session', packages: [...UNIVERSAL_PACKAGES] });
    writeJson(join(directory, KIT_FILES), kitFilesManifest(directory, composition.id));
    mkdirSync(join(directory, 'packages'));
    const localPackages = components.filter(item => UNIVERSAL_PACKAGES.includes(item.role));
    for (const item of localPackages) copyFileSync(join(dist, item.file), join(directory, 'packages', item.file));
    writeFileSync(join(directory, 'packages/SHA256SUMS'), localPackages.map(item => `${item.sha256}  ${item.file}`).join('\n') + '\n');
    packArchive(join(dist, firstAppFile), directory, [...TUTORIAL_FILES, 'composition.json', 'first-app-profile.json', KIT_FILES, 'packages']);
    firstApp = { file: firstAppFile, profile: 'universal', packages: [...UNIVERSAL_PACKAGES], build_dependency: FIRST_APP_BUILD_DEPENDENCY };
  } finally { rmSync(directory, { recursive: true, force: true }); }
  buildPlugin(root);
  const extras = [component(dist, 'plugin', 'tendriller-chatgpt-plugin.zip'), component(dist, 'composition', 'composition.json'),
    component(dist, 'first-app', firstApp.file),
    component(dist, 'core-provenance', 'provenance.json'), component(dist, 'tools-provenance', 'tools-manifest.json')];
  const releaseUrl = `https://github.com/werg/tendriller/releases/download/source-${identity.source}`;
  const artifacts: ReleaseArtifact[] = [...components, ...extras].map(item => ({ ...item, url: `${releaseUrl}/${item.file}`,
    type: item.file.endsWith('.tgz') ? 'application/gzip' : item.file.endsWith('.zip') ? 'application/zip' : 'application/json' }));
  const manifest: ReleaseManifest = { format: 'tendriller-core-release', version, contract, source_commit: identity.source,
    source_tree: identity.sourceTree, runtime: runtime.id, composition: { id: composition.id, file: 'composition.json' },
    chronolog, first_app: firstApp, artifacts };
  writeJson(join(dist, 'manifest.json'), manifest);
  writeFileSync(join(dist, 'SHA256SUMS'), artifacts.map(item => `${item.sha256}  ${item.file}`).join('\n') + '\n');
  return manifest;
}
