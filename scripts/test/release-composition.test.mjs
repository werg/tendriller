import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { present } from './helpers/present.mjs';
import { prepareRelease, REQUIRED_KIT_EXPORTS, REQUIRED_SDK_EXPORTS, sourceIdentity, verifyReleaseArtifacts } from '../release-composition.mjs';
import { runtimeManifest } from '../runtime-manifest.mjs';
import { TUTORIAL_FILES, tutorialSource, copyTutorialSources } from '../onboarding.mjs';
import { REVIEW_FIXTURE_FILES } from '../review/fixture.mjs';
import { packTarGz } from '../../contract/archive.mjs';
import { addSeaArtifacts } from '../release-sea.mjs';
import { SEA_PLATFORMS, readSeaNodePin } from '../sea-node-pin.mjs';
import { SEA_SENTINEL, seaFile, seaRole } from '../sea.mjs';
import { adhocMachO } from './helpers/macho.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

function fixture(t, { sessionDirty = false, sqlEngines = [], nativeRtc = true, werift = '0.27.0',
  compiledSource = null, corruptSessionBinding = false, sessionProof = {} } = {}) {
  const root = tempDir(t, 'composition-test-');
  for (const directory of ['dist', '.build', 'server/public/downloads', 'docs/tutorial']) mkdirSync(join(root, directory), { recursive: true });
  const version = '1.2.3', contract = 3;
  writeFileSync(join(root, '.gitignore'), 'node_modules/@tendriller/kit\ndist/\n.build/\nserver/public/\nserver/src/runtime-release.json\n');
  writeJson(join(root, 'package.json'), { version, devDependencies: { '@chronolog/peer-session': 'file:session.tgz', '@chronolog/pack': 'file:pack.tgz' } });
  const name = '@chronolog/wasm-os', resolved = 'file:os.tgz';
  writeJson(join(root, 'package-lock.json'), { packages: { '': { devDependencies: { [name]: resolved } },
    ['node_modules/' + name]: { resolved, version: '0.7.0', integrity: 'sha512-' + 'A'.repeat(86) + '==' } } });
  for (const file of TUTORIAL_FILES) {
    mkdirSync(dirname(tutorialSource(root, file)), { recursive: true });
    writeFileSync(tutorialSource(root, file), `fixture ${file}\n`);
  }
  const chronolog = { repository: 'werg/chronolog', source: 'a'.repeat(40), sourceTree: 'b'.repeat(40),
    dirty: false, profile: 'chronolog-interpretation-v1' };
  const sessionSource = 'export const session = true;';
  const archivedSession = { ...chronolog, format: 'chronolog-peer-session-package/v3', dirty: sessionDirty,
    zeroNativeBuild: sqlEngines.length === 0 && nativeRtc, ...sessionProof, sha256: { 'index.mjs': digest(sessionSource) } };
  // The session the engine's Worker was compiled from: the archived one unless a test selects another checkpoint.
  const compiledSession = compiledSource ? { ...archivedSession, source: compiledSource } : archivedSession;
  const sessionInputs = { provenanceSha256: corruptSessionBinding ? '0'.repeat(64) : digest(JSON.stringify(compiledSession)), files: compiledSession.sha256 };
  const pack = (name, files, destination) => {
    const directory = join(root, '.build', name);
    rmSync(directory, { recursive: true, force: true });
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(directory, 'package', file)), { recursive: true });
      writeFileSync(join(directory, 'package', file), typeof content === 'string' ? content : JSON.stringify(content));
    }
    execFileSync('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-czf', destination, '-C', directory, 'package']);
  };
  pack('pack', { 'package.json': { name: '@chronolog/pack' }, 'provenance.json': chronolog }, join(root, 'pack.tgz'));
  pack('session', { 'package.json': { name: '@chronolog/peer-session', dependencies: { werift }, exports: Object.fromEntries(['.', './native', './browser', './worker', './kernel', './webrtc', './webrtc-native'].map(key => [key, './index.mjs'])) },
    'index.mjs': sessionSource, 'provenance.json': archivedSession }, join(root, 'session.tgz'));
  // Copy only the enumerated public plugin sources: the authoritative review fixture list plus the manifest files.
  // Nothing is wildcard-copied, so private device state or generated data can never enter the ZIP inventory.
  for (const source of [...['plugin.json', 'mcp.json', 'skills/connect-tendriller/SKILL.md'].map(file => `plugin/${file}`),
    ...REVIEW_FIXTURE_FILES.map(([, file]) => file)]) {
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
    format: 'tendriller-home-bundle/v1', sourceCommit: identity.source, version, treeRoot: 'cas:sha256-2d1351d8beb559d6d93c83d3ea00385003f2899be0590f0e5eeeab9829d8c229',
    files: [{ path: 'index.html', size: 4, sha256: digest('Home') }],
  });
  const runtime = runtimeManifest({ version, contract, assets: [], resources: [] });
  const metadata = name => ({ name, version, type: 'module', tendriller: { contract } });
  const files = {
    sdk: { 'package.json': { ...metadata('@tendriller/core'), exports: Object.fromEntries(REQUIRED_SDK_EXPORTS.map(key => [key, './index.mjs'])) }, 'index.mjs': 'export const sdk = true;' },
    runtime: { 'package.json': { ...metadata('@tendriller/runtime'), tendriller: { contract, runtime: runtime.id },
      exports: { './kernel': './index.mjs', './voice': './index.mjs', './manifest': './assets/manifest.json' } },
      'index.mjs': 'export const runtime = true;', 'assets/manifest.json': runtime },
    engine: { 'package.json': { ...metadata('@tendriller/engine'), exports: { '.': './index.mjs', './provenance': './provenance.json', './session-provenance': './session-provenance.json' } },
      'index.mjs': 'export const engine = true;',
      'provenance.json': { ...identity, files: { 'index.mjs': digest('export const engine = true;'),
        'session-provenance.json': digest(JSON.stringify(compiledSession)),
        'session-inputs.json': digest(JSON.stringify(sessionInputs)) } },
      'session-provenance.json': compiledSession, 'session-inputs.json': sessionInputs },
    tools: { 'package.json': { ...metadata('@tendriller/tools'), tendriller: { contract, runtime: runtime.id },
      bin: { tendril: 'bin/tendril.mjs' }, engines: { node: '>=24' },
      exports: { './pack': './index.mjs', './session': './index.mjs', './preview': './index.mjs' } }, 'index.mjs': 'export const tools = true;',
      'bin/tendril.mjs': '#!/usr/bin/env node\n' },
    kit: { 'package.json': { ...metadata('@tendriller/kit'), peerDependencies: { '@tendriller/core': version },
      exports: Object.fromEntries(REQUIRED_KIT_EXPORTS.map(key => [key, './index.mjs'])) }, 'index.mjs': 'export const kit = true;' },
  };
  const artifact = role => {
    const file = `tendriller-${role}-${version}.tgz`, bytes = readFileSync(join(root, 'dist', file));
    return { file, sha256: digest(bytes), size: bytes.length };
  };
  const packAll = () => {
    for (const [role, content] of Object.entries(files)) pack(role, content, join(root, 'dist', `tendriller-${role}-${version}.tgz`));
    writeJson(join(root, 'dist/provenance.json'), { ...identity, artifacts: ['sdk', 'runtime', 'engine', 'kit'].map(artifact) });
    writeJson(join(root, 'dist/tools-manifest.json'), { version, contract, runtime: runtime.id,
      source_commit: identity.source, source_tree: identity.sourceTree, dirty: false, artifacts: [artifact('tools')] });
  };
  packAll();
  const starterSources = join(root, '.build/starter-source');
  copyTutorialSources(root, starterSources);
  execFileSync('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-czf',
    join(root, 'server/public/downloads/tendriller-first-app.tgz'), '-C', starterSources, ...TUTORIAL_FILES]);
  return { root, version, contract, identity, runtime, files, packAll, prepare: () => prepareRelease({ root, version, contract }),
    editProof(name, changes) { const path = join(root, 'dist', name); writeJson(path, { ...readJson(path), ...changes }); } };
}

