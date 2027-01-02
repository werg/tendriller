import { packArchive } from '../archive-metadata.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { present } from './helpers/present.ts';
import { prepareRelease, REQUIRED_KIT_EXPORTS, REQUIRED_SDK_EXPORTS, sourceIdentity, verifyReleaseArtifacts, type ReleaseManifest } from '../release-composition.ts';
import { runtimeManifest } from '../runtime-manifest.ts';
import { buildPlatformManifest } from '../../contract/platform-manifest.ts';
import { TUTORIAL_FILES, tutorialSource, copyTutorialSources } from '../onboarding.ts';
import { REVIEW_FIXTURE_FILES } from '../review/fixture.ts';
import { packTarGz } from '../../contract/archive.ts';
import { addSeaArtifacts } from '../release-sea.ts';
import { SEA_PLATFORMS, readSeaNodePin } from '../sea-node-pin.ts';
import { SEA_SENTINEL, seaFile, seaRole, type SeaPlatformAsset, type buildSeaAssets } from '../sea.ts';
import { adhocMachO } from './helpers/macho.ts';
import { tempDir } from './helpers/temp-dir.ts';

const digest = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const writeJson = (path: string, value: unknown): void => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const readJson = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;

interface FixtureOptions {
  sessionDirty?: boolean;
  sqlEngines?: string[];
  nativeRtc?: boolean;
  werift?: string;
  compiledSource?: string | null;
  corruptSessionBinding?: boolean;
  sessionProof?: Record<string, unknown>;
}

interface PackageMap {
  sdk: { 'package.json': { exports: Record<string, string | Record<string, string>> } & Record<string, unknown>; 'index.mjs': string };
  runtime: { 'package.json': Record<string, unknown>; 'index.mjs': string; 'assets/manifest.json': unknown; 'assets/index.mjs'?: string };
  engine: { 'package.json': Record<string, unknown>; 'index.mjs': string; 'provenance.json': unknown; 'session-provenance.json': unknown; 'session-inputs.json': unknown };
  tools: { 'package.json': { tendriller: { contract: number; runtime: string } } & Record<string, unknown>; 'index.mjs': string; 'bin/tendril.mjs': string };
  kit: { 'package.json': Record<string, unknown>; 'index.mjs': string };
}

