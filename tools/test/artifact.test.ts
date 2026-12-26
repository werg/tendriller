import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { resolve, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { tempDir } from '../../scripts/test/helpers/temp-dir.ts';

interface ToolsManifest {
  runtime: string;
  artifacts: { file: string; size: number; sha256: string }[];
}

interface ToolsPackageJson {
  name: string;
  tendriller: { runtime: string };
  exports: Record<string, { default: string }>;
  peerDependencies: Record<string, string>;
  dependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
  bin: Record<string, string>;
}

test('the core tools archive serves public libraries and commands without a checkout or installed runtime package', async t => {
  const dist = resolve(import.meta.dirname, '../../dist');
  const manifest = JSON.parse(readFileSync(join(dist, 'tools-manifest.json'), 'utf8')) as ToolsManifest;
  const artifact = manifest.artifacts[0];
  const bytes = readFileSync(join(dist, artifact.file));
  assert.equal(bytes.length, artifact.size);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
  const root = tempDir(t, 'tendril-tools-artifact-');
  const installed = join(root, 'installed'); mkdirSync(installed);
  execFileSync('tar', ['-xzf', join(dist, artifact.file), '-C', installed]);
  const pkg = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')) as ToolsPackageJson;
  assert.equal(pkg.name, '@tendriller/tools');
  assert.equal(pkg.tendriller.runtime, manifest.runtime);
  assert.deepEqual(Object.keys(pkg.exports).sort(), ['./pack', './preview', './runtime-bundle', './session', './source-git', './templates', './workspace']);
  const sdk = await import(pathToFileURL(join(installed, pkg.exports['./runtime-bundle'].default)).href) as Record<string, unknown>;
  for (const name of ['buildRuntimeBundle', 'buildRuntimePage', 'exportRuntimeBundle', 'loadRuntimeDirectory', 'createRuntimePageRunner', 'createWasmPageExecutor']) {
    assert.equal(typeof sdk[name], 'function', name);
  }
  assert.deepEqual(Object.keys(pkg.peerDependencies).sort(), ['@chronolog/peer-session', '@tendriller/core']);
  // Operational dependencies are bundled; only the pinned esbuild-wasm (a WASM binary the page
  // build hash-checks) installs beside the package.
  assert.deepEqual(Object.keys(pkg.dependencies), ['esbuild-wasm']);
  // The same version natively is optional: `npm install` adds it where a binary exists, so a real install builds pages in
  // seconds; without it the pinned wasm builds the same bytes.
  assert.deepEqual(pkg.optionalDependencies, { esbuild: pkg.dependencies['esbuild-wasm'] });
  assert.doesNotMatch(readFileSync(join(installed, 'THIRD_PARTY_NOTICES.txt'), 'utf8'), /ws@|@modelcontextprotocol/);
  assert.deepEqual(Object.keys(pkg.bin).sort(), ['git-remote-tendril', 'tendril', 'tendril-preview']);
  const help = execFileSync(process.execPath, [join(installed, pkg.bin.tendril), '--help'], { cwd: root, encoding: 'utf8' });
  assert.match(help, /build\|publish <slug>/); assert.match(help, /agent run/);
  assert.match(help, /team actions \| setup-releases/);
  const shellHelp = execFileSync(process.execPath, [join(installed, pkg.bin.tendril), "shell", "--help"], { cwd: root, encoding: "utf8" });
  assert.match(shellHelp, /Chronolog OS/);
  // Commands that never touch a session run without Chronolog or the core package installed.
  const guide = JSON.parse(execFileSync(process.execPath, [join(installed, pkg.bin.tendril), 'guide', '--server', 'https://staging.example'], { cwd: root, encoding: 'utf8' })) as { service: string };
  assert.equal(guide.service, 'https://staging.example');
  assert.doesNotMatch(help, /scaffold|assets sync|recipes/);
  const page = join(root, 'page'); mkdirSync(page);
  writeFileSync(join(page, 'index.html'), '<!doctype html><title>Independent authored page</title>');
  const { pack } = await import(pathToFileURL(join(installed, 'lib/pack.mjs')).href) as { pack(dir: string): { files: { path: string }[] } };
  assert.deepEqual(pack(page).files.map(file => file.path), ['index.html']);
  const { startServer } = await import(pathToFileURL(join(installed, 'lib/preview.mjs')).href) as { startServer(dir: string): Promise<{ address(): AddressInfo; stopPreview(): Promise<void> }> };
  const server = await startServer(page);
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(origin + '/');
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Independent authored page/);
    const info = await (await fetch(origin + '/_preview/info')).json() as { mode: string; publication: { runtime: { id: string } } };
    assert.equal(info.mode, 'authored-files');
    assert.equal(info.publication.runtime.id, manifest.runtime);
    assert.equal((await fetch(origin + '/_tendril/runtime/' + manifest.runtime + '/tendril.js')).status, 200);
  } finally { await server.stopPreview(); }
});