test('universal first-app kit selects its single portable exact graph for both events and SQL', t => {
  const f = fixture(t), manifest = f.prepare();
  const composition = readJson(join(f.root, 'dist/composition.json'));
  assert.deepEqual(composition.profiles.sql, { session: 'session', packages: ['sdk', 'kit', 'tools', 'session'] });
  assert.deepEqual(composition.profiles.events, composition.profiles.sql);
  assert.equal(manifest.first_apps, undefined);
  const archive = join(f.root, 'dist', manifest.first_app.file);
  const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(JSON.parse(execFileSync('tar', ['-xOf', archive, 'first-app-profile.json'])), { profile: 'universal', ...composition.profiles.events });
  // The kit records what it owns so workspace upgrade never deletes or overwrites application files (#159).
  const kitFiles = JSON.parse(execFileSync('tar', ['-xOf', archive, 'kit-files.json']));
  assert.equal(kitFiles.format, 'tendriller-kit-files-v1');
  assert.equal(kitFiles.compositionId, composition.id);
  assert.deepEqual(Object.keys(kitFiles.files), [...TUTORIAL_FILES].sort());
  for (const file of ['setup.mjs', 'templates/notes/page.mjs', 'consumers/codex-queue.mjs'])
    assert.equal(kitFiles.files[file], digest(execFileSync('tar', ['-xOf', archive, file])));
  const selected = composition.components.filter(item => composition.profiles.events.packages.includes(item.role));
  assert.deepEqual(entries.filter(name => name.startsWith('packages/') && name.endsWith('.tgz')).sort(), selected.map(item => `packages/${item.file}`).sort());
  for (const item of selected) assert.equal(digest(execFileSync('tar', ['-xOf', archive, `packages/${item.file}`])), item.sha256);
  assert(!entries.some(name => name.includes('sql/engine/')));
  assert.equal(manifest.first_app.profile, 'universal');
  assert.deepEqual(verifyReleaseArtifacts(f.root, manifest), f.identity);
  assert.throws(() => verifyReleaseArtifacts(f.root, { ...manifest,
    chronolog: { ...manifest.chronolog, packSha256: '0'.repeat(64) } }), /Chronolog pins differ/);
});

