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

import { preparePublication, publishPageRelease } from './publication.mjs';
import { connectReleaseChannel, normalizeReleaseChannelSource, readVerifiedReleaseEntry } from './release-channel.mjs';
import {
  createIncrementalHmrSession,
  DEFAULT_SDK_IMPORTMAP_PATH,
  inspectPageAstOnSandbox,
  runSandboxPageBuild,
  SANDBOX_BUILD_PROTOCOL,
} from '../contract/sandbox-tools.mjs';
import { registerVfsCasAdapter } from '../contract/vfs-write-tree.mjs';
import { createSlsaBuildProvenance, SLSA_PROVENANCE_FORMAT, verifySlsaBuildProvenance } from '../contract/build-provenance.mjs';
import { runSandboxTestSuite, TEST_RECEIPT_FORMAT } from '../contract/sandbox-test-runner.mjs';
import { MACHINE_FORK_COMPARE_FORMAT, runSpeculativeMachineForks } from '../contract/machine-fork-compare.mjs';
import { buildProcExecutionTimeline, createProcDebugger, replayProcFromFrame } from '../contract/proc-debugger.mjs';
import {
  BUILD_ATTESTATION_FORMAT,
  STANDARD_SANDBOX_SPEC,
  STANDARD_SANDBOX_TOOLS,
  createBuildAttestation,
  defaultRuntimeImportmap,
  generateEncryptedPublicShell,
  interpolateHtml,
  packageEncryptedSandboxBuild,
} from '../contract/sandbox-package.mjs';

/** @typedef {import('../contract/sandbox-package.mjs').PublicBranding} PublicBranding */

export { auditPageBuild, verifyPageBuild } from './page-compute.mjs';
export {
  BUILD_ATTESTATION_FORMAT,
  MACHINE_FORK_COMPARE_FORMAT,
  SLSA_PROVENANCE_FORMAT,
  TEST_RECEIPT_FORMAT,
  buildProcExecutionTimeline,
  createIncrementalHmrSession,
  createProcDebugger,
  createSlsaBuildProvenance,
  replayProcFromFrame,
  runSandboxTestSuite,
  runSpeculativeMachineForks,
  verifySlsaBuildProvenance,
  DEFAULT_SDK_IMPORTMAP_PATH,
  SANDBOX_BUILD_PROTOCOL,
  STANDARD_SANDBOX_SPEC,
  STANDARD_SANDBOX_TOOLS,
  createBuildAttestation,
  defaultRuntimeImportmap,
  generateEncryptedPublicShell,
  interpolateHtml,
  packageEncryptedSandboxBuild,
};

/** @typedef {import('@chronolog/peer-session/kernel').ContentAddressedStore} ContentAddressedStore */
/** @typedef {import('../contract/sandbox-tools-types.mjs').SandboxSession} SandboxSession */
/** @typedef {import('../contract/sandbox-tools-types.mjs').SandboxBuildResult} SandboxBuildResult */
/** @typedef {import('../contract/sandbox-tools-types.mjs').SandboxPageBuildOptions} SandboxPageBuildOptions */
/** @typedef {import('../contract/sandbox-tools-types.mjs').SandboxSourceFiles} SandboxSourceFiles */
/** @typedef {import('../contract/sandbox-tools-types.mjs').SandboxEdit} SandboxEdit */
/** @typedef {import('../contract/source-types.mjs').SourceQueryAnswers} SourceQueryAnswers */
/** @typedef {import('./publication.mjs').PageHostRequest} PageHostRequest */
/** @typedef {import('./publication.mjs').PublishedPageRelease} PublishedPageRelease */
/** @typedef {import('./private-publication.mjs').PublishedPrivateRelease} PublishedPrivateRelease */
/** One file of a build or a preview: its path, size and content hash. @typedef {{ readonly path: string, readonly size: number, readonly hash: string }} SandboxBuildFile */
/** A log's domains, as a session or its genesis lists them. @typedef {readonly { readonly privacy?: { readonly content?: unknown }, readonly label?: unknown }[]} LabelledDomains */
/** @typedef {{ readonly domains?: LabelledDomains, readonly genesis?: { readonly domains?: LabelledDomains }, readonly session?: { readonly domains?: LabelledDomains } }} DomainHolder */
/**
 * The page session a build publishes through: its log session, or an owner's client of it.
 * @typedef {SandboxSession & DomainHolder & import('./publication.mjs').PublishingSession & {
 *   readonly identity?: { readonly publicKeyHex?: string, readonly publicKey?: string | Uint8Array },
 *   readonly extensions?: { call(name: string, args?: readonly unknown[]): Promise<unknown> },
 *   releases?(): unknown,
 * }} PageBuildSession
 */
/**
 * What a release says it was built from (`createBuildAttestation`), as a verifier reads it.
 * @typedef {{
 *   readonly format?: 'tendriller-build-attestation/v1',
 *   readonly sourceCommit?: string | null,
 *   readonly treeRoot?: string | null,
 *   readonly files?: Readonly<Record<string, string>>,
 *   readonly slsaProvenance?: Parameters<typeof verifySlsaBuildProvenance>[0],
 * }} BuildAttestation
 */
