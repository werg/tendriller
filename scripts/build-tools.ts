import { packArchive } from './archive-metadata.ts';
// Optional Node artifacts consume the built public packages. They are never
// imported by the Worker or the browser runtime.
import { build, type Plugin } from 'esbuild';
import { writeEntryTypes } from './lib/package-types.ts';
import { linkBuiltPackages } from './lib/link-packages.ts';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, existsSync, copyFileSync } from 'node:fs';
import { resolve, join, basename, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = resolve(import.meta.dirname, '..');
linkBuiltPackages(root);
const { assets, manifest: runtimeManifest } = await import('../tools/preview/lib/preview-bundle.ts');
const dist = join(root, 'dist');
const out = join(dist, 'tools');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  version: string;
  engines: Record<string, string>;
};
const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const writeJson = (path: string, value: unknown): void => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'bin'), { recursive: true });
mkdirSync(join(out, 'lib'), { recursive: true });
const notices = new Map<string, string>();
const inputs = new Set<string>();

function recordNotices(files: Record<string, unknown>): void {
  for (const file of Object.keys(files)) {
    const absolute = resolve(root, file).replaceAll('\\', '/');
    const marker = absolute.lastIndexOf('/node_modules/');
    if (marker < 0) continue;
    const parts = absolute.slice(marker + 14).split('/');
    const firstPart = parts[0];
    if (!firstPart) continue;
    const name = firstPart.startsWith('@') ? parts.slice(0, 2).join('/') : firstPart;
    if (name.startsWith('@tendriller/')) continue;
    const directory = absolute.slice(0, marker) + '/node_modules/' + name;
    if (!existsSync(join(directory, 'package.json'))) continue;
    const dependency = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name: string; version: string };
    const key = `${dependency.name}@${dependency.version}`;
    if (notices.has(key)) continue;
    let names = readdirSync(directory).filter(entry => /^(?:licen[cs]e|notice|copying)(?:\.|$)/i.test(entry));
    if (!names.length) names = readdirSync(directory).filter(entry => /^readme(?:\.|$)/i.test(entry));
    if (!names.length) throw Error(`No distributed license or notice found for ${key}`);
    notices.set(key, key + '\n' + names.sort().map(entry => `${entry}\n${readFileSync(join(directory, entry), 'utf8')}`).join('\n\n'));
  }
}

const embeddedRuntime: Plugin = {
  name: 'target-preview-runtime',
  setup(builder) {
    builder.onLoad({ filter: /[/\\]preview-bundle\.(?:ts|mjs)$/ }, () => ({
      loader: 'js',
      resolveDir: join(root, 'tools'),
      contents: `export const manifest=${JSON.stringify(runtimeManifest)}; export const assets=${JSON.stringify(assets)};`,
    }));
  },
};
// The embedded runtime plugin closes over the built runtime's manifest and assets.
const previewLibrary: Plugin = {
  name: 'shared-preview-library',
  setup(builder) {
    builder.onResolve({ filter: /^\.\.\/lib\/preview\.(?:ts|mjs)$/ }, () => ({ path: '../lib/preview.mjs', external: true }));
  },
};
// An executable checks the Node version before it loads the command (lib/cli.mjs, lib/git-remote.mjs), so an npm install
// on an older Node is refused with a message rather than failing on a missing built-in.
const commandLibraries: Plugin = {
  name: 'command-libraries',
  setup(builder) {
    builder.onResolve({ filter: /^\.\.\/lib\/(?:cli|git-remote|node-version)\.(?:ts|mjs)$/ }, args => ({
      path: args.path.replace(/\.ts$/u, '.mjs'),
      external: true,
    }));
  },
};

// Reading a page's source needs the application's own Chronolog: from core, loaded when used, so
// the command starts without it.
const sourceReaders: Plugin = {
  name: 'source-readers',
  setup(builder) {
    builder.onResolve({ filter: /^\.{1,2}\/(?:.*\/)?source-upstreams\.(?:ts|mjs)$/ }, () => ({
      path: '@tendriller/core/source-upstreams',
      external: true,
    }));
    builder.onResolve({ filter: /^\.{1,2}\/(?:.*\/)?source\.(?:ts|mjs)$/ }, ({ kind }) =>
      kind === 'dynamic-import' ? { path: '@tendriller/core/source', external: true } : undefined,
    );
  },
};

// The loader of Chronolog OS's commands is core's, like every module that needs the application's own Chronolog
const osCommands: Plugin = {
  name: 'os-commands',
  setup(builder) {
    builder.onResolve({ filter: /(?:^|\/)os-run\.(?:ts|mjs)$/ }, () => ({ path: '@tendriller/core/os-run', external: true }));
  },
};

