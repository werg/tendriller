/**
 * Zero-esbuild local CLI directory builder (`tendril page build <slug> --sandbox`).
 *
 * Runs the exact same Oxc Wasm builder (`tendril-build.wasm`) inside an ephemeral in-memory
 * `wasi-proc-v3` `os/<name>` reducer as browsers and hosted Cloud MCP, producing byte-identical
 * `tendriller-page-build/v3-wasm` output trees (`treeRoot`) with zero local `esbuild` or
 * `node_modules/` bundling.
 */

import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import {
  buildPageOnSandbox,
  installSandboxBuilder,
  installTendrillerSdkPackage,
} from '@tendriller/core/sandbox-build';

const SKIP_DIRS = new Set(['dist', 'node_modules', '.git', '.tendriller']);

function findWasmArtifactsDir(workspaceRoot) {
  const candidates = [
    process.env.TENDRIL_SANDBOX_WASM_DIR,
    workspaceRoot ? resolve(workspaceRoot, 'templates/commons/wasm-os/artifacts') : null,
    workspaceRoot ? resolve(workspaceRoot, 'node_modules/@tendriller/kit/templates/commons/wasm-os/artifacts') : null,
    resolve(import.meta.dirname, '../../../docs/tutorial/templates/commons/wasm-os/artifacts'),
    resolve(import.meta.dirname, '../../../../docs/tutorial/templates/commons/wasm-os/artifacts'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(join(dir, 'chronolog-shell.wasm')) && existsSync(join(dir, 'tendril-build.wasm'))) {
      return dir;
    }
  }
  throw Object.assign(
    new Error('Sandbox Wasm artifacts (chronolog-shell.wasm, tendril-build.wasm) not found. Set TENDRIL_SANDBOX_WASM_DIR or use a Tendriller workspace with templates/commons/wasm-os.'),
    { code: 'sandbox_wasm_artifacts_missing' },
  );
}

function findOsTopicSource(artifactsDir) {
  const srcPath = resolve(artifactsDir, '../src/os-topic.mjs');
  if (existsSync(srcPath)) return readFileSync(srcPath, 'utf8');
  throw Object.assign(new Error(`Missing os-topic.mjs next to ${artifactsDir}`), { code: 'sandbox_os_topic_missing' });
}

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
}) {
  const artifactsDir = findWasmArtifactsDir(workspaceRoot);
  const shellWasmBytes = new Uint8Array(await readFile(join(artifactsDir, 'chronolog-shell.wasm')));
  const builderWasmBytes = new Uint8Array(await readFile(join(artifactsDir, 'tendril-build.wasm')));
  const osTopicSource = findOsTopicSource(artifactsDir);

  const [peerSession, kernel] = await Promise.all([
    import('@chronolog/peer-session'),
    import('@chronolog/peer-session/kernel'),
  ]);
  const { createLog, createLogIdentity, JetRegistry, LogApplicationSession, LogService } = peerSession;
  const {
    casRef,
    MemoryBytesStore,
    putBlobDag,
    putPackageDag,
    putWasiProcV3Descriptor,
    seedStandardModules,
    WASI_PROC_V3_DESCRIPTOR_FORMAT,
    WASI_PROC_V3_PROFILE,
  } = kernel;

  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const builderIdentity = createLogIdentity({ accountId: 'sandbox-builder' });
  const genesis = await createLog(host, {
    creator: builderIdentity,
    domains: [{
      domain: 'os',
      label: 'public',
      isDefaultDomain: true,
      topics: ['vfs', 'os/build'],
      order: 'arrival',
    }],
  });
  const app = await LogApplicationSession.open({
    genesis,
    identity: builderIdentity,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true },
    jetRegistry: new JetRegistry({ auditSampleRate: 0 }),
  });

  try {
    await app.sync();
    const std = await seedStandardModules(app.cas);
    await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std });

    const { hash: shellHash } = await putBlobDag(app.cas, shellWasmBytes, 'public');
    const descriptor = await putWasiProcV3Descriptor(app.cas, {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
      profile: WASI_PROC_V3_PROFILE,
      program: casRef(shellHash),
      queriesLog: true,
      maxMemoryBytes: 64 * 1024 * 1024,
      maxFuel: 500_000_000,
    });
    const topicPkg = await putPackageDag(app.cas, {
      name: 'chronolog-os/os-topic',
      version: '1.0.0',
      runtime: 'esm-quickjs',
      files: { 'index.mjs': osTopicSource },
      exports: { '.': 'index.mjs' },
      builtins: ['chronolog:derive', 'chronolog:crypto'],
    }, 'public');
    const bound = await app.session.bindTopic({
      domain: 'os',
      topic: 'os/build',
      module: topicPkg.ref,
      imports: std,
      config: { derive: { descriptors: [descriptor] } },
      initialState: {
        format: 'chronolog-os/v1',
        drive: 'vfs',
        accounts: {},
        nextUid: 1001,
        packages: {},
        commands: 0,
        results: [],
        driveOutput: null,
        staged: null,
      },
    });
    if (!bound.ok) throw new Error(`SANDBOX_OS_BIND_FAILED:${bound.code ?? 'refused'}`);
    await app.sync();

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
    for (const entry of built.entries) {
      const targetPath = join(output, entry.path);
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, entry.bytes);
    }

    return {
      engine: 'tendril-build.wasm',
      protocol: built.protocol,
      treeRoot: built.treeRoot,
      totalBytes: built.totalBytes,
      files: built.files,
      lint: built.lint,
    };
  } finally {
    await app.close();
  }
}
