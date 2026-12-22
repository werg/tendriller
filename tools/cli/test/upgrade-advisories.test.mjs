import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { collectUpgradeAdvisories, formatUpgradeAdvisoriesNotice } from '../lib/upgrade-advisories.mjs';
import { describeWorkspace } from '../lib/workspace.mjs';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

async function makeWorkspaceFixture(prefix = 'tendriller-advisories-') {
  const root = ownedTempDir(prefix);
  const agentDir = join(root, '.tendriller/agent');
  const ownerDir = join(agentDir, 'owner');
  const pagesDataDir = join(root, '.tendriller/pages');
  await mkdir(ownerDir, { recursive: true });
  await mkdir(pagesDataDir, { recursive: true });
  await mkdir(join(root, 'pages'), { recursive: true });
  await mkdir(join(root, 'node_modules/@chronolog/peer-session'), { recursive: true });
  await writeFile(
    join(root, 'node_modules/@chronolog/peer-session/package.json'),
    JSON.stringify({ name: '@chronolog/peer-session', version: '0.2.1' }),
    'utf8',
  );
  /** @type {import('../lib/workspace.mjs').Workspace} */
  const workspace = fake({
    root,
    config: {
      service: 'https://tendriller.example',
      agent: { id: 'agent-1', handle: 'test-agent' },
      pages: {},
    },
    paths: {
      agent: agentDir,
      owner: ownerDir,
      pages: pagesDataDir,
    },
    async pages() {
      return [];
    },
  });
  return { root, workspace };
}