// What makes a device's id from its key is a few lines of Chronolog's: bundled, so that a command that
// opens no session starts without Chronolog installed.
const deviceIds: Plugin = {
  name: 'device-ids',
  setup(builder) {
    const path = fileURLToPath(import.meta.resolve('@chronolog/peer-session/canonical'));
    builder.onResolve({ filter: /^@chronolog\/peer-session\/canonical$/ }, () => ({ path }));
  },
};

async function bundle(source: string | Record<string, string>, target: string, plugins: Plugin[] = [], split = false): Promise<void> {
  const entryPoints = typeof source === 'string'
    ? [join(root, source)]
    : Object.fromEntries(Object.entries(source).map(([name, path]) => [name, join(root, path)]));
  const result = await build({
    absWorkingDir: root,
    entryPoints,
    // Split, what a command imports only when used stays in a file of its own, with that code's static
    // imports: in one file they would all move to the top and load before any command runs
    ...(split
      ? { outdir: join(out, dirname(target)), entryNames: '[name]', chunkNames: '[name]-[hash]', outExtension: { '.js': '.mjs' }, splitting: true }
      : { outfile: join(out, target) }),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    logLevel: 'warning',
    metafile: true,
    // Native ownership loads the application's own Chronolog and core packages at run time.
    // @chronolog/pack (the pinned page and reducer builds) is bundled: it is tooling, not part of
    // the application's session, and it loads its pinned esbuild-wasm from this package's own
    // dependencies (see `dependencies` below).
    external: [
      'bufferutil',
      'utf-8-validate',
      '@chronolog/peer-session',
      '@chronolog/peer-session/*',
      'esbuild-wasm',
      'esbuild',
      '@tendriller/core/native-owner',
      '@tendriller/core/ipc',
      '@tendriller/core/source',
      '@tendriller/core/source-tools',
      '@tendriller/core/source-upstreams',
      '@tendriller/core/upstream',
      '@tendriller/core/publication',
      '@tendriller/core/sandbox-build',
      '@tendriller/core/os-run',
      '@tendriller/core/os-bridge',
      '@tendriller/core/view-protocol',
      '@tendriller/kit',
      '@tendriller/kit/*',
    ],
    plugins: [embeddedRuntime, sourceReaders, osCommands, deviceIds, ...plugins],
    banner: { js: "import {createRequire as bundleRequire} from 'node:module'; const require=bundleRequire(import.meta.url);" },
  });
  for (const input of Object.keys(result.metafile.inputs)) inputs.add(input);
  recordNotices(result.metafile.inputs);
}

