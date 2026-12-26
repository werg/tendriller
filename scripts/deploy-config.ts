// Write the Wrangler config that is actually deployed: the checked-in config plus
// static routing for the built runtime and the build's public identity (the source
// commit and composition `/api/readiness` reports). Both are build outputs, so they are
// never committed; the generated file (server/*.deploy.jsonc) is gitignored.
//
// The identity is a config var rather than a `wrangler deploy --var`: every deploy of
// the generated config carries it, so no deploy can put a build live that reports none.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { releasePins, type ReleaseChannelSource } from './release-pins.ts';
import { assetRouting, builtRuntimeId } from './deployment-defaults.ts';
import type { BuildIdentity } from './build-identity.ts';

export type DeployIdentity = Pick<BuildIdentity, 'sourceCommit' | 'compositionId'>;

export function deployConfigPath(configPath: string): string {
  const name = basename(configPath);
  if (!/^wrangler\.[a-z0-9-]+\.jsonc$/.test(name) || name.endsWith('.deploy.jsonc')) {
    throw Error('Pass a checked-in server/wrangler.<name>.jsonc config');
  }
  return join(dirname(configPath), name.replace(/\.jsonc$/, '.deploy.jsonc'));
}

/** The build's source commit and composition (dist/manifest.json, verified against the current runtime). */
export function builtIdentity(base: string = resolve(import.meta.dirname, '..'), expectedRuntimeId: string = builtRuntimeId(base)): { sourceCommit: string; compositionId: string } {
  const path = join(base, 'dist/manifest.json');
  if (!existsSync(path)) throw Error('No release manifest: run npm run build:deploy (or npm run deploy:prod) first');
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as { runtime?: string; source_commit?: string; composition?: { id?: string } };
  if (expectedRuntimeId && manifest.runtime && manifest.runtime !== expectedRuntimeId) {
    throw Error(
      `Stale dist/manifest.json: manifest runtime ${manifest.runtime} differs from built runtime ${expectedRuntimeId}. Re-seal dist/manifest.json before deploying.`,
    );
  }
  return checkIdentity({ sourceCommit: manifest.source_commit, compositionId: manifest.composition?.id });
}

function checkIdentity(identity: Partial<DeployIdentity> | undefined): { sourceCommit: string; compositionId: string } {
  if (!/^[a-f0-9]{40}$/.test(identity?.sourceCommit ?? '') || !/^[a-f0-9]{64}$/.test(identity?.compositionId ?? '')) {
    throw Error(`A deployment names its source commit (40 hex) and composition (64 hex): ${JSON.stringify(identity)}`);
  }
  return { sourceCommit: identity!.sourceCommit as string, compositionId: identity!.compositionId as string };
}

export interface WriteDeployConfigOptions {
  runtimeId?: string;
  expectedRuntimeId?: string;
  identity?: { sourceCommit: string; compositionId: string };
  expectedIdentity?: Partial<{ sourceCommit: string; compositionId: string }>;
  channel?: ReleaseChannelSource;
}

export function writeDeployConfig(
  configPath: string,
  { runtimeId = builtRuntimeId(), expectedRuntimeId, identity = builtIdentity(undefined, runtimeId), expectedIdentity, channel }: WriteDeployConfigOptions = {},
): { path: string; runtimeId: string; identity: { sourceCommit: string; compositionId: string } } {
  configPath = resolve(configPath);
  if (expectedRuntimeId !== undefined && expectedRuntimeId !== runtimeId) {
    throw Error(`Built runtime ${runtimeId} differs from the expected ${expectedRuntimeId}`);
  }
  checkIdentity(identity);
  for (const key of ['sourceCommit', 'compositionId'] as const) {
    if (expectedIdentity?.[key] !== undefined && expectedIdentity[key] !== identity[key]) {
      throw Error(`Built ${key} ${identity[key]} differs from the expected ${expectedIdentity[key]}`);
    }
  }
  const wrangler = createRequire(import.meta.url)('wrangler') as {
    experimental_readRawConfig(opts: { config: string }): { rawConfig: { assets?: Record<string, unknown>; vars?: Record<string, string> } };
  };
  const { rawConfig } = wrangler.experimental_readRawConfig({ config: configPath });
  if (!rawConfig.assets) throw Error(`${configPath} has no assets binding`);
  const output = deployConfigPath(configPath);
  // Same directory, so main/assets paths keep resolving relative to server/.
  const vars: Record<string, string> = { ...rawConfig.vars, SERVICE_SOURCE_COMMIT: identity.sourceCommit, SERVICE_COMPOSITION_ID: identity.compositionId };
  if (channel) {
    const { logId, logUrl } = channel;
    const target = /^wrangler\.(staging|production)\.jsonc$/u.exec(basename(configPath))?.[1];
    if (!target || !/^[a-f0-9]{64}$/u.test(logId) || !logUrl) throw Error('Pin a release log for this deployment');
    const rpc = new URL(logUrl);
    if (
      rpc.protocol !== 'https:' ||
      rpc.username ||
      rpc.password ||
      rpc.search ||
      rpc.hash ||
      !rpc.pathname.endsWith('/_tendril/log')
    ) {
      throw Error('Invalid release channel RPC URL');
    }
    if (!vars.PUBLIC_BASE || rpc.origin !== new URL(vars.PUBLIC_BASE).origin) throw Error(`${vars.PUBLIC_BASE} follows its own release logs, not ${logUrl}`);
    Object.assign(vars, {
      OFFICIAL_RELEASE_CHANNEL_LOG_ID: logId,
      OFFICIAL_RELEASE_CHANNEL_LOG_URL: logUrl,
      OFFICIAL_RELEASE_CHANNEL_VIEW: 'channel/' + target,
    });
  }
  writeFileSync(
    output,
    JSON.stringify({ ...rawConfig, vars, assets: { ...rawConfig.assets, run_worker_first: assetRouting(runtimeId) } }, null, 2) + '\n',
  );
  return { path: output, runtimeId, identity };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const configPath = process.argv[2];
  if (process.argv.length !== 3 || !configPath) throw Error('Usage: node scripts/deploy-config.ts server/wrangler.<name>.jsonc');
  const expected = process.env.TENDRILLER_EXPECTED_RUNTIME_ID || undefined;
  const expectedIdentity = {
    sourceCommit: process.env.TENDRILLER_EXPECTED_SOURCE_COMMIT || undefined,
    compositionId: process.env.TENDRILLER_EXPECTED_COMPOSITION_ID || undefined,
  };
  const isHosted = /^wrangler\.(staging|production)\.jsonc$/u.test(basename(configPath));
  const channel = isHosted && process.env.RELEASE_CHANNELS ? releasePins(process.env.RELEASE_CHANNELS).sources.host : undefined;
  const { path, runtimeId, identity } = writeDeployConfig(configPath, { expectedRuntimeId: expected, expectedIdentity, channel });
  console.log(
    `Wrote ${path} routing runtime ${runtimeId} statically, for source ${identity.sourceCommit} and composition ${identity.compositionId}` +
      (channel ? ` (channel ${channel.logId.slice(0, 12)})` : ' (no RELEASE_CHANNELS pin)'),
  );
}
