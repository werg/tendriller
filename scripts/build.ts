import { BOOT_HINTS_FILE, pageBootHints } from '../tools/cli/lib/page-config.ts';
import { resolveWasmArtifact, resolveWasmOsDir } from '../tools/cli/lib/wasm-os-runtime.ts';
import { releaseSharedRoots } from './lib/os-images.ts';
import { installKitWasmOs } from './lib/kit-wasm-os.ts';
import { installKitSharedBrowser } from './lib/kit-shared-browser.ts';
import { rewriteRelativeToMjs, typedExports, writeEntryTypes, writePackageTypes } from './lib/package-types.ts';
import { exportFile, resolvePackageExport } from './lib/package-exports.ts';
import { linkBuiltPackages } from './lib/link-packages.ts';
import './compile-program-sources.ts';
// Build the application-neutral engine and its public SDK/runtime artifacts.
import { build, transformSync, type BuildOptions, type Metafile, type Plugin } from 'esbuild';
import { assertNoCompiler, noContinuationCompiler } from './lib/no-compiler.ts';
import { groupChunks } from './lib/group-chunks.ts';
import { appEntries, pageRoots } from './lib/page-roots.ts';
import { pageBootFiles, type PageBootFiles } from './lib/page-boot.ts';
import { precompress } from './lib/precompress.ts';
import { sdkGraph } from './lib/sdk-graph.ts';
import { createWorkerdWasmPlugin } from '@chronolog/peer-session/workerd-plugin';
import { cpSync, mkdirSync, existsSync, readdirSync, copyFileSync, rmSync, watch, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { CORE_RELEASE, CONTRACT_VERSION } from '../contract/index.ts';
import { buildPlatformManifest, inlineScriptDigests, type PlatformFileRecord } from '../contract/platform-manifest.ts';
import { PLATFORM_INLINE_SCRIPTS } from '../contract/platform-scripts.ts';
import { APPROVAL_DOCUMENT, APPROVAL_PATH } from '../contract/approval-document.ts';
import { browserIntegrity } from './lib/browser-integrity.ts';
import { SHARED_SDK_ENTRIES, buildSdkImportmap } from '../contract/sdk-importmap.ts';
import { RUNTIME_FEATURES, RUNTIME_RESOURCES } from '../runtime/resources.ts';
import { runtimeManifest } from './runtime-manifest.ts';
import { buildOnboardingAssets, TUTORIAL_FILES, tutorialSource } from './onboarding.ts';
import { buildBootstrap } from './build-bootstrap.ts';
import { buildReleaseChangelog } from './release-changelog.ts';
import { addRuntimeOutputs, runtimeBootClosure } from './lib/runtime-boot.ts';
import { ensureDesktopAssets } from './fetch-desktop-assets.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = join(root, 'server/public');
const dist = join(root, 'dist');
const watching = process.argv.includes('--watch');
const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

export function filesUnder(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(entry => (entry.isDirectory() ? filesUnder(join(directory, entry.name)) : [join(directory, entry.name)]));
}

const CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.css': 'text/css',
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
};
const contentType = (path: string): string => CONTENT_TYPES[path.slice(path.lastIndexOf('.'))] || 'application/octet-stream';
const writeJson = (path: string, value: unknown): void => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');

/** Strip TypeScript types from an authored `.ts` module and rewrite relative `.ts` imports to `.mjs`. */
function transpileTsToMjs(sourcePath: string, transformCode?: (code: string) => string): string {
  const raw = readFileSync(sourcePath, 'utf8');
  const transformed = transformSync(raw, {
    loader: 'ts',
    format: 'esm',
    target: 'es2022',
    sourcefile: sourcePath,
  }).code;
  const rewritten = rewriteRelativeToMjs(transformed);
  return transformCode ? transformCode(rewritten) : rewritten;
}

