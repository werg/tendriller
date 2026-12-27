/**
 * On-sandbox Tendriller page builder (`tendriller-page-build/v3-wasm`).
 *
 * Compiles, lints, AST-inspects, and packages Tendriller pages completely inside an `os/<name>`
 * `wasi-proc-v3` reducer using `/pkg/tendril-build` (Oxc Wasm) and a pre-bundled CAS-pinned
 * `/pkg/tendriller-sdk/lib/importmap.json` referencing Tendriller's shared `/_tendril/sdk/*`
 * runtime modules.
 *
 * Zero local Node/esbuild/`node_modules` required on the client: runs identically from local
 * agents, cloud MCP agents, browser Web Workers (including E2EE private pages), or offloaded
 * compute executors.
 */

import { publicNames } from '@chronolog/peer-session';
import type { BytesStore } from '@chronolog/peer-session';
import type { ContentAddressedStore } from '@chronolog/peer-session/kernel';
import { createSlsaBuildProvenance, SLSA_PROVENANCE_FORMAT, verifySlsaBuildProvenance } from '../contract/build-provenance.ts';
import { MACHINE_FORK_COMPARE_FORMAT, runSpeculativeMachineForks } from '../contract/machine-fork-compare.ts';
import { buildProcExecutionTimeline, createProcDebugger, replayProcFromFrame } from '../contract/proc-debugger.ts';
import {
  BUILD_ATTESTATION_FORMAT,
  STANDARD_SANDBOX_SPEC,
  STANDARD_SANDBOX_TOOLS,
  createBuildAttestation,
  defaultRuntimeImportmap,
  generateEncryptedPublicShell,
  interpolateHtml,
  packageEncryptedSandboxBuild,
} from '../contract/sandbox-package.ts';
import type { BuildAttestation, PackageSandboxBuildOptions, PublicBranding, RuntimeImportmap } from '../contract/sandbox-package.ts';
export type { BuildAttestation };
import { runSandboxTestSuite, TEST_RECEIPT_FORMAT } from '../contract/sandbox-test-runner.ts';
import type {
  SandboxBranch,
  SandboxBuildResult,
  SandboxEdit,
  SandboxPageBuildOptions,
  SandboxSession,
  SandboxSourceFiles,
} from '../contract/sandbox-tools-types.d.mts';
import {
  createIncrementalHmrSession,
  DEFAULT_SDK_IMPORTMAP_PATH,
  inspectPageAstOnSandbox,
  runSandboxPageBuild,
  SANDBOX_BUILD_PROTOCOL,
} from '../contract/sandbox-tools.ts';
import { kitImportProblem } from '../contract/sdk-importmap.ts';
import type { SourceQueryAnswers, SourceReleases, SourceSession, SourceState } from '../contract/source-types.d.mts';
import { readDriveFileList, registerVfsCasAdapter } from '../contract/vfs-write-tree.ts';
import type { LogApplicationSession } from './log-primitives.ts';
import { auditPageBuild, claimPageBuild, verifyPageBuild } from './page-compute.ts';
import type { VerifiedBuild } from './page-compute.ts';
import type { PrivateReleasesState, PublishedPrivateRelease } from './private-publication.ts';
import { preparePublication, publishPageRelease } from './publication.ts';
import type {
  PageHostRequest,
  PublicationEntry,
  PublicationFile,
  PublishedPageRelease,
  PublishingSession,
} from './publication.ts';
import { connectReleaseChannel, normalizeReleaseChannelSource, readVerifiedReleaseEntry } from './release-channel.ts';

export {
  auditPageBuild,
  BUILD_ATTESTATION_FORMAT,
  buildProcExecutionTimeline,
  claimPageBuild,
  createBuildAttestation,
  createIncrementalHmrSession,
  createProcDebugger,
  createSlsaBuildProvenance,
  DEFAULT_SDK_IMPORTMAP_PATH,
  defaultRuntimeImportmap,
  generateEncryptedPublicShell,
  interpolateHtml,
  kitImportProblem,
  MACHINE_FORK_COMPARE_FORMAT,
  packageEncryptedSandboxBuild,
  readDriveFileList,
  replayProcFromFrame,
  runSandboxTestSuite,
  runSpeculativeMachineForks,
  SANDBOX_BUILD_PROTOCOL,
  SLSA_PROVENANCE_FORMAT,
  STANDARD_SANDBOX_SPEC,
  STANDARD_SANDBOX_TOOLS,
  TEST_RECEIPT_FORMAT,
  verifyPageBuild,
  verifySlsaBuildProvenance,
};
export type {
  PageHostRequest,
  PublicBranding,
  PublishedPageRelease,
  PublishedPrivateRelease,
  SandboxBuildResult,
  SandboxEdit,
  SandboxPageBuildOptions,
  SandboxSession,
  SandboxSourceFiles,
  SourceQueryAnswers,
};

/** One file of a build or a preview: its path, size and content hash. */
export type SandboxBuildFile = Omit<PublicationFile, 'type'>;

/** A log's domains, as a session or its genesis lists them. */
export type LabelledDomains = readonly { readonly privacy?: { readonly content?: unknown }; readonly label?: unknown }[];

export interface DomainHolder {
  readonly domains?: LabelledDomains;
  readonly genesis?: { readonly domains?: LabelledDomains };
  readonly session?: { readonly domains?: LabelledDomains };
}

/** The page session a build publishes through: its log session, or an owner's client of it. */
export type PageBuildSession = SandboxSession & DomainHolder & PublishingSession & {
  readonly identity?: { readonly publicKeyHex?: string; readonly publicKey?: string | Uint8Array };
  readonly extensions?: { call(name: string, args?: readonly unknown[]): Promise<unknown> };
  releases?(): unknown;
};

/** What a release says it was built from (`createBuildAttestation`), as a verifier reads it. */
export interface VerifiedBuildAttestation extends Partial<BuildAttestation> {
  readonly slsaProvenance?: Parameters<typeof verifySlsaBuildProvenance>[0];
}

export interface PublishedEncryptedBuild {
  encrypted: true;
  branch: string;
  group: string;
  treeRoot: string;
  revision: number;
  buildAttestation: VerifiedBuildAttestation;
  publicShellUpdated: boolean;
  publicRelease?: PublishedPageRelease;
  privateRelease: PublishedPrivateRelease;
}

export type PublishedPublicBuild = PublishedPageRelease & {
  buildAttestation?: VerifiedBuildAttestation;
  encrypted?: undefined;
};

/** The tree a branch's preview holds, as `handleOsPreview` reports it (`published` once released). */
export interface OsPreviewSummary {
  readonly branch: string;
  readonly osName: string;
  readonly treeRoot: string;
  readonly files: readonly PublicationFile[];
  readonly encrypted: boolean;
  readonly published: boolean;
  readonly uploaded?: number;
  readonly revision?: number;
  readonly privateRelease?: PublishedPrivateRelease;
}

