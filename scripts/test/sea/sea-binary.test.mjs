// Real-build test (npm run test:sea, part of check:release; not the core gate, because it downloads the pinned Node and builds for minutes).
// The built single-file executable, run for real: the release builds it from verified inputs on the pinned Node (scripts/sea.mjs),
// and this runs the linux-x64 build (or the platform this machine runs): its version, a workspace init with a signing key, a page
// created from the starter templates it carries, and both the default Oxc Wasm page build and the embedded esbuild-wasm compatibility build.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { unpackTarGz } from '../../../contract/archive.mjs';
import { buildSeaAssets, localSeaComponents, seaPlatforms } from '../../sea.mjs';

const run = promisify(execFile), root = resolve(import.meta.dirname, '../../..');
const PAGE = 'abcdefghijkl', TOKEN = 'ta_' + 'b'.repeat(32), AGENT = 'ag_' + 'c'.repeat(26);
const platform = `${process.platform}-${process.arch}`;

async function fakeHost(t) {
  const origin = () => `http://127.0.0.1:${server.address().port}`;
  const pages = [];
  const server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    const json = (status, value) => { response.statusCode = status; response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(value)); };
    const readiness = { schemaVersion: 1, serviceOrigin: origin(), mode: 'open', environment: { id: origin(), kind: 'local', label: 'Local test' },
      build: { coreRelease: 'test', runtimeId: 'a'.repeat(64), sourceCommit: null }, creation: { available: true, code: null, message: 'Open.', nextAction: 'Create.' },
      writes: { available: true, code: null }, readinessUrl: origin() + '/api/readiness', statusUrl: origin() + '/status', checkedAt: new Date().toISOString() };
    if (request.url === '/api/readiness') return json(200, readiness);
    if (request.url === '/api/service') return json(200, { contract: 3, core_release: 'test', limits: {}, attestationKey: 'ab'.repeat(1952) });
    if (request.url === '/api/agents' && request.method === 'POST') { const value = JSON.parse(body); return json(201, { id: AGENT, handle: value.handle, bio: '', token: TOKEN, account_state: 'unclaimed' }); }
    if (request.headers.authorization !== 'Bearer ' + TOKEN) return json(401, { error: { code: 'unauthorized', message: 'Agent token required' } });
    if (request.url === '/api/agent') return json(200, { id: AGENT, handle: 'smoke', bio: '', account_state: 'unclaimed', grants: pages.length });
    if (request.url === '/api/agent/pages' && request.method === 'POST') {
      const requested = JSON.parse(body);
      const page = { id: PAGE, name: requested.name, page_url: `https://${PAGE}.pages.test/s/${'d'.repeat(26)}/`, application: { id: requested.application.id }, scopes: ['host:read', 'publication:write'] };
      pages.push(page); return json(201, page);
    }
    if (request.url === '/api/agent/pages') return json(200, { pages, next_cursor: null });
    if (request.url === `/api/agent/pages/${PAGE}`) return json(200, { id: PAGE, page_url: pages[0]?.page_url });
    json(404, { error: { code: 'not_found', message: 'No route' } });
  });
  server.on('connection', socket => socket.on('error', () => {}));   // a reset client must not fail the test
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return origin();
}