/** Copy a source directory of `.ts` and static files to a package directory, transpiling `.ts` -> `.mjs`. */
function copyAndTranspileTree(fromDir: string, toDir: string, transformCode?: (code: string, rel: string) => string): void {
  for (const full of filesUnder(fromDir)) {
    const rel = relative(fromDir, full).replaceAll('\\', '/');
    if (rel.endsWith('.ts') && !rel.endsWith('.d.ts')) {
      const destRel = rel.slice(0, -'.ts'.length) + '.mjs';
      const dest = join(toDir, destRel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, transpileTsToMjs(full, code => (transformCode ? transformCode(code, destRel) : code)));
    } else {
      const dest = join(toDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      if (rel.endsWith('.d.mts') || rel.endsWith('.d.ts')) {
        writeFileSync(dest, rewriteRelativeToMjs(readFileSync(full, 'utf8')));
      } else {
        copyFileSync(full, dest);
      }
    }
  }
}

const releaseSource = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const releaseIdentity: Plugin = {
  name: 'release-source',
  setup(builder) {
    builder.onLoad({ filter: /[/\\]contract[/\\]onboarding\.ts$/ }, args => ({
      resolveDir: dirname(args.path),
      contents: readFileSync(args.path, 'utf8').replace("const RELEASE_SOURCE = 'unbuilt';", `const RELEASE_SOURCE = '${releaseSource}';`),
      loader: 'ts',
    }));
  },
};

export async function buildPublicArtifacts() {
  buildBootstrap();
  buildReleaseChangelog(root);
  const packageVersion = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version;
  if (packageVersion !== CORE_RELEASE) throw new Error('Package and public core release identities must agree');
  mkdirSync(dist, { recursive: true });
  for (const name of readdirSync(dist)) {
    const artifact = /^tendriller-(sdk|runtime|engine|tools|kit)-(.+)\.tgz$/.exec(name);
    if (artifact && artifact[2] !== CORE_RELEASE) rmSync(join(dist, name));
  }
  const runtime = join(dist, 'runtime');
  const assets = join(runtime, 'assets');
  const sdk = join(dist, 'sdk');
  const kit = join(dist, 'kit');
  rmSync(runtime, { recursive: true, force: true });
  rmSync(sdk, { recursive: true, force: true });
  rmSync(kit, { recursive: true, force: true });
  mkdirSync(assets, { recursive: true });
  mkdirSync(sdk, { recursive: true });
  mkdirSync(kit, { recursive: true });
  const common = {
    bundle: true,
    format: 'iife',
    target: 'es2022',
    minify: !watching && !process.env.NO_MINIFY,
    sourcemap: watching ? 'inline' : false,
    logLevel: 'warning',
  } satisfies BuildOptions;
  const graphs: Record<string, { inputs: string[]; bytes: number; gzip: number }> = {};
  const bootGraph: Record<string, string[]> = {};
  const runtimeTargets: readonly [string, string, 'iife' | 'esm'][] = [
    ['runtime/src/index.ts', 'tendril.js', 'iife'],
    ['runtime/src/utility.ts', 'utility.mjs', 'esm'],
    ['runtime/src/kernel.ts', 'kernel.mjs', 'esm'],
    ['runtime/src/sw.ts', 'sw.js', 'iife'],
    ['runtime/src/voice/index.ts', 'voice.mjs', 'esm'],
    ['runtime/src/voice/worker.ts', 'voice-worker.js', 'iife'],
    ['runtime/src/voice/wakeword-worker.ts', 'voice-wakeword-worker.js', 'iife'],
    ['runtime/src/voice/atlas-tts-worker.ts', 'voice-atlas-tts-worker.js', 'iife'],
    ['runtime/src/voice/pcm-worklet.ts', 'voice-pcm-worklet.js', 'iife'],
  ];
  for (const [source, target, format] of runtimeTargets) {
    const result = await build({ ...common, format, entryPoints: [join(root, source)], outfile: join(assets, target), metafile: true });
    addRuntimeOutputs(bootGraph, result.metafile, { assets });
    const inputs = Object.keys(result.metafile.inputs)
      .map(path => relative(root, join(process.cwd(), path)).replaceAll('\\', '/'))
      .sort();
    graphs[target] = { inputs, bytes: readFileSync(join(assets, target)).length, gzip: gzipSync(readFileSync(join(assets, target))).length };
  }
  // Broadcast verification (Chronolog's ML-DSA-65) beside the runtime, loaded once a broadcast arrives.
  // The tab realm loads no peer-session root entry, which does not tree-shake (about 1.3 MB): this
  // asset takes ML-DSA from its portable `@chronolog/peer-session/signing` entry alone
  {
    const result = await build({
      ...common,
      format: 'esm',
      stdin: { contents: "export { verifyBroadcastSignature } from './contract/broadcasts.ts';", resolveDir: root, loader: 'ts' },
      outfile: join(assets, 'broadcast-verify.mjs'),
      metafile: true,
    });
    addRuntimeOutputs(bootGraph, result.metafile, { assets });
    graphs['broadcast-verify.mjs'] = {
      inputs: Object.keys(result.metafile.inputs)
        .map(path => relative(root, join(process.cwd(), path)).replaceAll('\\', '/'))
        .sort(),
      bytes: readFileSync(join(assets, 'broadcast-verify.mjs')).length,
      gzip: gzipSync(readFileSync(join(assets, 'broadcast-verify.mjs'))).length,
    };
  }
  writeJson(join(runtime, 'inputs.json'), graphs['kernel.mjs']?.inputs ?? []);
  writeJson(join(runtime, 'build-metrics.json'), graphs);
  cpSync(join(root, 'node_modules/phonon-tts'), join(assets, 'tts'), { recursive: true });
  const atlasWasmPath = join(root, 'runtime/vendor/atlas-tts/atlas-tts.wasm');
  const atlasWasmBytes = readFileSync(atlasWasmPath);
  if (atlasWasmBytes.length !== RUNTIME_FEATURES.atlasTts.wasm.size || sha256(atlasWasmBytes) !== RUNTIME_FEATURES.atlasTts.wasm.sha256) {
    throw new Error('Vendored runtime/vendor/atlas-tts/atlas-tts.wasm does not match pinned RUNTIME_FEATURES.atlasTts.wasm digest');
  }
  copyFileSync(atlasWasmPath, join(assets, 'tts/atlas-tts.wasm'));
  copyFileSync(join(root, 'runtime/vendor/atlas-tts/LICENSE'), join(assets, 'tts/ATLAS-LICENSE'));
  copyFileSync(join(root, 'runtime/vendor/atlas-tts/NOTICE'), join(assets, 'tts/ATLAS-NOTICE'));
  // Serve immutable Chronolog WASM binaries under public /_tendril/runtime/<id>/wasm/
  // so pages can WebAssembly.compileStreaming directly from the edge cache without duplicating WASM per page.
  mkdirSync(join(assets, 'wasm'), { recursive: true });
  copyFileSync(join(root, 'node_modules/@chronolog/peer-session/wasm/quickjs.wasm'), join(assets, 'wasm/quickjs-ng.wasm'));
  copyFileSync(join(root, 'node_modules/@chronolog/peer-session/wasm/sqlite-cas.wasm'), join(assets, 'wasm/sqlite-cas.wasm'));
  copyFileSync(join(root, 'node_modules/@chronolog/peer-session/wasm/zk-seat.wasm'), join(assets, 'wasm/zk-seat.wasm'));
  mkdirSync(join(assets, 'brand'), { recursive: true });
  for (const [source, target] of [
    ['tendriller-logo-ai-compressed.png', 'logo.png'],
    ['tendriller-logo-ai.webp', 'logo.webp'],
    ['tendriller-icon-64.png', 'icon-64.png'],
    ['tendriller-icon-180.png', 'icon-180.png'],
    ['tendriller-icon-192.png', 'icon-192.png'],
    ['tendriller-icon-512.png', 'icon-512.png'],
    ['tendriller-favicon.ico', 'favicon.ico'],
  ] as const) {
    copyFileSync(join(root, 'docs/assets', source), join(assets, 'brand', target));
  }
  const resources = RUNTIME_RESOURCES.map(({ url, sha256: hash, type }) => ({ url, sha256: hash, type }));
  writeJson(join(assets, 'resources.json'), { features: RUNTIME_FEATURES, resources });
  // What a page's boot loads of the runtime, by the build's own graph from what the host injects
  // into every page and the Service Worker: the Service Worker saves these with each release
  const boot = runtimeBootClosure(bootGraph, ['tendril.js', 'utility.mjs', 'sw.js']);
  const entries = filesUnder(assets).map(path => {
    const data = readFileSync(path);
    const rel = relative(assets, path).replaceAll('\\', '/');
    return { path: rel, sha256: sha256(data), size: data.length, type: contentType(path), preload: boot.has(rel) };
  });
  const manifest = runtimeManifest({ version: CORE_RELEASE, contract: CONTRACT_VERSION, assets: entries, resources });
  const { id } = manifest;
  writeJson(join(assets, 'manifest.json'), manifest);
  // A release bundle contains only current assets. Previously deployed
  // runtime IDs resolve through R2; local watch sessions retain their builds.
  if (process.argv.includes('--clean-public')) rmSync(out, { recursive: true, force: true });
  const immutable = join(out, '_tendril/runtime', id);
  mkdirSync(immutable, { recursive: true });
  cpSync(assets, immutable, { recursive: true });
  const chronologSession = sha256(readFileSync(join(root, 'node_modules/@chronolog/peer-session/provenance.json')));
  // The OS image and kit content roots this release admits: hosts keep one shared copy of each (shared-content.ts)
  const sharedRoots = await releaseSharedRoots(root);
  // Wrangler configs stay ID-free; scripts/deploy-config.ts adds the built runtime's static routing at deploy.
  mkdirSync(join(out, '_tendril'), { recursive: true });
  copyFileSync(join(assets, 'sw.js'), join(out, '_tendril/sw.js'));
  cpSync(join(assets, 'brand'), join(out, '_tendril/brand'), { recursive: true });
  copyFileSync(join(assets, 'brand/favicon.ico'), join(out, 'favicon.ico'));
  // Only these public root paths bypass the Worker. Scoped page documents,
  // optional resources and the installing service worker keep their auth path.
  writeFileSync(
    join(out, '_headers'),
    [
      '/_tendril/runtime/*',
      '  Cache-Control: public, max-age=31536000, immutable',
      '  X-Content-Type-Options: nosniff',
      '  Access-Control-Allow-Origin: *',
      '  Cross-Origin-Resource-Policy: cross-origin',
      '  Strict-Transport-Security: max-age=63072000; includeSubDomains; preload',
      '  X-Robots-Tag: noindex, nofollow',
      '/_tendril/brand/*',
      '  Cache-Control: no-cache',
      '  X-Content-Type-Options: nosniff',
      '  Strict-Transport-Security: max-age=63072000; includeSubDomains; preload',
      '  X-Robots-Tag: noindex, nofollow',
      '/favicon.ico',
      '  Cache-Control: no-cache',
      '  X-Content-Type-Options: nosniff',
      '  Strict-Transport-Security: max-age=63072000; includeSubDomains; preload',
      '  X-Robots-Tag: noindex, nofollow',
      '',
    ].join('\n'),
  );
  const runtimeExports = {
    './kernel': { types: './types/kernel.d.ts', default: './assets/kernel.mjs' },
    './voice': { types: './types/voice/index.d.ts', default: './assets/voice.mjs' },
    './manifest': './assets/manifest.json',
    './assets/*': './assets/*',
  };
  writeJson(join(runtime, 'package.json'), {
    name: '@tendriller/runtime',
    version: CORE_RELEASE,
    type: 'module',
    description: 'Tendriller browser composition, sensors and explicit voice',
    exports: runtimeExports,
    files: ['assets', 'types', 'inputs.json', 'build-metrics.json'],
    tendriller: { contract: CONTRACT_VERSION, runtime: id },
  });
  // The portable parts of Chronolog OS that core uses ship as standalone modules: SDK consumers do not install the OS
  const osModules = (source: string, base: string): string =>
    source.replaceAll(/(['"])@chronolog\/wasm-os\/(stopped|run-output)\1/gu, (_, quote: string, name: string) => `${quote}${base}wasm-os-${name}.mjs${quote}`);
  for (const name of ['stopped', 'run-output']) {
    const wasmOsModEntry = join(root, 'node_modules/@chronolog/wasm-os/dist', name + '.js');
    if (!existsSync(wasmOsModEntry)) throw new Error(`Missing @chronolog/wasm-os module ${name} in dist/`);
    const built = await build({
      entryPoints: [wasmOsModEntry],
      outfile: join(sdk, `wasm-os-${name}.mjs`),
      bundle: true,
      platform: 'browser',
      format: 'esm',
      target: 'es2022',
      metafile: true,
    });
    if (Object.values(built.metafile.outputs).some(module => module.imports.length)) {
      throw new Error(`SDK wasm-os-${name} must be a zero-import standalone module`);
    }
  }
  // Mark @chronolog/peer-session externals side-effect-free so esbuild tree-shakes unused imports
  // from os-browser instead of pulling QuickJS/materializer onto browser main threads!
  const pureChronologExternals: Plugin = {
    name: 'pure-chronolog-externals',
    setup(b) {
      b.onResolve({ filter: /^@chronolog\/peer-session(?:\/|$)/ }, a => ({
        path: a.path,
        external: true,
        sideEffects: false,
      }));
      b.onResolve({ filter: /^\.\/.*\.m?js$/ }, a =>
        a.importer.includes('wasm-os') ? { path: resolve(a.resolveDir, a.path), sideEffects: false } : undefined,
      );
    },
  };
  // Commands of a page's OS (contract/os-run.ts) load by themselves, with Chronolog's kernel, when one is run
  await build({
    entryPoints: [join(root, 'contract/os-run.ts')],
    outdir: sdk,
    outExtension: { '.js': '.mjs' },
    chunkNames: 'os-run-[hash]',
    splitting: true,
    bundle: true,
    format: 'esm',
    target: 'es2022',
    plugins: [pureChronologExternals],
  });
  const skippedContract = new Set(['tsconfig.json', 'engine.d.mts', 'testing.d.mts', 'signatures.ts', 'os-run.ts']);
  for (const file of readdirSync(join(root, 'contract'))) {
    if (skippedContract.has(file)) continue;
    const full = join(root, 'contract', file);
    if (file.endsWith('.ts') && !file.endsWith('.d.ts')) {
      const dest = join(sdk, file.slice(0, -'.ts'.length) + '.mjs');
      writeFileSync(dest, transpileTsToMjs(full, code => osModules(code, './')));
    } else if (file.endsWith('.d.mts') || file.endsWith('.json')) {
      const content = readFileSync(full, 'utf8');
      writeFileSync(join(sdk, file), file.endsWith('.d.mts') ? rewriteRelativeToMjs(content) : content);
    }
  }
  // Broadcast verification is part of the ordinary SDK/browser contract. Inline only
  // the portable ML-DSA primitive so SDK consumers need no separate crypto package.
  const broadcasts = await build({
    entryPoints: [join(root, 'contract/broadcasts.ts')],
    outfile: join(sdk, 'broadcasts.mjs'),
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    metafile: true,
  });
  if (Object.values(broadcasts.metafile.outputs).some(module => module.imports.length)) {
    throw new Error('SDK broadcast signing must be a standalone portable module');
  }
  writeFileSync(
    join(sdk, 'onboarding.mjs'),
    readFileSync(join(sdk, 'onboarding.mjs'), 'utf8').replace('const RELEASE_SOURCE = "unbuilt";', `const RELEASE_SOURCE = "${releaseSource}";`).replace("const RELEASE_SOURCE = 'unbuilt';", `const RELEASE_SOURCE = '${releaseSource}';`),
  );
  mkdirSync(join(sdk, 'session'), { recursive: true });
  for (const file of readdirSync(join(root, 'session'))) {
    const full = join(root, 'session', file);
    if (file.endsWith('.ts') && !file.endsWith('.d.ts')) {
      const dest = join(sdk, 'session', file.slice(0, -'.ts'.length) + '.mjs');
      const source = transpileTsToMjs(full, code =>
        osModules(
          code
            .replaceAll("'../contract/", "'../")
            .replaceAll('"../contract/', '"../')
            .replaceAll(/(['"])@chronolog\/wasm-os\/preview\1/gu, '$1./wasm-os-preview.mjs$1'),
          '../',
        ),
      );
      writeFileSync(dest, source);
    } else if (file.endsWith('.d.mts')) {
      const content = rewriteRelativeToMjs(readFileSync(full, 'utf8'))
        .replaceAll("'../contract/", "'../")
        .replaceAll('"../contract/', '"../');
      writeFileSync(join(sdk, 'session', file), content);
    }
  }
  // The OS preview reader comes from the same package, bundled for SDK consumers, who do not install the OS.
  await build({
    stdin: { contents: "export { readPreviewTree } from '@chronolog/wasm-os/preview';", resolveDir: root },
    outfile: join(sdk, 'session/wasm-os-preview.mjs'),
    bundle: true,
    format: 'esm',
    external: ['@chronolog/peer-session', '@chronolog/peer-session/*'],
    target: 'es2022',
  });
  // The relay client, complete but for Chronolog's session: SDK consumers do not install @chronolog/crypto. Written over the plain copy from above
  await build({
    entryPoints: [join(root, 'session/relay-path.ts')],
    outfile: join(sdk, 'session/relay-path.mjs'),
    bundle: true,
    platform: 'browser',
    format: 'esm',
    external: ['@chronolog/peer-session', '@chronolog/peer-session/*'],
    target: 'es2022',
  });
  writeJson(join(sdk, 'package.json'), {
    name: '@tendriller/core',
    version: CORE_RELEASE,
    type: 'module',
    description: 'Tendriller page-host client and owned application session contract',
    exports: {
      '.': { types: './client.d.mts', default: './client.mjs' },
      './setup': { types: './setup.d.mts', default: './setup.mjs' },
      './authority': { types: './authority.d.mts', default: './authority.mjs' },
      './codec': { types: './codec.d.mts', default: './codec.mjs' },
      './principal': { types: './principal.d.mts', default: './principal.mjs' },
      './agent-routing': { types: './agent-routing.d.mts', default: './agent-routing.mjs' },
      './browser-forks': { types: './session/browser-forks.d.mts', default: './session/browser-forks.mjs' },
      './source': { types: './source.d.mts', default: './source.mjs' },
      './upstream': { types: './session/upstream.d.mts', default: './session/upstream.mjs' },
      './source-tools': { types: './source-tools.d.mts', default: './source-tools.mjs' },
      './source-upstreams': { types: './source-upstreams.d.mts', default: './source-upstreams.mjs' },
      './publication': { types: './session/publication.d.mts', default: './session/publication.mjs' },
      './release-url': './session/release-url.mjs',
      './private-publication': { types: './private-publication.d.mts', default: './private-publication.mjs' },
      './private-publication-pure': { types: './private-publication-pure.d.mts', default: './private-publication-pure.mjs' },
      './broadcasts': { types: './broadcasts.d.mts', default: './broadcasts.mjs' },
      './key-envelope': { types: './key-envelope.d.mts', default: './key-envelope.mjs' },
      './page-template': { types: './page-template.d.mts', default: './page-template.mjs' },
      './owner-links': { types: './owner-links.d.mts', default: './owner-links.mjs' },
      './page-export': { types: './page-export.d.mts', default: './page-export.mjs' },
      './connections': { types: './connections.d.mts', default: './connections.mjs' },
      './contract': { types: './index.d.mts', default: './index.mjs' },
      './onboarding': { types: './onboarding.d.mts', default: './onboarding.mjs' },
      './browser': { types: './browser.d.mts' },
      './voice': { types: './voice.d.mts' },
      './limits': { types: './limits.d.mts', default: './limits.mjs' },
      './application': { types: './application.d.mts', default: './application.mjs' },
      './tendril-commands': { types: './tendril-commands.d.mts', default: './tendril-commands.mjs' },
      './os-tendril': { types: './os-tendril.d.mts', default: './os-tendril.mjs' },
      './os-tendril-package': './session/os-tendril-package.mjs',
      './tendril-device': { types: './tendril-device.d.mts', default: './tendril-device.mjs' },
      './command-line': { types: './command-line.d.mts', default: './command-line.mjs' },
      './page-shell': { types: './page-shell.d.mts', default: './page-shell.mjs' },
      './page-tools': { types: './page-tools.d.mts', default: './page-tools.mjs' },
      './history-events': { types: './history-events.d.mts', default: './history-events.mjs' },
      './signals': { types: './signals.d.mts', default: './signals.mjs' },
      './archive': { types: './archive.d.mts', default: './archive.mjs' },
      './release-verify': { types: './release-verify.d.mts', default: './release-verify.mjs' },
      './platform-manifest': { types: './platform-manifest.d.mts', default: './platform-manifest.mjs' },
      './platform-release': { types: './platform-release.d.mts', default: './platform-release.mjs' },
      './platform-scripts': { types: './platform-scripts.d.mts', default: './platform-scripts.mjs' },
      './probe': { types: './transport-probe.d.mts', default: './transport-probe.mjs' },
      './serverless': { types: './serverless.d.mts', default: './serverless.mjs' },
      './browser-owner': { types: './session/browser.d.mts', default: './session/browser.mjs' },
      './worker-owner': { types: './session/worker.d.mts', default: './session/worker.mjs' },
      './log-page': './session/log-page.mjs',
      './log-tendril': './session/log-tendril.mjs',
      './log-forks': { types: './session/log-forks.d.mts', default: './session/log-forks.mjs' },
      './log-builtins': { types: './session/log-builtins.d.mts', default: './session/log-builtins.mjs' },
      './log-public-reader': { types: './session/log-public-reader.d.mts', default: './session/log-public-reader.mjs' },
      './relay-path': { types: './session/relay-path.d.mts', default: './session/relay-path.mjs' },
      './log-public-source': { types: './session/log-public-source.d.mts', default: './session/log-public-source.mjs' },
      './log-admission': { types: './session/log-admission.d.mts', default: './session/log-admission.mjs' },
      './log-groups': './session/log-groups.mjs',
      './log-peers': { types: './session/log-peers.d.mts', default: './session/log-peers.mjs' },
      './presence': { types: './session/presence.d.mts', default: './session/presence.mjs' },
      './log-home': './session/log-home.mjs',
      './log-home-facets': './session/log-home-facets.mjs',
      './home-link': './session/home-link.mjs',
      './home-signin': './session/home-signin.mjs',
      './page-session': './session/page-session.mjs',
      './page-notices': './session/page-notices.mjs',
      './refused-writes': './refused-writes.mjs',
      './tool-discovery': './session/tool-discovery.mjs',
      './feedback': { types: './feedback.d.mts', default: './feedback.mjs' },
      './agent-listen': { types: './agent-listen.d.mts', default: './agent-listen.mjs' },
      './page-mcp': { types: './page-mcp.d.mts', default: './page-mcp.mjs' },
      './sandbox-build': './session/sandbox-build.mjs',
      './sandbox-package': { types: './sandbox-package.d.mts', default: './sandbox-package.mjs' },
      './pkg-store': './pkg-store.mjs',
      './build-provenance': './build-provenance.mjs',
      './proc-debugger': './proc-debugger.mjs',
      './os-bridge': './session/os-bridge.mjs',
      './os-run': './os-run.mjs',
      './view-protocol': './view-protocol.mjs',
      './native-owner': { types: './session/native.d.mts', default: './session/native.mjs' },
      './ipc': { types: './session/ipc.d.mts', default: './session/ipc.mjs' },
      './transport-diagnostics': { types: './session/transport-diagnostics.d.mts', default: './session/transport-diagnostics.mjs' },
      './diagnostics': { types: './session/diagnostics.d.mts', default: './session/diagnostics.mjs' },
      './timeline': { types: './session/timeline.d.mts', default: './session/timeline.mjs' },
      './tunnel': { types: './session/tunnel.d.mts', default: './session/tunnel.mjs' },
      './publication-blobs': { types: './session/publication-blobs.d.mts', default: './session/publication-blobs.mjs' },
      './schema': './v3.json',
    },
    peerDependencies: { '@chronolog/peer-session': '*', '@types/node': '*' },
    peerDependenciesMeta: { '@chronolog/peer-session': { optional: true }, '@types/node': { optional: true } },
    tendriller: { contract: CONTRACT_VERSION, sourceCommit: releaseSource },
  });
  // Build standalone @tendriller/kit package from docs/tutorial/shared/ + built-in starter templates
  // (never imported by server/ or runtime/). Including templates/ makes the standalone SEA binary
  // and npm workspaces without copied templates/ fully self-contained.
  copyAndTranspileTree(join(root, 'docs/tutorial/shared'), kit);
  // Pre-bundle xterm-terminal (inlining @xterm/xterm, @xterm/addon-fit, and xterm.css) into a
  // self-contained zero-dependency ESM module so workspaces and on-sandbox builds need no xterm install.
  await build({
    entryPoints: [join(root, 'docs/tutorial/shared/helpers/xterm-terminal.ts')],
    outfile: join(kit, 'helpers/xterm-terminal.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: !watching && !process.env.NO_MINIFY,
    loader: { '.css': 'text' },
    logLevel: 'warning',
  });
  // Pre-bundle code-editor (CodeMirror 6 + JS/TS/JSX, Markdown, SQL) into a self-contained
  // zero-dependency ESM module so workspaces and on-sandbox builds get SOTA syntax editing.
  await build({
    entryPoints: [join(root, 'docs/tutorial/shared/helpers/code-editor.ts')],
    outfile: join(kit, 'helpers/code-editor.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: !watching && !process.env.NO_MINIFY,
    loader: { '.css': 'text' },
    logLevel: 'warning',
  });
  // Built-in templates shipped inside `node_modules/@tendriller/kit/templates/` must be runnable
  // ESM (`.mjs`), because Node 24 refuses built-in type stripping for `.ts` files under `node_modules/`.
  const copyKitTemplateFile = (source: string, destination: string): void => {
    if (source.endsWith('.ts') && !source.endsWith('.d.ts')) {
      const mjsDest = destination.slice(0, -'.ts'.length) + '.mjs';
      mkdirSync(dirname(mjsDest), { recursive: true });
      writeFileSync(mjsDest, transpileTsToMjs(source));
    } else if (destination.endsWith('/tendril.json') || destination.endsWith('\\tendril.json')) {
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, readFileSync(source, 'utf8').replace(/"([^"]+)\.ts"/gu, '"$1.mjs"'));
    } else if (source.endsWith('.d.mts') || source.endsWith('.d.ts')) {
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, rewriteRelativeToMjs(readFileSync(source, 'utf8')));
    } else {
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(source, destination);
    }
  };
  for (const file of TUTORIAL_FILES) {
    if (!file.startsWith('templates/')) continue;
    copyKitTemplateFile(tutorialSource(root, file), join(kit, file));
  }
  // Ship the compiler & Wasm OS runtime once with the kit from `@chronolog/wasm-os`
  // (with explicit `TENDRIL_SANDBOX_ROOT` or sibling checkout override for local dev).
  const wasmOsSource = resolveWasmOsDir({ workspaceRoot: root });

  for (const file of ['domain.ts', 'index.html', 'page.ts', 'processes.ts', 'template.json', 'tendril.json']) {
    copyKitTemplateFile(join(root, 'docs/tutorial/templates/commons', file), join(kit, 'templates/commons', file));
  }
  // The verified templates have their proved apps with them, which the first-app download needn't carry
  for (const name of ['verified-board', 'verified-money']) cpSync(join(root, 'docs/tutorial/templates', name), join(kit, 'templates', name), { recursive: true });
  // Ship desktop template code, visual assets & core metadata in @tendriller/kit without embedding
  // the multi-megabyte game payloads (puzzles, NetHack; stored separately in docs/tutorial/templates/desktop-assets/).
  const DESKTOP_KIT_ASSETS = new Set([
    'template.json',
    'tendril.json',
    'fifteen.json',
    'chronolog-icon.png',
    'chronolog-os.webp',
    'wallpaper-light.webp',
    'wallpaper-dark.webp',
    'notebook.json',
    'AGENTS.md',
    'desktop-agent.json',
  ]);
  const desktopSourceDir = join(root, 'docs/tutorial/templates/desktop');
  const desktopAssetsDir = join(root, 'docs/tutorial/templates/desktop-assets');
  const desktopEntries = readdirSync(desktopSourceDir).sort();
  for (const file of desktopEntries.filter(f => (/\.(?:ts|d\.mts|mjs|html)$/u.test(f) && f !== 'desktop-assets.ts') || DESKTOP_KIT_ASSETS.has(f))) {
    copyKitTemplateFile(join(desktopSourceDir, file), join(kit, 'templates/desktop', file));
  }
  // Emit a content-addressed manifest for all externalized desktop JSON payloads (NetHack,
  // Chess, 40 Puzzles) so kit-built and self-hosted pages load them
  // from the host's immutable R2 store (`/_tendril/assets/<sha256>/<name>`) with SHA-256 checks.
  const externalDesktopAssets: Record<string, { sha256: string; size: number; etag: string }> = {};
  const externalAssetFiles = existsSync(desktopAssetsDir)
    ? readdirSync(desktopAssetsDir).filter(f => f.endsWith('.json')).sort()
    : desktopEntries.filter(f => f.endsWith('.json') && !DESKTOP_KIT_ASSETS.has(f));
  const externalSourceRoot = existsSync(desktopAssetsDir) ? desktopAssetsDir : desktopSourceDir;
  for (const file of externalAssetFiles) {
    const bytes = readFileSync(join(externalSourceRoot, file));
    externalDesktopAssets[file] = {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
      etag: createHash('md5').update(bytes).digest('hex'),
    };
  }
  // Each app pack's own digest, inline and external: what the window manager opens an app by
  const packDigests: Record<string, string> = {};
  for (const directory of [desktopSourceDir, externalSourceRoot]) {
    for (const file of readdirSync(directory).filter(f => f.endsWith('.json')).sort()) {
      const { digest } = JSON.parse(readFileSync(join(directory, file), 'utf8')) as { digest?: unknown };
      if (typeof digest === 'string') packDigests[file.slice(0, -'.json'.length)] = digest;
    }
  }
  writeFileSync(
    join(kit, 'templates/desktop/desktop-assets.mjs'),
    `// Generated by scripts/build.ts: content-addressed external desktop assets retained in R2 (/_tendril/assets/<sha256>/<name>).\n` +
      `export const EXTERNAL_DESKTOP_ASSETS = Object.freeze(${JSON.stringify(externalDesktopAssets, null, 2)});\n` +
      `export const DESKTOP_PACK_DIGESTS = Object.freeze(${JSON.stringify(packDigests, null, 2)});\n`,
  );
  for (const artifact of [
    'chronolog-shell.wasm',
    'tendril-build.wasm',
    'js.wasm',
    'rg.wasm',
    'fd.wasm',
    'chronolog-tools.wasm',
    'chronolog-tools.continuation.wasm',
    'chronolog-tools.continuation.json',
    'tree-sitter.wasm',
    'wasm-tools.wasm',
    'wcc.wasm',
    'wcc.lib.zip',
    'pi.continuation.wasm',
    'pi.continuation.json',
    // The Desktop's live games, each with its package (its program's files and licences)
    'freedoom.continuation.wasm',
    'freedoom.continuation.json',
    'life.continuation.wasm',
    'life.continuation.json',
    'life.lib.zip',
  ]) {
    const src = resolveWasmArtifact(artifact, { workspaceRoot: root });
    const destination = join(kit, 'wasm-os/artifacts', artifact);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(src, destination);
  }
  // Freedoom's files are 14 MB: a kit names them by their hash. The host has them with the release's kit
  // content (scripts/lib/os-images.ts), and a device fetches them when somebody presses Play
  const { appPackageHash } = await import('../docs/tutorial/shared/helpers/kit-content.ts');
  const freedoomFiles = resolveWasmArtifact('freedoom.lib.zip', { workspaceRoot: root });
  writeJson(join(kit, 'wasm-os/artifacts/freedoom.lib.json'), {
    hash: await appPackageHash(new Uint8Array(readFileSync(freedoomFiles))),
    // The program is GPL-2.0: where its source and licence are
    archive: `@chronolog/wasm-os-apps@${(JSON.parse(readFileSync(resolve(dirname(freedoomFiles), '../package.json'), 'utf8')) as { version: string }).version}/artifacts/freedoom.lib.zip`,
  });
  installKitWasmOs(kit, wasmOsSource);
  // Ship the shared-browser view and topic from the public @chronolog/browser package.
  // A user's workspace installs the kit, so Desktop and call pages build without a separate install.
  installKitSharedBrowser(kit, join(root, 'node_modules/@chronolog/browser'));
  // Inside @tendriller/kit (and standalone SEA binaries without separate @chronolog/wasm-os-tools),
  // bundled artifacts live under ../artifacts/ alongside wasm-os/dist/ (or wasm-os/src/).
  const kitOptionalArtifacts = ['wasm-os/dist/optional-artifacts.js', 'wasm-os/dist/optional-artifacts.mjs', 'wasm-os/src/optional-artifacts.mjs']
    .map(candidate => join(kit, candidate))
    .find(existsSync);
  if (!kitOptionalArtifacts) throw new Error('Missing kit wasm-os optional-artifacts module');
  const beforeOpt = readFileSync(kitOptionalArtifacts, 'utf8');
  const afterOpt = beforeOpt.replace(
    /return resolve\(import\.meta\.dirname,\s*['"]\.\.['"],\s*['"]\.\.['"],\s*companion,\s*['"]artifacts['"],\s*file\)/u,
    "const bundled = resolve(import.meta.dirname, '..', 'artifacts', file); return existsSync(bundled) ? bundled : resolve(import.meta.dirname, '..', '..', companion, 'artifacts', file)",
  );
  if (afterOpt === beforeOpt) throw new Error(`Failed to patch bundled artifact fallback in ${kitOptionalArtifacts}`);
  writeFileSync(kitOptionalArtifacts, afterOpt);
  // Rewrite any `@chronolog/wasm-os/<subpath>` imports in bundled kit helpers to
  // the kit's own `../wasm-os/<target>` copy so standalone starter kits work without
  // `@chronolog/wasm-os` installed separately in the consumer workspace.
  const wasmOsPkg = JSON.parse(readFileSync(join(kit, 'wasm-os/package.json'), 'utf8')) as {
    exports?: Record<string, string | { default?: string }>;
  };
  const wasmOsExports = Object.entries(wasmOsPkg.exports ?? {})
    .map(([subpath, target]) => [subpath, typeof target === 'string' ? target : target.default] as const)
    .map(([subpath, target]) => [
      subpath === '.' ? '@chronolog/wasm-os' : `@chronolog/wasm-os/${subpath.slice(2)}`,
      `../wasm-os/${(exportFile(target) as string).slice(2)}`,
    ] as const)
    .sort((a, b) => b[0].length - a[0].length);
  const kitHelpersDir = join(kit, 'helpers');
  for (const file of readdirSync(kitHelpersDir)) {
    if (!file.endsWith('.mjs')) continue;
    const full = join(kitHelpersDir, file);
    const before = readFileSync(full, 'utf8');
    let after = before;
    for (const [spec, rel] of wasmOsExports) {
      after = after.replaceAll(`'${spec}'`, `'${rel}'`).replaceAll(`"${spec}"`, `"${rel}"`);
    }
    if (after !== before) writeFileSync(full, after);
  }
  writePackageTypes({ root, sdk, kit });
  writeEntryTypes({ root, sdk, project: 'runtime/tsconfig.types.json', source: 'runtime/src', entries: ['kernel.d.ts', 'voice/index.d.ts'], out: runtime });
  const sdkManifest = JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8')) as {
    exports: Record<string, string | { types?: string; default?: string }>;
    [key: string]: unknown;
  };
  writeJson(join(sdk, 'package.json'), { ...sdkManifest, exports: typedExports(sdk, sdkManifest.exports) });
  writeJson(join(kit, 'package.json'), {
    name: '@tendriller/kit',
    version: CORE_RELEASE,
    type: 'module',
    description: 'Versioned UI, worker, media, build helpers and starter templates for self-hosted Tendriller pages',
    exports: typedExports(kit, {
      '.': './index.mjs',
      './package.json': './package.json',
      './starter-bar': './ui/public-starter-bar.mjs',
      './publish': './publish.mjs',
      './native-page': './native-page.mjs',
      './connection': './connection.mjs',
      './connect-view': './connect-view.mjs',
      './local': './local.mjs',
      './participant-lifecycle': './participant-lifecycle.mjs',
      './cli-lifetime': './cli-lifetime.mjs',
      './helpers/*': './helpers/*.mjs',
      './ui/*': './ui/*.mjs',
      './media/*': './media/*.mjs',
      './observation/*': './observation/*.mjs',
    }),
    peerDependencies: { '@tendriller/core': CORE_RELEASE, '@chronolog/peer-session': '*' },
    peerDependenciesMeta: { '@chronolog/peer-session': { optional: true } },
    tendriller: { contract: CONTRACT_VERSION, sourceCommit: releaseSource },
  });
  for (const [name, directory] of [['sdk', sdk], ['runtime', runtime], ['kit', kit]] as const) {
    const result = (JSON.parse(
      execFileSync('npm', ['pack', '--json', '--pack-destination', dist], { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    ) as [{ filename: string }])[0];
    const target = join(dist, `tendriller-${name}-${CORE_RELEASE}.tgz`);
    copyFileSync(join(dist, result.filename), target);
    if (join(dist, result.filename) !== target) rmSync(join(dist, result.filename));
  }
  linkBuiltPackages(root);
  // The repo's own CLI (tools/cli, which developers put on PATH and the session hooks run) resolves
  // @tendriller/core and @tendriller/runtime from tools/node_modules, installed as copies
  // (tools/.npmrc install-links). Refresh those copies here too: otherwise a change to contract/ runs
  // against the previous core until `npm run build:tools`, and every hook call fails on a missing export.
  for (const [name, directory] of [['core', sdk], ['runtime', runtime]] as const) {
    const installed = join(root, 'tools/node_modules/@tendriller', name);
    if (!existsSync(installed)) continue;
    rmSync(installed, { recursive: true, force: true });
    cpSync(directory, installed, { recursive: true });
  }
  // Build the compiled Home Tendril static bundle into server/public/_tendril/home-bundle/
  // sharing immutable runtime WASM chunks (`/_tendril/runtime/<id>/wasm/*`) so provisioned Homes
  // carry zero duplicated WASM bytes and zero docs/tutorial/ imports enter server/src/.
  await buildHomeBundle(sdk, kit, id);
  // Pre-bundle the shared browser Tendriller SDK ESM modules once per release into
  // server/public/_tendril/runtime/<id>/sdk/ (also aliased at /_tendril/sdk/*) so on-sandbox
  // `tendril-build.wasm` builds only compile user code (~1–10 KB) with zero local esbuild!
  const pageBoot = await buildSharedSdkBundle(sdk, kit, id);
  rmSync(join(out, '_tendril/starters'), { recursive: true, force: true });
  for (const name of ['agent.md', 'AGENTS.md', 'llms.txt']) copyFileSync(join(root, name), join(out, name));
  rmSync(join(out, 'application-inbox.html'), { force: true });

  for (const directory of ['docs', 'legal']) {
    const target = join(out, directory);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    for (const source of filesUnder(join(root, directory)).filter(
      path => /\.(md|html)$/.test(path) && !path.startsWith(join(root, 'docs/tutorial') + '/'),
    )) {
      const destination = join(target, relative(join(root, directory), source));
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(source, destination);
    }
  }
  mkdirSync(join(out, 'contract'), { recursive: true });
  copyFileSync(join(root, 'contract/v3.json'), join(out, 'contract/v3.json'));
  // Publish only the kit guide at a public documentation route. Tutorial sources stay private.
  copyFileSync(join(root, 'docs/tutorial/shared/ui/DESIGN.md'), join(out, 'docs/DESIGN.md'));
  buildOnboardingAssets(root, out);
  await buildVerifierPage(out);
  const platform = buildPlatformCodeManifest(out, id);
  // For browsers that check the code themselves: the WAICT manifest and the approval host's WEBCAT site
  const { waict, webcat } = browserIntegrity(root, platform.manifest);
  rmSync(join(out, '_tendril/waict'), { recursive: true, force: true });
  mkdirSync(dirname(join(out, waict.path)), { recursive: true });
  writeFileSync(join(out, waict.path), waict.body);
  writeJson(join(root, 'server/src/webcat-site.json'), webcat);
  writeJson(join(root, 'server/src/runtime-release.json'), {
    id,
    platformId: platform.sha256,
    waictPath: waict.path,
    version: CORE_RELEASE,
    features: RUNTIME_FEATURES,
    chronologSession,
    pageBoot,
    ...sharedRoots,
  });
  return manifest;
}

/**
 * Record the exact SHA-256 of every platform file the host serves (runtime assets, shared SDK
 * modules including the verified-page renderer/Worker/React/MUI, service worker,
 * outsider verifier, approval window, optional resources, and fixed inline scripts). Signed into the
 * Chronolog release log on release so CLI tools and browser extensions can verify served code.
 */
export function buildPlatformCodeManifest(publicDir: string, runtimeId: string) {
  const files: Record<string, PlatformFileRecord> = {};
  const addFile = (urlPath: string, diskPath: string, origins?: 'both' | 'page' | 'service'): void => {
    const data = readFileSync(diskPath);
    files[urlPath] = {
      sha256: sha256(data),
      size: data.length,
      type: contentType(diskPath),
      ...(origins && origins !== 'both' ? { origins } : {}),
    };
  };
  const runtimeDir = join(publicDir, '_tendril/runtime', runtimeId);
  const sdkDir = join(runtimeDir, 'sdk');
  for (const full of filesUnder(runtimeDir)) {
    if (full.endsWith('.br')) continue;
    const rel = relative(runtimeDir, full).replaceAll('\\', '/');
    if (rel.startsWith('sdk/')) continue;
    addFile(`/_tendril/runtime/${runtimeId}/${rel}`, full, 'both');
  }
  for (const full of filesUnder(sdkDir)) {
    if (full.endsWith('.br')) continue;
    const rel = relative(sdkDir, full).replaceAll('\\', '/');
    addFile(`/_tendril/sdk/${rel}`, full, 'both');
  }
  addFile('/_tendril/sw.js', join(publicDir, '_tendril/sw.js'), 'page');
  const verifyDir = join(publicDir, 'verify');
  for (const full of filesUnder(verifyDir)) {
    const rel = relative(verifyDir, full).replaceAll('\\', '/');
    addFile(rel === 'index.html' ? '/verify/' : `/verify/${rel}`, full, 'service');
  }
  const approval = join(publicDir, APPROVAL_PATH);
  mkdirSync(dirname(approval), { recursive: true });
  writeFileSync(approval, APPROVAL_DOCUMENT);
  // Its path has no extension to tell the type by
  files[APPROVAL_PATH] = { sha256: sha256(APPROVAL_DOCUMENT), size: Buffer.byteLength(APPROVAL_DOCUMENT), type: 'text/html; charset=utf-8', origins: 'service' };
  const optionalResources: Record<string, PlatformFileRecord> = {};
  for (const res of RUNTIME_RESOURCES) {
    const urlPath = res.url.startsWith('/') ? res.url : `/${res.url}`;
    optionalResources[urlPath] = { sha256: res.sha256, size: res.size, type: res.type, origins: 'page' };
  }
  const built = buildPlatformManifest({
    version: CORE_RELEASE,
    contract: CONTRACT_VERSION,
    sourceCommit: releaseSource,
    runtimeId,
    inlineScripts: inlineScriptDigests(PLATFORM_INLINE_SCRIPTS),
    aliases: { [`/_tendril/runtime/${runtimeId}/sdk/`]: '/_tendril/sdk/' },
    files,
    optionalResources,
  });
  writeFileSync(join(publicDir, '_tendril/platform-manifest.json'), built.text);
  writeFileSync(join(dist, 'platform-manifest.json'), built.text);
  return built;
}

/**
 * The static outsider verifier at `/verify/` (verifier/): one page and its bundle, with the QuickJS,
 * SQLite-CAS and pinned sequence verifier WASM beside it. It verifies in the visitor's browser;
 * the service only serves these files. Page hosts serve the same verifier bytes at
 * `/_tendril/sequence-verifier.wasm` for page Workers that receive proofs.
 */
export async function buildVerifierPage(publicDir: string): Promise<void> {
  const target = join(publicDir, 'verify');
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  await build({
    entryPoints: [join(root, 'verifier/verifier.ts')],
    outdir: target,
    entryNames: '[name]',
    assetNames: '[name]-[hash]',
    outExtension: { '.js': '.mjs' },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: !watching && !process.env.NO_MINIFY,
    loader: { '.wasm': 'file' },
    plugins: [noContinuationCompiler],
    logLevel: 'warning',
  });
  assertNoCompiler([target], root);
  copyFileSync(join(root, 'verifier/index.html'), join(target, 'index.html'));
}

export async function buildHomeBundle(sdkDir: string, kitDir: string, runtimeId: string): Promise<void> {
  const homeSrc = join(root, 'docs/tutorial/templates/home');
  const homeOut = join(out, '_tendril/home-bundle');
  rmSync(homeOut, { recursive: true, force: true });
  mkdirSync(homeOut, { recursive: true });
  const sdkPkg = JSON.parse(readFileSync(join(sdkDir, 'package.json'), 'utf8'));
  const kitPkg = JSON.parse(readFileSync(join(kitDir, 'package.json'), 'utf8'));
  // Keep the browser's lazy routes and shared device session as publication files.
  // Other dependency-internal dynamic imports stay bundled (every file costs a host reservation).
  const homeModules = ['first-run', 'dashboard', 'connect-arrival', 'signin-arrival', 'home-session'];
  const homeImports = new Set(homeModules.flatMap(name => [`./${name}.ts`, `./${name}.mjs`]));
  const tendrilManifest = JSON.parse(readFileSync(join(homeSrc, 'tendril.json'), 'utf8')) as {
    worker?: unknown;
    groups?: Record<string, unknown>;
  };
  const homeWorkerOpts =
    tendrilManifest.worker && typeof tendrilManifest.worker === 'object' && !Array.isArray(tendrilManifest.worker)
      ? tendrilManifest.worker
      : {};
  const homeDisabledWorkerImports = new Set([
    './local-sandbox.ts', './local-sandbox.mjs',
    './os-tools-worker.ts', './os-tools-worker.mjs',
    './browser-os-setup.ts', './browser-os-setup.mjs',
  ]);
  const sdkImportmap = buildSdkImportmap('/_tendril/sdk');
  const homeNodePackages: Plugin = {
    name: 'tendriller-home-node-packages',
    setup(builder) {
      builder.onResolve({ filter: /^@tendriller\/(core|kit)(\/.*)?$/ }, args => {
        const isCore = args.path.startsWith('@tendriller/core');
        const rest = args.path.slice(isCore ? '@tendriller/core'.length : '@tendriller/kit'.length).replace(/^\//, '');
        const resolved = resolvePackageExport(isCore ? sdkDir : kitDir, isCore ? sdkPkg : kitPkg, rest);
        return resolved ? { path: resolved } : undefined;
      });
    },
  };
  const tendrillerPackages: Plugin = {
    name: 'tendriller-packages',
    setup(builder) {
      builder.onResolve({ filter: /^\.\/.*\.(?:ts|mjs)$/ }, args => {
        if (args.resolveDir === homeSrc && homeImports.has(args.path)) {
          return { path: args.path.replace(/\.ts$/u, '.mjs'), external: true };
        }
        // Home declares `sandbox: false` and `worker: { home: true }` (no localSandbox / osTools / browser-os-setup).
        if (args.kind === 'dynamic-import' && homeDisabledWorkerImports.has(args.path) && args.importer.includes('page-worker')) {
          return { path: args.path, namespace: 'home-disabled-worker' };
        }
        return undefined;
      });
      builder.onLoad({ filter: /.*/, namespace: 'home-disabled-worker' }, args => ({
        contents: `throw new Error(${JSON.stringify(`${args.path} is not enabled on Personal Home`)});`,
        loader: 'js',
      }));
      // Share the pre-bundled, Brotli-11 compressed `/_tendril/sdk/*` modules (identical to
      // regular & encrypted Tendril pages) instead of duplicating ~10 MB / 234 ungrouped chunks
      // into every Personal Home's publication.
      builder.onResolve({ filter: /^(?:@tendriller\/(?:core|kit)|@chronolog\/(?:peer-session|wasm-os|browser))(?:\/.*)?$/ }, args => {
        if (Object.hasOwn(sdkImportmap, args.path)) {
          return { path: sdkImportmap[args.path]!, external: true };
        }
        return undefined;
      });
      builder.onResolve({ filter: /^@chronolog\/peer-session\/sqlite-cas\.wasm$/ }, () => ({ path: 'shared-sqlite-wasm', namespace: 'runtime-wasm' }));
      builder.onResolve({ filter: /^@chronolog\/peer-session\/zk-seat\.wasm$/ }, () => ({ path: 'shared-zk-seat-wasm', namespace: 'runtime-wasm' }));
      builder.onResolve({ filter: /^@chronolog\/peer-session\/quickjs\.wasm$/ }, () => ({ path: 'shared-qjs-wasm', namespace: 'runtime-wasm' }));
      builder.onLoad({ filter: /^shared-sqlite-wasm$/, namespace: 'runtime-wasm' }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/sqlite-cas.wasm`)};`,
        loader: 'js',
      }));
      builder.onLoad({ filter: /^shared-zk-seat-wasm$/, namespace: 'runtime-wasm' }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/zk-seat.wasm`)};`,
        loader: 'js',
      }));
      builder.onLoad({ filter: /^shared-qjs-wasm$/, namespace: 'runtime-wasm' }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/quickjs-ng.wasm`)};`,
        loader: 'js',
      }));
      builder.onResolve({ filter: /^virtual:home-worker$/ }, () => ({ path: 'virtual:home-worker', namespace: 'home-virt' }));
      builder.onLoad({ filter: /^virtual:home-worker$/, namespace: 'home-virt' }, () => ({
        contents: `import { servePageWorker } from '@tendriller/kit/helpers/page-worker';\nimport { definition, groups, imports, topics } from './domain.ts';\nservePageWorker({ definition, imports, topics, groups, ...${JSON.stringify(homeWorkerOpts)} });\n`,
        loader: 'ts',
        resolveDir: homeSrc,
      }));
      builder.onResolve({ filter: /^@tendriller\/(core|kit)(\/.*)?$/ }, args => {
        const isCore = args.path.startsWith('@tendriller/core');
        const rest = args.path.slice(isCore ? '@tendriller/core'.length : '@tendriller/kit'.length).replace(/^\//, '');
        const resolved = resolvePackageExport(isCore ? sdkDir : kitDir, isCore ? sdkPkg : kitPkg, rest);
        return resolved ? { path: resolved } : undefined;
      });
    },
  };
  const browserNodeStub: Plugin = {
    name: 'home-browser-node-stub',
    setup(builder) {
      builder.onResolve({ filter: /^node:/ }, args => ({ path: args.path, namespace: 'browser-node-stub' }));
      builder.onLoad({ filter: /.*/, namespace: 'browser-node-stub' }, args => ({
        contents: `export default undefined; export const Worker = undefined; export const readFile = async () => { throw new Error(${JSON.stringify(`${args.path} is unavailable in the browser`)}); }; export const createRequire = () => { throw new Error(${JSON.stringify(`${args.path} is unavailable in the browser`)}); };`,
        loader: 'js',
      }));
    },
  };
  const homeBuilt = await build({
    entryPoints: {
      page: join(homeSrc, 'page.ts'),
      worker: 'virtual:home-worker',
      ...Object.fromEntries(homeModules.map(name => [name, join(homeSrc, name + '.ts')])),
    },
    outdir: homeOut,
    bundle: true,
    format: 'esm',
    splitting: true,
    chunkNames: 'chunks/[name]-[hash]',
    minify: true,
    target: 'es2022',
    entryNames: '[name]',
    outExtension: { '.js': '.mjs' },
    assetNames: '[name]-[hash]',
    loader: { '.wasm': 'file' },
    metafile: true,
    plugins: [tendrillerPackages, browserNodeStub, noContinuationCompiler],
    logLevel: 'silent',
  });
  // Coalesce esbuild's micro-chunks so Personal Home provisioning stores & browsers fetch far fewer files.
  const homeEntries = ['page.mjs', 'worker.mjs', ...homeModules.map(name => `${name}.mjs`)];
  const homeChunkFiles = Object.keys((homeBuilt.metafile as Metafile).outputs)
    .map(path => relative(homeOut, resolve(path)).replaceAll('\\', '/'))
    .filter(path => path.endsWith('.mjs') && !homeEntries.includes(path));
  if (homeChunkFiles.length > 0) {
    mkdirSync(join(homeOut, 'chunks'), { recursive: true });
    await groupChunks({
      directory: homeOut,
      entries: homeEntries,
      chunks: homeChunkFiles,
      roots: [
        ['page.mjs', 'home-session.mjs'],
        ['worker.mjs'],
        ['first-run.mjs'],
        ['dashboard.mjs'],
        ['connect-arrival.mjs'],
        ['signin-arrival.mjs'],
      ],
      minify: true,
    });
  }
  const staticClosure = (start: string[]): string[] => {
    const seen = new Set(start);
    const ordered = [...start];
    for (let i = 0; i < ordered.length; i++) {
      const file = ordered[i];
      if (!file) continue;
      const full = join(homeOut, file);
      if (!existsSync(full)) continue;
      const src = readFileSync(full, 'utf8');
      for (const m of src.matchAll(/\b(?:from|import)\s*["'](\.[^"']+\.mjs)["']/gu)) {
        const spec = m[1];
        if (!spec) continue;
        const next = posix.normalize(posix.join(posix.dirname(file), spec));
        if (!next.startsWith('..') && !seen.has(next) && existsSync(join(homeOut, next))) {
          seen.add(next);
          ordered.push(next);
        }
      }
    }
    return ordered;
  };
  // Preload the entry and session modules (and their shared chunks) alongside index.html.
  // Keep dashboard.mjs out of boot hints: first-run access setup must not fetch it when
  // redirecting to another page, and automatic signup preloads it at low priority after worker start.
  // Name quickjs WASM explicitly (excluding sqlite-cas.wasm so #unlock-page and #access-setup popups
  // never waste 413 KB downloading SQLite before returning a page secret).
  const homeBootModules = staticClosure(['page.mjs', 'home-session.mjs']);
  const homeWorkerModules = staticClosure(['worker.mjs']);
  const homeBootWasm = [`/_tendril/runtime/${runtimeId}/wasm/quickjs-ng.wasm`];
  const boot = pageBootHints(homeBootModules, { modules: homeWorkerModules, wasm: homeBootWasm });
  writeJson(join(homeOut, BOOT_HINTS_FILE), boot);
  const homeSdkPreloads = [
    '/_tendril/sdk/core-browser-owner.mjs',
    '/_tendril/sdk/kit-boot-fetch.mjs',
    '/_tendril/sdk/kit-browser-profile.mjs',
    '/_tendril/sdk/kit-page-storage.mjs',
    '/_tendril/sdk/kit-home-setup.mjs',
  ];
  const rawHomeHtml = readFileSync(join(homeSrc, 'index.html'), 'utf8').replace(
    '</head>',
    `
  <link rel="preload" href="./configuration.json" as="fetch">
  ${boot.modules.map(path => `<link rel="modulepreload" href="./${path}">`).join('\n  ')}
  ${homeSdkPreloads.map(href => `<link rel="modulepreload" href="${href}">`).join('\n  ')}
  <meta name="home-dashboard-module" content="./dashboard.mjs">
</head>`,
  );
  const stampedHomeHtml = releaseSource
    ? rawHomeHtml.replace('</head>', `  <meta name="tendriller-bundle-commit" content="${releaseSource}">\n</head>`)
    : rawHomeHtml;
  writeFileSync(join(homeOut, 'index.html'), stampedHomeHtml, 'utf8');
  const domainTmp = join(homeOut, `.domain-${process.pid}-${Date.now()}.mjs`);
  await build({
    entryPoints: [join(homeSrc, 'domain.ts')],
    outfile: domainTmp,
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    target: 'es2022',
    plugins: [homeNodePackages],
    logLevel: 'silent',
  });
  assertNoCompiler([homeOut], root);
  let domainMod: { imports?: Record<string, unknown>; topics?: Record<string, unknown> };
  try {
    domainMod = (await import(`${pathToFileURL(domainTmp).href}?t=${Date.now()}`)) as {
      imports?: Record<string, unknown>;
      topics?: Record<string, unknown>;
    };
  } finally {
    rmSync(domainTmp, { force: true });
  }
  writeJson(join(homeOut, 'definition.json'), {
    imports: domainMod.imports ?? {},
    topics: domainMod.topics ?? {},
    groups: tendrilManifest.groups ?? {},
  });
  const { computeBlobDagHash, computeCasHash, encodeTreeNode } = await import('@chronolog/peer-session/kernel');
  const treeEntries: Record<string, string> = Object.create(null);
  const staticFiles = filesUnder(homeOut)
    .map(p => relative(homeOut, p).replaceAll('\\', '/'))
    .filter(p => p !== 'manifest.json' && p !== 'definition.json')
    .map(rel => {
      const data = readFileSync(join(homeOut, rel));
      const ext = rel.slice(rel.lastIndexOf('.'));
      const type = ext === '.html' ? 'text/html; charset=utf-8' : contentType(rel);
      treeEntries[rel] = `cas:sha256-${computeBlobDagHash(data)}`;
      return { path: rel, type, size: data.length, sha256: sha256(data), blobRef: treeEntries[rel] };
    });
  const tree = encodeTreeNode({ format: 'chronolog-tree/v1', entries: treeEntries });
  const treeRoot = `cas:sha256-${computeCasHash(tree.bytes, tree.links)}`;
  const bundleHash = sha256(JSON.stringify(staticFiles.map(f => [f.path, f.sha256])));
  writeJson(join(homeOut, 'manifest.json'), {
    format: 'tendriller-home-bundle/v1',
    version: CORE_RELEASE,
    sourceCommit: releaseSource,
    bundleHash,
    treeRoot,
    entry: 'index.html',
    files: staticFiles,
    definition: 'definition.json',
  });
}

/**
 * Pre-bundle the shared Tendriller browser SDK (`@tendriller/core/*`, `@tendriller/kit/*`,
 * `@chronolog/peer-session/*`) once per release into `/_tendril/runtime/<id>/sdk/` with
 * code-splitting and shared `/_tendril/runtime/<id>/wasm/*.wasm` URLs.
 */
export async function buildSharedSdkBundle(sdkDir: string, kitDir: string, runtimeId: string): Promise<PageBootFiles> {
  const sdkOut = join(out, '_tendril/runtime', runtimeId, 'sdk');
  rmSync(sdkOut, { recursive: true, force: true });
  mkdirSync(sdkOut, { recursive: true });
  const sdkPkg = JSON.parse(readFileSync(join(sdkDir, 'package.json'), 'utf8'));
  const kitPkg = JSON.parse(readFileSync(join(kitDir, 'package.json'), 'utf8'));
  const sharedRuntimePlugin: Plugin = {
    name: 'tendriller-shared-sdk',
    setup(builder) {
      builder.onResolve({ filter: /^@chronolog\/peer-session\/sqlite-cas\.wasm$/ }, () => ({ path: 'shared-sqlite-wasm', namespace: 'runtime-wasm' }));
      builder.onResolve({ filter: /^@chronolog\/peer-session\/zk-seat\.wasm$/ }, () => ({ path: 'shared-zk-seat-wasm', namespace: 'runtime-wasm' }));
      builder.onResolve({ filter: /^@chronolog\/peer-session\/quickjs\.wasm$/ }, () => ({ path: 'shared-qjs-wasm', namespace: 'runtime-wasm' }));
      builder.onLoad({ filter: /^shared-sqlite-wasm$/, namespace: 'runtime-wasm' }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/sqlite-cas.wasm`)};`,
        loader: 'js',
      }));
      builder.onLoad({ filter: /^shared-zk-seat-wasm$/, namespace: 'runtime-wasm' }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/zk-seat.wasm`)};`,
        loader: 'js',
      }));
      builder.onLoad({ filter: /^shared-qjs-wasm$/, namespace: 'runtime-wasm' }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/quickjs-ng.wasm`)};`,
        loader: 'js',
      }));
      builder.onResolve({ filter: /^@tendriller\/(core|kit)(\/.*)?$/ }, args => {
        const isCore = args.path.startsWith('@tendriller/core');
        const rest = args.path.slice(isCore ? '@tendriller/core'.length : '@tendriller/kit'.length).replace(/^\//, '');
        const resolved = resolvePackageExport(isCore ? sdkDir : kitDir, isCore ? sdkPkg : kitPkg, rest);
        return resolved ? { path: resolved } : undefined;
      });
      // Browser-only bundle: stub optional guarded `node:*` imports (e.g. Chronolog's Node worker fallback).
      builder.onResolve({ filter: /^node:/ }, args => ({ path: args.path, namespace: 'browser-node-stub' }));
      builder.onLoad({ filter: /.*/, namespace: 'browser-node-stub' }, args => ({
        contents: `export default undefined; export const Worker = undefined; export const createRequire = () => { throw new Error(${JSON.stringify(`${args.path} is unavailable in the browser`)}); };`,
        loader: 'js',
      }));
    },
  };
  const peerSessionDir = join(root, 'node_modules/@chronolog/peer-session');
  const wasmOsDir = join(root, 'node_modules/@chronolog/wasm-os');
  const wasmOsPkg = JSON.parse(readFileSync(join(wasmOsDir, 'package.json'), 'utf8'));
  const sharedBrowserDir = join(root, 'node_modules/@chronolog/browser');
  const sharedBrowserPkg = JSON.parse(readFileSync(join(sharedBrowserDir, 'package.json'), 'utf8'));
  const entryMap = Object.fromEntries(
    SHARED_SDK_ENTRIES.map(([bundleName, , kind, subpath]) => {
      const resolved =
        kind === 'core'
          ? resolvePackageExport(sdkDir, sdkPkg, subpath as string)
          : kind === 'kit'
            ? resolvePackageExport(kitDir, kitPkg, subpath as string)
            : kind === 'wasm-os'
              ? resolvePackageExport(wasmOsDir, wasmOsPkg, subpath as string)
              : kind === 'browser'
                ? resolvePackageExport(sharedBrowserDir, sharedBrowserPkg, subpath as string)
                : join(peerSessionDir, subpath as string);
      if (!resolved) throw new Error(`Unresolved shared SDK entry "${bundleName}" (${kind}:${subpath}).`);
      return [bundleName, resolved];
    }),
  );
  const wasmOsStoppedEntry = resolvePackageExport(wasmOsDir, wasmOsPkg, 'stopped');
  // Loaded on demand and by few pages, and complete by themselves: no page's shared files are split for them
  const standaloneEntries = ['core-home-signin', 'chronolog-zk-seat', 'chronolog-approval'].filter(name => Object.hasOwn(entryMap, name));
  const isolatedEntries = new Set(['kit-verified-worker', ...standaloneEntries]);
  const sharedEntryMap = Object.fromEntries(Object.entries(entryMap).filter(([name]) => !isolatedEntries.has(name)));
  const sdkCommon = {
    outdir: sdkOut,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    splitting: true,
    minify: !watching && !process.env.NO_MINIFY,
    target: 'es2022',
    entryNames: '[name]',
    outExtension: { '.js': '.mjs' },
    plugins: [sharedRuntimePlugin, noContinuationCompiler],
    logLevel: 'warning',
  } satisfies BuildOptions;
  // Build the shared SDK entries (including `kit-private-shell` so encrypted boot shells share
  // `browser-owner`, `connection`, and `boot-fetch` with the decrypted page instead of duplicating
  // 57 KB br), and build `kit-verified-worker` in its own isolated pass.
  const [shared] = await Promise.all([
    build({
      ...sdkCommon,
      entryPoints: sharedEntryMap,
      chunkNames: 'chunks/[name]-[hash]',
      metafile: true,
    }),
    ...standaloneEntries.flatMap(name => {
      const entry = entryMap[name];
      return entry ? [build({ ...sdkCommon, entryPoints: { [name]: entry }, splitting: false })] : [];
    }),
    ...(wasmOsStoppedEntry
      ? [build({ ...sdkCommon, entryPoints: { 'wasm-os-stopped': wasmOsStoppedEntry }, splitting: false })]
      : []),
    ...(entryMap['kit-verified-worker']
      ? [
          build({
            ...sdkCommon,
            entryPoints: { 'kit-verified-worker': entryMap['kit-verified-worker'] },
            splitting: false,
            plugins: [
              {
                name: 'external-page-worker',
                setup(b) {
                  // `?own`: this origin's copy, which is all a verified page's policy runs; the host
                  // sends other imports of a shared module to the static origin (server/src/router.ts)
                  b.onResolve({ filter: /^\.\/page-worker\.(?:ts|mjs)$/ }, () => ({ path: './kit-page-worker.mjs?own', external: true }));
                },
              },
              ...sdkCommon.plugins,
            ],
          }),
        ]
      : []),
  ]);
  // Splitting leaves hundreds of small chunks; join those that pages load together.
  const entries = Object.keys(sharedEntryMap).map(name => `${name}.mjs`);
  const metaOutputs = (shared.metafile as Metafile).outputs;
  const allSharedChunks = Object.keys(metaOutputs)
    .map(path => relative(sdkOut, resolve(path)).replaceAll('\\', '/'))
    .filter(path => !entries.includes(path));
  const chunkMeta = new Map(
    Object.entries(metaOutputs).map(([outPath, meta]) => [
      relative(sdkOut, resolve(outPath)).replaceAll('\\', '/'),
      meta,
    ]),
  );
  // Group the page Worker's hot dynamic imports so cold opens don't pay ~18 serial RTTs across
  // Chronolog's `@chronolog-lazy` modules. `lazyRoots` only touches chunks NOT statically reached
  // by `roots`, so static page closures (`pageSizes`) stay unchanged.
  const workerSandboxChunks = allSharedChunks.filter(path =>
    /^chunks\/(?:sandbox|reducer-host-local|machine-provider|emscripten-module\.browser|ffi|quickjs(?:-ffi)?-[A-Z0-9]{8}|module-[A-Z0-9]{8})-/u.test(path),
  );
  const workerPeerMeshChunks = allSharedChunks.filter(path =>
    /^chunks\/log-peer-(?:mesh|facts)-/u.test(path),
  );
  const workerColdBootChunks = allSharedChunks.filter(path => {
    if (
      /^chunks\/(?:log-builtin-hints|log-session-authoring|log-session-checkpoints|log-content-probe|log-entrance|content|content-mirror|private-content|own-content|merkle-pages|private-publication)-/u.test(
        path,
      )
    ) {
      return true;
    }
    // The SQLite driver's chunk has a name of no meaning (`src-`) and a source path inside the published package, so
    // it is known by what it exports
    return chunkMeta.get(path)?.exports.includes('createSqliteCasDriver') ?? false;
  });
  if (!workerColdBootChunks.some(path => chunkMeta.get(path)?.exports.includes('createSqliteCasDriver')))
    throw Error('The SDK build has no chunk with the SQLite driver to preload');
  // Keep Home-delegation (`seats-between-logs`, `shown`, `authority-decides`), Home (`log-home`,
  // `log-home-guardians`, `log-home-removal`), and regular page recovery/device actions
  // (`log-recovery`, `log-session-member-code`, `device-acts`) in separate lazy buckets so regular
  // locked pages calling `recovery.status` never download Home/Vault/Guardian or delegation code.
  const workerDelegationChunks = allSharedChunks.filter(path =>
    /^chunks\/(?:seats-between-logs|shown|authority-decides|early-word|release-news|ordered-rules|own-votes|show-rows|tag-mail|protocol-step-journal|effect-delivery)-/u.test(path),
  );
  const workerHomeOnlyChunks = allSharedChunks.filter(path =>
    /^chunks\/(?:log-home|log-home-guardians|log-home-removal)-/u.test(path),
  );
  const workerDeviceActsChunks = allSharedChunks.filter(path =>
    /^chunks\/(?:log-recovery|log-session-member-code|log-session-recovery|log-host-list|device-acts)-/u.test(path),
  );
  const templateRoots = pageRoots(join(root, 'docs/tutorial/templates')).filter(group => group.length > 0);
  const grouped = await groupChunks({
    directory: sdkOut,
    entries,
    chunks: allSharedChunks,
    roots: templateRoots,
    // Keep QuickJS sandbox glue (`workerSandboxChunks`) apart from `wasm-os-browser.mjs` /
    // `kit-local-sandbox.mjs`, group the Worker's hot cold-boot dynamic chunks, and isolate
    // delegation, Home-only, and device-action chunks into their own lazy buckets without
    // fragmenting static page closures (`pageSizes`).
    lazyRoots: [
      workerSandboxChunks,
      ...['kit-local-sandbox.mjs', 'wasm-os-browser.mjs'].filter(f => entries.includes(f)).map(f => [f]),
      [...workerColdBootChunks, ...workerPeerMeshChunks],
      workerDelegationChunks,
      workerHomeOnlyChunks,
      workerDeviceActsChunks,
      // Only who asks over a relay loads it
      allSharedChunks.filter(path => /^chunks\/relay-path-/u.test(path)),
    ].filter(group => group.length > 0),
    aheadRoots: [...workerSandboxChunks, ...workerColdBootChunks],
    inlineLazy: true,
    minify: sdkCommon.minify,
  });
  if (process.env.CHUNK_DUMP) writeFileSync(process.env.CHUNK_DUMP, JSON.stringify(Object.fromEntries([...chunkMeta].map(([file, meta]) => [file, { group: grouped.groupPaths.get(file), inputs: Object.keys(meta.inputs), imports: meta.imports.map(i => [relative(sdkOut, resolve(i.path)), i.kind]) }]))));
  // Stream the Worker's cold-boot dynamic chunk groups as soon as `kit-page-worker.mjs` evaluates
  // (page Worker scope only — never reducer workers or main window), overlapping them with WASM
  // compilation and log bootstrap instead of serializing behind awaits.
  const workerPrewarmGroups = [...new Set(
    [...workerSandboxChunks, ...workerColdBootChunks]
      .map(chunk => grouped.groupPaths.get(chunk))
      .filter((path): path is string => typeof path === 'string'),
  )].sort();
  if (workerPrewarmGroups.length > 0 && entries.includes('kit-page-worker.mjs')) {
    const workerEntryPath = join(sdkOut, 'kit-page-worker.mjs');
    const prewarmImports = workerPrewarmGroups.map(p => `import(${JSON.stringify(`./${p}`)}).catch(()=>{})`).join(',');
    const prewarmSnippet = `\nif(typeof self!=="undefined"&&typeof document==="undefined"&&!(typeof self.name==="string"&&self.name.startsWith("chronolog-reducer:"))){${prewarmImports};}\n`;
    writeFileSync(workerEntryPath, readFileSync(workerEntryPath, 'utf8') + prewarmSnippet);
  }
  assertNoCompiler([sdkOut], root);
  const importmap = { imports: buildSdkImportmap('/_tendril/sdk') };
  writeJson(join(sdkOut, 'importmap.json'), importmap);
  // What saving for offline follows. The prover and checker are megabytes no page's boot takes.
  writeJson(join(sdkOut, 'graph.json'), await sdkGraph(sdkOut, /^chunks\/wasm-native-(?:prover|checker)-wasm-/u));
  // The files the host sends compressed (server/src/runtime-assets.ts, COMPRESSED_RUNTIME_FILE)
  const release = dirname(sdkOut);
  if (!watching) {
    await precompress([
      ...readdirSync(sdkOut, { recursive: true, encoding: 'utf8' })
        .filter(name => name.endsWith('.mjs'))
        .map(name => join(sdkOut, name)),
      join(release, 'tendril.js'),
      join(release, 'utility.mjs'),
      ...readdirSync(join(release, 'wasm'))
        .filter(name => name.endsWith('.wasm'))
        .map(name => join(release, 'wasm', name)),
    ]);
  }
  // Besides what the Worker imports: its prewarm groups alone (defer tree-wasm and rtc-connections
  // to on-demand dynamic loads so initial Worker boot stays slim).
  return pageBootFiles(sdkOut, {
    ahead: [...workerPrewarmGroups],
    app: appEntries(join(root, 'docs/tutorial/templates'), 'notes'),
  });
}

