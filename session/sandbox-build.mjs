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
  DEFAULT_SDK_IMPORTMAP_PATH,
  inspectPageAstOnSandbox,
  runSandboxPageBuild,
  SANDBOX_BUILD_PROTOCOL,
} from '../contract/sandbox-tools.mjs';

export { auditPageBuild, verifyPageBuild } from './page-compute.mjs';
export { DEFAULT_SDK_IMPORTMAP_PATH, SANDBOX_BUILD_PROTOCOL };

const encoder = new TextEncoder();

/**
 * Default shared runtime importmap pointing bare Tendriller/Chronolog specifiers at Tendriller's
 * pre-bundled `/_tendril/sdk/*` runtime chunks so page builds only compile user code (~1–50 KB).
 */
export function defaultRuntimeImportmap({ baseUrl = '/_tendril/sdk', extraImports = {}, integrity = null, sdkTreeRoot = null } = {}) {
  const b = String(baseUrl).replace(/\/+$/u, '');
  const map = {
    imports: {
      '@tendriller/core': `${b}/core.mjs`,
      '@tendriller/core/browser-owner': `${b}/core-browser-owner.mjs`,
      '@tendriller/core/browser-forks': `${b}/core-browser-forks.mjs`,
      '@tendriller/core/log-admission': `${b}/core-log-admission.mjs`,
      '@tendriller/core/source': `${b}/core-source.mjs`,
      '@tendriller/core/worker-owner': `${b}/core-worker-owner.mjs`,
      '@tendriller/core/tool-discovery': `${b}/core-tool-discovery.mjs`,
      '@tendriller/core/sandbox-build': `${b}/core-sandbox-build.mjs`,
      '@tendriller/core/os-bridge': `${b}/core-os-bridge.mjs`,
      '@tendriller/core/view-protocol': `${b}/core-view-protocol.mjs`,
      '@tendriller/core/publication': `${b}/core-publication.mjs`,
      '@tendriller/core/release-url': `${b}/core-release-url.mjs`,
      '@tendriller/kit': `${b}/kit.mjs`,
      '@tendriller/kit/connection': `${b}/kit-connection.mjs`,
      '@tendriller/kit/helpers/page-worker': `${b}/kit-page-worker.mjs`,
      '@tendriller/kit/helpers/view-renderer': `${b}/kit-view-renderer.mjs`,
      '@tendriller/kit/helpers/gui-reconcile': `${b}/kit-gui-reconcile.mjs`,
      '@tendriller/kit/helpers/gui-runtime': `${b}/kit-gui-runtime.mjs`,
      '@tendriller/kit/helpers/xterm-terminal': `${b}/kit-xterm-terminal.mjs`,
      '@tendriller/kit/helpers/code-editor': `${b}/kit-code-editor.mjs`,
      '@tendriller/kit/helpers/local-llm-server': `${b}/kit-local-llm-server.mjs`,
      '@tendriller/kit/helpers/local-sandbox': `${b}/kit-local-sandbox.mjs`,
      '@tendriller/kit/helpers/pkg-registry': `${b}/kit-pkg-registry.mjs`,
      '@tendriller/kit/helpers/wasm-builder': `${b}/kit-wasm-builder.mjs`,
      '@tendriller/kit/helpers/build-plan': `${b}/kit-build-plan.mjs`,
      '@tendriller/kit/helpers/builds-session': `${b}/kit-builds-session.mjs`,
      '@tendriller/kit/helpers/provisional-proc': `${b}/kit-provisional-proc.mjs`,
      '@tendriller/kit/helpers/process-scheduler': `${b}/kit-process-scheduler.mjs`,
      '@tendriller/kit/helpers/canvas-view': `${b}/kit-canvas-view.mjs`,
      '@tendriller/kit/helpers/vfs-bridge': `${b}/kit-vfs-bridge.mjs`,
      '@tendriller/kit/helpers/room-agents': `${b}/kit-room-agents.mjs`,
      '@tendriller/kit/helpers/agent-connect': `${b}/kit-agent-connect.mjs`,
      '@tendriller/kit/helpers/agent-pipe': `${b}/kit-agent-pipe.mjs`,
      '@tendriller/kit/helpers/boot-fetch': `${b}/kit-boot-fetch.mjs`,
      '@tendriller/kit/helpers/browser-profile': `${b}/kit-browser-profile.mjs`,
      '@tendriller/kit/helpers/deep-link': `${b}/kit-deep-link.mjs`,
      '@tendriller/kit/helpers/demand': `${b}/kit-demand.mjs`,
      '@tendriller/kit/helpers/derived-binding': `${b}/kit-derived-binding.mjs`,
      '@tendriller/kit/helpers/derived-command': `${b}/kit-derived-command.mjs`,
      '@tendriller/kit/helpers/http-egress': `${b}/kit-http-egress.mjs`,
      '@tendriller/kit/helpers/lazy-media': `${b}/kit-lazy-media.mjs`,
      '@tendriller/kit/helpers/live-presence': `${b}/kit-live-presence.mjs`,
      '@tendriller/kit/helpers/network-status': `${b}/kit-network-status.mjs`,
      '@tendriller/kit/helpers/os-settlement': `${b}/kit-os-settlement.mjs`,
      '@tendriller/kit/helpers/page-element': `${b}/kit-page-element.mjs`,
      '@tendriller/kit/helpers/pinned-interface': `${b}/kit-pinned-interface.mjs`,
      '@tendriller/kit/helpers/presence': `${b}/kit-presence.mjs`,
      '@tendriller/kit/helpers/previews': `${b}/kit-previews.mjs`,
      '@tendriller/kit/helpers/markdown': `${b}/kit-markdown.mjs`,
      '@tendriller/kit/helpers/member-names': `${b}/kit-member-names.mjs`,
      '@tendriller/kit/helpers/name-line': `${b}/kit-name-line.mjs`,
      '@tendriller/kit/helpers/page-storage': `${b}/kit-page-storage.mjs`,
      '@tendriller/kit/helpers/persisted-view': `${b}/kit-persisted-view.mjs`,
      '@tendriller/kit/helpers/simulation-runtime': `${b}/kit-simulation-runtime.mjs`,
      '@tendriller/kit/helpers/step-link': `${b}/kit-step-link.mjs`,
      '@tendriller/kit/helpers/submission-state': `${b}/kit-submission-state.mjs`,
      '@tendriller/kit/helpers/trust': `${b}/kit-trust.mjs`,
      '@tendriller/kit/helpers/virtual-http-effects': `${b}/kit-virtual-http-effects.mjs`,
      '@tendriller/kit/helpers/window-group': `${b}/kit-window-group.mjs`,
      '@tendriller/kit/helpers/interaction': `${b}/kit-interaction.mjs`,
      '@tendriller/kit/helpers/operation': `${b}/kit-operation.mjs`,
      '@tendriller/kit/helpers/operation-view': `${b}/kit-operation-view.mjs`,
      '@tendriller/kit/helpers/devices-view': `${b}/kit-devices-view.mjs`,
      '@tendriller/kit/helpers/forks-view': `${b}/kit-forks-view.mjs`,
      '@tendriller/kit/helpers/diagnostics-panel': `${b}/kit-diagnostics-panel.mjs`,
      '@tendriller/kit/helpers/router': `${b}/kit-router.mjs`,
      '@tendriller/kit/helpers/branch-view': `${b}/kit-branch-view.mjs`,
      '@tendriller/kit/helpers/inline-copy': `${b}/kit-inline-copy.mjs`,
      '@tendriller/kit/helpers/activity-progress': `${b}/kit-activity-progress.mjs`,
      '@tendriller/kit/helpers/release-url': `${b}/kit-release-url.mjs`,
      '@tendriller/kit/helpers/source-preview': `${b}/kit-source-preview.mjs`,
      '@tendriller/kit/helpers/direct-p2p': `${b}/kit-direct-p2p.mjs`,
      '@tendriller/kit/starter-bar': `${b}/kit-starter-bar.mjs`,
      '@tendriller/kit/ui/foundation': `${b}/kit-ui-foundation.mjs`,
      '@tendriller/kit/ui/design': `${b}/kit-ui-design.mjs`,
      '@tendriller/kit/ui/charts': `${b}/kit-ui-charts.mjs`,
      '@chronolog/peer-session': `${b}/chronolog-browser.mjs`,
      '@chronolog/peer-session/browser': `${b}/chronolog-browser.mjs`,
      '@chronolog/peer-session/kernel': `${b}/chronolog-kernel.mjs`,
      '@chronolog/peer-session/sequence-verifier.wasm': `${b}/chronolog-sequence-verifier.mjs`,
      '@chronolog/wasm-os/browser': `${b}/wasm-os-browser.mjs`,
      '@chronolog/wasm-os/build-claims': `${b}/wasm-os-build-claims.mjs`,
      '@chronolog/wasm-os/effect-jobs': `${b}/wasm-os-effect-jobs.mjs`,
      '@chronolog/wasm-os/fork': `${b}/wasm-os-fork.mjs`,
      '@chronolog/wasm-os/friendly-errors': `${b}/wasm-os-friendly-errors.mjs`,
      '@chronolog/wasm-os/http': `${b}/wasm-os-http.mjs`,
      '@chronolog/wasm-os/jobs': `${b}/wasm-os-jobs.mjs`,
      '@chronolog/wasm-os/notebook-kernel': `${b}/wasm-os-notebook-kernel.mjs`,
      '@chronolog/wasm-os/notebook-outputs': `${b}/wasm-os-notebook-outputs.mjs`,
      '@chronolog/wasm-os/proc-coprocessor': `${b}/wasm-os-proc-coprocessor.mjs`,
      '@chronolog/wasm-os/proc-interactions': `${b}/wasm-os-proc-interactions.mjs`,
      '@chronolog/wasm-os/proc-templates': `${b}/wasm-os-proc-templates.mjs`,
      '@chronolog/wasm-os/provenance': `${b}/wasm-os-provenance.mjs`,
      '@chronolog/wasm-os/timeline': `${b}/wasm-os-timeline.mjs`,
      '@chronolog/wasm-os/zk-verifier': `${b}/wasm-os-zk-verifier.mjs`,
      ...extraImports,
    },
  };
  if (integrity && typeof integrity === 'object' && Object.keys(integrity).length > 0) {
    map.integrity = { ...integrity };
  }
  if (typeof sdkTreeRoot === 'string' && sdkTreeRoot.startsWith('cas:sha256-')) {
    map.sdkTreeRoot = sdkTreeRoot;
  }
  return map;
}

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
  return runSandboxPageBuild(session, options, {
    prepareEntries: preparePublication,
    readBranchRefs: async (branch, { blobHashes = [], treeRefs = [] } = {}) => {
      const { ContentAddressedStore, MemoryBytesStore, readBlobDag } = await import('@chronolog/peer-session/kernel');
      let cas = session.cas ?? null;
      const exportInto = async (mem, roots) => {
        const CHUNK = 32;
        for (let i = 0; i < roots.length; i += CHUNK) {
          const nodes = await branch.exportCas(roots.slice(i, i + CHUNK), { maxBytes: 32 * 1024 * 1024, maxNodes: 8192 });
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
        const listBytes = await readBlobDag(cas, hash, 'public').catch(() => null);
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
        const bytes = await readBlobDag(cas, h, 'public').catch(() => null);
        if (bytes) blobs.set(h, bytes);
      }
      for (const { rel, hash } of pendingTreeFiles) {
        const bytes = await readBlobDag(cas, hash, 'public').catch(() => null);
        if (bytes) files.set(rel, bytes);
      }
      return { blobs, files };
    },
    persistCas: session.cas && typeof session.cas.put === 'function'
      ? async pub => {
          const { putBlobDag } = await import('@chronolog/peer-session/kernel');
          for (const blob of pub.blobs) await putBlobDag(session.cas, blob, 'public');
          await session.cas.put(pub.tree.bytes, pub.tree.links, 'public');
        }
      : null,
  });
}

