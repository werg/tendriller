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

const encoder = new TextEncoder();

// Prepare content separately so provisioning can install all missing packages in one fact.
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
    const hash = wasmHash ?? (await putBlobDag(cas, wasmBytes, 'public')).hash;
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
  const state = await session.query(topic, null).catch(() => null);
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

async function sriSha256(bytes) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  let binary = '';
  for (let i = 0; i < digest.length; i++) binary += String.fromCharCode(digest[i]);
  return `sha256-${globalThis.btoa(binary)}`;
}

const sdkFailure = (code, message) => Object.assign(new Error(message), { code });
const SDK_FILE = /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/u;

async function sdkIntegrity(files, baseUrl) {
  const values = {};
  for (const [path, bytes] of Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (!SDK_FILE.test(path)) throw sdkFailure('SDK_FILE_INVALID', `Invalid SDK file path ${path}.`);
    values[`${baseUrl}/${path}`] = await sriSha256(bytes);
  }
  return values;
}

function sdkBaseUrl(value) {
  const base = String(value).replace(/\/+$/u, '');
  if (!/^\/(?!\/)[A-Za-z0-9_.\/-]+$/u.test(base) || base.split('/').some(part => part === '..' || part === '.')) {
    throw sdkFailure('SDK_ORIGIN_INVALID', 'The SDK base URL must be a root-relative asset path.');
  }
  return base;
}

function checkSdkIntegrity(imports, given, hashes) {
  if (!imports || typeof imports !== 'object' || Array.isArray(imports) || !Object.keys(imports).length ||
      (given && Object.entries(given).some(([url, sri]) => sri !== hashes[url])) ||
      Object.values(imports).some(url => typeof url !== 'string' || typeof hashes[url] !== 'string')) {
    throw sdkFailure('SDK_INTEGRITY_MISMATCH', 'The SDK import map or integrity values do not match the pinned files.');
  }
}