function fixture(t: TestContext, {
  sessionDirty = false,
  sqlEngines = [],
  nativeRtc = true,
  werift = '0.27.0',
  compiledSource = null,
  corruptSessionBinding = false,
  sessionProof = {},
}: FixtureOptions = {}) {
  const root = tempDir(t, 'composition-test-');
  for (const directory of ['dist', '.build', 'server/public/downloads', 'docs/tutorial']) mkdirSync(join(root, directory), { recursive: true });
  const version = '1.2.3';
  const contract = 3;
  writeFileSync(join(root, '.gitignore'), 'node_modules/\ndist/\n.build/\nserver/public/\nserver/src/runtime-release.json\nserver/src/webcat-site.json\n');
  writeJson(join(root, 'package.json'), { version, devDependencies: { '@chronolog/peer-session': 'file:session.tgz', '@chronolog/pack': 'file:pack.tgz' } });
  const name = '@chronolog/wasm-os';
  const resolved = 'file:os.tgz';
  writeJson(join(root, 'package-lock.json'), {
    packages: {
      '': { devDependencies: { [name]: resolved } },
      ['node_modules/' + name]: { resolved, version: '0.7.0', integrity: 'sha512-' + 'A'.repeat(86) + '==' },
    },
  });
  for (const file of TUTORIAL_FILES) {
    mkdirSync(dirname(tutorialSource(root, file)), { recursive: true });
    writeFileSync(tutorialSource(root, file), `fixture ${file}\n`);
  }
  const chronolog = {
    repository: 'werg/chronolog',
    source: 'a'.repeat(40),
    sourceTree: 'b'.repeat(40),
    dirty: false,
    profile: 'chronolog-interpretation-v1',
  };
  const sessionSource = 'export const session = true;';
  const archivedSession = {
    ...chronolog,
    format: 'chronolog-peer-session-package/v3',
    dirty: sessionDirty,
    zeroNativeBuild: sqlEngines.length === 0 && nativeRtc,
    ...sessionProof,
    sha256: { 'index.mjs': digest(sessionSource) },
  };
  // The session the engine's Worker was compiled from: the archived one unless a test selects another checkpoint.
  const compiledSession = compiledSource ? { ...archivedSession, source: compiledSource } : archivedSession;
  const sessionInputs = {
    provenanceSha256: corruptSessionBinding ? '0'.repeat(64) : digest(JSON.stringify(compiledSession)),
    files: compiledSession.sha256,
  };
  const pack = (packName: string, files: Record<string, unknown>, destination: string) => {
    const directory = join(root, '.build', packName);
    rmSync(directory, { recursive: true, force: true });
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(directory, 'package', file)), { recursive: true });
      writeFileSync(join(directory, 'package', file), typeof content === 'string' ? content : JSON.stringify(content));
    }
    packArchive(destination, directory, ['package']);
  };
  pack('pack', { 'package.json': { name: '@chronolog/pack' }, 'provenance.json': chronolog }, join(root, 'pack.tgz'));
  pack('session', {
    'package.json': {
      name: '@chronolog/peer-session',
      dependencies: { werift },
      exports: Object.fromEntries(['.', './native', './browser', './worker', './kernel', './webrtc', './webrtc-native'].map(key => [key, './index.mjs'])),
    },
    'index.mjs': sessionSource,
    'provenance.json': archivedSession,
  }, join(root, 'session.tgz'));
  // Copy only the enumerated public plugin sources: the authoritative review fixture list plus the manifest files.
  // Nothing is wildcard-copied, so private device state or generated data can never enter the ZIP inventory.
  for (const source of [
    ...['plugin.json', 'mcp.json', 'skills/connect-tendriller/SKILL.md'].map(file => `plugin/${file}`),
    ...REVIEW_FIXTURE_FILES.map(([, file]) => file),
  ]) {
    const target = join(root, source);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(resolve(import.meta.dirname, '../..', source), target);
  }
  mkdirSync(join(root, 'docs/assets'), { recursive: true });
  copyFileSync(resolve(import.meta.dirname, '../../docs/assets/tendriller-icon-180.png'), join(root, 'docs/assets/tendriller-icon-180.png'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Composition test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Source fixture'], { cwd: root });
  const identity = sourceIdentity(root);
  mkdirSync(join(root, 'server/public/_tendril/home-bundle'), { recursive: true });
  writeFileSync(join(root, 'server/public/_tendril/home-bundle/index.html'), 'Home');
  writeJson(join(root, 'server/public/_tendril/home-bundle/manifest.json'), {
    format: 'tendriller-home-bundle/v1',
    sourceCommit: identity.source,
    version,
    treeRoot: 'cas:sha256-2d1351d8beb559d6d93c83d3ea00385003f2899be0590f0e5eeeab9829d8c229',
    files: [{ path: 'index.html', size: 4, sha256: digest('Home') }],
  });
  const runtime = runtimeManifest({ version, contract, assets: [], resources: [] });
  mkdirSync(join(root, 'server/public/_tendril/runtime', runtime.id, 'sdk'), { recursive: true });
  writeFileSync(join(root, 'server/public/_tendril/runtime', runtime.id, 'sdk/kit-verified-page.mjs'), 'export const verified = true;\n');
  const platformBuilt = buildPlatformManifest({
    version,
    contract,
    sourceCommit: identity.source,
    runtimeId: runtime.id,
    inlineScripts: { 'removal-gate': digest('a'), 'runtime-retry': digest('b') },
    aliases: { [`/_tendril/runtime/${runtime.id}/sdk/`]: '/_tendril/sdk/' },
    files: {
      '/_tendril/sdk/kit-verified-page.mjs': {
        sha256: digest('export const verified = true;\n'),
        size: Buffer.byteLength('export const verified = true;\n'),
        type: 'text/javascript',
      },
    },
  });
  writeFileSync(join(root, 'server/public/_tendril/platform-manifest.json'), platformBuilt.text);
  const metadata = (pkgName: string) => ({ name: pkgName, version, type: 'module', tendriller: { contract } });
  const files: PackageMap = {
    sdk: {
      'package.json': { ...metadata('@tendriller/core'), exports: Object.fromEntries(REQUIRED_SDK_EXPORTS.map(key => [key, './index.mjs'])) },
      'index.mjs': 'export const sdk = true;',
    },
    runtime: {
      'package.json': {
        ...metadata('@tendriller/runtime'),
        tendriller: { contract, runtime: runtime.id },
        exports: { './kernel': './index.mjs', './voice': './index.mjs', './manifest': './assets/manifest.json' },
      },
      'index.mjs': 'export const runtime = true;',
      'assets/manifest.json': runtime,
    },
    engine: {
      'package.json': {
        ...metadata('@tendriller/engine'),
        exports: { '.': './index.mjs', './provenance': './provenance.json', './session-provenance': './session-provenance.json' },
      },
      'index.mjs': 'export const engine = true;',
      'provenance.json': {
        ...identity,
        files: {
          'index.mjs': digest('export const engine = true;'),
          'session-provenance.json': digest(JSON.stringify(compiledSession)),
          'session-inputs.json': digest(JSON.stringify(sessionInputs)),
        },
      },
      'session-provenance.json': compiledSession,
      'session-inputs.json': sessionInputs,
    },
    tools: {
      'package.json': {
        ...metadata('@tendriller/tools'),
        tendriller: { contract, runtime: runtime.id },
        bin: { tendril: 'bin/tendril.mjs' },
        engines: { node: '>=24' },
        exports: { './pack': './index.mjs', './session': './index.mjs', './preview': './index.mjs' },
      },
      'index.mjs': 'export const tools = true;',
      'bin/tendril.mjs': '#!/usr/bin/env node\n',
    },
    kit: {
      'package.json': {
        ...metadata('@tendriller/kit'),
        peerDependencies: { '@tendriller/core': version },
        exports: Object.fromEntries(REQUIRED_KIT_EXPORTS.map(key => [key, './index.mjs'])),
      },
      'index.mjs': 'export const kit = true;',
    },
  };
  const artifact = (role: string) => {
    const file = `tendriller-${role}-${version}.tgz`;
    const bytes = readFileSync(join(root, 'dist', file));
    return { file, sha256: digest(bytes), size: bytes.length };
  };
  const packAll = () => {
    for (const [role, content] of Object.entries(files)) pack(role, content as Record<string, unknown>, join(root, 'dist', `tendriller-${role}-${version}.tgz`));
    writeJson(join(root, 'dist/provenance.json'), { ...identity, artifacts: ['sdk', 'runtime', 'engine', 'kit'].map(artifact) });
    writeJson(join(root, 'dist/tools-manifest.json'), {
      version,
      contract,
      runtime: runtime.id,
      source_commit: identity.source,
      source_tree: identity.sourceTree,
      dirty: false,
      artifacts: [artifact('tools')],
    });
  };
  packAll();
  const starterSources = join(root, '.build/starter-source');
  copyTutorialSources(root, starterSources);
  packArchive(join(root, 'server/public/downloads/tendriller-first-app.tgz'), starterSources, TUTORIAL_FILES);
  return {
    root,
    version,
    contract,
    identity,
    runtime,
    files,
    packAll,
    prepare: () => prepareRelease({ root, version, contract }),
    editProof(proofName: string, changes: Record<string, unknown>) {
      const path = join(root, 'dist', proofName);
      writeJson(path, { ...readJson(path), ...changes });
    },
  };
}

test('universal first-app kit selects its single portable exact graph for both events and SQL', t => {
  const f = fixture(t);
  const manifest = f.prepare();
  const composition = readJson(join(f.root, 'dist/composition.json')) as {
    id: string;
    profiles: { sql: { session: string; packages: string[] }; events: { session: string; packages: string[] } };
    components: { role: string; file: string; sha256: string }[];
  };
  assert.deepEqual(composition.profiles.sql, { session: 'session', packages: ['sdk', 'kit', 'tools', 'session'] });
  assert.deepEqual(composition.profiles.events, composition.profiles.sql);
  assert.equal((manifest as unknown as Record<string, unknown>).first_apps, undefined);
  const archive = join(f.root, 'dist', manifest.first_app.file);
  const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(JSON.parse(execFileSync('tar', ['-xOf', archive, 'first-app-profile.json'], { encoding: 'utf8' })), { profile: 'universal', ...composition.profiles.events });
  // The kit records what it owns so workspace upgrade never deletes or overwrites application files (#159).
  const kitFiles = JSON.parse(execFileSync('tar', ['-xOf', archive, 'kit-files.json'], { encoding: 'utf8' })) as {
    format: string;
    compositionId: string;
    files: Record<string, string>;
  };
  assert.equal(kitFiles.format, 'tendriller-kit-files-v1');
  assert.equal(kitFiles.compositionId, composition.id);
  assert.deepEqual(Object.keys(kitFiles.files), [...TUTORIAL_FILES].sort());
  for (const file of ['setup.ts', 'templates/notes/page.ts', 'consumers/codex-queue.ts']) {
    assert.equal(kitFiles.files[file], digest(execFileSync('tar', ['-xOf', archive, file])));
  }
  const selected = composition.components.filter(item => composition.profiles.events.packages.includes(item.role));
  assert.deepEqual(entries.filter(name => name.startsWith('packages/') && name.endsWith('.tgz')).sort(), selected.map(item => `packages/${item.file}`).sort());
  for (const item of selected) assert.equal(digest(execFileSync('tar', ['-xOf', archive, `packages/${item.file}`])), item.sha256);
  assert(!entries.some(name => name.includes('sql/engine/')));
  assert.equal(manifest.first_app.profile, 'universal');
  assert.deepEqual(verifyReleaseArtifacts(f.root, manifest), f.identity);
  assert.throws(() => verifyReleaseArtifacts(f.root, {
    ...manifest,
    chronolog: { ...manifest.chronolog, packSha256: '0'.repeat(64) },
  }), /Chronolog pins differ/);
});

for (const [name, sessionProof] of [
  ['dirty', { dirty: true }],
  ['source', { source: 'not-a-commit' }],
  ['tree', { sourceTree: 'not-a-tree' }],
  ['native build', { zeroNativeBuild: false }],
] as const) {
  test(`release rejects session ${name} evidence`, t => assert.throws(fixture(t, { sessionProof }).prepare));
}

test('release rejects a session archive other than the one its Worker was compiled from', t => {
  const f = fixture(t, { compiledSource: 'c'.repeat(40) });
  assert.throws(f.prepare, /exactly match the Chronolog session compiled into the Worker/);
});

test('release rejects a changed session build binding even with matching outer archive hashes', t => {
  const f = fixture(t, { corruptSessionBinding: true });
  assert.throws(f.prepare, /exact Chronolog session bytes/);
});

test('release identity binds actual package bytes, starter, companion and complete install archive deterministically', t => {
  const f = fixture(t);
  const manifest = f.prepare();
  const composition = readJson(join(f.root, 'dist/composition.json')) as {
    id: string;
    core: { source: string };
    chronolog: { session: { source: string } };
    components: { role: string; file: string; sha256: string }[];
  };
  const { id, ...body } = composition;
  assert.equal(id, digest(JSON.stringify(body)));
  assert.equal(manifest.composition.id, id);
  assert.deepEqual(composition.components.map(item => item.role), ['sdk', 'runtime', 'engine', 'tools', 'kit', 'session', 'starter']);
  assert.equal(composition.core.source, f.identity.source);
  assert.equal(composition.chronolog.session.source, 'a'.repeat(40));
  const archive = join(f.root, 'dist', manifest.first_app.file);
  for (const file of TUTORIAL_FILES) {
    assert.equal(execFileSync('tar', ['-xOf', archive, file]).toString(), readFileSync(tutorialSource(f.root, file), 'utf8'));
  }
  for (const component of composition.components.filter(item => ['sdk', 'kit', 'tools', 'session'].includes(item.role))) {
    assert.equal(digest(execFileSync('tar', ['-xOf', archive, `packages/${component.file}`])), component.sha256);
  }
  const bytes = digest(readFileSync(archive));
  assert.deepEqual(f.prepare(), manifest);
  assert.equal(digest(readFileSync(archive)), bytes);
  for (const item of manifest.artifacts) assert.equal(digest(readFileSync(join(f.root, 'dist', item.file))), item.sha256);
  assert.deepEqual(verifyReleaseArtifacts(f.root, manifest), f.identity);
});

test('release rejects a dirty source checkout before emitting discovery metadata', t => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'uncommitted.txt'), 'uncommitted');
  assert.throws(f.prepare, /Release checkout must identify a clean/);
});