/** A signed SDK package's `manifest.json`. */
export interface SdkManifest {
  readonly format?: string;
  readonly treeRoot?: string;
  readonly baseUrl?: string;
  readonly importMap?: Record<string, string>;
  readonly integrity?: Record<string, string>;
}

export type NormalizedChannelSource = ReturnType<typeof normalizeReleaseChannelSource>;

/** The runtime import map a page build resolves against. */
export type SdkImportmap = RuntimeImportmap;

export interface PreparedSdkPackage {
  readonly ref: string;
  readonly libRoot: string;
  readonly sdkTreeRoot: string | null;
  readonly manifestRef: string | null;
  readonly importmap: SdkImportmap;
}

export interface SdkFetchOptions {
  readonly fetcher?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly store?: BytesStore;
}

/**
 * What the SDK package holds: `extraFiles` with their import map, or the signed package a
 * `releaseChannel` names under `releaseKey`.
 */
export interface SdkPackageOptions extends SdkFetchOptions {
  readonly pkgName?: string;
  readonly version?: string;
  readonly baseUrl?: string;
  readonly imports?: Record<string, string> | null;
  readonly integrity?: Record<string, string> | null;
  readonly sdkTreeRoot?: string | null;
  readonly extraImports?: Record<string, string>;
  readonly extraFiles?: Readonly<Record<string, string | Uint8Array>>;
  readonly releaseChannel?: Parameters<typeof normalizeReleaseChannelSource>[0] | null;
  readonly releaseKey?: string;
}

/** The builder's module: its bytes, the hash it is stored under, or its package's ref. */
export interface SandboxBuilderOptions {
  topic?: string;
  pkgName?: string;
  version?: string;
  wasmBytes?: Uint8Array | null;
  wasmHash?: string | null;
  ref?: string | null;
}

export interface PublishSandboxBuildOptions {
  /** Required for a public release or shell. */
  request?: PageHostRequest;
  session?: PageBuildSession | null;
  built: Omit<Partial<SandboxBuildResult>, 'entries'> & {
    readonly entries?: readonly PublicationEntry[];
    readonly compilerRef?: string;
  };
  branch?: string;
  group?: string;
  encrypted?: boolean;
  configuration?: PackageSandboxBuildOptions['configuration'];
  params?: Exclude<PackageSandboxBuildOptions['params'], null>;
  pageName?: string;
  publication?: Exclude<PackageSandboxBuildOptions['publication'], null>;
  skipPublicShell?: boolean;
  sourceCommit?: string | null;
  sourceTreeHash?: string | null;
  lockfile?: string | object | null;
  testReceipt?: object | null;
  compilerRef?: string | null;
  verification?: Parameters<typeof import('./page-compute.ts').publishVerifiedBuild>[0]['verification'];
}

export interface ProposeUiBranchOptions {
  branch?: string;
  sourceFiles?: SandboxSourceFiles | null;
  edits?: readonly SandboxEdit[] | null;
  topic?: string;
  domain?: string | null;
  group?: string;
  publish?: boolean;
  request?: PageHostRequest;
  configuration?: PackageSandboxBuildOptions['configuration'];
  params?: Exclude<PackageSandboxBuildOptions['params'], null>;
  pageName?: string;
  pageUrl?: string | null;
  commitSource?: boolean;
  message?: string;
}

export interface HandleOsPreviewOptions {
  osName?: string;
  branch?: string;
  treeRoot?: string;
  request?: PageHostRequest;
  signal?: AbortSignal;
  group?: string;
  allowDefaultBranch?: boolean;
  configuration?: PackageSandboxBuildOptions['configuration'];
  params?: Exclude<PackageSandboxBuildOptions['params'], null>;
  pageName?: string;
  publication?: Exclude<PackageSandboxBuildOptions['publication'], null>;
  skipPublicShell?: boolean;
}

type PublicReleasesMap = Readonly<
  Record<string, { readonly treeRoot?: string; readonly files?: Readonly<Record<string, { readonly hash?: string }>> }>
>;

const encoder = new TextEncoder();

/**
 * Prepare content separately so provisioning can install all missing packages in one fact.
 */
export async function prepareSandboxBuilder(
  cas: ContentAddressedStore,
  {
    pkgName = 'tendril-build',
    topic = 'os/commons',
    version = '0.1.0',
    wasmBytes = null,
    wasmHash = null,
    ref = null,
  }: SandboxBuilderOptions = {},
): Promise<string> {
  let pkgRef = ref;
  if (!pkgRef) {
    if (
      !(typeof wasmHash === 'string' && /^[0-9a-f]{64}$/u.test(wasmHash)) &&
      (!(wasmBytes instanceof Uint8Array) || wasmBytes.byteLength === 0)
    ) {
      throw Object.assign(
        new Error(`Package "${pkgName}" is not installed on ${topic} and no wasmBytes or CAS ref was supplied.`),
        { code: 'sandbox_builder_missing' },
      );
    }
    const { casRef, putBlobDag, putPackageDag } = await import('@chronolog/peer-session/kernel');
    const entryPath = `${pkgName}.wasm`;
    // `wasmHash`: the module is stored already (a host's shared copy, wasm-os-setup.mjs)
    const hash = wasmHash ?? (await putBlobDag(cas, wasmBytes as Uint8Array, 'public')).hash;
    const pkg = await putPackageDag(cas, {
      name: `@chronolog/${pkgName}`,
      version,
      runtime: 'wasi-proc-v3',
      exports: { '.': entryPath },
      fileRefs: { [entryPath]: casRef(hash) },
      wasm: { entry: entryPath, abi: 'wasi-proc-v3' },
      tool: {
        bin: { [pkgName]: entryPath },
        description: 'Oxc Wasm Tendriller page builder, TS/JSX transpiler, AST outliner, and reducer determinism linter',
      },
    }, 'public');
    pkgRef = pkg.ref;
  }
  return pkgRef;
}

/**
 * Install `/pkg/tendril-build` (`tendril-build.wasm`) as a unified `chronolog-pkg/v1` package on
 * `topic` (`os/<name>`). If already installed on `topic`, this is a fast no-op unless `force: true`.
 */
export async function installSandboxBuilder(
  session: SandboxSession & { readonly cas: ContentAddressedStore },
  {
    topic = 'os/commons',
    domain = 'os',
    pkgName = 'tendril-build',
    version = '0.1.0',
    wasmBytes = null,
    wasmHash = null,
    ref = null,
    force = false,
  }: SandboxBuilderOptions & { domain?: string; force?: boolean } = {},
) {
  const state = (await session.query(topic, null).catch(() => null)) as { readonly packages?: Readonly<Record<string, string>> } | null;
  if (!force && state?.packages?.[pkgName]) {
    return { installed: false, alreadyPresent: true, topic, pkgName, ref: state.packages[pkgName] };
  }
  const pkgRef = await prepareSandboxBuilder(session.cas, { topic, pkgName, version, wasmBytes, wasmHash, ref });
  const op = await session.submit({
    domain,
    content: [pkgRef.slice('cas:sha256-'.length)],
    operationId: `pkg.${pkgName}.${globalThis.crypto.randomUUID()}`,
    attest: true,
    updates: [{ topic, command: 'installPackage', input: { name: pkgName, ref: pkgRef } }],
  });
  const done = await op.materialized();
  if (done.outcome !== 'accepted') throw new Error(`SANDBOX_PACKAGES_FAILED:${done.rejectionCode ?? 'refused'}`);
  if (typeof session.sync === 'function') await session.sync();
  return { installed: true, alreadyPresent: false, topic, pkgName, ref: pkgRef };
}

