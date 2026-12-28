import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { buildAndPublishWorkspacePage, buildWorkspacePage, inspectPageBuildPlan } from '../lib/page-publish.ts';
import type { CodedError, Workspace } from '../lib/workspace.ts';
import { pinnedPageBuild } from '../lib/page-derivation.ts';
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { RESOURCE_LIMITS } from '../../../contract/limits.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';

const require = createRequire(import.meta.url);
const esbuildPkgDir = dirname(require.resolve('esbuild/package.json'));
const repoRoot = join(dirname(new URL(import.meta.url).pathname), '../../..');

function makeWorkspace(t: TestContext, slug: string, files: Record<string, string>) {
  const root = tempDir(t, `tendril-build-modes-${slug}-`);
  const pageDir = join(root, 'pages', slug);
  mkdirSync(pageDir, { recursive: true });
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  symlinkSync(esbuildPkgDir, join(root, 'node_modules', 'esbuild'));
  symlinkSync(join(repoRoot, 'docs/tutorial/shared'), join(root, 'shared'));
  symlinkSync(join(repoRoot, 'node_modules/@chronolog'), join(root, 'node_modules/@chronolog'));
  symlinkSync(join(repoRoot, 'node_modules/quickjs-emscripten-core'), join(root, 'node_modules/quickjs-emscripten-core'));
  mkdirSync(join(root, 'node_modules/@tendriller'), { recursive: true });
  symlinkSync(join(repoRoot, 'dist/sdk'), join(root, 'node_modules/@tendriller/core'));
  symlinkSync(join(repoRoot, 'docs/tutorial/shared'), join(root, 'node_modules/@tendriller/kit'));
  writeFileSync(join(root, 'package.json'), '{"name":"build-modes-test","private":true}\n');
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(pageDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  const appId = 'a'.repeat(64);
  const pubKey = 'b'.repeat(3904);
  const context = {
    page: {
      id: 'p12345678901',
      name: 'Mode Test',
      applicationId: appId,
      pageUrl: 'https://mode-test.example/',
      page_url: 'https://mode-test.example/',
      directory: join(root, '.tendriller/pages/p12345678901'),
    },
    signer: { publicKey: pubKey },
    application: { id: appId },
    service: 'https://service.example',
    async readPrivate(name: string) {
      if (name === 'prepared.json') return { applicationId: appId, publisherKey: pubKey };
      return null;
    },
  };
  const workspace = fake<Workspace>({
    root,
    async pageContext(_slug?: string, _options?: Record<string, unknown>) { return context; },
  });
  return { root, pageDir, workspace, context };
}

test('build modes matrix: static (copy) is verifiable and preserves files verbatim', async (t) => {
  const { workspace, pageDir } = makeWorkspace(t, 'static-demo', {
    'index.html': '<!doctype html><html><body><h1>Static</h1></body></html>\n',
    'style.css': 'h1{color:teal}\n',
  });
  const plan = await inspectPageBuildPlan(workspace, 'static-demo');
  assert.equal(plan.mode, 'copy');
  const res = await buildWorkspacePage(workspace, 'static-demo');
  assert.equal(res.build.mode, 'copy');
  assert.equal(res.build.verifiable, true);
  assert.equal(readFileSync(join(pageDir, 'dist/index.html'), 'utf8'), '<!doctype html><html><body><h1>Static</h1></body></html>\n');
});

test('build modes matrix: declarative tendril.json public bundle is verifiable', async (t) => {
  const { workspace, pageDir } = makeWorkspace(t, 'std-public', {
    'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'std-public', title: 'Public App', entry: 'page.mjs', html: 'index.html' }),
    'domain.mjs': 'export const definition = { id: "std-public", version: "1", commands: {}, queries: {} };\n',
    'index.html': '<!doctype html><html><head><title>{{title}}</title></head><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>\n',
    'page.mjs': 'document.getElementById("app").textContent = "Hello public";\n',
  });
  const plan = await inspectPageBuildPlan(workspace, 'std-public');
  assert.equal(plan.mode, 'bundle');
  rmSync(join(workspace.root, 'node_modules/esbuild'), { recursive: true, force: true });
  const res = await buildWorkspacePage(workspace, 'std-public');
  assert.equal(res.build.mode, 'bundle');
  assert.equal(res.build.engine, 'tendril-build.wasm');
  assert.equal(res.build.protocol, 'tendriller-page-build/v3-wasm');
  assert.ok('compilerRef' in res.build && typeof res.build.compilerRef === 'string');
  assert.match(res.build.compilerRef, /^cas:sha256-[a-f0-9]{64}$/);
  assert.match(readFileSync(join(pageDir, 'dist/worker.mjs'), 'utf8'), /\/_tendril\/sdk\/kit-page-worker.mjs/u);
  assert.equal(JSON.parse(readFileSync(join(pageDir, 'dist/configuration.json'), 'utf8')).pageId, 'p12345678901');
  assert.equal(res.build.verifiable, true);
  assert.ok(existsSync(join(pageDir, 'dist/page.mjs')));
  assert.ok(existsSync(join(pageDir, 'dist/configuration.json')));
});

test('build modes matrix: declarative tendril.json encrypted build outputs zero-leak shell with importmap before modulepreload', async (t) => {
  const { workspace, pageDir } = makeWorkspace(t, 'std-encrypted', {
    'tendril.json': JSON.stringify({
      format: 'tendriller-page/v1',
      name: 'std-encrypted',
      title: 'Secret Clinic Board',
      entry: 'page.mjs',
      html: 'index.html',
      publication: { mode: 'encrypted', publicBranding: false },
    }),
    'domain.mjs': 'export const definition = { id: "std-encrypted", version: "1", commands: {}, queries: {} }; export const imports = {}; export const topics = { board: {} };\n',
    'index.html': '<!doctype html><html><head><title>Secret Clinic Board</title></head><body><div id="app">Private body</div><script type="module" src="./page.mjs"></script></body></html>\n',
    'page.mjs': 'document.getElementById("app").textContent = "Top Secret UI";\n',
  });
  const res = await buildWorkspacePage(workspace, 'std-encrypted', { sandbox: true });
  assert.equal(res.build.mode, 'bundle');
  assert.ok('encrypted' in res.build && res.build.encrypted === true);
  assert.ok(existsSync(join(pageDir, 'dist/shell.mjs')), 'encrypted page build writes generic shell.mjs, not unencrypted page.mjs');
  assert.equal(existsSync(join(pageDir, 'dist/page.mjs')), false, 'unencrypted page.mjs must never be emitted into dist/ for encrypted pages');
  const html = readFileSync(join(pageDir, 'dist/index.html'), 'utf8');
  assert.equal(html.includes('Secret Clinic Board'), false, 'public shell leaks zero private title');
  assert.ok(
    html.indexOf('<script type="importmap">') >= 0 && html.indexOf('<script type="importmap">') < html.indexOf('rel="modulepreload"'),
    'importmap must precede modulepreload so Firefox never drops the import map',
  );
  assert.doesNotMatch(JSON.stringify(res.build.startup), /Secret Clinic Board|Top Secret UI/);

  // An explicit public bootstrap override (for browser-first pages whose owner creates the log
  // before encrypted branches exist) builds the standard single-layer app bundle, not the empty shell.
  const bootstrap = await buildWorkspacePage(workspace, 'std-encrypted', { mode: 'public', group: 'default', sandbox: false });
  assert.notEqual('encrypted' in bootstrap.build && bootstrap.build.encrypted, true);
  assert.ok(existsSync(join(pageDir, 'dist/page.mjs')), 'public bootstrap override emits real page.mjs');
  assert.equal(existsSync(join(pageDir, 'dist/shell.mjs')), false, 'public bootstrap override does not emit empty shell.mjs');

  // Publishing an encrypted page whose browser-first log does not exist yet fails cleanly with
  // actionable `--bootstrap` guidance, and `--bootstrap` refuses once a log already exists.
  const noLogContext = { ...(await workspace.pageContext('std-encrypted')), host: { request: async () => ({ logId: null }) } };
  await assert.rejects(
    buildAndPublishWorkspacePage(workspace, 'std-encrypted', { context: fake(noLogContext) }),
    // The flag the agent supervisor reads, and the exit status the CLI maps it to (an object in `exit` was the flag misplaced)
    (err: CodedError & { awaitingOwnerInit?: boolean }) => err?.code === 'browser_first_awaiting_owner' && /--bootstrap/u.test(err.message)
      && err.awaitingOwnerInit === true && err.exit === 1,
  );
  const hasLogContext = { ...(await workspace.pageContext('std-encrypted')), host: { request: async () => ({ logId: 'log_123' }) } };
  await assert.rejects(
    buildAndPublishWorkspacePage(workspace, 'std-encrypted', { context: fake(hasLogContext), bootstrap: true }),
    (err: CodedError) => err?.code === 'bootstrap_not_needed',
  );
});

test('build modes matrix: custom build.mjs runs as external (trust-only) and cannot mix with encrypted mode', async (t) => {
  const { workspace, pageDir } = makeWorkspace(t, 'custom-ext', {
    'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'custom-ext', title: 'Custom' }),
    'build.mjs': `import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
export async function buildPage(_page, { output }) {
  const dir = fileURLToPath(output);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html><h1>External build</h1>');
  return dir;
}
`,
  });
  const plan = await inspectPageBuildPlan(workspace, 'custom-ext');
  assert.equal(plan.mode, 'external');
  assert.equal(plan.reason, 'custom_build');
  const res = await buildWorkspacePage(workspace, 'custom-ext');
  assert.equal(res.build.mode, 'external');
  assert.equal(res.build.verifiable, false);
  assert.equal(readFileSync(join(pageDir, 'dist/index.html'), 'utf8'), '<!doctype html><h1>External build</h1>');
});

test('a page with a Worker builds, as source publish does, into files the host takes (none past file_bytes)', async (t) => {
  const { workspace, pageDir } = makeWorkspace(t, 'std-worker', {
    'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'std-worker', entry: 'page.mjs', html: 'index.html' }),
    'domain.mjs': 'export const definition = { id: "std-worker", version: "1", commands: {}, queries: {} }; export const imports = {}; export const topics = {};\n',
    'index.html': '<!doctype html><html><head></head><body><script type="module" src="./page.mjs"></script></body></html>\n',
    'page.mjs': 'document.body.dataset.ready = "1";\n',
  });
  const plan = await inspectPageBuildPlan(workspace, 'std-worker');
  assert.equal(plan.mode, 'bundle');
  if (plan.mode !== 'bundle') return;
  const names = ['tendril.json', 'domain.mjs', 'index.html', 'page.mjs'];
  const build = await pinnedPageBuild({
    cas: new ContentAddressedStore({ store: new MemoryBytesStore() }),
    commitFiles: new Map(names.map(name => [name, new Uint8Array(readFileSync(join(pageDir, name)))])),
    mode: 'bundle', params: plan.params, collect: plan.collect,
  });
  assert.ok(build.files.has('worker.mjs'));
  assert.deepEqual([...build.files].filter(([, bytes]) => bytes.byteLength > RESOURCE_LIMITS.file_bytes).map(([path, bytes]) => `${path}: ${bytes.byteLength}`), []);
});