test('release rejects dirty, stale or mixed core and tools provenance', t => {
  const f = fixture(t);
  f.editProof('provenance.json', { dirty: true });
  assert.throws(f.prepare, /Core provenance must identify a clean/);
  f.packAll();
  f.editProof('provenance.json', { source: 'c'.repeat(40) });
  assert.throws(f.prepare, /Core provenance does not match/);
  f.packAll();
  f.editProof('tools-manifest.json', { source_tree: 'd'.repeat(40) });
  assert.throws(f.prepare, /Tools provenance does not match/);
  f.packAll();
  f.editProof('tools-manifest.json', { dirty: true });
  assert.throws(f.prepare, /Tools provenance must identify a clean/);
});

test('release rejects changed archives even when their version labels still match', t => {
  const f = fixture(t);
  const path = join(f.root, 'dist/tendriller-sdk-1.2.3.tgz');
  writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from('changed')]));
  assert.throws(f.prepare, /does not match recorded artifact bytes/);
});

test('release inspects packed advertised exports and their targets', t => {
  const f = fixture(t);
  delete f.files.sdk['package.json'].exports['./schema'];
  f.packAll();
  assert.throws(f.prepare, /SDK is missing an advertised public export/);
  Object.assign(f.files.sdk['package.json'].exports, { './schema': { types: './index.mjs' } });
  f.packAll();
  assert.throws(f.prepare, /SDK is missing an advertised public export/);
  f.files.sdk['package.json'].exports['./schema'] = './missing.mjs';
  f.packAll();
  assert.throws(f.prepare, /SDK export points to an unpackaged file/);
});

