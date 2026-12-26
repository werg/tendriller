import { BOOT_HINTS_FILE, pageBootHints } from '../tools/cli/lib/page-config.mjs';
import { resolveWasmArtifact, resolveWasmOsDir } from '../tools/cli/lib/wasm-os-runtime.mjs';
import { releaseSharedRoots } from "./lib/os-images.mjs";
import { installKitWasmOs } from "./lib/kit-wasm-os.mjs";
import { installKitSharedBrowser } from "./lib/kit-shared-browser.mjs";
import { typedExports, writeEntryTypes, writePackageTypes } from "./lib/package-types.mjs";
import { exportFile, resolvePackageExport } from "./lib/package-exports.mjs";
import { linkBuiltPackages } from "./lib/link-packages.mjs";
import './compile-program-sources.mjs';
// Build the application-neutral engine and its public SDK/runtime artifacts.
import { build } from "esbuild";
import { assertNoCompiler, noContinuationCompiler } from "./lib/no-compiler.mjs";
import { groupChunks } from "./lib/group-chunks.mjs";
import { pageRoots } from "./lib/page-roots.mjs";
import { precompress } from "./lib/precompress.mjs";
import { createWorkerdWasmPlugin } from "@chronolog/peer-session/workerd-plugin";
import { cpSync, mkdirSync, existsSync, readdirSync, copyFileSync, rmSync, watch, writeFileSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { CORE_RELEASE, CONTRACT_VERSION } from "../contract/index.mjs";
import { buildPlatformManifest, inlineScriptDigests } from "../contract/platform-manifest.mjs";
import { PLATFORM_INLINE_SCRIPTS } from "../contract/platform-scripts.mjs";
import { SHARED_SDK_ENTRIES, buildSdkImportmap } from "../contract/sdk-importmap.mjs";
import { RUNTIME_FEATURES, RUNTIME_RESOURCES } from "../runtime/resources.mjs";
import { runtimeManifest } from "./runtime-manifest.mjs";
import { buildOnboardingAssets, TUTORIAL_FILES, tutorialSource } from "./onboarding.mjs";
import { buildBootstrap } from "./build-bootstrap.mjs";
import { buildReleaseChangelog } from "./release-changelog.mjs";
import { addRuntimeOutputs, runtimeBootClosure } from "./lib/runtime-boot.mjs";
import { ensureDesktopAssets } from "./fetch-desktop-assets.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = join(root, "server/public");
const dist = join(root, "dist");
const watching = process.argv.includes("--watch");
const sha256 = data => createHash("sha256").update(data).digest("hex");
export function filesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry =>
    entry.isDirectory() ? filesUnder(join(directory, entry.name)) : [join(directory, entry.name)]);
}
const contentType = path => ({ ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".css": "text/css", ".html": "text/html; charset=utf-8", ".png": "image/png", ".webp": "image/webp", ".ico": "image/x-icon", ".wasm": "application/wasm", ".txt": "text/plain", ".md": "text/markdown" }[path.slice(path.lastIndexOf("."))] || "application/octet-stream");
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n");

const releaseSource = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const releaseIdentity = { name: 'release-source', setup(builder) {
  builder.onLoad({ filter: /[/\\]contract[/\\]onboarding\.mjs$/ }, args => ({
    resolveDir: dirname(args.path), contents: readFileSync(args.path, 'utf8').replace("const RELEASE_SOURCE = 'unbuilt';", `const RELEASE_SOURCE = '${releaseSource}';`), loader: 'js',
  }));
} };

