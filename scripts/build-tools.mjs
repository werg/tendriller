import { packArchive } from './archive-metadata.mjs';
// Optional Node artifacts consume the built public packages. They are never
// imported by the Worker or the browser runtime.
import { build } from 'esbuild';
import { writeEntryTypes } from './lib/package-types.mjs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, existsSync, copyFileSync } from 'node:fs';
import { resolve, join, basename } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { assets, manifest as runtimeManifest } from '../tools/preview/lib/preview-bundle.mjs';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist');
const out = join(dist, 'tools');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'bin'), { recursive: true });
mkdirSync(join(out, 'lib'), { recursive: true });
const notices = new Map();
const inputs = new Set();

function recordNotices(files) {
  for (const file of Object.keys(files)) {
    const absolute = resolve(root, file).replaceAll('\\', '/');
    const marker = absolute.lastIndexOf('/node_modules/');
    if (marker < 0) continue;
    const parts = absolute.slice(marker + 14).split('/');
    const name = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    if (name.startsWith('@tendriller/')) continue;
    const directory = absolute.slice(0, marker) + '/node_modules/' + name;
    if (!existsSync(join(directory, 'package.json'))) continue;
    const dependency = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    const key = `${dependency.name}@${dependency.version}`;
    if (notices.has(key)) continue;
    let names = readdirSync(directory).filter(name => /^(?:licen[cs]e|notice|copying)(?:\.|$)/i.test(name));
    if (!names.length) names = readdirSync(directory).filter(name => /^readme(?:\.|$)/i.test(name));
    if (!names.length) throw Error(`No distributed license or notice found for ${key}`);
    notices.set(key, key + '\n' + names.sort().map(name => `${name}\n${readFileSync(join(directory, name), 'utf8')}`).join('\n\n'));
  }
}

const embeddedRuntime = { name: 'target-preview-runtime', setup(builder) {
  builder.onLoad({ filter: /[/\\]preview-bundle\.mjs$/ }, () => ({ loader: 'js', resolveDir: join(root, 'tools'),
    contents: `export const manifest=${JSON.stringify(runtimeManifest)}; export const assets=${JSON.stringify(assets)};`,
  }));
} };
// The embedded runtime plugin closes over the built runtime's manifest and assets.
const previewLibrary = { name: 'shared-preview-library', setup(builder) {
  builder.onResolve({ filter: /^\.\.\/lib\/preview\.mjs$/ }, () => ({ path: '../lib/preview.mjs', external: true }));
} };
// An executable checks the Node version before it loads the command (lib/cli.mjs, lib/git-remote.mjs), so an npm install
// on an older Node is refused with a message rather than failing on a missing built-in.
const commandLibraries = { name: 'command-libraries', setup(builder) {
  builder.onResolve({ filter: /^\.\.\/lib\/(?:cli|git-remote|node-version)\.mjs$/ }, args => ({ path: args.path, external: true }));
} };

// Reading a page's source needs the application's own Chronolog: from core, loaded when used, so
// the command starts without it.
const sourceReaders = { name: 'source-readers', setup(builder) {
  builder.onResolve({ filter: /^\.{1,2}\/(?:.*\/)?source-upstreams\.mjs$/ }, () => ({ path: '@tendriller/core/source-upstreams', external: true }));
  builder.onResolve({ filter: /^\.{1,2}\/(?:.*\/)?source\.mjs$/ }, ({ kind }) => (kind === 'dynamic-import' ? { path: '@tendriller/core/source', external: true } : undefined));
} };

// What makes a device's id from its key is a few lines of Chronolog's: bundled, so that a command that
// opens no session starts without Chronolog installed.
const deviceIds = { name: 'device-ids', setup(builder) {
  const path = fileURLToPath(import.meta.resolve('@chronolog/peer-session/canonical'));
  builder.onResolve({ filter: /^@chronolog\/peer-session\/canonical$/ }, () => ({ path }));
} };

async function bundle(source, target, plugins = []) {
  const result = await build({ absWorkingDir: root, entryPoints: [join(root, source)], outfile: join(out, target),
    bundle: true, platform: 'node', format: 'esm', target: 'node24', logLevel: 'warning', metafile: true,
    // Native ownership loads the application's own Chronolog and core packages at run time.
    // @chronolog/pack (the pinned page and reducer builds) is bundled: it is tooling, not part of
    // the application's session, and it loads its pinned esbuild-wasm from this package's own
    // dependencies (see `dependencies` below).
    external: ['bufferutil', 'utf-8-validate', '@chronolog/peer-session', '@chronolog/peer-session/*', 'esbuild-wasm', 'esbuild', '@tendriller/core/native-owner', '@tendriller/core/ipc', '@tendriller/core/source', '@tendriller/core/source-tools', '@tendriller/core/source-upstreams', '@tendriller/core/upstream', '@tendriller/core/publication', '@tendriller/core/sandbox-build', '@tendriller/core/os-bridge', '@tendriller/core/view-protocol', '@tendriller/kit', '@tendriller/kit/*'], plugins: [embeddedRuntime, sourceReaders, deviceIds, ...plugins],
    banner: { js: "import {createRequire as bundleRequire} from 'node:module'; const require=bundleRequire(import.meta.url);" },
  });
  for (const input of Object.keys(result.metafile.inputs)) inputs.add(input);
  recordNotices(result.metafile.inputs);
}

/** The modules a program imports: each one's source, bundled to lib/, with the declarations of that source. */
const libraries = { 'runtime-bundle': 'cli/lib/runtime-bundle', preview: 'preview/lib/preview', session: 'cli/lib/session', pack: 'cli/lib/pack',
  workspace: 'cli/lib/workspace', templates: 'cli/lib/page-publish', 'source-git': 'cli/lib/source-git' };