test('release rejects tools built against a different runtime', t => {
  const f = fixture(t);
  f.files.tools['package.json'].tendriller.runtime = 'e'.repeat(64);
  f.packAll();
  assert.throws(f.prepare, /Packed runtime and tools identities must match/);
});

test('release verifies actual runtime asset bytes against their content-addressed metadata', t => {
  const f = fixture(t);
  const runtime = runtimeManifest({
    version: f.version,
    contract: f.contract,
    assets: [{ path: 'index.mjs', sha256: digest('original'), size: 8 }],
    resources: [],
  });
  f.files.runtime['assets/manifest.json'] = runtime;
  f.files.runtime['assets/index.mjs'] = 'changed!';
  f.packAll();
  assert.throws(f.prepare, /Packed runtime asset does not match/);
});

test('release rejects a stale served starter even with a matching core version', t => {
  const f = fixture(t);
  const directory = join(f.root, '.build/stale');
  mkdirSync(directory);
  for (const file of TUTORIAL_FILES) {
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    writeFileSync(join(directory, file), file === 'templates/notes/domain.ts' ? 'stale' : readFileSync(tutorialSource(f.root, file)));
  }
  execFileSync('tar', ['-czf', join(f.root, 'server/public/downloads/tendriller-first-app.tgz'), '-C', directory, ...TUTORIAL_FILES]);
  assert.throws(f.prepare, /Starter source is stale: templates\/notes\/domain\.ts/);
});

