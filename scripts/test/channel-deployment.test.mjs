import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { releaseChannelFixture } from '../../tools/cli/test/fixtures/release-channel.mjs';
import { releaseEntries, verifyDeployment } from '../release-channel.mjs';

const commit = 'a'.repeat(40);
const manifest = Buffer.from(JSON.stringify({
  format: 'tendriller-core-release', home: { treeRoot: 'cas:sha256-' + 'e'.repeat(64), manifestHash: 'f'.repeat(64) }, source_commit: commit, version: '1.0.0',
  artifacts: ['first-app', 'session', 'sea-linux-x64'].map((role, i) => ({
    role, file: role + '.tgz', sha256: String(i).repeat(64),
    url: `https://github.com/werg/tendriller/releases/download/source-${commit}/${role}.tgz`,
  })),
}));

test('the signed channel binds the exact deployment manifest, kit, pinned Chronolog and CLI together', async () => {
  const log = await releaseChannelFixture();
  const entries = releaseEntries(manifest);
  assert.deepEqual(entries.map(e => e.key).sort(), [
    'shell/chronolog-peer-session/universal', 'shell/tendril-cli/linux-x64',
    'shell/tendriller-host/manifest', 'shell/tendriller-kit/universal', 'template/home',
  ]);
  const publish = (rows, overrides = {}) => log.publish(Object.fromEntries(rows.map(e => [e.key, {
    ...e, security: 'normal', publishedAtMs: Date.now(), revoked: false, seq: 1, ...overrides,
  }])));
  const verify = (bytes = manifest, stream = 'production', pin = log.source) =>
    verifyDeployment(bytes, stream, pin, { fetcher: log.fetch });
  await assert.rejects(verify(manifest, 'production', null), /pin/i);
  await assert.rejects(verify(manifest, 'production', { ...log.source, authPolicy: 'observation' }), /quorum/i);
  await publish(entries.slice(1));
  await assert.rejects(verify(), /missing/i);
  await publish(entries, { revoked: true });
  await assert.rejects(verify(), /revoked/i);
  await publish(entries);
  assert.equal((await verify()).logId, log.source.logId);
  await assert.rejects(verify(Buffer.concat([manifest, Buffer.from('\n')])), /mismatch/i);
  await assert.rejects(verify(manifest, 'staging'));
  log.tamper();
  await assert.rejects(verify());
});

test('reject an ambiguous or incomplete artifact list before signing', () => {
  const raw = JSON.parse(manifest);
  const plan = artifacts => releaseEntries(Buffer.from(JSON.stringify({ ...raw, artifacts })));
  assert.throws(() => plan(raw.artifacts.slice(1)), /missing/i);
  assert.throws(() => plan([...raw.artifacts, raw.artifacts[0]]), /duplicate/i);
  assert.throws(() => plan([{ ...raw.artifacts[0], url: 'https://other.invalid/example' }, ...raw.artifacts.slice(1)]), /url/i);
});

test('Chronolog package review binds all npm archives without a Home or host build', async () => {
  const names = ['peer-session', 'pack', 'protocol', 'crypto', 'records', 'prolly', 'datalog',
    'kernel', 'chronolog-db', 'materializer', 'derivations'];
  const artifacts = names.map(name => ({
    name: name === 'chronolog-db' ? name : '@chronolog/' + name, sha256: 'b'.repeat(64),
  }));
  const bytes = list => Buffer.from(JSON.stringify({ format: 'chronolog-npm-release/v1',
    source_commit: commit, version: '1.0.0', artifacts: list }));
  const entries = releaseEntries(bytes(artifacts));
  assert.equal(entries.length, 11);
  assert.equal(entries[0].key, 'shell/chronolog-peer-session/npm');
  assert.deepEqual(entries[0].urls, ['https://registry.npmjs.org/@chronolog/peer-session/-/peer-session-1.0.0.tgz']);
  assert.throws(() => releaseEntries(bytes(artifacts.slice(1))), /package/i);
  assert.throws(() => releaseEntries(bytes([...artifacts.slice(1), artifacts[1]])), /package/i);
  const log = await releaseChannelFixture();
  await log.publish(Object.fromEntries(entries.map(e => [e.key, { ...e, security: 'normal', publishedAtMs: Date.now(), revoked: false, seq: 1 }])));
  const verify = list => verifyDeployment(bytes(list), 'production', log.source, { fetcher: log.fetch });
  assert.equal((await verify(artifacts)).source, commit);
  await assert.rejects(verify([{ ...artifacts[0], sha256: 'c'.repeat(64) }, ...artifacts.slice(1)]), /mismatch/i);
});