/** @typedef {{ encrypted: true, branch: string, group: string, treeRoot: string, revision: number, buildAttestation: BuildAttestation, publicShellUpdated: boolean, publicRelease?: PublishedPageRelease, privateRelease: PublishedPrivateRelease }} PublishedEncryptedBuild */
/** @typedef {PublishedPageRelease & { buildAttestation?: BuildAttestation, encrypted?: undefined }} PublishedPublicBuild */
/**
 * The tree a branch's preview holds, as `handleOsPreview` reports it (`published` once released).
 * @typedef {{
 *   readonly branch: string,
 *   readonly osName: string,
 *   readonly treeRoot: string,
 *   readonly files: readonly import('./publication.mjs').PublicationFile[],
 *   readonly encrypted: boolean,
 *   readonly published: boolean,
 *   readonly uploaded?: number,
 *   readonly revision?: number,
 *   readonly privateRelease?: PublishedPrivateRelease,
 * }} OsPreviewSummary
 */
/** A signed SDK package's `manifest.json`. @typedef {{ readonly format?: string, readonly treeRoot?: string, readonly baseUrl?: string, readonly importMap?: Record<string, string>, readonly integrity?: Record<string, string> }} SdkManifest */
/** @typedef {ReturnType<typeof normalizeReleaseChannelSource>} NormalizedChannelSource */
/** The runtime import map a page build resolves against. @typedef {{ imports: Record<string, string>, integrity?: Record<string, string>, sdkTreeRoot?: string }} SdkImportmap */
/** @typedef {{ readonly ref: string, readonly libRoot: string, readonly sdkTreeRoot: string | null, readonly manifestRef: string | null, readonly importmap: SdkImportmap }} PreparedSdkPackage */
/** @typedef {{ readonly fetcher?: typeof fetch, readonly signal?: AbortSignal, readonly store?: import('@chronolog/peer-session').BytesStore }} SdkFetchOptions */
/**
 * What the SDK package holds: `extraFiles` with their import map, or the signed package a
 * `releaseChannel` names under `releaseKey`.
 * @typedef {SdkFetchOptions & {
 *   readonly pkgName?: string,
 *   readonly version?: string,
 *   readonly baseUrl?: string,
 *   readonly imports?: Record<string, string> | null,
 *   readonly integrity?: Record<string, string> | null,
 *   readonly sdkTreeRoot?: string | null,
 *   readonly extraImports?: Record<string, string>,
 *   readonly extraFiles?: Readonly<Record<string, string | Uint8Array>>,
 *   readonly releaseChannel?: Parameters<typeof normalizeReleaseChannelSource>[0] | null,
 *   readonly releaseKey?: string,
 * }} SdkPackageOptions
 */
/** The builder's module: its bytes, the hash it is stored under, or its package's ref. @typedef {{ topic?: string, pkgName?: string, version?: string, wasmBytes?: Uint8Array | null, wasmHash?: string | null, ref?: string | null }} SandboxBuilderOptions */

const encoder = new TextEncoder();

/**
 * Prepare content separately so provisioning can install all missing packages in one fact.
 * @param {ContentAddressedStore} cas @param {SandboxBuilderOptions} [options]
 * @returns {Promise<string>}
 */
