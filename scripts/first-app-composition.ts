import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { packedArchive, FIRST_APP_PROFILES, verifyFirstAppProfiles } from './release-composition.ts';
import { verifyRuntimeManifest, type RuntimeManifest } from './runtime-manifest.ts';

const digest = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const one = <T>(items: readonly T[] | undefined, predicate: (item: T) => boolean, label: string): T => {
  assert(Array.isArray(items), `The exact first-app composition requires ${label} records.`);
  const matches = items.filter(predicate);
  assert.equal(matches.length, 1, `The exact first-app composition requires one ${label}.`);
  const match = matches[0];
  assert.ok(match !== undefined, `The exact first-app composition requires one ${label}.`);
  return match;
};

interface CompositionRecord {
  role: string;
  file: string;
  sha256: string;
  size: number;
}

interface SourceProofRecord {
  repository?: string;
  source: string;
  sourceTree: string;
  dirty: boolean;
  profile?: string;
  format?: string;
  zeroNativeBuild?: boolean;
}

interface ArtifactsProof {
  source?: string;
  source_commit?: string;
  sourceTree?: string;
  source_tree?: string;
  dirty?: boolean;
  runtime?: string;
  version?: string;
  contract?: string | number;
  artifacts?: Array<{ file: string; sha256: string }>;
}

export interface VerifyFirstAppCompositionInput {
  release: {
    format: string;
    source_commit: string;
    source_tree: string;
    version: string;
    contract: string | number;
    runtime: string;
    composition: { id: string };
    artifacts: CompositionRecord[];
  };
  composition: {
    format: string;
    id: string;
    version: string;
    contract: string | number;
    runtime: string;
    core: SourceProofRecord;
    components: CompositionRecord[];
    chronolog: Record<string, SourceProofRecord>;
    profiles?: Record<string, { readonly session: string; readonly packages: readonly string[] }>;
  };
  coreProof: ArtifactsProof;
  toolsProof: ArtifactsProof;
  archives: Record<string, string>;
  version: string;
  contract: string | number;
  profile?: string;
}

/** Bind the actual isolated host and all local core packages before starting it. */
export async function verifyFirstAppComposition({
  release,
  composition,
  coreProof,
  toolsProof,
  archives,
  version,
  contract,
  profile = 'events',
}: VerifyFirstAppCompositionInput): Promise<void> {
  assert.equal(release.format, 'tendriller-core-release');
  assert.equal(composition.format, 'tendriller-release-composition-v1');
  assert.match(release.source_commit, /^[a-f0-9]{40}$/);
  assert.match(release.source_tree, /^[a-f0-9]{40}$/);
  const { id, ...identity } = composition;
  assert.equal(digest(JSON.stringify(identity)), id, 'Composition identity must bind all package inputs.');
  assert.equal(id, release.composition.id, 'The first-app kit must match its selected release.');
  assert.equal(release.version, version, 'Release version does not match the checkout.');
  assert.equal(composition.version, version, 'First-app version does not match the checkout.');
  assert.equal(release.contract, contract, 'Release contract does not match the checkout.');
  assert.equal(composition.contract, contract, 'First-app contract does not match the checkout.');
  assert.equal(composition.runtime, release.runtime, 'Release and first-app runtime identities disagree.');
  assert.equal(toolsProof.runtime, composition.runtime, 'Tools were built against another runtime.');
  assert.equal(toolsProof.version, version);
  assert.equal(toolsProof.contract, contract);
  for (const source of [
    composition.core,
    coreProof,
    { source: toolsProof.source_commit, sourceTree: toolsProof.source_tree, dirty: toolsProof.dirty },
  ]) {
    assert.equal(source.dirty, false, 'Exact first-app qualification requires clean source identities.');
    assert.equal(source.source, release.source_commit, 'First-app package sources disagree.');
    assert.equal(source.sourceTree, release.source_tree, 'First-app package source trees disagree.');
  }
  for (const role of ['sdk', 'runtime', 'engine', 'tools', 'kit']) {
    const component = one(composition.components, item => item.role === role, `${role} component`);
    const record = one(release.artifacts, item => item.role === role, `${role} release artifact`);
    const archivePath = archives[role];
    assert.equal(typeof archivePath, 'string', `The ${role} archive is required.`);
    const file = basename(archivePath);
    assert.equal(component.file, file, `The ${role} archive must be the one named by the composition.`);
    for (const key of ['file', 'sha256', 'size'] as const) {
      assert.equal(component[key], record[key], `The release and first-app ${role} ${key} disagree.`);
    }
    const bytes = await readFile(archivePath);
    assert.equal(digest(bytes), component.sha256, `The actual ${role} archive does not match the first-app composition.`);
    assert.equal(bytes.byteLength, component.size, `The actual ${role} archive size does not match the first-app composition.`);
    const provenance = one((role === 'tools' ? toolsProof : coreProof).artifacts, item => item.file === file, `${role} provenance record`);
    assert.equal(provenance.sha256, component.sha256, `The ${role} provenance does not match the first-app composition.`);
  }
  verifyFirstAppProfiles(composition, release);
  assert(Object.hasOwn(FIRST_APP_PROFILES, profile), 'Select the events or sql first-app profile explicitly.');
  const role = FIRST_APP_PROFILES[profile as keyof typeof FIRST_APP_PROFILES].session;
  const component = one(composition.components, item => item.role === role, `${role} component`);
  const record = one(release.artifacts, item => item.role === role, `${role} release artifact`);
  const selectedArchive = archives[role];
  assert.equal(typeof selectedArchive, 'string', `The selected ${role} archive is required.`);
  assert.equal(basename(selectedArchive), component.file);
  for (const key of ['file', 'sha256', 'size'] as const) assert.equal(component[key], record[key]);
  const bytes = await readFile(selectedArchive);
  assert.equal(digest(bytes), component.sha256, `The actual ${role} archive does not match the first-app composition.`);
  assert.equal(bytes.length, component.size);
  const archive = packedArchive(selectedArchive);
  const proof = archive.json('provenance.json') as SourceProofRecord;
  const source = composition.chronolog[role];
  assert.ok(source, `The composition must describe ${role}.`);
  for (const key of ['repository', 'source', 'sourceTree', 'dirty'] as const) assert.equal(proof[key], source[key]);
  assert.equal(proof.profile, 'chronolog-interpretation-v1');
  assert.equal(proof.format, 'chronolog-peer-session-package/v3');
  assert.equal(proof.zeroNativeBuild, true);
  const runtimeArchive = archives.runtime;
  assert.equal(typeof runtimeArchive, 'string', 'The runtime archive is required.');
  const runtime = verifyRuntimeManifest(packedArchive(runtimeArchive).json('assets/manifest.json') as RuntimeManifest);
  assert.equal(runtime.id, composition.runtime, 'The packed runtime does not match the first-app runtime identity.');
  assert.equal(runtime.version, version);
  assert.equal(runtime.contract, contract);
}
