import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { collectUpgradeAdvisories, formatUpgradeAdvisoriesNotice } from '../lib/upgrade-advisories.ts';
import { describeWorkspace, type Workspace } from '../lib/workspace.ts';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';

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
  const workspace = fake<Workspace>({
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

test('collectUpgradeAdvisories surfaces stale catchup, quorum release-channel advisories, and staleChannels', async () => {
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

    const advisories = await collectUpgradeAdvisories(workspace, {
      catchup: {
        stale: true,
        reasons: ['core_behind_host', 'composition_behind_host'],
        installedCore: '0.3.0-rc.16',
        hostCore: '0.3.0-rc.17',
        nextAction: 'Run tendril workspace upgrade --kit <verified-first-app.tgz>',
      },
    });

    assert.equal(advisories.hasUpdates, true);
    assert.ok(advisories.workspaceUpgrade);
    assert.equal(advisories.workspaceUpgrade.installedCore, '0.3.0-rc.16');
    assert.equal(advisories.workspaceUpgrade.hostCore, '0.3.0-rc.17');
    assert.deepEqual(advisories.advisories.map(a => a.id), ['adv-upg']);
    assert.equal(advisories.staleChannels.length, 1);
    assert.ok(advisories.nextActions.includes('tendril upgrade --channel production'));
    assert.match(advisories.summary ?? '', /stale release channel/);

    const notice = formatUpgradeAdvisoriesNotice(advisories);
    assert.ok(notice);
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

test('an unpinned home-bundle manifest fails closed', async () => {
  const { normalizeUpstreamSpec, fetchUpstreamDescriptor } = await import('../../../session/upstream.ts');
  const spec = normalizeUpstreamSpec({ url: 'https://chronolog.dev/_tendril/home-bundle/manifest.json', logId: 'a'.repeat(64) });
  assert.ok(spec);
  await assert.rejects(
    fetchUpstreamDescriptor(spec, { fetcher: async () => new Response('{}', { status: 200 }) }),
    (err: Error & { code?: string; status?: number }) => err.code === 'UPSTREAM_MANIFEST_HASH_REQUIRED',
  );
});

test('online advisory discovery writes the verified cut for offline status and a revocation replaces it', async t => {
  const { releaseChannelFixture } = await import('./fixtures/release-channel.ts');
  const log = await releaseChannelFixture();
  const { root, workspace } = await makeWorkspaceFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  workspace.config.releaseChannel = log.source;
  const entry = { id: 'security-example', kind: 'security', severity: 'critical', title: 'Security update', action: 'tendril upgrade' };
  const publish = (value: Record<string, unknown>) => log.publish({ 'advisory/security-example': value });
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

test('collectUpgradeAdvisories surfaces chronolog/release-channel v7 yank/rollback/security-advisory/deprecation kinds, actionHint, and filters superseded advisories', async t => {
  const { root, workspace } = await makeWorkspaceFixture('tendriller-adv-v7-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const logId = 'c'.repeat(64);
  workspace.config.releaseChannel = { logId, logUrl: 'https://releases.example/_tendril/log' };
  await writeFile(
    join(workspace.paths.agent, 'channel-advisories.json'),
    JSON.stringify({
      source: { logId, viewName: 'channel/production', authPolicy: 'quorum' },
      advisories: [
        { id: 'adv-old', kind: 'security-advisory', severity: 'security', title: 'Old advisory', actionHint: 'tendril upgrade --old' },
        {
          id: 'adv-yank',
          kind: 'yank',
          severity: 'recommended',
          title: 'Yank v1.1.0 -> roll back to 1.0.0',
          actionHint: 'tendril upgrade --rollback 1.0.0',
          targetVersion: '1.0.0',
          rollbackTo: '1.0.0',
          requiresMigration: true,
          supersedes: ['adv-old'],
        },
        { id: 'adv-depr', kind: 'deprecation', severity: 'info', title: 'Legacy API deprecated', actionHint: 'tendril page sync-template --std-modules' },
      ],
    }),
    'utf8',
  );

  const res = await collectUpgradeAdvisories(workspace, { checkTemplates: false });
  assert.equal(res.hasUpdates, true);
  assert.deepEqual(res.advisories.map(a => a.id), ['adv-yank', 'adv-depr']);
  assert.equal(res.advisories[0]?.action, 'tendril upgrade --rollback 1.0.0');
  assert.equal(res.advisories[0]?.rollbackTo, '1.0.0');
  assert.equal(res.advisories[0]?.requiresMigration, true);
  assert.ok(res.nextActions.includes('tendril upgrade --rollback 1.0.0'));
  assert.ok(res.nextActions.includes('tendril page sync-template --std-modules'));
  assert.ok(!res.nextActions.includes('tendril upgrade --old'));
});
