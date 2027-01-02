// The standalone CLI verifies release bytes before replacing its executable.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { once } from 'node:events';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { packTarGz } from '@tendriller/core/archive';
import { binaryReleaseFor, upgradeBinary } from '../lib/binary-upgrade.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { carrying, type Thrown } from '../../../scripts/test/helpers/present.ts';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/tendril.ts', import.meta.url));
const SERVICE = 'https://service.example';
const RELEASE = 'https://mirror.example/releases/source-' + 'a'.repeat(40);
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const PLATFORM = 'linux-x64';
const FILE = `tendriller-sea-${PLATFORM}-9.9.9.tgz`;
const releaseFields = () => ({ seq: 1, security: 'normal', publishedAtMs: Date.now() });

interface ReleaseOptions {
  executable?: Buffer<ArrayBuffer>;
  name?: string;
  shaOverride?: string | null;
  revoked?: boolean;
  descriptor?: Record<string, unknown> | null;
}

function release({
  executable = Buffer.from('#!/bin/sh\necho new tendril\n'),
  name = 'tendril-linux-x64',
  shaOverride = null,
  revoked = false,
  descriptor = null,
}: ReleaseOptions = {}) {
  const asset = Buffer.from(packTarGz([
    { path: name, bytes: executable, mode: 0o755 },
    { path: 'THIRD_PARTY_NOTICES.txt', bytes: Buffer.from('notices') },
  ]));
  const entry = {
    ...releaseFields(),
    version: '9.9.9',
    sha256: shaOverride ?? sha256(asset),
    urls: [`${RELEASE}/${FILE}`],
    executable: 'tendril-linux-x64',
    revoked,
  };
  const files = new Map<string, string | Buffer<ArrayBuffer>>([
    [`${SERVICE}/.well-known/tendriller.json`, JSON.stringify(descriptor ?? {
      core_release: '9.9.9',
      cli: { binary: { version: entry.version, assets: { [PLATFORM]: entry.urls[0] }, checksums: `${RELEASE}/SHA256SUMS` } },
    })],
    [`${RELEASE}/${FILE}`, Buffer.from(asset)],
    [`${RELEASE}/SHA256SUMS`, `${entry.sha256}  ${FILE}\n`],
  ]);
  const requested: string[] = [];
  const fetcher = async (url: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    requested.push(String(url));
    const body = files.get(String(url));
    return body === undefined ? new Response('missing', { status: 404 }) : new Response(body, { status: 200 });
  };
  return { executable, asset, entry, fetcher, requested };
}

async function installed(t: TestContext, bytes: Buffer = Buffer.from('#!/bin/sh\necho old tendril\n')) {
  const directory = tempDir(t, 'tendril-upgrade-');
  const path = join(directory, 'tendril');
  await writeFile(path, bytes, { mode: 0o755 });
  return { directory, path };
}

async function signedRelease(options?: ReleaseOptions, present = true) {
  const { releaseChannelFixture } = await import('./fixtures/release-channel.ts');
  const log = await releaseChannelFixture();
  const result = release(options);
  await log.publish({ [`shell/tendril-cli/${present ? PLATFORM : 'darwin-arm64'}`]: result.entry });
  return {
    ...result,
    releaseSource: log.source,
    fetcher: (url: string | URL | Request, init?: RequestInit) =>
      String(url).startsWith(log.source.logUrl) ? log.fetch(url, init) : result.fetcher(url, init),
  };
}

