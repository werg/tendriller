/**
 * On-sandbox Tendriller page builder (`tendriller-page-build/v3-wasm`).
 *
 * Compiles, lints, AST-inspects, and packages Tendriller pages completely inside an `os/<name>`
 * `wasi-proc-v3` reducer using `/pkg/tendril-build` (Oxc Wasm) and a pre-bundled CAS-pinned
 * `/pkg/tendriller-sdk/lib/importmap.json`.
 *
 * Zero local Node/esbuild/`node_modules` required on the client: runs identically from local
 * agents, cloud MCP agents, browser Web Workers (including E2EE private pages), or offloaded
 * compute executors.
 */

import { preparePublication } from './publication.mjs';
import { discoverLogTools, invokeLogTool } from './tool-discovery.mjs';

export const SANDBOX_BUILD_PROTOCOL = 'tendriller-page-build/v3-wasm';
export const DEFAULT_SDK_IMPORTMAP_PATH = '/pkg/tendriller-sdk/lib/importmap.json';

/**
 * Default shared runtime importmap pointing bare Tendriller/Chronolog specifiers at pre-bundled
 * content-addressed runtime modules, so page builds only compile user code (~10–50 KB, ~30–200 ms).
 */
export function defaultRuntimeImportmap({ baseUrl = '/_runtime', extraImports = {} } = {}) {
  const b = String(baseUrl).replace(/\/+$/u, '');
  return {
    imports: {
      '@tendriller/core': `${b}/tendriller-core.mjs`,
      '@tendriller/core/browser-owner': `${b}/tendriller-core-browser-owner.mjs`,
      '@tendriller/core/worker-owner': `${b}/tendriller-core-worker-owner.mjs`,
      '@tendriller/core/tool-discovery': `${b}/tendriller-core-tool-discovery.mjs`,
      '@tendriller/core/sandbox-build': `${b}/tendriller-core-sandbox-build.mjs`,
      '@tendriller/kit': `${b}/tendriller-kit.mjs`,
      '@tendriller/kit/helpers/page-worker': `${b}/tendriller-kit-page-worker.mjs`,
      '@tendriller/kit/helpers/page-data': `${b}/tendriller-kit-page-data.mjs`,
      '@tendriller/kit/helpers/prepare-host': `${b}/tendriller-kit-prepare-host.mjs`,
      '@chronolog/peer-session': `${b}/chronolog-peer-session.mjs`,
      '@chronolog/peer-session/browser': `${b}/chronolog-peer-session-browser.mjs`,
      '@chronolog/peer-session/kernel': `${b}/chronolog-peer-session-kernel.mjs`,
      ...extraImports,
    },
  };
}

const encoder = new TextEncoder();

function decodeBase64(b64) {
  if (typeof Buffer === 'function') return new Uint8Array(Buffer.from(b64, 'base64'));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function encodeBase64(bytes) {
  if (typeof Buffer === 'function') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function toVfsPath(osPath) {
  const norm = String(osPath).replace(/\/+/gu, '/').replace(/\/$/u, '') || '/';
  if (norm === '/mnt') return '/';
  if (norm.startsWith('/mnt/')) return norm.slice(4);
  return norm.startsWith('/') ? norm : `/${norm}`;
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/gu, `'\\''`)}'`;
}