for (const [name, sessionProof] of [['dirty', { dirty: true }], ['source', { source: 'not-a-commit' }],
  ['tree', { sourceTree: 'not-a-tree' }], ['native build', { zeroNativeBuild: false }],
  ['v1 profile', { profile: 'chronolog-crdt-v1' }]])
  test(`release rejects session ${name} evidence`, t => assert.throws(fixture(t, { sessionProof }).prepare));

test('release rejects a session archive other than the one its Worker was compiled from', t => {
  const f = fixture(t, { compiledSource: 'c'.repeat(40) });
  assert.throws(f.prepare, /exactly match the Chronolog session compiled into the Worker/);
});

test('release rejects a changed session build binding even with matching outer archive hashes', t => {
  const f = fixture(t, { corruptSessionBinding: true });
  assert.throws(f.prepare, /exact Chronolog session bytes/);
});

test('release identity binds actual package bytes, starter, companion and complete install archive deterministically', t => {
  const f = fixture(t), manifest = f.prepare();
  const composition = readJson(join(f.root, 'dist/composition.json'));
  const { id, ...body } = composition;
  assert.equal(id, digest(JSON.stringify(body)));
  assert.equal(manifest.composition.id, id);
  assert.deepEqual(composition.components.map(item => item.role), ['sdk', 'runtime', 'engine', 'tools', 'kit', 'session', 'starter']);
  assert.equal(composition.core.source, f.identity.source);
  assert.equal(composition.chronolog.session.source, 'a'.repeat(40));
  const archive = join(f.root, 'dist', manifest.first_app.file);
  for (const file of TUTORIAL_FILES)
    assert.equal(execFileSync('tar', ['-xOf', archive, file]).toString(), readFileSync(tutorialSource(f.root, file), 'utf8'));
  for (const component of composition.components.filter(item => ['sdk', 'kit', 'tools', 'session'].includes(item.role)))
    assert.equal(digest(execFileSync('tar', ['-xOf', archive, `packages/${component.file}`])), component.sha256);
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
  f.packAll(); f.editProof('provenance.json', { source: 'c'.repeat(40) });
  assert.throws(f.prepare, /Core provenance does not match/);
  f.packAll(); f.editProof('tools-manifest.json', { source_tree: 'd'.repeat(40) });
  assert.throws(f.prepare, /Tools provenance does not match/);
  f.packAll(); f.editProof('tools-manifest.json', { dirty: true });
  assert.throws(f.prepare, /Tools provenance must identify a clean/);
});