test('production only installs a quorum-approved executable', async (t) => {
  const { executable, fetcher, requested, releaseSource } = await signedRelease();
  const { directory, path } = await installed(t);
  const checked = carrying(await upgradeBinary({ service: SERVICE, executable: path, platform: PLATFORM, releaseSource, check: true, fetcher }), 'available');
  assert.equal(checked.upgraded, false);
  assert.equal(checked.available, true);
  assert.equal(checked.channel, 'production');
  assert.equal((await readFile(path, 'utf8')).includes('old tendril'), true, '--check changes nothing');
  const result = await upgradeBinary({ service: SERVICE, executable: path, platform: PLATFORM, releaseSource, fetcher });
  assert.deepEqual(
    { upgraded: result.upgraded, version: result.version, channel: result.channel, sha256: result.sha256 },
    { upgraded: true, version: '9.9.9', channel: 'production', sha256: sha256(executable) },
  );
  assert.equal(result.verification, 'release-channel');
  assert.deepEqual(await readFile(path), executable);
  assert.equal((await stat(path)).mode & 0o777, 0o755);
  assert.deepEqual(await readdir(directory), ['tendril'], 'no staged file is left behind');
  assert.equal((await run(path, [])).stdout, 'new tendril\n');
  assert.ok(requested.includes(`${RELEASE}/${FILE}`));
  const again = await upgradeBinary({ service: SERVICE, executable: path, platform: PLATFORM, releaseSource, fetcher });
  assert.deepEqual({ upgraded: again.upgraded, current: again.current }, { upgraded: false, current: true });
});

test('a tampered archive or missing channel entry changes nothing', async (t) => {
  const badSha = await signedRelease({ shaOverride: '1'.repeat(64) });
  const { directory, path } = await installed(t);
  await assert.rejects(
    upgradeBinary({ service: SERVICE, executable: path, platform: PLATFORM, releaseSource: badSha.releaseSource, fetcher: badSha.fetcher }),
    (error: Thrown) => error.code === 'upgrade_binary_checksum_mismatch',
  );
  assert.match(await readFile(path, 'utf8'), /old tendril/);
  assert.deepEqual(await readdir(directory), ['tendril']);

  const missing = await signedRelease({}, false);
  await assert.rejects(
    upgradeBinary({ service: SERVICE, executable: path, platform: PLATFORM, releaseSource: missing.releaseSource, fetcher: missing.fetcher }),
    (error: Thrown) => error.code === 'upgrade_binary_unavailable',
  );
  await assert.rejects(
    binaryReleaseFor(SERVICE, 'sunos-sparc', { fetcher: badSha.fetcher }),
    (error: Thrown) => error.code === 'upgrade_binary_platform',
  );
  await assert.rejects(
    binaryReleaseFor(SERVICE, PLATFORM, { channel: 'nightly', fetcher: badSha.fetcher }),
    (error: Thrown) => error.code === 'upgrade_binary_channel',
  );
});

test('an asset without this platform\'s executable is refused', async (t) => {
  const { fetcher, releaseSource } = await signedRelease({ name: 'tendril-darwin-arm64' });
  const { path } = await installed(t);
  await assert.rejects(
    upgradeBinary({ service: SERVICE, executable: path, platform: PLATFORM, releaseSource, fetcher }),
    (error: Thrown) => error.code === 'upgrade_binary_invalid',
  );
  assert.match(await readFile(path, 'utf8'), /old tendril/);
});

test('a pinned quorum authorizes upgrades and revocations and detects an older cut across commands', async (t) => {
  const { releaseChannelFixture } = await import('./fixtures/release-channel.ts');
  const log = await releaseChannelFixture('channel/staging');
  const { executable, asset, fetcher, requested } = release();
  const { directory, path } = await installed(t);
  const key = `shell/tendril-cli/${PLATFORM}`;
  const entry = {
    ...releaseFields(),
    version: '9.9.9-rc.1',
    sha256: sha256(asset),
    urls: [`${RELEASE}/missing-mirror.tgz`, `${RELEASE}/${FILE}`],
    revoked: false,
  };
  const old = await log.publish({ [key]: entry });
  const fetchFn = (url: string | URL | Request, init?: RequestInit) =>
    String(url).startsWith(log.source.logUrl) ? log.fetch(url, init) : fetcher(url, init);
  const options = {
    service: SERVICE,
    executable: path,
    platform: PLATFORM,
    fetcher: fetchFn,
    releaseSource: log.source,
    workspace: { paths: { agent: directory } },
  };
  const result = await upgradeBinary(options);
  assert.equal(result.upgraded, true);
  assert.equal(result.verification, 'release-channel');
  assert.equal(result.channel, 'staging');
  assert.equal(result.version, '9.9.9-rc.1');
  assert.deepEqual(await readFile(path), executable);
  assert.equal(requested.some((url) => url.includes('.well-known') || url.endsWith('SHA256SUMS')), false);

  await log.publish({ [key]: { ...entry, revoked: true } });
  await assert.rejects(upgradeBinary(options), (error: Thrown) => error.code === 'upgrade_binary_revoked');
  log.serveAt(old.cutTimeMs);
  await assert.rejects(upgradeBinary(options), (error: Thrown) => error.code === 'upgrade_binary_unverified');
  assert.deepEqual(await readFile(path), executable);
});

