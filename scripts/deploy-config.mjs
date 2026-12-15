// Write the Wrangler config that is actually deployed: the checked-in config plus
// static routing for the built runtime and the build's public identity (the source
// commit and composition `/api/readiness` reports). Both are build outputs, so they are
// never committed; the generated file (server/*.deploy.jsonc) is gitignored.
//
// The identity is a config var rather than a `wrangler deploy --var`: every deploy of
// the generated config carries it, so no deploy can put a build live that reports none
// (production and staging reported null after deploys from configs without it).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assetRouting, builtRuntimeId } from './deployment-defaults.mjs';

export function deployConfigPath(configPath) {
  const name = basename(configPath);
  if (!/^wrangler\.[a-z0-9-]+\.jsonc$/.test(name) || name.endsWith('.deploy.jsonc'))
    throw Error('Pass a checked-in server/wrangler.<name>.jsonc config');
  return join(dirname(configPath), name.replace(/\.jsonc$/, '.deploy.jsonc'));
}

/** The build's source commit and composition (dist/manifest.json, the release manifest the build writes). */
export function builtIdentity(base = resolve(import.meta.dirname, '..')) {
  const path = join(base, 'dist/manifest.json');
  if (!existsSync(path)) throw Error('No release manifest: run npm run build (or restore the deployment bundle) first');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  return checkIdentity({ sourceCommit: manifest.source_commit, compositionId: manifest.composition?.id });
}

function checkIdentity(identity) {
  if (!/^[a-f0-9]{40}$/.test(identity?.sourceCommit ?? '') || !/^[a-f0-9]{64}$/.test(identity?.compositionId ?? ''))
    throw Error(`A deployment names its source commit (40 hex) and composition (64 hex): ${JSON.stringify(identity)}`);
  return identity;
}

export function writeDeployConfig(configPath, { runtimeId = builtRuntimeId(), expectedRuntimeId, identity = builtIdentity(), expectedIdentity } = {}) {
  configPath = resolve(configPath);
  if (expectedRuntimeId !== undefined && expectedRuntimeId !== runtimeId)
    throw Error(`Built runtime ${runtimeId} differs from the expected ${expectedRuntimeId}`);
  checkIdentity(identity);
  for (const key of ['sourceCommit', 'compositionId'])
    if (expectedIdentity?.[key] !== undefined && expectedIdentity[key] !== identity[key])
      throw Error(`Built ${key} ${identity[key]} differs from the expected ${expectedIdentity[key]}`);
  const { rawConfig } = createRequire(import.meta.url)('wrangler').experimental_readRawConfig({ config: configPath });
  if (!rawConfig.assets) throw Error(`${configPath} has no assets binding`);
  const output = deployConfigPath(configPath);
  // Same directory, so main/assets paths keep resolving relative to server/.
  const vars = { ...rawConfig.vars, SERVICE_SOURCE_COMMIT: identity.sourceCommit, SERVICE_COMPOSITION_ID: identity.compositionId };
  writeFileSync(output, JSON.stringify({ ...rawConfig, vars, assets: { ...rawConfig.assets, run_worker_first: assetRouting(runtimeId) } }, null, 2) + '\n');
  return { path: output, runtimeId, identity };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) throw Error('Usage: node scripts/deploy-config.mjs server/wrangler.<name>.jsonc');
  const expected = process.env.TENDRILLER_EXPECTED_RUNTIME_ID || undefined;
  const expectedIdentity = { sourceCommit: process.env.TENDRILLER_EXPECTED_SOURCE_COMMIT || undefined,
    compositionId: process.env.TENDRILLER_EXPECTED_COMPOSITION_ID || undefined };
  const { path, runtimeId, identity } = writeDeployConfig(process.argv[2], { expectedRuntimeId: expected, expectedIdentity });
  console.log(`Wrote ${path} routing runtime ${runtimeId} statically, for source ${identity.sourceCommit} and composition ${identity.compositionId}`);
}