async function sriSha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  let binary = '';
  for (let i = 0; i < digest.length; i++) binary += String.fromCharCode(digest[i] ?? 0);
  return `sha256-${globalThis.btoa(binary)}`;
}

const sdkFailure = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });
const SDK_FILE = /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/u;

async function sdkIntegrity(files: Readonly<Record<string, Uint8Array>>, baseUrl: string): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const [path, bytes] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!SDK_FILE.test(path)) throw sdkFailure('SDK_FILE_INVALID', `Invalid SDK file path ${path}.`);
    values[`${baseUrl}/${path}`] = await sriSha256(bytes);
  }
  return values;
}

function sdkBaseUrl(value: unknown): string {
  const base = String(value).replace(/\/+$/u, '');
  if (!/^\/(?!\/)[A-Za-z0-9_.\/-]+$/u.test(base) || base.split('/').some((part) => part === '..' || part === '.')) {
    throw sdkFailure('SDK_ORIGIN_INVALID', 'The SDK base URL must be a root-relative asset path.');
  }
  return base;
}

function checkSdkIntegrity(
  imports: Readonly<Record<string, unknown>> | null | undefined,
  given: Readonly<Record<string, unknown>> | null | undefined,
  hashes: Readonly<Record<string, string>>,
): void {
  if (
    !imports ||
    typeof imports !== 'object' ||
    Array.isArray(imports) ||
    !Object.keys(imports).length ||
    (given && Object.entries(given).some(([url, sri]) => sri !== hashes[url])) ||
    Object.values(imports).some((url) => typeof url !== 'string' || typeof hashes[url] !== 'string')
  ) {
    throw sdkFailure('SDK_INTEGRITY_MISMATCH', 'The SDK import map or integrity values do not match the pinned files.');
  }
}

/**
 * The Tendriller runtime as a CAS library package.
 */
export async function prepareTendrillerSdkPackage(
  cas: ContentAddressedStore,
  {
    pkgName = 'tendriller-sdk',
    version = '0.3.0',
    baseUrl = '/_tendril/sdk',
    imports = null,
    integrity = null,
    sdkTreeRoot = null,
    extraImports = {},
    extraFiles = {},
    releaseChannel = null,
    releaseKey = 'pkg/tendriller-sdk',
    fetcher = globalThis.fetch,
    signal,
    store,
  }: SdkPackageOptions = {},
): Promise<PreparedSdkPackage> {
  if (releaseChannel) return prepareTrackedSdkPackage(cas, { releaseChannel, releaseKey, fetcher, signal, store });
  const { putPackageDag, putTreeDag } = await import('@chronolog/peer-session/kernel');
  const rawFiles: Record<string, Uint8Array> = {};
  const files = Object.fromEntries(Object.entries(extraFiles).map(([path, value]) => [
    path,
    value instanceof Uint8Array ? value : encoder.encode(String(value)),
  ]));
  const map: SdkImportmap = imports ? { imports } : defaultRuntimeImportmap({ baseUrl, extraImports });
  let verifiedTreeRoot: string | null = null;
  if (Object.keys(files).length) {
    const base = sdkBaseUrl(baseUrl);
    const hashes = await sdkIntegrity(files, base);
    checkSdkIntegrity(map.imports, integrity, hashes);
    verifiedTreeRoot = (await putTreeDag(cas, files, 'public')).ref;
    if (sdkTreeRoot !== null && sdkTreeRoot !== verifiedTreeRoot) {
      throw sdkFailure('SDK_TREE_MISMATCH', 'The SDK files differ from the pinned tree.');
    }
    Object.assign(map, { integrity: hashes, sdkTreeRoot: verifiedTreeRoot });
    rawFiles['manifest.json'] = encoder.encode(JSON.stringify({
      format: 'chronolog-sdk-tree/v1',
      treeRoot: verifiedTreeRoot,
      baseUrl: base,
      importMap: map.imports,
      integrity: hashes,
    }));
    for (const [path, bytes] of Object.entries(files)) rawFiles['sdk/' + path] = bytes;
  } else if (sdkTreeRoot !== null || integrity !== null) {
    throw sdkFailure('SDK_FILES_REQUIRED', 'Provide SDK files to verify a tree or integrity pin.');
  }
  const mapText = JSON.stringify(map, null, 2);
  rawFiles['importmap.json'] = encoder.encode(mapText);
  const libTree = await putTreeDag(cas, rawFiles, 'public');
  const manifestRef = libTree.tree.entries['manifest.json'] ?? null;
  const pkg = await putPackageDag(cas, {
    name: `@tendriller/${pkgName}`,
    version,
    runtime: 'wasi-proc-v3',
    exports: { '.': 'importmap.json' },
    files: { 'importmap.json': mapText },
    tool: {
      libRoot: libTree.ref,
      description: verifiedTreeRoot ? 'Tendriller runtime modules, import map and integrity pins' : 'Tendriller served runtime import map',
    },
  }, 'public');
  return { ref: pkg.ref, libRoot: libTree.ref, sdkTreeRoot: verifiedTreeRoot, manifestRef, importmap: map };
}

