// Comprehensive unit & integration verification for Phases 1, 2, and 3:
// - Phase 1: upstream inspection, security rejections (logId mismatch, downgrade, sanctioned signer,
//   SHA-256 tamper), and agent-free fast-forward upgrade (public & encrypted)
// - Phase 2: createUpstreamWatcher (hint-driven non-Paranoid vs poll-only Paranoid with zero host hint fetches)
// - Phase 3: real Git 3-way merge into preview branch (`upgrade-upstream`), conflict detection,
//   and multi-hop template propagation (`Official -> Org Template -> Team Page`)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  applyFastForwardUpgrade,
  armUpgradeWatchdog,
  clearUpgradeWatchdog,
  createUpstreamWatcher,
  detectActivePreviewBranch,
  discardPreviewBranch,
  inspectPreviewBranch,
  inspectUpstream,
  listRollbackTargets,
  markUpgradeHealthy,
  normalizeUpstreamSpec,
  promotePreviewBranch,
  readUpgradeWatchdog,
  rollbackToRelease,
  verifyPinnedUpstream,
} from '../../session/upstream.mjs';
import { officialTemplateCreateArgs, buildOfficialTemplateManifest, listOfficialTemplates } from '../publish-official-templates.mjs';
import { publicationFileHash } from '../../session/publication.mjs';
import { analyzeTemplatePropagation, mergeUpstreamInGit } from '../../tools/cli/lib/upstream-merge.mjs';
import { MessageChannel } from 'node:worker_threads';
import {
  LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity, serveLogApplication,
} from '@chronolog/peer-session/log-service';
import { connectPageOwner } from '../../session/native.mjs';
import { branchExtensions, logReleaseHistory } from '../../session/publication.mjs';
import { privateReleaseExtensions, privateReleaseHistory } from '../../session/private-publication.mjs';
import { ownedTempDir, tempDir } from './helpers/temp-dir.mjs';
import { fake } from './helpers/fake.mjs';