export async function prepareTendrillerSdkPackage(cas, /** @type {{ pkgName?: string, version?: string, baseUrl?: string, imports?: any, integrity?: any, sdkTreeRoot?: any, extraImports?: any, extraFiles?: any, releaseChannel?: any, releaseKey?: string, fetcher?: typeof fetch, signal?: AbortSignal, store?: any }} */ {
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
  const rawFiles = {};
  const files = Object.fromEntries(Object.entries(extraFiles).map(([path, value]) => [
    path, value instanceof Uint8Array ? value : encoder.encode(String(value)),
  ]));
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

async function prepareTrackedSdkPackage(cas, { releaseChannel, releaseKey, fetcher, signal, store }) {
  const source = normalizeReleaseChannelSource(releaseChannel);
  const { entry } = await readVerifiedReleaseEntry(source, { key: releaseKey, fetcher, signal, store });
  if (entry.revoked || !entry.pkgRef) throw sdkFailure('SDK_RELEASE_UNAVAILABLE', 'The signed release entry has no active SDK package.');
  const host = await connectReleaseChannel(source, { fetcher, signal });
  const { ContentAddressedStore, MemoryBytesStore, parseCasRef, decodePackageNode, decodeTreeNode, readBlobDag, putTreeDag } =
    await import('@chronolog/peer-session/kernel');
  const staged = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const pkgHash = parseCasRef(entry.pkgRef);
  // Accept only hash-verified public nodes reached from the signed package. Keep partial downloads
  // outside the destination's CAS so a rejected SDK never becomes an installed dependency.
  const queue = new Set([pkgHash]);
  const seen = new Set();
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
      accepted.push({ hash: node.hash, bytes: node.encoded, partition: 'public' });
    }
    if (total > 64 * 1024 * 1024) throw sdkFailure('SDK_SIZE_LIMIT', 'The SDK package exceeds the download limit.');
    if (!accepted.length) throw sdkFailure('SDK_CONTENT_MISSING', 'The release log did not provide the pinned SDK content.');
    await staged.putManyVerified(accepted);
    for (const { hash } of accepted) {
      queue.delete(hash);
      seen.add(hash);
      const content = await staged.get(hash, 'public');
      for (const link of content.links) if (!seen.has(link)) queue.add(link);
    }
  }
  const pkg = decodePackageNode((await staged.get(pkgHash, 'public')).bytes);
  const libRoot = pkg.tool?.libRoot;
  if (pkg.name !== '@tendriller/tendriller-sdk' || pkg.runtime !== 'wasi-proc-v3' || !libRoot || (entry.libRoot && entry.libRoot !== libRoot)) {
    throw sdkFailure('SDK_PACKAGE_INVALID', 'The verified release does not name a Tendriller SDK package.');
  }
  const lib = decodeTreeNode((await staged.get(parseCasRef(libRoot), 'public')).bytes);
  const manifestRef = lib.entries['manifest.json'];
  const mapRef = lib.entries['importmap.json'];
  if (!manifestRef || !mapRef || pkg.files['importmap.json'] !== mapRef) {
    throw sdkFailure('SDK_PACKAGE_INVALID', 'The SDK must package both its runtime manifest and import map.');
  }
  const readFile = ref => readBlobDag(staged, parseCasRef(ref), 'public', { maxBytes: 32 * 1024 * 1024 });
  const decode = new TextDecoder('utf-8', { fatal: true });
  const manifest = JSON.parse(decode.decode(await readFile(manifestRef)));
  const importmap = JSON.parse(decode.decode(await readFile(mapRef)));
  if (manifest.format !== 'chronolog-sdk-tree/v1' || importmap.sdkTreeRoot !== manifest.treeRoot ||
      JSON.stringify(importmap.imports) !== JSON.stringify(manifest.importMap)) {
    throw sdkFailure('SDK_PACKAGE_INVALID', 'The SDK import map does not match the packaged manifest.');
  }
  const files = Object.fromEntries(await Promise.all(Object.entries(lib.entries)
    .filter(([path]) => path.startsWith('sdk/'))
    .map(async ([path, ref]) => [path.slice(4), await readFile(ref)])));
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

/** Inspect a JS/TS/JSX/TSX file's AST symbols ephemerally via `/pkg/tendril-build ast`. */
export const inspectPageAst = (session, opts) => inspectPageAstOnSandbox(session, opts);

/**
 * Build a Tendriller page 100% on-sandbox inside `os/<name>` using `/pkg/tendril-build` (Oxc Wasm)
 * and return a canonical Tendriller publication `{ files, assets, treeRoot, lint, report }`.
 */
export async function buildPageOnSandbox(session, options = {}) {
  if (session?.cas) {
    try {
      const { putBlobDag, readBlobDag } = await import('@chronolog/peer-session/kernel');
      registerVfsCasAdapter({ putBlobDag, readBlobDag });
    } catch {}
  }
  return runSandboxPageBuild(session, options, {
    prepareEntries: preparePublication,
    readBranchRefs: async (branch, { blobHashes = [], treeRefs = [] } = {}) => {
      const { ContentAddressedStore, MemoryBytesStore, readBlobDag } = await import('@chronolog/peer-session/kernel');
      let cas = session.cas ?? null;
      const exportInto = async (mem, roots) => {
        const CHUNK = 32;
        for (let i = 0; i < roots.length; i += CHUNK) {
          const nodes = await branch.exportCas(roots.slice(i, i + CHUNK), { maxBytes: 32 * 1024 * 1024, maxNodes: 8192, allowPrivate: true });
          if (Array.isArray(nodes) && nodes.length > 0) await mem.putManyVerified(nodes);
        }
      };
      const initialRoots = [...new Set([...blobHashes, ...treeRefs.map(t => t.hash)])];
      if (!initialRoots.length) return { blobs: new Map(), files: new Map() };
      if (typeof branch?.exportCas === 'function') {
        const mem = new ContentAddressedStore({ store: new MemoryBytesStore() });
        await exportInto(mem, initialRoots);
        cas = mem;
      }
      if (!cas) return null;
      const blobs = new Map();
      const files = new Map();
      const dec = new TextDecoder();
      const pendingTreeFiles = [];
      for (const { prefix, hash } of treeRefs) {
        const listBytes = await readBlobDag(cas, hash, 'any').catch(() => null);
        if (!listBytes) continue;
        const parsed = JSON.parse(dec.decode(listBytes));
        for (const entry of Array.isArray(parsed?.files) ? parsed.files : []) {
          const [rel, ref] = entry;
          if (typeof rel === 'string' && typeof ref === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(ref)) {
            pendingTreeFiles.push({ rel: prefix ? `${prefix}/${rel}` : rel, hash: ref.slice('cas:sha256-'.length) });
          }
        }
      }
      if (typeof branch?.exportCas === 'function' && pendingTreeFiles.length > 0) {
        await exportInto(cas, [...new Set(pendingTreeFiles.map(f => f.hash))]);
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
    persistCas: options.persistCas !== false && !isPrivateSession(session) && session.cas && typeof session.cas.put === 'function'
      ? async pub => {
          const { putBlobDag } = await import('@chronolog/peer-session/kernel');
          for (const blob of pub.blobs) await putBlobDag(session.cas, blob, 'public');
          await session.cas.put(pub.tree.bytes, pub.tree.links, 'public');
        }
      : null,
  });
}

function isPrivateSession(session) {
  const domains = session?.session?.domains ?? session?.domains ?? session?.genesis?.domains ?? null;
  if (!Array.isArray(domains)) return false;
  return domains.some(d => {
    const label = d?.privacy?.content?.group ?? d?.label ?? null;
    return typeof label === 'string' && /^[0-9a-f]{64}$/u.test(label);
  });
}

/**
 * Publish an on-sandbox build result (`buildPageOnSandbox`) to a Tendriller page branch (`main`
 * or `preview` -> `P~preview/`) directly from a browser tab, Web Worker, or Node client.
 * On private pages (`encrypted !== false`), automatically seals and publishes a two-layer
 * encrypted release (static public boot shell + group-encrypted app release).
 */
async function resolveSourceCommitMeta(session, ref = null) {
  try {
    const summary = await session.query('source', { kind: 'summary' });
    if (!summary || typeof summary !== 'object') return { sourceCommit: null, sourceTreeHash: null };
    let sha = null;
    if (typeof ref === 'string' && ref.trim()) {
      const resolved = await session.query('source', { kind: 'resolve', ref: ref.startsWith('refs/') ? ref : `refs/heads/${ref}`, peel: true });
      sha = typeof resolved?.sha === 'string' ? resolved.sha : null;
    } else if (typeof summary.head === 'string') {
      sha = summary.head;
    }
    if (!sha) return { sourceCommit: null, sourceTreeHash: null };
    const commits = await session.query('source', { kind: 'commits', shas: [sha] });
    const head = commits?.commits?.[0] ?? null;
    return {
      sourceCommit: sha,
      sourceTreeHash: typeof head?.treeHash === 'string' ? head.treeHash : null,
    };
  } catch {
    return { sourceCommit: null, sourceTreeHash: null };
  }
}

export async function publishSandboxBuild(/** @type {{ request?: any, session?: any, built?: any, branch?: string, group?: string, configuration?: any, params?: any, pageName?: string, publication?: any, skipPublicShell?: boolean, paranoid?: boolean, sourceCommit?: any, sourceTreeHash?: any, lockfile?: any, testReceipt?: any, compilerRef?: any, verification?: any, encrypted?: boolean }} */ {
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
    compilerRef: compilerRef ?? built.report?.compilerRef ?? null,
    sdkImportmap: defaultRuntimeImportmap(),
    testReceipt,
    buildResult: built,
    builderKeyHex,
  }).catch(() => null);
  const buildAttestation = slsaProvenance ? { ...baseAttestation, slsaProvenance } : baseAttestation;
  const meta = encrypted !== false && typeof session?.extensions?.call === 'function'
    ? await session.extensions.call('privatePub.meta', []).catch(() => null)
    : null;
  const shouldEncrypt = encrypted === true || (encrypted !== false && (meta?.privateLog === true || isPrivateSession(session)));
  if (shouldEncrypt) {
    const paranoid = Boolean(meta?.paranoid);
    const packaged = await packageEncryptedSandboxBuild(built, {
      configuration,
      params,
      pageName,
      publication,
      paranoid,
      buildAttestation,
    });
    const existingReleases = typeof session.releases === 'function' ? await Promise.resolve().then(() => session.releases()).catch(() => null) : null;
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
    const privateRelease = typeof session?.extensions?.call === 'function'
      ? await session.extensions.call('privatePub.publish', [{
          files: packaged.encryptedFiles,
          entry: packaged.entry,
          css: packaged.css,
          params: packaged.encryptedParams,
          buildAttestation,
          group,
          branch,
        }])
      : await (await import('./private-publication.mjs')).publishPrivateRelease(session, {
          files: packaged.encryptedFiles,
          entry: packaged.entry,
          css: packaged.css,
          params: packaged.encryptedParams,
          buildAttestation,
          group,
          branch,
        });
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
  if (verification !== undefined) {
    const { publishVerifiedBuild } = await import('./page-compute.mjs');
    return publishVerifiedBuild({ request, session, built, branch, verification });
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
  let attestation = null;
  let releaseTreeRoot = null;
  let releaseFileHashes = null;

  if (isPrivate) {
    const listed = typeof session?.extensions?.call === 'function'
      ? await session.extensions.call('privatePub.list', []).catch(() => null)
      : { publicationsByGroup: readPrivateReleases(session) };
    const record = listed?.publicationsByGroup?.[group]?.branches?.[branch]?.current ?? null;
    if (!record) {
      throw Object.assign(new Error(`No encrypted release found on branch "${branch}" (group "${group}").`), { code: 'release_not_found' });
    }
    releaseTreeRoot = record.treeRoot;
    attestation = record.buildAttestation ?? null;
    releaseFileHashes = Object.fromEntries((record.files ?? []).map(f => [f.path, f.hash]));
  } else {
    const releases = typeof session.releases === 'function' ? await Promise.resolve().then(() => session.releases()).catch(() => null) : null;
    const record = releases?.[branch] ?? null;
    if (!record) {
      throw Object.assign(new Error(`No public release found on branch "${branch}".`), { code: 'release_not_found' });
    }
    releaseTreeRoot = record.treeRoot ?? null;
    releaseFileHashes = Object.fromEntries(Object.entries(record.files ?? {}).map(([p, meta]) => [p, meta?.hash]).filter(([, h]) => typeof h === 'string'));
    const buildJsonMeta = record.files?.['tendriller-build.json'];
    if (buildJsonMeta?.hash && session.cas) {
      try {
        const { readBlobDag } = await import('@chronolog/peer-session/kernel');
        const bytes = await readBlobDag(session.cas, buildJsonMeta.hash, 'any').catch(() => null);
        if (bytes) {
          const parsed = JSON.parse(new TextDecoder().decode(bytes));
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
  const mismatches = [];
  let filesChecked = 0;
  for (const [path, expectedHash] of Object.entries(expectedFiles)) {
    if (path === 'tendriller-build.json' || path === 'app.html' || path === 'app.mjs') continue;
    filesChecked += 1;
    const actualHash = actualFiles[path] ?? null;
    if (actualHash !== expectedHash) {
      mismatches.push({ path, expectedHash, actualHash });
    }
  }
  const stripTreePrefix = v => String(v ?? '').replace(/^(?:cas|build|tree):sha256-/u, '');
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

async function readSourceFilesForBuild(session, ref) {
  try {
    const summary = await session.query('source', { kind: 'summary' });
    if (!summary || !summary.head) return null;
    const targetSha = /^[0-9a-f]{40}$/u.test(String(ref ?? ''))
      ? ref
      : (await session.query('source', { kind: 'resolve', ref: String(ref).startsWith('refs/') ? ref : `refs/heads/${ref}`, peel: true }))?.sha ?? summary.head;
    if (!targetSha) return null;
    const commitsRes = await session.query('source', { kind: 'commits', shas: [targetSha] });
    const head = commitsRes?.commits?.[0];
    if (!head?.treeRef) return null;
    const dec = new TextDecoder();
    const out = {};
    const walk = async (treeRef, prefix) => {
      const bytes = await session.content.get(treeRef);
      if (!bytes) return;
      const parsed = JSON.parse(dec.decode(bytes));
      for (const item of Array.isArray(parsed?.entries) ? parsed.entries : []) {
        const [name, mode, _sha, childRef] = item;
        const rel = prefix ? `${prefix}/${name}` : name;
        if (mode === '40000' || mode === '040000') {
          await walk(childRef, rel);
        } else if (childRef) {
          const blob = await session.content.get(childRef);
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

async function upstreamFile(session, path) {
  const [{ createSourceRepo }, { readUpstreamFiles }] = await Promise.all([import('../contract/source.mjs'), import('../contract/source-upstreams.mjs')]);
  return readUpstreamFiles(createSourceRepo(session), { path }).then(file => file.bytes, () => undefined);
}

/**
 * Autonomous self-evolving page workflow: applies optional `/src` edits (or reads current `/src`),
 * lints `domain.mjs`, builds with Oxc Wasm on an ephemeral `preview: true` branch, optionally
 * publishes a reviewed proposal branch (`proposal-<id>`) with a verifiable `buildAttestation`
 * (encrypted automatically on private pages), and returns the live preview URL.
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
      const committed = await createSourceRepo(session).commit({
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
 */
export async function handleOsPreview(session, /** @type {{ osName?: string, branch?: string, treeRoot?: any, request?: any, signal?: AbortSignal, group?: string, allowDefaultBranch?: boolean, configuration?: any, params?: any, pageName?: string, publication?: any, skipPublicShell?: boolean }} */ {
  osName = 'dev', branch = 'preview', treeRoot, request, signal, group = 'default', allowDefaultBranch = false,
  configuration = {}, params = {}, pageName = '', publication = {}, skipPublicShell = false,
} = {}) {
  const fail = code => { throw Object.assign(Error(code), { code }); };
  async function authorize() {
    signal?.throwIfAborted();
    const [source, routes] = await Promise.all([
      session.extensions.call('source.meta', []), session.extensions.call('branches.list', []),
    ]);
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
  const staged = await readPreviewTree(session, { osName, branch });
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
    const published = await publishSandboxBuild({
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
    });
    return { ...summary, revision: /** @type {any} */ (published).revision, privateRelease: /** @type {any} */ (published).privateRelease, published: true };
  }
  const { releaseFileRecord, uploadReleaseAssets } = await import('./publication.mjs');
  const uploaded = await uploadReleaseAssets(request, release.files, release.assets);
  const finalCheck = await authorize();
  if (finalCheck.privateLog !== false) fail('private_source');
  await session.publishRelease({ branch, treeRoot, entry: 'index.html', files: releaseFileRecord(release.files) });
  return { ...summary, uploaded, published: true };
}