export async function buildPublicArtifacts() {
  buildBootstrap();
  buildReleaseChangelog(root);
  const packageVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  if (packageVersion !== CORE_RELEASE) throw new Error("Package and public core release identities must agree");
  mkdirSync(dist, { recursive: true });
  for (const name of readdirSync(dist)) {
    const artifact = /^tendriller-(sdk|runtime|engine|tools|kit)-(.+)\.tgz$/.exec(name);
    if (artifact && artifact[2] !== CORE_RELEASE) rmSync(join(dist, name));
  }
  const runtime = join(dist, "runtime"), assets = join(runtime, "assets"), sdk = join(dist, "sdk"), kit = join(dist, "kit");
  rmSync(runtime, { recursive: true, force: true });
  rmSync(sdk, { recursive: true, force: true });
  rmSync(kit, { recursive: true, force: true });
  mkdirSync(assets, { recursive: true }); mkdirSync(sdk, { recursive: true }); mkdirSync(kit, { recursive: true });
  const common = /** @satisfies {import("esbuild").BuildOptions} */ ({ bundle: true, format: "iife", target: "es2022", minify: !watching && !process.env.NO_MINIFY, sourcemap: watching ? "inline" : false, logLevel: "warning" });
  const graphs = {}, bootGraph = {};
  for (const [source, target, format] of /** @type {[string, string, "iife" | "esm"][]} */ ([["runtime/src/index.ts", "tendril.js", "iife"], ["runtime/src/kernel.ts", "kernel.mjs", "esm"], ["runtime/src/sw.ts", "sw.js", "iife"], ["runtime/src/voice/index.ts", "voice.mjs", "esm"], ["runtime/src/voice/worker.ts", "voice-worker.js", "iife"], ["runtime/src/voice/pcm-worklet.ts", "voice-pcm-worklet.js", "iife"]])) {
    const result = await build({ ...common, format, entryPoints: [join(root, source)], outfile: join(assets, target), metafile: true });
    addRuntimeOutputs(bootGraph, result.metafile, { assets });
    const inputs = Object.keys(result.metafile.inputs).map(path => relative(root, join(process.cwd(), path)).replaceAll("\\", "/")).sort();
    graphs[target] = { inputs, bytes: readFileSync(join(assets, target)).length, gzip: gzipSync(readFileSync(join(assets, target))).length };
  }
  // Broadcast verification (Chronolog's ML-DSA-65) beside the runtime, loaded once a broadcast arrives.
  // The tab realm loads no peer-session root entry, which does not tree-shake (about 1.3 MB): this
  // asset takes ML-DSA from its portable `@chronolog/peer-session/signing` entry alone
  {
    const result = await build({ ...common, format: "esm", stdin: { contents: "export { verifyBroadcastSignature } from './contract/broadcasts.mjs';", resolveDir: root, loader: "js" },
      outfile: join(assets, "broadcast-verify.mjs"), metafile: true });
    addRuntimeOutputs(bootGraph, result.metafile, { assets });
    graphs["broadcast-verify.mjs"] = { inputs: Object.keys(result.metafile.inputs).map(path => relative(root, join(process.cwd(), path)).replaceAll("\\", "/")).sort(), bytes: readFileSync(join(assets, "broadcast-verify.mjs")).length, gzip: gzipSync(readFileSync(join(assets, "broadcast-verify.mjs"))).length };
  }
  writeJson(join(runtime, "inputs.json"), graphs["kernel.mjs"].inputs);
  writeJson(join(runtime, "build-metrics.json"), graphs);
  cpSync(join(root, "node_modules/phonon-tts"), join(assets, "tts"), { recursive: true });
  // Serve immutable Chronolog WASM binaries under public /_tendril/runtime/<id>/wasm/
  // so pages can WebAssembly.compileStreaming directly from the edge cache without duplicating WASM per page.
  mkdirSync(join(assets, "wasm"), { recursive: true });
  copyFileSync(join(root, "node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/emscripten-module.wasm"), join(assets, "wasm/quickjs-ng.wasm"));
  copyFileSync(join(root, "node_modules/@chronolog/peer-session/wasm/sqlite-cas.wasm"), join(assets, "wasm/sqlite-cas.wasm"));
  copyFileSync(join(root, "node_modules/@chronolog/peer-session/wasm/zk-seat.wasm"), join(assets, "wasm/zk-seat.wasm"));
  mkdirSync(join(assets, "brand"), { recursive: true });
  for (const [source, target] of [["tendriller-logo-ai-compressed.png", "logo.png"], ["tendriller-logo-ai.webp", "logo.webp"], ["tendriller-icon-64.png", "icon-64.png"], ["tendriller-icon-180.png", "icon-180.png"], ["tendriller-icon-192.png", "icon-192.png"], ["tendriller-icon-512.png", "icon-512.png"], ["tendriller-favicon.ico", "favicon.ico"]])
    copyFileSync(join(root, "docs/assets", source), join(assets, "brand", target));
  const resources = RUNTIME_RESOURCES.map(({url,sha256,type}) => ({url,sha256,type}));
  writeJson(join(assets, "resources.json"), { features: RUNTIME_FEATURES, resources });
  // What a page's boot loads of the runtime, by the build's own graph from what the host injects
  // into every page and the Service Worker: the Service Worker saves these with each release
  const boot = runtimeBootClosure(bootGraph, ["tendril.js", "sw.js"]);
  const entries = filesUnder(assets).map(path => { const data = readFileSync(path); return { path: relative(assets, path).replaceAll("\\", "/"), sha256: sha256(data), size: data.length, type: contentType(path), preload: boot.has(relative(assets, path).replaceAll("\\", "/")) }; });
  const manifest = runtimeManifest({ version: CORE_RELEASE, contract: CONTRACT_VERSION, assets: entries, resources });
  const { id } = manifest;
  writeJson(join(assets, "manifest.json"), manifest);
  // A release bundle contains only current assets. Previously deployed
  // runtime IDs resolve through R2; local watch sessions retain their builds.
  if (process.argv.includes("--clean-public")) rmSync(out, { recursive: true, force: true });
  const immutable = join(out, "_tendril/runtime", id);
  mkdirSync(immutable, { recursive: true }); cpSync(assets, immutable, { recursive: true });
  const chronologSession = sha256(readFileSync(join(root, "node_modules/@chronolog/peer-session/provenance.json")));
  // The OS image and kit content roots this release admits: hosts keep one shared copy of each (shared-content.ts)
  const sharedRoots = await releaseSharedRoots(root);
  // Wrangler configs stay ID-free; scripts/deploy-config.mjs adds the built runtime's static routing at deploy.
  mkdirSync(join(out, "_tendril"), { recursive: true });
  copyFileSync(join(assets, "sw.js"), join(out, "_tendril/sw.js"));
  cpSync(join(assets, "brand"), join(out, "_tendril/brand"), { recursive: true });
  copyFileSync(join(assets, "brand/favicon.ico"), join(out, "favicon.ico"));
  // Only these public root paths bypass the Worker. Scoped page documents,
  // optional resources and the installing service worker keep their auth path.
  writeFileSync(join(out, "_headers"), [
    '/_tendril/runtime/*',
    '  Cache-Control: public, max-age=31536000, immutable',
    '  X-Content-Type-Options: nosniff',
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
  ].join('\n'));
  const runtimeExports = { "./kernel": { types: "./types/kernel.d.ts", default: "./assets/kernel.mjs" }, "./voice": { types: "./types/voice/index.d.ts", default: "./assets/voice.mjs" }, "./manifest": "./assets/manifest.json", "./assets/*": "./assets/*" };
  writeJson(join(runtime, "package.json"), { name: "@tendriller/runtime", version: CORE_RELEASE, type: "module", description: "Tendriller browser composition, sensors and explicit voice", exports: runtimeExports, files: ["assets", "types", "inputs.json", "build-metrics.json"], tendriller: { contract: CONTRACT_VERSION, runtime: id } });
  // The portable parts of Chronolog OS that core uses ship as standalone modules: SDK consumers do not install the OS
  const osModules = (source, base) => source.replaceAll(/'@chronolog\/wasm-os\/(stopped|run-output)'/gu, (_, name) => `'${base}wasm-os-${name}.mjs'`);
  for (const name of ['stopped', 'run-output']) {
    const built = await build({ entryPoints: [join(root, 'node_modules/@chronolog/wasm-os/src', name + '.mjs')], outfile: join(sdk, `wasm-os-${name}.mjs`),
      bundle: true, platform: 'browser', format: 'esm', target: 'es2022', metafile: true });
    if (Object.values(built.metafile.outputs).some(module => module.imports.length)) throw new Error(`SDK wasm-os-${name} must be a zero-import standalone module`);
  }
  for (const file of readdirSync(join(root, "contract"))) if (/\.(mjs|mts|json)$/.test(file) && !["tsconfig.json", "engine.d.mts", "testing.d.mts", "signatures.mjs"].includes(file)) writeFileSync(join(sdk, file), osModules(readFileSync(join(root, "contract", file), "utf8"), "./"));
  // Broadcast verification is part of the ordinary SDK/browser contract. Inline only
  // the portable ML-DSA primitive so SDK consumers need no separate crypto package.
  const broadcasts = await build({
    entryPoints: [join(root, "contract/broadcasts.mjs")], outfile: join(sdk, "broadcasts.mjs"),
    bundle: true, platform: "browser", format: "esm", target: "es2022", metafile: true,
  });
  if (Object.values(broadcasts.metafile.outputs).some(module => module.imports.length)) {
    throw new Error("SDK broadcast signing must be a standalone portable module");
  }
  writeFileSync(join(sdk, 'onboarding.mjs'), readFileSync(join(sdk, 'onboarding.mjs'), 'utf8')
    .replace("const RELEASE_SOURCE = 'unbuilt';", `const RELEASE_SOURCE = '${releaseSource}';`));
  for (const folder of ["session"]) {
    mkdirSync(join(sdk, folder), { recursive: true });
    for (const file of readdirSync(join(root, folder))) if (/\.(mjs|mts)$/.test(file)) {
      const source = readFileSync(join(root, folder, file), 'utf8')
        .replaceAll("'../contract/", "'../").replaceAll('"../contract/', '"../')
        .replace("'@chronolog/wasm-os/browser'", "'./os-run-modifying.mjs'")
        .replace("'@chronolog/wasm-os/preview'", "'./wasm-os-preview.mjs'");
      writeFileSync(join(sdk, folder, file), osModules(source, '../'));
    }
  }
  // Ship the shared OS effect classifier without making SDK consumers install the OS runtime.
  // Mark @chronolog/peer-session externals side-effect-free so esbuild tree-shakes unused imports
  // from os-browser.mjs instead of pulling QuickJS/materializer onto browser main threads!
  const osRunModifying = await build({
    stdin: { contents: "export { isOsRunModifying } from '@chronolog/wasm-os/browser';", resolveDir: root },
    outfile: join(sdk, 'session/os-run-modifying.mjs'), bundle: true, format: 'esm',
    target: 'es2022', metafile: true,
    plugins: [{
      name: 'pure-chronolog-externals',
      setup(b) {
        b.onResolve({ filter: /^@chronolog\/peer-session(?:\/|$)/ }, a => ({
          path: a.path, external: true, sideEffects: false,
        }));
      },
    }],
  });
  if (Object.values(osRunModifying.metafile.outputs).some(module => module.imports.length)) {
    throw new Error("SDK os-run-modifying must be a zero-import standalone module");
  }
  // The OS preview reader comes from the same package, bundled the same way.
  await build({
    stdin: { contents: "export { readPreviewTree } from '@chronolog/wasm-os/preview';", resolveDir: root },
    outfile: join(sdk, 'session/wasm-os-preview.mjs'), bundle: true, format: 'esm',
    external: ['@chronolog/peer-session', '@chronolog/peer-session/*'], target: 'es2022',
  });
  writeJson(join(sdk, "package.json"), { name: "@tendriller/core", version: CORE_RELEASE, type: "module", description: "Tendriller page-host client and owned application session contract", exports: { ".": { types: "./client.d.mts", default: "./client.mjs" }, "./setup": { types: "./setup.d.mts", default: "./setup.mjs" }, "./authority": { types: "./authority.d.mts", default: "./authority.mjs" }, "./codec": { types: "./codec.d.mts", default: "./codec.mjs" }, "./principal": { types: "./principal.d.mts", default: "./principal.mjs" }, "./agent-routing": { types: "./agent-routing.d.mts", default: "./agent-routing.mjs" }, "./mcp-registry": { types: "./mcp-registry.d.mts", default: "./mcp-registry.mjs" }, "./browser-forks": { types: "./session/browser-forks.d.mts", default: "./session/browser-forks.mjs" }, "./source": { types: "./source.d.mts", default: "./source.mjs" }, "./upstream": { types: "./session/upstream.d.mts", default: "./session/upstream.mjs" }, "./source-tools": { types: "./source-tools.d.mts", default: "./source-tools.mjs" }, "./source-upstreams": { types: "./source-upstreams.d.mts", default: "./source-upstreams.mjs" }, "./publication": { types: "./session/publication.d.mts", default: "./session/publication.mjs" }, "./release-url": "./session/release-url.mjs", "./private-publication": { types: "./session/private-publication.d.mts", default: "./session/private-publication.mjs" }, "./broadcasts": { types: "./broadcasts.d.mts", default: "./broadcasts.mjs" }, "./key-envelope": { types: "./key-envelope.d.mts", default: "./key-envelope.mjs" }, "./connections": { types: "./connections.d.mts", default: "./connections.mjs" }, "./contract": { types: "./index.d.mts", default: "./index.mjs" }, "./onboarding": { types: "./onboarding.d.mts", default: "./onboarding.mjs" }, "./browser": { types: "./browser.d.mts" }, "./voice": { types: "./voice.d.mts" }, "./limits": { types: "./limits.d.mts", default: "./limits.mjs" }, "./application": { types: "./application.d.mts", default: "./application.mjs" }, "./history-events": { types: "./history-events.d.mts", default: "./history-events.mjs" }, "./signals": { types: "./signals.d.mts", default: "./signals.mjs" }, "./archive": { types: "./archive.d.mts", default: "./archive.mjs" }, "./release-verify": { types: "./release-verify.d.mts", default: "./release-verify.mjs" }, "./platform-manifest": { types: "./platform-manifest.d.mts", default: "./platform-manifest.mjs" }, "./platform-scripts": { types: "./platform-scripts.d.mts", default: "./platform-scripts.mjs" }, "./probe": { types: "./transport-probe.d.mts", default: "./transport-probe.mjs" }, "./serverless": { types: "./serverless.d.mts", default: "./serverless.mjs" }, "./browser-owner": { types: "./session/browser.d.mts", default: "./session/browser.mjs" }, "./worker-owner": { types: "./session/worker.d.mts", default: "./session/worker.mjs" }, "./log-page": "./session/log-page.mjs", "./log-forks": { types: "./session/log-forks.d.mts", default: "./session/log-forks.mjs" }, "./log-builtins": { types: "./session/log-builtins.d.mts", default: "./session/log-builtins.mjs" }, "./log-public-reader": { types: "./session/log-public-reader.d.mts", default: "./session/log-public-reader.mjs" }, "./log-public-source": { types: "./session/log-public-source.d.mts", default: "./session/log-public-source.mjs" }, "./log-admission": { types: "./session/log-admission.d.mts", default: "./session/log-admission.mjs" }, "./log-groups": "./session/log-groups.mjs", "./log-peers": { types: "./session/log-peers.d.mts", default: "./session/log-peers.mjs" }, "./presence": { types: "./session/presence.d.mts", default: "./session/presence.mjs" }, "./log-home": "./session/log-home.mjs", "./log-home-facets": "./session/log-home-facets.mjs", "./home-link": "./session/home-link.mjs", "./home-signin": "./session/home-signin.mjs", "./page-session": "./session/page-session.mjs", "./page-notices": "./session/page-notices.mjs", "./refused-writes": "./refused-writes.mjs", "./tool-discovery": "./session/tool-discovery.mjs", "./feedback": { types: "./feedback.d.mts", default: "./feedback.mjs" }, "./agent-listen": { types: "./agent-listen.d.mts", default: "./agent-listen.mjs" }, "./page-mcp": { types: "./page-mcp.d.mts", default: "./page-mcp.mjs" }, "./sandbox-build": "./session/sandbox-build.mjs", "./pkg-store": "./pkg-store.mjs", "./sandbox-test-runner": "./sandbox-test-runner.mjs", "./build-provenance": "./build-provenance.mjs", "./proc-debugger": "./proc-debugger.mjs", "./machine-fork-compare": "./machine-fork-compare.mjs", "./os-bridge": "./session/os-bridge.mjs", "./view-protocol": "./view-protocol.mjs", "./native-owner": { types: "./session/native.d.mts", default: "./session/native.mjs" }, "./ipc": { types: "./session/ipc.d.mts", default: "./session/ipc.mjs" }, "./transport-diagnostics": { types: "./session/transport-diagnostics.d.mts", default: "./session/transport-diagnostics.mjs" }, "./diagnostics": { types: "./session/diagnostics.d.mts", default: "./session/diagnostics.mjs" }, "./timeline": { types: "./session/timeline.d.mts", default: "./session/timeline.mjs" }, "./tunnel": { types: "./session/tunnel.d.mts", default: "./session/tunnel.mjs" }, "./publication-blobs": { types: "./session/publication-blobs.d.mts", default: "./session/publication-blobs.mjs" }, "./schema": "./v3.json" }, peerDependencies: { "@chronolog/peer-session": "*", "@types/node": "*" }, peerDependenciesMeta: { "@chronolog/peer-session": { optional: true }, "@types/node": { optional: true } }, tendriller: { contract: CONTRACT_VERSION, sourceCommit: releaseSource } });
  // Build standalone @tendriller/kit package from docs/tutorial/shared/ + built-in starter templates
  // (never imported by server/ or runtime/). Including templates/ makes the standalone SEA binary
  // and npm workspaces without copied templates/ fully self-contained.
  cpSync(join(root, "docs/tutorial/shared"), kit, { recursive: true });
  // Pre-bundle xterm-terminal (inlining @xterm/xterm, @xterm/addon-fit, and xterm.css) into a
  // self-contained zero-dependency ESM module so workspaces and on-sandbox builds need no xterm install.
  await build({
    entryPoints: [join(root, "docs/tutorial/shared/helpers/xterm-terminal.mjs")],
    outfile: join(kit, "helpers/xterm-terminal.mjs"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: !watching && !process.env.NO_MINIFY,
    loader: { ".css": "text" },
    logLevel: "warning",
  });
  // Pre-bundle code-editor (CodeMirror 6 + JS/TS/JSX, Markdown, SQL) into a self-contained
  // zero-dependency ESM module so workspaces and on-sandbox builds get SOTA syntax editing.
  await build({
    entryPoints: [join(root, "docs/tutorial/shared/helpers/code-editor.mjs")],
    outfile: join(kit, "helpers/code-editor.mjs"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: !watching && !process.env.NO_MINIFY,
    logLevel: "warning",
  });
  for (const file of TUTORIAL_FILES) {
    if (!file.startsWith("templates/")) continue;
    const destination = join(kit, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(tutorialSource(root, file), destination);
  }
  // Ship the compiler & Wasm OS runtime once with the kit from `@chronolog/wasm-os`
  // (with explicit `TENDRIL_SANDBOX_ROOT` or sibling checkout override for local dev).
  const wasmOsSource = resolveWasmOsDir({ workspaceRoot: root });

  for (const file of [
    'domain.mjs',
    'index.html',
    'page.mjs',
    'processes.mjs',
    'template.json',
    'tendril.json',
  ]) {
    const destination = join(kit, 'templates/commons', file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(root, 'docs/tutorial/templates/commons', file), destination);
  }
  // The verified templates have their proved apps with them, which the first-app download needn't carry
  for (const name of ['verified-board', 'verified-money']) cpSync(join(root, 'docs/tutorial/templates', name), join(kit, 'templates', name), { recursive: true });
  // Ship desktop template code, visual assets & core metadata in @tendriller/kit without embedding
  // the multi-megabyte game payloads (puzzles, NetHack, Freedoom; stored separately in docs/tutorial/templates/desktop-assets/).
  const DESKTOP_KIT_ASSETS = new Set([
    'template.json',
    'tendril.json',
    'fifteen.json',
    'chronolog-icon.png',
    'chronolog-os.webp',
    'wallpaper-light.webp',
    'wallpaper-dark.webp',
    'life.json',
    'life-engine.json',
    'notebook.json',
    'os-image.json',
    'AGENTS.md',
    'desktop-agent.json',
  ]);
  const desktopSourceDir = join(root, 'docs/tutorial/templates/desktop');
  const desktopAssetsDir = join(root, 'docs/tutorial/templates/desktop-assets');
  const desktopEntries = readdirSync(desktopSourceDir).sort();
  for (const file of desktopEntries.filter(f => /\.(mjs|html)$/u.test(f) || DESKTOP_KIT_ASSETS.has(f))) {
    const destination = join(kit, 'templates/desktop', file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(desktopSourceDir, file), destination);
  }
  // Emit a content-addressed manifest for all externalized desktop JSON payloads (Freedoom,
  // NetHack, Chess, 40 Puzzles, licenses, source) so kit-built and self-hosted pages load them
  // from the host's immutable R2 store (`/_tendril/assets/<sha256>/<name>`) with SHA-256 checks.
  const externalDesktopAssets = {};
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
  const packDigests = {};
  for (const directory of [desktopSourceDir, externalSourceRoot]) {
    for (const file of readdirSync(directory).filter(f => f.endsWith('.json')).sort()) {
      const { digest } = JSON.parse(readFileSync(join(directory, file), 'utf8'));
      if (typeof digest === 'string') packDigests[file.slice(0, -'.json'.length)] = digest;
    }
  }
  writeFileSync(
    join(kit, 'templates/desktop/desktop-assets.mjs'),
    `// Generated by scripts/build.mjs: content-addressed external desktop assets retained in R2 (/_tendril/assets/<sha256>/<name>).\n` +
      `export const EXTERNAL_DESKTOP_ASSETS = Object.freeze(${JSON.stringify(externalDesktopAssets, null, 2)});\n` +
      `export const DESKTOP_PACK_DIGESTS = Object.freeze(${JSON.stringify(packDigests, null, 2)});\n`,
  );
  // Its standalone modules too (build.mjs `modules: ['sim']`: the simulation worker), which a
  // user's deploy bundles beside the page
  for (const file of readdirSync(join(root, 'docs/tutorial/templates/desktop/sim')).filter(f => /\.mjs$/u.test(f)).sort()) {
    mkdirSync(join(kit, 'templates/desktop/sim'), { recursive: true });
    copyFileSync(join(root, 'docs/tutorial/templates/desktop/sim', file), join(kit, 'templates/desktop/sim', file));
  }
  for (const artifact of [
    'chronolog-shell.wasm',
    'tendril-build.wasm',
    'js.wasm',
    'jq.wasm',
    'sqlite3.wasm',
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
  ]) {
    const src = resolveWasmArtifact(artifact, { workspaceRoot: root });
    const destination = join(kit, 'wasm-os/artifacts', artifact);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(src, destination);
  }
  installKitWasmOs(kit, wasmOsSource);
  // Ship the shared-browser view and topic from the public @chronolog/browser package.
  // A user's workspace installs the kit, so Desktop and call pages build without a separate install.
  installKitSharedBrowser(kit, join(root, "node_modules/@chronolog/browser"));
  // Inside @tendriller/kit (and standalone SEA binaries without separate @chronolog/wasm-os-tools),
  // bundled artifacts live under ../artifacts/ alongside wasm-os/src/.
  const kitOptionalArtifacts = join(kit, 'wasm-os/src/optional-artifacts.mjs');
  if (existsSync(kitOptionalArtifacts)) {
    writeFileSync(
      kitOptionalArtifacts,
      readFileSync(kitOptionalArtifacts, 'utf8').replace(
        "return resolve(import.meta.dirname, '..', '..', companion, 'artifacts', file)",
        "const bundled = resolve(import.meta.dirname, '..', 'artifacts', file); return existsSync(bundled) ? bundled : resolve(import.meta.dirname, '..', '..', companion, 'artifacts', file)",
      ),
    );
  }
  // Rewrite any `@chronolog/wasm-os/<subpath>` imports in bundled kit helpers to
  // the kit's own `../wasm-os/<target>` copy so standalone starter kits work without
  // `@chronolog/wasm-os` installed separately in the consumer workspace.
  const wasmOsPkg = JSON.parse(readFileSync(join(kit, 'wasm-os/package.json'), 'utf8'));
  const wasmOsExports = Object.entries(wasmOsPkg.exports ?? {})
    .map(([subpath, target]) => [subpath, typeof target === 'string' ? target : target.default])
    .map(([subpath, target]) => [
      subpath === '.' ? '@chronolog/wasm-os' : `@chronolog/wasm-os/${subpath.slice(2)}`,
      `../wasm-os/${/** @type {string} */ (exportFile(target)).slice(2)}`,
    ])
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
  const sdkManifest = JSON.parse(readFileSync(join(sdk, "package.json"), "utf8"));
  writeJson(join(sdk, "package.json"), { ...sdkManifest, exports: typedExports(sdk, sdkManifest.exports) });
  writeJson(join(kit, "package.json"), {
    name: "@tendriller/kit",
    version: CORE_RELEASE,
    type: "module",
    description: "Versioned UI, worker, media, build helpers and starter templates for self-hosted Tendriller pages",
    exports: typedExports(kit, {
      ".": "./index.mjs",
      "./package.json": "./package.json",
      "./starter-bar": "./ui/public-starter-bar.mjs",
      "./publish": "./publish.mjs",
      "./native-page": "./native-page.mjs",
      "./connection": "./connection.mjs",
      "./connect-view": "./connect-view.mjs",
      "./local": "./local.mjs",
      "./participant-lifecycle": "./participant-lifecycle.mjs",
      "./cli-lifetime": "./cli-lifetime.mjs",
      "./helpers/*": "./helpers/*.mjs",
      "./ui/*": "./ui/*.mjs",
      "./media/*": "./media/*.mjs",
      "./observation/*": "./observation/*.mjs",
    }),
    peerDependencies: { "@tendriller/core": CORE_RELEASE, "@chronolog/peer-session": "*" },
    peerDependenciesMeta: { "@chronolog/peer-session": { optional: true } },
    tendriller: { contract: CONTRACT_VERSION, sourceCommit: releaseSource },
  });
  for (const [name, directory] of [["sdk", sdk], ["runtime", runtime], ["kit", kit]]) {
    const result = JSON.parse(execFileSync("npm", ["pack", "--json", "--pack-destination", dist], { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))[0];
    const target = join(dist, `tendriller-${name}-${CORE_RELEASE}.tgz`);
    copyFileSync(join(dist, result.filename), target);
    if (join(dist, result.filename) !== target) rmSync(join(dist, result.filename));
  }
  linkBuiltPackages(root);
  // The repo's own CLI (tools/cli, which developers put on PATH and the session hooks run) resolves
  // @tendriller/core and @tendriller/runtime from tools/node_modules, installed as copies
  // (tools/.npmrc install-links). Refresh those copies here too: otherwise a change to contract/ runs
  // against the previous core until `npm run build:tools`, and every hook call fails on a missing export.
  for (const [name, directory] of [["core", sdk], ["runtime", runtime]]) {
    const installed = join(root, "tools/node_modules/@tendriller", name);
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
  await buildSharedSdkBundle(sdk, kit, id);
  rmSync(join(out, '_tendril/starters'), { recursive: true, force: true });
  for (const name of ["agent.md", "AGENTS.md", "llms.txt"]) copyFileSync(join(root, name), join(out, name));
  rmSync(join(out, 'application-inbox.html'), { force: true });

  for (const directory of ["docs", "legal"]) {
    const target = join(out, directory); rmSync(target, { recursive: true, force: true }); mkdirSync(target, { recursive: true });
    for (const source of filesUnder(join(root, directory)).filter(path => /\.(md|html)$/.test(path) && !path.startsWith(join(root, "docs/tutorial") + "/"))) {
      const destination = join(target, relative(join(root, directory), source));
      mkdirSync(dirname(destination), { recursive: true }); copyFileSync(source, destination);
    }
  }
  mkdirSync(join(out, "contract"), { recursive: true });
  copyFileSync(join(root, "contract/v3.json"), join(out, "contract/v3.json"));
  // Publish only the kit guide at a public documentation route. Tutorial sources stay private.
  copyFileSync(join(root, "docs/tutorial/shared/ui/DESIGN.md"), join(out, "docs/DESIGN.md"));
  buildOnboardingAssets(root, out);
  await buildVerifierPage(out);
  const platform = buildPlatformCodeManifest(out, id);
  writeJson(join(root, "server/src/runtime-release.json"), { id, platformId: platform.sha256, version: CORE_RELEASE, features: RUNTIME_FEATURES, chronologSession, ...sharedRoots });
  return manifest;
}

/**
 * Record the exact SHA-256 of every platform file the host serves (runtime assets, shared SDK
 * modules including the verified-page renderer/Worker/React/MUI, service worker, receipt
 * verifier, outsider verifier, optional resources, and fixed inline scripts). Signed into the
 * Chronolog release log on release so CLI tools and browser extensions can verify served code.
 */
export function buildPlatformCodeManifest(publicDir, runtimeId) {
  /** @type {Record<string, import("../contract/platform-manifest.mjs").PlatformFileRecord>} */
  const files = {};
  const addFile = (urlPath, diskPath, origins) => {
    const data = readFileSync(diskPath);
    files[urlPath] = {
      sha256: sha256(data),
      size: data.length,
      type: contentType(diskPath),
      ...(origins && origins !== "both" ? { origins } : {}),
    };
  };
  const runtimeDir = join(publicDir, "_tendril/runtime", runtimeId);
  const sdkDir = join(runtimeDir, "sdk");
  for (const full of filesUnder(runtimeDir)) {
    if (full.endsWith(".br")) continue;
    const rel = relative(runtimeDir, full).replaceAll("\\", "/");
    if (rel.startsWith("sdk/")) continue;
    addFile(`/_tendril/runtime/${runtimeId}/${rel}`, full, "both");
  }
  for (const full of filesUnder(sdkDir)) {
    if (full.endsWith(".br")) continue;
    const rel = relative(sdkDir, full).replaceAll("\\", "/");
    addFile(`/_tendril/sdk/${rel}`, full, "both");
  }
  addFile("/_tendril/sw.js", join(publicDir, "_tendril/sw.js"), "page");
  const receiptVerifier = join(publicDir, "verify/receipt-verifier.wasm");
  addFile("/_tendril/receipt-verifier.wasm", receiptVerifier, "page");
  addFile("/_tendril/receipt-verifier-metered.wasm", receiptVerifier, "page");
  const verifyDir = join(publicDir, "verify");
  for (const full of filesUnder(verifyDir)) {
    const rel = relative(verifyDir, full).replaceAll("\\", "/");
    addFile(rel === "index.html" ? "/verify/" : `/verify/${rel}`, full, "service");
  }
  /** @type {Record<string, import("../contract/platform-manifest.mjs").PlatformFileRecord>} */
  const optionalResources = {};
  for (const res of RUNTIME_RESOURCES) {
    const urlPath = res.url.startsWith("/") ? res.url : `/${res.url}`;
    optionalResources[urlPath] = { sha256: res.sha256, size: res.size, type: res.type, origins: "page" };
  }
  const built = buildPlatformManifest({
    version: CORE_RELEASE,
    contract: CONTRACT_VERSION,
    sourceCommit: releaseSource,
    runtimeId,
    inlineScripts: inlineScriptDigests(PLATFORM_INLINE_SCRIPTS),
    aliases: { [`/_tendril/runtime/${runtimeId}/sdk/`]: "/_tendril/sdk/" },
    files,
    optionalResources,
  });
  writeFileSync(join(publicDir, "_tendril/platform-manifest.json"), built.text);
  writeFileSync(join(dist, "platform-manifest.json"), built.text);
  return built;
}

/**
 * The static outsider verifier at `/verify/` (verifier/): one page and its bundle, with the QuickJS,
 * SQLite-CAS and pinned sequence verifier WASM beside it. It verifies in the visitor's browser;
 * the service only serves these files. Page hosts serve the same verifier bytes at
 * `/_tendril/sequence-verifier.wasm` for page Workers that receive proofs.
 */
export async function buildVerifierPage(publicDir) {
  const target = join(publicDir, "verify");
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  await build({
    entryPoints: [join(root, "verifier/verifier.mjs")], outdir: target, entryNames: "[name]", assetNames: "[name]-[hash]",
    outExtension: { ".js": ".mjs" }, bundle: true, format: "esm", platform: "browser", target: "es2022",
    minify: !watching && !process.env.NO_MINIFY, loader: { ".wasm": "file" }, plugins: [noContinuationCompiler], logLevel: "warning",
  });
  assertNoCompiler([target], root);
  copyFileSync(join(root, "verifier/index.html"), join(target, "index.html"));
  // A stable name too: page Workers fetch it from their own host (`/_tendril/receipt-verifier.wasm`)
  // when a proof first needs it, and check its pinned hash before use
  copyFileSync(join(root, "node_modules/@chronolog/peer-session/wasm/receipt-verifier-metered.wasm"), join(target, "receipt-verifier.wasm"));
}

export async function buildHomeBundle(sdkDir, kitDir, runtimeId) {
  const homeSrc = join(root, "docs/tutorial/templates/home");
  const homeOut = join(out, "_tendril/home-bundle");
  rmSync(homeOut, { recursive: true, force: true });
  mkdirSync(homeOut, { recursive: true });
  const sdkPkg = JSON.parse(readFileSync(join(sdkDir, "package.json"), "utf8"));
  const kitPkg = JSON.parse(readFileSync(join(kitDir, "package.json"), "utf8"));
  // Keep the browser's lazy routes and shared device session as publication files.
  // Other dependency-internal dynamic imports stay bundled (every file costs a host reservation).
  const homeModules = ["first-run", "dashboard", "connect-arrival", "signin-arrival", "home-session"];
  const homeImports = new Set(homeModules.map(name => `./${name}.mjs`));
  const tendrilManifest = JSON.parse(readFileSync(join(homeSrc, "tendril.json"), "utf8"));
  const homeWorkerOpts = tendrilManifest.worker && typeof tendrilManifest.worker === "object" && !Array.isArray(tendrilManifest.worker)
    ? tendrilManifest.worker
    : {};
  const homeDisabledWorkerImports = new Set(["./local-sandbox.mjs", "./os-tools-worker.mjs", "./browser-os-setup.mjs"]);
  const tendrillerPackages = {
    name: "tendriller-packages",
    setup(builder) {
      builder.onResolve({ filter: /^\.\/.*\.mjs$/ }, args => {
        if (args.resolveDir === homeSrc && homeImports.has(args.path)) return {path:args.path, external:true};
        // Home declares `sandbox: false` and `worker: { home: true }` (no localSandbox / osTools / browser-os-setup).
        if (args.kind === "dynamic-import" && homeDisabledWorkerImports.has(args.path) && args.importer.includes("page-worker")) {
          return { path: args.path, namespace: "home-disabled-worker" };
        }
      });
      builder.onLoad({ filter: /.*/, namespace: "home-disabled-worker" }, args => ({
        contents: `throw new Error(${JSON.stringify(`${args.path} is not enabled on Personal Home`)});`,
        loader: "js",
      }));
      builder.onResolve({ filter: /^@chronolog\/peer-session\/sqlite-cas\.wasm$/ }, () => ({ path: "shared-sqlite-wasm", namespace: "runtime-wasm" }));
      builder.onResolve({ filter: /^@chronolog\/peer-session\/zk-seat\.wasm$/ }, () => ({ path: "shared-zk-seat-wasm", namespace: "runtime-wasm" }));
      builder.onResolve({ filter: /^@jitl\/quickjs-ng-wasmfile-release-sync\/wasm$/ }, () => ({ path: "shared-qjs-wasm", namespace: "runtime-wasm" }));
      builder.onLoad({ filter: /^shared-sqlite-wasm$/, namespace: "runtime-wasm" }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/sqlite-cas.wasm`)};`,
        loader: "js",
      }));
      builder.onLoad({ filter: /^shared-zk-seat-wasm$/, namespace: "runtime-wasm" }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/zk-seat.wasm`)};`,
        loader: "js",
      }));
      builder.onLoad({ filter: /^shared-qjs-wasm$/, namespace: "runtime-wasm" }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/quickjs-ng.wasm`)};`,
        loader: "js",
      }));
      builder.onResolve({ filter: /^virtual:home-worker$/ }, () => ({ path: "virtual:home-worker", namespace: "home-virt" }));
      builder.onLoad({ filter: /^virtual:home-worker$/, namespace: "home-virt" }, () => ({
        contents: `import { servePageWorker } from '@tendriller/kit/helpers/page-worker';\nimport { definition, groups, imports, topics } from './domain.mjs';\nservePageWorker({ definition, imports, topics, groups, ...${JSON.stringify(homeWorkerOpts)} });\n`,
        loader: "js",
        resolveDir: homeSrc,
      }));
      builder.onResolve({ filter: /^@tendriller\/(core|kit)(\/.*)?$/ }, args => {
        const isCore = args.path.startsWith("@tendriller/core");
        const rest = args.path.slice(isCore ? "@tendriller/core".length : "@tendriller/kit".length).replace(/^\//, "");
        const resolved = resolvePackageExport(isCore ? sdkDir : kitDir, isCore ? sdkPkg : kitPkg, rest);
        return resolved ? { path: resolved } : undefined;
      });
    },
  };
  const browserNodeStub = {
    name: "home-browser-node-stub",
    setup(builder) {
      builder.onResolve({ filter: /^node:/ }, args => ({ path: args.path, namespace: "browser-node-stub" }));
      builder.onLoad({ filter: /.*/, namespace: "browser-node-stub" }, args => ({
        contents: `export default undefined; export const Worker = undefined; export const readFile = async () => { throw new Error(${JSON.stringify(`${args.path} is unavailable in the browser`)}); }; export const createRequire = () => { throw new Error(${JSON.stringify(`${args.path} is unavailable in the browser`)}); };`,
        loader: "js",
      }));
    },
  };
  const homeBuilt = await build({
    entryPoints: {
      page: join(homeSrc, "page.mjs"),
      worker: "virtual:home-worker",
      ...Object.fromEntries(homeModules.map(name => [name, join(homeSrc, name + ".mjs")])),
    },
    outdir: homeOut,
    bundle: true,
    format: "esm",
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
    minify: true,
    target: "es2022",
    entryNames: "[name]",
    outExtension: { ".js": ".mjs" },
    assetNames: "[name]-[hash]",
    loader: { ".wasm": "file" },
    metafile: true,
    plugins: [tendrillerPackages, browserNodeStub, noContinuationCompiler],
    logLevel: "silent",
  });
  // Coalesce esbuild's micro-chunks so Personal Home provisioning stores & browsers fetch far fewer files.
  const homeEntries = [
    "page.mjs",
    "worker.mjs",
    ...homeModules.map(name => `${name}.mjs`),
  ];
  const homeChunkFiles = Object.keys(/** @type {import("esbuild").Metafile} */ (homeBuilt.metafile).outputs)
    .map(path => relative(homeOut, resolve(path)).replaceAll("\\", "/"))
    .filter(path => path.endsWith(".mjs") && !homeEntries.includes(path));
  if (homeChunkFiles.length > 0) {
    mkdirSync(join(homeOut, "chunks"), { recursive: true });
    await groupChunks({
      directory: homeOut,
      entries: homeEntries,
      chunks: homeChunkFiles,
      roots: [
        ["page.mjs", "home-session.mjs"],
        ["worker.mjs"],
        ["first-run.mjs"],
        ["dashboard.mjs"],
        ["connect-arrival.mjs"],
        ["signin-arrival.mjs"],
      ],
      minify: true,
    });
  }
  const staticClosure = (/** @type {string[]} */ start) => {
    const seen = new Set(start);
    const ordered = [...start];
    for (let i = 0; i < ordered.length; i++) {
      const file = ordered[i];
      const full = join(homeOut, file);
      if (!existsSync(full)) continue;
      const src = readFileSync(full, "utf8");
      for (const m of src.matchAll(/\b(?:from|import)\s*["'](\.[^"']+\.mjs)["']/gu)) {
        const next = posix.normalize(posix.join(posix.dirname(file), m[1]));
        if (!next.startsWith("..") && !seen.has(next) && existsSync(join(homeOut, next))) {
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
  const homeBootModules = staticClosure(["page.mjs", "home-session.mjs"]);
  const homeWorkerModules = staticClosure(["worker.mjs"]);
  const boot = pageBootHints(homeBootModules, { modules: homeWorkerModules });
  writeJson(join(homeOut, BOOT_HINTS_FILE), boot);
  const rawHomeHtml = readFileSync(join(homeSrc, "index.html"), "utf8").replace("</head>", `
  <link rel="preload" href="./configuration.json" as="fetch">
  ${boot.modules.map(path => `<link rel="modulepreload" href="./${path}">`).join('\n  ')}
  <meta name="home-dashboard-module" content="./dashboard.mjs">
</head>`);
  const stampedHomeHtml = releaseSource
    ? rawHomeHtml.replace("</head>", `  <meta name="tendriller-bundle-commit" content="${releaseSource}">\n</head>`)
    : rawHomeHtml;
  writeFileSync(join(homeOut, "index.html"), stampedHomeHtml, "utf8");
  const domainTmp = join(homeOut, `.domain-${process.pid}-${Date.now()}.mjs`);
  await build({
    entryPoints: [join(homeSrc, "domain.mjs")],
    outfile: domainTmp,
    bundle: true,
    format: "esm",
    platform: "node",
    packages: "external",
    target: "es2022",
    plugins: [tendrillerPackages],
    logLevel: "silent",
  });
  assertNoCompiler([homeOut], root);
  let domainMod;
  try {
    domainMod = await import(`${pathToFileURL(domainTmp).href}?t=${Date.now()}`);
  } finally {
    rmSync(domainTmp, { force: true });
  }
  writeJson(join(homeOut, "definition.json"), {
    imports: domainMod.imports ?? {},
    topics: domainMod.topics ?? {},
    groups: tendrilManifest.groups ?? {},
  });
  const { computeBlobDagHash, computeCasHash, encodeTreeNode } = await import("@chronolog/peer-session/kernel");
  const treeEntries = Object.create(null);
  const staticFiles = filesUnder(homeOut)
    .map(p => relative(homeOut, p).replaceAll("\\", "/"))
    .filter(p => p !== "manifest.json" && p !== "definition.json")
    .map(rel => {
      const data = readFileSync(join(homeOut, rel));
      const ext = rel.slice(rel.lastIndexOf("."));
      const type = ext === ".html" ? "text/html; charset=utf-8" : contentType(rel);
      treeEntries[rel] = `cas:sha256-${computeBlobDagHash(data)}`;
      return { path: rel, type, size: data.length, sha256: sha256(data), blobRef: treeEntries[rel] };
    });
  const tree = encodeTreeNode({ format: "chronolog-tree/v1", entries: treeEntries });
  const treeRoot = `cas:sha256-${computeCasHash(tree.bytes, tree.links)}`;
  const bundleHash = sha256(JSON.stringify(staticFiles.map(f => [f.path, f.sha256])));
  writeJson(join(homeOut, "manifest.json"), {
    format: "tendriller-home-bundle/v1",
    version: CORE_RELEASE,
    sourceCommit: releaseSource,
    bundleHash,
    treeRoot,
    entry: "index.html",
    files: staticFiles,
    definition: "definition.json",
  });
}

/**
 * Pre-bundle the shared Tendriller browser SDK (`@tendriller/core/*`, `@tendriller/kit/*`,
 * `@chronolog/peer-session/*`) once per release into `/_tendril/runtime/<id>/sdk/` with
 * code-splitting and shared `/_tendril/runtime/<id>/wasm/*.wasm` URLs.
 */
export async function buildSharedSdkBundle(sdkDir, kitDir, runtimeId) {
  const sdkOut = join(out, "_tendril/runtime", runtimeId, "sdk");
  rmSync(sdkOut, { recursive: true, force: true });
  mkdirSync(sdkOut, { recursive: true });
  const sdkPkg = JSON.parse(readFileSync(join(sdkDir, "package.json"), "utf8"));
  const kitPkg = JSON.parse(readFileSync(join(kitDir, "package.json"), "utf8"));
  const sharedRuntimePlugin = {
    name: "tendriller-shared-sdk",
    setup(builder) {
      builder.onResolve({ filter: /^@chronolog\/peer-session\/sqlite-cas\.wasm$/ }, () => ({ path: "shared-sqlite-wasm", namespace: "runtime-wasm" }));
      builder.onResolve({ filter: /^@chronolog\/peer-session\/zk-seat\.wasm$/ }, () => ({ path: "shared-zk-seat-wasm", namespace: "runtime-wasm" }));
      builder.onResolve({ filter: /^@jitl\/quickjs-ng-wasmfile-release-sync\/wasm$/ }, () => ({ path: "shared-qjs-wasm", namespace: "runtime-wasm" }));
      builder.onLoad({ filter: /^shared-sqlite-wasm$/, namespace: "runtime-wasm" }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/sqlite-cas.wasm`)};`,
        loader: "js",
      }));
      builder.onLoad({ filter: /^shared-zk-seat-wasm$/, namespace: "runtime-wasm" }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/zk-seat.wasm`)};`,
        loader: "js",
      }));
      builder.onLoad({ filter: /^shared-qjs-wasm$/, namespace: "runtime-wasm" }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/quickjs-ng.wasm`)};`,
        loader: "js",
      }));
      builder.onResolve({ filter: /^@tendriller\/(core|kit)(\/.*)?$/ }, args => {
        const isCore = args.path.startsWith("@tendriller/core");
        const rest = args.path.slice(isCore ? "@tendriller/core".length : "@tendriller/kit".length).replace(/^\//, "");
        const resolved = resolvePackageExport(isCore ? sdkDir : kitDir, isCore ? sdkPkg : kitPkg, rest);
        return resolved ? { path: resolved } : undefined;
      });
      // Browser-only bundle: stub optional guarded `node:*` imports (e.g. Chronolog's Node worker fallback).
      builder.onResolve({ filter: /^node:/ }, args => ({ path: args.path, namespace: "browser-node-stub" }));
      builder.onLoad({ filter: /.*/, namespace: "browser-node-stub" }, args => ({
        contents: `export default undefined; export const Worker = undefined; export const createRequire = () => { throw new Error(${JSON.stringify(`${args.path} is unavailable in the browser`)}); };`,
        loader: "js",
      }));
    },
  };
  const peerSessionDir = join(root, "node_modules/@chronolog/peer-session");
  const wasmOsDir = join(root, "node_modules/@chronolog/wasm-os");
  const wasmOsPkg = JSON.parse(readFileSync(join(wasmOsDir, "package.json"), "utf8"));
  const sharedBrowserDir = join(root, "node_modules/@chronolog/browser");
  const sharedBrowserPkg = JSON.parse(readFileSync(join(sharedBrowserDir, "package.json"), "utf8"));
  const entryMap = Object.fromEntries(SHARED_SDK_ENTRIES.map(([bundleName, , kind, subpath]) => {
    const resolved = kind === "core" ? resolvePackageExport(sdkDir, sdkPkg, /** @type {string} */ (subpath))
      : kind === "kit" ? resolvePackageExport(kitDir, kitPkg, /** @type {string} */ (subpath))
      : kind === "wasm-os" ? resolvePackageExport(wasmOsDir, wasmOsPkg, /** @type {string} */ (subpath))
      : kind === "browser" ? resolvePackageExport(sharedBrowserDir, sharedBrowserPkg, /** @type {string} */ (subpath))
      : join(peerSessionDir, /** @type {string} */ (subpath));
    if (!resolved) throw new Error(`Unresolved shared SDK entry "${bundleName}" (${kind}:${subpath}).`);
    return [bundleName, resolved];
  }));
  // Loaded on demand and by few pages, and complete by themselves: no page's shared files are split for them
  const standaloneEntries = ["core-home-signin", "chronolog-zk-seat"].filter(name => Object.hasOwn(entryMap, name));
  const isolatedEntries = new Set(["kit-private-shell", "kit-verified-worker", ...standaloneEntries]);
  const sharedEntryMap = Object.fromEntries(Object.entries(entryMap).filter(([name]) => !isolatedEntries.has(name)));
  const sdkCommon = /** @satisfies {import('esbuild').BuildOptions} */ ({
    outdir: sdkOut,
    bundle: true,
    format: "esm",
    platform: "browser",
    splitting: true,
    minify: !watching && !process.env.NO_MINIFY,
    target: "es2022",
    entryNames: "[name]",
    outExtension: { ".js": ".mjs" },
    plugins: [sharedRuntimePlugin, noContinuationCompiler],
    logLevel: "warning",
  });
  // Build the shared SDK entries, and build the encrypted boot shell (`kit-private-shell`) and
  // verified-page Worker (`kit-verified-worker`) in their own isolated passes so cold private opens
  // and regular `log only` pages stay within their chunk budgets without extra shared micro-chunks.
  const [shared] = await Promise.all([
    build({
      ...sdkCommon,
      entryPoints: sharedEntryMap,
      chunkNames: "chunks/[name]-[hash]",
      metafile: true,
    }),
    ...standaloneEntries.map(name => build({ ...sdkCommon, entryPoints: { [name]: /** @type {string} */ (entryMap[name]) }, splitting: false })),
    ...(Object.hasOwn(entryMap, "kit-private-shell") ? [build({
      ...sdkCommon,
      entryPoints: { "kit-private-shell": entryMap["kit-private-shell"] },
      splitting: false,
      plugins: [
        {
          name: "external-private-shell-lazy",
          setup(b) {
            b.onResolve({ filter: /^\.\/devices-view\.mjs$/ }, args =>
              args.kind === "dynamic-import" ? { path: "./kit-devices-view.mjs", external: true } : undefined);
            b.onResolve({ filter: /^\.\/page-api\.mjs$/ }, args =>
              args.kind === "dynamic-import" ? { path: "./kit-page-api.mjs", external: true } : undefined);
          },
        },
        ...sdkCommon.plugins,
      ],
    })] : []),
    ...(Object.hasOwn(entryMap, "kit-verified-worker") ? [build({
      ...sdkCommon,
      entryPoints: { "kit-verified-worker": entryMap["kit-verified-worker"] },
      splitting: false,
      plugins: [
        {
          name: "external-page-worker",
          setup(b) {
            b.onResolve({ filter: /^\.\/page-worker\.mjs$/ }, () => ({ path: "./kit-page-worker.mjs", external: true }));
          },
        },
        ...sdkCommon.plugins,
      ],
    })] : []),
  ]);
  // Splitting leaves hundreds of small chunks; join those that pages load together.
  const entries = Object.keys(sharedEntryMap).map(name => `${name}.mjs`);
  await groupChunks({
    directory: sdkOut, entries,
    chunks: Object.keys(/** @type {import("esbuild").Metafile} */ (shared.metafile).outputs)
      .map(path => relative(sdkOut, resolve(path)).replaceAll("\\", "/")).filter(path => !entries.includes(path)),
    roots: [
      ...pageRoots(join(root, "docs/tutorial/templates")),
      ...['kit-local-sandbox.mjs', 'wasm-os-browser.mjs'].filter(f => entries.includes(f)).map(f => [f]),
    ],
    minify: sdkCommon.minify,
  });
  assertNoCompiler([sdkOut], root);
  writeFileSync(join(sdkOut, "chronolog-receipt-verifier.mjs"), 'export default "/_tendril/receipt-verifier.wasm";\n');
  const importmap = { imports: buildSdkImportmap("/_tendril/sdk") };
  writeJson(join(sdkOut, "importmap.json"), importmap);
  // The files the host sends compressed (server/src/runtime-assets.ts, COMPRESSED_RUNTIME_FILE)
  const release = dirname(sdkOut);
  if (!watching) await precompress([
    ...readdirSync(sdkOut, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.mjs')).map(name => join(sdkOut, name)),
    join(release, 'tendril.js'),
    ...readdirSync(join(release, 'wasm')).filter(name => name.endsWith('.wasm')).map(name => join(release, 'wasm', name)),
  ]);
}