test('release rejects changed archives even when their version labels still match', t => {
  const f = fixture(t), path = join(f.root, 'dist/tendriller-sdk-1.2.3.tgz');
  writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from('changed')]));
  assert.throws(f.prepare, /does not match recorded artifact bytes/);
});

test('release inspects packed advertised exports and their targets', t => {
  const f = fixture(t);
  delete f.files.sdk['package.json'].exports['./schema']; f.packAll();
  assert.throws(f.prepare, /SDK is missing an advertised public export/);
  Object.assign(f.files.sdk['package.json'].exports, { './schema': { types: './index.mjs' } }); f.packAll();
  assert.throws(f.prepare, /SDK is missing an advertised public export/);
  f.files.sdk['package.json'].exports['./schema'] = './missing.mjs'; f.packAll();
  assert.throws(f.prepare, /SDK export points to an unpackaged file/);
});

test('release rejects tools built against a different runtime', t => {
  const f = fixture(t);
  f.files.tools['package.json'].tendriller.runtime = 'e'.repeat(64); f.packAll();
  assert.throws(f.prepare, /Packed runtime and tools identities must match/);
});

test('release verifies actual runtime asset bytes against their content-addressed metadata', t => {
  const f = fixture(t);
  const runtime = runtimeManifest({ version: f.version, contract: f.contract,
    assets: [{ path: 'index.mjs', sha256: digest('original'), size: 8 }], resources: [] });
  f.files.runtime['assets/manifest.json'] = runtime;
  f.files.runtime['assets/index.mjs'] = 'changed!';
  f.packAll();
  assert.throws(f.prepare, /Packed runtime asset does not match/);
});

test('release rejects a stale served starter even with a matching core version', t => {
  const f = fixture(t), directory = join(f.root, '.build/stale');
  mkdirSync(directory);
  for (const file of TUTORIAL_FILES) {
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    writeFileSync(join(directory, file), file === 'templates/notes/domain.mjs' ? 'stale' : readFileSync(tutorialSource(f.root, file)));
  }
  execFileSync('tar', ['-czf', join(f.root, 'server/public/downloads/tendriller-first-app.tgz'), '-C', directory, ...TUTORIAL_FILES]);
  assert.throws(f.prepare, /Starter source is stale: templates\/notes\/domain\.mjs/);
});

test('first-app composition rejects dirty or non-zero-native-build companion packages', t => {
  assert.throws(fixture(t, { sessionDirty: true }).prepare, /Chronolog session dependency must identify a clean/);
  assert.throws(fixture(t, { sqlEngines: ['native'] }).prepare, /zero-native-build Chronolog session package/);
});

test('different package bytes produce a different complete composition identity', t => {
  const f = fixture(t), original = f.prepare().composition.id;
  f.files.tools['index.mjs'] += '\nexport const changed = true;'; f.packAll();
  assert.notEqual(f.prepare().composition.id, original);
});

const runtimeRecord = JSON.stringify({ osImages: ['a'.repeat(64), 'b'.repeat(64)], osImageBuilds: ['c'.repeat(64)] });

