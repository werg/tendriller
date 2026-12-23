import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { buildRuntimeBundle, buildRuntimePage, RUNTIME_PAGE_PROTOCOL, pageRuntimePlugin } from '../lib/runtime-bundle.mjs';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';

const bytes = s => new TextEncoder().encode(s);
const text = b => new TextDecoder().decode(b);
const params = { protocol: RUNTIME_PAGE_PROTOCOL, entry: 'page.mjs', root: 'page', configuration: { b: 1, a: 2 } };
const imports = { '@tendriller/kit': './runtime/sdk-1.mjs', '@tendriller/kit/helpers/page-worker': './runtime/sdk-2.mjs' };
const runtime = { files: new Map([
  ['importmap.json', bytes(JSON.stringify({ imports }))],
  ['runtime/sdk-1.mjs', bytes('export const a = 1;')],
  ['runtime/sdk-2.mjs', bytes('export const servePageWorker = () => {};')],
]) };
const files = new Map([['page/index.html', bytes('<head><script type="module"></script></head>')],
  ['page/page.mjs', bytes("import '@tendriller/kit'")], ['page/domain.mjs', bytes('export const definition = {};')]]);

function hooks(plugin) {
  const out = {};
  plugin.setup({ onResolve(_, fn) { out.resolve = fn; }, onLoad(_, fn) { out.load = fn; } });
  return out;
}

test('page loader resolves only exact, pinned SDK imports and files within page/', () => {
  const { resolve, load } = hooks(pageRuntimePlugin(files, imports));
  const from = path => resolve({ importer: 'page/a/file.ts', path });
  assert.deepEqual(from('../domain.mjs'), { path: 'page/domain.mjs', namespace: 'page' });
  assert.deepEqual(from('@tendriller/kit'), { path: './runtime/sdk-1.mjs', external: true });
  for (const path of ['../../etc/x', 'node:fs', 'constructor', 'file:///foo', './missing', '@tendriller/kit/unknown']) {
    assert.ok(from(path).errors);
  }
  assert.ok(load({ path: 'page/unknown.mjs' }).errors);
});

test('one default browser SDK covers the starter page and Worker imports without native kit tools', async t => {
  const [esbuild, { ContentAddressedStore, MemoryBytesStore }] = await Promise.all([
    import('esbuild'), import('@chronolog/peer-session/log-service'),
  ]);
  const repo = resolve(import.meta.dirname, '../../..');
  const root = tempDir(t, 'tendril-browser-sdk-');
  const sharedDir = join(root, 'shared');
  await mkdir(join(root, 'node_modules/@tendriller'), { recursive: true });
  await Promise.all([
    cp(join(repo, 'dist/kit'), sharedDir, { recursive: true }),
    symlink(join(repo, 'dist/sdk'), join(root, 'node_modules/@tendriller/core'), 'dir'),
    symlink(join(repo, 'node_modules/@chronolog'), join(root, 'node_modules/@chronolog'), 'dir'),
    symlink(join(repo, 'node_modules/@jitl'), join(root, 'node_modules/@jitl'), 'dir'),
  ]);
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const sdk = await buildRuntimeBundle({ workspaceRoot: root, sharedDir, cas, esbuild });
  for (const key of ['@tendriller/kit/native-page', '@chronolog/peer-session/native']) {
    assert.equal(Object.hasOwn(sdk.imports, key), false);
  }
  for (const name of ['commons', 'notes', 'session', 'project-hub', 'verified-poll']) {
    const dir = join(repo, 'docs/tutorial/templates', name);
    const paths = ['index.html', 'page.mjs', 'domain.mjs'];
    if (name === 'commons') paths.push('processes.mjs');
    if (name === 'notes') paths.push('evidence.mjs');
    if (name === 'verified-poll') paths.push('view.mjs');
    const files = new Map(await Promise.all(paths.map(async path => /** @type {[string, Buffer]} */ (['page/' + path, await readFile(join(dir, path))]))));
    const built = await buildRuntimePage({ runtime: sdk, params: { ...params, workerEntry: null }, files, esbuild });
    for (const path of ['page.mjs', 'worker.mjs']) {
      const script = text(built.get(path));
      assert.match(script, /\.\/runtime\/sdk-\d+\.mjs/u, name + '/' + path);
      assert.doesNotMatch(script, /from\s*["']@(?:tendriller|chronolog)\//u);
    }
  }
});