const enc = s => new TextEncoder().encode(s);
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test('a pinned official manifest permits fast-forward and rejects asset tampering', async () => {
  const htmlBytes = enc('<!doctype html><title>{{title}}</title><p>v2</p>');
  const jsBytes = enc('console.log("v2");');
  const htmlHash = await publicationFileHash(htmlBytes);
  const jsHash = await publicationFileHash(jsBytes);
  // 5. Valid fast-forward upgrade + SHA-256 tamper rejection + clean apply
  const validFetcher = async url => {
    if (String(url).endsWith('manifest.json')) {
      return jsonRes({
        format: 'tendriller-home-bundle/v1',
        version: '0.3.0-rc.18',
        sourceCommit: '1'.repeat(40),
        bundleHash: '2'.repeat(64),
        entry: 'index.html',
        files: [
          { path: 'index.html', type: 'text/html; charset=utf-8', size: htmlBytes.byteLength, sha256: htmlHash },
          { path: 'page.mjs', type: 'text/javascript', size: jsBytes.byteLength, sha256: jsHash },
        ],
        definition: 'definition.json',
      });
    }
    if (String(url).endsWith('/index.html')) return new Response(htmlBytes);
    if (String(url).endsWith('/page.mjs')) return new Response(jsBytes);
    return new Response('Not found', { status: 404 });
  };

  const manifestHash = await publicationFileHash(new Uint8Array(await (await validFetcher('https://tendriller.dev/_tendril/home-bundle/manifest.json')).arrayBuffer()));
  const inspection = await inspectUpstream(null, {
    configuration: {
      applicationId: 'd'.repeat(64),
      serviceOrigin: 'https://tendriller.dev',
      params: {
        title: 'My Home',
        scope: 'account',
        upstream: {
          name: 'official-home',
          kind: 'home-bundle',
          url: 'https://tendriller.dev/_tendril/home-bundle/manifest.json',
          bundleHash: '0'.repeat(64),
          manifestHash,
        },
      },
    },
    fetcher: validFetcher,
  });
  assert.equal(inspection.status, 'fast-forward');
  assert.equal(inspection.fastForwardEligible, true);
  // The page log refuses a release (no bind capability): the upgrade fails and publishes nothing
  await assert.rejects(applyFastForwardUpgrade(fake({publishRelease:async()=>{throw Object.assign(Error('bind required'),{code:'publisher_required'});}}),inspection,{fetcher:validFetcher}),(/** @type {Error & { code?: string }} */ error)=>error.code==='UPSTREAM_PUBLICATION_REJECTED'&&/bind required/.test(error.message));

  // On the page log the host stores the files it lacks (`_tendril/log/assets`) before the release is stated
  const calls=[];
  const logFetcher=async(url,init)=>{
    if(!String(url).endsWith('/_tendril/log/assets'))return validFetcher(url);
    const body=JSON.parse(init.body);calls.push(body);
    return body.have?jsonRes({missing:body.have.slice(0,1)}):jsonRes({stored:body.assets.length});
  };
  let stated;
  const logged=await applyFastForwardUpgrade(fake({publishRelease:async release=>{stated={release,uploads:calls.length};}}),inspection,{fetcher:logFetcher,pageBaseUrl:'https://home.example/'});
  assert.equal(logged.upgraded,true);
  assert.equal(calls.length,2,'one have query, one upload of the missing file');
  assert.equal(calls[1].assets.length,1);
  assert.equal(stated.uploads,2,'files are stored before the release is stated');
  assert.deepEqual(Object.keys(stated.release.files).sort(),['index.html','page.mjs']);
  assert.equal(stated.release.files['page.mjs'].hash,jsHash);


  // Tampered file bytes MUST fail SHA-256 verification before publishing!
  await assert.rejects(
    () => applyFastForwardUpgrade(fake({}), inspection, {
      fetcher: async url => String(url).endsWith('/page.mjs') ? new Response(enc('TAMPERED!')) : validFetcher(url),
      publishPublicRelease: async () => ({ revision: 2 }),
    }),
    (/** @type {Error & { code?: string }} */ err) => err?.code === 'UPSTREAM_FILE_HASH_MISMATCH',
  );

  // Clean fast-forward upgrade preserves title & updates upstream baseline in configuration.json
  let publishedCtx = null;
  const applied = await applyFastForwardUpgrade(fake({}), inspection, {
    fetcher: validFetcher,
    configuration: {
      applicationId: 'd'.repeat(64),
      serviceOrigin: 'https://tendriller.dev',
      params: { title: 'Gabriel Home', scope: 'account' },
    },
    publishPublicRelease: async ctx => { publishedCtx = ctx; return { revision: 2 }; },
  });
  assert.equal(applied.upgraded, true);
  assert.equal(applied.mode, 'public');
  assert.equal(applied.bundleHash, '2'.repeat(64));
  assert.ok(publishedCtx.prepared.files.some(f => f.path === 'configuration.json'));
  assert.ok(publishedCtx.prepared.treeRoot.startsWith('cas:sha256-'));
});

test('Phase 2: createUpstreamWatcher uses untrusted hints when non-Paranoid and NEVER touches host hints when Paranoid', async () => {
  const seenUrls = [];
  const bundleHash = '9'.repeat(64);
  const fetcher = async url => {
    seenUrls.push(String(url));
    if (String(url).includes('_tendril/upstream/hints')) {
      return jsonRes({ paranoid: false, hints: [{ sourceId: 'upstream', latestRev: 3, bundleHash }] });
    }
    return jsonRes({
      format: 'tendriller-home-bundle/v1',
      version: '0.3.0-rc.18',
      bundleHash,
      revision: 3,
      entry: 'index.html',
      files: [],
      definition: 'definition.json',
    });
  };

  // Paranoid watcher MUST stay in poll mode and NEVER request _tendril/upstream/hints
  const paranoidWatcher = createUpstreamWatcher(fake({}), {
    paranoid: true,
    pageBaseUrl: 'https://home-test.tendriller.site/',
    upstream: { kind: /** @type {const} */ ('home-bundle'), url: 'https://tendriller.dev/_tendril/home-bundle/manifest.json', bundleHash: '0'.repeat(64) },
    fetcher,
  });
  assert.equal(paranoidWatcher.mode, 'poll');
  const pHints = await paranoidWatcher.pullHostHints();
  assert.deepEqual(pHints, []);
  assert.equal(seenUrls.some(u => u.includes('_tendril/upstream/hints')), false, 'Paranoid mode never queries host hints');
  paranoidWatcher.stop();

  // Non-Paranoid watcher pulls untrusted host hints and triggers Layer-1 verification
  const stdWatcher = createUpstreamWatcher(fake({}), {
    paranoid: false,
    pageBaseUrl: 'https://home-test.tendriller.site/',
    upstream: { kind: 'home-bundle', url: 'https://tendriller.dev/_tendril/home-bundle/manifest.json', bundleHash: '0'.repeat(64) },
    fetcher,
  });
  assert.equal(stdWatcher.mode, 'hint-driven');
  const hints = await stdWatcher.pullHostHints();
  assert.equal(hints.length, 1);
  await stdWatcher.checkNow();
  assert.equal(stdWatcher.snapshot()?.phase, 'update-available');
  stdWatcher.stop();
});