test('three signed server logs advance the identical package and host set through both streams', async () => {
  const { verifyPair, authorizeNpm } = await import('../paired-release.mjs');
  const { osNames, osCatalog, osEntry, verifyOS } = await import('../os-release.mjs');
  const host = await releaseChannelFixture(), packages = await releaseChannelFixture(), os = await releaseChannelFixture();
  const archives = osNames.map((name, i) => ({ name, version: '0.' + i + '.0', integrity: 'sha512-' + 'A'.repeat(86) + '==' }));
  const system = osEntry(osCatalog(archives, '5'.repeat(40)));
  const row = { ...system, security: 'normal', publishedAtMs: Date.now(), revoked: false, seq: 1 };
  await os.publish({ [system.key]: row });
  const osPin = { ...os.source, logUrl: 'https://os.example/_tendril/log' };
  const pins = { os: osPin, host: host.source, packages: { ...packages.source, logUrl: 'https://npm.example/_tendril/log' } };
  const fetcher = (input, init) => (String(input.url ?? input).startsWith('https://os.example/') ? os : String(input.url ?? input).startsWith('https://npm.example/') ? packages : host).fetch(input, init);
  const digest = value => createHash('sha256').update(value).digest('hex');
  const core = JSON.parse(manifest);
  core.os = { archives };
  core.artifacts[1].sha256 = digest('session');
  const bytes = Buffer.from(JSON.stringify({ ...core, composition: { id: 'd'.repeat(64) }, runtime: 'e'.repeat(64), chronolog: { source: 'c'.repeat(40), packSha256: digest('other') } }));
  const npm = { format: 'chronolog-npm-release/v1', source_commit: 'c'.repeat(40), version: '2.0.0',
    artifacts: ['peer-session', 'pack', 'protocol', 'crypto', 'records', 'prolly', 'datalog', 'kernel', 'chronolog-db', 'materializer', 'derivations']
      .map((id, i) => ({ name: id === 'chronolog-db' ? id : '@chronolog/' + id, sha256: digest(i ? 'other' : 'session') })) };
  const publish = (log, data, stream) => log.publish(Object.fromEntries(releaseEntries(data).map(e => [e.key, {
    ...e, security: 'normal', publishedAtMs: Date.now(), revoked: false, seq: 1,
  }])), 'channel/' + stream);
  for (const stream of ['staging', 'production']) {
    await publish(host, bytes, stream);
    await publish(packages, JSON.stringify(npm), stream);
  }
  const { pair } = await verifyPair(bytes, 'staging', pins, { fetcher, npm });
  await assert.rejects(verifyPair(bytes, 'staging', { ...pins, os: pins.host }, { fetcher }), /distinct OS/);
  const updated = archives.map((item, i) => i === 1 ? { ...item, version: '0.1.1' } : item);
  await assert.rejects(verifyOS(updated, osPin, { fetcher }), /OS package set/);
  const next = osEntry(osCatalog(updated, '6'.repeat(40)));
  await os.publish({ [system.key]: row, [next.key]: { ...row, ...next } });
  assert.equal((await verifyOS(updated, osPin, { fetcher })).source, next.commitSha);
  let corrupt = false;
  const registry = (url, init) => String(url).startsWith('https://registry.npmjs.org/') ?
    new Response(corrupt ? 'changed' : url.includes('/peer-session/') ? 'session' : 'other') : fetcher(url, init);
  const promote = expected => verifyPair(bytes, 'production', pins, { fetcher: registry, expected });
  assert.equal((await promote(pair)).pair, pair);
  corrupt = true;
  await assert.rejects(promote(pair), /Registry mismatch/);
  corrupt = false;
  const status = { serviceOrigin: 'https://staging.tendriller.dev', build: { sourceCommit: commit,
    compositionId: 'd'.repeat(64), runtimeId: 'e'.repeat(64) } };
  const server = (url, init) => url === status.serviceOrigin + '/api/readiness' ? Response.json(status) :
    String(url).startsWith('https://github.com/') ? new Response(bytes) : fetcher(url, init);
  assert.equal((await authorizeNpm(npm, pins, { fetcher: server })).pair, pair);
  status.build.compositionId = 'c'.repeat(64);
  await assert.rejects(authorizeNpm(npm, pins, { fetcher: server }), /composition mismatch/);
  await assert.rejects(promote(undefined), /differs from staging/);
  npm.artifacts[4].sha256 = 'f'.repeat(64);
  await assert.rejects(verifyPair(bytes, 'staging', pins, { fetcher, npm }), /evidence differs/);
  await publish(packages, JSON.stringify(npm), 'production');
  await assert.rejects(promote(pair), /differs from staging/);
  npm.artifacts[1].sha256 = 'e'.repeat(64);
  await publish(packages, JSON.stringify(npm), 'production');
  await assert.rejects(promote(pair), /archive pins differ/);
  await os.publish({ [system.key]: { ...row, revoked: true } });
  await assert.rejects(verifyOS(archives, osPin, { fetcher }), /revoked/);
});