for (const [name, source] of Object.entries(libraries)) await bundle(`tools/${source}.mjs`, `lib/${name}.mjs`);
writeEntryTypes({ root, sdk: join(dist, 'sdk'), project: 'tools/tsconfig.types.json', source: 'tools', entries: Object.values(libraries).map(source => source + '.d.mts'), out });
const libraryExports = Object.fromEntries(Object.entries(libraries).map(([name, source]) => ['./' + name, { types: `./types/${source}.d.mts`, default: `./lib/${name}.mjs` }]));
await bundle('tools/cli/lib/node-version.mjs', 'lib/node-version.mjs');
// The workspace upgrader runs before the optional OS and session peers are installed.
// Keep their static imports in the terminal entry, behind the CLI's dynamic import.
await bundle('tools/cli/lib/terminal.mjs', 'lib/terminal.mjs');
const sharedBrowserCompanion = createRequire(join(root, 'package.json')).resolve('@chronolog/browser/companion-bundle');
const companionBuild = await build({
  absWorkingDir: root, entryPoints: [sharedBrowserCompanion], outfile: join(out, 'lib/shared-browser-companion.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node24', logLevel: 'warning', metafile: true,
  external: ['playwright', '@playwright/test', 'bufferutil', 'utf-8-validate', '@vitamin-browser/js-ast'],
  banner: { js: "import {createRequire as bundleRequire} from 'node:module'; const require=bundleRequire(import.meta.url);" },
});
for (const input of Object.keys(companionBuild.metafile.inputs)) inputs.add(input);
recordNotices(companionBuild.metafile.inputs);
await bundle('tools/cli/lib/cli.mjs', 'lib/cli.mjs', [{
  name: 'terminal-entry',
  setup(builder) {
    builder.onResolve({ filter: /^\.\/terminal\.mjs$/ }, args => ({ path: args.path, external: true }));
    // The built CLI loads the companion shipped beside it. A checkout resolves the public package.
    builder.onResolve({ filter: /^@chronolog\/browser\/companion-bundle$/ }, () => ({ path: './shared-browser-companion.mjs', external: true }));
    builder.onResolve({ filter: /^\.\/shared-browser-companion\.mjs$/ }, args => ({ path: args.path, external: true }));
  },
}]);
await bundle('tools/cli/lib/git-remote.mjs', 'lib/git-remote.mjs');
const entries = { tendril: 'cli/bin/tendril.mjs', 'tendril-preview': 'preview/bin/tendril-preview.mjs', 'git-remote-tendril': 'cli/bin/git-remote-tendril.mjs' };
for (const [name, source] of Object.entries(entries)) await bundle('tools/' + source, 'bin/' + name + '.mjs', [previewLibrary, commandLibraries]);
writeFileSync(join(out, 'README.md'), readFileSync(join(root, 'tools/README.md'), 'utf8').replaceAll('../docs/tools/', 'docs/'));
mkdirSync(join(out, 'docs'), { recursive: true });
for (const name of readdirSync(join(root, 'docs/tools')).filter(name => name.endsWith('.md')))
  copyFileSync(join(root, 'docs/tools', name), join(out, 'docs', name));
writeFileSync(join(out, 'THIRD_PARTY_NOTICES.txt'), [...notices].sort(([a], [b]) => a.localeCompare(b)).map(([, text]) => text).join('\n\n') + '\n');
const packManifest = JSON.parse(readFileSync(join(root, 'node_modules/@chronolog/pack/package.json'), 'utf8'));
if (!/^\d+\.\d+\.\d+$/u.test(packManifest.dependencies?.['esbuild-wasm'] ?? '')) throw new Error('@chronolog/pack must pin an exact esbuild-wasm version.');
const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const sourceTree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: root, encoding: 'utf8' }).trim();
const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: root, encoding: 'utf8' }).trim().length !== 0;
writeJson(join(out, 'package.json'), { name: '@tendriller/tools', version: pkg.version, type: 'module',
  description: 'Application session, signed publication and browser preview tools for Tendriller', engines: pkg.engines,
  bin: Object.fromEntries(Object.keys(entries).map(name => [name, `bin/${name}.mjs`])),
  exports: libraryExports,
  // The pinned esbuild-wasm every page build and verifier runs (the exact version @chronolog/pack pins).
  dependencies: { 'esbuild-wasm': packManifest.dependencies['esbuild-wasm'] },
  // The same version natively, when the platform has a binary: `npm install` adds it (no install script is needed), and page builds
  // then take seconds instead of minutes. Without it (no npm, an unsupported platform, the SEA binary) the pinned wasm builds, byte-identically.
  optionalDependencies: { esbuild: packManifest.dependencies['esbuild-wasm'] },
  peerDependencies: { '@chronolog/peer-session': '*', '@tendriller/core': pkg.version },
  peerDependenciesMeta: { '@chronolog/peer-session': { optional: true }, '@tendriller/core': { optional: true } },
  tendriller: { contract: runtimeManifest.contract, runtime: runtimeManifest.id, sourceCommit },
});
writeJson(join(dist, 'tools-inputs.json'), [...inputs].sort());
const archive = `tendriller-tools-${pkg.version}.tgz`;
packArchive(join(dist, archive), out, ['.']);
const bytes = readFileSync(join(dist, archive));
writeJson(join(dist, 'tools-manifest.json'), { format: 'tendriller-tools', version: pkg.version, source_commit: sourceCommit,
  source_tree: sourceTree, dirty,
  contract: runtimeManifest.contract, runtime: runtimeManifest.id,
  artifacts: [{ file: archive, sha256: sha256(bytes), size: bytes.length }],
});
console.log(`Built ${basename(archive)} against runtime ${runtimeManifest.id}`);