/**
 * Publish an on-sandbox build result (`buildPageOnSandbox`) to a Tendriller page branch (`main`
 * or `preview` -> `P~preview/`) directly from a browser tab, Web Worker, or Node client.
 */
export async function publishSandboxBuild({ request, session, built, branch = 'main', verification }) {
  if (!built?.ok || !built.treeRoot || !Array.isArray(built.files) || !Array.isArray(built.assets)) {
    throw Object.assign(new Error('publishSandboxBuild requires a successful buildPageOnSandbox result.'), { code: 'invalid_sandbox_build' });
  }
  if (verification !== undefined) {
    const { publishVerifiedBuild } = await import('./page-compute.mjs');
    return publishVerifiedBuild({ request, session, built, branch, verification });
  }
  return publishPageRelease({
    request,
    session,
    files: built.files,
    assets: built.assets,
    treeRoot: built.treeRoot,
    entry: built.html ?? 'index.html',
    branch,
  });
}

/**
 * Inspect a staged chronolog preview. Only a second request that pins a reviewed
 * output tree may upload or sign. Always use the host session's branch policy.
 */
export async function handleOsPreview(session, {
  osName = 'dev', branch = 'preview', treeRoot, request, signal,
} = {}) {
  const fail = code => { throw Object.assign(Error(code), { code }); };
  async function authorize() {
    signal?.throwIfAborted();
    const [source, routes] = await Promise.all([
      session.extensions.call('source.meta', []), session.extensions.call('branches.list', []),
    ]);
    if (source?.log !== true || source.privateLog !== false) fail('private_source');
    if (!routes?.defaultBranch || branch === 'main' || branch === routes.defaultBranch) fail('preview_branch_required');
  }
  await authorize();
  const [{ readPreviewTree }, { releaseFileRecord, uploadReleaseAssets }, { assertPublicSourceSafe }] = await Promise.all([
    import('@chronolog/wasm-os/preview'), import('./publication.mjs'), import('../contract/source.mjs'),
  ]);
  const staged = await readPreviewTree(session, { osName, branch });
  const paths = Object.keys(staged.files);
  assertPublicSourceSafe(paths);
  if (paths.some(path => /^(?:_tendril|_publications)(?:\/|$)|^~/u.test(path))) fail('preview_path_invalid');
  const release = await preparePublication(paths.map(path => ({ path, bytes: staged.files[path] })));
  if (release.treeRoot !== staged.treeRoot || (treeRoot !== undefined && treeRoot !== release.treeRoot)) fail('preview_tree_mismatch');
  const summary = { branch, osName, treeRoot: release.treeRoot, files: release.files };
  if (treeRoot === undefined) return { ...summary, published: false };
  if (typeof session.publishRelease !== 'function' || typeof request !== 'function') fail('preview_owner_required');
  await authorize();
  const uploaded = await uploadReleaseAssets(request, release.files, release.assets);
  await authorize();
  await session.publishRelease({ branch, treeRoot, entry: 'index.html', files: releaseFileRecord(release.files) });
  return { ...summary, uploaded, published: true };
}
