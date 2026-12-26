// The Desktop builds in a workspace set up as a user's: the published SDK, kit and tools and the
// Chronolog session, as `npm install` of the starter puts them, and no @chronolog/wasm-os (a user
// installs none; the kit ships Chronolog OS). Every import of its page, its Worker and its
// standalone modules (sim/) resolves, each @chronolog/wasm-os one to the kit's copy.
// The shared-browser view and topic likewise come from the kit's copy of the public
// @chronolog/browser package: a user installs the kit, not @chronolog/browser.
//
// Reads the built packages (dist/kit, dist/sdk): run `npm run build` first.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectPageBuild } from '../../tools/cli/lib/page-derivation.ts';
import { tempDir } from './helpers/temp-dir.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));

/** A user's workspace: the built packages installed, their dependencies beside them, no @chronolog/wasm-os. */
async function userWorkspace(t: TestContext): Promise<string> {
  const directory = tempDir(t, 'desktop-user-');
  const modules = join(directory, 'node_modules');
  await mkdir(join(modules, '@tendriller'), { recursive: true });
  await cp(join(root, 'dist/kit'), join(modules, '@tendriller/kit'), { recursive: true });
  await cp(join(root, 'dist/sdk'), join(modules, '@tendriller/core'), { recursive: true, dereference: true });
  const link = async (name: string): Promise<void> => {
    if (existsSync(join(modules, name))) return;
    await mkdir(join(modules, name, '..'), { recursive: true });
    await symlink(join(root, 'node_modules', name), join(modules, name));
  };
  for (const name of ['@chronolog/peer-session', '@chronolog/pack', 'esbuild', '@esbuild']) await link(name);
  for (const name of ['@chronolog/peer-session', '@chronolog/pack']) {
    const { dependencies = {} } = JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    for (const dependency of Object.keys(dependencies)) await link(dependency);
  }
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'my-pages', private: true, type: 'module' }));
  return directory;
}

test("the Desktop page, its Worker and its simulation worker build in a user's workspace, Chronolog OS from the kit", { timeout: 300_000 }, async t => {
  const kitWasmOs = join(root, 'dist/kit/wasm-os/package.json');
  assert.ok(existsSync(kitWasmOs), 'the built kit ships Chronolog OS with its package.json (scripts/build.mjs, installKitWasmOs): rebuild');
  const kitSharedBrowser = join(root, 'dist/kit/chronolog-browser/package.json');
  assert.ok(existsSync(kitSharedBrowser), 'the built kit ships the shared-browser view with its package.json (scripts/build.mjs, installKitSharedBrowser): rebuild');
  const directory = await userWorkspace(t);
  assert.equal(existsSync(join(directory, 'node_modules/@chronolog/wasm-os')), false, "a user's workspace installs no @chronolog/wasm-os");
  assert.equal(existsSync(join(directory, 'node_modules/@chronolog/browser')), false, "a user's workspace installs no @chronolog/browser");
  const kit = join(directory, 'node_modules/@tendriller/kit');
  // The template as the kit ships it, standalone modules included
  const template = join(kit, 'templates/desktop');
  const sim = (await readdir(join(template, 'sim')).catch(() => [] as string[])).filter(file => /\.(?:ts|mjs)$/u.test(file)).map(file => `sim/${file}`).sort();
  assert.ok(sim.length > 0, "the kit ships the Desktop's simulation worker (build.ts modules: ['sim'])");
  const pageDir = join(directory, 'pages/desktop');
  await cp(template, pageDir, { recursive: true });
  const esbuild = await import(join(directory, 'node_modules/esbuild/lib/main.js'));
  const entry = existsSync(join(pageDir, 'page.ts')) ? 'page.ts' : 'page.mjs';
  const workerEntry = existsSync(join(pageDir, 'worker.ts')) ? 'worker.ts' : existsSync(join(pageDir, 'worker.mjs')) ? 'worker.mjs' : null;
  const { lock, files } = await collectPageBuild({
    esbuild, workspaceRoot: directory, pageDir, rootDir: pageDir, entry,
    workerEntry, modules: sim, sharedDir: kit,
  });
  const wasmOs = Object.entries(lock.resolutions).filter(([key]) => /\0@chronolog\/wasm-os(?:\/|$)/u.test(key));
  const imported = new Set(wasmOs.map(([key]) => key.split('\0')[1]));
  for (const specifier of ['@chronolog/wasm-os/jobs', '@chronolog/wasm-os/http', '@chronolog/wasm-os/build-claims', '@chronolog/wasm-os/friendly-errors', '@chronolog/wasm-os/notebook-kernel'])
    assert.ok(imported.has(specifier), `the Desktop imports ${specifier}`);
  for (const [key, target] of wasmOs) assert.match(target ?? '', /^node_modules\/@tendriller\/kit\/wasm-os\/(?:src|dist)\/[\w-]+\.m?js$/u, `${key.replace('\0', ' imports ')} from the kit's Chronolog OS`);
  assert.ok([...files.keys()].some(path => /^node_modules\/@tendriller\/kit\/wasm-os\/(?:src|dist)\//u.test(path)));
  const sharedBrowser = Object.entries(lock.resolutions).filter(([key]) => /\0@chronolog\/browser\/(?:viewer|domain)$/u.test(key));
  const sharedImported = new Set(sharedBrowser.map(([key]) => key.split('\0')[1]));
  for (const specifier of ['@chronolog/browser/viewer', '@chronolog/browser/domain'])
    assert.ok(sharedImported.has(specifier), `the Desktop imports ${specifier}`);
  for (const [key, target] of sharedBrowser) assert.match(target ?? '', /^node_modules\/@tendriller\/kit\/chronolog-browser\/(?:viewer|domain)\.js$/u, `${key.replace('\0', ' imports ')} from the kit's shared-browser copy`);
  assert.ok([...files.keys()].some(path => path.startsWith('node_modules/@tendriller/kit/chronolog-browser/')));

  // Node runtime execution (tendril page new / init / agent) must also import domain.mjs cleanly
  // in a user workspace that installs only @tendriller/kit and never @chronolog/browser directly.
  const { execFileSync } = await import('node:child_process');
  const domainFile = existsSync(join(pageDir, 'domain.ts')) ? 'domain.ts' : 'domain.mjs';
  const resolved = execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import { ensureKitPackageResolution } from ${JSON.stringify(join(root, 'tools/cli/lib/kit-resolve.ts'))};
     import { pathToFileURL } from 'node:url';
     ensureKitPackageResolution(${JSON.stringify(directory)});
     const domain = await import(pathToFileURL(${JSON.stringify(join(pageDir, domainFile))}).href);
     console.log(JSON.stringify({ id: domain.definition?.id, hasBrowserTopic: Boolean(domain.topics?.browser) }));`,
  ], { cwd: directory, encoding: 'utf8' });
  const parsed = JSON.parse(resolved.trim()) as { id?: string; hasBrowserTopic?: boolean };
  assert.equal(parsed.id, 'desktop');
  assert.equal(parsed.hasBrowserTopic, true);
});