test('first-app composition rejects dirty or non-zero-native-build companion packages', t => {
  assert.throws(fixture(t, { sessionDirty: true }).prepare, /Chronolog session dependency must identify a clean/);
  assert.throws(fixture(t, { sqlEngines: ['native'] }).prepare, /zero-native-build Chronolog session package/);
});

const runtimeRecord = JSON.stringify({ osImages: ['a'.repeat(64)], osImageBuilds: ['c'.repeat(64)], nixCatalogue: ['d'.repeat(64)] });

test('deployment sealing restores all qualified bytes and rejects tampering and extra served files', async t => {
  const { sealDeployment, restoreDeployment, verifyRestoredDeployment } = await import('../deployment-bundle.ts');
  const f = fixture(t);
  f.prepare();
  for (const path of ['dist/engine', 'dist/shell', 'dist/runtime', 'dist/sdk', 'dist/kit', 'dist/tools']) {
    mkdirSync(join(f.root, path), { recursive: true });
    writeFileSync(join(f.root, path, 'qualified.mjs'), `exact ${path} bytes`);
  }
  mkdirSync(join(f.root, 'server/src'), { recursive: true });
  writeFileSync(join(f.root, 'server/src/runtime-release.json'), runtimeRecord);
  writeFileSync(join(f.root, 'server/src/webcat-site.json'), '{}');
  const manifest = sealDeployment(f.root);
  assert.equal(manifest.os?.archives[0].version, '0.7.0');
  assert.equal(manifest.os?.images?.default, 'a'.repeat(64));
  const expectedHash = digest(readFileSync(join(f.root, 'dist/manifest.json')));
  assert.equal(manifest.artifacts.at(-1)?.role, 'deployment');
  verifyReleaseArtifacts(f.root, manifest as unknown as ReleaseManifest);
  writeFileSync(join(f.root, 'server/public/stale.html'), 'unqualified');
  assert.throws(() => verifyRestoredDeployment(f.root, expectedHash), /differ from the qualified bundle/);
  assert.equal(execFileSync('tar', ['-tzf', join(f.root, 'dist/tendriller-deployment.tgz')], { encoding: 'utf8' }).includes('dist/shell'), false);
  rmSync(join(f.root, 'dist/engine'), { recursive: true });
  rmSync(join(f.root, 'server/src/runtime-release.json'));
  writeFileSync(join(f.root, 'dist/shell/qualified.mjs'), 'other bytes');
  restoreDeployment(f.root, expectedHash);
  // Source-bundled Workers import this gitignored build output after a restore without a build.
  assert.equal(readFileSync(join(f.root, 'server/src/runtime-release.json'), 'utf8'), runtimeRecord);
  verifyRestoredDeployment(f.root, expectedHash);
  const runtimePath = join(f.root, 'server/src/runtime-release.json');
  writeFileSync(runtimePath, runtimeRecord.replace('a'.repeat(64), 'd'.repeat(64)));
  assert.throws(() => verifyRestoredDeployment(f.root, expectedHash), /Restored OS differs/);
  writeFileSync(runtimePath, runtimeRecord);
  assert.equal(readFileSync(join(f.root, 'dist/engine/qualified.mjs'), 'utf8'), 'exact dist/engine bytes');
  assert.equal(readFileSync(join(f.root, 'dist/shell/qualified.mjs'), 'utf8'), 'exact dist/shell bytes');
  assert.throws(() => readFileSync(join(f.root, 'server/public/stale.html')), /ENOENT/);
  assert.throws(() => restoreDeployment(f.root, '0'.repeat(64)), /manifest SHA-256 mismatch/);
  writeFileSync(join(f.root, 'dist/tendriller-deployment.tgz'), 'tampered');
  assert.throws(() => restoreDeployment(f.root, expectedHash), /does not match manifest/);
});