async function prepareTrackedSdkPackage(
  cas: ContentAddressedStore,
  {
    releaseChannel,
    releaseKey,
    fetcher,
    signal,
    store,
  }: SdkFetchOptions & { readonly releaseChannel: Parameters<typeof normalizeReleaseChannelSource>[0]; readonly releaseKey: string },
): Promise<PreparedSdkPackage> {
  const source = normalizeReleaseChannelSource(releaseChannel);
  if (!source) throw sdkFailure('SDK_RELEASE_UNAVAILABLE', 'The SDK release channel names no log.');
  const { entry } = await readVerifiedReleaseEntry(source, { key: releaseKey, fetcher, signal, store });
  if (entry.revoked || !entry.pkgRef) throw sdkFailure('SDK_RELEASE_UNAVAILABLE', 'The signed release entry has no active SDK package.');
  const host = await connectReleaseChannel(source, { fetcher, signal });
  const { ContentAddressedStore: CasStore, MemoryBytesStore, parseCasRef, decodePackageNode, decodeTreeNode, readBlobDag, putTreeDag } =
    await import('@chronolog/peer-session/kernel');
  const staged = new CasStore({ store: new MemoryBytesStore() });
  const stagedNode = async (hash: string) => {
    const node = await staged.get(hash, 'public');
    if (!node) throw sdkFailure('SDK_CONTENT_MISSING', 'The release log did not provide the pinned SDK content.');
    return node;
  };
  const pkgHash = parseCasRef(entry.pkgRef);
  // Accept only hash-verified public nodes reached from the signed package. Keep partial downloads
  // outside the destination's CAS so a rejected SDK never becomes an installed dependency.
  const queue = new Set([pkgHash]);
  const seen = new Set<string>();
  let total = 0;
  while (queue.size) {
    signal?.throwIfAborted();
    if (queue.size + seen.size > 32768) throw sdkFailure('SDK_SIZE_LIMIT', 'The SDK package contains too many CAS nodes.');
    const hashes = [...queue].slice(0, 64);
    const wanted = new Set(hashes);
    const { nodes } = await host.getContent(source.logId, publicNames(hashes));
    const accepted: { hash: string; bytes: Uint8Array; partition: 'public' }[] = [];
    for (const node of nodes) {
      if (node.partition !== 'public' || !wanted.delete(node.hash)) continue;
      total += node.encoded.length;
      accepted.push({ hash: node.hash, bytes: node.encoded, partition: 'public' });
    }
    if (total > 64 * 1024 * 1024) throw sdkFailure('SDK_SIZE_LIMIT', 'The SDK package exceeds the download limit.');
    if (!accepted.length) throw sdkFailure('SDK_CONTENT_MISSING', 'The release log did not provide the pinned SDK content.');
    await staged.putManyVerified(accepted);
    for (const { hash } of accepted) {
      queue.delete(hash);
      seen.add(hash);
      for (const link of (await stagedNode(hash)).links) if (!seen.has(link)) queue.add(link);
    }
  }
  const pkg = decodePackageNode((await stagedNode(pkgHash)).bytes);
  const libRoot = pkg.tool?.libRoot;
  if (pkg.name !== '@tendriller/tendriller-sdk' || pkg.runtime !== 'wasi-proc-v3' || !libRoot || (entry.libRoot && entry.libRoot !== libRoot)) {
    throw sdkFailure('SDK_PACKAGE_INVALID', 'The verified release does not name a Tendriller SDK package.');
  }
  const lib = decodeTreeNode((await stagedNode(parseCasRef(libRoot))).bytes);
  const manifestRef = lib.entries['manifest.json'];
  const mapRef = lib.entries['importmap.json'];
  if (!manifestRef || !mapRef || pkg.files['importmap.json'] !== mapRef) {
    throw sdkFailure('SDK_PACKAGE_INVALID', 'The SDK must package both its runtime manifest and import map.');
  }
  const readFile = async (ref: string): Promise<Uint8Array> => {
    const bytes = await readBlobDag(staged, parseCasRef(ref), 'public', { maxBytes: 32 * 1024 * 1024 });
    if (!bytes) throw sdkFailure('SDK_CONTENT_MISSING', 'The release log did not provide the pinned SDK content.');
    return bytes;
  };
  const decode = new TextDecoder('utf-8', { fatal: true });
  const manifest = JSON.parse(decode.decode(await readFile(manifestRef))) as SdkManifest;
  const importmap = JSON.parse(decode.decode(await readFile(mapRef))) as SdkImportmap;
  if (
    manifest.format !== 'chronolog-sdk-tree/v1' ||
    importmap.sdkTreeRoot !== manifest.treeRoot ||
    JSON.stringify(importmap.imports) !== JSON.stringify(manifest.importMap)
  ) {
    throw sdkFailure('SDK_PACKAGE_INVALID', 'The SDK import map does not match the packaged manifest.');
  }
  const files = Object.fromEntries(
    await Promise.all(
      Object.entries(lib.entries)
        .filter(([path]) => path.startsWith('sdk/'))
        .map(async ([path, ref]): Promise<readonly [string, Uint8Array]> => [path.slice(4), await readFile(ref)]),
    ),
  );
  const hashes = await sdkIntegrity(files, sdkBaseUrl(manifest.baseUrl));
  checkSdkIntegrity(importmap.imports, importmap.integrity, hashes);
  if (
    !importmap.integrity ||
    Object.keys(importmap.integrity).length !== Object.keys(hashes).length ||
    !manifest.integrity ||
    Object.keys(manifest.integrity).length !== Object.keys(hashes).length
  ) {
    throw sdkFailure('SDK_INTEGRITY_MISMATCH', 'The SDK import map must cover every immutable module.');
  }
  checkSdkIntegrity(manifest.importMap, manifest.integrity, hashes);
  const { ref: sdkTreeRoot } = await putTreeDag(staged, files, 'public');
  if (sdkTreeRoot !== manifest.treeRoot) throw sdkFailure('SDK_TREE_MISMATCH', 'The package files do not match its SDK tree.');
  const nodes = await staged.collectSubgraph([pkgHash, parseCasRef(sdkTreeRoot)], {
    allowedPartition: 'public',
    maxBytes: 64 * 1024 * 1024,
    maxNodes: 32768,
  });
  seen.add(parseCasRef(sdkTreeRoot));
  if (nodes.length !== seen.size) throw sdkFailure('SDK_SIZE_LIMIT', 'The verified SDK exceeds the stored closure limit.');
  await cas.putManyVerified(nodes);
  return { ref: entry.pkgRef, libRoot, sdkTreeRoot, manifestRef, importmap };
}

/**
 * Install the pre-bundled Tendriller runtime importmap (`/pkg/tendriller-sdk/lib/importmap.json`)
 * as a CAS-backed `chronolog-pkg/v1` library package on `topic` (`os/<name>`).
 */
export async function installTendrillerSdkPackage(
  session: SandboxSession & { readonly cas: ContentAddressedStore },
  { topic = 'os/commons', domain = 'os', pkgName = 'tendriller-sdk', ...options }: SdkPackageOptions & { topic?: string; domain?: string } = {},
) {
  const pkg = await prepareTendrillerSdkPackage(session.cas, { pkgName, ...options });
  const op = await session.submit({
    domain,
    content: [pkg.ref.slice('cas:sha256-'.length)],
    operationId: `pkg.${pkgName}.${globalThis.crypto.randomUUID()}`,
    attest: true,
    updates: [{ topic, command: 'installPackage', input: { name: pkgName, ref: pkg.ref } }],
  });
  const done = await op.materialized();
  if (done.outcome !== 'accepted') throw new Error(`SANDBOX_PACKAGES_FAILED:${done.rejectionCode ?? 'refused'}`);
  if (typeof session.sync === 'function') await session.sync();
  return { installed: true, topic, pkgName, ...pkg };
}

/**
 * Inspect a JS/TS/JSX/TSX file's AST symbols ephemerally via `/pkg/tendril-build ast`.
 */
export const inspectPageAst = (
  session: Parameters<typeof inspectPageAstOnSandbox>[0],
  opts: Parameters<typeof inspectPageAstOnSandbox>[1],
) => inspectPageAstOnSandbox(session, opts);

/**
 * Build a Tendriller page 100% on-sandbox inside `os/<name>` using `/pkg/tendril-build` (Oxc Wasm)
 * and return a canonical Tendriller publication `{ files, assets, treeRoot, lint, report }`.
 */
