#!/usr/bin/env node
// One-command end-to-end host deployment for staging or production:
//   npm run deploy:staging
//   npm run deploy:prod
//
// Builds core/runtime/engine/tools, seals a fresh dist/manifest.json for HEAD,
// applies remote D1 migrations, publishes immutable runtime assets to R2,
// deploys the shell runner and the Worker, fills shared OS images, and runs live verification.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CORE_RELEASE, CONTRACT_VERSION } from '../contract/index.ts';
import { prepareRelease } from './release-composition.ts';
import { sealDeployment } from './deployment-bundle.ts';
import { writeDeployConfig } from './deploy-config.ts';
import { deploymentChannel } from './release-pins.ts';

const ROOT = resolve(import.meta.dirname, '..');
const TARGETS: Record<'staging' | 'production', { config: string; deployConfig: string; url: string }> = {
  staging: { config: 'server/wrangler.staging.jsonc', deployConfig: 'server/wrangler.staging.deploy.jsonc', url: 'https://staging.tendriller.dev' },
  production: { config: 'server/wrangler.production.jsonc', deployConfig: 'server/wrangler.production.deploy.jsonc', url: 'https://tendriller.dev' },
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'skip-build': { type: 'boolean', default: false },
    'skip-images': { type: 'boolean', default: false },
    'no-channel': { type: 'boolean', default: false },
    'channel-base': { type: 'string' },
    relay: { type: 'boolean', default: false },
  },
});

const envName = positionals[0];
if (!envName || !(envName in TARGETS)) {
  console.error('Usage: node scripts/deploy.ts <staging|production> [--skip-build] [--skip-images] [--channel-base <url> | --no-channel] [--relay]');
  process.exit(1);
}
const target = TARGETS[envName as keyof typeof TARGETS];

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env): void {
  execFileSync(cmd, args, { cwd: ROOT, env, stdio: 'inherit' });
}

// Before anything is built or deployed: a deployment without its release logs is asked for, never an accident
const channel = await deploymentChannel({ noChannel: values['no-channel'], channelBase: values['channel-base'] });

if (!values['skip-build']) {
  run('npm', ['run', 'build:deploy']);
  run(process.execPath, ['scripts/build-tools.ts']);
}

prepareRelease({ root: ROOT, version: CORE_RELEASE, contract: CONTRACT_VERSION });
const manifest = sealDeployment(ROOT);
console.log(`Sealed ${manifest.source_commit} (runtime ${manifest.runtime}, composition ${manifest.composition.id})`);

run('npx', ['wrangler', 'd1', 'migrations', 'apply', 'ACCOUNTS', '--remote', '--config', target.config]);
run(process.execPath, ['scripts/publish-runtime.ts', '--config', target.config]);

const deployed = writeDeployConfig(resolve(ROOT, target.config), {
  runtimeId: manifest.runtime,
  expectedRuntimeId: manifest.runtime,
  identity: { sourceCommit: manifest.source_commit, compositionId: manifest.composition.id },
  channel,
});
console.log(`Wrote ${deployed.path}` + (channel ? ` (channel ${channel.logId.slice(0, 12)})` : ''));

// The Worker binds its shell runner by name, so that is there first. A configuration without the binding has none
const { services = [] } = JSON.parse(readFileSync(deployed.path, 'utf8')) as { services?: { binding: string; service: string }[] };
const shell = services.find(({ binding }) => binding === 'SHELL_RUNNER')?.service;
if (shell) run('npx', ['wrangler', 'deploy', '--config', 'server/wrangler.shell.jsonc', '--name', shell]);
run('npx', [
  'wrangler',
  'deploy',
  '--config',
  target.deployConfig,
  '--no-bundle',
  '--durable-objects-code-update-mode',
  'immediate',
]);

// After the service, whose gateway it binds (docs/RELAY.md). Its secrets have to be there: scripts/relay-key.ts
if (values.relay) {
  run('npx', ['wrangler', 'deploy', '--config', `server/wrangler.relay.${envName}.jsonc`]);
  run(process.execPath, ['scripts/check-relay.ts', envName]);
}

run(process.execPath, [
  'scripts/check-deployment.ts',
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
if (!values['skip-images']) run(process.execPath, ['scripts/fill-shared-images.ts', target.url]);
