import { resolve } from 'node:path';
import { CORE_RELEASE, CONTRACT_VERSION } from '../contract/index.ts';
import { sealDeployment } from './deployment-bundle.ts';
import { prepareRelease, verifyReleaseArtifacts } from './release-composition.ts';
import { addSeaArtifacts } from './release-sea.ts';

const root = resolve(import.meta.dirname, '..');
prepareRelease({ root, version: CORE_RELEASE, contract: CONTRACT_VERSION });
// The single-file executables are built from the archives just prepared, before the deployment is sealed over them.
await addSeaArtifacts(root);
const manifest = sealDeployment(root);
verifyReleaseArtifacts(root, manifest, { requireSea: true });
console.log(`Prepared ${manifest.artifacts.length} immutable release assets from ${manifest.source_commit}; composition ${manifest.composition.id}`);
