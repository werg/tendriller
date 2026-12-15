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
export function defaultRuntimeImportmap({ baseUrl = '/_tendril/sdk', extraImports = {} } = {}) {
  const b = String(baseUrl).replace(/\/+$/u, '');
  return {
    imports: {
      '@tendriller/core': `${b}/core.mjs`,
      '@tendriller/core/browser-owner': `${b}/core-browser-owner.mjs`,
      '@tendriller/core/worker-owner': `${b}/core-worker-owner.mjs`,
      '@tendriller/core/tool-discovery': `${b}/core-tool-discovery.mjs`,
      '@tendriller/core/sandbox-build': `${b}/core-sandbox-build.mjs`,
      '@tendriller/core/os-bridge': `${b}/core-os-bridge.mjs`,
      '@tendriller/core/view-protocol': `${b}/core-view-protocol.mjs`,
      '@tendriller/core/publication': `${b}/core-publication.mjs`,
      '@tendriller/kit': `${b}/kit.mjs`,
      '@tendriller/kit/connection': `${b}/kit-connection.mjs`,
      '@tendriller/kit/helpers/page-worker': `${b}/kit-page-worker.mjs`,
      '@tendriller/kit/helpers/view-renderer': `${b}/kit-view-renderer.mjs`,
      '@tendriller/kit/helpers/xterm-terminal': `${b}/kit-xterm-terminal.mjs`,
      '@tendriller/kit/helpers/canvas-view': `${b}/kit-canvas-view.mjs`,
      '@tendriller/kit/helpers/vfs-bridge': `${b}/kit-vfs-bridge.mjs`,
      '@tendriller/kit/helpers/boot-fetch': `${b}/kit-boot-fetch.mjs`,
      '@tendriller/kit/helpers/browser-profile': `${b}/kit-browser-profile.mjs`,
      '@tendriller/kit/helpers/page-element': `${b}/kit-page-element.mjs`,
      '@tendriller/kit/helpers/pinned-interface': `${b}/kit-pinned-interface.mjs`,
      '@tendriller/kit/helpers/markdown': `${b}/kit-markdown.mjs`,
      '@tendriller/kit/helpers/member-names': `${b}/kit-member-names.mjs`,
      '@tendriller/kit/helpers/name-line': `${b}/kit-name-line.mjs`,
      '@tendriller/kit/helpers/page-storage': `${b}/kit-page-storage.mjs`,
      '@tendriller/kit/helpers/persisted-view': `${b}/kit-persisted-view.mjs`,
      '@tendriller/kit/helpers/submission-state': `${b}/kit-submission-state.mjs`,
      '@tendriller/kit/helpers/operation-view': `${b}/kit-operation-view.mjs`,
      '@tendriller/kit/helpers/devices-view': `${b}/kit-devices-view.mjs`,
      '@tendriller/kit/helpers/forks-view': `${b}/kit-forks-view.mjs`,
      '@tendriller/kit/helpers/diagnostics-panel': `${b}/kit-diagnostics-panel.mjs`,
      '@tendriller/kit/helpers/router': `${b}/kit-router.mjs`,
      '@tendriller/kit/helpers/branch-view': `${b}/kit-branch-view.mjs`,
      '@tendriller/kit/starter-bar': `${b}/kit-starter-bar.mjs`,
      '@tendriller/kit/ui/foundation': `${b}/kit-ui-foundation.mjs`,
      '@tendriller/kit/ui/design': `${b}/kit-ui-design.mjs`,
      '@tendriller/kit/ui/charts': `${b}/kit-ui-charts.mjs`,
      '@chronolog/peer-session': `${b}/chronolog-browser.mjs`,
      '@chronolog/peer-session/browser': `${b}/chronolog-browser.mjs`,
      '@chronolog/peer-session/kernel': `${b}/chronolog-kernel.mjs`,
      ...extraImports,
    },
  };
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

export async function prepareTendrillerSdkPackage(cas, {
  pkgName = 'tendriller-sdk',
  version = '0.3.0',
  baseUrl = '/_tendril/sdk',
  imports = null,
  extraImports = {},
  extraFiles = {},
} = {}) {
  const { putPackageDag, putTreeDag } = await import('@chronolog/peer-session/kernel');
  const importmap = imports ? { imports } : defaultRuntimeImportmap({ baseUrl, extraImports });
  const rawFiles = {
    'importmap.json': encoder.encode(JSON.stringify(importmap, null, 2)),
  };
  for (const [rel, val] of Object.entries(extraFiles)) {
    rawFiles[rel] = val instanceof Uint8Array ? val : encoder.encode(String(val));
  }
  const libTree = await putTreeDag(cas, rawFiles, 'public');
  const pkg = await putPackageDag(cas, {
    name: `@tendriller/${pkgName}`,
    version,
    runtime: 'wasi-proc-v3',
    exports: { '.': 'importmap.json' },
    files: { 'importmap.json': JSON.stringify(importmap, null, 2) },
    tool: {
      libRoot: libTree.ref,
      description: 'Pre-bundled Tendriller runtime importmap and SDK metadata in CAS',
    },
  }, 'public');
  return { ref: pkg.ref, libRoot: libTree.ref, importmap };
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
