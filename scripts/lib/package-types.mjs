// The declarations @tendriller/core, kit, runtime and tools ship, generated from their source
// (tsconfig.types.json there and in runtime/ and tools/): the only place a type is written.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const declarations = directory => readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.d.mts'));

/** @param {string} root @param {string} project @param {string} out */
function emitTypes(root, project, out) {
  rmSync(out, { recursive: true, force: true });
  // One thread: with several, the order of an inferred type's members depends on which came first, and
  // no two builds are alike (the build audit compares them byte for byte)
  const run = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', project, '--singleThreaded'], { cwd: root, encoding: 'utf8' });
  if (run.status !== 0) throw new Error('PACKAGE_TYPES_FAILED\n' + run.stdout + run.stderr);
}

/**
 * The module of core that exports a source file, named by package.
 * @param {string} sdk
 * @returns {(folder: string, module: string, from: string) => string}
 */
function coreModules(sdk) {
  /** @type {Map<string, string>} each core module's file -> the subpath that exports it */
  const core = new Map(Object.entries(JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8')).exports)
    .map(([name, target]) => [typeof target === 'string' ? target : target.default ?? target.types.replace(/\.d\.mts$/u, '.mjs'), name]));
  return (folder, module, from) => {
    const subpath = core.get((folder === 'session' ? './session/' : './') + module.replace(/-types$/u, '') + '.mjs');
    if (subpath === undefined) throw new Error(`PACKAGE_TYPES_PRIVATE:${from}:${folder}/${module}`);
    return '@tendriller/core' + subpath.slice(1);
  };
}

const SOURCE_MODULE = /(['"])(?:\.\.\/)+(contract|session)\/([\w-]+)\.mjs\1/gu;

/**
 * Write each package's declarations beside its modules.
 * @param {{ root: string, sdk: string, kit: string }} directories
 */
export function writePackageTypes({ root, sdk, kit }) {
  const out = join(root, '.build/types');
  emitTypes(root, 'tsconfig.types.json', out);
  /** @type {Record<string, string>} */
  const wasmOs = Object.fromEntries(Object.entries(JSON.parse(readFileSync(join(kit, 'wasm-os/package.json'), 'utf8')).exports)
    .map(([name, target]) => [name, typeof target === 'string' ? target : target.types]));
  const core = coreModules(sdk);
  cpSync(join(out, 'contract'), sdk, { recursive: true });
  cpSync(join(out, 'session'), join(sdk, 'session'), { recursive: true });
  // contract/ ships at the package root (scripts/build.mjs moves the modules the same way)
  for (const file of declarations(join(sdk, 'session'))) {
    const path = join(sdk, 'session', file);
    writeFileSync(path, readFileSync(path, 'utf8').replaceAll(/(['"])\.\.\/contract\//gu, '$1../'));
  }
  cpSync(join(out, 'docs/tutorial/shared'), kit, { recursive: true });
  // The kit carries Chronolog OS (scripts/lib/kit-wasm-os.mjs), so its declarations name that copy
  for (const file of declarations(kit)) {
    if (file.startsWith('wasm-os/') || file.startsWith('templates/')) continue;
    const path = join(kit, file), up = '../'.repeat(file.split('/').length - 1) || './';
    const before = readFileSync(path, 'utf8');
    // A type the compiler inferred from core's source is named by path: name it by package, as pages do
    const named = before.replaceAll(SOURCE_MODULE, (_, quote, folder, module) => quote + core(folder, module, relative(kit, path)) + quote);
    const after = named.replaceAll(/(['"])@chronolog\/wasm-os(?:\/([\w-]+))?\1/gu, (_, quote, name = '.') => {
      const target = wasmOs[name === '.' ? '.' : './' + name];
      if (target === undefined) throw new Error('PACKAGE_TYPES_WASM_OS_EXPORT:' + name);
      return quote + up + 'wasm-os/' + target.replace(/^\.\//u, '').replace(/\.d\.mts$/u, '.mjs') + quote;
    });
    if (after !== before) writeFileSync(path, after);
  }
}

/**
 * Write the declarations of a bundled package's entry modules, and of the files they name, to `types/`.
 * @param {{ root: string, sdk: string, project: string, source: string, entries: readonly string[], out: string }} options
 *   `source`: the folder the package's own modules share; `entries`: declaration files in it
 */
export function writeEntryTypes({ root, sdk, project, source, entries, out }) {
  const emitted = join(root, JSON.parse(readFileSync(join(root, project), 'utf8').replaceAll(/^\/\/.*$/gmu, '')).compilerOptions.outDir.slice(1));
  emitTypes(root, project, emitted);
  const core = coreModules(sdk), types = join(out, 'types');
  rmSync(types, { recursive: true, force: true });
  const files = [...entries];
  for (const file of files) {
    const text = readFileSync(join(emitted, source, file), 'utf8').replaceAll(SOURCE_MODULE, (_, quote, folder, module) => quote + core(folder, module, file) + quote)
      .replaceAll(/(from |import\()(['"])(\.\.?\/[\w./-]+)\2/gu, (_, before, quote, path) => {
        const module = path.endsWith('.mjs');
        const named = join(dirname(file), module ? path.replace(/\.mjs$/u, '.d.mts') : path + '.d.ts');
        if (named.startsWith('..')) throw new Error(`PACKAGE_TYPES_PRIVATE:${file}:${path}`);
        if (!files.includes(named)) files.push(named);
        // A bundler finds './qr'; Node and TypeScript's own rules want the file named
        return before + quote + (module ? path : path + '.js') + quote;
      });
    mkdirSync(dirname(join(types, file)), { recursive: true });
    writeFileSync(join(types, file), text);
  }
}

/**
 * An export map whose every module names its declarations. A pattern gets the matching pattern; a
 * module without declarations is an error, so no export is silently `any`. The module goes under
 * `default`: `require.resolve` finds it there too, which `import` would hide.
 * @param {string} directory
 * @param {Record<string, string | { types?: string, default?: string }>} exports
 */
export function typedExports(directory, exports) {
  return Object.fromEntries(Object.entries(exports).map(([name, target]) => {
    const module = typeof target === 'string' ? target : target.default;
    if (module === undefined || !module.endsWith('.mjs')) return [name, target];
    const types = module.replace(/\.mjs$/u, '.d.mts');
    if (!types.includes('*') && !existsSync(join(directory, types))) throw new Error('PACKAGE_TYPES_MISSING:' + name);
    return [name, { types, default: module }];
  }));
}
