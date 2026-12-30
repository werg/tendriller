// What the shell runner Worker is built with (server/src/shell/runner.ts): the page's shell and the
// programs beside it, prepared as a page's devices prepare them, since a Worker cannot.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import type { Plugin } from 'esbuild';
import { prebuildProgram, runtimeModules } from '@chronolog/peer-session/kernel';
import { createWorkerdWasmPlugin } from '@chronolog/peer-session/workerd-plugin';
import type { PageTemplate } from '../contract/page-template.ts';
import { templateDigest, validateManifest } from '../tools/cli/lib/template-registry.ts';
import { build } from './lib/esbuild.ts';
import { noContinuationCompiler } from './lib/no-compiler.ts';

/** The limit of every program of the image, as its packages name it. */
export const MAX_MEMORY_BYTES = 1024 ** 3;
/**
 * What one program may have of the Worker's 128 MB. One that asks for more ends there without an
 * answer, and the caller is told to run it on a device.
 */
const HOST_MEMORY_BYTES = 48 * 1024 * 1024;

const NIX = '@chronolog/wasm-os-nixpkgs/artifacts', TOOLS = '@chronolog/wasm-os-tools/artifacts';
/**
 * The shell, whose own commands are most of what a line calls (ls, cat, find, sort, git, tar), and those programs of the
 * image beside it that a line for files and text needs. Python, Node and compilers are too large for a Worker, and
 * sqlite3 would take a sixth of it, where `tendril data sql` reads the page's data.
 */
export const PROGRAMS: Readonly<Record<string, string>> = {
  sh: '@chronolog/wasm-os/artifacts/chronolog-shell.wasm',
  grep: `${NIX}/gnugrep/bin/grep`,
  sed: `${NIX}/gnused/bin/sed`,
  awk: `${NIX}/gawk/bin/gawk`,
  diff: `${NIX}/diffutils/bin/diff`,
  cmp: `${NIX}/diffutils/bin/cmp`,
  patch: `${NIX}/gnupatch/bin/patch`,
  jq: `${NIX}/jq/bin/jq`,
  rg: `${TOOLS}/rg.wasm`,
  fd: `${TOOLS}/fd.wasm`,
  tree: `${NIX}/tree/bin/tree`,
  gzip: `${NIX}/gzip/bin/gzip`,
  zip: `${NIX}/zip/bin/zip`,
  unzip: `${NIX}/unzip/bin/unzip`,
  base64: `${NIX}/basez/bin/basez`,
  xxd: `${NIX}/xxd/bin/xxd`,
  which: `${NIX}/which/bin/which`,
};

/**
 * The templates that need nothing but their own source: the others come with programs, apps or modules that a device
 * of the page puts there.
 */
const TEMPLATES = ['notes', 'session'];

async function pageTemplates(root: string): Promise<PageTemplate[]> {
  return Promise.all(TEMPLATES.map(async name => {
    const directory = join(root, 'docs/tutorial/templates', name);
    const { version, title, description, choose = [], params = {} } = validateManifest(JSON.parse(readFileSync(join(directory, 'template.json'), 'utf8')), name);
    const files = readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile() && entry.name !== 'template.json')
      .map(entry => relative(directory, join(entry.parentPath, entry.name)).replaceAll('\\', '/')).sort();
    return { name, version, digest: await templateDigest(root, [name], { chainDirs: [directory] }), title, description, choose, params,
      files: Object.fromEntries(files.map(path => [path, readFileSync(join(directory, path), 'utf8')])) };
  }));
}

/** The files beside worker.mjs, by the type that a Worker loads each as. */
export interface ShellAssets {
  readonly wasm: readonly string[];
  readonly data: readonly string[];
}

/** Resolves `tendriller:shell-programs`, and writes what it imports into `outDir`. */
function shellPrograms(root: string, outDir: string, wasm: string[], data: string[]): Plugin {
  const write = (kept: string[], name: string, extension: string, bytes: Uint8Array): string => {
    const file = `${name}.${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}.${extension}`;
    if (!kept.includes(file)) {
      writeFileSync(join(outDir, file), bytes);
      kept.push(file);
    }
    return JSON.stringify(`./${file}`);
  };
  return {
    name: 'tendriller-shell-programs',
    setup(builder) {
      builder.onResolve({ filter: /^tendriller:shell-programs$/ }, ({ path }) => ({ path, namespace: 'shell-programs' }));
      builder.onResolve({ filter: /^\.\//, namespace: 'shell-programs' }, ({ path }) => ({ path, external: true }));
      builder.onLoad({ filter: /.*/, namespace: 'shell-programs' }, async () => {
        const imports: string[] = [], modules: string[] = [], programs: string[] = [];
        const add = (source: string): string => {
          const name = `m${imports.length}`;
          imports.push(`import ${name} from ${source};`);
          return name;
        };
        const provide = (name: string, all: Readonly<Record<string, Uint8Array>>): void => {
          for (const [hash, bytes] of Object.entries(all)) modules.push(`${JSON.stringify(hash)}: ${add(write(wasm, name, 'wasm', bytes))}`);
        };
        provide('runtime', runtimeModules());
        for (const [name, path] of Object.entries(PROGRAMS)) {
          const program = new Uint8Array(readFileSync(join(root, 'node_modules', path)));
          const { key, build, modules: own, forms } = prebuildProgram(program, { maxMemoryBytes: MAX_MEMORY_BYTES, hostMemoryBytes: HOST_MEMORY_BYTES });
          provide(name, own);
          let made = 'null';
          if (forms !== null) {
            const { module, ...rest } = forms;
            made = `{ ...${JSON.stringify(rest)}, module: ${add(write(wasm, `${name}-forms`, 'wasm', module))} }`;
          }
          programs.push(`{ key: ${JSON.stringify(key)}, build: packed(${add(write(data, name, 'bin', deflateRawSync(build)))}), forms: ${made} }`);
        }
        // A run needs one or two of the builds: each stays packed until then
        imports.push("import { inflateRawSync } from 'node:zlib';", 'const packed = bytes => { let build; return () => (build ??= new Uint8Array(inflateRawSync(bytes))); };');
        return { loader: 'js', contents: `${imports.join('\n')}\nexport const modules = { ${modules.join(', ')} };\nexport const programs = [${programs.join(', ')}];\nexport const templates = ${JSON.stringify(await pageTemplates(root))};\n` };
      });
    },
  };
}

/** Build the runner into `outDir`: worker.mjs, what it imports and `assets.json`, which lists that. */
export async function buildShellRunner(root: string, outDir: string): Promise<ShellAssets> {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const wasm: string[] = [], data: string[] = [];
  await build({
    entryPoints: [join(root, 'server/src/shell/runner.ts')],
    outfile: join(outDir, 'worker.mjs'),
    plugins: [shellPrograms(root, outDir, wasm, data), createWorkerdWasmPlugin({ outDir, rootDir: root, onAsset: (name: string) => { if (!wasm.includes(name)) wasm.push(name); } }), noContinuationCompiler],
    bundle: true, platform: 'browser', conditions: ['workerd', 'worker', 'browser', 'import', 'default'],
    minify: true, format: 'esm', target: 'es2022', external: ['cloudflare:workers', 'node:*'], logLevel: 'warning',
  });
  const assets = { wasm: wasm.sort(), data: data.sort() };
  writeFileSync(join(outDir, 'assets.json'), `${JSON.stringify(assets)}\n`);
  return assets;
}