test('deployment sealing restores all qualified bytes and rejects tampering and extra served files', async t => {
  const { sealDeployment, restoreDeployment, verifyRestoredDeployment } = await import('../deployment-bundle.mjs');
  const f = fixture(t);
  f.prepare();
  for (const path of ['dist/engine', 'dist/runtime', 'dist/sdk', 'dist/kit', 'dist/tools']) {
    mkdirSync(join(f.root, path), { recursive: true });
    writeFileSync(join(f.root, path, 'qualified.mjs'), `exact ${path} bytes`);
  }
  mkdirSync(join(f.root, 'server/src'), { recursive: true });
  writeFileSync(join(f.root, 'server/src/runtime-release.json'), runtimeRecord);
  const manifest = sealDeployment(f.root);
  assert.equal(manifest.os.archives[0].version, '0.7.0');
  assert.equal(manifest.os.images['wasm-eh-v1'], 'b'.repeat(64));
  const expectedHash = digest(readFileSync(join(f.root, 'dist/manifest.json')));
  assert.equal(manifest.artifacts.at(-1).role, 'deployment');
  verifyReleaseArtifacts(f.root, manifest);
  writeFileSync(join(f.root, 'server/public/stale.html'), 'unqualified');
  assert.throws(() => verifyRestoredDeployment(f.root, expectedHash), /differ from the qualified bundle/);
  rmSync(join(f.root, 'dist/engine'), { recursive: true });
  rmSync(join(f.root, 'server/src/runtime-release.json'));
  restoreDeployment(f.root, expectedHash);
  // Source-bundled Workers import this gitignored build output after a restore without a build.
  assert.equal(readFileSync(join(f.root, 'server/src/runtime-release.json'), 'utf8'), runtimeRecord);
  verifyRestoredDeployment(f.root, expectedHash);
  const runtimePath = join(f.root, 'server/src/runtime-release.json');
  writeFileSync(runtimePath, runtimeRecord.replace('a'.repeat(64), 'd'.repeat(64)));
  assert.throws(() => verifyRestoredDeployment(f.root, expectedHash), /Restored OS differs/);
  writeFileSync(runtimePath, runtimeRecord);
  assert.equal(readFileSync(join(f.root, 'dist/engine/qualified.mjs'), 'utf8'), 'exact dist/engine bytes');
  assert.throws(() => readFileSync(join(f.root, 'server/public/stale.html')), /ENOENT/);
  assert.throws(() => restoreDeployment(f.root, '0'.repeat(64)), /manifest SHA-256 mismatch/);
  writeFileSync(join(f.root, 'dist/tendriller-deployment.tgz'), 'tampered');
  assert.throws(() => restoreDeployment(f.root, expectedHash), /does not match manifest/);
});

test('release URLs are source qualified even when package version is unchanged', t => {
  const f = fixture(t), manifest = f.prepare();
  for (const item of manifest.artifacts)
    assert.equal(item.url, `https://github.com/werg/tendriller/releases/download/source-${f.identity.source}/${item.file}`);
});

test('publication verification rejects version-derived URLs even with unchanged artifact bytes', t => {
  const f = fixture(t), manifest = f.prepare();
  manifest.artifacts[0].url = `https://github.com/werg/tendriller/releases/download/v${f.version}/${manifest.artifacts[0].file}`;
  assert.throws(() => verifyReleaseArtifacts(f.root, manifest), /canonical source-qualified URLs/);
});