test('publication verification rejects version-derived URLs even with unchanged artifact bytes', t => {
  const f = fixture(t);
  const manifest = f.prepare();
  manifest.artifacts[0].url = `https://github.com/werg/tendriller/releases/download/v${f.version}/${manifest.artifacts[0].file}`;
  assert.throws(() => verifyReleaseArtifacts(f.root, manifest), /canonical source-qualified URLs/);
});

test('source-qualified graph carries the current plugin guidance and detects ZIP tampering', t => {
  const f = fixture(t);
  const manifest = f.prepare();
  const plugin = manifest.artifacts.find(item => item.role === 'plugin');
  assert.ok(plugin);
  assert.equal(plugin.file, 'tendriller-chatgpt-plugin.zip');
  assert.equal(plugin.type, 'application/zip');
  assert.equal(plugin.url, `https://github.com/werg/tendriller/releases/download/source-${f.identity.source}/${plugin.file}`);
  const skill = 'skills/connect-tendriller/SKILL.md';
  assert.deepEqual(execFileSync('unzip', ['-p', join(f.root, 'dist', plugin.file), skill]), readFileSync(join(f.root, 'plugin', skill)));
  assert.deepEqual(
    execFileSync('unzip', ['-p', join(f.root, 'dist', plugin.file), 'review/support/participant-lifecycle.mjs']),
    readFileSync(join(f.root, 'docs/tutorial/shared/participant-lifecycle.ts')),
  );
  writeFileSync(join(f.root, 'dist', plugin.file), 'stale or altered guidance');
  assert.throws(() => verifyReleaseArtifacts(f.root, manifest), /does not match manifest/);
});

test('sealing omits development runtime residue while restored-graph checks reject any extra bytes', async t => {
  const { sealDeployment, restoreDeployment, verifyRestoredDeployment } = await import('../deployment-bundle.ts');
  const f = fixture(t);
  f.prepare();
  for (const path of ['dist/engine', 'dist/shell', 'dist/runtime', 'dist/sdk', 'dist/kit', 'dist/tools']) {
    mkdirSync(join(f.root, path), { recursive: true });
    writeFileSync(join(f.root, path, 'bytes.mjs'), 'qualified');
  }
  mkdirSync(join(f.root, 'server/src'), { recursive: true });
  writeFileSync(join(f.root, 'server/src/runtime-release.json'), runtimeRecord);
  writeFileSync(join(f.root, 'server/src/webcat-site.json'), '{}');
  const old = 'f'.repeat(64);
  const oldPath = join(f.root, 'server/public/_tendril/runtime', old);
  mkdirSync(oldPath, { recursive: true });
  writeFileSync(join(oldPath, 'stale.mjs'), 'previous immutable runtime');
  const manifest = sealDeployment(f.root);
  const expectedHash = digest(readFileSync(join(f.root, 'dist/manifest.json')));
  const archive = readFileSync(join(f.root, 'dist/tendriller-deployment.tgz'));
  assert.equal(execFileSync('tar', ['-tzf', join(f.root, 'dist/tendriller-deployment.tgz')], { encoding: 'utf8' }).includes(old), false);
  rmSync(oldPath, { recursive: true });
  f.prepare();
  sealDeployment(f.root);
  assert.deepEqual(readFileSync(join(f.root, 'dist/tendriller-deployment.tgz')), archive);
  assert.equal(digest(readFileSync(join(f.root, 'dist/manifest.json'))), expectedHash);
  restoreDeployment(f.root, expectedHash);
  verifyRestoredDeployment(f.root, expectedHash);
  const { homeNodes, platformNodes } = await import('../release-home.ts');
  type HomeReleaseEntry = Parameters<typeof homeNodes>[0];
  type PlatformReleaseEntry = Parameters<typeof platformNodes>[0];
  const { releaseEntries } = await import('../release-channel.ts');
  const items = releaseEntries(readFileSync(join(f.root, 'dist/manifest.json')));
  const home = present(items.find(row => row.key === 'template/home')) as HomeReleaseEntry;
  const folder = join(f.root, 'server/public/_tendril/home-bundle');
  const nodes = await homeNodes(home, folder);
  assert.equal(nodes.at(-1)?.[0], home.treeRoot.slice(11));
  await assert.rejects(homeNodes({ ...home, treeRoot: 'cas:sha256-' + '0'.repeat(64) }, folder), /Wrong Home build/);
  const platformEntry = present(items.find(row => row.key === 'shell/tendriller-platform/files')) as PlatformReleaseEntry;
  const platformFile = join(f.root, 'server/public/_tendril/platform-manifest.json');
  const pNodes = await platformNodes(platformEntry, platformFile);
  assert.equal(pNodes.at(-1)?.[0], platformEntry.treeRoot.slice(11));
  await assert.rejects(platformNodes({ ...platformEntry, sha256: '0'.repeat(64) }, platformFile), /differs from the sealed candidate/);
  mkdirSync(oldPath, { recursive: true });
  writeFileSync(join(oldPath, 'stale.mjs'), 'injected after restore');
  assert.throws(() => verifyRestoredDeployment(f.root, expectedHash), /differ from the qualified bundle/);
  assert(manifest.artifacts.some(item => item.role === 'deployment'));
});

