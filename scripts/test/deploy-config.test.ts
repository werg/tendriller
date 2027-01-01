import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deploymentChannel, releasePins } from '../release-pins.ts';
import { deployConfigPath, builtIdentity, writeDeployConfig } from '../deploy-config.ts';
import { assetRouting } from '../deployment-defaults.ts';
import { deploymentConfig } from '../provision.ts';
import { DURABLE_OBJECT_CLASSES } from '../storage-schema.ts';
import { tempDir } from './helpers/temp-dir.ts';
import type { Thrown } from './helpers/present.ts';

interface WranglerConfigShape {
  name?: string;
  main?: string;
  assets?: { directory: string; binding: string; run_worker_first?: string[] };
  vars?: Record<string, string>;
  d1_databases?: { binding: string; database_name: string }[];
  r2_buckets?: { binding: string; bucket_name: string }[];
  durable_objects: { bindings: { name: string; class_name: string }[] };
  services?: { binding: string; service: string; entrypoint?: string }[];
  exports: Record<string, { type?: string; storage?: string; state?: string }>;
  env?: Record<string, { vars?: Record<string, string> }>;
}

test('the generated deploy config routes the built one statically', (t: TestContext) => {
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
  assert.throws(() => writeDeployConfig(source, { runtimeId: id, identity: { sourceCommit: 'c'.repeat(40), compositionId: null as unknown as string } }), /names its source commit/);
  const { path } = writeDeployConfig(source, { runtimeId: id, expectedRuntimeId: id, identity, expectedIdentity: identity });
  assert.equal(path, join(directory, 'wrangler.staging.deploy.jsonc'));
  const config = JSON.parse(readFileSync(path, 'utf8')) as WranglerConfigShape;
  assert.equal(config.main, '../dist/engine/worker.mjs');
  // The build's identity is a config var of the deployed config, so every deploy of it reports it
  assert.deepEqual(config.vars, { PUBLIC_BASE: 'https://release.example', SERVICE_SOURCE_COMMIT: identity.sourceCommit, SERVICE_COMPOSITION_ID: identity.compositionId });
  assert.deepEqual(config.assets, { directory: './public', binding: 'ASSETS', run_worker_first: assetRouting(id) });
  const channel = { logId: '1'.repeat(64), logUrl: 'https://release.example/_tendril/log' };
  const configure = (ch: Partial<typeof channel>) => writeDeployConfig(source, { runtimeId: id, identity, channel: ch as typeof channel });
  assert.throws(() => configure({}), /Pin a release log/);
  assert.throws(() => configure({ ...channel, logUrl: 'http://example.test/_tendril/log' }), /RPC URL/);
  configure(channel);
  const deployed = (JSON.parse(readFileSync(path, 'utf8')) as WranglerConfigShape).vars ?? {};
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
  assert.deepEqual(DURABLE_OBJECT_CLASSES, { TENDRIL: 'Page', AGENT_HUB: 'AgentRoom', CLOUD_AGENT: 'CloudAgent' });
  const configs: [string, WranglerConfigShape][] = ['wrangler.jsonc', 'wrangler.public-test.jsonc', 'wrangler.staging.jsonc', 'wrangler.production.jsonc']
    .map(file => [file, JSON.parse(readFileSync(new URL(`../../server/${file}`, import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '')) as WranglerConfigShape]);
  configs.push([
    'scripts/provision.ts',
    deploymentConfig({ worker: 'w', service: 'service.tendriller.dev', pages: 'tendriller.site', suffix: '', zone: 'tendriller.site', database: 'd', bucket: 'b' }, 'id', 'account') as unknown as WranglerConfigShape,
  ]);
  for (const [file, config] of configs) {
    assert.equal(Reflect.get(config, 'migrations'), undefined, `${file}: Cloudflare takes exports or migrations, never both`);
    assert.deepEqual(config.durable_objects.bindings, Object.entries(DURABLE_OBJECT_CLASSES).map(([name, class_name]) => ({ name, class_name })), file);
    const hosted = file === 'wrangler.staging.jsonc' || file === 'wrangler.production.jsonc';
    for (const [name, entryObj] of Object.entries(config.exports)) {
      if (current.has(name)) assert.deepEqual(entryObj, { type: 'durable-object', storage: 'sqlite' }, `${file} keeps ${name}`);
      else assert.ok(hosted && entryObj.state === 'deleted', `${file} names ${name}, which server/src/index.ts does not export`);
    }
    assert.ok([...current].every(name => name !== undefined && config.exports[name]), `${file} must keep every current class`);
  }
});

const EXPECTED_STORAGE: Record<'staging' | 'production', string[]> = {
  staging: ['tendriller-staging-s11', 'FILES=tendriller-staging-files'],
  production: ['tendriller-production-s11', 'FILES=tendriller-production-files'],
};

test('deployed Workers keep their accounts database and file bucket: an upgrade migrates them, never replaces them', () => {
  const read = (file: string) =>
    JSON.parse(readFileSync(new URL(`../../server/${file}`, import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '')) as WranglerConfigShape;
  for (const stage of ['staging', 'production'] as const) {
    const config = read(`wrangler.${stage}.jsonc`);
    const origin = config.vars?.MCP_EVENT_CALLBACK_ORIGINS ?? '';
    // A mistyped origin would turn MCP Events off without an error
    assert.equal(new URL(origin).origin, origin);
    assert.deepEqual((config.d1_databases ?? []).map(({ binding, database_name }) => [binding, database_name]), [['ACCOUNTS', `tendriller-${stage}-s22-accounts`]]);
    assert.deepEqual([config.name, ...(config.r2_buckets ?? []).map(({ binding, bucket_name }) => `${binding}=${bucket_name}`)], EXPECTED_STORAGE[stage]);
  }
});

test('deployed hosts keep the default page-log windows: no deployment config names the test windows, and none is a loopback origin', () => {
  // server/src/log-anchors.ts `testSettlementWindows` honours TEST_PAGE_SETTLEMENT_JSON only on a loopback origin
  const configs: [string, string][] = ['wrangler.public-test.jsonc', 'wrangler.staging.jsonc', 'wrangler.production.jsonc']
    .map(file => [file, readFileSync(new URL(`../../server/${file}`, import.meta.url), 'utf8')]);
  configs.push(['scripts/provision.ts', JSON.stringify(deploymentConfig({ worker: 'w', service: 'service.tendriller.dev', pages: 'tendriller.site', suffix: '', zone: 'tendriller.site', database: 'd', bucket: 'b' }, 'id', 'account'))]);
  for (const [file, text] of configs) {
    assert.doesNotMatch(text, /TEST_PAGE_SETTLEMENT_JSON/, `${file} names the test hosts' page-log windows`);
    const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, '')) as WranglerConfigShape;
    const hosts = [config.vars?.PUBLIC_BASE, ...Object.values(config.env ?? {}).map(env => env?.vars?.PUBLIC_BASE)]
      .filter((base): base is string => Boolean(base))
      .map(base => new URL(base).hostname);
    assert.ok(hosts.length > 0, `${file} names its service origin`);
    for (const host of hosts) assert.doesNotMatch(host, /^(?:localhost|127\.0\.0\.1|[\w.-]+\.localhost)$/u, `${file} serves a loopback origin`);
  }
});