// The Worker has no Node built-ins. A dependency's guarded dynamic `import("node:…")` (Chronolog's
// WASI process isolation, which falls back in-process when it fails) loads a module that throws, so
// the Worker bundle names no `node:` module and the dependency takes its fallback.
const noNodeDynamicImports = { name: 'no-node-dynamic-imports', setup(builder) {
  builder.onResolve({ filter: /^node:/ }, args => args.kind === 'dynamic-import' ? { path: args.path, namespace: 'no-node' } : undefined);
  builder.onLoad({ filter: /.*/, namespace: 'no-node' }, args => ({
    contents: `throw Object.assign(new Error(${JSON.stringify(`${args.path} is not available in the Worker`)}), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });`,
    loader: 'js',
  }));
} };

async function buildEngine() {
  mkdirSync(join(dist, "engine"), { recursive: true });
  // The engine binds the exact Chronolog session package its Worker is compiled from.
  const sessionRoot = join(root, 'node_modules/@chronolog/peer-session');
  const sessionSnapshot = () => {
    const bytes = readFileSync(join(sessionRoot, 'provenance.json'));
    const proof = JSON.parse(bytes.toString('utf8'));
    if (proof.profile !== 'chronolog-interpretation-v1' || proof.format !== 'chronolog-peer-session-package/v3')
      throw new Error('Build requires the Chronolog session package');
    const files = Object.fromEntries(Object.entries(proof.sha256).map(([name, expected]) => {
      const actual = sha256(readFileSync(join(sessionRoot, name)));
      if (actual !== expected) throw new Error(`Session package content changed: ${name}`);
      return [name, actual];
    }));
    return { provenanceSha256: sha256(bytes), files };
  };
  const session = sessionSnapshot();
  const wasmAssets = new Set(), wasmSources = new Map();
  const wasmBundlePlugin = createWorkerdWasmPlugin({
    outDir: join(dist, 'engine'),
    rootDir: root,
    onAsset: (name, source) => { wasmAssets.add(name); wasmSources.set(name, source); },
  });
  const result = await build({
    entryPoints: [join(root, "server/src/index.ts")],
    outfile: join(dist, "engine/worker.mjs"),
    plugins: [releaseIdentity, wasmBundlePlugin, noNodeDynamicImports, noContinuationCompiler],
    bundle: true,
    platform: "browser",
    conditions: ["workerd", "worker", "browser", "import", "default"],
    format: "esm",
    target: "es2022",
    external: ["cloudflare:workers"],
    metafile: true,
    logLevel: "warning",
  });
  assertNoCompiler([join(dist, "engine/worker.mjs")], root);
  if (JSON.stringify(sessionSnapshot()) !== JSON.stringify(session)) throw new Error('Session package changed while building the Worker');
  writeJson(join(dist, "engine/session-inputs.json"), session);
  writeJson(join(dist, "engine/wasm-assets.json"), [...wasmAssets].sort());
  writeJson(join(dist, "engine/inputs.json"), Object.keys(result.metafile.inputs).sort());
}
export async function buildAll() { await ensureDesktopAssets({ root }); await buildPublicArtifacts(); if (!process.argv.includes("--artifacts-only")) await buildEngine(); console.log(`Built core SDK, runtime and engine artifacts`); }
if (!process.argv.includes("--skip-initial")) await buildAll();
if (watching) {
  let timer, building = false, again = false;
  const rebuild = async () => { if (building) { again = true; return; } building = true; do { again = false; try { await buildAll(); } catch (error) { console.error(error); } } while (again); building = false; };
  const watchers = ["runtime/src", "runtime/resources.mjs", "server/src", "contract", "session", "docs", "deploy", "legal", "agent.md", "AGENTS.md", "llms.txt"].map(path => watch(join(root, path), { recursive: true }, (_event, name) => {
    if (name === "runtime-release.json" || name === "release-changelog.json") return;
    clearTimeout(timer); timer = setTimeout(rebuild, 120);
  }));
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { clearTimeout(timer); watchers.forEach(watcher => watcher.close()); process.exit(0); });
}
