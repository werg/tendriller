// A public Worker artifact lets deliberate extensions use only public packages.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, copyFileSync, rmSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { CONTRACT_VERSION, CORE_RELEASE } from '../contract/index.mjs';
import { fileURLToPath } from 'node:url';
import { createBuildCache } from './lib/build-cache.mjs';
import { build } from './lib/esbuild.mjs';
import { deploymentConfig } from './provision.mjs';
import { createWorkerdWasmPlugin } from '@chronolog/peer-session/workerd-plugin';
import { createHash } from 'node:crypto';
import { DURABLE_OBJECT_CLASSES, requiredStorageSchema } from './storage-schema.mjs';
import { assertNoCompiler, noContinuationCompiler } from './lib/no-compiler.mjs';

const root = resolve(import.meta.dirname, '..'), dist = join(root, 'dist'), engine = join(dist, 'engine');
const buildCache = createBuildCache({ root, scripts: [fileURLToPath(import.meta.url), fileURLToPath(import.meta.resolve('@chronolog/peer-session/workerd-plugin')), fileURLToPath(new URL('../tools/cli/lib/no-compiler.mjs', import.meta.url))] });
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const identity = { repository: 'werg/tendriller', source: git('rev-parse', 'HEAD'), sourceTree: git('rev-parse', 'HEAD^{tree}'),
  dirty: git('status', '--porcelain', '--untracked-files=normal').length !== 0 };
const storageSchemaRevision = await requiredStorageSchema();
const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const workersTypes = JSON.parse(readFileSync(join(root, 'node_modules/@cloudflare/workers-types/package.json'), 'utf8')).version;
const source = readFileSync(join(engine, 'worker.mjs'), 'utf8');
if (!source.includes('Tendril')) throw Error('Build the participant host Worker first');
// The engine carries the provenance of the exact Chronolog session package its Worker was compiled from.
const sessionRoot = join(root, 'node_modules/@chronolog/peer-session');
const sessionProofBytes = readFileSync(join(sessionRoot, 'provenance.json'));
const sessionProof = JSON.parse(sessionProofBytes.toString('utf8'));
const allowDirty = process.argv.slice(2).includes('--allow-dirty');
if ((sessionProof.dirty !== false && !(allowDirty && sessionProof.dirty === true)) || sessionProof.format !== 'chronolog-peer-session-package/v3' ||
    sessionProof.profile !== 'chronolog-interpretation-v1' || !/^[0-9a-f]{40}$/.test(sessionProof.source))
  throw Error('The Chronolog session must identify a clean Chronolog source checkpoint');
// A diagnostic dependency must taint the complete artifact graph, even if this
// checkout itself is clean. Normal builds and release qualification stay strict.
if (sessionProof.dirty) identity.dirty = true;
for (const [name, expected] of Object.entries(sessionProof.sha256)) {
  if (sha256(join(sessionRoot, name)) !== expected) throw Error(`Chronolog session digest mismatch for ${name}`);
}
const compiledSession = JSON.parse(readFileSync(join(engine, 'session-inputs.json'), 'utf8'));
if (compiledSession.provenanceSha256 !== createHash('sha256').update(sessionProofBytes).digest('hex') ||
    JSON.stringify(compiledSession.files) !== JSON.stringify(sessionProof.sha256))
  throw Error('The Worker must be built from the exact installed Chronolog session archive');
