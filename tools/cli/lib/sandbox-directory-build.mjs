/**
 * Zero-esbuild local CLI directory builder (`tendril page build <slug> --sandbox`).
 *
 * Runs the exact same Oxc Wasm builder (`tendril-build.wasm`) inside an ephemeral in-memory
 * `wasi-proc-v3` `os/<name>` reducer as browsers and hosted Cloud MCP, producing byte-identical
 * `tendriller-page-build/v3-wasm` output trees (`treeRoot`) with zero local `esbuild` or
 * `node_modules/` bundling.
 */

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { importWasmOsModule, resolveWasmArtifact } from './wasm-os-runtime.mjs';

const SKIP_DIRS = new Set(['dist', 'node_modules', '.git', '.tendriller']);

async function collectDirectoryFiles(rootDir, currentDir = rootDir, out = {}) {
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await collectDirectoryFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      const rel = relative(rootDir, full).replaceAll('\\', '/');
      out[rel] = new Uint8Array(await readFile(full));
    }
  }
  return out;
}

/**
 * Build a local page folder (`pageDir`) into `output` using `tendril-build.wasm` inside an
 * ephemeral `wasi-proc-v3` sandbox.
 */
export async function buildDirectoryWithSandboxWasm({
  pageDir,
  output,
  workspaceRoot = null,
  baseUrl = '/_tendril/sdk',
  minify = true,
  lint = true,
  configuration = null,
}) {
  const shellWasmBytes = new Uint8Array(await readFile(resolveWasmArtifact('chronolog-shell.wasm', { workspaceRoot })));
  const builderWasmBytes = new Uint8Array(await readFile(resolveWasmArtifact('tendril-build.wasm', { workspaceRoot })));

  const [peerSession, kernel, { createOs }, { buildPageOnSandbox, installSandboxBuilder, installTendrillerSdkPackage }] = await Promise.all([
    import('@chronolog/peer-session'),
    import('@chronolog/peer-session/kernel'),
    importWasmOsModule('os.mjs', { workspaceRoot }),
    import('@tendriller/core/sandbox-build'),
  ]);
  const { createLog, createLogIdentity, LogApplicationSession, LogService } = peerSession;
  const { MemoryBytesStore, seedStandardModules } = kernel;

  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const builderIdentity = createLogIdentity({ accountId: 'sandbox-builder' });
  const genesis = await createLog(host, {
    creator: builderIdentity,
    domains: [{
      domain: 'os',
      isDefaultDomain: true,
      topics: ['vfs', 'os/build'],
    }],
  });
  const app = await LogApplicationSession.open({
    genesis,
    identity: builderIdentity,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true },
    jetRegistry: (process.env.CHRONOLOG_WASI_JET !== '0' && process.env.CHRONOLOG_JETS !== '0')
      ? await (await import('@tendriller/kit/helpers/native-jets')).nativeJets().catch(() => undefined)
      : undefined,
  });

  try {
    await app.sync();
    const std = await seedStandardModules(app.cas);
    await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std });
    await createOs(app, { name: 'build', domain: 'os', drive: 'vfs', shellWasmBytes });

    await installSandboxBuilder(app, { topic: 'os/build', wasmBytes: builderWasmBytes });
    await installTendrillerSdkPackage(app, { topic: 'os/build', baseUrl });

    const sourceFiles = await collectDirectoryFiles(pageDir);
    const built = await buildPageOnSandbox(app, {
      topic: 'os/build',
      pageDir: '/mnt/src',
      outDir: '/mnt/dist',
      preview: true,
      minify,
      lint,
      sourceFiles,
    });
    if (!built.ok) {
      const detail = built.stage === 'lint'
        ? JSON.stringify(built.lint?.diagnostics ?? built.lint)
        : (built.stderr || built.stdout || 'unknown build error');
      throw Object.assign(new Error(`Sandbox build failed (${built.stage}): ${detail}`), {
        code: built.stage === 'lint' ? 'sandbox_lint_failed' : 'sandbox_build_failed',
        detail: built,
      });
    }

    await rm(output, { recursive: true, force: true });
    await mkdir(output, { recursive: true });
    const outputs = new Map();
    let wroteConfiguration = false;
    for (const entry of built.entries) {
      outputs.set(entry.path, entry.bytes);
      if (entry.path === 'configuration.json') wroteConfiguration = true;
      const targetPath = join(output, entry.path);
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, entry.bytes);
    }
    if (!wroteConfiguration && configuration && typeof configuration === 'object') {
      const sorted = Object.fromEntries(Object.entries(configuration).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
      const bytes = Buffer.from(JSON.stringify(sorted, null, 2) + '\n');
      outputs.set('configuration.json', bytes);
      await writeFile(join(output, 'configuration.json'), bytes);
    }

    const { pageStartupReport } = await import('./page-derivation.mjs');
    return {
      engine: 'tendril-build.wasm',
      protocol: built.protocol,
      treeRoot: built.treeRoot,
      startup: pageStartupReport(outputs),
      totalBytes: built.totalBytes,
      files: built.files,
      lint: built.lint,
    };
  } finally {
    await app.close();
  }
}