test('release requires the native factory and normal exact RTC dependency in the default session', t => {
  assert.throws(fixture(t, { nativeRtc: false }).prepare, /zero-native-build Chronolog session package/);
  assert.throws(fixture(t, { werift: '^0.27.0' }).prepare, /bundled or pinned werift@0.27.0/);
});

test('release rejects a stale deployment launcher in the served starter before sealing the kit', t => {
  const f = fixture(t);
  const directory = join(f.root, '.build/stale-deploy');
  for (const file of TUTORIAL_FILES) {
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    writeFileSync(join(directory, file), file === 'deploy/tendriller.service' ? 'stale launcher' : readFileSync(tutorialSource(f.root, file)));
  }
  execFileSync('tar', ['-czf', join(f.root, 'server/public/downloads/tendriller-first-app.tgz'), '-C', directory, ...TUTORIAL_FILES]);
  assert.throws(f.prepare, /Starter source is stale: deploy\/tendriller\.service/);
});

interface FakeSeaOptions {
  blob?: boolean;
  extra?: Record<string, string>;
  only?: string[];
  darwin?: Parameters<typeof adhocMachO>[0];
}

/** Stands in for the real executable build: one asset per pinned platform, shaped like the real ones (executable with the SEA fuse and blob, notices). */
const fakeSea = ({ blob = true, extra = {}, only, darwin }: FakeSeaOptions = {}) =>
  async (options: Parameters<typeof buildSeaAssets>[0]) => {
    const dist = present(options.dist);
    const version = present(options.version);
    const pin = readSeaNodePin();
    const platforms = [];
    for (const [platform, spec] of Object.entries(SEA_PLATFORMS)) {
      if (only && !only.includes(platform)) continue;
      const text = `${SEA_SENTINEL} ${blob ? 'NODE_SEA_BLOB' : ''} ${platform}`;
      // A darwin executable carries the ad-hoc signature macOS requires (here built from the format, as the verifier checks it).
      const executable = platform.startsWith('darwin-')
        ? adhocMachO({ cpu: platform.endsWith('arm64') ? 'arm64' : 'x64', text, ...(darwin ?? {}) })
        : Buffer.from(text);
      const asset = Buffer.from(packTarGz([
        { path: spec.executable, bytes: executable, mode: 0o755 },
        { path: 'THIRD_PARTY_NOTICES.txt', bytes: 'notices' },
        ...Object.entries(extra).map(([path, bytes]) => ({ path, bytes })),
      ]));
      const file = seaFile(version, platform);
      writeFileSync(join(dist, file), asset);
      platforms.push({
        role: seaRole(platform),
        file,
        sha256: digest(asset),
        size: asset.length,
        platform,
        executable: spec.executable,
        node: pin.version,
        runtimeBytes: 0,
      } satisfies SeaPlatformAsset);
    }
    return { node: pin.version, platforms };
  };