async function resolveOsTopic(session, topic) {
  if (typeof topic === 'string' && topic.trim()) return topic.trim();
  const tools = await discoverLogTools(session);
  const osTool = tools.find(t => typeof t.topic === 'string' && t.topic.startsWith('os/'));
  if (!osTool) {
    throw Object.assign(new Error('No os/<name> Wasm OS topic is bound on this page.'), { code: 'os_topic_missing' });
  }
  return osTool.topic;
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
  ref = null,
  force = false,
} = {}) {
  const state = await session.query(topic, null).catch(() => null);
  if (!force && state?.packages?.[pkgName]) {
    return { installed: false, alreadyPresent: true, topic, pkgName, ref: state.packages[pkgName] };
  }
  let pkgRef = ref;
  if (!pkgRef) {
    if (!(wasmBytes instanceof Uint8Array) || wasmBytes.byteLength === 0) {
      throw Object.assign(
        new Error(`Package "${pkgName}" is not installed on ${topic} and no wasmBytes or CAS ref was supplied.`),
        { code: 'sandbox_builder_missing' },
      );
    }
    const { casRef, putBlobDag, putPackageDag } = await import('@chronolog/peer-session/kernel');
    const entryPath = `${pkgName}.wasm`;
    const { hash } = await putBlobDag(session.cas, wasmBytes, 'public');
    const pkg = await putPackageDag(session.cas, {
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
  const op = await session.submit({
    domain,
    operationId: `pkg.${pkgName}.${globalThis.crypto.randomUUID()}`,
    attest: true,
    updates: [{ topic, command: 'installPackage', input: { name: pkgName, ref: pkgRef } }],
  });
  await op.materialized();
  if (typeof session.sync === 'function') await session.sync();
  return { installed: true, alreadyPresent: false, topic, pkgName, ref: pkgRef };
}

/**
 * Install the pre-bundled Tendriller runtime importmap (`/pkg/tendriller-sdk/lib/importmap.json`)
 * as a CAS-backed `chronolog-pkg/v1` library package on `topic` (`os/<name>`).
 */
export async function installTendrillerSdkPackage(session, {
  topic = 'os/commons',
  domain = 'os',
  pkgName = 'tendriller-sdk',
  version = '0.3.0',
  baseUrl = '/_runtime',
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
  const libTree = await putTreeDag(session.cas, rawFiles, 'public');
  const pkg = await putPackageDag(session.cas, {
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
  const op = await session.submit({
    domain,
    operationId: `pkg.${pkgName}.${globalThis.crypto.randomUUID()}`,
    attest: true,
    updates: [{ topic, command: 'installPackage', input: { name: pkgName, ref: pkg.ref } }],
  });
  await op.materialized();
  if (typeof session.sync === 'function') await session.sync();
  return { installed: true, topic, pkgName, ref: pkg.ref, libRoot: libTree.ref, importmap };
}

async function execOsCmd(target, { topic, domain, drive, cmd, isBranch }) {
  const opId = `build.${globalThis.crypto.randomUUID()}`;
  const updates = [
    { topic, command: 'run', input: { command: { cmd } } },
    ...(drive ? [{ topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }] : []),
  ];
  if (isBranch) {
    const res = await target.submit({ operationId: opId, updates });
    const topicState = res.states?.[topic] ?? await target.query(topic, null).catch(() => null);
    const result = Array.isArray(topicState?.results) ? topicState.results[topicState.results.length - 1]?.result ?? null : null;
    return { accepted: res.accepted, result };
  }
  const op = await target.submit({ domain, operationId: opId, attest: true, updates });
  const done = await op.materialized();
  if (typeof target.sync === 'function') await target.sync();
  const found = await target.query(topic, { query: 'result', operationId: opId }).catch(() => null);
  return { accepted: done.outcome === 'accepted', result: found?.result ?? null };
}

async function stageSourceFiles(target, { domain, drive, pageDir, sourceFiles, isBranch }) {
  const baseVfs = toVfsPath(pageDir);
  const dirs = new Set();
  const updates = [];
  const addParents = vfsPath => {
    const parts = vfsPath.split('/').filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      const dir = '/' + parts.slice(0, i).join('/');
      if (!dirs.has(dir)) {
        dirs.add(dir);
        updates.push({ topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: dir, parents: true } } });
      }
    }
  };
  if (baseVfs !== '/') {
    dirs.add(baseVfs);
    updates.push({ topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: baseVfs, parents: true } } });
  }
  for (const [rel, content] of Object.entries(sourceFiles)) {
    const cleanRel = String(rel).replace(/^\/+/u, '');
    const fullVfs = baseVfs === '/' ? `/${cleanRel}` : `${baseVfs}/${cleanRel}`;
    addParents(fullVfs);
    const args = content instanceof Uint8Array
      ? { path: fullVfs, base64: encodeBase64(content), parents: true }
      : { path: fullVfs, text: String(content), parents: true };
    updates.push({ topic: drive, command: 'writeFile', input: { command: 'writeFile', arguments: args } });
  }
  if (updates.length === 0) return;
  const opId = `stage.${globalThis.crypto.randomUUID()}`;
  if (isBranch) {
    await target.submit({ operationId: opId, updates });
  } else {
    const op = await target.submit({ domain, operationId: opId, attest: true, updates });
    await op.materialized();
    if (typeof target.sync === 'function') await target.sync();
  }
}

/**
 * Inspect a JS/TS/JSX/TSX file's AST symbols (imports, exports, functions, classes, vars)
 * ephemerally inside `os/<name>` via `/pkg/tendril-build ast` (zero log facts written).
 */
export async function inspectPageAst(session, { topic = undefined, domain = 'os', path }) {
  if (typeof path !== 'string' || !path.trim()) {
    throw Object.assign(new Error('inspectPageAst requires a VFS path (e.g. /mnt/page.tsx).'), { code: 'invalid_arguments' });
  }
  const osTopic = await resolveOsTopic(session, topic);
  const run = await invokeLogTool(session, {
    topic: osTopic,
    domain,
    cmd: `tendril-build ast ${shellQuote(path)}`,
    preview: true,
  });
  if (!run.accepted || run.result?.exitCode !== 0) {
    return { ok: false, topic: osTopic, path, exitCode: run.result?.exitCode ?? 1, stderr: run.result?.stderr ?? '' };
  }
  return { ok: true, topic: osTopic, path, ast: JSON.parse(run.result.stdout) };
}

/**
 * Deterministically lint a Chronolog/Tendriller reducer file (`domain.mjs`) on-sandbox via
 * `/pkg/tendril-build lint` (zero log facts written).
 */
export async function lintReducerOnSandbox(session, { topic = undefined, domain = 'os', path = '/mnt/domain.mjs' } = {}) {
  const osTopic = await resolveOsTopic(session, topic);
  const run = await invokeLogTool(session, {
    topic: osTopic,
    domain,
    cmd: `tendril-build lint ${shellQuote(path)}`,
    preview: true,
  });
  let parsed = null;
  try { parsed = JSON.parse(run.result?.stdout ?? ''); } catch {}
  return {
    ok: run.accepted && run.result?.exitCode === 0 && parsed?.ok === true,
    topic: osTopic,
    path,
    exitCode: run.result?.exitCode ?? 1,
    stderr: run.result?.stderr ?? '',
    ...(parsed ?? {}),
  };
}

/**
 * Build a Tendriller page 100% on-sandbox inside `os/<name>` using `/pkg/tendril-build` (Oxc Wasm)
 * and return a canonical Tendriller publication `{ files, assets, treeRoot, lint, report }`.
 */
export async function buildPageOnSandbox(session, {
  topic = undefined,
  domain = 'os',
  drive = 'vfs',
  pageDir = '/mnt',
  outDir = '/mnt/dist',
  importmapPath = DEFAULT_SDK_IMPORTMAP_PATH,
  minify = true,
  lint = true,
  lintOnly = false,
  preview = true,
  sourceFiles = null,
} = {}) {
  const started = Date.now();
  const osTopic = await resolveOsTopic(session, topic);
  const target = preview ? await session.branch({ domain }) : session;
  try {
    if (sourceFiles && typeof sourceFiles === 'object' && Object.keys(sourceFiles).length > 0) {
      await stageSourceFiles(target, { domain, drive, pageDir, sourceFiles, isBranch: preview });
    }

    // 1. Optional deterministic reducer lint on `<pageDir>/domain.mjs`
    let lintResult = null;
    if (lint !== false) {
      const domainVfs = toVfsPath(`${pageDir.replace(/\/+$/u, '')}/domain.mjs`);
      const domainStat = await target.query(drive, { query: 'stat', arguments: { path: domainVfs } }).catch(() => null);
      if (domainStat) {
        const domainOsPath = `${pageDir.replace(/\/+$/u, '')}/domain.mjs`;
        const lintRun = await execOsCmd(target, {
          topic: osTopic,
          domain,
          drive,
          cmd: `tendril-build lint ${shellQuote(domainOsPath)}`,
          isBranch: preview,
        });
        try {
          const rawLint = JSON.parse(lintRun.result?.stdout ?? 'null');
          if (rawLint && typeof rawLint === 'object') {
            const files = Array.isArray(rawLint.files) ? rawLint.files : [];
            const builtins = [...new Set(files.flatMap(f => Array.isArray(f.builtins) ? f.builtins : []))].sort();
            const diagnostics = files.flatMap(f => Array.isArray(f.violations) ? f.violations.map(v => ({ path: f.path, ...v })) : []);
            lintResult = { ...rawLint, builtins, diagnostics };
          }
        } catch {}
        if (!lintRun.accepted || lintRun.result?.exitCode !== 0 || lintResult?.ok === false) {
          return {
            ok: false,
            protocol: SANDBOX_BUILD_PROTOCOL,
            stage: 'lint',
            topic: osTopic,
            pageDir,
            preview,
            buildMs: Date.now() - started,
            lint: lintResult ?? { ok: false, stderr: lintRun.result?.stderr ?? '' },
          };
        }
      }
    }

    if (lintOnly) {
      return {
        ok: true,
        protocol: SANDBOX_BUILD_PROTOCOL,
        stage: 'lint',
        topic: osTopic,
        pageDir,
        preview,
        buildMs: Date.now() - started,
        lint: lintResult ?? { ok: true, diagnostics: [], skipped: 'no domain.mjs' },
      };
    }

    // 2. Run `tendril-build page <pageDir> --out <outDir> [--importmap ...] [--minify]`
    const cmdParts = [
      'tendril-build', 'page', shellQuote(pageDir),
      '--out', shellQuote(outDir),
    ];
    if (minify !== false) cmdParts.push('--minify');
    const buildCmd = importmapPath
      ? `if test -f ${shellQuote(importmapPath)}; then ${cmdParts.join(' ')} --importmap ${shellQuote(importmapPath)}; else ${cmdParts.join(' ')}; fi`
      : cmdParts.join(' ');

    const buildRun = await execOsCmd(target, {
      topic: osTopic,
      domain,
      drive,
      cmd: buildCmd,
      isBranch: preview,
    });
    if (!buildRun.accepted || buildRun.result?.exitCode !== 0) {
      return {
        ok: false,
        protocol: SANDBOX_BUILD_PROTOCOL,
        stage: 'build',
        topic: osTopic,
        pageDir,
        outDir,
        preview,
        buildMs: Date.now() - started,
        exitCode: buildRun.result?.exitCode ?? 1,
        stderr: buildRun.result?.stderr ?? '',
        stdout: buildRun.result?.stdout ?? '',
        lint: lintResult,
      };
    }

    const report = JSON.parse(buildRun.result.stdout);

    // 3. Read emitted files from VFS -> build canonical `chronolog-tree/v1` publication
    const vfsOutBase = toVfsPath(outDir);
    const entries = [];
    for (const relPath of Object.keys(report.files ?? {}).sort()) {
      const vfsPath = vfsOutBase === '/' ? `/${relPath}` : `${vfsOutBase}/${relPath}`;
      const chunk = await target.query(drive, { query: 'readRange', arguments: { path: vfsPath } });
      if (!chunk || typeof chunk.base64 !== 'string') {
        throw Object.assign(new Error(`Missing built output file in VFS: ${vfsPath}`), { code: 'sandbox_build_output_missing' });
      }
      entries.push({ path: relPath, bytes: decodeBase64(chunk.base64) });
    }

    const pub = await preparePublication(entries);

    // Persist emitted CAS blobs + tree node into `session.cas` when available so `treeRoot` is immediately resolvable.
    if (session.cas && typeof session.cas.put === 'function') {
      const { putBlobDag } = await import('@chronolog/peer-session/kernel');
      for (const blob of pub.blobs) await putBlobDag(session.cas, blob, 'public');
      await session.cas.put(pub.tree.bytes, pub.tree.links, 'public');
    }

    return {
      ok: true,
      protocol: SANDBOX_BUILD_PROTOCOL,
      topic: osTopic,
      pageDir,
      outDir,
      preview,
      buildMs: Date.now() - started,
      totalBytes: report.totalBytes,
      entry: report.entry,
      html: report.html,
      treeRoot: pub.treeRoot,
      files: pub.files,
      assets: pub.assets,
      report,
      lint: lintResult,
    };
  } finally {
    if (preview && typeof target.close === 'function') await target.close();
  }
}
