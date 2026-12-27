import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { CoreManifest } from '../../contract/release-manifest.ts';
import { releaseChannelFixture } from '../../tools/cli/test/fixtures/release-channel.ts';
import { releaseEntries, verifyDeployment } from '../release-channel.ts';
import { tempDir } from './helpers/temp-dir.ts';

type ReleaseSourcePin = Parameters<typeof verifyDeployment>[2];

const commit = 'a'.repeat(40);
const manifest = Buffer.from(JSON.stringify({
  format: 'tendriller-core-release',
  home: { treeRoot: 'cas:sha256-' + 'e'.repeat(64), manifestHash: 'f'.repeat(64) },
  platform: { treeRoot: 'cas:sha256-' + 'c'.repeat(64), manifestHash: 'd'.repeat(64) },
  source_commit: commit,
  version: '1.0.0',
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
    'shell/tendriller-host/manifest', 'shell/tendriller-kit/universal',
    'shell/tendriller-platform/files', 'template/home',
  ]);
  const publish = (rows: typeof entries, overrides: Record<string, unknown> = {}) => log.publish(Object.fromEntries(rows.map(e => [e.key, {
    ...e, security: 'normal', publishedAtMs: Date.now(), revoked: false, seq: 1, ...overrides,
  }])));
  const verify = (bytes: Buffer = manifest, stream = 'production', pin: ReleaseSourcePin | null = log.source) =>
    verifyDeployment(bytes, stream, pin as ReleaseSourcePin, { fetcher: log.fetch });
  await assert.rejects(verify(manifest, 'production', null), /pin/i);
  // deliberately invalid: a source with a refused policy
  await assert.rejects(verify(manifest, 'production', { ...log.source, authPolicy: 'observation' } as unknown as ReleaseSourcePin), /quorum/i);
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
  const raw = JSON.parse(manifest.toString('utf8')) as CoreManifest;
  const plan = (artifacts: CoreManifest['artifacts']) => releaseEntries(Buffer.from(JSON.stringify({ ...raw, artifacts })));
  assert.throws(() => plan(raw.artifacts.slice(1)), /missing/i);
  assert.throws(() => plan([...raw.artifacts, raw.artifacts[0]]), /duplicate/i);
  assert.throws(() => plan([{ ...raw.artifacts[0], url: 'https://other.invalid/example' }, ...raw.artifacts.slice(1)]), /url/i);
  const { platform: _drop, ...withoutPlatform } = raw;
  assert.throws(() => releaseEntries(Buffer.from(JSON.stringify(withoutPlatform))), /platform/i);
});

test('Chronolog package review binds all npm archives without a Home or host build', async () => {
  const names = ['peer-session', 'pack', 'protocol', 'crypto', 'records', 'prolly', 'datalog',
    'kernel', 'chronolog-db', 'materializer', 'derivations'];
  const artifacts = names.map(name => ({
    name: name === 'chronolog-db' ? name : '@chronolog/' + name, sha256: 'b'.repeat(64),
  }));
  const bytes = (list: typeof artifacts): Buffer => Buffer.from(JSON.stringify({
    format: 'chronolog-npm-release/v1',
    source_commit: commit, version: '1.0.0', artifacts: list,
  }));
  const entries = releaseEntries(bytes(artifacts));
  assert.equal(entries.length, 11);
  assert.equal(entries[0].key, 'shell/chronolog-peer-session/npm');
  assert.deepEqual(entries[0].urls, ['https://registry.npmjs.org/@chronolog/peer-session/-/peer-session-1.0.0.tgz']);
  assert.throws(() => releaseEntries(bytes(artifacts.slice(1))), /package/i);
  assert.throws(() => releaseEntries(bytes([...artifacts.slice(1), artifacts[1]])), /package/i);
  const log = await releaseChannelFixture();
  await log.publish(Object.fromEntries(entries.map(e => [e.key, { ...e, security: 'normal', publishedAtMs: Date.now(), revoked: false, seq: 1 }])));
  const verify = (list: typeof artifacts) => verifyDeployment(bytes(list), 'production', log.source, { fetcher: log.fetch });
  assert.equal((await verify(artifacts)).source, commit);
  await assert.rejects(verify([{ ...artifacts[0], sha256: 'c'.repeat(64) }, ...artifacts.slice(1)]), /mismatch/i);
});

