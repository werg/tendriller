// `tendril host` without a running workerd: what it accepts, writes and refuses. The service itself,
// its upgrades and its recovery run in scripts/test-self-host.ts.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { packTarGz } from '@tendriller/core/archive';
import { WORKERD, backupHost, caddyfile, ensureWorkerd, hostStatus, initHost, installRelease, runHost, setHost, workerdConfig } from '../lib/host.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';

const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const RUNTIME = 'a'.repeat(64);

/** A published release small enough to make here. */
async function release(
  directory: string,
  commit: string,
  { runtime = RUNTIME, tamper = false, source = commit, selfHost = true }: {
    runtime?: string;
    tamper?: boolean;
    source?: string;
    selfHost?: boolean;
  } = {},
): Promise<string> {
  const engine: Record<string, string> = {
    'worker.mjs': 'export default {}',
    ...(selfHost ? { 'self-host.json': JSON.stringify({ main: 'self-host.mjs', config: { compatibility_date: '2026-11-01', assets: { binding: 'ASSETS' } } }) } : {}),
  };
  const proof = {
    source,
    dirty: false,
    storageSchemaRevision: 23,
    files: Object.fromEntries(Object.entries(engine).map(([file, text]) => [file, sha256(text)])),
  };
  const archive = Buffer.from(packTarGz([
    ...Object.entries({
      ...engine,
      ...(tamper ? { 'worker.mjs': 'export default { evil: 1 }' } : {}),
      'provenance.json': JSON.stringify(proof),
    }).map(([file, text]) => ({ path: `dist/engine/${file}`, bytes: Buffer.from(text) })),
    { path: `server/public/_tendril/runtime/${runtime}/app.js`, bytes: Buffer.from(runtime) },
  ]));
  const out = join(directory, `release-${commit.slice(0, 4)}`);
  const file = 'tendriller-deployment.tgz';
  await mkdir(out, { recursive: true });
  await writeFile(join(out, file), archive);
  await writeFile(join(out, 'manifest.json'), JSON.stringify({
    source_commit: commit,
    version: '1.2.3',
    artifacts: [{ role: 'deployment', file, size: archive.length, sha256: sha256(archive) }],
  }));
  return out;
}

/** A host directory whose workerd is already there, so nothing is downloaded. */
async function ready(t: TestContext) {
  const work = tempDir(t, 'tendril-host-');
  const directory = join(work, 'host');
  await mkdir(join(directory, 'workerd', WORKERD.version), { recursive: true });
  await writeFile(join(directory, 'workerd', WORKERD.version, process.platform === 'win32' ? 'workerd.exe' : 'workerd'), '');
  return { work, directory };
}
const addresses = { origin: 'https://app.example.org', pages: 'pages.example.org' };

test('init keeps secrets private, and storage names stay the same from release to release', async (t) => {
  const { work, directory } = await ready(t);
  const commit = 'b'.repeat(40);
  await initHost(directory, { ...addresses, release: commit, artifacts: await release(work, commit), email: 'owner@example.org', password: 'correct horse battery' });
  assert.equal((await stat(join(directory, 'secrets.json'))).mode & 0o777, 0o600);
  const secrets = JSON.parse(await readFile(join(directory, 'secrets.json'), 'utf8'));
  const config = JSON.parse(await readFile(join(directory, 'host.json'), 'utf8'));
  assert.ok(!(await readFile(join(directory, 'host.json'), 'utf8')).includes(secrets.HOST_ATTESTATION_KEY));
  assert.ok(!JSON.stringify(secrets).includes('correct horse'), 'only the password hash is kept');
  const runs = await workerdConfig(directory, config, secrets);
  // Changing any of these starts every existing host empty
  assert.deepEqual([runs.name, runs.d1_databases, runs.r2_buckets], [
    'tendriller',
    [{ binding: 'ACCOUNTS', database_name: 'tendriller-accounts', database_id: '00000000-0000-4000-8000-000000000001' }],
    [{ binding: 'FILES', bucket_name: 'tendriller-files' }],
  ]);
  assert.equal(runs.vars.PUBLIC_BASE, addresses.origin);
  assert.equal(runs.vars.LOCAL_OWNER_EMAIL, 'owner@example.org');
  await assert.rejects(initHost(directory, { ...addresses, release: commit }), { code: 'host_exists' });
});

