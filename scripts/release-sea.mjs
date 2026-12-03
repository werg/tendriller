// Add the single-file executables to a prepared release: build one `sea-<platform>` asset per pinned platform from the release's own
// verified archives (scripts/sea.mjs), append them to the manifest and SHA256SUMS, and record `manifest.sea`.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { buildSeaAssets, SEA_INPUT_PACKAGES } from './sea.mjs';

/** Mutates dist/manifest.json and dist/SHA256SUMS; returns the manifest. `build` is replaceable for tests. */
export async function addSeaArtifacts(root, { build = buildSeaAssets, ...options } = {}) {
  const dist = join(root, 'dist'), manifestPath = join(dist, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.sea !== undefined || manifest.artifacts.some(item => item.role.startsWith('sea-'))) throw Error('The release already carries its executables.');
  const components = manifest.artifacts.filter(item => Object.hasOwn(SEA_INPUT_PACKAGES, item.role));
  const { node, platforms } = await build({ root, dist, version: manifest.version, components, ...options });
  const releaseUrl = `https://github.com/werg/tendriller/releases/download/source-${manifest.source_commit}`;
  for (const item of platforms) manifest.artifacts.push({ role: item.role, file: item.file, sha256: item.sha256, size: item.size, url: `${releaseUrl}/${item.file}`, type: 'application/gzip' });
  manifest.sea = { node, platforms: platforms.map(item => item.platform) };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(dist, 'SHA256SUMS'), manifest.artifacts.map(item => `${item.sha256}  ${item.file}\n`).join(''));
  return manifest;
}

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  const manifest = await addSeaArtifacts(resolve(import.meta.dirname, '..'));
  console.log(`Added ${manifest.sea.platforms.length} single-file executables built on Node v${manifest.sea.node}`);
}
