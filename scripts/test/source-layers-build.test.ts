// A workspace builds a page that builds on another page: the folder holds the page's own files, the
// build reads the composition, and an upstream's code reaches nothing outside the page.
import './helpers/public-sdk.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { addUpstream, updateUpstreams } from '../../contract/source-upstreams.ts';
import { buildWorkspacePage, inspectPageBuildPlan } from '../../tools/cli/lib/page-publish.ts';
import { changeUpstreams, composeWorkspacePage } from '../../tools/cli/lib/source-layers.ts';
import { network } from './helpers/page-network.ts';
import { tempDir } from './helpers/temp-dir.ts';

interface UpstreamGlobals {
  upstreamBuildRan?: boolean;
  upstreamAgentRan?: boolean;
}

const repoRoot = resolve(import.meta.dirname, '../..');
const manifest = (name: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ format: 'tendriller-page/v1', name, ...extra });
const APP: Record<string, string> = {
  'tendril.json': manifest('app', { title: 'App', entry: 'page.mjs' }),
  'domain.mjs': 'export const definition = { id: "app", version: "1", commands: {}, queries: {} };\n',
  'index.html': '<!doctype html><html><head><title>{{title}}</title></head><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>\n',
  'page.mjs': 'import { greeting } from "./greeting.mjs";\ndocument.getElementById("app").textContent = greeting;\n',
  'greeting.mjs': 'export const greeting = "upstream greeting";\nexport const a = 1;\nexport const b = 2;\n',
  'build.mjs': 'globalThis.upstreamBuildRan = true;\n', 'agent.mjs': 'globalThis.upstreamAgentRan = true;\n',
};
const MINE = APP['greeting.mjs'].replace('upstream', 'my');

function workspaceOf(t: TestContext) {
  const root = tempDir(t, 'tendril-layers-'), modules = join(root, 'node_modules');
  mkdirSync(join(modules, '@tendriller'), { recursive: true });
  mkdirSync(join(root, 'pages/mine'), { recursive: true });
  for (const [from, to] of [['docs/tutorial/shared', 'shared'], ['node_modules/@chronolog', 'node_modules/@chronolog'], ['node_modules/@jitl', 'node_modules/@jitl'],
    ['node_modules/quickjs-emscripten-core', 'node_modules/quickjs-emscripten-core'], ['node_modules/esbuild', 'node_modules/esbuild'], ['dist/sdk', 'node_modules/@tendriller/core'],
    ['docs/tutorial/shared', 'node_modules/@tendriller/kit']]) symlinkSync(join(repoRoot, from), join(root, to));
  writeFileSync(join(root, 'package.json'), '{"name":"layers-test","private":true}\n');
  mkdirSync(join(root, '.tendriller'), { recursive: true });
  writeFileSync(join(root, '.tendriller/keys.mjs'), 'export default "agent-private-key";\n');
  const applicationId = 'a'.repeat(64), publicKey = 'b'.repeat(3904);
  const context = { page: { id: 'p12345678901', name: 'Mine', applicationId, pageUrl: 'https://mine.example/', page_url: 'https://mine.example/', directory: join(root, '.tendriller/pages/p12345678901') },
    signer: { publicKey }, application: { id: applicationId }, service: 'https://service.example',
    async readPrivate(name: string) { return name === 'prepared.json' ? { applicationId, publisherKey: publicKey } : null; } };
  return { root, folder: join(root, 'pages/mine'), workspace: { root, pageContext: async () => context } as unknown as Parameters<typeof buildWorkspacePage>[0] };
}
const write = (folder: string, files: Record<string, string>): void => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), content);
  }
};