test('a workspace with only the shipped packages installed builds a page with the pinned page build', async t => {
  const repo = resolve(import.meta.dirname, '../..'), dist = join(repo, 'dist');
  const artifact = (JSON.parse(readFileSync(join(dist, 'tools-manifest.json'), 'utf8')) as ToolsManifest).artifacts[0];
  const root = tempDir(t, 'tendril-tools-build-');
  // As `npm install` of the release packages lays them out: the tools archive, its declared
  // dependencies, the core SDK and the session package. No native esbuild and no
  // @chronolog/pack: the page build must not need anything else.
  const modules = join(root, 'node_modules');
  const tools = join(modules, '@tendriller/tools'); mkdirSync(tools, { recursive: true });
  execFileSync('tar', ['-xzf', join(dist, artifact.file), '-C', tools]);
  const pkg = JSON.parse(readFileSync(join(tools, 'package.json'), 'utf8')) as ToolsPackageJson;
  for (const [name, version] of Object.entries(pkg.dependencies)) {
    const source = join(repo, 'node_modules', name);
    assert.equal((JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')) as { version: string }).version, version, `${name} is the declared version`);
    mkdirSync(join(modules, name, '..'), { recursive: true });
    symlinkSync(source, join(modules, name));
  }
  mkdirSync(join(modules, '@chronolog'), { recursive: true });
  symlinkSync(join(dist, 'sdk'), join(modules, '@tendriller/core'));
  symlinkSync(join(repo, 'node_modules/@chronolog/peer-session'), join(modules, '@chronolog/peer-session'));
  writeFileSync(join(root, 'package.json'), '{"name":"workspace","private":true,"type":"module"}\n');
  const page = join(root, 'pages', 'demo'); mkdirSync(page, { recursive: true });
  writeFileSync(join(page, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'demo', title: 'Demo' }) + '\n');
  writeFileSync(join(page, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>{{title}}</title></head><body></body></html>\n');
  writeFileSync(join(page, 'page.mjs'), "import { label } from './label.mjs';\ndocument.title = label;\n");
  writeFileSync(join(page, 'label.mjs'), "export const label = 'shipped build';\n");
  writeFileSync(join(page, 'worker.mjs'), 'self.ready = true;\n');
  const applicationId = 'a'.repeat(64), publicKey = 'b'.repeat(64);
  const context = {
    service: 'https://service.example',
    signer: { publicKey },
    page: { id: 'demo-page', applicationId, pageUrl: 'https://demo.example/', name: 'Demo', slug: 'demo' },
    readPrivate: async (name: string) => name === 'prepared.json' ? { applicationId, publisherKey: publicKey } : null,
  };
  const { buildWorkspacePage } = await import(pathToFileURL(join(tools, 'lib/templates.mjs')).href) as {
    buildWorkspacePage(ws: unknown, slug: string, opts: unknown): Promise<{ build: unknown }>;
  };
  const built = await buildWorkspacePage({ root, pageContext: async () => context }, 'demo', { context });
  const assets = ['index.html', 'configuration.json', 'page.mjs', 'worker.mjs']
    .map(path => ({ path, bytes: readFileSync(join(page, 'dist', path)).length }))
    .sort((a, b) => b.bytes - a.bytes);
  const startup = { hintedFiles: 4, hintedBytes: assets.reduce((sum, item) => sum + item.bytes, 0), largest: assets.slice(0, 3) };
  assert.deepEqual(built.build, { mode: 'bundle', verifiable: true, engine: 'esbuild-wasm', startup }, 'without the optional native esbuild the pinned wasm builds');
  for (const file of ['index.html', 'page.mjs', 'worker.mjs', 'configuration.json', 'tendriller-boot.json']) {
    assert.ok(readFileSync(join(page, 'dist', file)).length > 0, file);
  }
  assert.match(readFileSync(join(page, 'dist', 'page.mjs'), 'utf8'), /shipped build/);
});
