import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { verifyFirstAppComposition, type VerifyFirstAppCompositionInput } from '../first-app-composition.ts';
import { FIRST_APP_PROFILES } from '../release-composition.ts';
import { runtimeManifest } from '../runtime-manifest.ts';
import { present } from './helpers/present.ts';
import { tempDir } from './helpers/temp-dir.ts';

const digest = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const identify = (value: Record<string, unknown>): void => {
  const { id: _id, ...body } = value;
  value.id = digest(JSON.stringify(body));
};

interface ArtifactEntry {
  role: string;
  file: string;
  sha256: string;
  size: number;
}

async function fixture(t: TestContext) {
  const directory = tempDir(t, 'first-app-composition-');
  const version = '1.2.3', contract = 3;
  const runtime = runtimeManifest({ version, contract, assets: [], resources: [] });
  const archiveRoot = join(directory, 'runtime');
  await mkdir(join(archiveRoot, 'package/assets'), { recursive: true });
  await writeFile(join(archiveRoot, 'package/package.json'), JSON.stringify({ name: '@tendriller/runtime' }));
  await writeFile(join(archiveRoot, 'package/assets/manifest.json'), JSON.stringify(runtime));
  const archives: Record<string, string> = {};
  const components: ArtifactEntry[] = [];
  for (const role of ['sdk', 'runtime', 'engine', 'tools', 'kit']) {
    const file = `tendriller-${role}-${version}.tgz`, path = join(directory, file);
    if (role === 'runtime') execFileSync('tar', ['-czf', path, '-C', archiveRoot, 'package']);
    else await writeFile(path, `exact ${role} archive`);
    const bytes = await readFile(path);
    archives[role] = path;
    components.push({ role, file, sha256: digest(bytes), size: bytes.byteLength });
  }
  const chronolog = { repository: 'werg/chronolog', source: 'c'.repeat(40), sourceTree: 'd'.repeat(40), dirty: false };
  const sessionDir = join(directory, 'session');
  await mkdir(join(sessionDir, 'package'), { recursive: true });
  await writeFile(join(sessionDir, 'package/package.json'), JSON.stringify({ name: '@chronolog/peer-session' }));
  await writeFile(join(sessionDir, 'package/provenance.json'), JSON.stringify({ ...chronolog, profile: 'chronolog-interpretation-v1', format: 'chronolog-peer-session-package/v3', zeroNativeBuild: true }));
  archives.session = join(directory, 'session.tgz');
  execFileSync('tar', ['-czf', archives.session, '-C', sessionDir, 'package']);
  const sessionBytes = await readFile(archives.session);
  components.push({ role: 'session', file: 'session.tgz', sha256: digest(sessionBytes), size: sessionBytes.length });
  const source = { source: 'a'.repeat(40), sourceTree: 'b'.repeat(40), dirty: false };
  const composition: Record<string, unknown> & { id?: string; runtime: string } = {
    format: 'tendriller-release-composition-v1', version, contract,
    runtime: runtime.id, core: source, profiles: FIRST_APP_PROFILES, chronolog: { session: chronolog }, components,
  };
  identify(composition);
  const firstApp = { file: `tendriller-first-app-${version}.tgz`, profile: 'universal', packages: FIRST_APP_PROFILES.events.packages, build_dependency: 'esbuild-wasm@0.28.2' };
  const release = {
    format: 'tendriller-core-release', version, contract, runtime: runtime.id,
    source_commit: source.source, source_tree: source.sourceTree,
    composition: { id: composition.id }, first_app: firstApp,
    artifacts: [...structuredClone(components), { role: 'first-app', file: `tendriller-first-app-${version}.tgz` }] as unknown as VerifyFirstAppCompositionInput['release']['artifacts'],
  };
  const coreProof = { ...source, artifacts: structuredClone(components.filter(item => item.role !== 'tools')) };
  const toolsProof = {
    version, contract, runtime: runtime.id, source_commit: source.source,
    source_tree: source.sourceTree, dirty: false, artifacts: structuredClone(components.filter(item => item.role === 'tools')),
  };
  const input = {
    release: { ...release, composition: { id: present(release.composition.id) } },
    composition: composition as unknown as VerifyFirstAppCompositionInput['composition'],
    coreProof, toolsProof, archives, version, contract,
  };
  const reidentify = (): void => {
    identify(composition);
    release.composition.id = composition.id;
    input.release.composition.id = present(composition.id);
  };
  return {
    ...input,
    verify: () => verifyFirstAppComposition(input),
    reidentify,
  };
}

test('exact universal first-app preflight binds the selected portable session archive without a native SQL engine', async t => {
  const f = await fixture(t);
  await verifyFirstAppComposition({ ...f, profile: 'sql' });
  await writeFile(f.archives.session, 'changed portable archive');
  await assert.rejects(verifyFirstAppComposition({ ...f, profile: 'sql' }), /actual session archive does not match/);
});

test('exact first-app preflight binds all core archives and packed runtime identity', async t => {
  const f = await fixture(t);
  await f.verify();
});

test('exact first-app preflight rejects rebuilt engine bytes with matching local provenance', async t => {
  const f = await fixture(t), bytes = Buffer.from('rebuilt engine from the same source checkpoint');
  await writeFile(f.archives.engine, bytes);
  // The current local build and its provenance agree with each other. They
  // still must not qualify the older kit's composition or its packed host.
  const record = f.coreProof.artifacts.find(item => item.role === 'engine');
  assert.ok(record);
  record.sha256 = digest(bytes);
  record.size = bytes.byteLength;
  await assert.rejects(f.verify(), /actual engine archive does not match/);
});

test('exact first-app preflight verifies declared runtime against the actual packed runtime', async t => {
  const f = await fixture(t);
  f.composition.runtime = f.release.runtime = f.toolsProof.runtime = 'c'.repeat(64);
  f.reidentify();
  await assert.rejects(f.verify(), /packed runtime does not match/);
});
