#!/usr/bin/env node
// Pin published @chronolog/* packages in test/artifacts/external.json (downloaded
// and SHA-256 verified by scripts/fetch-artifacts.mjs instead of committing binary
// .tgz archives into git).
//
// Usage:
//   npm run sync:upstream -- --chronolog 0.2.8 --os 0.8.5 --tools 0.6.2 --apps 0.6.1
//   npm run sync:upstream -- --os-release os-set-<digest> [--chronolog 0.2.8]
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fetchArtifacts } from './fetch-artifacts.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const MANIFEST = join(ROOT, 'test/artifacts/external.json');
const ARTIFACTS = join(ROOT, 'test/artifacts');
const PKG_PATH = join(ROOT, 'package.json');

const { values } = parseArgs({
  options: {
    chronolog: { type: 'string' },
    os: { type: 'string' },
    tools: { type: 'string' },
    apps: { type: 'string' },
    'os-release': { type: 'string' },
    'wait-seconds': { type: 'string', default: '180' },
    'no-install': { type: 'boolean', default: false },
  },
});

const waitSeconds = Math.max(0, Number(values['wait-seconds']) || 180);

async function fetchWithRetry(url, { timeoutMs = 60_000, retry404Ms = waitSeconds * 1000 } = {}) {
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

function pruneStaleCommitted(prefix) {
  if (!existsSync(ARTIFACTS)) return;
  for (const existing of readdirSync(ARTIFACTS)) {
    if (existing.endsWith('.tgz') && existing.startsWith(prefix)) {
      if (prefix === 'chronolog-wasm-os-' && !/^chronolog-wasm-os-\d/u.test(existing)) continue;
      rmSync(join(ARTIFACTS, existing), { force: true });
    }
  }
}

const requested = [
  ...(values.chronolog
    ? [
        ['@chronolog/peer-session', values.chronolog, 'chronolog-peer-session-'],
        ['@chronolog/pack', values.chronolog, 'chronolog-pack-'],
      ]
    : []),
  ...(values.os ? [['@chronolog/wasm-os', values.os, 'chronolog-wasm-os-']] : []),
  ...(values.tools ? [['@chronolog/wasm-os-tools', values.tools, 'chronolog-wasm-os-tools-']] : []),
  ...(values.apps ? [['@chronolog/wasm-os-apps', values.apps, 'chronolog-wasm-os-apps-']] : []),
];

if (requested.length === 0 && !values['os-release']) {
  console.error('Usage: node scripts/sync-upstream.mjs [--chronolog <ver>] [--os <ver>] [--tools <ver>] [--apps <ver>] [--os-release <tag>] [--wait-seconds 180] [--no-install]');
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
const byName = new Map(manifest.map((entry) => [entry.name, entry]));
const pkg = JSON.parse(readFileSync(PKG_PATH, 'utf8'));
pkg.devDependencies ??= {};

// Optional atomic sync of all 4 Wasm OS archives (wasm-os, tools, apps, nixpkgs) from a signed
// GitHub `os-set-*` release tag (avoids manual external.json edits and npm CDN propagation lag).
if (values['os-release']) {
  const tag = values['os-release'];
  const relRes = await fetch(`https://api.github.com/repos/werg/chronolog-os/releases/tags/${encodeURIComponent(tag)}`, {
    headers: { Accept: 'application/vnd.github+json', ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
    signal: AbortSignal.timeout(30_000),
  });
  if (!relRes.ok) throw new Error(`Failed to fetch GitHub release ${tag}: HTTP ${relRes.status}`);
  const rel = await relRes.json();
  /** @type {[string, RegExp, string][]} */
  const assetMap = [
    ['@chronolog/wasm-os', /^chronolog-wasm-os-(\d+\.\d+\.\d+(?:-[^/]+)?)\.tgz$/u, 'chronolog-wasm-os-'],
    ['@chronolog/wasm-os-tools', /^chronolog-wasm-os-tools-(\d+\.\d+\.\d+(?:-[^/]+)?)\.tgz$/u, 'chronolog-wasm-os-tools-'],
    ['@chronolog/wasm-os-apps', /^chronolog-wasm-os-apps-(\d+\.\d+\.\d+(?:-[^/]+)?)\.tgz$/u, 'chronolog-wasm-os-apps-'],
    ['@chronolog/wasm-os-nixpkgs', /^chronolog-wasm-os-nixpkgs-(\d+\.\d+\.\d+(?:-[^/]+)?)\.tgz$/u, 'chronolog-wasm-os-nixpkgs-'],
  ];
  for (const [name, pattern, prefix] of assetMap) {
    const asset = (rel.assets ?? []).find(a => pattern.test(a.name));
    if (!asset) throw new Error(`Release ${tag} is missing asset matching ${pattern}`);
    const version = pattern.exec(asset.name)[1];
    const ghUrl = asset.browser_download_url;
    const expectedSha = typeof asset.digest === 'string' && asset.digest.startsWith('sha256:') ? asset.digest.slice(7) : null;
    // Prefer npm tarball when already live on CDN (except nixpkgs which is GitHub-only); fall back immediately to GitHub release asset.
    let url = ghUrl;
    let bytes = null;
    if (name !== '@chronolog/wasm-os-nixpkgs') {
      const encoded = name.replace('/', '%2f');
      const metaRes = await fetch(`https://registry.npmjs.org/${encoded}/${version}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
      const npmUrl = metaRes?.ok ? (await metaRes.json())?.dist?.tarball : null;
      if (typeof npmUrl === 'string' && npmUrl.startsWith('https://')) {
        const npmTar = await fetch(npmUrl, { signal: AbortSignal.timeout(60_000) }).catch(() => null);
        if (npmTar?.ok) {
          bytes = Buffer.from(await npmTar.arrayBuffer());
          url = npmUrl;
        }
      }
    }
    if (!bytes) {
      const tarRes = await fetchWithRetry(ghUrl, { retry404Ms: 10_000 });
      bytes = Buffer.from(await tarRes.arrayBuffer());
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (expectedSha && sha256 !== expectedSha) {
      throw new Error(`SHA-256 mismatch for ${asset.name}: expected ${expectedSha}, got ${sha256}`);
    }
    byName.set(name, { name, file: asset.name, url, sha256 });
    pkg.devDependencies[name] = `file:test/artifacts/external/${asset.name}`;
    pruneStaleCommitted(prefix);
    console.log(`Pinned ${name}@${version} -> test/artifacts/external/${asset.name} (sha256 ${sha256.slice(0, 12)}...) [${url === ghUrl ? 'github' : 'npm'}]`);
  }
}

for (const [name, version, prefix] of requested) {
  const encoded = name.replace('/', '%2f');
  const metaUrl = `https://registry.npmjs.org/${encoded}/${version}`;
  const metaRes = await fetchWithRetry(metaUrl, { timeoutMs: 30_000 });
  const meta = await metaRes.json();
  const url = meta?.dist?.tarball;
  const expectedIntegrity = meta?.dist?.integrity;
  if (typeof url !== 'string' || !url.startsWith('https://')) throw new Error(`Missing tarball URL for ${name}@${version}`);
  const tarRes = await fetchWithRetry(url, { timeoutMs: 60_000 });
  const bytes = Buffer.from(await tarRes.arrayBuffer());
  const actualIntegrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  if (expectedIntegrity && actualIntegrity !== expectedIntegrity) {
    throw new Error(`Integrity mismatch for ${name}@${version}: expected ${expectedIntegrity}, got ${actualIntegrity}`);
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const file = `${prefix}${version}.tgz`;
  byName.set(name, { name, file, url, sha256 });
  pkg.devDependencies[name] = `file:test/artifacts/external/${file}`;
  pruneStaleCommitted(prefix);
  console.log(`Pinned ${name}@${version} -> test/artifacts/external/${file} (sha256 ${sha256.slice(0, 12)}...)`);
}

const nextManifest = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
writeFileSync(MANIFEST, JSON.stringify(nextManifest, null, 2) + '\n');
writeFileSync(PKG_PATH, JSON.stringify(pkg, null, 2) + '\n');

mkdirSync(join(ARTIFACTS, 'external'), { recursive: true });
await fetchArtifacts({ manifest: MANIFEST, target: join(ARTIFACTS, 'external') });

if (!values['no-install']) {
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: ROOT, stdio: 'inherit' });
  // `npm install` does not rehash a `file:` tarball when its filename and version stay identical
  // (e.g. `@chronolog/wasm-os-nixpkgs@0.1.0`). Keep `package-lock.json` integrity in sync so `npm ci` never fails EINTEGRITY.
  const lockPath = join(ROOT, 'package-lock.json');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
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
  if (lockChanged) writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
}