test('the OS catalog pins every archive, rejects a missing package and preserves package versions', async (t: TestContext) => {
  const { buildOSCatalog, osNames, osBytes, osEntry, verifyOS } = await import('../os-release.ts');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { execFileSync } = await import('node:child_process');
  const { join } = await import('node:path');
  const dir = tempDir(t, 'os-archives-');
  await mkdir(join(dir, 'package'));
  const pack = async (name: string, version: string, note?: string): Promise<void> => {
    await writeFile(join(dir, 'package/package.json'), JSON.stringify({
      name, version, note,
      repository: { url: 'git+https://github.com/werg/chronolog-os.git' },
    }));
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
  const { initial, advance } = await import('../../contract/release-plan.ts');
  const { osNames, osBytes, osCatalog } = await import('../../contract/release-manifest.ts');
  const archives = osNames.map(name => ({ name, version: '1.0.0', integrity: 'sha512-' + 'A'.repeat(86) + '==' }));
  const os = osBytes(osCatalog(archives, 'b'.repeat(40)));
  const npm = JSON.stringify({
    format: 'chronolog-npm-release/v1', source_commit: 'c'.repeat(40), version: '1.0.0',
    artifacts: ['@chronolog/peer-session', 'chronolog-db'].map(name => ({ name, sha256: '1'.repeat(64) })),
  });
  const host = JSON.stringify({
    ...(JSON.parse(manifest.toString('utf8')) as CoreManifest),
    os: { archives },
    chronolog: { source: 'c'.repeat(40), packSha256: '1'.repeat(64) },
  });
  let state = initial();
  function step(action: string, text: string, run = '2') {
    const parsed = JSON.parse(text) as { source_commit: string };
    const event = { action, text, revision: 1, sha: parsed.source_commit, run, attempt: 1, at: 1 };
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

  // A version may have a package that none had before; what is no package of Chronolog's, or named twice, is refused
  const withMore = (name: string) => JSON.stringify({ ...JSON.parse(npm), version: '1.0.1', source_commit: 'f'.repeat(40), artifacts: [...JSON.parse(npm).artifacts, { name, sha256: '2'.repeat(64) }] });
  assert.throws(() => step('record-chronolog', withMore('left-pad'), '3'), /Invalid Chronolog package left-pad/);
  assert.throws(() => step('record-chronolog', withMore('chronolog-db'), '3'), /Invalid Chronolog package set/);
  assert.notEqual(step('record-chronolog', withMore('@chronolog/ui'), '3').id, npmId);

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
  const { installChannels } = await import('../install-release-channels.ts');
  const { policy } = await import('../../contract/release-plan.ts');
  const pins = { chronolog: 'a'.repeat(64), 'chronolog-os': 'b'.repeat(64), tendriller: 'c'.repeat(64) };
  const result = { base: 'https://tendriller.dev/team/releases/aaaaaaaaaaaa', pins };
  const receipt = { action: 'setup-releases', slug: 'example', state: 'completed', result };
  const active = async () => ({ policy, enabled: true, pins });
  const data = new Map<string, string>();
  let interrupt = true;
  const store = {
    read: (path: string) => data.get(path),
    create(path: string, value: string) {
      if (interrupt && data.size === 2) throw Error('interrupted');
      assert(!data.has(path));
      data.set(path, value);
    },
  };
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
  assert.equal((await run()).created, 1);
  assert.equal((await run()).created, 0);
  assert.deepEqual([...data.keys()].sort(), ['chronolog-os/environments/release', 'chronolog/environments/release', 'tendriller/environments/production'].map(at => `repos/werg/${at}/variables`));
  assert.deepEqual(JSON.parse(data.get(production) ?? ''), result);
  // Staging's logs concern staging alone
  data.clear();
  const own = { ...result, base: 'https://staging.tendriller.dev/team/releases/bbbbbbbbbbbb' };
  assert.equal((await installChannels({ ...receipt, result: own }, 'example', store, active)).created, 1);
  assert.deepEqual([...data.keys()], ['repos/werg/tendriller/environments/staging/variables']);
  // Unified agent-actions receipt shape (`team.releases` with params.{slug, op})
  data.clear();
  const unified = { action: 'team.releases', params: { slug: 'example', op: 'setup' }, state: 'completed', result };
  assert.equal((await installChannels(unified, 'example', store, active)).created, 3);
  await assert.rejects(installChannels({ ...unified, params: { slug: 'example', op: 'pause' } }, 'example', store, active), /completed/);
});