test('a credential renewal must keep the build the host reports: a version without its identity fails the renewal', async () => {
  const { confirmBuildIdentityKept, readBuildIdentity } = await import('../build-identity.ts');
  const build = { coreRelease: '0.3.0', runtimeId: 'a'.repeat(64), sourceCommit: 'c'.repeat(40), compositionId: 'd'.repeat(64) };
  const host = (builds: Record<string, unknown>[]): typeof fetch => (async (url: string | URL | Request) => {
    assert.equal(new URL(String(url)).pathname, '/api/readiness');
    return Response.json({ build: builds.length > 1 ? builds.shift() : builds[0] });
  }) as typeof fetch;
  const before = await readBuildIdentity('https://host.test', { fetch: host([build]) });
  assert.deepEqual(before, { sourceCommit: build.sourceCommit, compositionId: build.compositionId, runtimeId: build.runtimeId });
  const quick = { polls: 3, sleep: async () => {} };
  assert.deepEqual(await confirmBuildIdentityKept('https://host.test', before, { fetch: host([build]), ...quick }), before);
  // The new version goes live on the second read and reports no source commit: the renewal fails
  await assert.rejects(
    confirmBuildIdentityKept('https://host.test', before, { fetch: host([build, { ...build, sourceCommit: null, compositionId: null }]), ...quick }),
    (error: Thrown & { after?: { sourceCommit: string | null } }) => error.code === 'BUILD_IDENTITY_CHANGED' && error.after?.sourceCommit === null,
  );
  await assert.rejects(readBuildIdentity('https://host.test', { fetch: (async () => new Response('', { status: 503 })) as typeof fetch }), /answered 503/);
});

