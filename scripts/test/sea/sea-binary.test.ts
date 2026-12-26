// Real-build test (npm run test:sea, part of check:release; not the core gate, because it downloads the pinned Node and builds for minutes).
// The built single-file executable, run for real: the release builds it from verified inputs on the pinned Node (scripts/sea.ts),
// and this runs the linux-x64 build (or the platform this machine runs): its version, a workspace init with a signing key, a page
// created from the starter templates it carries, both the default Oxc Wasm page build and the embedded esbuild-wasm compatibility build,
// and `tendril upgrade` against a service whose release names this same executable (current) and then a newer one (replaced, verified).
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync, copyFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { packTarGz, unpackTarGz } from '../../../contract/archive.ts';
import { buildSeaAssets, localSeaComponents, seaPlatforms } from '../../sea.ts';
import { tempDir } from '../helpers/temp-dir.ts';

const run = promisify(execFile);
const root = resolve(import.meta.dirname, '../../..');
const PAGE = 'abcdefghijkl';
const TOKEN = 'ta_' + 'b'.repeat(32);
const AGENT = 'ag_' + 'c'.repeat(26);
const platform = `${process.platform}-${process.arch}`;

interface FakeHostRelease {
  log?: { fetch(url: string, init: RequestInit): Promise<Response> };
  files?: Map<string, Uint8Array>;
}

interface FakePageRecord {
  id: string;
  name: string;
  page_url: string;
  application: { id: string };
  scopes: string[];
}

async function fakeHost(t: TestContext, release: FakeHostRelease = {}): Promise<string> {
  const origin = (): string => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const pages: FakePageRecord[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const json = (status: number, value: unknown): void => {
      response.statusCode = status;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(value));
    };
    const reqUrl = request.url ?? '/';
    if (reqUrl.startsWith('/_tendril/log') && release.log) {
      const rpc = await release.log.fetch(origin() + reqUrl, {
        method: request.method,
        headers: request.headers as HeadersInit,
        body: body ? new Uint8Array(body) : undefined,
      });
      response.writeHead(rpc.status, Object.fromEntries(rpc.headers));
      response.end(Buffer.from(await rpc.arrayBuffer()));
      return;
    }
    if (reqUrl.startsWith('/release/') && release.files?.has(reqUrl.slice('/release/'.length))) {
      response.end(release.files.get(reqUrl.slice('/release/'.length)));
      return;
    }
    const readiness = {
      schemaVersion: 1,
      serviceOrigin: origin(),
      mode: 'open',
      environment: { id: origin(), kind: 'local', label: 'Local test' },
      build: { coreRelease: 'test', runtimeId: 'a'.repeat(64), sourceCommit: null },
      creation: { available: true, code: null, message: 'Open.', nextAction: 'Create.' },
      writes: { available: true, code: null },
      readinessUrl: origin() + '/api/readiness',
      statusUrl: origin() + '/status',
      checkedAt: new Date().toISOString(),
    };
    if (reqUrl === '/api/readiness') return json(200, readiness);
    if (reqUrl === '/api/service') return json(200, { contract: 3, core_release: 'test', limits: {}, attestationKey: 'ab'.repeat(1952) });
    if (reqUrl === '/api/agents' && request.method === 'POST') {
      const value = JSON.parse(body?.toString('utf8') ?? '{}') as { handle: string };
      return json(201, { id: AGENT, handle: value.handle, bio: '', token: TOKEN, account_state: 'unclaimed' });
    }
    if (request.headers.authorization !== 'Bearer ' + TOKEN) return json(401, { error: { code: 'unauthorized', message: 'Agent token required' } });
    if (reqUrl === '/api/agent') return json(200, { id: AGENT, handle: 'smoke', bio: '', account_state: 'unclaimed', grants: pages.length });
    if (reqUrl === '/api/agent/pages' && request.method === 'POST') {
      const requested = JSON.parse(body?.toString('utf8') ?? '{}') as { name: string; application: { id: string } };
      const page: FakePageRecord = {
        id: PAGE,
        name: requested.name,
        page_url: `https://${PAGE}.pages.test/s/${'d'.repeat(26)}/`,
        application: { id: requested.application.id },
        scopes: ['host:read', 'publication:write'],
      };
      pages.push(page);
      return json(201, page);
    }
    if (reqUrl === '/api/agent/pages') return json(200, { pages, next_cursor: null });
    if (reqUrl === `/api/agent/pages/${PAGE}`) return json(200, { id: PAGE, page_url: pages[0]?.page_url });
    json(404, { error: { code: 'not_found', message: 'No route' } });
  });
  server.on('connection', socket => socket.on('error', () => {}));   // a reset client must not fail the test
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return origin();
}