test('clean workspace reports hasUpdates: false and null notice', async () => {
  const { root, workspace } = await makeWorkspaceFixture();
  try {
    const advisories = await collectUpgradeAdvisories(workspace);
    assert.equal(advisories.hasUpdates, false);
    assert.equal(advisories.chronologVersion, '0.2.1');
    assert.equal(advisories.workspaceUpgrade, null);
    assert.deepEqual(advisories.templatesBehind, []);
    assert.deepEqual(advisories.upstreamPages, []);
    assert.deepEqual(advisories.advisories, []);
    assert.deepEqual(advisories.staleChannels, []);
    assert.deepEqual(advisories.nextActions, []);
    assert.equal(advisories.summary, null);
    assert.equal(formatUpgradeAdvisoriesNotice(advisories), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('collectUpgradeAdvisories surfaces stale catchup, upstream divergence, quorum release-channel advisories, and staleChannels', async () => {
  const { root, workspace } = await makeWorkspaceFixture();
  try {
    const logId = 'a'.repeat(64);
    workspace.config.releaseChannel = { logId, logUrl: 'https://releases.example/_tendril/log' };
    await writeFile(
      join(workspace.paths.agent, 'channel-advisories.json'),
      JSON.stringify({
        source: { logId, viewName: 'channel/production', authPolicy: 'quorum' },
        acknowledged: ['adv-ack'],
        advisories: [
          { id: 'adv-upg', kind: 'upgrade', severity: 'warning', title: 'Chronolog 0.3.0 release available', action: 'tendril upgrade --channel production' },
          { id: 'adv-ack', kind: 'security', severity: 'critical', title: 'Already acknowledged' },
          { id: 'adv-revoked', kind: 'security', severity: 'critical', title: 'Revoked notice', revoked: true },
          { id: 'adv-expired', kind: 'security', severity: 'critical', title: 'Expired notice', expiresAtMs: 1 },
          { id: 'adv-dashboard-only', kind: 'security', severity: 'critical', title: 'Dashboard notice', audiences: ['owners'] },
          { id: 'adv-other-version', kind: 'upgrade', severity: 'warning', title: 'Different package version',
            match: { packages: { '@chronolog/peer-session': '<0.2.0' } } },
          { id: 'adv-info', kind: 'notice', severity: 'info', title: 'Routine note' },
        ],
        staleChannels: [{ alias: 'release', viewName: 'channel/production', ageMs: 900_000_000 }],
      }),
      'utf8',
    );

    await mkdir(join(root, 'pages/custom-board'), { recursive: true });
    await writeFile(
      join(root, 'pages/custom-board/tendril.json'),
      JSON.stringify({ title: 'Custom Board', upstream: { url: 'https://tendriller.example/p/template-board' } }),
      'utf8',
    );
    await mkdir(join(root, 'pages/clean-board'), { recursive: true });
    await writeFile(
      join(root, 'pages/clean-board/tendril.json'),
      JSON.stringify({ title: 'Clean Board', upstream: { url: 'https://tendriller.example/p/template-board' } }),
      'utf8',
    );

    const advisories = await collectUpgradeAdvisories(workspace, {
      catchup: {
        stale: true,
        reasons: ['core_behind_host', 'composition_behind_host'],
        installedCore: '0.3.0-rc.16',
        hostCore: '0.3.0-rc.17',
        nextAction: 'Run tendril workspace upgrade --kit <verified-first-app.tgz>',
      },
      upstreamInspections: {
        'custom-board': { status: 'diverged', fastForwardEligible: false, ahead: 2, behind: 3 },
        'clean-board': { status: 'behind', fastForwardEligible: true, ahead: 0, behind: 1 },
      },
    });

    assert.equal(advisories.hasUpdates, true);
    assert.equal(advisories.workspaceUpgrade.installedCore, '0.3.0-rc.16');
    assert.equal(advisories.workspaceUpgrade.hostCore, '0.3.0-rc.17');
    assert.equal(advisories.upstreamPages.length, 2);
    assert.deepEqual(advisories.advisories.map(a => a.id), ['adv-upg']);
    assert.equal(advisories.staleChannels.length, 1);
    assert.ok(advisories.nextActions.includes('tendril upgrade --channel production'));
    assert.match(advisories.summary, /stale release channel/);

    const notice = formatUpgradeAdvisoriesNotice(advisories);
    assert.match(notice, /Upgrade advisories:/);
    assert.match(notice, /tendril workspace upgrade/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('collectUpgradeAdvisories detects template instances behind local templates and integrates with describeWorkspace offline', async () => {
  const { root, workspace } = await makeWorkspaceFixture();
  try {
    const tplDir = join(root, 'templates/demo-tpl');
    await mkdir(tplDir, { recursive: true });
    await writeFile(
      join(tplDir, 'template.json'),
      JSON.stringify({
        format: 'tendriller-template/v1',
        name: 'demo-tpl',
        version: '0.2.0',
        title: 'Demo Template',
        description: 'Demo template fixture for upgrade advisory tests',
      }),
      'utf8',
    );
    await writeFile(join(tplDir, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', title: 'Demo' }), 'utf8');
    await writeFile(join(tplDir, 'domain.mjs'), 'export const imports = {}; export const topics = {};\n', 'utf8');

    const pageDir = join(root, 'pages/demo-one');
    await mkdir(pageDir, { recursive: true });
    await writeFile(
      join(pageDir, 'instance.json'),
      JSON.stringify({
        format: 'tendriller-page-instance/v1',
        template: 'demo-tpl',
        templateVersion: '0.1.0',
        templateDigest: '0000000000000000000000000000000000000000000000000000000000000000',
        params: {},
      }),
      'utf8',
    );

    const status = await describeWorkspace(workspace, { remote: false });
    assert.ok(status.upgradeAdvisories);
    assert.equal(status.upgradeAdvisories.hasUpdates, true);
    assert.equal(status.upgradeAdvisories.templatesBehind.length, 1);
    assert.ok(status.upgradeAdvisories.nextActions.includes('tendril page sync-template demo-one --std-modules'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('unified sovereign upstream (auto default + pinned manifestHash), CAS-pinned SDK SRI, and chronolog:// git remote helpers', async () => {
  const { normalizeUpstreamSpec, fetchUpstreamDescriptor, previewThreeWayMerge } = await import('../../../session/upstream.mjs');
  const spec = normalizeUpstreamSpec({ url: 'https://chronolog.dev/_tendril/home-bundle/manifest.json', logId: 'a'.repeat(64) });
  assert.equal(spec.policy, 'auto');
  assert.equal(spec.channel, 'channel/production');

  // Unpinned home-bundle manifest fails closed (`UPSTREAM_MANIFEST_HASH_REQUIRED`)
  await assert.rejects(
    fetchUpstreamDescriptor(spec, { fetcher: async () => new Response('{}', { status: 200 }) }),
    (/** @type {Error & { code?: string, status?: number }} */ err) => err.code === 'UPSTREAM_MANIFEST_HASH_REQUIRED',
  );

  const cleanMerge = previewThreeWayMerge({
    base: { 'app.js': 'a\nb\nc' },
    ours: { 'app.js': 'a-ours\nb\nc' },
    theirs: { 'app.js': 'a\nb\nc-theirs' },
  });
  assert.equal(cleanMerge.clean, true);
  assert.equal(cleanMerge.merged['app.js'], 'a-ours\nb\nc-theirs');

  const { defaultRuntimeImportmap } = await import('../../../session/sandbox-build.mjs');
  const map = defaultRuntimeImportmap({
    sdkTreeRoot: `cas:sha256-${'f'.repeat(64)}`,
    integrity: { '/_tendril/sdk/core.mjs': 'sha256-abc' },
  });
  assert.equal(map.sdkTreeRoot, `cas:sha256-${'f'.repeat(64)}`);
  assert.equal(map.integrity['/_tendril/sdk/core.mjs'], 'sha256-abc');

  const { parseTendrilRemoteUrl, parseReleasePushOptions } = await import('../lib/source-git.mjs');
  const id = 'b'.repeat(64);
  assert.deepEqual(parseTendrilRemoteUrl(`chronolog://${id}/staging`), {
    kind: 'chronolog', transport: 'local', logId: id, hostUrl: null, branch: 'staging',
  });
  assert.deepEqual(parseTendrilRemoteUrl(`chronolog+https://chronolog.dev/logs/${id}`), {
    kind: 'chronolog', transport: 'https', logId: id, hostUrl: 'https://chronolog.dev', branch: null,
  });
  assert.deepEqual(parseReleasePushOptions(['ci', 'propose', 'stage=staging', 'publish']), {
    ci: true, propose: true, publish: true, stageStream: 'channel/staging',
  });
});

test('online advisory discovery writes the verified cut for offline status and a revocation replaces it', async t => {
  const { releaseChannelFixture } = await import('./fixtures/release-channel.mjs');
  const log = await releaseChannelFixture();
  const { root, workspace } = await makeWorkspaceFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  workspace.config.releaseChannel = log.source;
  const entry = { id: 'security-example', kind: 'security', severity: 'critical', title: 'Security update', action: 'tendril upgrade' };
  const publish = value => log.publish({ 'advisory/security-example': value });
  await publish(entry);
  const online = () => collectUpgradeAdvisories(workspace, { refreshChannel: true, fetcher: log.fetch });
  assert.deepEqual((await online()).advisories.map(a => a.id), [entry.id]);
  assert.deepEqual((await collectUpgradeAdvisories(workspace)).advisories.map(a => a.id), [entry.id]);
  workspace.config.releaseChannel = { ...log.source, logId: 'b'.repeat(64) };
  assert.deepEqual((await collectUpgradeAdvisories(workspace)).advisories, []);
  workspace.config.releaseChannel = log.source;
  await publish({ ...entry, revoked: true });
  assert.deepEqual((await online()).advisories, []);
  assert.deepEqual((await collectUpgradeAdvisories(workspace)).advisories, []);
});