test('init refuses addresses that are not safe to serve', async (t) => {
  const directory = join(tempDir(t, 'tendril-host-'), 'host');
  const cases: [Parameters<typeof initHost>[1], string][] = [
    [{ origin: 'http://app.example.org', pages: 'pages.example.org' }, 'host_origin_invalid'],
    [{ origin: 'https://app.example.org/x', pages: 'pages.example.org' }, 'host_origin_invalid'],
    [{ origin: 'https://app.example.org', pages: 'pages' }, 'host_pages_invalid'],
    // A page would share the service's cookies
    [{ origin: 'https://app.example.org', pages: 'example.org' }, 'host_pages_invalid'],
    [{ ...addresses, email: 'owner@example.org' }, 'host_owner_incomplete'],
    [{ ...addresses, email: 'owner@example.org', password: 'short' }, 'host_password_short'],
  ];
  for (const [options, code] of cases) await assert.rejects(initHost(directory, options), { code });
  await assert.rejects(stat(directory), { code: 'ENOENT' }, 'nothing was written');
});

test('a release is installed only when it is exactly what its manifest and engine record name', async (t) => {
  const { work, directory } = await ready(t);
  await assert.rejects(installRelease(directory, 'main'), { code: 'host_release_invalid' });
  const tampered = 'c'.repeat(40);
  const other = 'd'.repeat(40);
  const old = 'e'.repeat(40);
  const swapped = 'f'.repeat(40);
  await assert.rejects(installRelease(directory, tampered, { artifacts: await release(work, tampered, { tamper: true }) }), { code: 'host_release_invalid' });
  await assert.rejects(installRelease(directory, other, { artifacts: await release(work, other, { source: 'a'.repeat(40) }) }), { code: 'host_release_invalid' });
  await assert.rejects(installRelease(directory, old, { artifacts: await release(work, old, { selfHost: false }) }), { code: 'host_release_too_old' });
  const artifacts = await release(work, swapped);
  await writeFile(join(artifacts, 'tendriller-deployment.tgz'), 'another archive');
  await assert.rejects(installRelease(directory, swapped, { artifacts }), { code: 'release_bytes_mismatch' });
  assert.deepEqual((await readdir(join(directory, 'releases'))).filter((name) => /^[a-f0-9]{40}$/u.test(name)), []);
});

test('a new release still serves the runtimes that earlier pages use', async (t) => {
  const { work, directory } = await ready(t);
  const next = '9'.repeat(64);
  for (const [commit, runtime] of [['1'.repeat(40), RUNTIME], ['2'.repeat(40), next]]) {
    await installRelease(directory, commit, { artifacts: await release(work, commit, { runtime }) });
  }
  const runtimes = join(directory, 'releases', '2'.repeat(40), 'server/public/_tendril/runtime');
  assert.deepEqual((await readdir(runtimes)).sort(), [next, RUNTIME]);
  assert.equal(await readFile(join(runtimes, RUNTIME, 'app.js'), 'utf8'), RUNTIME);
});

test('workerd is installed only when it matches the pinned hash', async (t) => {
  const directory = tempDir(t, 'tendril-host-');
  const fetcher = (async () => new Response('not workerd')) as unknown as typeof fetch;
  await assert.rejects(ensureWorkerd(directory, { platform: 'linux-x64', fetcher }), { code: 'host_workerd_checksum' });
  await assert.rejects(ensureWorkerd(directory, { platform: 'sunos-x64', fetcher }), { code: 'host_platform' });
  assert.deepEqual(await readdir(directory), []);
});

test('settings: secrets stay out of host.json, and the host\'s own values cannot be replaced', async (t) => {
  const { work, directory } = await ready(t);
  const commit = 'b'.repeat(40);
  await initHost(directory, { ...addresses, release: commit, artifacts: await release(work, commit) });
  await setHost(directory, 'GITHUB_CLIENT_ID', 'public-id');
  await setHost(directory, 'GITHUB_CLIENT_SECRET', 'hidden', { secret: true });
  assert.ok(!(await readFile(join(directory, 'host.json'), 'utf8')).includes('hidden'));
  await setHost(directory, 'LOCAL_PASSWORD', 'correct horse battery', { secret: true });
  assert.match(JSON.parse(await readFile(join(directory, 'secrets.json'), 'utf8')).LOCAL_PASSWORD_HASH, /^pbkdf2_sha256\$100000\$/u);
  for (const name of ['HOST_ATTESTATION_KEY', 'PUBLIC_BASE', 'lower', '__proto__']) {
    await assert.rejects(setHost(directory, name, 'x'), { code: 'host_setting_invalid' });
  }
  const cleared = await setHost(directory, 'GITHUB_CLIENT_ID', '');
  assert.ok('removed' in cleared);
  assert.equal(cleared.removed, 'GITHUB_CLIENT_ID');
});