test('the paired jobs can finish in either order without retrying corrupt package bytes', async () => {
  const { awaitPublication } = await import('../paired-release.mjs');
  for (const [stream, message] of [['production', 'Package not yet published: pack'],
    ['npm', 'Staging still serves another Chronolog revision']]) {
    let calls = 0;
    const run = () => { if (!calls++) throw Error(message); return 'verified'; };
    assert.equal(await awaitPublication(stream, run, { attempts: 2, pause: async () => {} }), 'verified');
    assert.equal(calls, 2);
  }
  await assert.rejects(awaitPublication('production', () => { throw Error('Registry mismatch for pack'); },
    { attempts: 2, pause: assert.fail }), /Registry mismatch/);
});

test('only qualified main jobs execute delegated releases and the independent check precedes migration', async () => {
  const { readFile } = await import('node:fs/promises');
  const workflow = await readFile(new URL('../../.github/workflows/service.yml', import.meta.url), 'utf8');
  for (const [stream, command] of [['staging', 'stage-tendriller'], ['production', 'promote']]) {
    const job = workflow.split('\n  ' + stream + ':\n')[1].split(/\n  [a-z_-]+:\n/u)[0];
    assert.match(job, /github.ref == 'refs\/heads\/main'/u);
    assert.ok(job.includes('environment: ' + stream));
    const steps = ['node scripts/check-deployment-artifacts.mjs', "steps.current.outputs.current == 'true' && vars.RELEASE_MODE == 'owner-ci'",
      'node scripts/owner-release.mjs ' + command, 'node scripts/paired-release.mjs ' + stream, 'npx wrangler d1 migrations apply'];
    const positions = steps.map(step => job.indexOf(step));
    assert.ok(positions.every((p, i) => p > (i ? positions[i - 1] : -1)), stream + ' job order');
    if (stream === 'staging') assert.doesNotMatch(job, /CHRONOLOG_RELEASE_EXECUTOR/u);
    else {
      assert.match(job, /needs: .*staging_acceptance.*staging_mcp_qualification/u);
      assert.equal(job.match(/needs\.staging\.outputs\.pair/gu)?.length, 2);
    }
  }
});

test('the OS catalog pins every archive, rejects a missing package and preserves package versions', async t => {
  const { buildOSCatalog, osNames, osBytes, osEntry, historicalOSRow } = await import('../os-release.mjs');
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'os-archives-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'package'));
  const pack = async (name, version, note) => {
    await writeFile(join(dir, 'package/package.json'), JSON.stringify({ name, version, note,
      repository: { url: 'git+https://github.com/werg/chronolog-os.git' } }));
    execFileSync('tar', ['czf', name.replace('@chronolog/', 'chronolog-') + '-' + version + '.tgz', 'package'], { cwd: dir });
  };
  for (let i = 0; i < 3; i++) await pack(osNames[i], '0.' + i + '.0');
  assert.throws(() => buildOSCatalog(dir, commit), /complete OS/);
  await pack(osNames[3], '0.3.0');
  const initial = buildOSCatalog(dir, commit);
  assert.deepEqual(initial.archives.map(a => a.version), ['0.0.0', '0.1.0', '0.2.0', '0.3.0']);
  const [entry] = releaseEntries(osBytes(initial));
  assert.equal(entry.sha256, createHash('sha256').update(osBytes(initial)).digest('hex'));
  assert.throws(() => releaseEntries(osBytes(initial) + ' '), /canonical/);
  assert.equal(historicalOSRow(entry.key, entry, 'b'.repeat(40)), true);
  assert.equal(historicalOSRow(entry.key, entry, commit), false);
  await pack(osNames[3], '0.3.0', 'changed');
  assert.notEqual(osEntry(buildOSCatalog(dir, commit)).key, entry.key);
});