test(
  `the ${platform} single-file executable runs: version, workspace init, a page, the pinned page build`,
  { timeout: 1_800_000, skip: !seaPlatforms().includes(platform) && `no executable is built for ${platform}` },
  async t => {
    const work = tempDir(t, 'sea-smoke-');
    const pkgVersion = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version;
    const built = await buildSeaAssets({
      root,
      output: join(work, 'out'),
      version: pkgVersion,
      components: localSeaComponents(root),
      only: [platform],
    });
    const [asset] = built.platforms;
    const files = unpackTarGz(readFileSync(join(work, 'out', asset.file)), { maxTotalBytes: 512 * 1024 * 1024 });
    const binary = join(work, asset.executable);
    const exeBytes = files.get(asset.executable);
    assert.ok(exeBytes, `missing ${asset.executable} in archive`);
    writeFileSync(binary, exeBytes);
    chmodSync(binary, 0o755);
    const directory = join(work, 'workspace');
    mkdirSync(directory);
    const env = { ...process.env, HOME: directory, TENDRIL_SEA_CACHE_DIR: join(work, 'cache'), TENDRIL_WORKSPACE: '', TENDRIL_SERVER: '' };
    const tendril = (args: string[]) => run(binary, args, { cwd: directory, env, maxBuffer: 64 * 1024 * 1024 });

    const version = JSON.parse((await tendril(['--version'])).stdout) as { tendril: string };
    assert.equal(version.tendril, pkgVersion);
    const service = await fakeHost(t);
    const created = JSON.parse((await tendril(['workspace', 'init', '--service', service, '--owner', 'owner@example.test', '--handle', 'smoke'])).stdout) as { agent: { handle: string } };
    assert.equal(created.agent.handle, 'smoke');
    assert.ok(existsSync(join(directory, '.tendriller/agent/signing-key.json')), 'the shared signing key is created inside the executable');
    const page = JSON.parse((await tendril(['page', 'new', 'notes'])).stdout) as { slug: string };
    assert.equal(page.slug, 'notes');
    // A declarative page (tendril.json plus its sources), built with the default Oxc Wasm compiler and then with the embedded esbuild-wasm compatibility bundler.
    const source = join(directory, 'pages/notes');
    writeFileSync(join(source, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'notes', title: 'Notes' }) + '\n');
    writeFileSync(join(source, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>{{title}}</title></head><body></body></html>\n');
    writeFileSync(join(source, 'page.mjs'), "import { label } from './label.mjs';\ndocument.title = label;\n");
    writeFileSync(join(source, 'label.mjs'), "export const label = 'built inside the executable';\n");
    writeFileSync(join(source, 'worker.mjs'), 'self.ready = true;\n');
    // Prepared as `npm run init` would, so the pinned build has its configuration.
    const credential = JSON.parse(readFileSync(join(directory, '.tendriller/agent/credential.json'), 'utf8')) as { publicKey: string };
    const privateDirectory = join(directory, '.tendriller/pages', PAGE);
    mkdirSync(privateDirectory, { recursive: true, mode: 0o700 });
    const config = JSON.parse(readFileSync(join(directory, 'tendriller.json'), 'utf8')) as { pages: Record<string, { applicationId: string }> };
    const pageMeta = JSON.parse(readFileSync(join(directory, '.tendriller/pages', PAGE, 'page.json'), 'utf8')) as { application?: { id?: string } };
    const applicationId = pageMeta.application?.id ?? config.pages.notes.applicationId;
    writeFileSync(join(privateDirectory, 'prepared.json'), JSON.stringify({ applicationId, publisherKey: credential.publicKey }), { mode: 0o600 });
    writeFileSync(join(privateDirectory, 'initialized.json'), '{}', { mode: 0o600 });
    const buildOutput = JSON.parse((await tendril(['page', 'build', 'notes'])).stdout) as { slug: string; build?: { engine?: string } };
    assert.equal(buildOutput.slug, 'notes');
    assert.equal(buildOutput.build?.engine, 'tendril-build.wasm');
    for (const file of ['index.html', 'page.mjs', 'label.mjs', 'worker.mjs', 'configuration.json']) {
      assert.ok(readFileSync(join(source, 'dist', file)).length > 0, file);
    }
    assert.match(readFileSync(join(source, 'dist', 'page.mjs'), 'utf8'), /\.\/label\.mjs/);
    assert.match(readFileSync(join(source, 'dist', 'label.mjs'), 'utf8'), /built inside the executable/);

    // Real executable, quorum-signed platform entries and a local archive mirror.
    const { releaseChannelFixture } = await import('../../../tools/cli/test/fixtures/release-channel.ts');
    const log = await releaseChannelFixture();
    const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
    const assetBytes = readFileSync(join(work, 'out', asset.file));
    const release: FakeHostRelease = { log, files: new Map([[asset.file, assetBytes]]) };
    const upgradeHost = await fakeHost(t, release);
    const upgradeEnv = {
      ...env,
      TENDRIL_RELEASE_CHANNEL_LOG_ID: log.source.logId,
      TENDRIL_RELEASE_CHANNEL_URL: upgradeHost + '/_tendril/log',
    };
    const publish = (seq: number, digest: string) => log.publish({
      [`shell/tendril-cli/${platform}`]: {
        seq,
        version: version.tendril,
        security: 'normal',
        publishedAtMs: Date.now(),
        revoked: false,
        executable: asset.executable,
        urls: [upgradeHost + '/release/' + asset.file],
        sha256: digest,
      },
    });
    await publish(1, sha256(assetBytes));
    const current = JSON.parse((await run(binary, ['upgrade', '--server', upgradeHost], { cwd: directory, env: upgradeEnv, maxBuffer: 64 * 1024 * 1024 })).stdout) as { binary: { upgraded: boolean; current: boolean } };
    assert.deepEqual({ upgraded: current.binary.upgraded, current: current.binary.current }, { upgraded: false, current: true });
    const installed = join(work, 'installed-tendril');
    copyFileSync(binary, installed);
    chmodSync(installed, 0o755);
    const newer = Buffer.concat([readFileSync(binary), Buffer.from('\n')]);   // a different executable that still runs
    const newerAsset = Buffer.from(packTarGz([{ path: asset.executable, bytes: newer, mode: 0o755 }]));
    release.files!.set(asset.file, newerAsset);
    await publish(2, sha256(newerAsset));
    const checked = JSON.parse((await run(installed, ['upgrade', '--check', '--server', upgradeHost], { cwd: directory, env: upgradeEnv, maxBuffer: 64 * 1024 * 1024 })).stdout) as { binary: { upgraded: boolean; available: boolean } };
    assert.deepEqual({ upgraded: checked.binary.upgraded, available: checked.binary.available }, { upgraded: false, available: true });
    const upgraded = JSON.parse((await run(installed, ['upgrade', '--server', upgradeHost], { cwd: directory, env: upgradeEnv, maxBuffer: 64 * 1024 * 1024 })).stdout) as { binary: { upgraded: boolean } };
    assert.equal(upgraded.binary.upgraded, true);
    assert.equal(sha256(readFileSync(installed)), sha256(newer), 'the running executable was replaced by the verified one');
    assert.equal(JSON.parse((await run(installed, ['--version'], { env })).stdout).tendril, version.tendril, 'the replaced executable runs');
    await publish(3, '0'.repeat(64));
    await assert.rejects(
      run(installed, ['upgrade', '--server', upgradeHost], { cwd: directory, env: upgradeEnv }),
      (error: Error & { stderr?: string }) => /upgrade_binary_checksum_mismatch/.test(error.stderr ?? ''),
    );
    assert.equal(sha256(readFileSync(installed)), sha256(newer), 'a checksum mismatch changes nothing');
  },
);