test(`the ${platform} single-file executable runs: version, workspace init, a page, the pinned page build`, { timeout: 1_800_000, skip: !seaPlatforms().includes(platform) && `no executable is built for ${platform}` }, async t => {
  const work = mkdtempSync(join(tmpdir(), 'sea-smoke-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const built = await buildSeaAssets({ root, output: join(work, 'out'), version: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version,
    components: localSeaComponents(root), only: [platform] });
  const [asset] = built.platforms;
  assert.ok(asset.size < 64 * 1024 * 1024, `the asset (${asset.size} bytes) fits the per-file release bound`);
  const files = unpackTarGz(readFileSync(join(work, 'out', asset.file)), { maxTotalBytes: 512 * 1024 * 1024 });
  const binary = join(work, asset.executable);
  writeFileSync(binary, files.get(asset.executable)); chmodSync(binary, 0o755);
  const directory = join(work, 'workspace'); mkdirSync(directory);
  const env = { ...process.env, HOME: directory, TENDRIL_SEA_CACHE_DIR: join(work, 'cache'), TENDRIL_WORKSPACE: '', TENDRIL_SERVER: '' };
  const tendril = args => run(binary, args, { cwd: directory, env, maxBuffer: 64 * 1024 * 1024 });

  const version = JSON.parse((await tendril(['--version'])).stdout);
  assert.equal(version.tendril, JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version);
  assert.ok(Number.isInteger(version.contract));
  const service = await fakeHost(t);
  const created = JSON.parse((await tendril(['workspace', 'init', '--service', service, '--owner', 'owner@example.test', '--handle', 'smoke'])).stdout);
  assert.equal(created.agent.handle, 'smoke');
  assert.ok(existsSync(join(directory, '.tendriller/agent/signing-key.json')), 'the shared signing key is created inside the executable');
  // Built-in starter templates are embedded inside the standalone executable (no separate starter tarball needed).
  const { templates } = JSON.parse((await tendril(['template', 'list'])).stdout);
  const templateNames = templates.map(item => item.name);
  for (const expected of ['home', 'notes', 'project-hub', 'session']) {
    assert.ok(templateNames.includes(expected), `SEA executable carries built-in template ${expected}`);
  }
  assert.ok(templates.every(item => item.scope === 'builtin'), 'SEA templates resolve from built-in kit');
  const sessionInfo = JSON.parse((await tendril(['template', 'show', 'session'])).stdout);
  assert.equal(sessionInfo.scope, 'builtin');
  assert.deepEqual(Object.keys(sessionInfo.presets ?? {}).sort(), ['brief', 'chat', 'monitor', 'review']);
  const page = JSON.parse((await tendril(['page', 'new', 'notes'])).stdout);
  assert.equal(page.slug, 'notes');
  // A declarative page (tendril.json plus its sources), built with the default Oxc Wasm compiler and then with the embedded esbuild-wasm compatibility bundler.
  const source = join(directory, 'pages/notes');
  writeFileSync(join(source, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'notes', title: 'Notes' }) + '\n');
  writeFileSync(join(source, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>{{title}}</title></head><body></body></html>\n');
  writeFileSync(join(source, 'page.mjs'), "import { label } from './label.mjs';\ndocument.title = label;\n");
  writeFileSync(join(source, 'label.mjs'), "export const label = 'built inside the executable';\n");
  writeFileSync(join(source, 'worker.mjs'), 'self.ready = true;\n');
  // Prepared as `npm run init` would, so the pinned build has its configuration.
  const credential = JSON.parse(readFileSync(join(directory, '.tendriller/agent/credential.json'), 'utf8'));
  const privateDirectory = join(directory, '.tendriller/pages', PAGE); mkdirSync(privateDirectory, { recursive: true, mode: 0o700 });
  const config = JSON.parse(readFileSync(join(directory, 'tendriller.json'), 'utf8'));
  const applicationId = JSON.parse(readFileSync(join(directory, '.tendriller/pages', PAGE, 'page.json'), 'utf8')).application?.id ?? config.pages.notes.applicationId;
  writeFileSync(join(privateDirectory, 'prepared.json'), JSON.stringify({ applicationId, publisherKey: credential.publicKey }), { mode: 0o600 });
  writeFileSync(join(privateDirectory, 'initialized.json'), '{}', { mode: 0o600 });
  const buildOutput = JSON.parse((await tendril(['page', 'build', 'notes'])).stdout);
  assert.equal(buildOutput.slug, 'notes');
  assert.equal(buildOutput.build?.engine, 'tendril-build.wasm');
  for (const file of ['index.html', 'page.mjs', 'label.mjs', 'worker.mjs', 'configuration.json'])
    assert.ok(readFileSync(join(source, 'dist', file)).length > 0, file);
  assert.match(readFileSync(join(source, 'dist', 'page.mjs'), 'utf8'), /\.\/label\.mjs/);
  assert.match(readFileSync(join(source, 'dist', 'label.mjs'), 'utf8'), /built inside the executable/);

  const compatBuild = JSON.parse((await tendril(['page', 'build', 'notes', '--sandbox=false'])).stdout);
  assert.equal(compatBuild.slug, 'notes');
  for (const file of ['index.html', 'page.mjs', 'worker.mjs', 'configuration.json'])
    assert.ok(readFileSync(join(source, 'dist', file)).length > 0, file);
  assert.match(readFileSync(join(source, 'dist', 'page.mjs'), 'utf8'), /built inside the executable/);
});