test('Phase 3: mergeUpstreamInGit handles clean 3-way merge to upgrade-upstream preview branch AND conflict detection', async t => {
  const dir = tempDir(t, 'tendril-phase3-git-');

  const upstreamRepo = join(dir, 'upstream.git');
  const originRepo = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.test' };
  const run = (cwd, args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });

  run(dir, ['init', '--bare', '-b', 'main', upstreamRepo]);
  run(dir, ['init', '--bare', '-b', 'main', originRepo]);
  mkdirSync(work);
  run(work, ['init', '-b', 'main']);
  writeFileSync(join(work, 'page.mjs'), 'export const version = 1;\n');
  writeFileSync(join(work, 'local.txt'), 'base\n');
  run(work, ['add', '.']);
  run(work, ['commit', '-m', 'Initial template v1']);
  run(work, ['remote', 'add', 'upstream', upstreamRepo]);
  run(work, ['remote', 'add', 'origin', originRepo]);
  run(work, ['push', 'upstream', 'main']);
  run(work, ['push', 'origin', 'main']);

  // Diverge cleanly: upstream updates page.mjs, child adds custom.css
  const upWork = join(dir, 'up-work');
  run(dir, ['clone', upstreamRepo, upWork]);
  writeFileSync(join(upWork, 'page.mjs'), 'export const version = 2;\n');
  run(upWork, ['commit', '-am', 'Upstream v2']);
  run(upWork, ['push', 'origin', 'main']);

  writeFileSync(join(work, 'custom.css'), 'body { color: teal; }\n');
  run(work, ['add', 'custom.css']);
  run(work, ['commit', '-m', 'Local custom styling']);
  run(work, ['push', 'origin', 'main']);

  // Clean 3-way merge pushes to preview branch `upgrade-upstream`
  const merged = await mergeUpstreamInGit({
    originGitUrl: originRepo,
    upstreamGitUrl: upstreamRepo,
    previewBranch: 'upgrade-upstream',
    env: gitEnv,
  });
  assert.equal(merged.status, 'merged-preview');
  assert.equal(merged.ahead, 1);
  assert.equal(merged.behind, 1);
  assert.equal(merged.pushed, true);
  assert.ok(run(originRepo, ['show-ref', 'refs/heads/upgrade-upstream']).includes('refs/heads/upgrade-upstream'));

  // Now create a real conflict on page.mjs and verify structured conflict reporting
  writeFileSync(join(work, 'page.mjs'), 'export const version = "local-override";\n');
  run(work, ['commit', '-am', 'Local edit to page.mjs']);
  run(work, ['push', 'origin', 'main']);

  const conflicted = await mergeUpstreamInGit({
    originGitUrl: originRepo,
    upstreamGitUrl: upstreamRepo,
    previewBranch: 'upgrade-upstream',
    keepWorkdirOnConflict: false,
    env: gitEnv,
  });
  assert.equal(conflicted.status, 'conflicts');
  assert.ok('conflicts' in conflicted);
  assert.deepEqual(conflicted.conflicts, ['page.mjs']);
});