test('a forged cut fails closed without downloading an archive or checking the legacy service', async (t) => {
  const { releaseChannelFixture } = await import('./fixtures/release-channel.ts');
  const log = await releaseChannelFixture();
  const { entry, fetcher, requested } = release();
  const { directory, path } = await installed(t);
  await log.publish({ [`shell/tendril-cli/${PLATFORM}`]: entry });
  log.tamper();
  await assert.rejects(
    upgradeBinary({
      service: SERVICE,
      executable: path,
      platform: PLATFORM,
      releaseSource: log.source,
      fetcher: (url: string | URL | Request, init?: RequestInit) =>
        String(url).startsWith(log.source.logUrl) ? log.fetch(url, init) : fetcher(url, init),
      workspace: { paths: { agent: directory } },
    }),
    (error: Thrown) => error.code === 'upgrade_binary_unverified',
  );
  assert.deepEqual(requested, []);
  assert.match(await readFile(path, 'utf8'), /old tendril/);
});

test('tendril upgrade from the npm kit says how that install upgrades instead', { skip: Number(process.versions.node.split('.')[0]) < 24 }, async () => {
  const env = { ...process.env, TENDRIL_SEA: '', TENDRIL_WORKSPACE: '', TENDRIL_SERVER: '' };
  const failure = await run(process.execPath, [cli, 'upgrade'], { env }).then(() => null, (error: Thrown) => error);
  assert.ok(failure, 'the npm CLI does not replace itself');
  assert.equal(failure.code, 64);
  const { error } = JSON.parse((failure.stderr ?? '').trim().split('\n').at(-1) ?? '') as { error: { code: string; message: string } };
  assert.equal(error.code, 'not_the_binary');
  assert.match(error.message, /tendril workspace upgrade/);
  assert.match(error.message, /CLI\.md#install/);
});

test('a service descriptor cannot choose an executable for a sovereign channel', async (t) => {
  const { entry } = release();
  const { fetcher, requested } = release({ descriptor: { cli: { channels: { staging: { [PLATFORM]: entry } } } } });
  const { path } = await installed(t);
  for (const channel of [undefined, 'production', 'staging', 'dev']) {
    await assert.rejects(
      upgradeBinary({ service: SERVICE, executable: path, platform: PLATFORM, channel, fetcher }),
      (error: Thrown) => error.code === 'release_channel_unconfigured',
    );
  }
  assert.deepEqual(requested, []);
  assert.match(await readFile(path, 'utf8'), /old tendril/);
});

test('the standalone CLI uses a configured release log end to end', async (t) => {
  const { releaseChannelFixture } = await import('./fixtures/release-channel.ts');
  const log = await releaseChannelFixture('channel/staging');
  const { asset } = release();
  const { directory } = await installed(t);
  const toHeaders = (headers: IncomingHttpHeaders): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v === 'string') out[k] = v;
      else if (Array.isArray(v)) out[k] = v.join(', ');
    }
    return out;
  };
  const server = createServer(async (request, response) => {
    try {
      if (request.url === '/binary.tgz') { response.end(asset); return; }
      const body: Buffer[] = [];
      for await (const chunk of request) body.push(Buffer.from(chunk));
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('Expected TCP address');
      const rpc = await log.fetch(`http://127.0.0.1:${address.port}` + request.url, {
        method: request.method,
        headers: toHeaders(request.headers),
        ...(request.method === 'GET' || request.method === 'HEAD' ? {} : { body: Buffer.concat(body) }),
      });
      response.writeHead(rpc.status, Object.fromEntries(rpc.headers));
      response.end(Buffer.from(await rpc.arrayBuffer()));
    } catch { response.writeHead(500).end(); }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected TCP address');
  const origin = 'http://127.0.0.1:' + address.port;
  await log.publish({
    [`shell/tendril-cli/${process.platform}-${process.arch}`]: {
      ...releaseFields(),
      version: '9.9.9',
      sha256: sha256(asset),
      urls: [origin + '/binary.tgz'],
      executable: 'tendril-linux-x64',
      revoked: false,
    },
  });
  const env = {
    ...process.env,
    TENDRIL_SEA: '1',
    TENDRIL_WORKSPACE: '',
    TENDRIL_SERVER: origin,
    TENDRIL_RELEASE_CHANNEL_LOG_ID: log.source.logId,
    TENDRIL_RELEASE_CHANNEL_URL: origin + '/_tendril/log',
    XDG_STATE_HOME: directory,
  };
  const { stdout } = await run(process.execPath, [cli, 'upgrade', '--channel', 'staging', '--check'], { cwd: directory, env });
  assert.match(stdout, /"channel":\s*"staging"/u);
  assert.match(stdout, /"verification":\s*"release-channel"/u);
  assert.match(stdout, /"available":\s*true/u);
});

