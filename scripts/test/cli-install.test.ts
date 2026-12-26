// The standalone binary's one-command installers: the service names its release's binaries, and install.sh installs one
// only when its SHA-256 equals the release SHA256SUMS entry (a mismatched or unlisted asset installs nothing).
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { packTarGz } from '../../contract/archive.ts';
import { CLI_PLATFORMS, cliAssetFile, cliInstallPowerShell, cliInstallShell } from '../../contract/cli-install.ts';
import { tempDir } from './helpers/temp-dir.ts';

const run = promisify(execFile);
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const platform = `${process.platform}-${process.arch}`;

test('the Windows installer verifies the asset against SHA256SUMS before installing it', () => {
  const script = cliInstallPowerShell({ releaseBase: 'https://release.example/r', version: '9.9.9', origin: 'https://service.example' });
  assert.match(script, /\$file = 'tendriller-sea-win32-x64-9\.9\.9\.tgz'/);
  assert.match(script, /Invoke-WebRequest -UseBasicParsing -Uri "\$release\/SHA256SUMS"/);
  assert.match(script, /Get-FileHash -Algorithm SHA256/);
  const verify = script.indexOf('if ($actual -ne $expected) { throw'), install = script.indexOf('Copy-Item');
  assert.ok(verify > 0 && install > verify, 'the hash is compared before anything is installed');
  const code = script.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n');
  assert.doesNotMatch(code, /Invoke-Expression|\biex\b/u, 'nothing downloaded is executed as script');
});

const posix = !process.platform.startsWith('win') && Object.hasOwn(CLI_PLATFORMS, platform) && spawnSync('sh', ['-c', 'command -v tar && (command -v sha256sum || command -v shasum) && command -v curl']).status === 0;

interface ReleaseServerOptions {
  sums?: (file: string, asset: Buffer) => string;
}

async function releaseServer(t: TestContext, { sums }: ReleaseServerOptions = {}) {
  const executable = `#!/bin/sh\necho '{"tendril":"9.9.9","contract":3}'\n`;
  const binaryPath = (CLI_PLATFORMS as Record<string, string>)[platform];
  const asset = Buffer.from(packTarGz([
    { path: binaryPath, bytes: Buffer.from(executable), mode: 0o755 },
    { path: 'THIRD_PARTY_NOTICES.txt', bytes: Buffer.from('notices') },
  ]));
  const file = cliAssetFile('9.9.9', platform);
  const files: Record<string, Buffer> = {
    [`/r/${file}`]: asset,
    '/r/SHA256SUMS': Buffer.from(sums?.(file, asset) ?? `${'0'.repeat(64)}  manifest.json\n${sha256(asset)}  ${file}\n`),
  };
  const server = createServer((request, response) => {
    const body = request.url ? files[request.url] : undefined;
    response.statusCode = body ? 200 : 404;
    response.end(body ?? 'missing');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address() as AddressInfo;
  return { releaseBase: `http://127.0.0.1:${address.port}/r`, executable };
}

async function install(t: TestContext, releaseBase: string, path: string | undefined = process.env.PATH) {
  const work = tempDir(t, 'tendril-install-');
  const script = join(work, 'install.sh'), bin = join(work, 'bin');
  writeFileSync(script, cliInstallShell({ releaseBase, version: '9.9.9', origin: 'https://service.example' }));
  const result = await run('sh', [script], { env: { ...process.env, PATH: path, TENDRIL_INSTALL_DIR: bin, HOME: work } }).then(
    value => ({ code: 0 as number | string | undefined, ...value }),
    (error: { code?: number | string; stdout: string; stderr: string }) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }),
  );
  return { ...result, bin };
}

test('install.sh installs the verified binary for this platform and links git-remote-tendril', { skip: !posix && `needs sh, curl, tar and sha256sum on a supported platform (${platform})` }, async (t: TestContext) => {
  const { releaseBase, executable } = await releaseServer(t);
  const { code, stdout, stderr, bin } = await install(t, releaseBase);
  assert.equal(code, 0, stderr);
  assert.match(stdout, /Installed tendril 9\.9\.9 \(SHA-256 verified\)/);
  assert.equal(readFileSync(join(bin, 'tendril'), 'utf8'), executable);
  assert.equal(lstatSync(join(bin, 'tendril')).mode & 0o777, 0o755);
  assert.ok(lstatSync(join(bin, 'git-remote-tendril')).isSymbolicLink());
  assert.deepEqual(readdirSync(bin).sort(), ['git-remote-tendril', 'tendril'], 'no staged file is left behind');
  assert.equal((JSON.parse((await run(join(bin, 'tendril'), ['--version'])).stdout) as { tendril: string }).tendril, '9.9.9');
});

test('install.sh warns when another tendril earlier on PATH hides the one it installed', { skip: !posix && `needs sh, curl, tar and sha256sum on a supported platform (${platform})` }, async (t: TestContext) => {
  const { releaseBase } = await releaseServer(t);
  const npm = tempDir(t, 'tendril-npm-bin-');
  writeFileSync(join(npm, 'tendril'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const shadowed = await install(t, releaseBase, `${npm}:/usr/local/bin:/usr/bin:/bin`);
  assert.equal(shadowed.code, 0, shadowed.stderr);
  assert.ok(shadowed.stderr.includes(`still runs ${join(npm, 'tendril')}`), shadowed.stderr);
  const clear = await install(t, releaseBase, '/usr/bin:/bin');
  assert.equal(clear.stderr, '', 'nothing hides it, nothing is warned about');
});

test('install.sh installs nothing when the asset does not match SHA256SUMS or is not listed', { skip: !posix && `needs sh, curl, tar and sha256sum on a supported platform (${platform})` }, async (t: TestContext) => {
  const cases: [(file: string, asset: Buffer) => string, RegExp][] = [
    [(file) => `${'1'.repeat(64)}  ${file}\n`, /has SHA-256 [a-f0-9]{64}, but SHA256SUMS lists 1{64}; nothing was installed/],
    [() => `${'1'.repeat(64)}  some-other-file.tgz\n`, /SHA256SUMS lists no tendriller-sea-/],
  ];
  for (const [sums, message] of cases) {
    const { releaseBase } = await releaseServer(t, { sums });
    const { code, stderr, bin } = await install(t, releaseBase);
    assert.notEqual(code, 0);
    assert.match(stderr, message);
    assert.equal(existsSync(join(bin, 'tendril')), false);
  }
});