test('source-qualified graph carries the current plugin guidance and detects ZIP tampering', t => {
  const f = fixture(t), manifest = f.prepare();
  const plugin = manifest.artifacts.find(item => item.role === 'plugin');
  assert.equal(plugin.file, 'tendriller-chatgpt-plugin.zip');
  assert.equal(plugin.type, 'application/zip');
  assert.equal(plugin.url, `https://github.com/werg/tendriller/releases/download/source-${f.identity.source}/${plugin.file}`);
  const skill = 'skills/connect-tendriller/SKILL.md';
  assert.deepEqual(execFileSync('unzip', ['-p', join(f.root, 'dist', plugin.file), skill]),
    readFileSync(join(f.root, 'plugin', skill)));
  assert.deepEqual(execFileSync('unzip', ['-Z1', join(f.root, 'dist', plugin.file)], { encoding: 'utf8' }).trim().split('\n'),
    ['review/review-app.mjs', 'review/review-domain.mjs',
      'review/review-local.mjs', 'review/review-agent.mjs', 'review/review-setup.mjs', 'review/review-page.mjs',
      'review/review-worker.mjs', 'review/review-index.html',
      'review/support/participant-lifecycle.mjs', 'review/support/native-page.mjs', 'review/support/helpers/native-jets.mjs', 'review/native-page.mjs', 'review/helpers/native-jets.mjs',
      'review/support/page-worker.mjs', 'review/support/lazy-counters.mjs', 'review/support/demand-worker.mjs', 'review/support/demand.mjs', 'review/support/demand-session.mjs', 'review/support/no-compiler.mjs', 'review/support/boot-fetch.mjs', 'review/support/prepare-host.mjs',
      'review/support/publish.mjs', 'review/support/helpers/public-links.mjs', 'review/support/page-data.mjs', 'review/support/page-api.mjs',
      'review/support/browser-profile.mjs', 'review/connection.mjs', 'review/support/devices-view.mjs', 'review/support/name-line.mjs', 'review/support/member-names.mjs', 'review/helpers/member-names.mjs', 'review/support/agent-asks-view.mjs', 'review/support/access-feedback.mjs', 'review/ui/design.mjs', 'review/ui/foundation.mjs', 'review/helpers/presence.mjs', 'review/helpers/router.mjs',
      'review/support/passkey.mjs', 'review/support/hosted-mcp.mjs',
      'plugin.json', 'mcp.json', 'assets/icon.png', skill]);
  assert.deepEqual(execFileSync('unzip', ['-p', join(f.root,'dist',plugin.file), 'review/support/participant-lifecycle.mjs']), readFileSync(join(f.root,'docs/tutorial/shared/participant-lifecycle.mjs')));
  writeFileSync(join(f.root, 'dist', plugin.file), 'stale or altered guidance');
  assert.throws(() => verifyReleaseArtifacts(f.root, manifest), /does not match manifest/);
});


test('plugin ZIP identity is independent of checkout file permissions', async t => {
  const { buildPlugin } = await import('../../plugin/build.mjs');
  const f=fixture(t), first=join(f.root,'dist/plugin-first.zip'), second=join(f.root,'dist/plugin-second.zip');
  const skill=join(f.root,'plugin/skills/connect-tendriller/SKILL.md');
  chmodSync(skill,0o664);buildPlugin(f.root,first);chmodSync(skill,0o644);buildPlugin(f.root,second);
  assert.deepEqual(readFileSync(first),readFileSync(second));
});

test('sealing omits development runtime residue while restored-graph checks reject any extra bytes', async t => {
  const { sealDeployment, restoreDeployment, verifyRestoredDeployment } = await import('../deployment-bundle.mjs');
  const f=fixture(t);f.prepare();
  for(const path of ['dist/engine','dist/runtime','dist/sdk','dist/kit','dist/tools']) {mkdirSync(join(f.root,path),{recursive:true});writeFileSync(join(f.root,path,'bytes.mjs'),'qualified');}
  mkdirSync(join(f.root,'server/src'),{recursive:true});writeFileSync(join(f.root,'server/src/runtime-release.json'),runtimeRecord);
  const old='f'.repeat(64), oldPath=join(f.root,'server/public/_tendril/runtime',old);
  mkdirSync(oldPath,{recursive:true});writeFileSync(join(oldPath,'stale.mjs'),'previous immutable runtime');
  const manifest=sealDeployment(f.root), expectedHash=digest(readFileSync(join(f.root,'dist/manifest.json')));
  const archive=readFileSync(join(f.root,'dist/tendriller-deployment.tgz'));
  assert.equal(execFileSync('tar',['-tzf',join(f.root,'dist/tendriller-deployment.tgz')],{encoding:'utf8'}).includes(old),false);
  rmSync(oldPath,{recursive:true}); f.prepare();sealDeployment(f.root);
  assert.deepEqual(readFileSync(join(f.root,'dist/tendriller-deployment.tgz')),archive);
  assert.equal(digest(readFileSync(join(f.root,'dist/manifest.json'))),expectedHash);
  restoreDeployment(f.root,expectedHash);verifyRestoredDeployment(f.root,expectedHash);
  const { homeNodes } = await import('../release-home.mjs');
  const { releaseEntries } = await import('../release-channel.mjs');
  const items = releaseEntries(readFileSync(join(f.root,'dist/manifest.json')));
  const home = items.find(row => row.key === 'template/home');
  const folder = join(f.root,'server/public/_tendril/home-bundle');
  const nodes = await homeNodes(home, folder);
  assert.equal(nodes.at(-1)[0], home.treeRoot.slice(11));
  await assert.rejects(homeNodes({ ...home, treeRoot: 'cas:sha256-' + '0'.repeat(64) },folder), /Wrong Home build/);
  mkdirSync(oldPath,{recursive:true});writeFileSync(join(oldPath,'stale.mjs'),'injected after restore');
  assert.throws(()=>verifyRestoredDeployment(f.root,expectedHash),/differ from the qualified bundle/);
  assert(manifest.artifacts.some(item=>item.role==='deployment'));
});