test('Team Home public configuration selects the distinct signed host channel', () => {
  const base = 'https://tendriller.dev/team/releases/aaaaaaaaaaaa';
  const pins = { tendriller: '1'.repeat(64), chronolog: '2'.repeat(64), 'chronolog-os': '3'.repeat(64) };
  assert.throws(() => releasePins(undefined), /install-release-channels\.ts/);
  for (const raw of ['null', '{']) assert.throws(() => releasePins(raw), /Invalid RELEASE_CHANNELS/);
  assert.deepEqual(releasePins(JSON.stringify({ base, pins })).sources.host, { logId: pins.tendriller, logUrl: base + '/_tendril/log' });
  assert.throws(() => releasePins(JSON.stringify({ base, pins: { ...pins, chronolog: pins.tendriller } })), /RELEASE_CHANNELS/);
  assert.throws(() => releasePins(JSON.stringify({ base: base.replace('.dev', '.example'), pins })), /RELEASE_CHANNELS/);
});

test('a deployment by hand names its release logs or says it has none', async () => {
  const base = 'https://tendriller.dev/team/releases/aaaaaaaaaaaa';
  const pins = { tendriller: '1'.repeat(64), chronolog: '2'.repeat(64), 'chronolog-os': '3'.repeat(64) };
  const host = { logId: pins.tendriller, logUrl: base + '/_tendril/log' };
  const never = (async () => { throw Error('asked the network'); }) as typeof fetch;
  await assert.rejects(deploymentChannel({}, { env: {}, fetcher: never }), /RELEASE_CHANNELS.*--channel-base.*--no-channel/s);
  assert.equal(await deploymentChannel({ noChannel: true }, { env: {}, fetcher: never }), undefined);
  assert.deepEqual(await deploymentChannel({}, { env: { RELEASE_CHANNELS: JSON.stringify({ base, pins }) }, fetcher: never }), host);
  assert.deepEqual(await deploymentChannel({ channelBase: base + '/' }, {
    env: {},
    fetcher: (async (url: string | URL | Request) => {
      assert.equal(String(url), base + '/status');
      return Response.json({ pins });
    }) as typeof fetch,
  }), host);
  const badFetchers: [typeof fetch, RegExp][] = [
    [async () => { throw TypeError('no connection'); }, /no connection/],
    [async () => new Response('', { status: 503 }), /answered 503/],
    [async () => new Response('<p>Not JSON</p>'), /JSON/],
    [async () => Response.json({ pins: { tendriller: 'short' } }), /Invalid RELEASE_CHANNELS/],
  ];
  for (const [fetcher, reason] of badFetchers) {
    await assert.rejects(
      deploymentChannel({ channelBase: base }, { env: {}, fetcher }),
      error => error instanceof Error && error.message.includes(base + '/status') && reason.test(error.message),
    );
  }
});

