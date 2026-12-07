import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentHealthTracker } from '../lib/health.mjs';
import { collectUpgradeAdvisories, formatUpgradeAdvisoriesNotice } from '../lib/upgrade-advisories.mjs';
import { describeWorkspace } from '../lib/workspace.mjs';

async function makeWorkspaceFixture(prefix = 'tendriller-advisories-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const agentDir = join(root, '.tendriller/agent');
  const ownerDir = join(agentDir, 'owner');
  const pagesDataDir = join(root, '.tendriller/pages');
  await mkdir(ownerDir, { recursive: true });
  await mkdir(pagesDataDir, { recursive: true });
  await mkdir(join(root, 'pages'), { recursive: true });
  await mkdir(join(root, 'node_modules/@chronolog/peer-session'), { recursive: true });
  await writeFile(
    join(root, 'node_modules/@chronolog/peer-session/package.json'),
    JSON.stringify({ name: '@chronolog/peer-session', version: '0.2.0' }),
    'utf8',
  );
  const workspace = {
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
      broadcasts: join(agentDir, 'broadcasts.json'),
    },
    async pages() {
      return [];
    },
  };
  return { root, workspace };
}

test('clean workspace reports hasUpdates: false and null notice', async () => {
  const { root, workspace } = await makeWorkspaceFixture();
  try {
    const advisories = await collectUpgradeAdvisories(workspace);
    assert.equal(advisories.hasUpdates, false);
    assert.equal(advisories.chronologVersion, '0.2.0');
    assert.equal(advisories.workspaceUpgrade, null);
    assert.deepEqual(advisories.clientUpgrades, []);
    assert.deepEqual(advisories.templatesBehind, []);
    assert.deepEqual(advisories.upstreamPages, []);
    assert.deepEqual(advisories.activeBroadcasts, []);
    assert.deepEqual(advisories.nextActions, []);
    assert.equal(advisories.summary, null);
    assert.equal(formatUpgradeAdvisoriesNotice(advisories), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('collectUpgradeAdvisories surfaces stale catchup, clientUpgrades from health.json, upstream divergence, and host broadcasts', async () => {
  const { root, workspace } = await makeWorkspaceFixture();
  try {
    // 1. Health tracker records clientUpgradeRecommended without degrading health.state
    const healthPath = join(workspace.paths.agent, 'health.json');
    const tracker = createAgentHealthTracker({
      label: '@test-agent',
      workspaceRoot: root,
      healthFilePath: healthPath,
      env: { TENDRILLER_NO_HEALTH_ALERTS: '1' },
    });
    tracker.observe({ slug: 'project-hub', clientUpgradeRecommended: { current: '0.2.0', minimum: '0.3.0' } });
    const persistedHealth = JSON.parse(await readFile(healthPath, 'utf8'));
    assert.equal(persistedHealth.state, 'healthy');
    assert.equal(persistedHealth.clientUpgrades.length, 1);
    assert.equal(persistedHealth.clientUpgrades[0].minimum, '0.3.0');

    // 2. Cached broadcasts on disk (one active upgrade broadcast, one acknowledged, one plain info)
    await writeFile(
      workspace.paths.broadcasts,
      JSON.stringify({
        schemaVersion: 1,
        lastSeq: 3,
        acknowledged: ['b-ack'],
        items: [
          { id: 'b-upg', kind: 'upgrade', severity: 'warning', title: 'Chronolog 0.3.0 kit available', action: 'tendril changelog --since-core 0.2.0', matched: true },
          { id: 'b-ack', kind: 'security', severity: 'critical', title: 'Already acknowledged', matched: true },
          { id: 'b-info', kind: 'notice', severity: 'info', title: 'Routine note', matched: true },
        ],
      }),
      'utf8',
    );

    // 3. Upstream page manifests (one diverged, one fast-forward, one up-to-date)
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
    assert.equal(advisories.clientUpgrades.length, 1);
    assert.equal(advisories.clientUpgrades[0].page, 'project-hub');
    assert.equal(advisories.upstreamPages.length, 2);
    assert.equal(
      advisories.upstreamPages.find(u => u.slug === 'custom-board').nextAction,
      'tendril source merge-upstream custom-board --preview-branch upgrade-upstream --publish-preview',
    );
    assert.equal(
      advisories.upstreamPages.find(u => u.slug === 'clean-board').nextAction,
      'tendril source merge-upstream clean-board',
    );
    assert.deepEqual(advisories.activeBroadcasts.map(b => b.id), ['b-upg']);
    assert.ok(advisories.nextActions.includes('tendril workspace upgrade --kit <verified-first-app.tgz>'));
    assert.ok(advisories.nextActions.includes('tendril source merge-upstream custom-board --preview-branch upgrade-upstream --publish-preview'));
    assert.ok(advisories.nextActions.includes('tendril changelog --since-core 0.2.0'));

    const notice = formatUpgradeAdvisoriesNotice(advisories);
    assert.match(notice, /Upgrade advisories:/);
    assert.match(notice, /tendril workspace upgrade/);

    // Clearing clientUpgradeRecommended removes it from health.json
    tracker.observe({ slug: 'project-hub', clientUpgradeRecommended: null });
    const clearedHealth = JSON.parse(await readFile(healthPath, 'utf8'));
    assert.equal(clearedHealth.clientUpgrades, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('collectUpgradeAdvisories detects template instances behind local templates and integrates with describeWorkspace offline', async () => {
  const { root, workspace } = await makeWorkspaceFixture();
  try {
    // Create a minimal local template and a page instance with an outdated templateDigest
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
    assert.ok(status.upgradeAdvisories, 'describeWorkspace should attach upgradeAdvisories when templates are behind');
    assert.equal(status.upgradeAdvisories.hasUpdates, true);
    assert.equal(status.upgradeAdvisories.templatesBehind.length, 1);
    assert.equal(status.upgradeAdvisories.templatesBehind[0].slug, 'demo-one');
    assert.equal(status.upgradeAdvisories.templatesBehind[0].template, 'demo-tpl');
    assert.equal(status.upgradeAdvisories.templatesBehind[0].from, '0.1.0');
    assert.equal(status.upgradeAdvisories.templatesBehind[0].to, '0.2.0');
    assert.ok(status.upgradeAdvisories.nextActions.includes('tendril page sync-template demo-one --std-modules'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