export async function prepareSandboxBuilder(cas, {
  topic = 'os/commons', pkgName = 'tendril-build', version = '0.1.0', wasmBytes = null, wasmHash = null, ref = null,
} = {}) {
  let pkgRef = ref;
  if (!pkgRef) {
    if (!(typeof wasmHash === 'string' && /^[0-9a-f]{64}$/u.test(wasmHash)) && (!(wasmBytes instanceof Uint8Array) || wasmBytes.byteLength === 0)) {
      throw Object.assign(
        new Error(`Package "${pkgName}" is not installed on ${topic} and no wasmBytes or CAS ref was supplied.`),
        { code: 'sandbox_builder_missing' },
      );
    }
    const { casRef, putBlobDag, putPackageDag } = await import('@chronolog/peer-session/kernel');
    const entryPath = `${pkgName}.wasm`;
    // `wasmHash`: the module is stored already (a host's shared copy, wasm-os-setup.mjs)
    const hash = wasmHash ?? (await putBlobDag(cas, /** @type {Uint8Array} */ (wasmBytes), 'public')).hash;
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
 * @param {SandboxSession & { readonly cas: ContentAddressedStore }} session
 * @param {SandboxBuilderOptions & { domain?: string, force?: boolean }} [options]
 */
export async function installSandboxBuilder(session, {
  topic = 'os/commons',
  domain = 'os',
  pkgName = 'tendril-build',
  version = '0.1.0',
  wasmBytes = null,
  wasmHash = null,
  ref = null,
  force = false,
} = {}) {
  const state = /** @type {{ readonly packages?: Readonly<Record<string, string>> } | null} */ (await session.query(topic, null).catch(() => null));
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

async function sriSha256(/** @type {Uint8Array} */ bytes) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', /** @type {Uint8Array<ArrayBuffer>} */ (bytes)));
  let binary = '';
  for (let i = 0; i < digest.length; i++) binary += String.fromCharCode(digest[i]);
  return `sha256-${globalThis.btoa(binary)}`;
}

const sdkFailure = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(new Error(message), { code });
const SDK_FILE = /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/u;

/** @param {Readonly<Record<string, Uint8Array>>} files @param {string} baseUrl */
async function sdkIntegrity(files, baseUrl) {
  /** @type {Record<string, string>} */
  const values = {};
  for (const [path, bytes] of Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (!SDK_FILE.test(path)) throw sdkFailure('SDK_FILE_INVALID', `Invalid SDK file path ${path}.`);
    values[`${baseUrl}/${path}`] = await sriSha256(bytes);
  }
  return values;
}

/** @param {unknown} value */
function sdkBaseUrl(value) {
  const base = String(value).replace(/\/+$/u, '');
  if (!/^\/(?!\/)[A-Za-z0-9_.\/-]+$/u.test(base) || base.split('/').some(part => part === '..' || part === '.')) {
    throw sdkFailure('SDK_ORIGIN_INVALID', 'The SDK base URL must be a root-relative asset path.');
  }
  return base;
}

/**
 * @param {Readonly<Record<string, unknown>> | null | undefined} imports
 * @param {Readonly<Record<string, unknown>> | null | undefined} given
 * @param {Readonly<Record<string, string>>} hashes
 */
function checkSdkIntegrity(imports, given, hashes) {
  if (!imports || typeof imports !== 'object' || Array.isArray(imports) || !Object.keys(imports).length ||
      (given && Object.entries(given).some(([url, sri]) => sri !== hashes[url])) ||
      Object.values(imports).some(url => typeof url !== 'string' || typeof hashes[url] !== 'string')) {
    throw sdkFailure('SDK_INTEGRITY_MISMATCH', 'The SDK import map or integrity values do not match the pinned files.');
  }
}

/**
 * The Tendriller runtime as a CAS library package.
 * @param {ContentAddressedStore} cas @param {SdkPackageOptions} [options]
 * @returns {Promise<PreparedSdkPackage>}
 */
export async function prepareTendrillerSdkPackage(cas, {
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
} = {}) {
  if (releaseChannel) return prepareTrackedSdkPackage(cas, { releaseChannel, releaseKey, fetcher, signal, store });
  const { putPackageDag, putTreeDag } = await import('@chronolog/peer-session/kernel');
  /** @type {Record<string, Uint8Array>} */
  const rawFiles = {};
  const files = Object.fromEntries(Object.entries(extraFiles).map(([path, value]) => [
    path, value instanceof Uint8Array ? value : encoder.encode(String(value)),
  ]));
  /** @type {SdkImportmap} */
  const map = imports ? { imports } : defaultRuntimeImportmap({ baseUrl, extraImports });
  let verifiedTreeRoot = null;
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
      format: 'chronolog-sdk-tree/v1', treeRoot: verifiedTreeRoot, baseUrl: base, importMap: map.imports, integrity: hashes,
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

/**
 * @param {ContentAddressedStore} cas
 * @param {SdkFetchOptions & { readonly releaseChannel: Parameters<typeof normalizeReleaseChannelSource>[0], readonly releaseKey: string }} options
 * @returns {Promise<PreparedSdkPackage>}
 */
async function prepareTrackedSdkPackage(cas, { releaseChannel, releaseKey, fetcher, signal, store }) {
  const source = normalizeReleaseChannelSource(releaseChannel);
  if (!source) throw sdkFailure('SDK_RELEASE_UNAVAILABLE', 'The SDK release channel names no log.');
  const { entry } = await readVerifiedReleaseEntry(source, { key: releaseKey, fetcher, signal, store });
  if (entry.revoked || !entry.pkgRef) throw sdkFailure('SDK_RELEASE_UNAVAILABLE', 'The signed release entry has no active SDK package.');
  const host = await connectReleaseChannel(source, { fetcher, signal });
  const { ContentAddressedStore, MemoryBytesStore, parseCasRef, decodePackageNode, decodeTreeNode, readBlobDag, putTreeDag } =
    await import('@chronolog/peer-session/kernel');
  const staged = new ContentAddressedStore({ store: new MemoryBytesStore() });
  /** @param {string} hash */
  const stagedNode = async hash => {
    const node = await staged.get(hash, 'public');
    if (!node) throw sdkFailure('SDK_CONTENT_MISSING', 'The release log did not provide the pinned SDK content.');
    return node;
  };
  const pkgHash = parseCasRef(entry.pkgRef);
  // Accept only hash-verified public nodes reached from the signed package. Keep partial downloads
  // outside the destination's CAS so a rejected SDK never becomes an installed dependency.
  const queue = new Set([pkgHash]);
  const seen = /** @type {Set<string>} */ (new Set());
  let total = 0;
  while (queue.size) {
    signal?.throwIfAborted();
    if (queue.size + seen.size > 32768) throw sdkFailure('SDK_SIZE_LIMIT', 'The SDK package contains too many CAS nodes.');
    const hashes = [...queue].slice(0, 64);
    const wanted = new Set(hashes);
    const { nodes } = await host.getContent(source.logId, hashes);
    const accepted = [];
    for (const node of nodes) {
      if (node.partition !== 'public' || !wanted.delete(node.hash)) continue;
      total += node.encoded.length;
      accepted.push({ hash: node.hash, bytes: node.encoded, partition: /** @type {const} */ ('public') });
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
  const readFile = async (/** @type {string} */ ref) => {
    const bytes = await readBlobDag(staged, parseCasRef(ref), 'public', { maxBytes: 32 * 1024 * 1024 });
    if (!bytes) throw sdkFailure('SDK_CONTENT_MISSING', 'The release log did not provide the pinned SDK content.');
    return bytes;
  };
  const decode = new TextDecoder('utf-8', { fatal: true });
  const manifest = /** @type {SdkManifest} */ (JSON.parse(decode.decode(await readFile(manifestRef))));
  const importmap = /** @type {SdkImportmap} */ (JSON.parse(decode.decode(await readFile(mapRef))));
  if (manifest.format !== 'chronolog-sdk-tree/v1' || importmap.sdkTreeRoot !== manifest.treeRoot ||
      JSON.stringify(importmap.imports) !== JSON.stringify(manifest.importMap)) {
    throw sdkFailure('SDK_PACKAGE_INVALID', 'The SDK import map does not match the packaged manifest.');
  }
  const files = Object.fromEntries(await Promise.all(Object.entries(lib.entries)
    .filter(([path]) => path.startsWith('sdk/'))
    .map(async ([path, ref]) => /** @type {const} */ ([path.slice(4), await readFile(ref)]))));
  const hashes = await sdkIntegrity(files, sdkBaseUrl(manifest.baseUrl));
  checkSdkIntegrity(importmap.imports, importmap.integrity, hashes);
  if (!importmap.integrity || Object.keys(importmap.integrity).length !== Object.keys(hashes).length ||
      !manifest.integrity || Object.keys(manifest.integrity).length !== Object.keys(hashes).length) {
    throw sdkFailure('SDK_INTEGRITY_MISMATCH', 'The SDK import map must cover every immutable module.');
  }
  checkSdkIntegrity(manifest.importMap, manifest.integrity, hashes);
  const { ref: sdkTreeRoot } = await putTreeDag(staged, files, 'public');
  if (sdkTreeRoot !== manifest.treeRoot) throw sdkFailure('SDK_TREE_MISMATCH', 'The package files do not match its SDK tree.');
  const nodes = await staged.collectSubgraph([pkgHash, parseCasRef(sdkTreeRoot)], {
    allowedPartition: 'public', maxBytes: 64 * 1024 * 1024, maxNodes: 32768,
  });
  seen.add(parseCasRef(sdkTreeRoot));
  if (nodes.length !== seen.size) throw sdkFailure('SDK_SIZE_LIMIT', 'The verified SDK exceeds the stored closure limit.');
  await cas.putManyVerified(nodes);
  return { ref: entry.pkgRef, libRoot, sdkTreeRoot, manifestRef, importmap };
}

/**
 * Install the pre-bundled Tendriller runtime importmap (`/pkg/tendriller-sdk/lib/importmap.json`)
 * as a CAS-backed `chronolog-pkg/v1` library package on `topic` (`os/<name>`).
 * @param {SandboxSession & { readonly cas: ContentAddressedStore }} session
 * @param {SdkPackageOptions & { topic?: string, domain?: string }} [options]
 */
export async function installTendrillerSdkPackage(session, {
  topic = 'os/commons', domain = 'os', pkgName = 'tendriller-sdk', ...options
} = {}) {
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
 * @param {Parameters<typeof inspectPageAstOnSandbox>[0]} session
 * @param {Parameters<typeof inspectPageAstOnSandbox>[1]} opts
 */
export const inspectPageAst = (session, opts) => inspectPageAstOnSandbox(session, opts);

/**
 * Build a Tendriller page 100% on-sandbox inside `os/<name>` using `/pkg/tendril-build` (Oxc Wasm)
 * and return a canonical Tendriller publication `{ files, assets, treeRoot, lint, report }`.
 * @param {SandboxSession & DomainHolder} session
 * @param {SandboxPageBuildOptions & { persistCas?: boolean }} [options]
 * @returns {Promise<SandboxBuildResult>}
 */
export async function buildPageOnSandbox(session, options = {}) {
  if (session?.cas) {
    try {
      const { putBlobDag, readBlobDag } = await import('@chronolog/peer-session/kernel');
      registerVfsCasAdapter({ putBlobDag, readBlobDag });
    } catch {}
  }
  const pageCas = session.cas;
  return runSandboxPageBuild(session, options, {
    prepareEntries: preparePublication,
    readBranchRefs: async (branch, { blobHashes = [], treeRefs = [] } = { blobHashes: [], treeRefs: [] }) => {
      const { ContentAddressedStore, MemoryBytesStore, readBlobDag } = await import('@chronolog/peer-session/kernel');
      let cas = session.cas ?? null;
      const exportCas = typeof branch?.exportCas === 'function' ? branch.exportCas.bind(branch) : null;
      /** @param {ContentAddressedStore} mem @param {readonly string[]} roots @param {NonNullable<import('../contract/sandbox-tools-types.mjs').SandboxBranch['exportCas']>} exportNodes */
      const exportInto = async (mem, roots, exportNodes) => {
        const CHUNK = 32;
        for (let i = 0; i < roots.length; i += CHUNK) {
          const nodes = await exportNodes(roots.slice(i, i + CHUNK), { maxBytes: 32 * 1024 * 1024, maxNodes: 8192, allowPrivate: true });
          if (Array.isArray(nodes) && nodes.length > 0) await mem.putManyVerified(nodes);
        }
      };
      const initialRoots = [...new Set([...blobHashes, ...treeRefs.map(t => t.hash)])];
      if (!initialRoots.length) return { blobs: new Map(), files: new Map() };
      if (exportCas) {
        const mem = new ContentAddressedStore({ store: new MemoryBytesStore() });
        await exportInto(mem, initialRoots, exportCas);
        cas = mem;
      }
      if (!cas) return null;
      const blobs = /** @type {Map<string, Uint8Array>} */ (new Map());
      const files = /** @type {Map<string, Uint8Array>} */ (new Map());
      const dec = new TextDecoder();
      /** @type {{ rel: string, hash: string }[]} */
      const pendingTreeFiles = [];
      for (const { prefix, hash } of treeRefs) {
        const listBytes = await readBlobDag(cas, hash, 'any').catch(() => null);
        if (!listBytes) continue;
        const parsed = /** @type {{ readonly files?: readonly (readonly unknown[])[] } | null} */ (JSON.parse(dec.decode(listBytes)));
        for (const entry of Array.isArray(parsed?.files) ? parsed.files : []) {
          const [rel, ref] = entry;
          if (typeof rel === 'string' && typeof ref === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(ref)) {
            pendingTreeFiles.push({ rel: prefix ? `${prefix}/${rel}` : rel, hash: ref.slice('cas:sha256-'.length) });
          }
        }
      }
      if (exportCas && pendingTreeFiles.length > 0) {
        await exportInto(cas, [...new Set(pendingTreeFiles.map(f => f.hash))], exportCas);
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
      ? async pub => {
          const { putBlobDag } = await import('@chronolog/peer-session/kernel');
          for (const blob of pub.blobs) await putBlobDag(pageCas, blob, 'public');
          await pageCas.put(pub.tree.bytes, pub.tree.links, 'public');
        }
      : null,
  });
}

/** Without owner extensions the caller holds the log session itself. @param {PageBuildSession | null | undefined} session */
const asLogSession = session => /** @type {import('./log-primitives.mjs').LogApplicationSession} */ (/** @type {unknown} */ (session));

/**
 * The page's public releases by branch, or null when the session cannot tell.
 * @param {PageBuildSession} session
 * @returns {Promise<Readonly<Record<string, { readonly treeRoot?: string, readonly files?: Readonly<Record<string, { readonly hash?: string }>> }>> | null>}
 */
async function readReleases(session) {
  if (typeof session.releases !== 'function') return null;
  try { return /** @type {Awaited<ReturnType<typeof readReleases>>} */ (await session.releases()); } catch { return null; }
}

/** @param {DomainHolder | null | undefined} session */
function isPrivateSession(session) {
  const domains = session?.session?.domains ?? session?.domains ?? session?.genesis?.domains ?? null;
  if (!Array.isArray(domains)) return false;
  return domains.some(d => {
    const label = /** @type {{ readonly group?: unknown } | undefined} */ (d?.privacy?.content)?.group ?? d?.label ?? null;
    return typeof label === 'string' && /^[0-9a-f]{64}$/u.test(label);
  });
}

/**
 * One query of the page's source topic, answered as that kind is.
 * @template {keyof SourceQueryAnswers} K
 * @param {Pick<SandboxSession, 'query'>} session
 * @param {{ readonly kind: K, readonly [field: string]: unknown }} input
 * @returns {Promise<SourceQueryAnswers[K] | null>}
 */
const querySource = async (session, input) => /** @type {SourceQueryAnswers[typeof input.kind] | null} */ (await session.query('source', input));

/** @param {Pick<SandboxSession, 'query'> | null | undefined} session @param {string | null} [ref] */
async function resolveSourceCommitMeta(session, ref = null) {
  try {
    if (!session) return { sourceCommit: null, sourceTreeHash: null };
    const summary = await querySource(session, { kind: 'summary' });
    if (!summary || typeof summary !== 'object') return { sourceCommit: null, sourceTreeHash: null };
    let sha = null;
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
 * @param {{
 *   request?: PageHostRequest,
 *   session?: PageBuildSession | null,
 *   built: Omit<Partial<SandboxBuildResult>, 'entries'> & { readonly entries?: readonly import('./publication.mjs').PublicationEntry[], readonly compilerRef?: string },
 *   branch?: string,
 *   group?: string,
 *   encrypted?: boolean,
 *   configuration?: Record<string, unknown>,
 *   params?: Record<string, unknown>,
 *   pageName?: string,
 *   publication?: Record<string, unknown>,
 *   skipPublicShell?: boolean,
 *   sourceCommit?: string | null,
 *   sourceTreeHash?: string | null,
 *   lockfile?: string | object | null,
 *   testReceipt?: object | null,
 *   compilerRef?: string | null,
 *   verification?: Parameters<typeof import('./page-compute.mjs').publishVerifiedBuild>[0]['verification'],
 * }} options `request` is required for a public release or shell.
 * @returns {Promise<PublishedEncryptedBuild | PublishedPublicBuild>}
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
}) {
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
    compilerRef: compilerRef ?? /** @type {{ readonly compilerRef?: string } | undefined} */ (built.report)?.compilerRef ?? null,
    sdkImportmap: defaultRuntimeImportmap(),
    testReceipt,
    buildResult: built,
    builderKeyHex,
  }).catch(() => null);
  const buildAttestation = slsaProvenance ? { ...baseAttestation, slsaProvenance } : baseAttestation;
  const meta = /** @type {{ readonly privateLog?: boolean, readonly paranoid?: boolean, readonly hasPublicShell?: boolean } | null} */ (
    encrypted !== false && typeof session?.extensions?.call === 'function'
      ? await session.extensions.call('privatePub.meta', []).catch(() => null)
      : null);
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
    let publicRelease = null;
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
    const privateRelease = /** @type {PublishedPrivateRelease} */ (typeof session?.extensions?.call === 'function'
      ? await session.extensions.call('privatePub.publish', [{
          files: packaged.encryptedFiles,
          entry: packaged.entry,
          css: packaged.css,
          params: packaged.encryptedParams,
          buildAttestation,
          group,
          branch,
        }])
      : await (await import('./private-publication.mjs')).publishPrivateRelease(asLogSession(session), {
          files: packaged.encryptedFiles,
          entry: packaged.entry,
          css: packaged.css,
          params: packaged.encryptedParams,
          buildAttestation,
          group,
          branch,
        }));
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
    const { publishVerifiedBuild } = await import('./page-compute.mjs');
    return publishVerifiedBuild({
      request, session: asLogSession(session), branch, verification,
      built: /** @type {import('./page-compute.mjs').VerifiedBuild} */ (built), // Checked above
    });
  }
  // Attach `tendriller-build.json` attestation alongside public sandbox releases when absent.
  let pubFiles = built.files;
  let pubAssets = built.assets;
  let pubTreeRoot = built.treeRoot;
  if (!built.files.some(f => f.path === 'tendriller-build.json') && Array.isArray(built.entries)) {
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
 * @param {PageBuildSession} session
 * @param {{ readonly branch?: string, readonly group?: string, readonly topic?: string, readonly domain?: string | null, readonly ref?: string | null }} [options]
 */
export async function verifyReleaseBuild(session, {
  branch = 'main',
  group = 'default',
  topic = undefined,
  domain = null,
  ref = null,
} = {}) {
  const { readPrivateReleases } = await import('./private-publication.mjs');
  const isPrivate = isPrivateSession(session);
  let /** @type {BuildAttestation | null} */ attestation = null;
  let /** @type {string | null} */ releaseTreeRoot = null;
  let /** @type {Record<string, string> | null} */ releaseFileHashes = null;

  if (isPrivate) {
    const listed = /** @type {{ readonly publicationsByGroup?: Readonly<Record<string, import('./private-publication.mjs').PrivateReleasesState>> | null } | null} */ (
      typeof session?.extensions?.call === 'function'
        ? await session.extensions.call('privatePub.list', []).catch(() => null)
        : { publicationsByGroup: readPrivateReleases(asLogSession(session)) });
    const record = listed?.publicationsByGroup?.[group]?.branches?.[branch]?.current ?? null;
    if (!record) {
      throw Object.assign(new Error(`No encrypted release found on branch "${branch}" (group "${group}").`), { code: 'release_not_found' });
    }
    releaseTreeRoot = record.treeRoot;
    attestation = record.buildAttestation ?? null;
    releaseFileHashes = Object.fromEntries((record.files ?? []).map(f => [f.path, f.hash]));
  } else {
    const releases = await readReleases(session);
    const record = releases?.[branch] ?? null;
    if (!record) {
      throw Object.assign(new Error(`No public release found on branch "${branch}".`), { code: 'release_not_found' });
    }
    releaseTreeRoot = record.treeRoot ?? null;
    releaseFileHashes = Object.fromEntries(Object.entries(record.files ?? {}).flatMap(([p, meta]) => typeof meta?.hash === 'string' ? [[p, meta.hash]] : []));
    const buildJsonMeta = record.files?.['tendriller-build.json'];
    if (buildJsonMeta?.hash && session.cas) {
      try {
        const { readBlobDag } = await import('@chronolog/peer-session/kernel');
        const bytes = await readBlobDag(session.cas, buildJsonMeta.hash, 'any').catch(() => null);
        if (bytes) {
          const parsed = /** @type {{ readonly buildAttestation?: BuildAttestation } | null} */ (JSON.parse(new TextDecoder().decode(bytes)));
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

  const actualFiles = Object.fromEntries((rebuilt.files ?? []).map(f => [f.path, f.hash]));
  const expectedFiles = attestation?.files ?? releaseFileHashes ?? {};
  const mismatches = /** @type {{ path: string, expectedHash: string, actualHash: string | null }[]} */ ([]);
  let filesChecked = 0;
  for (const [path, expectedHash] of Object.entries(expectedFiles)) {
    if (path === 'tendriller-build.json' || path === 'app.html' || path === 'app.mjs') continue;
    filesChecked += 1;
    const actualHash = actualFiles[path] ?? null;
    if (actualHash !== expectedHash) {
      mismatches.push({ path, expectedHash, actualHash });
    }
  }
  const stripTreePrefix = (/** @type {unknown} */ v) => String(v ?? '').replace(/^(?:cas|build|tree):sha256-/u, '');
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

/** @param {SandboxSession} session @param {string | null} ref @returns {Promise<Record<string, Uint8Array> | null>} */
async function readSourceFilesForBuild(session, ref) {
  try {
    const summary = await querySource(session, { kind: 'summary' });
    if (!summary || !summary.head) return null;
    const targetSha = /^[0-9a-f]{40}$/u.test(String(ref ?? ''))
      ? ref
      : (await querySource(session, { kind: 'resolve', ref: String(ref).startsWith('refs/') ? ref : `refs/heads/${ref}`, peel: true }))?.sha ?? summary.head;
    if (!targetSha) return null;
    const commitsRes = await querySource(session, { kind: 'commits', shas: [targetSha] });
    const head = commitsRes?.commits?.[0];
    if (!head?.treeRef) return null;
    const { content } = session;
    if (!content) return null;
    const dec = new TextDecoder();
    /** @type {Record<string, Uint8Array>} */
    const out = {};
    /** @param {import('../contract/source-types.mjs').SourceContentRef} treeRef @param {string} prefix @returns {Promise<void>} */
    const walk = async (treeRef, prefix) => {
      const bytes = await content.get(treeRef);
      if (!bytes) return;
      const parsed = /** @type {{ readonly entries?: readonly (readonly [name: string, mode: string, sha: string, ref: import('../contract/source-types.mjs').SourceContentRef])[] } | null} */ (JSON.parse(dec.decode(bytes)));
      for (const item of Array.isArray(parsed?.entries) ? parsed.entries : []) {
        const [name, mode, _sha, childRef] = item;
        const rel = prefix ? `${prefix}/${name}` : name;
        if (mode === '40000' || mode === '040000') {
          await walk(childRef, rel);
        } else if (childRef) {
          const blob = await content.get(childRef);
          if (blob) out[rel] = blob;
        }
      }
    };
    await walk(head.treeRef, '');
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

/** The bytes of an upstream's file at `path`, or undefined. @param {PageBuildSession} session @param {string} path */
async function upstreamFile(session, path) {
  const [{ createSourceRepo }, { readUpstreamFiles }] = await Promise.all([import('../contract/source.mjs'), import('../contract/source-upstreams.mjs')]);
  return readUpstreamFiles(createSourceRepo(/** @type {import('../contract/source-types.mjs').SourceSession} */ (/** @type {unknown} */ (session))), { path }).then(file => file.bytes, () => undefined);
}

/**
 * Autonomous self-evolving page workflow: applies optional `/src` edits (or reads current `/src`),
 * lints `domain.mjs`, builds with Oxc Wasm on an ephemeral `preview: true` branch, optionally
 * publishes a reviewed proposal branch (`proposal-<id>`) with a verifiable `buildAttestation`
 * (encrypted automatically on private pages), and returns the live preview URL.
 * @param {PageBuildSession} session
 * @param {{
 *   branch?: string,
 *   sourceFiles?: SandboxSourceFiles | null,
 *   edits?: readonly SandboxEdit[] | null,
 *   topic?: string,
 *   domain?: string | null,
 *   group?: string,
 *   publish?: boolean,
 *   request?: PageHostRequest,
 *   configuration?: Record<string, unknown>,
 *   params?: Record<string, unknown>,
 *   pageName?: string,
 *   pageUrl?: string | null,
 *   commitSource?: boolean,
 *   message?: string,
 * }} [options]
 */
export async function proposeUiBranch(session, {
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
} = {}) {
  const cleanBranch = String(branch ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(cleanBranch) || cleanBranch === 'main') {
    throw Object.assign(new Error('Proposal branch must be a non-main lowercase slug (e.g. proposal-kanban).'), { code: 'proposal_branch_invalid' });
  }
  const baseFiles = sourceFiles && typeof sourceFiles === 'object'
    ? { ...sourceFiles }
    : (await readSourceFilesForBuild(session, 'HEAD')) ?? null;
  /** @type {Record<string, string | Uint8Array>} */
  const mergedFiles = baseFiles ? { ...baseFiles } : {};
  const dec = new TextDecoder();
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      if (!edit || typeof edit.path !== 'string') continue;
      const cleanPath = edit.path.replace(/^\/?(?:src\/)?/u, '');
      if (typeof edit.content === 'string') {
        mergedFiles[cleanPath] = encoder.encode(edit.content);
      } else if (typeof edit.oldText === 'string' && typeof edit.newText === 'string') {
        // An edit of an upstream's file makes it the page's own
        const curRaw = mergedFiles[cleanPath] ?? await upstreamFile(session, cleanPath);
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
  let sourceCommit = null;
  if (commitSource && hasFiles && typeof session?.extensions?.call === 'function') {
    try {
      const { createSourceRepo } = await import('../contract/source.mjs');
      const committed = await createSourceRepo(/** @type {import('../contract/source-types.mjs').SourceSession} */ (/** @type {unknown} */ (session))).commit({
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

  let published = null;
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
 * @param {PageBuildSession & Required<Pick<PageBuildSession, 'extensions'>>} session
 * @param {{ osName?: string, branch?: string, treeRoot?: string, request?: PageHostRequest, signal?: AbortSignal, group?: string, allowDefaultBranch?: boolean, configuration?: Record<string, unknown>, params?: Record<string, unknown>, pageName?: string, publication?: Record<string, unknown>, skipPublicShell?: boolean }} [options]
 * @returns {Promise<OsPreviewSummary>}
 */
export async function handleOsPreview(session, {
  osName = 'dev', branch = 'preview', treeRoot, request, signal, group = 'default', allowDefaultBranch = false,
  configuration = {}, params = {}, pageName = '', publication = {}, skipPublicShell = false,
} = {}) {
  /** @type {(code: string) => never} */
  const fail = code => { throw Object.assign(Error(code), { code }); };
  async function authorize() {
    signal?.throwIfAborted();
    const [source, routes] = /** @type {[Partial<import('../contract/source-types.mjs').SourceState> | null, Partial<import('../contract/source-types.mjs').SourceReleases> | null]} */ (await Promise.all([
      session.extensions.call('source.meta', []), session.extensions.call('branches.list', []),
    ]));
    if (source?.log !== true || (source.privateLog !== false && source.privateLog !== true)) fail('private_source');
    if (!allowDefaultBranch && (!routes?.defaultBranch || branch === 'main' || branch === routes.defaultBranch)) {
      fail('preview_branch_required');
    }
    return { privateLog: source.privateLog === true };
  }
  const { privateLog } = await authorize();
  const [{ readPreviewTree }, { assertPublicSourceSafe }] = await Promise.all([
    import('@chronolog/wasm-os/preview'), import('../contract/source.mjs'),
  ]);
  const staged = await readPreviewTree(/** @type {Parameters<typeof readPreviewTree>[0]} */ (/** @type {unknown} */ (session)), { osName, branch });
  const paths = Object.keys(staged.files);
  if (!privateLog) assertPublicSourceSafe(paths);
  if (paths.some(path => /^(?:_tendril|_publications)(?:\/|$)|^~/u.test(path))) fail('preview_path_invalid');
  const entries = paths.map(path => ({ path, bytes: staged.files[path] }));
  const release = await preparePublication(entries);
  if (release.treeRoot !== staged.treeRoot || (treeRoot !== undefined && treeRoot !== release.treeRoot)) fail('preview_tree_mismatch');
  const summary = { branch, osName, treeRoot: release.treeRoot, files: release.files, encrypted: privateLog };
  if (treeRoot === undefined) return { ...summary, published: false };
  if (!privateLog && (typeof session.publishRelease !== 'function' || typeof request !== 'function')) fail('preview_owner_required');
  const rechecked = await authorize();
  if (rechecked.privateLog !== privateLog) fail('private_source');
  if (privateLog) {
    const built = { ok: true, treeRoot: release.treeRoot, files: release.files, assets: release.assets, entries, html: 'index.html' };
    const published = /** @type {PublishedEncryptedBuild} */ (await publishSandboxBuild({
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
    }));
    return { ...summary, revision: published.revision, privateRelease: published.privateRelease, published: true };
  }
  const { releaseFileRecord, uploadReleaseAssets } = await import('./publication.mjs');
  // `request` and `publishRelease` were checked above for a public page.
  const owner = /** @type {Required<Pick<PageBuildSession, 'publishRelease'>>} */ (session);
  const uploaded = await uploadReleaseAssets(/** @type {PageHostRequest} */ (request), release.files, release.assets);
  const finalCheck = await authorize();
  if (finalCheck.privateLog !== false) fail('private_source');
  await owner.publishRelease({ branch, treeRoot, entry: 'index.html', files: releaseFileRecord(release.files) });
  return { ...summary, uploaded, published: true };
}