// The Worker has no Node built-ins. A dependency's guarded dynamic `import("node:…")` (Chronolog's
// WASI process isolation, which falls back in-process when it fails) loads a module that throws, so
// the Worker bundle names no `node:` module and the dependency takes its fallback.
const noNodeDynamicImports: Plugin = {
  name: 'no-node-dynamic-imports',
  setup(builder) {
    builder.onResolve({ filter: /^node:/ }, args => (args.kind === 'dynamic-import' ? { path: args.path, namespace: 'no-node' } : undefined));
    builder.onLoad({ filter: /.*/, namespace: 'no-node' }, args => ({
      contents: `throw Object.assign(new Error(${JSON.stringify(`${args.path} is not available in the Worker`)}), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });`,
      loader: 'js',
    }));
  },
};

/**
 * V8 keeps a script that holds any character beyond Latin-1 at two bytes for each of its characters.
 * esbuild escapes them in code, but copies the licences at the end as they are.
 */
function writeOneByteScript(path: string): void {
  const script = readFileSync(path, 'utf8');
  const licences = script.lastIndexOf('/*! Bundled license information:');
  const wide = /[^\0-\xff]/gu;
  const code = licences < 0 ? script : script.slice(0, licences);
  const found = code.match(wide);
  if (found) throw new Error(`${path} holds ${found.length} characters beyond Latin-1 (${found[0]}), which doubles the memory its text takes`);
  if (licences >= 0) writeFileSync(path, code + script.slice(licences).replace(wide, c => `U+${c.codePointAt(0)!.toString(16)}`));
}