copyFileSync(join(sessionRoot, 'provenance.json'), join(engine, 'session-provenance.json'));
writeFileSync(join(engine, 'index.d.mts'), readFileSync(join(root, 'contract/engine.d.mts'), 'utf8'));
const migrationDir = join(engine, 'migrations');
rmSync(migrationDir, { recursive: true, force: true });
mkdirSync(migrationDir, { recursive: true });
const migrations = readdirSync(join(root, 'server/migrations')).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
for (const migration of migrations) copyFileSync(join(root, 'server/migrations', migration), join(migrationDir, migration));
// The entry `tendril host` runs on a self-hosted machine: the same Worker, plus the account migrations it applies itself.
// Split here, with Wrangler's own splitter, so that a machine needs neither Wrangler nor a SQL parser.
{
  const { unstable_splitSqlQuery } = await import('wrangler');
  const statements = migrations.map(name => ({ name, statements: unstable_splitSqlQuery(readFileSync(join(migrationDir, name), 'utf8')) }));
  await build({ stdin: { sourcefile: 'self-host-entry.mjs', resolveDir: join(root, 'server/src'), contents: `import worker from './worker.mjs';
import { selfHost } from './self-host';
export { ${Object.values(DURABLE_OBJECT_CLASSES).join(', ')} } from './worker.mjs';
export default selfHost(worker, ${JSON.stringify(statements)});` },
  outfile: join(engine, 'self-host.mjs'), bundle: true, platform: 'neutral', format: 'esm', target: 'es2022', external: ['./worker.mjs'], logLevel: 'warning' });
  // What the Worker needs from its host, as a freshly provisioned Cloudflare Worker gets it. `tendril host` adds the names and
  // places of this machine's own storage, so no release can move them.
  const { compatibility_date, compatibility_flags, assets, durable_objects, migrations: classes, triggers, ratelimits } =
    deploymentConfig({ worker: 'self-host', service: 'localhost', pages: 'localhost', suffix: '', database: 'accounts', bucket: 'files' }, '', '');
  writeFileSync(join(engine, 'self-host.json'), JSON.stringify({ format: 'tendriller-self-host/v1', main: 'self-host.mjs',
    config: { compatibility_date, compatibility_flags, assets: { binding: assets.binding, run_worker_first: assets.run_worker_first }, durable_objects, migrations: classes, triggers, ratelimits } }, null, 2) + '\n');
}
// Independent workerd consumers must create the same host traffic bindings.
const testRateLimits = JSON.parse(readFileSync(join(root, 'server/wrangler.public-test.jsonc'), 'utf8')).ratelimits;
if (!Array.isArray(testRateLimits) || !['PAGE_RATE', 'ACCOUNT_RATE'].every(name => testRateLimits.some(limit => limit.name === name)))
  throw Error('The public host test configuration is missing required traffic bindings');
