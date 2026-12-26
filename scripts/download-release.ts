// Scheduled/manual qualification consumes the source-tagged public graph too.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sourceIdentity } from './release-composition.ts';
import { verifyPublishedRelease, readPublishedManifest } from './check-published-release.ts';
import { restoreDeployment } from './deployment-bundle.ts';

interface PublishedManifestHeader {
  runtime: string;
  composition?: { id: string };
}

const root = resolve(import.meta.dirname, '..');
const source = sourceIdentity(root);
assert.equal(source.dirty, false, 'Download qualification requires a clean checkpoint');
const bytes = await readPublishedManifest(source.source);
const manifest = JSON.parse(Buffer.from(bytes).toString('utf8')) as PublishedManifestHeader;
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
// The runtime ID is a build output; the published manifest for this exact source commit names it.
const expected = {
  sourceCommit: source.source,
  coreRelease: pkg.version,
  runtimeId: manifest.runtime,
  compositionId: manifest.composition?.id,
  manifestSha256: createHash('sha256').update(bytes).digest('hex'),
};
mkdirSync(join(root, 'dist'), { recursive: true });
await verifyPublishedRelease(expected, { onVerified: (file, content) => writeFileSync(join(root, 'dist', file), content) });
restoreDeployment(root, expected.manifestSha256);