async function buildEngine(): Promise<void> {
  const engineDir = join(dist, 'engine');
  mkdirSync(engineDir, { recursive: true });
  // Remove stale hashed .wasm files from earlier builds so dist/engine stays clean and single-copy
  for (const name of readdirSync(engineDir)) {
    if (name.endsWith('.wasm')) rmSync(join(engineDir, name), { force: true });
  }
  // The engine binds the exact Chronolog session package its Worker is compiled from.
  const sessionRoot = join(root, 'node_modules/@chronolog/peer-session');
  const sessionSnapshot = () => {
    const bytes = readFileSync(join(sessionRoot, 'provenance.json'));
    const proof = JSON.parse(bytes.toString('utf8')) as {
      profile: string;
      format: string;
      sha256: Record<string, string>;
    };
    if (proof.profile !== 'chronolog-interpretation-v1' || proof.format !== 'chronolog-peer-session-package/v3') {
      throw new Error('Build requires the Chronolog session package');
    }
    const files = Object.fromEntries(
      Object.entries(proof.sha256).map(([name, expected]) => {
        const actual = sha256(readFileSync(join(sessionRoot, name)));
        if (actual !== expected) throw new Error(`Session package content changed: ${name}`);
        return [name, actual];
      }),
    );
    return { provenanceSha256: sha256(bytes), files };
  };
  const session = sessionSnapshot();
  const wasmAssets = new Set<string>();
  const wasmSources = new Map<string, string>();
  const wasmBundlePlugin = createWorkerdWasmPlugin({
    outDir: join(dist, 'engine'),
    rootDir: root,
    omitEmbeddedWasm: ['wasm-native', 'tree', 'rights'],
    onAsset: (name: string, source: string) => {
      wasmAssets.add(name);
      wasmSources.set(name, source);
    },
  });
  const result = await build({
    entryPoints: [join(root, 'server/src/index.ts')],
    outfile: join(dist, 'engine/worker.mjs'),
    plugins: [releaseIdentity, wasmBundlePlugin, noNodeDynamicImports, noContinuationCompiler],
    bundle: true,
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser', 'import', 'default'],
    format: 'esm',
    target: 'es2022',
    external: ['cloudflare:workers'],
    metafile: true,
    logLevel: 'warning',
    // The script's own text counts towards a Worker's 128 MB, which its pages share. Names stay, for stack traces
    minifyWhitespace: true,
    charset: 'ascii',
  });
  writeOneByteScript(join(dist, 'engine/worker.mjs'));
  assertNoCompiler([join(dist, 'engine/worker.mjs')], root);
  if (JSON.stringify(sessionSnapshot()) !== JSON.stringify(session)) {
    throw new Error('Session package changed while building the Worker');
  }
  // The relay (docs/RELAY.md), a Worker of its own that is deployed from the same sealed engine
  const relay = await build({
    entryPoints: [join(root, 'server/src/relay/worker.ts')],
    outfile: join(dist, 'engine/relay.mjs'),
    plugins: [noNodeDynamicImports, noContinuationCompiler],
    bundle: true,
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser', 'import', 'default'],
    format: 'esm',
    target: 'es2022',
    metafile: true,
    logLevel: 'warning',
    minifyWhitespace: true,
    charset: 'ascii',
  });
  const foreign = Object.keys(relay.metafile.inputs).filter(input => !/^(?:contract\/relay\/|server\/src\/relay\/worker\.ts$|node_modules\/@chronolog\/crypto\/)/u.test(input));
  if (foreign.length) throw new Error(`The relay Worker holds more than the relay: ${foreign.join(', ')}`);
  writeJson(join(dist, 'engine/session-inputs.json'), session);
  writeJson(join(dist, 'engine/wasm-assets.json'), [...wasmAssets].sort());
  writeJson(join(dist, 'engine/inputs.json'), Object.keys(result.metafile.inputs).sort());
}

