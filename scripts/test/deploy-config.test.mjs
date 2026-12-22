import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { releasePins } from '../release-pins.mjs';
import { deployConfigPath, builtIdentity, writeDeployConfig } from '../deploy-config.mjs';
import { assetRouting } from '../deployment-defaults.mjs';
import { deploymentConfig } from '../provision.mjs';
import { DURABLE_OBJECT_CLASSES } from '../storage-schema.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

test('checked-in Wrangler configs carry no runtime ID; the generated deploy config routes the built one statically', t => {
  for (const name of ['wrangler.jsonc', 'wrangler.public-test.jsonc', 'wrangler.staging.jsonc', 'wrangler.production.jsonc'])
    assert.doesNotMatch(readFileSync(new URL(`../../server/${name}`, import.meta.url), 'utf8'), /_tendril\/runtime\/[a-f0-9]{64}/, name);
  const directory = tempDir(t, 'deploy-config-');
  const source = join(directory, 'wrangler.staging.jsonc');
  writeFileSync(source, `{
    // comments and trailing commas are accepted
    "name": "w", "main": "../dist/engine/worker.mjs",
    "assets": { "directory": "./public", "binding": "ASSETS", "run_worker_first": ["/*"], },
  }`);
  const id = 'a'.repeat(64);
  const identity = { sourceCommit: 'c'.repeat(40), compositionId: 'd'.repeat(64) };
  assert.throws(() => writeDeployConfig(source, { runtimeId: id, expectedRuntimeId: 'b'.repeat(64), identity }), /differs from the expected/);
  assert.throws(() => writeDeployConfig(source, { runtimeId: id, identity, expectedIdentity: { sourceCommit: 'e'.repeat(40) } }), /sourceCommit .* differs from the expected/);
  assert.throws(() => writeDeployConfig(source, { runtimeId: id, identity: { sourceCommit: 'c'.repeat(40), compositionId: null } }), /names its source commit/);
  const { path } = writeDeployConfig(source, { runtimeId: id, expectedRuntimeId: id, identity, expectedIdentity: identity });
  assert.equal(path, join(directory, 'wrangler.staging.deploy.jsonc'));
  const config = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(config.main, '../dist/engine/worker.mjs');
  // The build's identity is a config var of the deployed config, so every deploy of it reports it
  assert.deepEqual(config.vars, { SERVICE_SOURCE_COMMIT: identity.sourceCommit, SERVICE_COMPOSITION_ID: identity.compositionId });
  assert.deepEqual(config.assets, { directory: './public', binding: 'ASSETS', run_worker_first: assetRouting(id) });
  const channel = { logId: '1'.repeat(64), logUrl: 'https://release.example/_tendril/log' };
  const configure = channel => writeDeployConfig(source, { runtimeId: id, identity, channel });
  assert.throws(() => configure({}), /Pin a release log/);
  assert.throws(() => configure({ ...channel, logUrl: 'http://example.test/_tendril/log' }), /RPC URL/);
  configure(channel);
  const deployed = JSON.parse(readFileSync(path, 'utf8')).vars;
  assert.equal(deployed.OFFICIAL_RELEASE_CHANNEL_VIEW, 'channel/staging');
  assert.equal(deployed.OFFICIAL_RELEASE_CHANNEL_LOG_ID, channel.logId);
  assert.equal(deployed.OFFICIAL_RELEASE_CHANNEL_LOG_URL, channel.logUrl);
  assert.throws(() => deployConfigPath(path), /checked-in/);
  assert.throws(() => assetRouting('not-an-id'), /runtime identity/);
});