test('the release verifies its single-file executables as release roles built on the pinned Node', async t => {
  const f = fixture(t);
  const manifest = f.prepare();
  await assert.rejects(async () => verifyReleaseArtifacts(f.root, manifest, { requireSea: true }), /must carry the single-file executables/, 'a release without them is refused when they are required');
  const withSea = await addSeaArtifacts(f.root, { build: fakeSea() });
  assert.deepEqual(withSea.sea, { node: readSeaNodePin().version, platforms: Object.keys(SEA_PLATFORMS) });
  const roles = withSea.artifacts.map(item => item.role);
  for (const platform of Object.keys(SEA_PLATFORMS)) assert.ok(roles.includes(seaRole(platform)), `${platform} is a release role`);
  const sums = readFileSync(join(f.root, 'dist/SHA256SUMS'), 'utf8');
  for (const item of withSea.artifacts) assert.ok(sums.includes(`${item.sha256}  ${item.file}`), `${item.file} is in SHA256SUMS`);
  assert.deepEqual(verifyReleaseArtifacts(f.root, withSea as unknown as ReleaseManifest, { requireSea: true }), f.identity);
  assert.ok(!readdirSync(join(f.root, 'dist')).some(name => name === 'sea-manifest.json'), 'no bespoke manifest');
});

test('a tampered executable asset, a changed pin, a non-SEA binary or a missing platform fails release verification', async t => {
  const f = fixture(t);
  f.prepare();
  const manifest = await addSeaArtifacts(f.root, { build: fakeSea() });
  const verify = (value: typeof manifest) => verifyReleaseArtifacts(f.root, value as unknown as ReleaseManifest, { requireSea: true });
  verify(manifest);
  const item = present(manifest.artifacts.find(artifact => artifact.role === seaRole('linux-x64')));
  const path = join(f.root, 'dist', item.file);
  const original = readFileSync(path);
  writeFileSync(path, Buffer.concat([original, Buffer.from([0])]));
  assert.throws(() => verify(manifest), /does not match manifest/, 'a changed executable asset');
  writeFileSync(path, original);
  assert.throws(() => verify({ ...manifest, sea: { node: '22.0.0', platforms: manifest.sea?.platforms ?? [] } }), /pinned Node/, 'a different Node than the pin');
  assert.throws(() => verify({ ...manifest, sea: { node: manifest.sea?.node ?? '', platforms: (manifest.sea?.platforms ?? []).slice(1) } }), /exactly/, 'a missing platform');
  assert.throws(() => verify({ ...manifest, artifacts: manifest.artifacts.filter(artifact => artifact.role !== seaRole('win32-x64')) }), /win32-x64|exactly|complete/, 'a missing artifact');
  assert.throws(() => verify({ ...manifest, artifacts: manifest.artifacts.map(artifact => (artifact === item ? { ...artifact, file: 'other.tgz' } : artifact)) }), /sea-linux-x64/, 'a renamed asset');
});

test('an executable asset must hold the executable with the SEA fuse and blob and nothing else', async t => {
  const cases: [string, ReturnType<typeof fakeSea>, RegExp][] = [
    ['without the injected blob', fakeSea({ blob: false }), /not a Node single-executable/],
    ['with an extra file', fakeSea({ extra: { 'evil.sh': 'x' } }), /must hold exactly/],
  ];
  for (const [name, build, expected] of cases) {
    const f = fixture(t);
    f.prepare();
    const manifest = await addSeaArtifacts(f.root, { build });
    assert.throws(() => verifyReleaseArtifacts(f.root, manifest as unknown as ReleaseManifest, { requireSea: true }), expected, name);
  }
});

test('every darwin executable must carry a valid ad-hoc code signature that covers its pages', async t => {
  const cases: [string, Parameters<typeof adhocMachO>[0], RegExp][] = [
    ['unsigned after injection', { mutate: { body: body => { body.writeUInt32LE(0x1b, 32 + 72 + 72); } } }, /no valid ad-hoc code signature.*exactly one/],
    ['a page changed after signing', { mutate: { directory: directory => { directory[directory.readUInt32BE(16)] ^= 1; } } }, /does not match its signed hash/],
    ['not ad hoc', { flags: 0 }, /not ad hoc/],
  ];
  for (const [name, darwin, expected] of cases) {
    const f = fixture(t);
    f.prepare();
    const manifest = await addSeaArtifacts(f.root, { build: fakeSea({ darwin }) });
    assert.throws(() => verifyReleaseArtifacts(f.root, manifest as unknown as ReleaseManifest, { requireSea: true }), expected, name);
  }
});