export async function buildPageOnSandbox(
  session: SandboxSession & DomainHolder,
  options: SandboxPageBuildOptions & { persistCas?: boolean } = {},
): Promise<SandboxBuildResult> {
  if (session?.cas) {
    try {
      const { putBlobDag, readBlobDag, contentListNodes } = await import('@chronolog/peer-session/kernel');
      registerVfsCasAdapter({ putBlobDag, readBlobDag, contentListNodes });
    } catch {}
  }
  const pageCas = session.cas;
  return runSandboxPageBuild(session, options, {
    prepareEntries: preparePublication,
    readBranchRefs: async (branch, { blobHashes = [], treeRefs = [] } = { blobHashes: [], treeRefs: [] }) => {
      const { ContentAddressedStore: CasStore, MemoryBytesStore, readBlobDag } = await import('@chronolog/peer-session/kernel');
      let cas: ContentAddressedStore | null = session.cas ?? null;
      const exportCas = typeof branch?.exportCas === 'function' ? branch.exportCas.bind(branch) : null;
      const exportInto = async (
        mem: ContentAddressedStore,
        roots: readonly string[],
        exportNodes: NonNullable<SandboxBranch['exportCas']>,
      ): Promise<void> => {
        const CHUNK = 32;
        for (let i = 0; i < roots.length; i += CHUNK) {
          const nodes = await exportNodes(roots.slice(i, i + CHUNK), { maxBytes: 32 * 1024 * 1024, maxNodes: 8192, allowPrivate: true });
          if (Array.isArray(nodes) && nodes.length > 0) await mem.putManyVerified(nodes);
        }
      };
      const initialRoots = [...new Set([...blobHashes, ...treeRefs.map((t) => t.hash)])];
      if (!initialRoots.length) return { blobs: new Map(), files: new Map() };
      if (exportCas) {
        const mem = new CasStore({ store: new MemoryBytesStore() });
        await exportInto(mem, initialRoots, exportCas);
        cas = mem;
      }
      if (!cas) return null;
      const blobs = new Map<string, Uint8Array>();
      const files = new Map<string, Uint8Array>();
      const pendingTreeFiles: { rel: string; hash: string }[] = [];
      for (const { prefix, hash } of treeRefs) {
        for (const { path: rel, ref } of (await readDriveFileList(`cas:sha256-${hash}`, { cas })) ?? []) {
          if (typeof rel === 'string' && typeof ref === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(ref)) {
            pendingTreeFiles.push({ rel: prefix ? `${prefix}/${rel}` : rel, hash: ref.slice('cas:sha256-'.length) });
          }
        }
      }
      if (exportCas && pendingTreeFiles.length > 0) {
        await exportInto(cas, [...new Set(pendingTreeFiles.map((f) => f.hash))], exportCas);
      }
      for (const h of blobHashes) {
        const bytes = await readBlobDag(cas, h, 'any').catch(() => null);
        if (bytes) blobs.set(h, bytes);
      }
      for (const { rel, hash } of pendingTreeFiles) {
        const bytes = await readBlobDag(cas, hash, 'any').catch(() => null);
        if (bytes) files.set(rel, bytes);
      }
      return { blobs, files };
    },
    persistCas: options.persistCas !== false && !isPrivateSession(session) && pageCas && typeof pageCas.put === 'function'
      ? async (pub) => {
          const { putBlobDag } = await import('@chronolog/peer-session/kernel');
          for (const blob of pub.blobs) await putBlobDag(pageCas, blob, 'public');
          await pageCas.put(pub.tree.bytes, pub.tree.links, 'public');
        }
      : null,
  });
}

/** Without owner extensions the caller holds the log session itself. */
const asLogSession = (session: PageBuildSession | null | undefined): LogApplicationSession =>
  session as unknown as LogApplicationSession;

/**
 * The page's public releases by branch, or null when the session cannot tell.
 */
async function readReleases(session: PageBuildSession): Promise<PublicReleasesMap | null> {
  if (typeof session.releases !== 'function') return null;
  try {
    return (await session.releases()) as PublicReleasesMap | null;
  } catch {
    return null;
  }
}

function isPrivateSession(session: DomainHolder | null | undefined): boolean {
  const domains = session?.session?.domains ?? session?.domains ?? session?.genesis?.domains ?? null;
  if (!Array.isArray(domains)) return false;
  return domains.some((d) => {
    const label = (d?.privacy?.content as { readonly group?: unknown } | undefined)?.group ?? d?.label ?? null;
    return typeof label === 'string' && /^[0-9a-f]{64}$/u.test(label);
  });
}

/** One query of the page's source topic, answered as that kind is. */
const querySource = async <K extends keyof SourceQueryAnswers>(
  session: Pick<SandboxSession, 'query'>,
  input: { readonly kind: K; readonly [field: string]: unknown },
): Promise<SourceQueryAnswers[K] | null> => (await session.query('source', input)) as SourceQueryAnswers[K] | null;

async function resolveSourceCommitMeta(
  session: Pick<SandboxSession, 'query'> | null | undefined,
  ref: string | null = null,
): Promise<{ sourceCommit: string | null; sourceTreeHash: string | null }> {
  try {
    if (!session) return { sourceCommit: null, sourceTreeHash: null };
    const summary = await querySource(session, { kind: 'summary' });
    if (!summary || typeof summary !== 'object') return { sourceCommit: null, sourceTreeHash: null };
    let sha: string | null = null;
    if (typeof ref === 'string' && ref.trim()) {
      const resolved = await querySource(session, { kind: 'resolve', ref: ref.startsWith('refs/') ? ref : `refs/heads/${ref}`, peel: true });
      sha = typeof resolved?.sha === 'string' ? resolved.sha : null;
    } else if (typeof summary.head === 'string') {
      sha = summary.head;
    }
    if (!sha) return { sourceCommit: null, sourceTreeHash: null };
    const commits = await querySource(session, { kind: 'commits', shas: [sha] });
    const head = commits?.commits?.[0] ?? null;
    return {
      sourceCommit: sha,
      sourceTreeHash: typeof head?.treeHash === 'string' ? head.treeHash : null,
    };
  } catch {
    return { sourceCommit: null, sourceTreeHash: null };
  }
}

/**
 * Publish an on-sandbox build result (`buildPageOnSandbox`) to a Tendriller page branch (`main`
 * or `preview` -> `P~preview/`) directly from a browser tab, Web Worker, or Node client.
 * On private pages (`encrypted !== false`), automatically seals and publishes a two-layer
 * encrypted release (static public boot shell + group-encrypted app release).
 */