/** The modules a program imports: each one's source, bundled to lib/, with the declarations of that source. */
const libraries: Record<string, string> = {
  'runtime-bundle': 'cli/lib/runtime-bundle',
  preview: 'preview/lib/preview',
  session: 'cli/lib/session',
  pack: 'cli/lib/pack',
  workspace: 'cli/lib/workspace',
  templates: 'cli/lib/page-publish',
  'source-git': 'cli/lib/source-git',
};
writeEntryTypes({
  root,
  sdk: join(dist, 'sdk'),
  project: 'tools/tsconfig.types.json',
  source: 'tools',
  entries: Object.values(libraries).map(source => source + '.d.ts'),
  out,
});
const libraryExports = Object.fromEntries(
  Object.entries(libraries).map(([name, source]) => ['./' + name, { types: `./types/${source}.d.ts`, default: `./lib/${name}.mjs` }]),
);
await bundle('tools/cli/lib/node-version.ts', 'lib/node-version.mjs');
// The workspace upgrader runs before the optional OS and session peers are installed.
// Keep their static imports in the terminal entry, behind the CLI's dynamic import.
await bundle('tools/cli/lib/terminal.ts', 'lib/terminal.mjs');
const sharedBrowserCompanion = createRequire(join(root, 'package.json')).resolve('@chronolog/browser/companion-bundle');
const companionBuild = await build({
  absWorkingDir: root,
  entryPoints: [sharedBrowserCompanion],
  outfile: join(out, 'lib/shared-browser-companion.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  logLevel: 'warning',
  metafile: true,
  external: ['playwright', '@playwright/test', 'bufferutil', 'utf-8-validate', '@vitamin-browser/js-ast'],
  banner: { js: "import {createRequire as bundleRequire} from 'node:module'; const require=bundleRequire(import.meta.url);" },
});
for (const input of Object.keys(companionBuild.metafile.inputs)) inputs.add(input);
recordNotices(companionBuild.metafile.inputs);
// Bundle the shared libraries, CLI, and git remote helper together with code splitting so large
// lazy @chronolog/pack chunks (e.g. derivation/wasm-native-checker) are emitted once instead of
// duplicated into every entry point.
const libEntries: Record<string, string> = {
  ...Object.fromEntries(Object.entries(libraries).map(([name, source]) => [name, `tools/${source}.ts`])),
  cli: 'tools/cli/lib/cli.ts',
  'git-remote': 'tools/cli/lib/git-remote.ts',
};
await bundle(libEntries, 'lib/cli.mjs', [
  {
    name: 'terminal-entry',
    setup(builder) {
      builder.onResolve({ filter: /^\.\/terminal\.(?:ts|mjs)$/ }, () => ({ path: './terminal.mjs', external: true }));
      // The built CLI loads the companion shipped beside it. A checkout resolves the public package.
      builder.onResolve({ filter: /^@chronolog\/browser\/companion-bundle$/ }, () => ({
        path: './shared-browser-companion.mjs',
        external: true,
      }));
      builder.onResolve({ filter: /^\.\/shared-browser-companion\.mjs$/ }, args => ({ path: args.path, external: true }));
    },
  },
], true);
const entries: Record<string, string> = {
  tendril: 'cli/bin/tendril.ts',
  'tendril-preview': 'preview/bin/tendril-preview.ts',
  'git-remote-tendril': 'cli/bin/git-remote-tendril.ts',
};
for (const [name, source] of Object.entries(entries)) await bundle('tools/' + source, 'bin/' + name + '.mjs', [previewLibrary, commandLibraries]);
writeFileSync(join(out, 'README.md'), readFileSync(join(root, 'tools/README.md'), 'utf8').replaceAll('../docs/tools/', 'docs/'));
mkdirSync(join(out, 'docs'), { recursive: true });
for (const name of readdirSync(join(root, 'docs/tools')).filter(name => name.endsWith('.md'))) {
  copyFileSync(join(root, 'docs/tools', name), join(out, 'docs', name));
}
writeFileSync(
  join(out, 'THIRD_PARTY_NOTICES.txt'),
  [...notices].sort(([a], [b]) => a.localeCompare(b)).map(([, text]) => text).join('\n\n') + '\n',
);
const packManifest = JSON.parse(readFileSync(join(root, 'node_modules/@chronolog/pack/package.json'), 'utf8')) as {
  dependencies?: Record<string, string>;
};
if (!/^\d+\.\d+\.\d+$/u.test(packManifest.dependencies?.['esbuild-wasm'] ?? '')) {
  throw new Error('@chronolog/pack must pin an exact esbuild-wasm version.');
}
const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const sourceTree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: root, encoding: 'utf8' }).trim();
const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: root, encoding: 'utf8' }).trim().length !== 0;
writeJson(join(out, 'package.json'), {
  name: '@tendriller/tools',
  version: pkg.version,
  type: 'module',
  description: 'Application session, signed publication and browser preview tools for Tendriller',
  engines: pkg.engines,
  bin: Object.fromEntries(Object.keys(entries).map(name => [name, `bin/${name}.mjs`])),
  exports: libraryExports,
  // The pinned esbuild-wasm every page build and verifier runs (the exact version @chronolog/pack pins).
  dependencies: { 'esbuild-wasm': packManifest.dependencies!['esbuild-wasm'] },
  // The same version natively, when the platform has a binary: `npm install` adds it (no install script is needed), and page builds
  // then take seconds instead of minutes. Without it (no npm, an unsupported platform, the SEA binary) the pinned wasm builds, byte-identically.
  optionalDependencies: { esbuild: packManifest.dependencies!['esbuild-wasm'] },
  peerDependencies: { '@chronolog/peer-session': '*', '@tendriller/core': pkg.version },
  peerDependenciesMeta: { '@chronolog/peer-session': { optional: true }, '@tendriller/core': { optional: true } },
  tendriller: { contract: runtimeManifest.contract, runtime: runtimeManifest.id, sourceCommit },
});
writeJson(join(dist, 'tools-inputs.json'), [...inputs].sort());
const archive = `tendriller-tools-${pkg.version}.tgz`;
packArchive(join(dist, archive), out, ['.']);
const bytes = readFileSync(join(dist, archive));
writeJson(join(dist, 'tools-manifest.json'), {
  format: 'tendriller-tools',
  version: pkg.version,
  source_commit: sourceCommit,
  source_tree: sourceTree,
  dirty,
  contract: runtimeManifest.contract,
  runtime: runtimeManifest.id,
  artifacts: [{ file: archive, sha256: sha256(bytes), size: bytes.length }],
});
console.log(`Built ${basename(archive)} against runtime ${runtimeManifest.id}`);