/** Whether a source of the shell runner changed since it was built: a watch rebuilds for many that are not in it. */
let runnerStale = true;

export async function buildAll(): Promise<void> {
  await ensureDesktopAssets({ root });
  await buildPublicArtifacts();
  if (!process.argv.includes('--artifacts-only')) {
    await buildEngine();
    if (runnerStale) {
      runnerStale = false;
      // Reads templates with the SDK that this build has just written
      const { buildShellRunner } = await import('./shell-programs.ts');
      await buildShellRunner(root, join(dist, 'shell')).catch(error => { runnerStale = true; throw error; });
    }
  }
  console.log('Built core SDK, runtime and engine artifacts');
}

if (!process.argv.includes('--skip-initial')) await buildAll();
if (watching) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let building = false;
  let again = false;
  const rebuild = async () => {
    if (building) {
      again = true;
      return;
    }
    building = true;
    do {
      again = false;
      try {
        await buildAll();
      } catch (error) {
        console.error(error);
      }
    } while (again);
    building = false;
  };
  const watchers = ['runtime/src', 'runtime/resources.ts', 'server/src', 'contract', 'session', 'docs', 'deploy', 'legal', 'agent.md', 'AGENTS.md', 'llms.txt'].map(path =>
    watch(join(root, path), { recursive: true }, (_event, name) => {
      if (name === 'runtime-release.json' || name === 'release-changelog.json') return;
      // Its own files, and what the page compiler and the templates in it come from
      if (path === 'contract' || path === 'docs' || path === 'server/src' && (name === null || name.startsWith('shell'))) runnerStale = true;
      clearTimeout(timer);
      timer = setTimeout(rebuild, 120);
    }),
  );
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      watchers.forEach(watcher => watcher.close());
      process.exit(0);
    });
  }
}