test('every Worker config binds exactly the live, exported Durable Object classes; every other migrated class is deleted and unexported', async () => {
  const entry = readFileSync(new URL('../../server/src/index.ts', import.meta.url), 'utf8');
  const current = new Set([...entry.matchAll(/^export \{ ([^}]+) \} from/gm)].flatMap(([, names]) =>
    names.split(',').map(name => name.trim().split(/\s+as\s+/).at(-1))));
  assert.doesNotMatch(entry, /RetiredStorage|AdmissionS21|TendrilS21|AgentHubS21/);
  // The Worker exports the permanent classes, and the engine package declares them
  // (the local dev host and branch previews bind the same names)
  assert.deepEqual([...current].sort(), Object.values(DURABLE_OBJECT_CLASSES).sort());
  // Stored pages belong to these names: another name would start every page empty
  assert.deepEqual(DURABLE_OBJECT_CLASSES, { TENDRIL: 'TendrilS23', AGENT_HUB: 'AgentHubS23' });
  const declared = readFileSync(new URL('../../contract/engine.d.mts', import.meta.url), 'utf8');
  assert.deepEqual([...declared.matchAll(/^export declare const (\w+): typeof CloudflareWorkersModule\.DurableObject;/gm)].map(match => match[1]).sort(), [...current].sort());
  const configs = ['wrangler.jsonc', 'wrangler.public-test.jsonc', 'wrangler.staging.jsonc', 'wrangler.production.jsonc']
    .map(file => [file, JSON.parse(readFileSync(new URL(`../../server/${file}`, import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, ''))]);
  configs.push(['scripts/provision.mjs', deploymentConfig({ worker: 'w', service: 'service.tendriller.dev', pages: 'tendriller.site', database: 'd', bucket: 'b' }, 'id', 'account')]);
  for (const [file, config] of configs) {
    const live = new Set(), tags = new Set();
    for (const step of config.migrations) {
      assert.ok(!tags.has(step.tag), `${file} repeats migration tag ${step.tag}`);
      tags.add(step.tag);
      for (const name of step.new_sqlite_classes ?? []) { assert.ok(!live.has(name), `${file} creates ${name} twice`); live.add(name); }
      for (const name of step.deleted_classes ?? []) assert.ok(live.delete(name), `${file} deletes ${name}, which no earlier migration created`);
    }
    for (const binding of config.durable_objects.bindings) {
      assert.ok(live.has(binding.class_name), `${file} binds ${binding.class_name}, which no migration keeps alive`);
      assert.ok(current.has(binding.class_name), `${file} binds ${binding.class_name}, which server/src/index.ts does not export as a current class`);
    }
    assert.deepEqual([...live].sort(), [...current].sort(), `${file} must keep only the current classes`);
    if (file === 'wrangler.staging.jsonc' || file === 'wrangler.production.jsonc') {
      assert.deepEqual(config.migrations.at(-1), {
        tag: 'storage-23-drop-old', deleted_classes: ['TendrilS21', 'AdmissionS21', 'AgentHubS21'],
      });
    }
  }
});