export async function publishSandboxBuild({
  request,
  session,
  built,
  branch = 'main',
  group = 'default',
  encrypted = undefined,
  configuration = {},
  params = {},
  pageName = '',
  publication = {},
  skipPublicShell = false,
  sourceCommit = null,
  sourceTreeHash = null,
  lockfile = null,
  testReceipt = null,
  compilerRef = null,
  verification,
}: PublishSandboxBuildOptions): Promise<PublishedEncryptedBuild | PublishedPublicBuild> {
  if (!built?.ok || !built.treeRoot || !Array.isArray(built.files) || !Array.isArray(built.assets)) {
    throw Object.assign(new Error('publishSandboxBuild requires a successful buildPageOnSandbox result.'), { code: 'invalid_sandbox_build' });
  }
  const sourceMeta = sourceCommit ? { sourceCommit, sourceTreeHash } : await resolveSourceCommitMeta(session, branch === 'main' ? null : branch);
  const builderKeyHex = typeof session?.publicKeyHex === 'string'
    ? session.publicKeyHex
    : (typeof session?.identity?.publicKeyHex === 'string'
      ? session.identity.publicKeyHex
      : (typeof session?.identity?.publicKey === 'string' ? session.identity.publicKey : null));
  const baseAttestation = createBuildAttestation(built, {
    branch,
    sourceCommit: sourceMeta.sourceCommit,
    sourceTreeHash: sourceMeta.sourceTreeHash,
    builderKey: builderKeyHex,
  });
  const slsaProvenance = await createSlsaBuildProvenance({
    sourceCommit: sourceMeta.sourceCommit,
    lockfile,
    compilerRef: compilerRef ?? (built.report as { readonly compilerRef?: string } | undefined)?.compilerRef ?? null,
    sdkImportmap: defaultRuntimeImportmap(),
    testReceipt,
    buildResult: built,
    builderKeyHex,
  }).catch(() => null);
  const buildAttestation = slsaProvenance ? { ...baseAttestation, slsaProvenance } : baseAttestation;
  const meta = (
    encrypted !== false && typeof session?.extensions?.call === 'function'
      ? await session.extensions.call('privatePub.meta', []).catch(() => null)
      : null
  ) as { readonly privateLog?: boolean; readonly paranoid?: boolean; readonly hasPublicShell?: boolean } | null;
  const shouldEncrypt = encrypted === true || (encrypted !== false && (meta?.privateLog === true || isPrivateSession(session)));
  if (shouldEncrypt) {
    if (!session) throw Object.assign(new Error('An encrypted release needs the page session.'), { code: 'publish_session_required' });
    const paranoid = Boolean(meta?.paranoid);
    const packaged = await packageEncryptedSandboxBuild(built, {
      configuration,
      params,
      pageName,
      publication,
      paranoid,
      buildAttestation,
    });
    const existingReleases = await readReleases(session);
    const hasPublicShell = meta?.hasPublicShell ?? Boolean(existingReleases?.main?.files?.['shell.mjs']);
    const publishPublicShell = !skipPublicShell && typeof request === 'function' && (branch === 'main' || !hasPublicShell);
    let publicRelease: PublishedPageRelease | null = null;
    if (publishPublicShell) {
      const pub = await preparePublication([...packaged.publicFiles].map(([path, bytes]) => ({ path, bytes })));
      publicRelease = await publishPageRelease({
        request,
        session,
        files: pub.files,
        assets: pub.assets,
        treeRoot: pub.treeRoot,
        entry: 'index.html',
        branch: 'main',
      });
    }
    const privateRelease = (typeof session?.extensions?.call === 'function'
      ? await session.extensions.call('privatePub.publish', [{
          files: packaged.encryptedFiles,
          entry: packaged.entry,
          css: packaged.css,
          params: packaged.encryptedParams,
          buildAttestation,
          group,
          branch,
        }])
      : await (await import('./private-publication.ts')).publishPrivateRelease(asLogSession(session), {
          files: packaged.encryptedFiles,
          entry: packaged.entry,
          css: packaged.css,
          params: packaged.encryptedParams,
          buildAttestation,
          group,
          branch,
        })) as PublishedPrivateRelease;
    return {
      encrypted: true,
      branch,
      group,
      treeRoot: privateRelease.treeRoot,
      revision: privateRelease.revision,
      buildAttestation,
      publicShellUpdated: publishPublicShell,
      ...(publicRelease ? { publicRelease } : {}),
      privateRelease,
    };
  }
  if (typeof request !== 'function') {
    throw Object.assign(new Error('A public release needs the page host request.'), { code: 'publish_request_required' });
  }
  if (verification !== undefined) {
    const { publishVerifiedBuild } = await import('./page-compute.ts');
    return publishVerifiedBuild({
      request,
      session: asLogSession(session),
      branch,
      verification,
      built: built as VerifiedBuild, // Checked above
    });
  }
  // Attach `tendriller-build.json` attestation alongside public sandbox releases when absent.
  let pubFiles = built.files;
  let pubAssets = built.assets;
  let pubTreeRoot = built.treeRoot;
  if (!built.files.some((f) => f.path === 'tendriller-build.json') && Array.isArray(built.entries)) {
    const withAttestation = await preparePublication([
      ...built.entries,
      { path: 'tendriller-build.json', bytes: encoder.encode(JSON.stringify({ format: 'tendriller/bundle-receipt/v1', buildAttestation }, null, 2) + '\n') },
    ]);
    pubFiles = withAttestation.files;
    pubAssets = withAttestation.assets;
    pubTreeRoot = withAttestation.treeRoot;
  }
  const published = await publishPageRelease({
    request,
    session,
    files: pubFiles,
    assets: pubAssets,
    treeRoot: pubTreeRoot,
    entry: built.html ?? 'index.html',
    branch,
  });
  return { ...published, buildAttestation };
}

/**
 * Independently verify a published page release (public OR encrypted private) by reading its
 * `buildAttestation` (`sourceCommit` + attested output file SHA-256s / `treeRoot`), re-running
 * `buildPageOnSandbox` on a clean ephemeral `preview: true` branch from that exact `sourceCommit`,
 * and asserting bit-identical compiled output parity.
 */
