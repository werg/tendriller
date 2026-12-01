import { resolve } from 'node:path';
import { CORE_RELEASE, CONTRACT_VERSION } from '../contract/index.mjs';
import { sealDeployment } from './deployment-bundle.mjs';
import { prepareRelease, verifyReleaseArtifacts } from './release-composition.mjs';
import { addSeaArtifacts } from './release-sea.mjs';

const root = resolve(import.meta.dirname, '..');
prepareRelease({ root, version: CORE_RELEASE, contract: CONTRACT_VERSION });
// The single-file executables are built from the archives just prepared, before the deployment is sealed over them.
await addSeaArtifacts(root);
const manifest = sealDeployment(root);
verifyReleaseArtifacts(root, manifest, { requireSea: true });
console.log(`Prepared ${manifest.artifacts.length} immutable release assets from ${manifest.source_commit}; composition ${manifest.composition.id}`);
