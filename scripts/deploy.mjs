#!/usr/bin/env node
// One-command end-to-end host deployment for staging or production:
//   npm run deploy:staging
//   npm run deploy:prod
//
// Builds core/runtime/engine/tools, seals a fresh dist/manifest.json for HEAD,
// applies remote D1 migrations, publishes immutable runtime assets to R2,
// deploys the Worker, fills shared OS images, and runs live verification.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CORE_RELEASE, CONTRACT_VERSION } from '../contract/index.mjs';
import { prepareRelease } from './release-composition.mjs';
import { sealDeployment } from './deployment-bundle.mjs';
import { writeDeployConfig } from './deploy-config.mjs';
import { releasePins } from './release-pins.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const TARGETS = {
  staging: { config: 'server/wrangler.staging.jsonc', deployConfig: 'server/wrangler.staging.deploy.jsonc', url: 'https://staging.tendriller.dev' },
  production: { config: 'server/wrangler.production.jsonc', deployConfig: 'server/wrangler.production.deploy.jsonc', url: 'https://tendriller.dev' },
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'skip-build': { type: 'boolean', default: false },
    'skip-images': { type: 'boolean', default: false },
    'no-channel': { type: 'boolean', default: false },
    'channel-base': { type: 'string', default: 'https://tendriller.dev/team/releases/zuwevqvmrqzl' },
  },
});

const envName = positionals[0];
if (!envName || !Object.hasOwn(TARGETS, envName)) {
  console.error('Usage: node scripts/deploy.mjs <staging|production> [--skip-build] [--skip-images] [--no-channel]');
  process.exit(1);
}
const target = TARGETS[envName];

function run(cmd, args, env = process.env) {
  execFileSync(cmd, args, { cwd: ROOT, env, stdio: 'inherit' });
}

async function resolveChannel() {
  if (values['no-channel']) return undefined;
  if (process.env.RELEASE_CHANNELS) return releasePins(process.env.RELEASE_CHANNELS).sources.host;
  try {
    const base = values['channel-base'].replace(/\/+$/u, '');
    const res = await fetch(base + '/status', { signal: AbortSignal.timeout(10000), cache: 'no-store' });
    if (!res.ok) return undefined;
    const status = await res.json();
    if (status?.pins) return releasePins(JSON.stringify({ base, pins: status.pins })).sources.host;
  } catch {}
  return undefined;
}

if (!values['skip-build']) {
  run('npm', ['run', 'build:deploy']);
  run(process.execPath, ['scripts/build-tools.mjs']);
}

prepareRelease({ root: ROOT, version: CORE_RELEASE, contract: CONTRACT_VERSION });
const manifest = sealDeployment(ROOT);
console.log(`Sealed ${manifest.source_commit} (runtime ${manifest.runtime}, composition ${manifest.composition.id})`);

run('npx', ['wrangler', 'd1', 'migrations', 'apply', 'ACCOUNTS', '--remote', '--config', target.config]);
run(process.execPath, ['scripts/publish-runtime.mjs', '--config', target.config]);

const channel = await resolveChannel();
const deployed = writeDeployConfig(resolve(ROOT, target.config), {
  runtimeId: manifest.runtime,
  expectedRuntimeId: manifest.runtime,
  identity: { sourceCommit: manifest.source_commit, compositionId: manifest.composition.id },
  channel,
});
console.log(`Wrote ${deployed.path}` + (channel ? ` (channel ${channel.logId.slice(0, 12)})` : ''));

run('npx', [
  'wrangler',
  'deploy',
  '--config',
  target.deployConfig,
  '--no-bundle',
  '--durable-objects-code-update-mode',
  'immediate',
]);

run(process.execPath, [
  'scripts/check-deployment.mjs',
  target.url,
  '--assistant',
  '--source-commit',
  manifest.source_commit,
  '--composition-id',
  manifest.composition.id,
  '--core-release',
  CORE_RELEASE,
  '--runtime-id',
  manifest.runtime,
]);

// After the check: until the new version answers, the old one names its own images as all there are
if (!values['skip-images']) run(process.execPath, ['scripts/fill-shared-images.mjs', target.url]);