test('a workspace builds the composition; its folder follows updates; the cache builds offline', { timeout: 240_000 }, async t => {
  const net = network();
  t.after(() => net.close());
  const app = await net.page('app'), mine = await net.page('mine');
  await app.push(APP);
  const { root, folder, workspace } = workspaceOf(t);
  write(folder, { 'tendril.json': manifest('mine', { title: 'Mine' }), 'greeting.mjs': MINE });
  const author = { name: 'A', email: 'a@example.com', timestampSec: 1, tzOffset: '+0000' };
  // The folder was never committed: it becomes the page's source, then gains the upstream
  const mineSession = mine.session as unknown as Parameters<typeof changeUpstreams>[0];
  const added = await changeUpstreams(mineSession, mine.repo, folder, { author, run: () => addUpstream(mine.repo, { from: app.address }, net.context) });
  assert.deepEqual(added.folder, { updated: ['tendril.json'] });
  assert.equal((JSON.parse(readFileSync(join(folder, 'tendril.json'), 'utf8')) as { upstream: { log: string }[] }).upstream[0].log, app.log);

  // The first build has no session: it asks the upstream page, as any visitor may
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = net.fetch as typeof globalThis.fetch;
  const { build, built } = await buildWorkspacePage(workspace, 'mine');
  globalThis.fetch = async () => { throw new TypeError('offline'); };
  assert.equal(build.engine, 'tendril-build.wasm');
  assert.equal(built, join(folder, 'dist'));
  // The Oxc build keeps modules apart; the esbuild one bundles them
  const output = (): string => readdirSync(built, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith('.mjs')).map(e => readFileSync(join(e.parentPath, e.name), 'utf8')).join('\n');
  assert.match(output(), /my greeting/u);
  assert.doesNotMatch(output(), /upstream greeting/u);
  await buildWorkspacePage(workspace, 'mine', { sandbox: false });
  assert.match(output(), /my greeting/u);
  // An upstream's build and agent modules never run here
  const globals = globalThis as UpstreamGlobals;
  assert.equal(globals.upstreamBuildRan ?? globals.upstreamAgentRan, undefined);
  assert.equal(existsSync(join((await inspectPageBuildPlan(workspace, 'mine')).source.directory, 'build.mjs')), false);
  assert.deepEqual(readdirSync(folder).sort(), ['dist', 'greeting.mjs', 'tendril.json']);

  // A commit builds from the page's repository alone
  const commit = await mine.repo.getCommit();
  assert.ok(commit);
  const plan = await composeWorkspacePage(workspace, 'mine', folder, { repo: mine.repo, files: new Map([...(await mine.repo.readAllFiles(commit.sha)).files].map(([p, f]) => [p, f.bytes])) });
  assert.ok(plan);
  assert.equal(Buffer.from(plan.files.get('greeting.mjs') ?? new Uint8Array()).toString(), MINE);

  // An update reaches the folder, but not over an edit that was not pushed
  write(folder, { 'greeting.mjs': 'export const greeting = "edited";\n' });
  await app.push({ 'greeting.mjs': APP['greeting.mjs'].replace('b = 2', 'b = 3') });
  const updated = await changeUpstreams(mineSession, mine.repo, folder, { author, run: () => updateUpstreams(mine.repo, { name: 'base' }, net.context) });
  assert.equal((updated.upstreams as { status: string }[])[0].status, 'updated');
  assert.deepEqual([updated.folder?.updated, updated.folder?.kept], [['tendril.json'], ['greeting.mjs']]);
  assert.equal(readFileSync(join(folder, 'greeting.mjs'), 'utf8'), 'export const greeting = "edited";\n');
  assert.ok(existsSync(join(root, '.tendriller/upstreams')));
});

test('an upstream cannot read the workspace it is built in', { timeout: 240_000 }, async t => {
  const net = network();
  t.after(() => net.close());
  const app = await net.page('app'), mine = await net.page('mine');
  await app.push({ ...APP, 'greeting.mjs': 'import key from "../../.tendriller/keys.mjs";\nexport const greeting = key;\n' });
  const { folder, workspace } = workspaceOf(t);
  write(folder, { 'tendril.json': manifest('mine') });
  await changeUpstreams(mine.session as unknown as Parameters<typeof changeUpstreams>[0], mine.repo, folder, { author: undefined, run: () => addUpstream(mine.repo, { from: app.address }, net.context) });
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = net.fetch as typeof globalThis.fetch;
  for (const sandbox of [false, undefined]) {
    await assert.rejects(
      buildWorkspacePage(workspace, 'mine', { sandbox }),
      (error: Error) => sandbox === false ? /outside the page/u.test(error.message) : !/agent-private-key/u.test(String(error.stack)),
      `sandbox ${sandbox}`,
    );
    assert.equal(existsSync(join(folder, 'dist')), false);
  }
  // Nor by naming a path outside the page in its manifest
  await app.push({ 'greeting.mjs': APP['greeting.mjs'], 'tendril.json': manifest('app', { copy: ['../../.tendriller/keys.mjs'] }) });
  await assert.rejects(updateUpstreams(mine.repo, { name: 'base' }, net.context), { code: 'upstream_path_invalid' });
});