export async function verifyReleaseBuild(
  session: PageBuildSession,
  {
    branch = 'main',
    group = 'default',
    topic = undefined,
    domain = null,
    ref = null,
  }: {
    readonly branch?: string;
    readonly group?: string;
    readonly topic?: string;
    readonly domain?: string | null;
    readonly ref?: string | null;
  } = {},
) {
  const { readPrivateReleases } = await import('./private-publication.ts');
  const isPrivate = isPrivateSession(session);
  let attestation: VerifiedBuildAttestation | null = null;
  let releaseTreeRoot: string | null = null;
  let releaseFileHashes: Record<string, string> | null = null;

  if (isPrivate) {
    const listed = (typeof session?.extensions?.call === 'function'
      ? await session.extensions.call('privatePub.list', []).catch(() => null)
      : { publicationsByGroup: readPrivateReleases(asLogSession(session)) }) as
      | { readonly publicationsByGroup?: Readonly<Record<string, PrivateReleasesState>> | null }
      | null;
    const record = listed?.publicationsByGroup?.[group]?.branches?.[branch]?.current ?? null;
    if (!record) {
      throw Object.assign(new Error(`No encrypted release found on branch "${branch}" (group "${group}").`), { code: 'release_not_found' });
    }
    releaseTreeRoot = record.treeRoot;
    attestation = (record.buildAttestation as VerifiedBuildAttestation | undefined) ?? null;
    releaseFileHashes = Object.fromEntries((record.files ?? []).map((f) => [f.path, f.hash]));
  } else {
    const releases = await readReleases(session);
    const record = releases?.[branch] ?? null;
    if (!record) {
      throw Object.assign(new Error(`No public release found on branch "${branch}".`), { code: 'release_not_found' });
    }
    releaseTreeRoot = record.treeRoot ?? null;
    releaseFileHashes = Object.fromEntries(
      Object.entries(record.files ?? {}).flatMap(([p, meta]) => (typeof meta?.hash === 'string' ? [[p, meta.hash]] : [])),
    );
    const buildJsonMeta = record.files?.['tendriller-build.json'];
    if (buildJsonMeta?.hash && session.cas) {
      try {
        const { readBlobDag } = await import('@chronolog/peer-session/kernel');
        const bytes = await readBlobDag(session.cas, buildJsonMeta.hash, 'any').catch(() => null);
        if (bytes) {
          const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { readonly buildAttestation?: VerifiedBuildAttestation } | null;
          attestation = parsed?.buildAttestation ?? null;
        }
      } catch {}
    }
  }

  const targetRef = ref ?? attestation?.sourceCommit ?? branch;
  const sourceFiles = await readSourceFilesForBuild(session, targetRef);
  const rebuilt = await buildPageOnSandbox(session, {
    ...(topic !== undefined ? { topic } : {}),
    ...(domain !== null ? { domain } : {}),
    ...(sourceFiles ? { sourceFiles } : { pageDir: '/src' }),
    preview: true,
    minify: true,
    lint: true,
  });
  if (!rebuilt?.ok) {
    return {
      ok: false,
      verified: false,
      branch,
      group,
      encrypted: isPrivate,
      sourceCommit: attestation?.sourceCommit ?? null,
      error: rebuilt?.stderr || rebuilt?.rejectionCode || 'Rebuild failed',
      attestation,
    };
  }

  const actualFiles = Object.fromEntries((rebuilt.files ?? []).map((f) => [f.path, f.hash]));
  const expectedFiles = attestation?.files ?? releaseFileHashes ?? {};
  const mismatches: { path: string; expectedHash: string; actualHash: string | null }[] = [];
  let filesChecked = 0;
  for (const [path, expectedHash] of Object.entries(expectedFiles)) {
    if (path === 'tendriller-build.json' || path === 'app.html' || path === 'app.mjs') continue;
    filesChecked += 1;
    const actualHash = actualFiles[path] ?? null;
    if (actualHash !== expectedHash) {
      mismatches.push({ path, expectedHash, actualHash });
    }
  }
  const stripTreePrefix = (v: unknown): string => String(v ?? '').replace(/^(?:cas|build|tree):sha256-/u, '');
  const treeMatch = !attestation?.treeRoot || stripTreePrefix(attestation.treeRoot) === stripTreePrefix(rebuilt.treeRoot);
  let slsaCheck = null;
  if (attestation?.slsaProvenance) {
    slsaCheck = await verifySlsaBuildProvenance(attestation.slsaProvenance, {
      reproducedBuild: rebuilt,
      expectedSourceCommit: attestation.sourceCommit ?? null,
    });
  }
  const verified = filesChecked > 0 && mismatches.length === 0 && treeMatch && (slsaCheck ? slsaCheck.ok : true);
  return {
    ok: verified,
    verified,
    branch,
    group,
    encrypted: isPrivate,
    sourceCommit: attestation?.sourceCommit ?? null,
    expectedTreeRoot: attestation?.treeRoot ?? releaseTreeRoot,
    actualTreeRoot: rebuilt.treeRoot,
    filesChecked,
    mismatches,
    ...(slsaCheck ? { slsaVerified: slsaCheck.ok, slsaMismatches: slsaCheck.mismatches } : {}),
    attestation,
  };
}

async function readSourceFilesForBuild(
  session: SandboxSession,
  ref: string | null,
): Promise<Record<string, Uint8Array> | null> {
  try {
    const summary = await querySource(session, { kind: 'summary' });
    if (!summary || !summary.head) return null;
    const targetSha = /^[0-9a-f]{40}$/u.test(String(ref ?? ''))
      ? ref
      : (await querySource(session, { kind: 'resolve', ref: String(ref).startsWith('refs/') ? ref : `refs/heads/${ref}`, peel: true }))?.sha ?? summary.head;
    if (!targetSha) return null;
    const { createSourceRepo } = await import('../contract/source.ts');
    const { files } = await createSourceRepo(session as unknown as SourceSession).readAllFiles(targetSha);
    const out: Record<string, Uint8Array> = Object.fromEntries([...files].map(([path, file]) => [path, file.bytes]));
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

/** The bytes of an upstream's file at `path`, or undefined. */
async function upstreamFile(session: PageBuildSession, path: string): Promise<Uint8Array | undefined> {
  const [{ createSourceRepo }, { readUpstreamFiles }] = await Promise.all([
    import('../contract/source.ts'),
    import('../contract/source-upstreams.ts'),
  ]);
  return readUpstreamFiles(createSourceRepo(session as unknown as SourceSession), { path }).then((file) => file.bytes, () => undefined);
}

/**
 * Autonomous self-evolving page workflow: applies optional `/src` edits (or reads current `/src`),
 * lints `domain.mjs`, builds with Oxc Wasm on an ephemeral `preview: true` branch, optionally
 * publishes a reviewed proposal branch (`proposal-<id>`) with a verifiable `buildAttestation`
 * (encrypted automatically on private pages), and returns the live preview URL.
 */
export async function proposeUiBranch(
  session: PageBuildSession,
  {
    branch = `proposal-${globalThis.crypto.randomUUID().slice(0, 8)}`,
    sourceFiles = null,
    edits = null,
    topic = undefined,
    domain = null,
    group = 'default',
    publish = true,
    request = undefined,
    configuration = {},
    params = {},
    pageName = '',
    pageUrl = null,
    commitSource = false,
    message = 'Propose UI update',
  }: ProposeUiBranchOptions = {},
) {
  const cleanBranch = String(branch ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(cleanBranch) || cleanBranch === 'main') {
    throw Object.assign(new Error('Proposal branch must be a non-main lowercase slug (e.g. proposal-kanban).'), { code: 'proposal_branch_invalid' });
  }
  const baseFiles = sourceFiles && typeof sourceFiles === 'object'
    ? { ...sourceFiles }
    : (await readSourceFilesForBuild(session, 'HEAD')) ?? null;
  const mergedFiles: Record<string, string | Uint8Array> = baseFiles ? { ...baseFiles } : {};
  const dec = new TextDecoder();
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      if (!edit || typeof edit.path !== 'string') continue;
      const cleanPath = edit.path.replace(/^\/?(?:src\/)?/u, '');
      if (typeof edit.content === 'string') {
        mergedFiles[cleanPath] = encoder.encode(edit.content);
      } else if (typeof edit.oldText === 'string' && typeof edit.newText === 'string') {
        // An edit of an upstream's file makes it the page's own
        const curRaw = mergedFiles[cleanPath] ?? (await upstreamFile(session, cleanPath));
        const curText = curRaw instanceof Uint8Array ? dec.decode(curRaw) : typeof curRaw === 'string' ? curRaw : null;
        if (curText === null || !curText.includes(edit.oldText)) {
          throw Object.assign(new Error(`Edit target not found in ${cleanPath}`), { code: 'edit_target_not_found' });
        }
        const nextText = edit.replaceAll ? curText.split(edit.oldText).join(edit.newText) : curText.replace(edit.oldText, edit.newText);
        mergedFiles[cleanPath] = encoder.encode(nextText);
      }
    }
  }
  const hasFiles = Object.keys(mergedFiles).length > 0;
  let sourceCommit: string | null = null;
  if (commitSource && hasFiles && typeof session?.extensions?.call === 'function') {
    try {
      const { createSourceRepo } = await import('../contract/source.ts');
      const committed = await createSourceRepo(session as unknown as SourceSession).commit({
        ref: `refs/heads/${cleanBranch}`,
        message,
        files: mergedFiles,
      });
      sourceCommit = committed?.commitSha ?? null;
    } catch {}
  }

  const built = await buildPageOnSandbox(session, {
    ...(topic !== undefined ? { topic } : {}),
    ...(domain !== null ? { domain } : {}),
    ...(hasFiles ? { sourceFiles: mergedFiles, pageDir: '/mnt/src' } : { pageDir: 'auto' }),
    outDir: '/mnt/dist',
    preview: true,
    minify: true,
    lint: true,
  });
  if (!built?.ok) {
    return {
      ok: false,
      branch: cleanBranch,
      stage: built?.stage ?? 'build',
      lint: built?.lint ?? null,
      stderr: built?.stderr ?? null,
      rejectionCode: built?.rejectionCode ?? null,
    };
  }

  let published: PublishedEncryptedBuild | PublishedPublicBuild | null = null;
  if (publish !== false) {
    published = await publishSandboxBuild({
      request,
      session,
      built,
      branch: cleanBranch,
      group,
      configuration,
      params,
      pageName,
      sourceCommit,
    });
  }
  const encrypted = Boolean(published?.encrypted ?? isPrivateSession(session));
  const baseHref = typeof pageUrl === 'string' && pageUrl ? pageUrl.replace(/\/?$/u, '/') : null;
  const previewUrl = baseHref
    ? (encrypted ? `${baseHref}#~${cleanBranch}` : `${baseHref}~${cleanBranch}/`)
    : (encrypted ? `#~${cleanBranch}` : `~${cleanBranch}/`);

  return {
    ok: true,
    branch: cleanBranch,
    encrypted,
    treeRoot: published?.treeRoot ?? built.treeRoot,
    sourceCommit: sourceCommit ?? published?.buildAttestation?.sourceCommit ?? null,
    previewUrl,
    lint: built.lint ?? null,
    buildAttestation: published?.buildAttestation ?? null,
    ...(published ? { published } : {}),
  };
}

