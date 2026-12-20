import { BOOT_HINTS_FILE, pageBootHints } from '../tools/cli/lib/page-derivation.mjs';
import { resolveWasmArtifact, resolveWasmOsDir } from '../tools/cli/lib/wasm-os-runtime.mjs';
import { releaseSharedRoots } from "./lib/os-images.mjs";
import { installKitWasmOs } from "./lib/kit-wasm-os.mjs";
import './compile-program-sources.mjs';
// Build the application-neutral engine and its public SDK/runtime artifacts.
import { createBuildCache, buildCacheEnabled } from "./lib/build-cache.mjs";
import { assertNoCompiler, noContinuationCompiler } from "./lib/no-compiler.mjs";
import { createWorkerdWasmPlugin } from "@chronolog/peer-session/workerd-plugin";
import { cpSync, mkdirSync, existsSync, lstatSync, readdirSync, copyFileSync, rmSync, symlinkSync, watch, writeFileSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { CORE_RELEASE, CONTRACT_VERSION } from "../contract/index.mjs";
import { RUNTIME_FEATURES, RUNTIME_RESOURCES } from "../runtime/resources.mjs";
import { runtimeManifest } from "./runtime-manifest.mjs";
import { buildOnboardingAssets, TUTORIAL_FILES, tutorialSource } from "./onboarding.mjs";
import { buildBootstrap } from "./build-bootstrap.mjs";
import { buildReleaseChangelog } from "./release-changelog.mjs";
import { addRuntimeOutputs, runtimeBootClosure } from "./lib/runtime-boot.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = join(root, "server/public");
const dist = join(root, "dist");
const watching = process.argv.includes("--watch");
// esbuild through the content-keyed build cache (scripts/lib/build-cache.mjs): a build is reused
// only when its inputs, this script and the workerd plugin are byte-identical. Plugins defined
// here declare a key for the state they close over; builds whose plugins declare none always run.
const workerdPlugin = fileURLToPath(import.meta.resolve("@chronolog/peer-session/workerd-plugin"));
const buildCache = createBuildCache({ root, scripts: [fileURLToPath(import.meta.url), workerdPlugin], enabled: !watching && buildCacheEnabled() });
const build = (options, extra) => buildCache.build(options, extra);
const sha256 = data => createHash("sha256").update(data).digest("hex");
export function filesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry =>
    entry.isDirectory() ? filesUnder(join(directory, entry.name)) : [join(directory, entry.name)]);
}
const contentType = path => ({ ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".css": "text/css", ".png": "image/png", ".webp": "image/webp", ".ico": "image/x-icon", ".wasm": "application/wasm", ".txt": "text/plain", ".md": "text/markdown" }[path.slice(path.lastIndexOf("."))] || "application/octet-stream");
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
  const common = { bundle: true, format: "iife", target: "es2022", minify: !watching && !process.env.NO_MINIFY, sourcemap: watching ? "inline" : false, logLevel: "warning" };
  const graphs = {}, bootGraph = {};
  for (const [source, target, format] of [["runtime/src/index.ts", "tendril.js", "iife"], ["runtime/src/kernel.ts", "kernel.mjs", "esm"], ["runtime/src/sw.ts", "sw.js", "iife"], ["runtime/src/voice/index.ts", "voice.mjs", "esm"], ["runtime/src/voice/worker.ts", "voice-worker.js", "iife"], ["runtime/src/voice/pcm-worklet.ts", "voice-pcm-worklet.js", "iife"]]) {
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
  const { osImages, kitContent, osImageBuilds } = await releaseSharedRoots(root);
  writeJson(join(root, "server/src/runtime-release.json"), { id, version: CORE_RELEASE, features: RUNTIME_FEATURES, chronologSession, osImages, kitContent, osImageBuilds });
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
  copyFileSync(join(root, "runtime/types/kernel.d.mts"), join(runtime, "kernel.d.mts"));
  copyFileSync(join(root, "runtime/types/voice.d.mts"), join(runtime, "voice.d.mts"));
  const runtimeExports = { "./kernel": { types: "./kernel.d.mts", import: "./assets/kernel.mjs" }, "./voice": { types: "./voice.d.mts", import: "./assets/voice.mjs" }, "./manifest": "./assets/manifest.json", "./assets/*": "./assets/*" };
  writeJson(join(runtime, "package.json"), { name: "@tendriller/runtime", version: CORE_RELEASE, type: "module", description: "Tendriller browser composition, sensors and explicit voice", exports: runtimeExports, files: ["assets", "kernel.d.mts", "voice.d.mts", "inputs.json", "build-metrics.json"], tendriller: { contract: CONTRACT_VERSION, runtime: id } });
  for (const file of readdirSync(join(root, "contract"))) if (/\.(mjs|mts|json)$/.test(file) && !["tsconfig.json", "engine.d.mts", "testing.d.mts", "signatures.mjs"].includes(file)) copyFileSync(join(root, "contract", file), join(sdk, file));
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
      writeFileSync(join(sdk, folder, file), source);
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
  writeJson(join(sdk, "package.json"), { name: "@tendriller/core", version: CORE_RELEASE, type: "module", description: "Tendriller page-host client and owned application session contract", exports: { ".": { types: "./client.d.mts", import: "./client.mjs" }, "./setup": { types: "./setup.d.mts", import: "./setup.mjs" }, "./authority": { types: "./authority.d.mts", import: "./authority.mjs" }, "./browser-forks": { types: "./session/browser-forks.d.mts", import: "./session/browser-forks.mjs" }, "./source": { types: "./source.d.mts", import: "./source.mjs" }, "./upstream": { types: "./session/upstream.d.mts", import: "./session/upstream.mjs" }, "./source-tools": { types: "./source-tools.d.mts", import: "./source-tools.mjs" }, "./publication": { types: "./session/publication.d.mts", import: "./session/publication.mjs" }, "./release-url": "./session/release-url.mjs", "./private-publication": { types: "./session/private-publication.d.mts", import: "./session/private-publication.mjs" }, "./broadcasts": { types: "./broadcasts.d.mts", import: "./broadcasts.mjs" }, "./key-envelope": { types: "./key-envelope.d.mts", import: "./key-envelope.mjs" }, "./connections": { types: "./connections.d.mts", import: "./connections.mjs" }, "./contract": { types: "./index.d.mts", import: "./index.mjs" }, "./onboarding": { types: "./onboarding.d.mts", import: "./onboarding.mjs" }, "./browser": { types: "./browser.d.mts" }, "./voice": { types: "./voice.d.mts" }, "./limits": { types: "./limits.d.mts", import: "./limits.mjs" }, "./application": { types: "./application.d.mts", import: "./application.mjs" }, "./history-events": { types: "./history-events.d.mts", import: "./history-events.mjs" }, "./signals": { types: "./signals.d.mts", import: "./signals.mjs" }, "./archive": { types: "./archive.d.mts", import: "./archive.mjs" }, "./release-verify": { types: "./release-verify.d.mts", import: "./release-verify.mjs" }, "./probe": { types: "./transport-probe.d.mts", import: "./transport-probe.mjs" }, "./serverless": { types: "./serverless.d.mts", import: "./serverless.mjs" }, "./browser-owner": { types: "./session/browser.d.mts", import: "./session/browser.mjs" }, "./worker-owner": { types: "./session/worker.d.mts", import: "./session/worker.mjs" }, "./log-page": "./session/log-page.mjs", "./log-forks": { types: "./session/log-forks.d.mts", import: "./session/log-forks.mjs" }, "./log-builtins": { types: "./session/log-builtins.d.mts", import: "./session/log-builtins.mjs" }, "./log-public-reader": { types: "./session/log-public-reader.d.mts", import: "./session/log-public-reader.mjs" }, "./log-observations": { types: "./session/log-observations.d.mts", import: "./session/log-observations.mjs" }, "./log-public-source": { types: "./session/log-public-source.d.mts", import: "./session/log-public-source.mjs" }, "./log-admission": { types: "./session/log-admission.d.mts", import: "./session/log-admission.mjs" }, "./log-groups": "./session/log-groups.mjs", "./log-peers": { types: "./session/log-peers.d.mts", import: "./session/log-peers.mjs" }, "./presence": { types: "./session/presence.d.mts", import: "./session/presence.mjs" }, "./log-home": "./session/log-home.mjs", "./home-link": "./session/home-link.mjs", "./page-session": "./session/page-session.mjs", "./tool-discovery": "./session/tool-discovery.mjs", "./feedback": { types: "./feedback.d.mts", import: "./feedback.mjs" }, "./sandbox-build": "./session/sandbox-build.mjs", "./os-bridge": "./session/os-bridge.mjs", "./view-protocol": "./view-protocol.mjs", "./native-owner": { types: "./session/native.d.mts", import: "./session/native.mjs" }, "./ipc": { types: "./session/ipc.d.mts", import: "./session/ipc.mjs" }, "./transport-diagnostics": { types: "./session/transport-diagnostics.d.mts", import: "./session/transport-diagnostics.mjs" }, "./diagnostics": { types: "./session/diagnostics.d.mts", import: "./session/diagnostics.mjs" }, "./timeline": { types: "./session/timeline.d.mts", import: "./session/timeline.mjs" }, "./tunnel": { types: "./session/tunnel.d.mts", import: "./session/tunnel.mjs" }, "./publication-blobs": { types: "./session/publication-blobs.d.mts", import: "./session/publication-blobs.mjs" }, "./schema": "./v3.json" }, peerDependencies: { "@chronolog/peer-session": "*" }, peerDependenciesMeta: { "@chronolog/peer-session": { optional: true } }, tendriller: { contract: CONTRACT_VERSION, sourceCommit: releaseSource } });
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
    'agent.mjs',
    'build.mjs',
    'domain.mjs',
    'index.html',
    'page.mjs',
    'processes.mjs',
    'setup.mjs',
    'template.json',
    'worker.mjs',
  ]) {
    const destination = join(kit, 'templates/commons', file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(root, 'docs/tutorial/templates/commons', file), destination);
  }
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
  writeFileSync(
    join(kit, 'templates/desktop/desktop-assets.mjs'),
    `// Generated by scripts/build.mjs: content-addressed external desktop assets retained in R2 (/_tendril/assets/<sha256>/<name>).\n` +
      `export const EXTERNAL_DESKTOP_ASSETS = Object.freeze(${JSON.stringify(externalDesktopAssets, null, 2)});\n`,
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
    .filter(([, target]) => typeof target === 'string')
    .map(([subpath, target]) => [
      subpath === '.' ? '@chronolog/wasm-os' : `@chronolog/wasm-os/${subpath.slice(2)}`,
      `../wasm-os/${target.slice(2)}`,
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
  writeJson(join(kit, "package.json"), {
    name: "@tendriller/kit",
    version: CORE_RELEASE,
    type: "module",
    description: "Versioned UI, worker, media, build helpers and starter templates for self-hosted Tendriller pages",
    exports: {
      ".": "./index.mjs",
      "./package.json": "./package.json",
      "./starter-bar": "./ui/public-starter-bar.mjs",
      "./page-build": "./page-build.mjs",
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
    },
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
  // Link the built @tendriller/kit into repo node_modules so direct tests of docs/tutorial/
  // templates and consumers resolve `@tendriller/kit/*` identically to installed workspaces.
  if (existsSync(join(root, "node_modules"))) {
    const scopeDir = join(root, "node_modules/@tendriller");
    const kitLink = join(scopeDir, "kit");
    mkdirSync(scopeDir, { recursive: true });
    try { if (lstatSync(kitLink)) rmSync(kitLink, { recursive: true, force: true }); } catch {}
    symlinkSync(kit, kitLink, "dir");
  }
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
  return manifest;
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
  // A stable name too: page Workers fetch it from their own host (`/_tendril/sequence-verifier.wasm`)
  // when a proof first needs it, and check its pinned hash before use
  copyFileSync(join(root, "node_modules/@chronolog/peer-session/wasm/sequence-verifier.wasm"), join(target, "sequence-verifier.wasm"));
}

export async function buildHomeBundle(sdkDir, kitDir, runtimeId) {
  const homeSrc = join(root, "docs/tutorial/templates/home");
  const homeOut = join(out, "_tendril/home-bundle");
  rmSync(homeOut, { recursive: true, force: true });
  mkdirSync(homeOut, { recursive: true });
  const sdkPkg = JSON.parse(readFileSync(join(sdkDir, "package.json"), "utf8"));
  const kitPkg = JSON.parse(readFileSync(join(kitDir, "package.json"), "utf8"));
  const resolvePkgExport = (dir, pkg, subpath) => {
    const key = subpath ? `./${subpath}` : ".";
    const direct = pkg.exports?.[key];
    const target = typeof direct === "string" ? direct : direct?.import;
    if (target) return join(dir, target);
    for (const [pattern, val] of Object.entries(pkg.exports ?? {})) {
      if (!pattern.includes("*")) continue;
      const [prefix, suffix] = pattern.split("*");
      if (key.startsWith(prefix) && key.endsWith(suffix)) {
        const match = key.slice(prefix.length, suffix ? -suffix.length : undefined);
        const mapped = (typeof val === "string" ? val : val?.import)?.replace("*", match);
        if (mapped) return join(dir, mapped);
      }
    }
    return null;
  };
  // Keep the browser's lazy routes and shared device session as publication files.
  // Other dependency-internal dynamic imports stay bundled (every file costs a host reservation).
  const homeModules = ["first-run", "dashboard", "connect-arrival", "home-session"];
  const homeImports = new Set(homeModules.map(name => `./${name}.mjs`));
  // The verifier payloads are dynamic imports in the pinned SDK. Keep one
  // published copy of each, fetched only when that verifier is requested.
  // General splitting creates dozens of files, each needing a host reservation.
  const chunks = join(dirname(fileURLToPath(import.meta.resolve("@chronolog/peer-session/browser"))), "chunks");
  const verifierFiles = readdirSync(chunks).filter(name =>
    /^(?:page-replay-wasm|attest-quorum-wasm|finality-verifiers-wasm\.generated)-[A-Z0-9]+\.mjs$/u.test(name)).sort();
  const tendrillerPackages = {
    name: "tendriller-packages",
    setup(builder) {
      builder.onResolve({ filter: /^\.\/.*\.mjs$/ }, args => {
        if (args.resolveDir === homeSrc && homeImports.has(args.path)) return {path:args.path, external:true};
        if (args.kind === "dynamic-import" && args.resolveDir === chunks && verifierFiles.includes(args.path.slice(2))) {
          return {path:args.path, external:true};
        }
      });
      builder.onResolve({ filter: /^@chronolog\/peer-session\/sqlite-cas\.wasm$/ }, () => ({ path: "shared-sqlite-wasm", namespace: "runtime-wasm" }));
      builder.onResolve({ filter: /^@jitl\/quickjs-ng-wasmfile-release-sync\/wasm$/ }, () => ({ path: "shared-qjs-wasm", namespace: "runtime-wasm" }));
      builder.onLoad({ filter: /^shared-sqlite-wasm$/, namespace: "runtime-wasm" }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/sqlite-cas.wasm`)};`,
        loader: "js",
      }));
      builder.onLoad({ filter: /^shared-qjs-wasm$/, namespace: "runtime-wasm" }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/quickjs-ng.wasm`)};`,
        loader: "js",
      }));
      builder.onResolve({ filter: /^@tendriller\/(core|kit)(\/.*)?$/ }, args => {
        const isCore = args.path.startsWith("@tendriller/core");
        const rest = args.path.slice(isCore ? "@tendriller/core".length : "@tendriller/kit".length).replace(/^\//, "");
        const resolved = resolvePkgExport(isCore ? sdkDir : kitDir, isCore ? sdkPkg : kitPkg, rest);
        return resolved ? { path: resolved } : undefined;
      });
    },
  };
  await build({
    entryPoints: [
      ...["page", "worker", ...homeModules].map(name => join(homeSrc, name + ".mjs")),
      ...verifierFiles.map(name => join(chunks, name)),
    ],
    outdir: homeOut,
    bundle: true,
    format: "esm",
    splitting: false,
    minify: true,
    target: "es2022",
    entryNames: "[name]",
    outExtension: { ".js": ".mjs" },
    assetNames: "[name]-[hash]",
    loader: { ".wasm": "file" },
    plugins: [tendrillerPackages, noContinuationCompiler],
    logLevel: "silent",
  }, { name: "home-bundle", pluginKeys: { "tendriller-packages": runtimeId, "no-continuation-compiler": "v1" }, inputs: () => [join(sdkDir, "package.json"), join(kitDir, "package.json")] });
  // Like the page builder, start the config alongside the entry module.
  // The setup, connect and dashboard routes all use this same device module.
  const boot = pageBootHints(['page.mjs', 'home-session.mjs']);
  writeJson(join(homeOut, BOOT_HINTS_FILE), boot);
  const rawHomeHtml = readFileSync(join(homeSrc, "index.html"), "utf8").replace("</head>", `
  <link rel="preload" href="./configuration.json" as="fetch" crossorigin>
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
  const tendrilManifest = JSON.parse(readFileSync(join(homeSrc, "tendril.json"), "utf8"));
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
  const resolvePkgExport = (dir, pkg, subpath) => {
    const key = subpath ? `./${subpath}` : ".";
    const direct = pkg.exports?.[key];
    const target = typeof direct === "string" ? direct : direct?.import;
    if (target) return join(dir, target);
    for (const [pattern, val] of Object.entries(pkg.exports ?? {})) {
      if (!pattern.includes("*")) continue;
      const [prefix, suffix] = pattern.split("*");
      if (key.startsWith(prefix) && key.endsWith(suffix)) {
        const match = key.slice(prefix.length, suffix ? -suffix.length : undefined);
        const mapped = (typeof val === "string" ? val : val?.import)?.replace("*", match);
        if (mapped) return join(dir, mapped);
      }
    }
    return null;
  };
  const sharedRuntimePlugin = {
    name: "tendriller-shared-sdk",
    setup(builder) {
      builder.onResolve({ filter: /^@chronolog\/peer-session\/sqlite-cas\.wasm$/ }, () => ({ path: "shared-sqlite-wasm", namespace: "runtime-wasm" }));
      builder.onResolve({ filter: /^@jitl\/quickjs-ng-wasmfile-release-sync\/wasm$/ }, () => ({ path: "shared-qjs-wasm", namespace: "runtime-wasm" }));
      builder.onLoad({ filter: /^shared-sqlite-wasm$/, namespace: "runtime-wasm" }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/sqlite-cas.wasm`)};`,
        loader: "js",
      }));
      builder.onLoad({ filter: /^shared-qjs-wasm$/, namespace: "runtime-wasm" }, () => ({
        contents: `export default ${JSON.stringify(`/_tendril/runtime/${runtimeId}/wasm/quickjs-ng.wasm`)};`,
        loader: "js",
      }));
      builder.onResolve({ filter: /^@tendriller\/(core|kit)(\/.*)?$/ }, args => {
        const isCore = args.path.startsWith("@tendriller/core");
        const rest = args.path.slice(isCore ? "@tendriller/core".length : "@tendriller/kit".length).replace(/^\//, "");
        const resolved = resolvePkgExport(isCore ? sdkDir : kitDir, isCore ? sdkPkg : kitPkg, rest);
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
  const entryMap = {
    "core": resolvePkgExport(sdkDir, sdkPkg, ""),
    "core-browser-owner": resolvePkgExport(sdkDir, sdkPkg, "browser-owner"),
    "core-browser-forks": resolvePkgExport(sdkDir, sdkPkg, "browser-forks"),
    "core-log-admission": resolvePkgExport(sdkDir, sdkPkg, "log-admission"),
    "core-source": resolvePkgExport(sdkDir, sdkPkg, "source"),
    "core-worker-owner": resolvePkgExport(sdkDir, sdkPkg, "worker-owner"),
    "core-tool-discovery": resolvePkgExport(sdkDir, sdkPkg, "tool-discovery"),
    "core-sandbox-build": resolvePkgExport(sdkDir, sdkPkg, "sandbox-build"),
    "core-os-bridge": resolvePkgExport(sdkDir, sdkPkg, "os-bridge"),
    "core-view-protocol": resolvePkgExport(sdkDir, sdkPkg, "view-protocol"),
    "core-publication": resolvePkgExport(sdkDir, sdkPkg, "publication"),
    "core-release-url": resolvePkgExport(sdkDir, sdkPkg, "release-url"),
    "kit": resolvePkgExport(kitDir, kitPkg, ""),
    "kit-connection": resolvePkgExport(kitDir, kitPkg, "connection"),
    "kit-page-worker": resolvePkgExport(kitDir, kitPkg, "helpers/page-worker"),
    "kit-view-renderer": resolvePkgExport(kitDir, kitPkg, "helpers/view-renderer"),
    "kit-gui-reconcile": resolvePkgExport(kitDir, kitPkg, "helpers/gui-reconcile"),
    "kit-gui-runtime": resolvePkgExport(kitDir, kitPkg, "helpers/gui-runtime"),
    "kit-xterm-terminal": resolvePkgExport(kitDir, kitPkg, "helpers/xterm-terminal"),
    "kit-code-editor": resolvePkgExport(kitDir, kitPkg, "helpers/code-editor"),
    "kit-local-llm-server": resolvePkgExport(kitDir, kitPkg, "helpers/local-llm-server"),
    "kit-local-sandbox": resolvePkgExport(kitDir, kitPkg, "helpers/local-sandbox"),
    "kit-pkg-registry": resolvePkgExport(kitDir, kitPkg, "helpers/pkg-registry"),
    "kit-wasm-builder": resolvePkgExport(kitDir, kitPkg, "helpers/wasm-builder"),
    "kit-build-plan": resolvePkgExport(kitDir, kitPkg, "helpers/build-plan"),
    "kit-builds-session": resolvePkgExport(kitDir, kitPkg, "helpers/builds-session"),
    "kit-provisional-proc": resolvePkgExport(kitDir, kitPkg, "helpers/provisional-proc"),
    "kit-process-scheduler": resolvePkgExport(kitDir, kitPkg, "helpers/process-scheduler"),
    "kit-canvas-view": resolvePkgExport(kitDir, kitPkg, "helpers/canvas-view"),
    "kit-vfs-bridge": resolvePkgExport(kitDir, kitPkg, "helpers/vfs-bridge"),
    "kit-room-agents": resolvePkgExport(kitDir, kitPkg, "helpers/room-agents"),
    "kit-agent-connect": resolvePkgExport(kitDir, kitPkg, "helpers/agent-connect"),
    "kit-agent-pipe": resolvePkgExport(kitDir, kitPkg, "helpers/agent-pipe"),
    "kit-boot-fetch": resolvePkgExport(kitDir, kitPkg, "helpers/boot-fetch"),
    "kit-browser-profile": resolvePkgExport(kitDir, kitPkg, "helpers/browser-profile"),
    "kit-deep-link": resolvePkgExport(kitDir, kitPkg, "helpers/deep-link"),
    "kit-demand": resolvePkgExport(kitDir, kitPkg, "helpers/demand"),
    "kit-derived-binding": resolvePkgExport(kitDir, kitPkg, "helpers/derived-binding"),
    "kit-derived-command": resolvePkgExport(kitDir, kitPkg, "helpers/derived-command"),
    "kit-http-egress": resolvePkgExport(kitDir, kitPkg, "helpers/http-egress"),
    "kit-lazy-media": resolvePkgExport(kitDir, kitPkg, "helpers/lazy-media"),
    "kit-live-presence": resolvePkgExport(kitDir, kitPkg, "helpers/live-presence"),
    "kit-network-status": resolvePkgExport(kitDir, kitPkg, "helpers/network-status"),
    "kit-os-settlement": resolvePkgExport(kitDir, kitPkg, "helpers/os-settlement"),
    "kit-page-element": resolvePkgExport(kitDir, kitPkg, "helpers/page-element"),
    "kit-pinned-interface": resolvePkgExport(kitDir, kitPkg, "helpers/pinned-interface"),
    "kit-presence": resolvePkgExport(kitDir, kitPkg, "helpers/presence"),
    "kit-previews": resolvePkgExport(kitDir, kitPkg, "helpers/previews"),
    "kit-markdown": resolvePkgExport(kitDir, kitPkg, "helpers/markdown"),
    "kit-member-names": resolvePkgExport(kitDir, kitPkg, "helpers/member-names"),
    "kit-name-line": resolvePkgExport(kitDir, kitPkg, "helpers/name-line"),
    "kit-page-storage": resolvePkgExport(kitDir, kitPkg, "helpers/page-storage"),
    "kit-persisted-view": resolvePkgExport(kitDir, kitPkg, "helpers/persisted-view"),
    "kit-simulation-runtime": resolvePkgExport(kitDir, kitPkg, "helpers/simulation-runtime"),
    "kit-step-link": resolvePkgExport(kitDir, kitPkg, "helpers/step-link"),
    "kit-submission-state": resolvePkgExport(kitDir, kitPkg, "helpers/submission-state"),
    "kit-trust": resolvePkgExport(kitDir, kitPkg, "helpers/trust"),
    "kit-virtual-http-effects": resolvePkgExport(kitDir, kitPkg, "helpers/virtual-http-effects"),
    "kit-window-group": resolvePkgExport(kitDir, kitPkg, "helpers/window-group"),
    "kit-interaction": resolvePkgExport(kitDir, kitPkg, "helpers/interaction"),
    "kit-operation": resolvePkgExport(kitDir, kitPkg, "helpers/operation"),
    "kit-operation-view": resolvePkgExport(kitDir, kitPkg, "helpers/operation-view"),
    "kit-devices-view": resolvePkgExport(kitDir, kitPkg, "helpers/devices-view"),
    "kit-forks-view": resolvePkgExport(kitDir, kitPkg, "helpers/forks-view"),
    "kit-diagnostics-panel": resolvePkgExport(kitDir, kitPkg, "helpers/diagnostics-panel"),
    "kit-router": resolvePkgExport(kitDir, kitPkg, "helpers/router"),
    "kit-branch-view": resolvePkgExport(kitDir, kitPkg, "helpers/branch-view"),
    "kit-inline-copy": resolvePkgExport(kitDir, kitPkg, "helpers/inline-copy"),
    "kit-activity-progress": resolvePkgExport(kitDir, kitPkg, "helpers/activity-progress"),
    "kit-release-url": resolvePkgExport(kitDir, kitPkg, "helpers/release-url"),
    "kit-source-preview": resolvePkgExport(kitDir, kitPkg, "helpers/source-preview"),
    "kit-direct-p2p": resolvePkgExport(kitDir, kitPkg, "helpers/direct-p2p"),
    "kit-starter-bar": resolvePkgExport(kitDir, kitPkg, "starter-bar"),
    "kit-ui-foundation": resolvePkgExport(kitDir, kitPkg, "ui/foundation"),
    "kit-ui-design": resolvePkgExport(kitDir, kitPkg, "ui/design"),
    "kit-ui-charts": resolvePkgExport(kitDir, kitPkg, "ui/charts"),
    "chronolog-browser": join(peerSessionDir, "browser.mjs"),
    "chronolog-kernel": join(peerSessionDir, "kernel.mjs"),
    "wasm-os-browser": resolvePkgExport(wasmOsDir, wasmOsPkg, "browser"),
    "wasm-os-build-claims": resolvePkgExport(wasmOsDir, wasmOsPkg, "build-claims"),
    "wasm-os-effect-jobs": resolvePkgExport(wasmOsDir, wasmOsPkg, "effect-jobs"),
    "wasm-os-fork": resolvePkgExport(wasmOsDir, wasmOsPkg, "fork"),
    "wasm-os-friendly-errors": resolvePkgExport(wasmOsDir, wasmOsPkg, "friendly-errors"),
    "wasm-os-http": resolvePkgExport(wasmOsDir, wasmOsPkg, "http"),
    "wasm-os-jobs": resolvePkgExport(wasmOsDir, wasmOsPkg, "jobs"),
    "wasm-os-notebook-kernel": resolvePkgExport(wasmOsDir, wasmOsPkg, "notebook-kernel"),
    "wasm-os-notebook-outputs": resolvePkgExport(wasmOsDir, wasmOsPkg, "notebook-outputs"),
    "wasm-os-proc-coprocessor": resolvePkgExport(wasmOsDir, wasmOsPkg, "proc-coprocessor"),
    "wasm-os-proc-interactions": resolvePkgExport(wasmOsDir, wasmOsPkg, "proc-interactions"),
    "wasm-os-proc-templates": resolvePkgExport(wasmOsDir, wasmOsPkg, "proc-templates"),
    "wasm-os-provenance": resolvePkgExport(wasmOsDir, wasmOsPkg, "provenance"),
    "wasm-os-timeline": resolvePkgExport(wasmOsDir, wasmOsPkg, "timeline"),
    "wasm-os-zk-verifier": resolvePkgExport(wasmOsDir, wasmOsPkg, "zk-verifier"),
  };
  await build({
    entryPoints: entryMap,
    outdir: sdkOut,
    bundle: true,
    format: "esm",
    platform: "browser",
    splitting: true,
    minify: !watching && !process.env.NO_MINIFY,
    target: "es2022",
    entryNames: "[name]",
    chunkNames: "chunks/[name]-[hash]",
    outExtension: { ".js": ".mjs" },
    plugins: [sharedRuntimePlugin, noContinuationCompiler],
    logLevel: "warning",
  }, { name: "shared-sdk", pluginKeys: { "tendriller-shared-sdk": runtimeId, "no-continuation-compiler": "v1" }, inputs: () => [join(sdkDir, "package.json"), join(kitDir, "package.json")] });
  assertNoCompiler([sdkOut], root);
  writeFileSync(join(sdkOut, "chronolog-sequence-verifier.mjs"), 'export default "/_tendril/sequence-verifier.wasm";\n');
  const importmap = {
    imports: {
      "@tendriller/core": "/_tendril/sdk/core.mjs",
      "@tendriller/core/browser-owner": "/_tendril/sdk/core-browser-owner.mjs",
      "@tendriller/core/browser-forks": "/_tendril/sdk/core-browser-forks.mjs",
      "@tendriller/core/log-admission": "/_tendril/sdk/core-log-admission.mjs",
      "@tendriller/core/source": "/_tendril/sdk/core-source.mjs",
      "@tendriller/core/worker-owner": "/_tendril/sdk/core-worker-owner.mjs",
      "@tendriller/core/tool-discovery": "/_tendril/sdk/core-tool-discovery.mjs",
      "@tendriller/core/sandbox-build": "/_tendril/sdk/core-sandbox-build.mjs",
      "@tendriller/core/os-bridge": "/_tendril/sdk/core-os-bridge.mjs",
      "@tendriller/core/view-protocol": "/_tendril/sdk/core-view-protocol.mjs",
      "@tendriller/core/publication": "/_tendril/sdk/core-publication.mjs",
      "@tendriller/core/release-url": "/_tendril/sdk/core-release-url.mjs",
      "@tendriller/kit": "/_tendril/sdk/kit.mjs",
      "@tendriller/kit/connection": "/_tendril/sdk/kit-connection.mjs",
      "@tendriller/kit/helpers/page-worker": "/_tendril/sdk/kit-page-worker.mjs",
      "@tendriller/kit/helpers/view-renderer": "/_tendril/sdk/kit-view-renderer.mjs",
      "@tendriller/kit/helpers/gui-reconcile": "/_tendril/sdk/kit-gui-reconcile.mjs",
      "@tendriller/kit/helpers/gui-runtime": "/_tendril/sdk/kit-gui-runtime.mjs",
      "@tendriller/kit/helpers/xterm-terminal": "/_tendril/sdk/kit-xterm-terminal.mjs",
      "@tendriller/kit/helpers/code-editor": "/_tendril/sdk/kit-code-editor.mjs",
      "@tendriller/kit/helpers/local-llm-server": "/_tendril/sdk/kit-local-llm-server.mjs",
      "@tendriller/kit/helpers/local-sandbox": "/_tendril/sdk/kit-local-sandbox.mjs",
      "@tendriller/kit/helpers/pkg-registry": "/_tendril/sdk/kit-pkg-registry.mjs",
      "@tendriller/kit/helpers/wasm-builder": "/_tendril/sdk/kit-wasm-builder.mjs",
      "@tendriller/kit/helpers/build-plan": "/_tendril/sdk/kit-build-plan.mjs",
      "@tendriller/kit/helpers/builds-session": "/_tendril/sdk/kit-builds-session.mjs",
      "@tendriller/kit/helpers/provisional-proc": "/_tendril/sdk/kit-provisional-proc.mjs",
      "@tendriller/kit/helpers/process-scheduler": "/_tendril/sdk/kit-process-scheduler.mjs",
      "@tendriller/kit/helpers/canvas-view": "/_tendril/sdk/kit-canvas-view.mjs",
      "@tendriller/kit/helpers/vfs-bridge": "/_tendril/sdk/kit-vfs-bridge.mjs",
      "@tendriller/kit/helpers/room-agents": "/_tendril/sdk/kit-room-agents.mjs",
      "@tendriller/kit/helpers/agent-connect": "/_tendril/sdk/kit-agent-connect.mjs",
      "@tendriller/kit/helpers/agent-pipe": "/_tendril/sdk/kit-agent-pipe.mjs",
      "@tendriller/kit/helpers/boot-fetch": "/_tendril/sdk/kit-boot-fetch.mjs",
      "@tendriller/kit/helpers/browser-profile": "/_tendril/sdk/kit-browser-profile.mjs",
      "@tendriller/kit/helpers/deep-link": "/_tendril/sdk/kit-deep-link.mjs",
      "@tendriller/kit/helpers/demand": "/_tendril/sdk/kit-demand.mjs",
      "@tendriller/kit/helpers/derived-binding": "/_tendril/sdk/kit-derived-binding.mjs",
      "@tendriller/kit/helpers/derived-command": "/_tendril/sdk/kit-derived-command.mjs",
      "@tendriller/kit/helpers/http-egress": "/_tendril/sdk/kit-http-egress.mjs",
      "@tendriller/kit/helpers/lazy-media": "/_tendril/sdk/kit-lazy-media.mjs",
      "@tendriller/kit/helpers/live-presence": "/_tendril/sdk/kit-live-presence.mjs",
      "@tendriller/kit/helpers/network-status": "/_tendril/sdk/kit-network-status.mjs",
      "@tendriller/kit/helpers/os-settlement": "/_tendril/sdk/kit-os-settlement.mjs",
      "@tendriller/kit/helpers/page-element": "/_tendril/sdk/kit-page-element.mjs",
      "@tendriller/kit/helpers/pinned-interface": "/_tendril/sdk/kit-pinned-interface.mjs",
      "@tendriller/kit/helpers/presence": "/_tendril/sdk/kit-presence.mjs",
      "@tendriller/kit/helpers/previews": "/_tendril/sdk/kit-previews.mjs",
      "@tendriller/kit/helpers/markdown": "/_tendril/sdk/kit-markdown.mjs",
      "@tendriller/kit/helpers/member-names": "/_tendril/sdk/kit-member-names.mjs",
      "@tendriller/kit/helpers/name-line": "/_tendril/sdk/kit-name-line.mjs",
      "@tendriller/kit/helpers/page-storage": "/_tendril/sdk/kit-page-storage.mjs",
      "@tendriller/kit/helpers/persisted-view": "/_tendril/sdk/kit-persisted-view.mjs",
      "@tendriller/kit/helpers/simulation-runtime": "/_tendril/sdk/kit-simulation-runtime.mjs",
      "@tendriller/kit/helpers/step-link": "/_tendril/sdk/kit-step-link.mjs",
      "@tendriller/kit/helpers/submission-state": "/_tendril/sdk/kit-submission-state.mjs",
      "@tendriller/kit/helpers/trust": "/_tendril/sdk/kit-trust.mjs",
      "@tendriller/kit/helpers/virtual-http-effects": "/_tendril/sdk/kit-virtual-http-effects.mjs",
      "@tendriller/kit/helpers/window-group": "/_tendril/sdk/kit-window-group.mjs",
      "@tendriller/kit/helpers/interaction": "/_tendril/sdk/kit-interaction.mjs",
      "@tendriller/kit/helpers/operation": "/_tendril/sdk/kit-operation.mjs",
      "@tendriller/kit/helpers/operation-view": "/_tendril/sdk/kit-operation-view.mjs",
      "@tendriller/kit/helpers/devices-view": "/_tendril/sdk/kit-devices-view.mjs",
      "@tendriller/kit/helpers/forks-view": "/_tendril/sdk/kit-forks-view.mjs",
      "@tendriller/kit/helpers/diagnostics-panel": "/_tendril/sdk/kit-diagnostics-panel.mjs",
      "@tendriller/kit/helpers/router": "/_tendril/sdk/kit-router.mjs",
      "@tendriller/kit/helpers/branch-view": "/_tendril/sdk/kit-branch-view.mjs",
      "@tendriller/kit/helpers/inline-copy": "/_tendril/sdk/kit-inline-copy.mjs",
      "@tendriller/kit/helpers/activity-progress": "/_tendril/sdk/kit-activity-progress.mjs",
      "@tendriller/kit/helpers/release-url": "/_tendril/sdk/kit-release-url.mjs",
      "@tendriller/kit/helpers/source-preview": "/_tendril/sdk/kit-source-preview.mjs",
      "@tendriller/kit/helpers/direct-p2p": "/_tendril/sdk/kit-direct-p2p.mjs",
      "@tendriller/kit/starter-bar": "/_tendril/sdk/kit-starter-bar.mjs",
      "@tendriller/kit/ui/foundation": "/_tendril/sdk/kit-ui-foundation.mjs",
      "@tendriller/kit/ui/design": "/_tendril/sdk/kit-ui-design.mjs",
      "@tendriller/kit/ui/charts": "/_tendril/sdk/kit-ui-charts.mjs",
      "@chronolog/peer-session": "/_tendril/sdk/chronolog-browser.mjs",
      "@chronolog/peer-session/browser": "/_tendril/sdk/chronolog-browser.mjs",
      "@chronolog/peer-session/kernel": "/_tendril/sdk/chronolog-kernel.mjs",
      "@chronolog/peer-session/sequence-verifier.wasm": "/_tendril/sdk/chronolog-sequence-verifier.mjs",
      "@chronolog/wasm-os/browser": "/_tendril/sdk/wasm-os-browser.mjs",
      "@chronolog/wasm-os/build-claims": "/_tendril/sdk/wasm-os-build-claims.mjs",
      "@chronolog/wasm-os/effect-jobs": "/_tendril/sdk/wasm-os-effect-jobs.mjs",
      "@chronolog/wasm-os/fork": "/_tendril/sdk/wasm-os-fork.mjs",
      "@chronolog/wasm-os/friendly-errors": "/_tendril/sdk/wasm-os-friendly-errors.mjs",
      "@chronolog/wasm-os/http": "/_tendril/sdk/wasm-os-http.mjs",
      "@chronolog/wasm-os/jobs": "/_tendril/sdk/wasm-os-jobs.mjs",
      "@chronolog/wasm-os/notebook-kernel": "/_tendril/sdk/wasm-os-notebook-kernel.mjs",
      "@chronolog/wasm-os/notebook-outputs": "/_tendril/sdk/wasm-os-notebook-outputs.mjs",
      "@chronolog/wasm-os/proc-coprocessor": "/_tendril/sdk/wasm-os-proc-coprocessor.mjs",
      "@chronolog/wasm-os/proc-interactions": "/_tendril/sdk/wasm-os-proc-interactions.mjs",
      "@chronolog/wasm-os/proc-templates": "/_tendril/sdk/wasm-os-proc-templates.mjs",
      "@chronolog/wasm-os/provenance": "/_tendril/sdk/wasm-os-provenance.mjs",
      "@chronolog/wasm-os/timeline": "/_tendril/sdk/wasm-os-timeline.mjs",
      "@chronolog/wasm-os/zk-verifier": "/_tendril/sdk/wasm-os-zk-verifier.mjs",
    },
  };
  writeJson(join(sdkOut, "importmap.json"), importmap);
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
  }, {
    // The commit is stamped in, so the Worker is reused only within one commit. The wasm plugin
    // copies each WASM module beside the Worker and reports it: those copies are outputs too.
    name: "engine-worker",
    pluginKeys: { "release-source": releaseSource, "chronolog-workerd-wasm": "dist/engine", "no-node-dynamic-imports": "v1", "no-continuation-compiler": "v1" },
    inputs: () => [...wasmSources.values()],
    outputs: () => [...wasmSources.keys()].map(name => join(dist, "engine", name)),
    data: () => [...wasmAssets].sort(),
    replay: names => names.forEach(name => wasmAssets.add(name)),
  });
  assertNoCompiler([join(dist, "engine/worker.mjs")], root);
  if (JSON.stringify(sessionSnapshot()) !== JSON.stringify(session)) throw new Error('Session package changed while building the Worker');
  writeJson(join(dist, "engine/session-inputs.json"), session);
  writeJson(join(dist, "engine/wasm-assets.json"), [...wasmAssets].sort());
  writeJson(join(dist, "engine/inputs.json"), Object.keys(result.metafile.inputs).sort());
}
export async function buildAll() { await buildPublicArtifacts(); if (!process.argv.includes("--artifacts-only")) await buildEngine(); console.log(`Built core SDK, runtime and engine artifacts (${buildCache.summary()})`); }
if (!process.argv.includes("--skip-initial")) await buildAll();
if (watching) {
  let timer, building = false, again = false;
  const rebuild = async () => { if (building) { again = true; return; } building = true; do { again = false; try { await buildAll(); } catch (error) { console.error(error); } } while (again); building = false; };
  const watchers = ["runtime/src", "runtime/resources.mjs", "runtime/types", "server/src", "contract", "session", "docs", "deploy", "legal", "agent.md", "AGENTS.md", "llms.txt"].map(path => watch(join(root, path), { recursive: true }, (_event, name) => {
    if (name === "runtime-release.json" || name === "release-changelog.json") return;
    clearTimeout(timer); timer = setTimeout(rebuild, 120);
  }));
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { clearTimeout(timer); watchers.forEach(watcher => watcher.close()); process.exit(0); });
}