test('a backup is a full copy, and only old upgrade copies are ever removed', async (t) => {
  const directory = tempDir(t, 'tendril-host-');
  assert.equal(await backupHost(directory, 'before-000000000000'), null, 'nothing to copy yet');
  await mkdir(join(directory, 'data/d1'), { recursive: true });
  await writeFile(join(directory, 'data/d1/accounts.sqlite'), 'accounts');
  await mkdir(join(directory, 'backups/my own copy'), { recursive: true });
  for (let day = 1; day <= 5; day++) {
    await backupHost(directory, `before-${String(day).repeat(12)}`, { now: new Date(Date.UTC(2026, 0, day)) });
  }
  const kept = (await readdir(join(directory, 'backups'))).sort();
  assert.deepEqual(kept.map((name) => name.replace(/^.*Z-/u, '')), ['before-333333333333', 'before-444444444444', 'before-555555555555', 'my own copy']);
  assert.equal(await readFile(join(directory, 'backups', kept[2], 'd1/accounts.sqlite'), 'utf8'), 'accounts');
});

test('the proxy replaces a client address that a visitor sends', () => {
  const file = caddyfile({ publicBase: 'https://app.example.org', pageDomain: 'pages.example.org', port: 8787 });
  // `header_up NAME value` sets the field, whatever the client sent; `+NAME` would add a second one
  assert.match(file, /^\t\theader_up CF-Connecting-IP \{client_ip\}$/mu);
  assert.match(file, /ask http:\/\/127\.0\.0\.1:8787\/_tendril\/self-host\/certificate/u);
});

test('one process runs a host, and a lock file left by a killed one with this id stops nobody', async (t) => {
  const { work, directory } = await ready(t);
  const commit = 'd'.repeat(40);
  await initHost(directory, { ...addresses, release: commit, artifacts: await release(work, commit), email: 'owner@example.org', password: 'correct horse battery' });
  await writeFile(join(directory, 'host.lock'), String(process.pid));
  const stop = AbortSignal.abort();
  await runHost(directory, { signal: stop, log: () => {} });
  assert.ok(!(await readdir(directory)).includes('host.lock'));
  const holder = new DatabaseSync(join(directory, 'host.lock.sqlite'));
  holder.exec('BEGIN IMMEDIATE');
  await assert.rejects(runHost(directory, { signal: stop, log: () => {} }), { code: 'host_running' });
  holder.close();
});

test('an upgrade copy that was cut short is removed by the next one', async (t) => {
  const directory = tempDir(t, 'tendril-host-');
  await mkdir(join(directory, 'data'), { recursive: true });
  await mkdir(join(directory, 'backups/2026-01-01T00-00-00-000Z-before-aaaaaaaaaaaa.partial'), { recursive: true });
  await backupHost(directory, 'before-bbbbbbbbbbbb', { now: new Date(Date.UTC(2026, 0, 2)) });
  assert.deepEqual(await readdir(join(directory, 'backups')), ['2026-01-02T00-00-00-000Z-before-bbbbbbbbbbbb']);
});

test('an edit that cannot be used leaves a running host on its last good settings, and is reported', { skip: process.platform === 'win32' }, async (t) => {
  const { work, directory } = await ready(t);
  const commit = 'e'.repeat(40);
  // A stand-in for workerd that answers as the service does
  const binary = join(directory, 'workerd', WORKERD.version, 'workerd');
  await writeFile(binary, `#!${process.execPath}
const port = Number(process.argv.find(arg => arg.startsWith('http=')).split(':')[1]);
require('node:http').createServer((_, response) => response.end(JSON.stringify({ build: { sourceCommit: '${commit}' } }))).listen(port, '127.0.0.1');
`);
  await chmod(binary, 0o755);
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await initHost(directory, { ...addresses, port, release: commit, artifacts: await release(work, commit), email: 'owner@example.org', password: 'correct horse battery' });
  const config = await readFile(join(directory, 'host.json'), 'utf8');
  const stop = new AbortController();
  const lines: string[] = [];
  const until = async (found: () => boolean) => { for (let i = 0; i < 150 && !found(); i++) await new Promise((done) => setTimeout(done, 100)); assert.ok(found(), lines.join('\n')); };
  const count = (text: string) => lines.filter((line) => line.includes(text)).length;
  const run = runHost(directory, { signal: stop.signal, log: (line) => { lines.push(line); } });
  try {
    await until(() => count('Ready:') === 1);
    await writeFile(join(directory, 'host.json'), '{ "format": ');
    await until(() => count('keeps its last good settings') === 1);
    const status = await hostStatus(directory);
    assert.deepEqual([status.running, status.ready, status.port], [true, true, port]);
    assert.match(String(status.configError), /host\.json is not valid JSON/u);
    await writeFile(join(directory, 'host.json'), config);
    await until(() => count('can be used again') === 1);
    assert.equal((await hostStatus(directory)).configError, undefined);
    assert.equal(count('Ready:'), 1, 'it never restarted');
  } finally { stop.abort(); await run; }
});