test('release requires the native factory and normal exact RTC dependency in the default session', t => {
  assert.throws(fixture(t, { nativeRtc: false }).prepare, /zero-native-build Chronolog session package/);
  assert.throws(fixture(t, { werift: '^0.27.0' }).prepare, /bundled or pinned werift@0.27.0/);
});


test('release rejects a stale deployment launcher in the served starter before sealing the kit', t => {
  const f = fixture(t), directory = join(f.root, '.build/stale-deploy');
  for (const file of TUTORIAL_FILES) {
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    writeFileSync(join(directory, file), file === 'deploy/tendriller.service' ? 'stale launcher' : readFileSync(tutorialSource(f.root, file)));
  }
  execFileSync('tar', ['-czf', join(f.root, 'server/public/downloads/tendriller-first-app.tgz'), '-C', directory, ...TUTORIAL_FILES]);
  assert.throws(f.prepare, /Starter source is stale: deploy\/tendriller\.service/);
});

/** Stands in for the real executable build: one asset per pinned platform, shaped like the real ones (executable with the SEA fuse and blob, notices). */
const fakeSea = (/** @type {{ blob?: boolean, extra?: Record<string, string>, only?: string[], darwin?: Parameters<typeof adhocMachO>[0] }} */ { blob = true, extra = {}, only, darwin } = {}) =>
  /** @param {Parameters<typeof import('../sea.mjs').buildSeaAssets>[0]} options */
  async options => {
  const dist = present(options.dist), version = present(options.version);
  const pin = readSeaNodePin(), platforms = [];
  for (const [platform, spec] of Object.entries(SEA_PLATFORMS)) {
    if (only && !only.includes(platform)) continue;
    const text = `${SEA_SENTINEL} ${blob ? 'NODE_SEA_BLOB' : ''} ${platform}`;
    // A darwin executable carries the ad-hoc signature macOS requires (here built from the format, as the verifier checks it).
    const executable = platform.startsWith('darwin-') ? adhocMachO({ cpu: platform.endsWith('arm64') ? 'arm64' : 'x64', text, ...(darwin ?? {}) }) : Buffer.from(text);
    const asset = Buffer.from(packTarGz([{ path: spec.executable, bytes: executable, mode: 0o755 }, { path: 'THIRD_PARTY_NOTICES.txt', bytes: 'notices' }, ...Object.entries(extra).map(([path, bytes]) => ({ path, bytes }))]));
    const file = seaFile(version, platform);
    writeFileSync(join(dist, file), asset);
    platforms.push({ role: seaRole(platform), file, sha256: digest(asset), size: asset.length, platform, executable: spec.executable });
  }
  return { node: pin.version, platforms };
};

