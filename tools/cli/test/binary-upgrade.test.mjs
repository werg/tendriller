// `tendril upgrade`: the standalone binary replaces itself with its service's release binary only when the asset's SHA-256
// equals the release SHA256SUMS entry; anything else changes nothing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { packTarGz } from '@tendriller/core/archive';
import { binaryReleaseFor, upgradeBinary } from '../lib/binary-upgrade.mjs';

const run = promisify(execFile), cli = fileURLToPath(new URL('../bin/tendril.mjs', import.meta.url));
const SERVICE = 'https://service.example', RELEASE = 'https://github.com/werg/tendriller/releases/download/source-' + 'a'.repeat(40);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const PLATFORM = 'linux-x64', FILE = `tendriller-sea-${PLATFORM}-9.9.9.tgz`;

function release({ executable = Buffer.from('#!/bin/sh\necho new tendril\n'), name = 'tendril-linux-x64', sums, descriptor } = {}) {
  const asset = Buffer.from(packTarGz([{ path: name, bytes: executable, mode: 0o755 }, { path: 'THIRD_PARTY_NOTICES.txt', bytes: Buffer.from('notices') }]));
  const files = new Map([
    [`${SERVICE}/.well-known/tendriller.json`, JSON.stringify(descriptor ?? { core_release: '9.9.9', cli: { binary: {
      version: '9.9.9', checksums: `${RELEASE}/SHA256SUMS`, assets: { [PLATFORM]: `${RELEASE}/${FILE}` }, executables: { [PLATFORM]: 'tendril-linux-x64' } } } })],
    [`${RELEASE}/SHA256SUMS`, sums ?? `${'0'.repeat(64)}  manifest.json\n${sha256(asset)}  ${FILE}\n`],
    [`${RELEASE}/${FILE}`, asset],
  ]);
  const requested = [];
  const fetcher = async url => {
    requested.push(String(url));
    const body = files.get(String(url));
    return body === undefined ? new Response('missing', { status: 404 }) : new Response(body, { status: 200 });
  };
  return { executable, asset, fetcher, requested };
}

async function installed(t, bytes = Buffer.from('#!/bin/sh\necho old tendril\n')) {
  const directory = await mkdtemp(join(tmpdir(), 'tendril-upgrade-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'tendril');
  await writeFile(path, bytes, { mode: 0o755 });
  return { directory, path };
}

test('upgrade replaces the binary with the verified release executable, then reports it current', async t => {
  const { executable, fetcher, requested } = release();
  const { directory, path } = await installed(t);
  const checked = await upgradeBinary({ service: SERVICE, executable: path, platform: PLATFORM, check: true, fetcher });
  assert.equal(checked.upgraded, false); assert.equal(checked.available, true);
  assert.equal((await readFile(path, 'utf8')).includes('old tendril'), true, '--check changes nothing');
  const result = await upgradeBinary({ service: SERVICE, executable: path, platform: PLATFORM, fetcher });
  assert.deepEqual({ upgraded: result.upgraded, version: result.version, sha256: result.sha256 }, { upgraded: true, version: '9.9.9', sha256: sha256(executable) });
  assert.deepEqual(await readFile(path), executable);
  assert.equal((await stat(path)).mode & 0o777, 0o755);
  assert.deepEqual(await readdir(directory), ['tendril'], 'no staged file is left behind');
  assert.equal((await run(path, [])).stdout, 'new tendril\n');
  assert.ok(requested.includes(`${RELEASE}/SHA256SUMS`) && requested.includes(`${RELEASE}/${FILE}`));
  const again = await upgradeBinary({ service: SERVICE, executable: path, platform: PLATFORM, fetcher });
  assert.deepEqual({ upgraded: again.upgraded, current: again.current }, { upgraded: false, current: true });
});

test('an asset whose SHA-256 differs from SHA256SUMS, or that SHA256SUMS does not list, changes nothing', async t => {
  for (const [sums, code] of [[`${'1'.repeat(64)}  ${FILE}\n`, 'upgrade_binary_checksum_mismatch'], [`${'1'.repeat(64)}  other.tgz\n`, 'upgrade_binary_checksum_missing']]) {
    const { fetcher } = release({ sums });
    const { directory, path } = await installed(t);
    await assert.rejects(upgradeBinary({ service: SERVICE, executable: path, platform: PLATFORM, fetcher }), error => error.code === code);
    assert.match(await readFile(path, 'utf8'), /old tendril/);
    assert.deepEqual(await readdir(directory), ['tendril']);
  }
});

test('an asset without this platform\'s executable is refused', async t => {
  const { fetcher } = release({ name: 'tendril-darwin-arm64' });
  const { path } = await installed(t);
  await assert.rejects(upgradeBinary({ service: SERVICE, executable: path, platform: PLATFORM, fetcher }), error => error.code === 'upgrade_binary_invalid');
  assert.match(await readFile(path, 'utf8'), /old tendril/);
});

test('a service without the cli descriptor still names its release binary next to the first-app checksums', async () => {
  const { fetcher } = release({ descriptor: { core_release: '9.9.9', firstApp: { release: { checksums: `${RELEASE}/SHA256SUMS` } } } });
  assert.deepEqual(await binaryReleaseFor(SERVICE, PLATFORM, { fetcher }), {
    origin: SERVICE, version: '9.9.9', checksums: `${RELEASE}/SHA256SUMS`, asset: `${RELEASE}/${FILE}`, executable: 'tendril-linux-x64' });
  await assert.rejects(binaryReleaseFor(SERVICE, 'sunos-sparc', { fetcher }), error => error.code === 'upgrade_binary_platform');
});

test('tendril upgrade from the npm kit says how that install upgrades instead', async () => {
  const env = { ...process.env, TENDRIL_SEA: '', TENDRIL_WORKSPACE: '', TENDRIL_SERVER: '' };
  const failure = await run(process.execPath, [cli, 'upgrade'], { env }).then(() => null, error => error);
  assert.ok(failure, 'the npm CLI does not replace itself');
  assert.equal(failure.code, 64);
  const { error } = JSON.parse(failure.stderr.trim().split('\n').at(-1));
  assert.equal(error.code, 'not_the_binary');
  assert.match(error.message, /tendril workspace upgrade/);
  assert.match(error.message, /CLI\.md#install/);
});