test('a release that the log\'s signer has not made final is not shown, and a log with nothing final is refused', async () => {
  const { releaseChannelFixture } = await import('./fixtures/release-channel.ts');
  const { readVerifiedReleaseChannel } = await import('@tendriller/core/upstream');
  const log = await releaseChannelFixture();
  const key = `shell/tendril-cli/${PLATFORM}`;
  const fetcher = (url: string | URL | Request, init?: RequestInit) => log.fetch(url, init);
  const read = () => readVerifiedReleaseChannel(log.source, { keys: [key], fetcher });
  const versionRead = async () => JSON.parse(new TextDecoder().decode((await read()).entries.get(key))).version;
  await log.publish({ [key]: { version: '1.0.0' } }, undefined, { final: false });
  await assert.rejects(read(), { code: 'RELEASE_CHANNEL_NOT_FINAL' });
  await log.publish({ [key]: { version: '2.0.0' } });
  assert.equal(await versionRead(), '2.0.0');
  await log.publish({ [key]: { version: '3.0.0' } }, undefined, { final: false });
  assert.equal(await versionRead(), '2.0.0');
});

test('a malformed signed entry fails before any archive request', async (t) => {
  const { releaseChannelFixture } = await import('./fixtures/release-channel.ts');
  const log = await releaseChannelFixture();
  const { entry: { seq: _seq, ...malformed }, fetcher, requested } = release();
  const { directory, path } = await installed(t);
  await log.publish({ [`shell/tendril-cli/${PLATFORM}`]: malformed });
  await assert.rejects(
    upgradeBinary({
      service: SERVICE,
      executable: path,
      platform: PLATFORM,
      releaseSource: log.source,
      fetcher: (url: string | URL | Request, init?: RequestInit) =>
        String(url).startsWith(log.source.logUrl) ? log.fetch(url, init) : fetcher(url, init),
      workspace: { paths: { agent: directory } },
    }),
    { code: 'upgrade_binary_invalid' },
  );
  assert.deepEqual(requested, []);
});

test('an observation-only pin cannot authorize installing a binary', async (t) => {
  const { fetcher, requested } = release();
  const { path } = await installed(t);
  await assert.rejects(
    upgradeBinary({
      service: SERVICE,
      executable: path,
      platform: PLATFORM,
      fetcher,
      releaseSource: { logId: 'd'.repeat(64), logUrl: 'https://releases.example/_tendril/log', authPolicy: 'observation' },
    }),
    (error: Thrown) => error.code === 'upgrade_binary_quorum_required',
  );
  assert.deepEqual(requested, []);
  assert.match(await readFile(path, 'utf8'), /old tendril/);
});
