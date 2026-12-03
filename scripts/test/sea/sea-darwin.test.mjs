// Real-build test (npm run test:sea, part of check:release; not the core gate, because it downloads the pinned Node and builds for minutes).
// The darwin executables built on this host (Linux: the pinned rcodesign; macOS: codesign): the real pinned Node for each architecture,
// the SEA blob injected, re-signed ad hoc, and the signature verified page by page in the shipped tarball. macOS cannot be run here, so
// the check is the structural one the loader performs first (scripts/macho-signature.mjs, also run by the release verifiers).
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { unpackTarGz } from '../../../contract/archive.mjs';
import { verifyAdhocMachoSignature } from '../../macho-signature.mjs';
import { readCodesignPin } from '../../sea-codesign.mjs';
import { buildSeaAssets, localSeaComponents } from '../../sea.mjs';

const root = resolve(import.meta.dirname, '../../..');

test('the darwin-arm64 and darwin-x64 executables carry a valid ad-hoc signature after the SEA injection', { timeout: 1_800_000 }, async t => {
  const work = mkdtempSync(join(tmpdir(), 'sea-darwin-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, identifier = readCodesignPin().identifier;
  const built = await buildSeaAssets({ root, output: join(work, 'out'), version, components: localSeaComponents(root), only: ['darwin-arm64', 'darwin-x64'] });
  assert.equal(built.platforms.length, 2);
  for (const asset of built.platforms) {
    const files = unpackTarGz(readFileSync(join(work, 'out', asset.file)), { maxTotalBytes: 512 * 1024 * 1024 });
    const facts = verifyAdhocMachoSignature(files.get(asset.executable), { cpu: asset.platform === 'darwin-arm64' ? 'arm64' : 'x64' });
    assert.equal(facts.identifier, identifier);
    assert.ok(facts.pages > 10_000, `${asset.platform}: every 4 KiB page of the executable is hashed (${facts.pages})`);
    assert.ok(asset.size < 64 * 1024 * 1024, `${asset.platform} fits the per-file release bound (${asset.size})`);
  }
});