const EXPECTED_STORAGE = {
  staging: ['tendriller-staging-s11', 'FILES=tendriller-staging-s11-files'],
  production: ['tendriller-production-s11', 'FILES=tendriller-production-s11-files'],
};
test('deployed Workers keep their accounts database and file bucket: an upgrade migrates them, never replaces them', () => {
  const read = file => JSON.parse(readFileSync(new URL(`../../server/${file}`, import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  for (const stage of ['staging', 'production']) {
    const config = read(`wrangler.${stage}.jsonc`);
    // A mistyped origin would turn MCP Events off without an error
    assert.equal(new URL(config.vars.MCP_EVENT_CALLBACK_ORIGINS).origin, config.vars.MCP_EVENT_CALLBACK_ORIGINS);
    assert.deepEqual(config.d1_databases.map(({ binding, database_name }) => [binding, database_name]), [['ACCOUNTS', `tendriller-${stage}-s22-accounts`]]);
    assert.deepEqual([config.name, ...config.r2_buckets.map(({ binding, bucket_name }) => `${binding}=${bucket_name}`)], EXPECTED_STORAGE[stage]);
  }
});

test('the creation gate has no Durable Object: revision 23 uses D1', async () => {
  const read = file => JSON.parse(readFileSync(new URL(`../../server/${file}`, import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  const entry = readFileSync(new URL('../../server/src/index.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(entry, /creation-gate/);
  const configs = [read('wrangler.jsonc'), read('wrangler.public-test.jsonc'), read('wrangler.staging.jsonc'), read('wrangler.production.jsonc'),
    deploymentConfig({ worker: 'w', service: 'service.tendriller.dev', pages: 'tendriller.site', database: 'd', bucket: 'b' }, 'id', 'account')];
  for (const config of configs) {
    assert.ok(config.durable_objects.bindings.every(binding => binding.name !== 'ADMISSION' && !binding.class_name.startsWith('Admission')));
    const step = config.migrations.find(m => m.tag === 'storage-23');
    assert.deepEqual(step.new_sqlite_classes, ['TendrilS23', 'AgentHubS23']);
  }
  assert.equal('ADMISSION' in DURABLE_OBJECT_CLASSES, false);
});

test('deployed hosts keep the default page-log windows: no deployment config names the test windows, and none is a loopback origin', () => {
  // server/src/log-anchors.ts `testSettlementWindows` honours TEST_PAGE_SETTLEMENT_JSON only on a loopback origin
  const configs = ['wrangler.public-test.jsonc', 'wrangler.staging.jsonc', 'wrangler.production.jsonc']
    .map(file => [file, readFileSync(new URL(`../../server/${file}`, import.meta.url), 'utf8')]);
  configs.push(['scripts/provision.mjs', JSON.stringify(deploymentConfig({ worker: 'w', service: 'service.tendriller.dev', pages: 'tendriller.site', database: 'd', bucket: 'b' }, 'id', 'account'))]);
  for (const [file, text] of configs) {
    assert.doesNotMatch(text, /TEST_PAGE_SETTLEMENT_JSON/, `${file} names the test hosts' page-log windows`);
    const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));
    const hosts = [config.vars?.PUBLIC_BASE, ...Object.values(config.env ?? {}).map(env => env?.vars?.PUBLIC_BASE)].filter(Boolean).map(base => new URL(base).hostname);
    assert.ok(hosts.length > 0, `${file} names its service origin`);
    for (const host of hosts) assert.doesNotMatch(host, /^(?:localhost|127\.0\.0\.1|[\w.-]+\.localhost)$/u, `${file} serves a loopback origin`);
  }
});

test('a credential renewal must keep the build the host reports: a version without its identity fails the renewal', async () => {
  const { confirmBuildIdentityKept, readBuildIdentity } = await import('../build-identity.mjs');
  const build = { coreRelease: '0.3.0', runtimeId: 'a'.repeat(64), sourceCommit: 'c'.repeat(40), compositionId: 'd'.repeat(64) };
  const host = builds => async url => {
    assert.equal(new URL(url).pathname, '/api/readiness');
    return Response.json({ build: builds.length > 1 ? builds.shift() : builds[0] });
  };
  const before = await readBuildIdentity('https://host.test', { fetch: host([build]) });
  assert.deepEqual(before, { sourceCommit: build.sourceCommit, compositionId: build.compositionId, runtimeId: build.runtimeId });
  const quick = { polls: 3, sleep: async () => {} };
  assert.deepEqual(await confirmBuildIdentityKept('https://host.test', before, { fetch: host([build]), ...quick }), before);
  // The new version goes live on the second read and reports no source commit: the renewal fails
  await assert.rejects(confirmBuildIdentityKept('https://host.test', before, { fetch: host([build, { ...build, sourceCommit: null, compositionId: null }]), ...quick }),
    (/** @type {any} */ error) => error.code === 'BUILD_IDENTITY_CHANGED' && error.after.sourceCommit === null);
  await assert.rejects(readBuildIdentity('https://host.test', { fetch: async () => new Response('', { status: 503 }) }), /answered 503/);
});

test('Team Home public configuration selects the distinct signed host channel', () => {
  const base = 'https://tendriller.dev/team/releases/aaaaaaaaaaaa';
  const pins = { tendriller:'1'.repeat(64), chronolog:'2'.repeat(64), 'chronolog-os':'3'.repeat(64) };
  assert.throws(() => releasePins(undefined), /install-release-channels.mjs/);
  for (const raw of ["null", "{"]) assert.throws(() => releasePins(raw), /Invalid RELEASE_CHANNELS/);
  assert.deepEqual(releasePins(JSON.stringify({base,pins})).sources.host, {logId:pins.tendriller,logUrl:base+'/_tendril/log'});
  assert.throws(() => releasePins(JSON.stringify({base,pins:{...pins,chronolog:pins.tendriller}})),/RELEASE_CHANNELS/);
  assert.throws(() => releasePins(JSON.stringify({base:base.replace('.dev','.example'),pins})),/RELEASE_CHANNELS/);
});

test('builtIdentity refuses a stale dist/manifest.json whose runtime does not match the built runtime', t => {
  const dir = tempDir(t, 'stale-manifest-');
  const distDir = join(dir, 'dist');
  writeFileSync(join(dir, 'package.json'), '{}\n');
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, 'manifest.json'), JSON.stringify({
    source_commit: 'c'.repeat(40),
    runtime: 'a'.repeat(64),
    composition: { id: 'd'.repeat(64) },
  }));
  assert.throws(() => builtIdentity(dir, 'b'.repeat(64)), /Stale dist\/manifest\.json/);
  assert.deepEqual(builtIdentity(dir, 'a'.repeat(64)), {
    sourceCommit: 'c'.repeat(40),
    compositionId: 'd'.repeat(64),
  });
});
