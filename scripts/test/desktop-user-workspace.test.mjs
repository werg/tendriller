// The Desktop builds in a workspace set up as a user's: the published SDK, kit and tools and the
// Chronolog session, as `npm install` of the starter puts them, and no @chronolog/wasm-os (a user
// installs none; the kit ships Chronolog OS). Every import of its page, its Worker and its
// standalone modules (sim/) resolves, each @chronolog/wasm-os one to the kit's copy.
//
// Reads the built packages (dist/kit, dist/sdk): run `npm run build` first.
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundledWasmOsModule, collectPageBuild } from '../../tools/cli/lib/page-derivation.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

/** A user's workspace: the built packages installed, their dependencies beside them, no @chronolog/wasm-os. */
async function userWorkspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'desktop-user-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const modules = join(directory, 'node_modules');
  await mkdir(join(modules, '@tendriller'), { recursive: true });
  await cp(join(root, 'dist/kit'), join(modules, '@tendriller/kit'), { recursive: true });
  await cp(join(root, 'dist/sdk'), join(modules, '@tendriller/core'), { recursive: true, dereference: true });
  const link = async name => {
    if (existsSync(join(modules, name))) return;
    await mkdir(join(modules, name, '..'), { recursive: true });
    await symlink(join(root, 'node_modules', name), join(modules, name));
  };
  for (const name of ['@chronolog/peer-session', '@chronolog/pack', 'esbuild', '@esbuild']) await link(name);
  for (const name of ['@chronolog/peer-session', '@chronolog/pack']) {
    const { dependencies = {} } = JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8'));
    for (const dependency of Object.keys(dependencies)) await link(dependency);
  }
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'my-pages', private: true, type: 'module' }));
  return directory;
}

test('the Desktop page, its Worker and its simulation worker build in a user\'s workspace, Chronolog OS from the kit', { timeout: 300_000 }, async t => {
  const kitWasmOs = join(root, 'dist/kit/wasm-os/package.json');
  assert.ok(existsSync(kitWasmOs), 'the built kit ships Chronolog OS with its package.json (scripts/build.mjs, installKitWasmOs): rebuild');
  const directory = await userWorkspace(t);
  assert.equal(existsSync(join(directory, 'node_modules/@chronolog/wasm-os')), false, 'a user\'s workspace installs no @chronolog/wasm-os');
  const kit = join(directory, 'node_modules/@tendriller/kit');
  // The template as the kit ships it, standalone modules included
  const template = join(kit, 'templates/desktop');
  const sim = (await readdir(join(template, 'sim')).catch(() => [])).filter(file => file.endsWith('.mjs')).map(file => `sim/${file}`).sort();
  assert.ok(sim.length > 0, 'the kit ships the Desktop\'s simulation worker (build.mjs modules: [\'sim\'])');
  const pageDir = join(directory, 'pages/desktop');
  await cp(template, pageDir, { recursive: true });
  const esbuild = await import(join(directory, 'node_modules/esbuild/lib/main.js'));
  const { lock, files } = await collectPageBuild({ esbuild, workspaceRoot: directory, pageDir, rootDir: pageDir, entry: 'page.mjs',
    workerEntry: existsSync(join(pageDir, 'worker.mjs')) ? 'worker.mjs' : null, modules: sim, sharedDir: kit });
  const wasmOs = Object.entries(lock.resolutions).filter(([key]) => /\0@chronolog\/wasm-os(?:\/|$)/u.test(key));
  const imported = new Set(wasmOs.map(([key]) => key.split('\0')[1]));
  for (const specifier of ['@chronolog/wasm-os/jobs', '@chronolog/wasm-os/http', '@chronolog/wasm-os/build-claims', '@chronolog/wasm-os/friendly-errors', '@chronolog/wasm-os/notebook-kernel'])
    assert.ok(imported.has(specifier), `the Desktop imports ${specifier}`);
  for (const [key, target] of wasmOs) assert.match(target, /^node_modules\/@tendriller\/kit\/wasm-os\/src\/[\w-]+\.mjs$/u, `${key.replace('\0', ' imports ')} from the kit's Chronolog OS`);
  assert.ok([...files.keys()].some(path => path.startsWith('node_modules/@tendriller/kit/wasm-os/src/')));
});

test('a @chronolog/wasm-os subpath comes from the kit\'s copy by the package\'s own exports, and nothing else does', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'kit-wasm-os-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const os = join(directory, 'node_modules/@tendriller/kit/wasm-os');
  await mkdir(join(os, 'src'), { recursive: true });
  await writeFile(join(os, 'src/jobs.mjs'), 'export const jobs = 1;\n');
  await writeFile(join(os, 'package.json'), JSON.stringify({ name: '@chronolog/wasm-os', type: 'module', exports: { './jobs': './src/jobs.mjs', './gone': './src/gone.mjs' } }));
  assert.equal(await bundledWasmOsModule('@chronolog/wasm-os/jobs', directory), join(os, 'src/jobs.mjs'));
  assert.equal(await bundledWasmOsModule('@chronolog/wasm-os/notebook-kernel', directory), null, 'a subpath the package does not export');
  assert.equal(await bundledWasmOsModule('@chronolog/wasm-os/gone', directory), null, 'an export whose file is missing');
  // A kit copy without its package.json (a kit built before it shipped one) resolves nothing
  await rm(join(os, 'package.json'));
  assert.equal(await bundledWasmOsModule('@chronolog/wasm-os/jobs', directory), null);
});
