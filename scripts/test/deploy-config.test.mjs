import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deploymentChannel, releasePins } from '../release-pins.mjs';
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
    "vars": { "PUBLIC_BASE": "https://release.example" },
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
  assert.deepEqual(config.vars, { PUBLIC_BASE: 'https://release.example', SERVICE_SOURCE_COMMIT: identity.sourceCommit, SERVICE_COMPOSITION_ID: identity.compositionId });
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

test('every Worker config binds and keeps exactly the exported Durable Object classes; any other class is deleted', async () => {
  const entry = readFileSync(new URL('../../server/src/index.ts', import.meta.url), 'utf8');
  const current = new Set([...entry.matchAll(/^export \{ ([^}]+) \} from/gm)].flatMap(([, names]) =>
    names.split(',').map(name => name.trim().split(/\s+as\s+/).at(-1))));
  // The Worker exports the permanent classes
  // (the local dev host and branch previews bind the same names)
  assert.deepEqual([...current].sort(), Object.values(DURABLE_OBJECT_CLASSES).sort());
  // Stored pages belong to these names: another name would start every page empty
  assert.deepEqual(DURABLE_OBJECT_CLASSES, { TENDRIL: 'Page', AGENT_HUB: 'AgentRoom' });
  const configs = ['wrangler.jsonc', 'wrangler.public-test.jsonc', 'wrangler.staging.jsonc', 'wrangler.production.jsonc']
    .map(file => [file, JSON.parse(readFileSync(new URL(`../../server/${file}`, import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, ''))]);
  configs.push(['scripts/provision.mjs', deploymentConfig({ worker: 'w', service: 'service.tendriller.dev', pages: 'tendriller.site', database: 'd', bucket: 'b' }, 'id', 'account')]);
  for (const [file, config] of configs) {
    assert.equal(Reflect.get(config, 'migrations'), undefined, `${file}: Cloudflare takes exports or migrations, never both`);
    assert.deepEqual(config.durable_objects.bindings, Object.entries(DURABLE_OBJECT_CLASSES).map(([name, class_name]) => ({ name, class_name })), file);
    const hosted = file === 'wrangler.staging.jsonc' || file === 'wrangler.production.jsonc';
    for (const [name, entry] of Object.entries(config.exports)) {
      if (current.has(name)) assert.deepEqual(entry, { type: 'durable-object', storage: 'sqlite' }, `${file} keeps ${name}`);
      else assert.ok(hosted && entry.state === 'deleted', `${file} names ${name}, which server/src/index.ts does not export`);
    }
    assert.ok([...current].every(name => config.exports[name]), `${file} must keep every current class`);
  }
});

const EXPECTED_STORAGE = {
  staging: ['tendriller-staging-s11', 'FILES=tendriller-staging-files'],
  production: ['tendriller-production-s11', 'FILES=tendriller-production-files'],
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
    (/** @type {import('./helpers/present.mjs').Thrown & { after: { sourceCommit: string | null } }} */ error) => error.code === 'BUILD_IDENTITY_CHANGED' && error.after.sourceCommit === null);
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

test('a deployment by hand names its release logs or says it has none', async () => {
  const base = 'https://tendriller.dev/team/releases/aaaaaaaaaaaa';
  const pins = { tendriller: '1'.repeat(64), chronolog: '2'.repeat(64), 'chronolog-os': '3'.repeat(64) };
  const host = { logId: pins.tendriller, logUrl: base + '/_tendril/log' };
  const never = async () => { throw Error('asked the network'); };
  await assert.rejects(deploymentChannel({}, { env: {}, fetcher: never }), /RELEASE_CHANNELS.*--channel-base.*--no-channel/s);
  assert.equal(await deploymentChannel({ noChannel: true }, { env: {}, fetcher: never }), undefined);
  assert.deepEqual(await deploymentChannel({}, { env: { RELEASE_CHANNELS: JSON.stringify({ base, pins }) }, fetcher: never }), host);
  assert.deepEqual(await deploymentChannel({ channelBase: base + '/' }, { env: {}, fetcher: async url => {
    assert.equal(url, base + '/status'); return Response.json({ pins });
  } }), host);
  for (const [fetcher, reason] of /** @type {[typeof fetch, RegExp][]} */ ([
    [async () => { throw TypeError('no connection'); }, /no connection/],
    [async () => new Response('', { status: 503 }), /answered 503/],
    [async () => new Response('<p>Not JSON</p>'), /JSON/],
    [async () => Response.json({ pins: { tendriller: 'short' } }), /Invalid RELEASE_CHANNELS/],
  ])) await assert.rejects(deploymentChannel({ channelBase: base }, { env: {}, fetcher }), error => error.message.includes(base + '/status') && reason.test(error.message));
});

test('a deployment follows the release logs of its own service', t => {
  const dir = tempDir(t, 'own-release-logs-'), path = join(dir, 'wrangler.staging.jsonc');
  writeFileSync(path, JSON.stringify({ name: 'w', assets: { directory: './public', binding: 'ASSETS' }, vars: { PUBLIC_BASE: 'https://staging.tendriller.dev' } }));
  const deploy = origin => writeDeployConfig(path, { runtimeId: 'a'.repeat(64), identity: { sourceCommit: 'c'.repeat(40), compositionId: 'd'.repeat(64) },
    channel: { logId: '1'.repeat(64), logUrl: `${origin}/team/releases/aaaaaaaaaaaa/_tendril/log` } });
  assert.throws(() => deploy('https://tendriller.dev'), /follows its own release logs/);
  assert.ok(deploy('https://staging.tendriller.dev').path);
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