test('the release verifies its single-file executables as release roles built on the pinned Node', async t => {
  const f = fixture(t), manifest = f.prepare();
  await assert.rejects(async () => verifyReleaseArtifacts(f.root, manifest, { requireSea: true }), /must carry the single-file executables/, 'a release without them is refused when they are required');
  const withSea = await addSeaArtifacts(f.root, { build: fakeSea() });
  assert.deepEqual(withSea.sea, { node: readSeaNodePin().version, platforms: Object.keys(SEA_PLATFORMS) });
  const roles = withSea.artifacts.map(item => item.role);
  for (const platform of Object.keys(SEA_PLATFORMS)) assert.ok(roles.includes(seaRole(platform)), `${platform} is a release role`);
  const sums = readFileSync(join(f.root, 'dist/SHA256SUMS'), 'utf8');
  for (const item of withSea.artifacts) assert.ok(sums.includes(`${item.sha256}  ${item.file}`), `${item.file} is in SHA256SUMS`);
  assert.deepEqual(verifyReleaseArtifacts(f.root, withSea, { requireSea: true }), f.identity);
  assert.ok(!readdirSync(join(f.root, 'dist')).some(name => name === 'sea-manifest.json'), 'no bespoke manifest');
});

test('a tampered executable asset, a changed pin, a non-SEA binary or a missing platform fails release verification', async t => {
  const f = fixture(t); f.prepare();
  const manifest = await addSeaArtifacts(f.root, { build: fakeSea() });
  const verify = value => verifyReleaseArtifacts(f.root, value, { requireSea: true });
  verify(manifest);
  const item = manifest.artifacts.find(artifact => artifact.role === seaRole('linux-x64')), path = join(f.root, 'dist', item.file), original = readFileSync(path);
  writeFileSync(path, Buffer.concat([original, Buffer.from([0])]));
  assert.throws(() => verify(manifest), /does not match manifest/, 'a changed executable asset');
  writeFileSync(path, original);
  assert.throws(() => verify({ ...manifest, sea: { ...manifest.sea, node: '22.0.0' } }), /pinned Node/, 'a different Node than the pin');
  assert.throws(() => verify({ ...manifest, sea: { ...manifest.sea, platforms: manifest.sea.platforms.slice(1) } }), /exactly/, 'a missing platform');
  assert.throws(() => verify({ ...manifest, artifacts: manifest.artifacts.filter(artifact => artifact.role !== seaRole('win32-x64')) }), /win32-x64|exactly|complete/, 'a missing artifact');
  assert.throws(() => verify({ ...manifest, artifacts: manifest.artifacts.map(artifact => artifact === item ? { ...artifact, file: 'other.tgz' } : artifact) }), /sea-linux-x64/, 'a renamed asset');
});

test('an executable asset must hold the executable with the SEA fuse and blob and nothing else', async t => {
  for (const [name, build, expected] of /** @type {[string, ReturnType<typeof fakeSea>, RegExp][]} */ ([['without the injected blob', fakeSea({ blob: false }), /not a Node single-executable/], ['with an extra file', fakeSea({ extra: { 'evil.sh': 'x' } }), /must hold exactly/]])) {
    const f = fixture(t); f.prepare();
    const manifest = await addSeaArtifacts(f.root, { build });
    assert.throws(() => verifyReleaseArtifacts(f.root, manifest, { requireSea: true }), expected, name);
  }
});

test('every darwin executable must carry a valid ad-hoc code signature that covers its pages', async t => {
  for (const [name, darwin, expected] of /** @type {[string, Parameters<typeof adhocMachO>[0], RegExp][]} */ ([['unsigned after injection', { mutate: { body: body => body.writeUInt32LE(0x1b, 32 + 72 + 72) } }, /no valid ad-hoc code signature.*exactly one/],
    ['a page changed after signing', { mutate: { directory: directory => { directory[directory.readUInt32BE(16)] ^= 1; } } }, /does not match its signed hash/],
    ['not ad hoc', { flags: 0 }, /not ad hoc/]])) {
    const f = fixture(t); f.prepare();
    const manifest = await addSeaArtifacts(f.root, { build: fakeSea({ darwin }) });
    assert.throws(() => verifyReleaseArtifacts(f.root, manifest, { requireSea: true }), expected, name);
  }
});
