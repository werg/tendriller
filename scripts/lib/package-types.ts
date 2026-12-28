// The declarations @tendriller/core, kit, runtime and tools ship, generated from their TypeScript
// source (tsconfig.types.json there and in runtime/ and tools/): the only place a type is written.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const declarations = (directory: string): string[] =>
  readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.d.mts') || file.endsWith('.d.ts'));

function emitTypes(root: string, project: string, out: string): void {
  rmSync(out, { recursive: true, force: true });
  // One thread: with several, the order of an inferred type's members depends on which came first, and
  // no two builds are alike (the build audit compares them byte for byte)
  const run = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', project, '--singleThreaded'], { cwd: root, encoding: 'utf8' });
  if (run.status !== 0) throw new Error('PACKAGE_TYPES_FAILED\n' + run.stdout + run.stderr);
}

/** Rewrite relative `.ts` import specifiers inside transpiled modules & emitted declarations to `.mjs` for shipped `.mjs` modules. */
export function rewriteRelativeToMjs(text: string): string {
  return text.replaceAll(/(from\s+|import\s*\(\s*|import\s+)(['"])(\.\.?\/[^'"]+?)\.ts\2/gu, '$1$2$3.mjs$2');
}

function copyDeclarationsAsDmts(fromDir: string, toDir: string, transform: (text: string, rel: string) => string = text => text): void {
  if (!existsSync(fromDir)) return;
  for (const file of readdirSync(fromDir, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.d.ts') && !file.endsWith('.d.mts')) continue;
    const destRel = file.endsWith('.d.ts') ? file.slice(0, -'.d.ts'.length) + '.d.mts' : file;
    const dest = join(toDir, destRel);
    mkdirSync(dirname(dest), { recursive: true });
    const raw = readFileSync(join(fromDir, file), 'utf8');
    writeFileSync(dest, transform(rewriteRelativeToMjs(raw), destRel));
  }
}

type ExportEntry = string | { types?: string; default?: string };

/**
 * The module of core that exports a source file, named by package.
 */
function coreModules(sdk: string): (folder: string, module: string, from: string) => string {
  const pkg = JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8')) as { exports: Record<string, ExportEntry> };
  const core = new Map<string, string>(
    Object.entries(pkg.exports).map(([name, target]) => [
      typeof target === 'string' ? target : target.default ?? (target.types ?? '').replace(/\.d\.mts$/u, '.mjs'),
      name,
    ]),
  );
  return (folder: string, module: string, from: string): string => {
    const subpath = core.get((folder === 'session' ? './session/' : './') + module.replace(/-types$/u, '') + '.mjs');
    if (subpath === undefined) throw new Error(`PACKAGE_TYPES_PRIVATE:${from}:${folder}/${module}`);
    return '@tendriller/core' + subpath.slice(1);
  };
}

const SOURCE_MODULE = /(['"])(?:\.\.\/)+(contract|session)\/([\w-]+)\.(?:d\.mts|mjs|ts|js)\1/gu;

/**
 * Write each package's declarations beside its modules.
 */
export function writePackageTypes({ root, sdk, kit }: { root: string; sdk: string; kit: string }): void {
  const out = join(root, '.build/types');
  emitTypes(root, 'tsconfig.types.json', out);
  const wasmOsPkg = JSON.parse(readFileSync(join(kit, 'wasm-os/package.json'), 'utf8')) as { exports: Record<string, ExportEntry> };
  const wasmOs: Record<string, string | undefined> = Object.fromEntries(
    Object.entries(wasmOsPkg.exports).map(([name, target]) => [name, typeof target === 'string' ? target : target.types]),
  );
  const core = coreModules(sdk);
  copyDeclarationsAsDmts(join(out, 'contract'), sdk);
  // The OS loader's are written by hand: what the compiler emits names Chronolog OS, which who uses the SDK doesn't install
  copyFileSync(join(root, 'contract/os-run-types.d.mts'), join(sdk, 'os-run.d.mts'));
  // contract/ ships at the package root (scripts/build.ts moves the modules the same way)
  copyDeclarationsAsDmts(join(out, 'session'), join(sdk, 'session'), text =>
    text.replaceAll(/(['"])\.\.\/contract\//gu, '$1../'),
  );
  // Ensure hand-authored .d.mts files in contract/ have relative .ts imports rewritten to .mjs too
  for (const file of declarations(sdk)) {
    if (!file.endsWith('.d.mts') || file.startsWith('session/')) continue;
    const path = join(sdk, file);
    const before = readFileSync(path, 'utf8');
    const after = rewriteRelativeToMjs(before);
    if (after !== before) writeFileSync(path, after);
  }
  copyDeclarationsAsDmts(join(out, 'docs/tutorial/shared'), kit);
  // The kit carries Chronolog OS (scripts/lib/kit-wasm-os.ts), so its declarations name that copy
  for (const file of declarations(kit)) {
    if (file.startsWith('wasm-os/') || file.startsWith('templates/')) continue;
    const path = join(kit, file);
    const up = '../'.repeat(file.split('/').length - 1) || './';
    const before = readFileSync(path, 'utf8');
    // A type the compiler inferred from core's source is named by path: name it by package, as pages do
    const named = before.replaceAll(SOURCE_MODULE, (_, quote: string, folder: string, module: string) =>
      quote + core(folder, module, relative(kit, path)) + quote,
    );
    const after = named.replaceAll(/(['"])@chronolog\/wasm-os(?:\/([\w-]+))?\1/gu, (_, quote: string, name = '.') => {
      const target = wasmOs[name === '.' ? '.' : './' + name];
      if (target === undefined) throw new Error('PACKAGE_TYPES_WASM_OS_EXPORT:' + name);
      return quote + up + 'wasm-os/' + target.replace(/^\.\//u, '').replace(/\.d\.(m?)ts$/u, (_, m: string) => `.${m}js`) + quote;
    });
    if (after !== before) writeFileSync(path, after);
  }
}

export interface EntryTypesOptions {
  root: string;
  sdk: string;
  project: string;
  source: string;
  entries: readonly string[];
  out: string;
}

/**
 * Write the declarations of a bundled package's entry modules, and of the files they name, to `types/`.
 * `source`: the folder the package's own modules share; `entries`: declaration files in it
 */
export function writeEntryTypes({ root, sdk, project, source, entries, out }: EntryTypesOptions): void {
  const parsedProject = JSON.parse(readFileSync(join(root, project), 'utf8').replaceAll(/^\/\/.*$/gmu, '')) as {
    compilerOptions: { outDir: string };
  };
  const emitted = join(root, parsedProject.compilerOptions.outDir.slice(1));
  emitTypes(root, project, emitted);
  const core = coreModules(sdk);
  const types = join(out, 'types');
  rmSync(types, { recursive: true, force: true });
  const files = [...entries];
  for (const file of files) {
    const rawPath = join(emitted, source, file);
    const altPath = file.endsWith('.d.mts') ? rawPath.slice(0, -'.d.mts'.length) + '.d.ts' : rawPath;
    const chosen = existsSync(rawPath) ? rawPath : altPath;
    const text = readFileSync(chosen, 'utf8')
      .replaceAll(SOURCE_MODULE, (_, quote: string, folder: string, module: string) => quote + core(folder, module, file) + quote)
      .replaceAll(/(from |import\()(['"])(\.\.?\/[\w./-]+)\2/gu, (_, before: string, quote: string, spec: string) => {
        const isDtsTarget = spec.endsWith('.d.mts') || spec.endsWith('.d.ts');
        if (isDtsTarget) return before + quote + spec + quote;
        const stripped = spec.replace(/\.(?:mjs|ts|js)$/u, '');
        const named = join(dirname(file), stripped + '.d.ts');
        if (named.startsWith('..')) throw new Error(`PACKAGE_TYPES_PRIVATE:${file}:${spec}`);
        if (!files.includes(named)) files.push(named);
        // NodeNext requires an explicit runtime extension matching the sibling .d.ts file
        return before + quote + stripped + '.js' + quote;
      });
    const dest = file.endsWith('.d.mts') ? join(types, file.slice(0, -'.d.mts'.length) + '.d.ts') : join(types, file);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, text);
  }
}

/**
 * An export map whose every module names its declarations. A pattern gets the matching pattern; a
 * module without declarations is an error, so no export is silently `any`. The module goes under
 * `default`: `require.resolve` finds it there too, which `import` would hide.
 */
export function typedExports(
  directory: string,
  exports: Record<string, ExportEntry>,
): Record<string, ExportEntry> {
  return Object.fromEntries(
    Object.entries(exports).map(([name, target]) => {
      const module = typeof target === 'string' ? target : target.default;
      if (module === undefined || !module.endsWith('.mjs')) return [name, target];
      const types = module.replace(/\.mjs$/u, '.d.mts');
      if (!types.includes('*') && !existsSync(join(directory, types))) throw new Error('PACKAGE_TYPES_MISSING:' + name);
      return [name, { types, default: module }];
    }),
  );
}
