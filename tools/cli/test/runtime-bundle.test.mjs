import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { buildRuntimeBundle, buildRuntimePage, RUNTIME_PAGE_PROTOCOL, pageRuntimePlugin } from '../lib/runtime-bundle.mjs';
import { runPageBuild, PAGE_BUILD_PROTOCOL, PAGE_LOCK_FORMAT } from '../lib/page-derivation.mjs';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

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

test('parallel page and worker builds reuse the SDK and never resolve the Worker via an HTML map', async () => {
  const seen = [];
  const esbuild = { async build(/** @type {import('esbuild').BuildOptions} */ { plugins, entryPoints, splitting }) {
    assert.equal(splitting, false);
    const { resolve, load } = hooks(plugins[0]);
    const [[name, path]] = Object.entries(entryPoints);
    seen.push(name);
    await Promise.resolve();
    assert.equal(seen.length, 2);
    const src = text(load({ path }).contents);
    const spec = name === 'worker' ? '@tendriller/kit/helpers/page-worker' : '@tendriller/kit';
    assert.ok(src.includes(spec));
    const mapped = resolve({ path: spec, importer: path });
    assert.ok(mapped.external);
    return { outputFiles: [{ path: '/dist/' + name + '.mjs', contents: bytes(mapped.path) }] };
  } };
  const output = await buildRuntimePage({ runtime, params, files, esbuild: fake(esbuild) });
  assert.equal(text(output.get('worker.mjs')), './runtime/sdk-2.mjs');
  const html = text(output.get('index.html'));
  assert.ok(html.indexOf('type="importmap"') < html.indexOf('type="module"'));
  assert.equal(output.get('runtime/sdk-1.mjs'), runtime.files.get('runtime/sdk-1.mjs'));
  assert.equal(text(output.get('configuration.json')), '{\n  "a": 2,\n  "b": 1\n}\n');
  await assert.rejects(buildRuntimePage({ runtime, params: { ...params, protocol: PAGE_BUILD_PROTOCOL }, files, esbuild: fake(esbuild) }),
    { code: 'page_build_protocol' });
});

test('the v2 protocol still builds with the closed lock and no import map', async () => {
  const esbuild = { async build(/** @type {import('esbuild').BuildOptions} */ { plugins, entryPoints, splitting }) {
    assert.equal(splitting, true);
    const { resolve } = hooks(plugins[0]);
    assert.ok(resolve({ importer: 'page/page.mjs', path: 'no-resolution' }).errors);
    return { outputFiles: [{ path: '/dist/' + Object.keys(entryPoints)[0] + '.mjs', contents: bytes('') }] };
  } };
  const output = await runPageBuild({ params: { ...params, mode: 'bundle', protocol: PAGE_BUILD_PROTOCOL },
    files, lock: { format: PAGE_LOCK_FORMAT, resolutions: {} } }, { esbuild: fake(esbuild) });
  assert.ok(!text(output.get('index.html')).includes('importmap'));
});

test('the eager Worker closure visits a chain of lazy SDK chunks in linear work', async () => {
  const count = 500;
  let reads = 0;
  const outputs = {};
  for (let i = 0; i <= count; i++) {
    outputs[i ? 'dist/' + i + '.mjs' : 'dist/worker.mjs'] = {
      entryPoint: 'vfs:node_modules/@chronolog/peer-session/module-' + i + '.mjs',
      get imports() {
        reads++;
        return i < count ? [{ kind: 'dynamic-import', path: 'dist/' + (i + 1) + '.mjs' }] : [];
      },
    };
  }
  const esbuild = { async build(/** @type {import('esbuild').BuildOptions} */ { entryPoints }) {
    const name = Object.keys(entryPoints)[0];
    return { outputFiles: [{ path: '/dist/' + name + '.mjs', contents: bytes('') }],
      metafile: { outputs: name === 'worker' ? outputs : {} } };
  } };
  const output = await runPageBuild({ params: { ...params, mode: 'bundle', protocol: PAGE_BUILD_PROTOCOL },
    files, lock: { format: PAGE_LOCK_FORMAT, resolutions: {} } }, { esbuild: fake(esbuild) });
  assert.ok(text(output.get('worker.mjs')).includes('import"./500.mjs";'));
  assert.ok(reads <= 4 * (count + 1), 'excessive graph traversals ' + reads);
});