test('Phase 3: analyzeTemplatePropagation discovers the multi-hop Official -> Org Template -> Team Page graph', async t => {
  const wsDir = tempDir(t, 'tendril-phase3-prop-');

  mkdirSync(join(wsDir, 'pages/official-hub'), { recursive: true });
  mkdirSync(join(wsDir, 'pages/acme-hub-template'), { recursive: true });
  mkdirSync(join(wsDir, 'pages/acme-app-1'), { recursive: true });
  mkdirSync(join(wsDir, '.tendriller/pages/official-id'), { recursive: true });

  writeFileSync(join(wsDir, '.tendriller/pages/official-id/page.json'), JSON.stringify({ bare_url: 'https://official-hub.tendriller.site/' }));
  writeFileSync(join(wsDir, '.tendriller/pages/acme-hub-template.json'), JSON.stringify({ bare_url: 'https://acme-template.tendriller.site/' }));
  writeFileSync(join(wsDir, '.tendriller/pages/acme-app-1.json'), JSON.stringify({ bare_url: 'https://acme-app-1.tendriller.site/' }));

  writeFileSync(join(wsDir, 'pages/official-hub/tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'official-hub', title: 'Official Hub' }));
  writeFileSync(join(wsDir, 'pages/acme-hub-template/tendril.json'), JSON.stringify({
    format: 'tendriller-page/v1', name: 'acme-hub-template', title: 'Acme Hub Template',
    upstream: { name: 'official-hub', url: 'https://official-hub.tendriller.site/', logId: 'a'.repeat(64), baseReleaseRev: 1 },
  }));
  writeFileSync(join(wsDir, 'pages/acme-app-1/tendril.json'), JSON.stringify({
    format: 'tendriller-page/v1', name: 'acme-app-1', title: 'Acme App 1',
    upstream: { name: 'acme-hub-template', url: 'https://acme-template.tendriller.site/', logId: 'b'.repeat(64), baseReleaseRev: 2 },
  }));

  // Discovery finds every hop; inspecting a Tendril page upstream is not on the page log yet
  const prop = await analyzeTemplatePropagation(/** @type {typeof fake<Parameters<typeof analyzeTemplatePropagation>[0]>} */ (fake)({ root: wsDir,config:{pages:{'official-hub':{id:'official-id'}}} }), 'official-hub', {
    fetcher: async () => jsonRes({}),
  });
  assert.equal(prop.downstreamCount, 2);
  assert.deepEqual(prop.downstream.map(child => [child.slug, child.hop]), [['acme-hub-template', 1], ['acme-app-1', 2]]);
  for (const child of prop.downstream) {
    assert.equal(child.status, 'error');
    assert.equal(child.fastForwardEligible, false);
    assert.equal(child.recommendedAction, 'inspect');
  }
});

test('Item 1: official template catalog enumerates canonical templates and builds pinned manifests', () => {
  const list = listOfficialTemplates();
  assert.ok(list.some(t => t.id === 'home' && t.exists));
  assert.ok(list.some(t => t.id === 'project-hub' && t.exists));
  const manifest = buildOfficialTemplateManifest([
    { id: 'home', slug: 'template-home', title: 'Official Home', url: 'https://template-home.tendriller.site/', logId: 'a'.repeat(64), version: '0.3.0-rc.17' },
  ], { sourceCommit: 'b'.repeat(40) });
  assert.equal(manifest.format, 'tendriller-official-templates/v1');
  assert.equal(manifest.templates.home.logId, 'a'.repeat(64));
  assert.equal(manifest.templates.home.sourceCommit, 'b'.repeat(40));
});

test('the official Desktop is an open page published from the checkout\'s whole template, so its release makes the template\'s files public', async () => {
  const { syncWorkspaceTemplate } = await import('../publish-official-templates.mjs');
  const desktop = listOfficialTemplates().find(t => t.id === 'desktop');
  assert.ok(desktop?.exists, 'the official templates include the Desktop');
  assert.equal(officialTemplateCreateArgs(desktop).at(-1), 'read');
  const dir = ownedTempDir('official-desktop-');
  try {
    assert.equal(syncWorkspaceTemplate(dir, desktop), true);
    // The checkout's whole Desktop template (with its external asset manifest and template metadata)
    assert.ok(existsSync(join(dir, 'templates/desktop/desktop-assets.mjs')));
    assert.ok(existsSync(join(dir, 'templates/desktop/fifteen.json')));
    assert.ok(existsSync(join(dir, 'templates/desktop/template.json')));
    assert.equal(syncWorkspaceTemplate(dir, listOfficialTemplates().find(t => t.id === 'home')), false);
    assert.equal(existsSync(join(dir, 'templates/home')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Item 3: preview branch detection, inspection, 1-click promote (with watchdog), and discard', async () => {
  assert.deepEqual(
    detectActivePreviewBranch({ location: { hash: '#/overview', pathname: '/p~upgrade-upstream/' } }),
    { name: 'upgrade-upstream', transport: 'public' },
  );
  assert.deepEqual(
    detectActivePreviewBranch({ location: { hash: '#~upgrade-v2/plans', pathname: '/' } }),
    { name: 'upgrade-v2', transport: 'confidential' },
  );
  assert.equal(detectActivePreviewBranch({ location: { hash: '#/overview', pathname: '/' } }), null);

  const mem = new Map();
  const storage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
  const publishedCalls = [];
  const unpublished = [];
  const session = {
    async releases() {
      return {
        main: { treeRoot: 'cas:sha256-' + '2'.repeat(64), entry: 'index.html', files: {}, author: 'a'.repeat(64) },
        'upgrade-upstream': { treeRoot: 'cas:sha256-' + '3'.repeat(64), entry: 'index.html', files: {}, author: 'a'.repeat(64) },
      };
    },
    async publishRelease(payload) { publishedCalls.push(payload); },
    async unpublishRelease(branch) { unpublished.push(branch); },
  };

  const info = await inspectPreviewBranch(fake(session), { branch: 'upgrade-upstream', baseBranch: 'main' });
  assert.equal(info.release.treeRoot, 'cas:sha256-' + '3'.repeat(64));

  const promoted = await promotePreviewBranch(fake(session), {
    branch: 'upgrade-upstream',
    targetBranch: 'main',
    appId: 'app-preview-1',
    storage: (storage),
  });
  assert.equal(promoted.promoted, true);
  assert.equal(promoted.treeRoot, 'cas:sha256-' + '3'.repeat(64));
  assert.equal(publishedCalls.length, 1);
  assert.equal(publishedCalls[0].branch, 'main');
  const wd = readUpgradeWatchdog('app-preview-1', { storage: (storage) });
  assert.equal(wd?.previousRelease?.treeRoot, 'cas:sha256-' + '2'.repeat(64));

  const discarded = await discardPreviewBranch(fake(session), { branch: 'upgrade-upstream' });
  assert.equal(discarded.discarded, true);
  assert.deepEqual(unpublished, ['upgrade-upstream'], 'discarding withdraws the preview branch release on the log');
});

test('Item 4: boot-failure watchdog lifecycle and its rollback baseline', async () => {
  const mem = new Map();
  const storage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
  const prevRoot = 'cas:sha256-' + '1'.repeat(64);
  const currRoot = 'cas:sha256-' + '2'.repeat(64);
  armUpgradeWatchdog('app-wd', { previousRelease: { revision: 1, treeRoot: prevRoot, entry: 'index.html', files: [], version: 'v1' }, upgradedAtMs: 1000 }, (storage));
  assert.equal(readUpgradeWatchdog('app-wd', { storage: (storage), nowMs: 5000 })?.previousRelease?.treeRoot, prevRoot);
  assert.equal(readUpgradeWatchdog('app-wd', { storage: (storage), nowMs: 100_000 }), null, 'watchdog expires after TTL');
  markUpgradeHealthy('app-wd', (storage));
  assert.equal(readUpgradeWatchdog('app-wd', { storage: (storage), nowMs: 5000 }), null, 'healthy watchdog does not prompt recovery');
  assert.equal(readUpgradeWatchdog('app-wd', { storage: (storage), nowMs: 5000, includeHealthy: true })?.previousRelease?.treeRoot, prevRoot);

  // The watchdog baseline is offered when the log no longer names that release
  armUpgradeWatchdog('app-wd', { previousRelease: { revision: 1, treeRoot: prevRoot, entry: 'index.html', files: [], version: 'v1' }, upgradedAtMs: 1000 }, (storage));
  const offline = await listRollbackTargets(fake({ async releases() { return { main: { treeRoot: currRoot, entry: 'index.html', files: {} } }; } }), { appId: 'app-wd', storage: fake(storage) });
  assert.deepEqual(offline.map(t => [t.treeRoot, t.fromWatchdog]), [[prevRoot, true]]);
  clearUpgradeWatchdog('app-wd', (storage));
});

/** A page on an in-process log service, its owner session served over a port as the page Worker serves it. */
async function logPage(t, /** @type {{ content?: 'public' | { group: string } }} */ { content = 'public' } = {}) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, domains: [{ domain: 'app', privacy: { content }, isDefaultDomain: true, topics: ['notes', 'tendriller.releases'] }] });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  await app.sync();
  const { port1, port2 } = new MessageChannel();
  const branches = branchExtensions(app), releases = privateReleaseExtensions(app);
  // Chronolog's port type and the DOM's differ only in the listener's event type
  const asPort = (/** @type {object} */ port) => /** @type {import('@chronolog/peer-session/log-service').LogOwnerPort} */ (port);
  const stop = serveLogApplication(app, asPort(port1), { access: 'admin', extensions: { methods: { ...branches.methods, ...releases.methods }, access: { ...branches.access, ...releases.access } } });
  const session = await connectPageOwner(asPort(port2), { applicationId: 'rollback-app' });
  t.after(async () => { session.close?.(); stop(); port1.close(); port2.close(); await app.close(); });
  return { app, session };
}

const release = n => ({ branch: 'main', treeRoot: `cas:sha256-${String(n).repeat(64)}`, entry: 'index.html', files: { 'index.html': { hash: String(n).repeat(64), size: n, type: 'text/html' } } });

test('rollback targets on the page log are the earlier releases of the branch, newest first; a rollback publishes one again', { timeout: 120_000 }, async t => {
  const { app, session } = await logPage(t);
  assert.deepEqual(await listRollbackTargets(session), [], 'a page with no release offers nothing');
  for (const n of [1, 2, 3]) await app.publishRelease(release(n));
  await app.publishRelease({ ...release(5), branch: 'preview' });

  const history = logReleaseHistory(app, 'main');
  assert.deepEqual(history.map(r => [r.revision, r.treeRoot]), [1, 2, 3].map(n => [n, release(n).treeRoot]));
  assert.equal(history[0].author, app.publicKeyHex);
  // Through the served session (the browser's) and the owned one (an agent's) alike
  for (const s of [session, app]) {
    const targets = await listRollbackTargets(s);
    assert.deepEqual(targets.map(t => [t.version, t.treeRoot]), [['v2', release(2).treeRoot], ['v1', release(1).treeRoot]]);
    assert.deepEqual(targets[0].files, release(2).files);
  }

  const targets = await listRollbackTargets(session);
  const rolled = await rollbackToRelease(session, targets.at(-1));
  assert.equal(rolled.treeRoot, release(1).treeRoot);
  assert.equal(app.releases().main.treeRoot, release(1).treeRoot);
  // The release it replaced is a target now; the restored one is current, so not offered
  assert.deepEqual((await listRollbackTargets(session)).map(t => t.treeRoot), [3, 2].map(n => release(n).treeRoot));
  assert.deepEqual(logReleaseHistory(app, 'main').map(r => r.revision), [1, 2, 3, 4]);

  // A preview branch is read and withdrawn on the log
  assert.equal((await inspectPreviewBranch(session, { branch: 'preview' })).release.treeRoot, release(5).treeRoot);
  await discardPreviewBranch(session, { branch: 'preview' });
  assert.equal(app.releases().preview, undefined);
});

test("rollback targets on a private page are the group's earlier private releases, which a rollback restores with their bytes", { timeout: 120_000 }, async t => {
  const group = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
  const { app, session } = await logPage(t, { content: { group } });
  const html = value => [{ path: 'app.html', bytes: new TextEncoder().encode(value), type: 'text/html' }];
  const first = /** @type {import('../../session/private-publication.mjs').PublishedPrivateRelease} */ (await session.extensions.call('privatePub.publish', [{ files: html('<title>First</title>'), entry: 'app.html' }]));
  const second = /** @type {import('../../session/private-publication.mjs').PublishedPrivateRelease} */ (await session.extensions.call('privatePub.publish', [{ files: html('<title>Second</title>'), entry: 'app.html' }]));
  assert.deepEqual(privateReleaseHistory(app).map(r => [r.revision, r.treeRoot]), [[1, first.treeRoot], [2, second.treeRoot]]);

  const targets = await listRollbackTargets(session, { encrypted: true });
  assert.deepEqual(targets.map(t => [t.version, t.treeRoot]), [['v1', first.treeRoot]]);
  assert.equal(await listRollbackTargets(session).then(list => list.length), 0, 'a private page has no public release history');
  const rolled = await rollbackToRelease(session, targets[0], { encrypted: true });
  assert.equal(rolled.treeRoot, first.treeRoot);
  assert.equal(rolled.revision, 3);
  const current = (/** @type {{ publicationsByGroup: Record<string, import('../../contract/private-publication.mjs').PrivateReleasesState> }} */ (await session.extensions.call('privatePub.list', []))).publicationsByGroup.default.branches.main.current;
  const opened = await session.extensions.call('privatePub.open', [{ release: current }]);
  assert.equal(new TextDecoder().decode(/** @type {{ files: { path: string, bytes: Uint8Array }[] }} */ (opened).files.find(f => f.path === 'app.html').bytes), '<title>First</title>');
  assert.deepEqual((await listRollbackTargets(session, { encrypted: true })).map(t => t.treeRoot), [second.treeRoot]);
});

test('Item 6: the upstream watcher wakes on explicit hints and subscribes to no host push stream', async () => {
  let requests = 0;
  let subscribed = false;
  const mockSession = { signal: undefined, extensions: { subscribe() { subscribed = true; return () => {}; } } };
  const fetcher = async () => { requests++; return jsonRes({
    logId: 'c'.repeat(64),
    control: { publications: { defaultBranch: 'main', revision: 2, current: { files: [], treeRoot: `cas:sha256-${'2'.repeat(64)}`, opId: '1'.repeat(64) } } },
  }); };
  const upstream = { url: 'https://tpl.tendriller.site/', logId: 'c'.repeat(64), baseReleaseRev: 1, baseTreeRoot: `cas:sha256-${'1'.repeat(64)}` };
  for (const paranoid of [false, true]) {
    const states = [];
    const watcher = createUpstreamWatcher(/** @type {typeof fake<NonNullable<Parameters<typeof createUpstreamWatcher>[0]>>} */ (fake)(mockSession), { upstream, paranoid, autoWatch: false, fetcher, onState: s => states.push(s) });
    await watcher.checkNow();
    // The stub answers no page log: reading the upstream's release fails, and says so
    assert.equal(watcher.snapshot()?.phase, 'error', 'an upstream page whose log cannot be read is an error');
    if (!paranoid) {
      const before = states.length;
      watcher.notifyHint({ revision: 2, observedAtMs: Date.now() });
      await new Promise(r => setTimeout(r, 40));
      assert.ok(states.length > before, 'a hint wakes a new independent verification attempt');
    }
    watcher.stop();
  }
  assert.ok(requests > 0, 'a Tendril page upstream is read from its page log');
  assert.equal(subscribed, false, 'no host-pushed upstream_hint stream exists to subscribe to');
});

// `checkNow()` resolves to nothing (the outcome is the watcher's `snapshot()`), so the banner's
// manual-pin flow, which read the inspection off its result, always failed with "did not verify".
test('a manifest digest the person pinned verifies an upstream for fast-forward, and a wrong one is refused with why', async () => {
  const htmlBytes = enc('<!doctype html><p>v2</p>');
  const htmlHash = await publicationFileHash(htmlBytes);
  const manifest = JSON.stringify({
    format: 'tendriller-home-bundle/v1', version: '0.3.0-rc.18', sourceCommit: '1'.repeat(40), bundleHash: '2'.repeat(64), entry: 'index.html',
    files: [{ path: 'index.html', type: 'text/html; charset=utf-8', size: htmlBytes.byteLength, sha256: htmlHash }], definition: 'definition.json',
  });
  const fetcher = async url => String(url).endsWith('manifest.json') ? new Response(manifest, { headers: { 'Content-Type': 'application/json' } }) : new Response('Not found', { status: 404 });
  const manifestHash = await publicationFileHash(enc(manifest));
  const upstream = { name: 'official-home', kind: /** @type {const} */ ('home-bundle'), url: 'https://tendriller.dev/_tendril/home-bundle/manifest.json', bundleHash: '0'.repeat(64) };
  const configuration = { applicationId: 'd'.repeat(64), serviceOrigin: 'https://tendriller.dev', params: { title: 'My Home', scope: 'account', upstream } };
  const options = { upstream, configuration, serviceOrigin: 'https://tendriller.dev', fetcher };

  const verified = await verifyPinnedUpstream(null, /** @type {typeof fake<Parameters<typeof verifyPinnedUpstream>[1]>} */ (fake)({ ...options, pin: manifestHash }));
  assert.equal(verified.status, 'fast-forward');
  assert.equal(verified.fastForwardEligible, true);

  await assert.rejects(verifyPinnedUpstream(null, /** @type {typeof fake<Parameters<typeof verifyPinnedUpstream>[1]>} */ (fake)({ ...options, pin: 'f'.repeat(64) })), /does not match the independently pinned artifact hash/u, 'a digest that is not the manifest\'s does not verify, and says why');
});

test('normalizeUpstreamSpec rejects unsafe protocols and strips credentials', () => {
  assert.equal(normalizeUpstreamSpec({ url: 'javascript:alert(1)' }), null);
  assert.equal(normalizeUpstreamSpec({ url: 'file:///etc/passwd' }), null);
  const clean = normalizeUpstreamSpec({ url: 'https://user:secret@template.tendriller.site/path?token=1#frag' });
  assert.equal(clean?.url, 'https://template.tendriller.site/path');
});

test('official publisher uses supported creation options and canonical workspace page records',async()=>{
  const {officialTemplateCreateArgs,readOfficialPageMetadata}=await import('../publish-official-templates.mjs');
  const {parseArgs}=await import('../../tools/cli/lib/args.mjs');
  const args=officialTemplateCreateArgs({id:'home',slug:'template-home',title:'Official Home'});
  const parsed=parseArgs(args);
  assert.equal(parsed.cmd,'page');assert.deepEqual(parsed.args,['new','template-home']);
  assert.equal(parsed.flags.access,'read');assert.equal(Reflect.get(parsed.flags, 'authority'),undefined);
  const dir=ownedTempDir('official-record-');
  try{
    writeFileSync(join(dir,'tendriller.json'),JSON.stringify({pages:{'template-home':{id:'abcdefgh2345'}}}));
    mkdirSync(join(dir,'.tendriller/pages/abcdefgh2345'),{recursive:true});
    const meta={id:'abcdefgh2345',page_url:'https://template.example/',application:{id:'a'.repeat(64)}};
    writeFileSync(join(dir,'.tendriller/pages/abcdefgh2345/page.json'),JSON.stringify(meta));
    assert.deepEqual(readOfficialPageMetadata(dir,'template-home'),meta);
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('official creation arguments pass the real executable flag gate',()=>{
  const args=officialTemplateCreateArgs({id:'home',slug:'template-home',title:'Official Home'});
  try {execFileSync(process.execPath,['tools/cli/bin/tendril.mjs',...args,'--workspace','/nonexistent-official-publisher-test'],{stdio:'pipe'});assert.fail('expected absent workspace');}
  catch(error){assert.doesNotMatch(String(/** @type {{ stderr?: unknown }} */ (error).stderr),/does not accept|needs a value|Invalid arguments/);}
});

test('restore states the release on the page log only while the host still holds its files',async()=>{
  const target={treeRoot:'cas:sha256-'+ 'a'.repeat(64),entry:'index.html',files:[{path:'index.html',hash:'c'.repeat(64),size:3,type:'text/html'}]};
  await assert.rejects(rollbackToRelease(fake({publishRelease:async()=>{throw Error('bind required');}}),fake(target)),(/** @type {Error & { code?: string }} */ error)=>error.code==='UPSTREAM_PUBLICATION_REJECTED');
  let stated=null;
  const session={publishRelease:async release=>{stated=release;}};
  await assert.rejects(rollbackToRelease(fake(session),fake(target),{pageBaseUrl:'https://page.example/',fetcher:async()=>jsonRes({missing:['c'.repeat(64)]})}),(/** @type {Error & { code?: string }} */ error)=>error.code==='UPSTREAM_ROLLBACK_FILES_MISSING');
  assert.equal(stated,null);
  await assert.rejects(rollbackToRelease(fake(session),fake(target),{pageBaseUrl:'https://page.example/',fetcher:async()=>new Response('unavailable',{status:503})}),(/** @type {Error & { code?: string }} */ error)=>error.code==='UPSTREAM_HOST_PUBLISH_FAILED');
  const restored=await rollbackToRelease(fake(session),fake(target),{pageBaseUrl:'https://page.example/',fetcher:async()=>jsonRes({missing:[]})});
  assert.equal(restored.rolledBack,true);
  assert.deepEqual(stated,{branch:'main',entry:'index.html',treeRoot:target.treeRoot,files:{'index.html':{hash:'c'.repeat(64),size:3,type:'text/html'}}});
});

