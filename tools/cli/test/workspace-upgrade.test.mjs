import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describeWorkspace, upgradeWorkspace, verifyWorkspaceComposition } from '../lib/workspace.mjs';
import { ownedTempDir, tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';
import { carrying } from '../../../scripts/test/helpers/present.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function makeFakeTarball(dir, filename, pkgJson, extraFiles = {}) {
  const stage = ownedTempDir('tgz-stage-');
  try {
    const pkgDir = join(stage, 'package');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(join(pkgDir, 'package.json'), JSON.stringify(pkgJson, null, 2) + '\n');
    for (const [name, content] of Object.entries(extraFiles)) {
      await writeFile(join(pkgDir, name), content);
    }
    const out = join(dir, filename);
    execFileSync('tar', ['-czf', out, '-C', stage, 'package']);
    const bytes = await readFile(out);
    return { file: filename, sha256: sha256(bytes), size: bytes.length };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function buildFakeKit(dir, { version = '0.3.0-rc.17', sourceCommit, runtimeId, marker, files = {}, manifest = false, extra = [] }) {
  await mkdir(join(dir, 'packages'), { recursive: true });
  const sdk = await makeFakeTarball(join(dir, 'packages'), `tendriller-sdk-${version}.tgz`, {
    name: '@tendriller/core',
    version,
    type: 'module',
    tendriller: { contract: 3, sourceCommit },
  }, { 'index.mjs': `export const marker = ${JSON.stringify(marker)};\n` });
  const tools = await makeFakeTarball(join(dir, 'packages'), `tendriller-tools-${version}.tgz`, {
    name: '@tendriller/tools',
    version,
    type: 'module',
    tendriller: { contract: 3, runtime: runtimeId, sourceCommit },
  }, { 'index.mjs': `export const marker = ${JSON.stringify(marker)};\n` });

  const body = {
    format: 'tendriller-release-composition-v1',
    version,
    contract: 3,
    core: { repository: 'werg/tendriller', source: sourceCommit, sourceTree: sourceCommit, dirty: false },
    runtime: runtimeId,
    profiles: { events: { session: 'tools', packages: ['sdk', 'tools'] } },
    components: [
      { role: 'sdk', ...sdk },
      { role: 'tools', ...tools },
      ...await Promise.all(extra.map(async ([role, file, pkgJson]) => ({ role, ...await makeFakeTarball(join(dir, 'packages'), file, pkgJson) }))),
    ],
  };
  const composition = { ...body, id: sha256(Buffer.from(JSON.stringify(body))) };
  await writeFile(join(dir, 'composition.json'), JSON.stringify(composition, null, 2) + '\n');
  await writeFile(join(dir, 'first-app-profile.json'), JSON.stringify({ profile: 'events', packages: ['sdk', 'tools'] }, null, 2) + '\n');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  if (manifest) {
    await writeFile(join(dir, 'kit-files.json'), JSON.stringify({ format: 'tendriller-kit-files-v1', compositionId: composition.id,
      files: Object.fromEntries(Object.entries(files).map(([path, content]) => [path, sha256(Buffer.from(content))])) }, null, 2) + '\n');
  }
  return composition;
}

test('upgradeWorkspace catches stale same-version lockfiles, cleanly regenerates package-lock.json, and preserves private state', async t => {
  const work = ownedTempDir('ws-upgrade-');
  const kitOldDir = ownedTempDir('kit-old-');
  const kitNewDir = ownedTempDir('kit-new-');
  t.after(async () => {
    await rm(work, { recursive: true, force: true });
    await rm(kitOldDir, { recursive: true, force: true });
    await rm(kitNewDir, { recursive: true, force: true });
  });

  const oldCommit = '1'.repeat(40);
  const newCommit = '2'.repeat(40);
  const oldRuntime = 'a'.repeat(64);
  const newRuntime = 'b'.repeat(64);

  await buildFakeKit(kitOldDir, { version: '0.3.0-rc.17', sourceCommit: oldCommit, runtimeId: oldRuntime, marker: 'old-release' });
  const newComp = await buildFakeKit(kitNewDir, { version: '0.3.0-rc.17', sourceCommit: newCommit, runtimeId: newRuntime, marker: 'new-release' });

  // Private workspace state and authored pages must survive untouched.
  await mkdir(join(work, '.tendriller/agent'), { recursive: true });
  await writeFile(join(work, '.tendriller/agent/credential.json'), '{"secret":"keep"}');
  await mkdir(join(work, 'pages/notes'), { recursive: true });
  await writeFile(join(work, 'pages/notes/domain.mjs'), 'export const keep = true;\n');

  // Initial install from old kit (version 0.3.0-rc.17).
  const first = carrying(await upgradeWorkspace(work, { kit: kitOldDir }), 'upgraded', 'sourceCommit');
  assert.equal(first.upgraded, true);
  assert.equal(first.sourceCommit, oldCommit);
  assert.match(await readFile(join(work, 'node_modules/@tendriller/tools/index.mjs'), 'utf8'), /old-release/);

  // Reproduce #143: overwrite packages/ and composition.json with the NEW same-version kit WITHOUT regenerating package-lock.json.
  await writeFile(join(work, 'composition.json'), await readFile(join(kitNewDir, 'composition.json')));
  await writeFile(join(work, 'packages/tendriller-sdk-0.3.0-rc.17.tgz'), await readFile(join(kitNewDir, 'packages/tendriller-sdk-0.3.0-rc.17.tgz')));
  await writeFile(join(work, 'packages/tendriller-tools-0.3.0-rc.17.tgz'), await readFile(join(kitNewDir, 'packages/tendriller-tools-0.3.0-rc.17.tgz')));

  const staleCheck = await verifyWorkspaceComposition(work, { requireInstalled: true });
  assert.equal(staleCheck.ok, false, 'verifyWorkspaceComposition must catch stale lockfile & installed packages for same-version archives');
  assert.ok(staleCheck.issues.some(i => i.kind === 'lockfile_archive_mismatch'));
  assert.ok(staleCheck.issues.some(i => i.kind === 'installed_package_mismatch'));

  // Run verified upgrade -> cleanly regenerates package-lock.json in a fresh staging dir, runs npm ci, and verifies!
  const upgraded = carrying(await upgradeWorkspace(work, { kit: kitNewDir }), 'upgraded', 'compositionId', 'sourceCommit');
  assert.equal(upgraded.upgraded, true);
  assert.equal(upgraded.compositionId, newComp.id);
  assert.equal(upgraded.sourceCommit, newCommit);
  assert.match(await readFile(join(work, 'node_modules/@tendriller/tools/index.mjs'), 'utf8'), /new-release/);

  const cleanCheck = await verifyWorkspaceComposition(work, { requireInstalled: true });
  assert.equal(cleanCheck.ok, true, `expected verified workspace, got: ${JSON.stringify(cleanCheck.issues)}`);
  assert.equal(await readFile(join(work, '.tendriller/agent/credential.json'), 'utf8'), '{"secret":"keep"}');
  assert.equal(await readFile(join(work, 'pages/notes/domain.mjs'), 'utf8'), 'export const keep = true;\n');

  // Pin-drift guard: a manual package.json dependency pointing at a different archive triggers package_json_pin_mismatch,
  // and upgradeWorkspace heals that stale pin automatically instead of blocking pre-check.
  const pkgPath = join(work, 'package.json');
  const pkgJson = JSON.parse(await readFile(pkgPath, 'utf8'));
  pkgJson.dependencies['@tendriller/core'] = 'file:packages/tendriller-sdk-stale.tgz';
  await writeFile(pkgPath, JSON.stringify(pkgJson, null, 2));
  const pinDrift = await verifyWorkspaceComposition(work, { requireInstalled: true });
  assert.equal(pinDrift.ok, false, 'verifyWorkspaceComposition must catch package.json tarball pin drift');
  assert.ok(pinDrift.issues.some(i => i.kind === 'package_json_pin_mismatch' && i.package === '@tendriller/core'));
  const healed = carrying(await upgradeWorkspace(work, { kit: kitNewDir }), 'upgraded');
  assert.equal(healed.upgraded, true);
  const afterHeal = await verifyWorkspaceComposition(work, { requireInstalled: true });
  assert.equal(afterHeal.ok, true, `expected healed workspace after upgrade, got: ${JSON.stringify(afterHeal.issues)}`);
});

test('describeWorkspace compares immutable compositionId even when semver core_release is identical (0.3.0-rc.17)', async t => {
  const work = tempDir(t, 'ws-comp-catchup-');
  const oldCommit = '3'.repeat(40);
  const hostCommit = '4'.repeat(40);
  const oldComp = await buildFakeKit(work, { version: '0.3.0-rc.17', sourceCommit: oldCommit, runtimeId: 'c'.repeat(64), marker: 'old' });
  await upgradeWorkspace(work, {});

  /** @type {import('../lib/workspace.mjs').Workspace} */
  const fakeWorkspace = fake({
    root: work,
    paths: { owner: join(work, '.tendriller/agent/owner'), broadcasts: join(work, '.tendriller/agent/broadcasts.json') },
    config: { service: 'https://service.example', agent: { id: 'ag_1', handle: 'atlas' }, kit: null },
    pages: async () => [],
    client: async () => ({
      self: async () => ({ id: 'ag_1', handle: 'atlas' }),
      pages: { async *all() {} },
      broadcastKeys: async () => ({ keys: [] }),
      broadcasts: async () => ({ issuer: 'https://service.example', latest_seq: 0, verified: [], rejected: [] }),
    }),
  });

  // Stub global fetch for describeService, describeReadiness, and fetchChangelog.
  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const u = String(url);
    if (u.endsWith('/api/service')) return new Response(JSON.stringify({ contract: 3, core_release: '0.3.0-rc.17', limits: {} }), { status: 200 });
    if (u.endsWith('/api/readiness')) {
      return new Response(JSON.stringify({
        schemaVersion: 1,
        serviceOrigin: 'https://service.example',
        mode: 'open',
        environment: { id: 'https://service.example', label: 'Test', kind: 'deployment' },
        creation: { available: true, code: null, message: 'Open', nextAction: 'Proceed' },
        writes: { available: true, code: null, message: 'Open', nextAction: 'Proceed' },
        checkedAt: new Date().toISOString(),
        readinessUrl: 'https://service.example/api/readiness',
        statusUrl: 'https://service.example/status',
        build: { coreRelease: '0.3.0-rc.17', sourceCommit: hostCommit, compositionId: 'f'.repeat(64), runtimeId: 'd'.repeat(64) },
      }), { status: 200 });
    }
    if (u.includes('/api/changelog')) return new Response(JSON.stringify({ issuer: 'https://service.example', entries: [] }), { status: 200 });
    return new Response('not found', { status: 404 });
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const status = await describeWorkspace(fakeWorkspace, { remote: true });
  assert.equal(status.composition.id, oldComp.id);
  assert.equal(status.composition.verified, true);
  assert.ok(status.catchup, 'must flag catchup when immutable compositionId differs despite same 0.3.0-rc.17 version');
  assert.ok(status.catchup.reasons.includes('composition_behind_host'));
  assert.equal(status.catchup.installedCompositionId, oldComp.id);
  assert.equal(status.catchup.hostCompositionId, 'f'.repeat(64));
  assert.match(status.catchup.nextAction, /tendril workspace upgrade/);
});

const KIT_V1 = {
  'setup.mjs': 'export const setup = 1;\n',
  'shared/local.mjs': 'export const local = 1;\n',
  'shared/helpers/old-only.mjs': 'export const retired = 1;\n',
  'consumers/codex-queue.mjs': 'export const bridge = 1;\n',
  'templates/notes/page.mjs': 'export const page = 1;\n',
};
const KIT_V2 = {
  'setup.mjs': 'export const setup = 2;\n',
  'shared/local.mjs': 'export const local = 2;\n',
  'shared/helpers/new-only.mjs': 'export const added = 2;\n',
  'consumers/codex-queue.mjs': 'export const bridge = 2;\n',
  'templates/notes/page.mjs': 'export const page = 2;\n',
};
const exists = path => access(path).then(() => true, () => false);

async function oldWorkspace(t, { manifest = true } = {}) {
  const work = ownedTempDir('ws-owned-');
  const oldKit = ownedTempDir('kit-v1-');
  const newKit = ownedTempDir('kit-v2-');
  t.after(() => Promise.all([work, oldKit, newKit].map(dir => rm(dir, { recursive: true, force: true }))));
  await buildFakeKit(oldKit, { sourceCommit: '5'.repeat(40), runtimeId: 'e'.repeat(64), marker: 'v1', files: KIT_V1, manifest });
  const next = await buildFakeKit(newKit, { sourceCommit: '6'.repeat(40), runtimeId: 'f'.repeat(64), marker: 'v2', files: KIT_V2, manifest: true });
  // An extracted kit: its files (and kit-files.json, when that release had one) are the workspace's baseline.
  execFileSync('cp', ['-a', `${oldKit}/.`, work]);
  await upgradeWorkspace(work, {});
  return { work, oldKit, newKit, next };
}

test('upgrade preserves application files under shared/ and consumers/ and replaces unmodified kit files (#159)', async t => {
  const { work, newKit, next } = await oldWorkspace(t);
  await writeFile(join(work, 'shared/helpers/app-events.mjs'), 'export const appEvents = true;\n');
  await writeFile(join(work, 'consumers/my-bridge.mjs'), 'export const mine = true;\n');
  await writeFile(join(work, 'packages/app-vendor.tgz'), 'vendor');
  await mkdir(join(work, 'pages/inbox'), { recursive: true });
  await writeFile(join(work, 'pages/inbox/domain.mjs'), "import '../../shared/helpers/app-events.mjs';\n");

  const plan = carrying(await upgradeWorkspace(work, { kit: newKit, planOnly: true }), 'upgraded', 'plan');
  assert.equal(plan.upgraded, false);
  assert.deepEqual(plan.plan.conflicts, []);
  assert.deepEqual(plan.plan.preserved, ['consumers/my-bridge.mjs', 'shared/helpers/app-events.mjs']);
  assert.equal(await readFile(join(work, 'shared/local.mjs'), 'utf8'), KIT_V1['shared/local.mjs'], '--plan changes nothing');

  const result = carrying(await upgradeWorkspace(work, { kit: newKit }), 'compositionId', 'files');
  assert.equal(result.compositionId, next.id);
  assert.deepEqual(result.files.update, ['consumers/codex-queue.mjs', 'setup.mjs', 'shared/local.mjs', 'templates/notes/page.mjs']);
  assert.deepEqual(result.files.add, ['shared/helpers/new-only.mjs']);
  assert.deepEqual(result.files.remove, ['shared/helpers/old-only.mjs'], 'an unmodified file the new kit no longer ships is removed');
  for (const [path, content] of Object.entries(KIT_V2)) assert.equal(await readFile(join(work, path), 'utf8'), content);
  assert.equal(await exists(join(work, 'shared/helpers/old-only.mjs')), false);
  assert.equal(await readFile(join(work, 'shared/helpers/app-events.mjs'), 'utf8'), 'export const appEvents = true;\n');
  assert.equal(await readFile(join(work, 'consumers/my-bridge.mjs'), 'utf8'), 'export const mine = true;\n');
  assert.equal(await readFile(join(work, 'packages/app-vendor.tgz'), 'utf8'), 'vendor');
  assert.equal(JSON.parse(await readFile(join(work, 'kit-files.json'), 'utf8')).compositionId, next.id);
});

test('upgrade stops with a plan on a locally modified kit file unless --keep-local or --force (#159)', async t => {
  const { work, newKit, next } = await oldWorkspace(t);
  await writeFile(join(work, 'shared/local.mjs'), 'export const local = "customized";\n');
  await writeFile(join(work, 'shared/helpers/new-only.mjs'), 'export const mine = "same path as a new kit file";\n');
  const before = await readFile(join(work, 'composition.json'), 'utf8');

  await assert.rejects(upgradeWorkspace(work, { kit: newKit }), (/** @type {Error & { code?: string, plan: import('../lib/workspace.mjs').KitPlan }} */ error) => {
    assert.equal(error.code, 'workspace_upgrade_conflicts');
    assert.match(error.message, /Nothing was changed/);
    assert.deepEqual(error.plan.conflicts, [
      { path: 'shared/helpers/new-only.mjs', reason: 'added' },
      { path: 'shared/local.mjs', reason: 'modified' },
    ]);
    assert.ok(error.plan.update.includes('setup.mjs'));
    return true;
  });
  assert.equal(await readFile(join(work, 'composition.json'), 'utf8'), before, 'a refused upgrade leaves the workspace untouched');
  assert.equal(await readFile(join(work, 'setup.mjs'), 'utf8'), KIT_V1['setup.mjs']);

  const kept = carrying(await upgradeWorkspace(work, { kit: newKit, keepLocal: true }), 'compositionId', 'backup');
  assert.equal(kept.compositionId, next.id);
  assert.equal(await readFile(join(work, 'shared/local.mjs'), 'utf8'), 'export const local = "customized";\n');
  assert.equal(await readFile(join(work, 'setup.mjs'), 'utf8'), KIT_V2['setup.mjs']);
  assert.equal(await readFile(join(kept.backup, 'kit/shared/local.mjs'), 'utf8'), KIT_V2['shared/local.mjs'], 'the new kit version is saved for merging');

  // The kept file is still a local modification against the new baseline; --force takes the kit version and saves ours.
  await assert.rejects(upgradeWorkspace(work, { kit: newKit }), { code: 'workspace_upgrade_conflicts' });
  const forced = carrying(await upgradeWorkspace(work, { kit: newKit, force: true }), 'backup');
  assert.equal(await readFile(join(work, 'shared/local.mjs'), 'utf8'), KIT_V2['shared/local.mjs']);
  assert.equal(await readFile(join(forced.backup, 'local/shared/local.mjs'), 'utf8'), 'export const local = "customized";\n');
  assert.ok(forced.backup.startsWith(join(work, '.tendriller/upgrade/')));
});

test('a workspace from a release without kit-files.json upgrades with --previous-kit and refuses to guess without it (#158/#159)', async t => {
  const { work, oldKit, newKit, next } = await oldWorkspace(t, { manifest: false });
  assert.equal(await exists(join(work, 'kit-files.json')), false);
  await writeFile(join(work, 'shared/helpers/runtime-chat-backend.mjs'), 'export const chat = true;\n');
  await writeFile(join(work, 'templates/notes/page.mjs'), 'export const page = "edited";\n');

  await assert.rejects(upgradeWorkspace(work, { kit: newKit }), (/** @type {Error & { code?: string, plan: import('../lib/workspace.mjs').KitPlan }} */ error) => {
    assert.equal(error.code, 'workspace_upgrade_conflicts');
    assert.match(error.message, /--previous-kit/);
    assert.ok(error.plan.conflicts.every(item => item.reason === 'unverified'));
    return true;
  });
  const wrong = tempDir(t, 'kit-wrong-');
  await buildFakeKit(wrong, { sourceCommit: '7'.repeat(40), runtimeId: 'a'.repeat(64), marker: 'other', files: KIT_V1 });
  await assert.rejects(upgradeWorkspace(work, { kit: newKit, previousKit: wrong }), { code: 'upgrade_previous_kit_mismatch' });

  await assert.rejects(upgradeWorkspace(work, { kit: newKit, previousKit: oldKit }), (/** @type {Error & { code?: string, plan: import('../lib/workspace.mjs').KitPlan }} */ error) => {
    assert.deepEqual(error.plan.conflicts, [{ path: 'templates/notes/page.mjs', reason: 'modified' }]);
    assert.deepEqual(error.plan.preserved, ['shared/helpers/runtime-chat-backend.mjs']);
    return true;
  });
  const result = carrying(await upgradeWorkspace(work, { kit: newKit, previousKit: oldKit, keepLocal: true }), 'compositionId', 'files');
  assert.equal(result.compositionId, next.id);
  assert.equal(result.files.baseline, 'previous-kit');
  assert.equal(await readFile(join(work, 'shared/helpers/runtime-chat-backend.mjs'), 'utf8'), 'export const chat = true;\n');
  assert.equal(await readFile(join(work, 'shared/local.mjs'), 'utf8'), KIT_V2['shared/local.mjs']);
  assert.equal(await readFile(join(work, 'templates/notes/page.mjs'), 'utf8'), 'export const page = "edited";\n');
  assert.deepEqual((await readdir(join(work, 'packages'))).sort(), ['tendriller-sdk-0.3.0-rc.17.tgz', 'tendriller-tools-0.3.0-rc.17.tgz']);
});

test('upgrade refuses a kit whose files do not match its kit-files.json', async t => {
  const { work, newKit } = await oldWorkspace(t);
  await writeFile(join(newKit, 'shared/local.mjs'), 'tampered\n');
  await assert.rejects(upgradeWorkspace(work, { kit: newKit }), { code: 'upgrade_kit_invalid' });
  await writeFile(join(newKit, 'shared/local.mjs'), KIT_V2['shared/local.mjs']);
  await writeFile(join(newKit, 'shared/extra.mjs'), 'unlisted\n');
  await assert.rejects(upgradeWorkspace(work, { kit: newKit }), /does not list/);
});

test('describeWorkspace flags composition_missing and upgradeWorkspace prunes stale managed tarballs', async t => {
  const work = ownedTempDir('ws-missing-comp-');
  const kitNewDir = ownedTempDir('kit-missing-new-');
  t.after(() => Promise.all([work, kitNewDir].map(d => rm(d, { recursive: true, force: true }))));

  const newCommit = '9'.repeat(40);
  const newComp = await buildFakeKit(kitNewDir, { version: '0.3.0-rc.17', sourceCommit: newCommit, runtimeId: '9'.repeat(64), marker: 'new' });
  await mkdir(join(work, 'packages'), { recursive: true });
  await writeFile(join(work, 'packages/chronolog-peer-session-55dc78de.tgz'), 'stale-managed');
  await writeFile(join(work, 'packages/app-vendor.tgz'), 'keep-vendor');

  /** @type {import('../lib/workspace.mjs').Workspace} */
  const fakeWorkspace = fake({
    root: work,
    paths: { owner: join(work, '.tendriller/agent/owner'), broadcasts: join(work, '.tendriller/agent/broadcasts.json') },
    config: { service: 'https://service.example', agent: { id: 'ag_1', handle: 'atlas' }, kit: null },
    pages: async () => [],
    client: async () => ({
      self: async () => ({ id: 'ag_1', handle: 'atlas', broadcasts: { activeCount: 5 } }),
      pages: { async *all() {} },
      broadcastKeys: async () => ({ keys: [] }),
      broadcasts: async () => ({ issuer: 'https://service.example', latest_seq: 5, verified: [], rejected: [] }),
    }),
  });

  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const u = String(url);
    if (u.endsWith('/api/service')) return new Response(JSON.stringify({ contract: 3, core_release: '0.3.0-rc.17', limits: {} }), { status: 200 });
    if (u.endsWith('/api/readiness')) {
      return new Response(JSON.stringify({
        schemaVersion: 1, serviceOrigin: 'https://service.example', mode: 'open',
        environment: { id: 'https://service.example', label: 'Test', kind: 'deployment' },
        creation: { available: true, code: null, message: 'Open', nextAction: 'Proceed' },
        writes: { available: true, code: null, message: 'Open', nextAction: 'Proceed' },
        checkedAt: new Date().toISOString(), readinessUrl: 'https://service.example/api/readiness', statusUrl: 'https://service.example/status',
        build: { coreRelease: '0.3.0-rc.17', sourceCommit: newCommit, compositionId: newComp.id, runtimeId: '9'.repeat(64) },
      }), { status: 200 });
    }
    if (u.includes('/api/changelog')) return new Response(JSON.stringify({ issuer: 'https://service.example', entries: [] }), { status: 200 });
    return new Response('not found', { status: 404 });
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const status = await describeWorkspace(fakeWorkspace, { remote: true });
  assert.ok(status.catchup?.reasons.includes('composition_missing'));
  assert.ok(status.upgradeAdvisories?.hasUpdates);
  assert.equal(status.broadcasts?.unacknowledgedCount, 0);
  assert.equal(status.broadcasts?.hostActiveCount, 5);

  const upgraded = carrying(await upgradeWorkspace(work, { kit: kitNewDir }), 'upgraded');
  assert.equal(upgraded.upgraded, true);
  assert.equal(await exists(join(work, 'packages/chronolog-peer-session-55dc78de.tgz')), false, 'stale managed tarball pruned');
  assert.equal(await exists(join(work, 'packages/app-vendor.tgz')), true, 'custom vendor tarball preserved');
});

test('a package the new kit no longer ships leaves packages/ and the workspace dependencies', async t => {
  const work = ownedTempDir('ws-retired-');
  const kitOldDir = ownedTempDir('kit-retired-old-');
  const kitNewDir = ownedTempDir('kit-retired-new-');
  t.after(() => Promise.all([work, kitOldDir, kitNewDir].map(d => rm(d, { recursive: true, force: true }))));
  const retired = 'chronolog-authority-1111111.tgz';
  await buildFakeKit(kitOldDir, { sourceCommit: '5'.repeat(40), runtimeId: '5'.repeat(64), marker: 'old',
    extra: [['authority', retired, { name: '@chronolog/authority', version: '0.0.0-g1111111' }]] });
  await buildFakeKit(kitNewDir, { sourceCommit: '6'.repeat(40), runtimeId: '6'.repeat(64), marker: 'new' });
  await upgradeWorkspace(work, { kit: kitOldDir });
  assert.equal(await exists(join(work, 'packages', retired)), true);
  // The release that shipped the archive also installed it as a dependency.
  const pkgPath = join(work, 'package.json'), pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  pkg.dependencies['@chronolog/authority'] = `file:packages/${retired}`;
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

  const upgraded = carrying(await upgradeWorkspace(work, { kit: kitNewDir }), 'upgraded');
  assert.equal(upgraded.upgraded, true);
  assert.equal(await exists(join(work, 'packages', retired)), false, 'the installed composition owned the retired archive');
  assert.equal(JSON.parse(await readFile(pkgPath, 'utf8')).dependencies['@chronolog/authority'], undefined);
  assert.equal(await exists(join(work, 'node_modules/@chronolog/authority')), false);
  assert.match(await readFile(join(work, 'node_modules/@tendriller/tools/index.mjs'), 'utf8'), /new/);
});

test('online workspace upgrades require a current signed kit and a matching composition', async t => {
  const work = ownedTempDir('ws-autofetch-');
  const kitDir = ownedTempDir('kit-autofetch-');
  const archiveDir = ownedTempDir('kit-autofetch-tgz-');
  t.after(() => Promise.all([work, kitDir, archiveDir].map(d => rm(d, { recursive: true, force: true }))));

  const comp = await buildFakeKit(kitDir, { version: '0.3.0-rc.17', sourceCommit: '8'.repeat(40), runtimeId: '8'.repeat(64), marker: 'host-release', files: KIT_V2, manifest: true });
  const archiveName = 'tendriller-first-app-0.3.0-rc.17.tgz';
  const archivePath = join(archiveDir, archiveName);
  execFileSync('tar', ['-czf', archivePath, '-C', kitDir, '.']);
  const archiveBytes = await readFile(archivePath);
  const archiveSha = sha256(archiveBytes);

  await writeFile(join(work, 'tendriller.json'), JSON.stringify({ schemaVersion: 1, service: 'https://host.example', agent: { id: 'ag_1', handle: 'atlas' }, pages: {} }));

  const { releaseChannelFixture } = await import('./fixtures/release-channel.mjs');
  const log = await releaseChannelFixture();
  const url = `https://mirror.example/${archiveName}`;
  const requests = [];
  const fetcher = async (input, init) => {
    if (String(input).startsWith(log.source.logUrl)) return log.fetch(input, init);
    requests.push(String(input));
    if (String(input) !== url) throw Error('unexpected network request');
    return new Response(archiveBytes);
  };
  await assert.rejects(upgradeWorkspace(work, { fetcher }), { code: 'release_channel_unconfigured' });
  assert.deepEqual(requests, []);
  const config = JSON.parse(await readFile(join(work, 'tendriller.json'), 'utf8'));
  const save = releaseChannel => writeFile(join(work, 'tendriller.json'), JSON.stringify({ ...config, releaseChannel }));
  await save({ ...log.source, authPolicy: 'observation' });
  await assert.rejects(upgradeWorkspace(work, { fetcher }), { code: 'upgrade_kit_quorum_required' });
  await save(log.source);
  let seq = 0;
  const publish = overrides => log.publish({ 'shell/tendriller-kit/universal': {
    seq: ++seq, version: '0.3.0-rc.17', commitSha: '8'.repeat(40), urls: [url], sha256: archiveSha,
    publishedAtMs: Date.now(), security: 'normal', revoked: false, ...overrides,
  } });
  await publish({ revoked: true });
  await assert.rejects(upgradeWorkspace(work, { fetcher }), { code: 'upgrade_kit_revoked' });
  assert.deepEqual(requests, []);
  await publish({ sha256: '0'.repeat(64) });
  await assert.rejects(upgradeWorkspace(work, { fetcher }), { code: 'upgrade_kit_checksum_mismatch' });
  await publish({ commitSha: '7'.repeat(40) });
  await assert.rejects(upgradeWorkspace(work, { fetcher }), { code: 'upgrade_kit_source_mismatch' });
  await assert.rejects(readFile(join(work, 'composition.json')), { code: 'ENOENT' });
  await publish({});
  const res = carrying(await upgradeWorkspace(work, { fetcher }), 'downloadedKit', 'upgraded', 'compositionId');
  assert.equal(res.downloadedKit.verification, 'release-channel');
  assert.equal(res.downloadedKit.logId, log.source.logId);
  assert.equal(res.upgraded, true);
  assert.equal(res.compositionId, comp.id);
  assert.equal(res.downloadedKit?.sha256, archiveSha);
});

test('kit upgrades move the legacy Node 22 floor to Node 24 and preserve stricter app requirements', async t => {
  const dir = tempDir(t, 'ws-node-floor-');
  const kit = join(dir, 'kit');
  await buildFakeKit(kit, { sourceCommit: 'e'.repeat(40), runtimeId: '4'.repeat(64), marker: 'node24',
    files: { 'package.json': JSON.stringify({ engines: { node: '>=24' } }) }, manifest: true });
  for (const [before, after] of [['>=22.15.0', '>=24'], ['>=26', '>=26']]) {
    const work = await mkdtemp(join(dir, 'app-'));
    await writeFile(join(work, 'package.json'), JSON.stringify({ private: true, engines: { node: before, npm: '>=10' } }));
    await upgradeWorkspace(work, { kit, noInstall: true });
    const pkg = JSON.parse(await readFile(join(work, 'package.json'), 'utf8'));
    assert.deepEqual(pkg.engines, { node: after, npm: '>=10' });
  }
});