/**
 * Inspect or publish a staged Chronolog OS preview (`chronolog preview` / `buildPageOnSandbox`).
 * Only a second request that pins a reviewed `treeRoot` uploads or signs. Supports BOTH public
 * pages and private encrypted pages (delegating private publishes to `publishSandboxBuild`).
 */
export async function handleOsPreview(
  session: PageBuildSession & Required<Pick<PageBuildSession, 'extensions'>>,
  {
    osName = 'dev',
    branch = 'preview',
    treeRoot,
    request,
    signal,
    group = 'default',
    allowDefaultBranch = false,
    configuration = {},
    params = {},
    pageName = '',
    publication = {},
    skipPublicShell = false,
  }: HandleOsPreviewOptions = {},
): Promise<OsPreviewSummary> {
  const fail = (code: string): never => {
    throw Object.assign(Error(code), { code });
  };
  async function authorize(): Promise<{ privateLog: boolean }> {
    signal?.throwIfAborted();
    const [source, routes] = (await Promise.all([
      session.extensions.call('source.meta', []),
      session.extensions.call('branches.list', []),
    ])) as [Partial<SourceState> | null, Partial<SourceReleases> | null];
    if (!source || source.log !== true || (source.privateLog !== false && source.privateLog !== true)) {
      fail('private_source');
      throw new Error('private_source');
    }
    if (!allowDefaultBranch && (!routes?.defaultBranch || branch === 'main' || branch === routes.defaultBranch)) {
      fail('preview_branch_required');
    }
    return { privateLog: source.privateLog === true };
  }
  const { privateLog } = await authorize();
  const [{ readPreviewTree }, { assertPublicSourceSafe }] = await Promise.all([
    import('@chronolog/wasm-os/preview'),
    import('../contract/source.ts'),
  ]);
  const staged = await readPreviewTree(session as unknown as Parameters<typeof readPreviewTree>[0], { osName, branch });
  const paths = Object.keys(staged.files);
  if (!privateLog) assertPublicSourceSafe(paths);
  if (paths.some((path) => /^(?:_tendril|_publications)(?:\/|$)|^~/u.test(path))) fail('preview_path_invalid');
  const entries = paths.flatMap((path) => {
    const bytes = staged.files[path];
    return bytes ? [{ path, bytes }] : [];
  });
  const release = await preparePublication(entries);
  if (release.treeRoot !== staged.treeRoot || (treeRoot !== undefined && treeRoot !== release.treeRoot)) fail('preview_tree_mismatch');
  const summary = { branch, osName, treeRoot: release.treeRoot, files: release.files, encrypted: privateLog };
  if (treeRoot === undefined) return { ...summary, published: false };
  if (!privateLog && (typeof session.publishRelease !== 'function' || typeof request !== 'function')) fail('preview_owner_required');
  const rechecked = await authorize();
  if (rechecked.privateLog !== privateLog) fail('private_source');
  if (privateLog) {
    const built = { ok: true, treeRoot: release.treeRoot, files: release.files, assets: release.assets, entries, html: 'index.html' };
    const published = (await publishSandboxBuild({
      request,
      session,
      built,
      branch,
      group,
      encrypted: true,
      configuration,
      params,
      pageName,
      publication,
      skipPublicShell,
    })) as PublishedEncryptedBuild;
    return { ...summary, revision: published.revision, privateRelease: published.privateRelease, published: true };
  }
  const { releaseFileRecord, uploadReleaseAssets } = await import('./publication.ts');
  // `request` and `publishRelease` were checked above for a public page.
  const owner = session as Required<Pick<PageBuildSession, 'publishRelease'>>;
  const uploaded = await uploadReleaseAssets(request as PageHostRequest, release.files, release.assets);
  const finalCheck = await authorize();
  if (finalCheck.privateLog !== false) fail('private_source');
  await owner.publishRelease({ branch, treeRoot, entry: 'index.html', files: releaseFileRecord(release.files) });
  return { ...summary, uploaded, published: true };
}
