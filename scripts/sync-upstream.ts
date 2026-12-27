#!/usr/bin/env node
// Pin published @chronolog/* packages:
// - npm packages (`@chronolog/peer-session`, `@chronolog/pack`, `@chronolog/wasm-os`,
//   `@chronolog/wasm-os-tools`, `@chronolog/wasm-os-apps`) are pinned as exact versions
//   directly in `package.json` and locked via `package-lock.json` (release or canary).
// - Non-npm binary packs (`@chronolog/wasm-os-nixpkgs`, GitHub Release asset) stay in
//   `test/artifacts/external.json`, downloaded and SHA-256 verified by `scripts/fetch-artifacts.ts`.
//
// Usage:
//   npm run sync:upstream -- --chronolog 0.4.1 --os 0.14.0 --tools 0.10.0 --apps 0.7.0
//   npm run sync:upstream -- --os-release os-set-<digest> [--chronolog 0.4.1]
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fetchArtifacts, type ExternalArtifactEntry } from './fetch-artifacts.ts';

const ROOT = resolve(import.meta.dirname, '..');
const MANIFEST = join(ROOT, 'test/artifacts/external.json');
const ARTIFACTS = join(ROOT, 'test/artifacts');
const PKG_PATH = join(ROOT, 'package.json');
const LOCK_PATH = join(ROOT, 'package-lock.json');

const NPM_PACKAGES = new Set([
  '@chronolog/peer-session',
  '@chronolog/pack',
  '@chronolog/browser',
  '@chronolog/wasm-os',
  '@chronolog/wasm-os-tools',
  '@chronolog/wasm-os-apps',
]);

const { values } = parseArgs({
  options: {
    chronolog: { type: 'string' },
    browser: { type: 'string' },
    os: { type: 'string' },
    tools: { type: 'string' },
    apps: { type: 'string' },
    'os-release': { type: 'string' },
    'wait-seconds': { type: 'string', default: '180' },
    'no-install': { type: 'boolean', default: false },
  },
});

const waitSeconds = Math.max(0, Number(values['wait-seconds']) || 180);

async function fetchWithRetry(url: string, { timeoutMs = 60_000, retry404Ms = waitSeconds * 1000 }: { timeoutMs?: number; retry404Ms?: number } = {}): Promise<Response> {
  const deadline = Date.now() + retry404Ms;
  let attempt = 0;
  for (;;) {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) return res;
    if (res.status !== 404 || Date.now() >= deadline) {
      throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
    }
    const delayMs = Math.min(15_000, 2_000 * 2 ** Math.min(attempt++, 3));
    console.log(`Waiting for CDN propagation on ${url} (HTTP 404, retry in ${Math.round(delayMs / 1000)}s)...`);
    await new Promise(r => setTimeout(r, delayMs));
  }
}

function pruneStaleCommitted(prefix: string): void {
  if (!existsSync(ARTIFACTS)) return;
  for (const existing of readdirSync(ARTIFACTS)) {
    if (existing.endsWith('.tgz') && existing.startsWith(prefix)) {
      if (prefix === 'chronolog-wasm-os-' && !/^chronolog-wasm-os-\d/u.test(existing)) continue;
      rmSync(join(ARTIFACTS, existing), { force: true });
    }
  }
}

const npmPins = new Map<string, string>();
if (values.chronolog) {
  npmPins.set('@chronolog/peer-session', values.chronolog);
  npmPins.set('@chronolog/pack', values.chronolog);
}
if (values.browser) npmPins.set('@chronolog/browser', values.browser);
if (values.os) npmPins.set('@chronolog/wasm-os', values.os);
if (values.tools) npmPins.set('@chronolog/wasm-os-tools', values.tools);
if (values.apps) npmPins.set('@chronolog/wasm-os-apps', values.apps);

