#!/usr/bin/env node
// Pin published @chronolog/* packages in test/artifacts/external.json (downloaded
// and SHA-256 verified by scripts/fetch-artifacts.mjs instead of committing binary
// .tgz archives into git).
//
// Usage:
//   npm run sync:upstream -- --chronolog 0.2.3 --os 0.8.2 --tools 0.6.1 --apps 0.6.0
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
    'no-install': { type: 'boolean', default: false },
  },
});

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

if (requested.length === 0) {
  console.error('Usage: node scripts/sync-upstream.mjs [--chronolog <ver>] [--os <ver>] [--tools <ver>] [--apps <ver>] [--no-install]');
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
const byName = new Map(manifest.map((entry) => [entry.name, entry]));
const pkg = JSON.parse(readFileSync(PKG_PATH, 'utf8'));
pkg.devDependencies ??= {};

for (const [name, version, prefix] of requested) {
  const encoded = name.replace('/', '%2f');
  const metaUrl = `https://registry.npmjs.org/${encoded}/${version}`;
  const metaRes = await fetch(metaUrl, { signal: AbortSignal.timeout(30_000) });
  if (!metaRes.ok) throw new Error(`Failed to fetch ${metaUrl}: HTTP ${metaRes.status}`);
  const meta = await metaRes.json();
  const url = meta?.dist?.tarball;
  const expectedIntegrity = meta?.dist?.integrity;
  if (typeof url !== 'string' || !url.startsWith('https://')) throw new Error(`Missing tarball URL for ${name}@${version}`);
  const tarRes = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!tarRes.ok) throw new Error(`Failed to download ${url}: HTTP ${tarRes.status}`);
  const bytes = Buffer.from(await tarRes.arrayBuffer());
  const actualIntegrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  if (expectedIntegrity && actualIntegrity !== expectedIntegrity) {
    throw new Error(`Integrity mismatch for ${name}@${version}: expected ${expectedIntegrity}, got ${actualIntegrity}`);
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const file = `${prefix}${version}.tgz`;
  byName.set(name, { name, file, url, sha256 });
  pkg.devDependencies[name] = `file:test/artifacts/external/${file}`;

  // Remove any stale committed tarball for this exact package in test/artifacts/
  if (existsSync(ARTIFACTS)) {
    for (const existing of readdirSync(ARTIFACTS)) {
      if (existing.endsWith('.tgz') && existing.startsWith(prefix)) {
        // Avoid colliding chronolog-wasm-os- with chronolog-wasm-os-tools- / -apps-
        if (prefix === 'chronolog-wasm-os-' && !/^chronolog-wasm-os-\d/u.test(existing)) continue;
        rmSync(join(ARTIFACTS, existing), { force: true });
      }
    }
  }
  console.log(`Pinned ${name}@${version} -> test/artifacts/external/${file} (sha256 ${sha256.slice(0, 12)}...)`);
}

const nextManifest = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
writeFileSync(MANIFEST, JSON.stringify(nextManifest, null, 2) + '\n');
writeFileSync(PKG_PATH, JSON.stringify(pkg, null, 2) + '\n');

mkdirSync(join(ARTIFACTS, 'external'), { recursive: true });
await fetchArtifacts({ manifest: MANIFEST, target: join(ARTIFACTS, 'external') });

if (!values['no-install']) {
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: ROOT, stdio: 'inherit' });
}