writeFileSync(join(engine, 'testing-ratelimits.json'), JSON.stringify({ ratelimits: testRateLimits }, null, 2) + '\n');
const fixtureWasmAssets = new Set(JSON.parse(readFileSync(join(engine, 'wasm-assets.json'), 'utf8')));
const fixtureWasmSources = new Map();
await buildCache.build({ entryPoints: [join(root, 'server/test/public-fixture.ts')], outfile: join(engine, 'testing.mjs'), bundle: true,
  platform: 'neutral', mainFields: ['browser', 'module', 'main'], format: 'esm', target: 'es2022', conditions: ['workerd', 'worker', 'browser', 'import', 'default'],
  plugins: [createWorkerdWasmPlugin({ rootDir: root, outDir: engine, onAsset: (name, source) => { fixtureWasmAssets.add(name); fixtureWasmSources.set(name, source); } }), noContinuationCompiler],
  external: ['cloudflare:workers', 'cloudflare:test', 'node:crypto', 'node:net'], logLevel: 'warning' }, {
  // The wasm plugin copies each module beside the fixture and reports it: inputs, outputs and data of the build.
  name: 'engine-testing', pluginKeys: { 'chronolog-workerd-wasm': 'dist/engine', 'no-continuation-compiler': 'v1' },
  inputs: () => [...fixtureWasmSources.values()], outputs: () => [...fixtureWasmSources.keys()].map(name => join(engine, name)),
  data: () => [...fixtureWasmSources.keys()].sort(), replay: names => names.forEach(name => fixtureWasmAssets.add(name)),
});
assertNoCompiler([join(engine, 'testing.mjs')], root);
writeFileSync(join(engine, 'wasm-assets.json'), JSON.stringify([...fixtureWasmAssets].sort(), null, 2) + '\n');
copyFileSync(join(root, 'contract/testing.d.mts'), join(engine, 'testing.d.mts'));
const wasmAssets = JSON.parse(readFileSync(join(engine, 'wasm-assets.json'), 'utf8'));
writeFileSync(join(engine, 'package.json'), JSON.stringify({
  name: '@tendriller/engine', version: CORE_RELEASE, type: 'module',
  description: 'Tendriller page host and filtered Chronolog participant',
  exports: { '.': { types: './index.d.mts', import: './worker.mjs' }, './accounts-schema': './migrations/0001_accounts.sql', './agents-schema': './migrations/0002_agents.sql', './broadcasts-schema': './migrations/0003_broadcasts.sql', './limits-schema': './migrations/0004_account_limits.sql', './billing-schema': './migrations/0005_billing_and_tiers.sql', './oauth-groups-schema': './migrations/0006_oauth_connections_and_groups.sql', './custom-domains-schema': './migrations/0007_custom_domains.sql', './custom-subdomains-schema': './migrations/0008_custom_subdomains.sql',
    './premium-grants-schema': './migrations/0009_premium_grants.sql', './analytics-schema': './migrations/0010_operational_analytics.sql',
    './page-lifecycle-schema': './migrations/0011_page_lifecycle.sql',
    './do-quotas-and-d1-offload-schema': './migrations/0031_do_quotas_and_d1_offload.sql',
    './stateless-notary-log-schema': './migrations/0032_stateless_notary_log.sql',
    './turn-metering-schema': './migrations/0033_turn_metering.sql',
    './relay-authority-mark-schema': './migrations/0034_relay_authority_mark.sql',
    './self-host': './self-host.mjs',
    './testing': { types: './testing.d.mts', import: './testing.mjs' }, './testing-ratelimits': './testing-ratelimits.json', './provenance': './provenance.json',
    './session-provenance': './session-provenance.json' },
  files: ['worker.mjs', 'self-host.mjs', 'self-host.json', ...wasmAssets, 'wasm-assets.json', 'index.d.mts', 'migrations', 'testing.mjs', 'testing.d.mts', 'testing-ratelimits.json', 'provenance.json', 'session-provenance.json', 'session-inputs.json'], peerDependencies: { '@tendriller/core': CORE_RELEASE },
  dependencies: { '@cloudflare/workers-types': workersTypes },
  tendriller: { contract: CONTRACT_VERSION },
}, null, 2) + '\n');
const files = ['worker.mjs', 'self-host.mjs', 'self-host.json', ...wasmAssets, 'wasm-assets.json', 'index.d.mts', 'testing.mjs', 'testing.d.mts', 'testing-ratelimits.json', ...migrations.map(name => `migrations/${name}`),
  'package.json', 'session-provenance.json', 'session-inputs.json'];
writeFileSync(join(engine, 'provenance.json'), JSON.stringify({ ...identity, storageSchemaRevision,
  files: Object.fromEntries(files.map(name => [name, sha256(join(engine, name))])) }, null, 2) + '\n');
const packed = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', dist], { cwd: engine, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))[0];
const target = join(dist, `tendriller-engine-${CORE_RELEASE}.tgz`), original = join(dist, packed.filename);
if (original !== target) { copyFileSync(original, target); rmSync(original); }
const artifacts = [['@tendriller/core', 'sdk'], ['@tendriller/runtime', 'runtime'], ['@tendriller/engine', 'engine'], ['@tendriller/kit', 'kit']].map(([name, kind]) => {
  const file = `tendriller-${kind}-${CORE_RELEASE}.tgz`;
  return { name, version: CORE_RELEASE, file, sha256: sha256(join(dist, file)) };
});
writeFileSync(join(dist, 'provenance.json'), JSON.stringify({ ...identity, artifacts }, null, 2) + '\n');
console.log(`Packaged public engine ${CORE_RELEASE} (${buildCache.summary()})`);