if (npmPins.size === 0 && !values['os-release']) {
  console.error('Usage: node scripts/sync-upstream.ts [--chronolog <ver>] [--browser <ver>] [--os <ver>] [--tools <ver>] [--apps <ver>] [--os-release <tag>] [--wait-seconds 180] [--no-install]');
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as ExternalArtifactEntry[];
const byName = new Map<string, ExternalArtifactEntry>(manifest.map(entry => [entry.name, entry]));
const pkg = JSON.parse(readFileSync(PKG_PATH, 'utf8')) as { devDependencies?: Record<string, string> };
pkg.devDependencies ??= {};

// Optional atomic sync of a signed GitHub `os-set-*` release tag:
// - pins wasm-os, wasm-os-tools, and wasm-os-apps directly to their exact npm versions
// - pins non-npm `@chronolog/wasm-os-nixpkgs` in test/artifacts/external.json (SHA-256 verified).
if (values['os-release']) {
  const tag = values['os-release'];
  const relRes = await fetch(`https://api.github.com/repos/werg/chronolog-os/releases/tags/${encodeURIComponent(tag)}`, {
    headers: { Accept: 'application/vnd.github+json', ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
    signal: AbortSignal.timeout(30_000),
  });
  if (!relRes.ok) throw new Error(`Failed to fetch GitHub release ${tag}: HTTP ${relRes.status}`);
  const rel = (await relRes.json()) as { assets?: Array<{ name: string; browser_download_url: string; digest?: string }> };
  const assetMap: Array<[string, RegExp, string]> = [
    ['@chronolog/wasm-os', /^chronolog-wasm-os-(\d+\.\d+\.\d+(?:-[^/]+)?)\.tgz$/u, 'chronolog-wasm-os-'],
    ['@chronolog/wasm-os-tools', /^chronolog-wasm-os-tools-(\d+\.\d+\.\d+(?:-[^/]+)?)\.tgz$/u, 'chronolog-wasm-os-tools-'],
    ['@chronolog/wasm-os-apps', /^chronolog-wasm-os-apps-(\d+\.\d+\.\d+(?:-[^/]+)?)\.tgz$/u, 'chronolog-wasm-os-apps-'],
    ['@chronolog/wasm-os-nixpkgs', /^chronolog-wasm-os-nixpkgs-(\d+\.\d+\.\d+(?:-[^/]+)?)\.tgz$/u, 'chronolog-wasm-os-nixpkgs-'],
  ];
  for (const [name, pattern, prefix] of assetMap) {
    const asset = (rel.assets ?? []).find(a => pattern.test(a.name));
    if (!asset) throw new Error(`Release ${tag} is missing asset matching ${pattern}`);
    const version = pattern.exec(asset.name)?.[1];
    if (!version) throw new Error(`Could not parse version from asset ${asset.name}`);
    pruneStaleCommitted(prefix);
    if (NPM_PACKAGES.has(name)) {
      if (!npmPins.has(name)) npmPins.set(name, version);
      continue;
    }
    const ghUrl = asset.browser_download_url;
    const expectedSha = typeof asset.digest === 'string' && asset.digest.startsWith('sha256:') ? asset.digest.slice(7) : null;
    let sha256 = expectedSha;
    if (!sha256) {
      const tarRes = await fetchWithRetry(ghUrl, { timeoutMs: 300_000, retry404Ms: 10_000 });
      const bytes = Buffer.from(await tarRes.arrayBuffer());
      sha256 = createHash('sha256').update(bytes).digest('hex');
    }
    byName.set(name, { name, file: asset.name, url: ghUrl, sha256 });
    pkg.devDependencies[name] = `file:test/artifacts/external/${asset.name}`;
    console.log(`Pinned ${name}@${version} -> test/artifacts/external/${asset.name} (sha256 ${sha256.slice(0, 12)}...) [github]`);
  }
}

for (const [name, version] of npmPins) {
  const encoded = name.replace('/', '%2f');
  const metaUrl = `https://registry.npmjs.org/${encoded}/${version}`;
  const metaRes = await fetchWithRetry(metaUrl, { timeoutMs: 30_000 });
  const meta = (await metaRes.json()) as { version?: string };
  if (meta?.version !== version) throw new Error(`Registry metadata mismatch for ${name}@${version}`);
  byName.delete(name);
  pkg.devDependencies[name] = version;
  pruneStaleCommitted(`${name.replace('@', '').replace('/', '-')}-`);
  console.log(`Pinned ${name}@${version} -> npm registry`);
}

// Keep only non-npm binary packs in external.json.
const nextManifest = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
writeFileSync(MANIFEST, JSON.stringify(nextManifest, null, 2) + '\n');
writeFileSync(PKG_PATH, JSON.stringify(pkg, null, 2) + '\n');

mkdirSync(join(ARTIFACTS, 'external'), { recursive: true });
await fetchArtifacts({ manifest: MANIFEST, target: join(ARTIFACTS, 'external') });

if (!values['no-install']) {
  // Strip stale file: lockfile entries for any npm-pinned packages so npm re-resolves them cleanly.
  if (existsSync(LOCK_PATH) && npmPins.size > 0) {
    const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8')) as {
      packages?: Record<string, { devDependencies?: Record<string, string>; resolved?: string; integrity?: string }>;
    };
    if (lock.packages) {
      for (const name of npmPins.keys()) delete lock.packages[`node_modules/${name}`];
      if (lock.packages['']?.devDependencies) {
        for (const [name, version] of npmPins) lock.packages[''].devDependencies[name] = version;
      }
      writeFileSync(LOCK_PATH, JSON.stringify(lock, null, 2) + '\n');
    }
  }
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: ROOT, stdio: 'inherit' });
  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8')) as {
    packages?: Record<string, { resolved?: string; integrity?: string }>;
  };
  let lockChanged = false;
  for (const entry of nextManifest) {
    const lockPkg = lock.packages?.[`node_modules/${entry.name}`];
    if (!lockPkg || lockPkg.resolved !== `file:test/artifacts/external/${entry.file}`) continue;
    const actualIntegrity = 'sha512-' + createHash('sha512').update(readFileSync(join(ARTIFACTS, 'external', entry.file))).digest('base64');
    if (lockPkg.integrity !== actualIntegrity) {
      lockPkg.integrity = actualIntegrity;
      lockChanged = true;
    }
  }
  if (lockChanged) writeFileSync(LOCK_PATH, JSON.stringify(lock, null, 2) + '\n');
}
