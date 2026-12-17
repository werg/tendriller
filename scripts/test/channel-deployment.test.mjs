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

test('service.yml deploys directly without circular pre-deploy release gating and records on Chronolog after live verification', async () => {
  const { readFile } = await import('node:fs/promises');
  const workflow = await readFile(new URL('../../.github/workflows/service.yml', import.meta.url), 'utf8');
  for (const [stream, command] of [['staging', 'record-host-staging'], ['production', 'record-host-production']]) {
    const job = workflow.split('\n  ' + stream + ':\n')[1].split(/\n  [a-z_-]+:\n/u)[0];
    assert.match(job, /github.ref == 'refs\/heads\/main'/u);
    assert.ok(job.includes('environment: ' + stream));
    assert.match(job, /id-token: write/);
    assert.doesNotMatch(job, /stage-host|approve-host|observe-host/);
    const steps = [
      'node scripts/check-deployment-artifacts.mjs',
      'npx wrangler d1 migrations apply',
      'npx wrangler deploy',
      'node scripts/check-deployment.mjs',
      'node scripts/hosted-release.mjs ' + command,
    ];
    const positions = steps.map(step => job.indexOf(step));
    assert.ok(positions.every((p, i) => p > (i ? positions[i - 1] : -1)), stream + ' job order: deploy & verify precede Chronolog recording');
    if (stream === 'production') {
      assert.match(job, /needs: .*staging_acceptance.*staging_mcp_qualification/u);
    }
  }
});

test('the OS catalog pins every archive, rejects a missing package and preserves package versions', async t => {
  const { buildOSCatalog, osNames, osBytes, osEntry, verifyOS } = await import('../os-release.mjs');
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
  const osLog = await releaseChannelFixture();
  await osLog.publish({ [entry.key]: { ...entry, security: 'normal', publishedAtMs: Date.now(), revoked: false, seq: 1 } });
  assert.equal((await verifyOS(initial.archives, osLog.source, { fetcher: osLog.fetch })).source, commit);
  await pack(osNames[3], '0.3.0', 'changed');
  assert.notEqual(osEntry(buildOSCatalog(dir, commit)).key, entry.key);
});

test('unidirectional release recording advances each product independently, rejects version/byte conflicts, and honors revocation and pause', async () => {
  const { initial, advance } = await import('../../contract/release-plan.mjs');
  const { osNames, osBytes, osCatalog, packages, nameOf } = await import('../../contract/release-manifest.mjs');
  const archives = osNames.map(name => ({ name, version: '1.0.0', integrity: 'sha512-' + 'A'.repeat(86) + '==' }));
  const os = osBytes(osCatalog(archives, 'b'.repeat(40)));
  const npm = JSON.stringify({ format: 'chronolog-npm-release/v1', source_commit: 'c'.repeat(40), version: '1.0.0',
    artifacts: packages.map(id => ({ name: nameOf(id), sha256: '1'.repeat(64) })) });
  const host = JSON.stringify({ ...JSON.parse(manifest), os: { archives }, chronolog: { source: 'c'.repeat(40), packSha256: '1'.repeat(64) } });
  let state = initial();
  function step(action, text, run = '2') {
    const event = { action, text, revision: 1, sha: JSON.parse(text).source_commit, run, attempt: 1, at: 1 };
    const result = advance(state, event);
    state = result.state;
    return result;
  }
  // Each product records independently in any order (no circular cross-repo dependency!)
  const hostStagingId = step('record-host-staging', host).id;
  assert.equal(step('record-host-staging', host).writes.length, 0); // idempotent retry
  assert.throws(() => step('record-host-staging', host + ' '), /Different bytes/);

  const hostProdId = step('record-host-production', host).id;
  assert.equal(hostProdId, hostStagingId);
  assert.equal(state.live, hostProdId);

  const osId = step('record-os', os).id;
  assert.equal(step('record-os', os).writes.length, 0);

  const npmId = step('record-chronolog', npm).id;
  assert.equal(state.registry, npmId);
  assert.throws(() => step('record-chronolog', npm.replace('c'.repeat(40), 'd'.repeat(40)), '3'), /already published/);

  // Newer version succeeds independently
  const npmNext = step('record-chronolog', npm.replace('1.0.0', '1.1.0').replace('c'.repeat(40), 'e'.repeat(40)), '4');
  assert.equal(npmNext.writes[0].stream, 'production');

  // Revocation and pause still enforced
  state.enabled = false;
  assert.throws(() => step('record-host-production', host.replaceAll(commit, 'd'.repeat(40)), '5'), /Inactive/);
  state.enabled = true;
  state.revoked[osId] = true;
  assert.throws(() => step('record-os', os, '6'), /Revoked/);
});

test('owner-approved installation validates every target before creation and resumes without replacing any pin', async () => {
  const { installChannels } = await import('../install-release-channels.mjs');
  const { policy } = await import('../../contract/release-plan.mjs');
  const pins = { chronolog: 'a'.repeat(64), 'chronolog-os': 'b'.repeat(64), tendriller: 'c'.repeat(64) };
  const result = { base: 'https://tendriller.dev/team/releases/aaaaaaaaaaaa', pins };
  const receipt = { action: 'setup-releases', slug: 'example', state: 'completed', result };
  const active = async () => ({ policy, enabled: true, pins });
  const data = new Map();
  let interrupt = true;
  const store = { read: path => data.get(path), create(path, value) {
    if (interrupt && data.size === 2) throw Error('interrupted');
    assert(!data.has(path)); data.set(path, value);
  } };
  const run = () => installChannels(receipt, 'example', store, active);
  await assert.rejects(installChannels({ ...receipt, state: 'pending' }, 'example', store, active), /completed/);
  await assert.rejects(installChannels(receipt, 'another', store, active), /completed/);
  await assert.rejects(installChannels(receipt, 'example', store, async () => ({ policy, enabled: false, pins })), /active team/);
  assert.equal(data.size, 0);
  const production = 'repos/werg/tendriller/environments/production/variables';
  data.set(production, JSON.stringify({ ...result, pins: { ...pins, chronolog: 'd'.repeat(64) } }));
  await assert.rejects(run(), /differs/);
  assert.equal(data.size, 1);
  data.clear();
  await assert.rejects(run(), /interrupted/);
  interrupt = false;
  assert.equal((await run()).created, 2);
  assert.equal((await run()).created, 0);
  assert.equal(data.size, 4);
  assert.deepEqual(JSON.parse(data.get(production)), result);
});