test('a deployment follows the release logs of its own service', (t: TestContext) => {
  const dir = tempDir(t, 'own-release-logs-'), path = join(dir, 'wrangler.staging.jsonc');
  writeFileSync(path, JSON.stringify({ name: 'w', assets: { directory: './public', binding: 'ASSETS' }, vars: { PUBLIC_BASE: 'https://staging.tendriller.dev' } }));
  const deploy = (origin: string) => writeDeployConfig(path, {
    runtimeId: 'a'.repeat(64),
    identity: { sourceCommit: 'c'.repeat(40), compositionId: 'd'.repeat(64) },
    channel: { logId: '1'.repeat(64), logUrl: `${origin}/team/releases/aaaaaaaaaaaa/_tendril/log` },
  });
  assert.throws(() => deploy('https://tendriller.dev'), /follows its own release logs/);
  assert.ok(deploy('https://staging.tendriller.dev').path);
});

test('builtIdentity refuses a stale dist/manifest.json whose runtime does not match the built runtime', (t: TestContext) => {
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

test('each deployed Worker binds a shell runner of its own, which is deployed before it', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/service.yml', import.meta.url), 'utf8'), deploy = readFileSync(new URL('../deploy.ts', import.meta.url), 'utf8');
  for (const stage of ['staging', 'production'] as const) {
    const config = JSON.parse(readFileSync(new URL(`../../server/wrangler.${stage}.jsonc`, import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '')) as WranglerConfigShape;
    const service = `${config.name}-shell`;
    assert.deepEqual(config.services, [{ binding: 'SHELL_RUNNER', service, entrypoint: 'ShellRunner' }]);
    const runner = workflow.indexOf(`wrangler deploy --config server/wrangler.shell.jsonc --name ${service}\n`), worker = workflow.indexOf(`wrangler deploy --config server/wrangler.${stage}.deploy.jsonc`);
    assert.ok(runner > 0 && runner < worker, `${stage}: the workflow deploys the shell runner first`);
  }
  // scripts/deploy.ts takes its name from the configuration that it deploys
  const named = deploy.indexOf("binding === 'SHELL_RUNNER'"), runner = deploy.indexOf("'server/wrangler.shell.jsonc', '--name', shell]"), worker = deploy.indexOf('  target.deployConfig,\n');
  assert.ok(named > 0 && named < runner && runner < worker, 'scripts/deploy.ts deploys the shell runner first');
});

test('each relay binds its own service, keeps no logs, and is deployed after the service whose gateway it names', async () => {
  const { RELAY_GATEWAY_PATH } = await import('../../contract/relay-deployments.ts');
  const workflow = readFileSync(new URL('../../.github/workflows/service.yml', import.meta.url), 'utf8');
  const read = <T>(file: string) => JSON.parse(readFileSync(new URL(`../../server/${file}`, import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '')) as T;
  for (const stage of ['staging', 'production'] as const) {
    const service = read<WranglerConfigShape>(`wrangler.${stage}.jsonc`);
    const relay = read<Record<string, unknown> & { vars: Record<string, string> }>(`wrangler.relay.${stage}.jsonc`);
    assert.equal(relay.name, `${service.name}-relay`);
    assert.deepEqual(relay.services, [{ binding: 'SERVICE', service: service.name }]);
    assert.equal(relay.vars.SERVICE_GATEWAY, service.vars?.PUBLIC_BASE + RELAY_GATEWAY_PATH);
    // Each of the platform's logs would hold an address
    assert.deepEqual(relay.observability, { enabled: false, logs: { enabled: false }, traces: { enabled: false } });
    for (const store of ['d1_databases', 'r2_buckets', 'kv_namespaces', 'durable_objects', 'tail_consumers', 'logpush', 'analytics_engine_datasets']) assert.equal(relay[store], undefined, store);
    const worker = workflow.indexOf(`wrangler deploy --config server/wrangler.${stage}.deploy.jsonc`), after = workflow.indexOf(`wrangler deploy --config server/wrangler.relay.${stage}.jsonc && node scripts/check-relay.ts ${stage}`);
    assert.ok(worker > 0 && worker < after, `${stage}: the workflow deploys the service first`);
  }
});
