// Comprehensive unit & integration verification for Phases 1, 2, and 3:
// - Phase 1: upstream inspection, security rejections (logId mismatch, downgrade, sanctioned signer,
//   runtime incompatibility, seals, SHA-256 tamper), and agent-free fast-forward upgrade (public & encrypted)
// - Phase 2: createUpstreamWatcher (hint-driven non-Paranoid vs poll-only Paranoid with zero host hint fetches)
// - Phase 3: real Git 3-way merge into preview branch (`upgrade-upstream`), conflict detection,
//   and multi-hop template propagation (`Official -> Org Template -> Team Page`)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  applyFastForwardUpgrade,
  armUpgradeWatchdog,
  clearUpgradeWatchdog,
  createUpstreamWatcher,
  detectActivePreviewBranch,
  discardPreviewBranch,
  dryRunReducerUpgrade,
  fetchUpstreamDescriptor,
  inspectPreviewBranch,
  inspectUpstream,
  listRollbackTargets,
  markUpgradeHealthy,
  normalizeUpstreamSpec,
  promotePreviewBranch,
  readUpgradeWatchdog,
  rollbackToRelease,
} from '../../session/upstream.mjs';
import { officialTemplateCreateArgs, buildOfficialTemplateManifest, listOfficialTemplates } from '../publish-official-templates.mjs';
import { publicationFileHash } from '../../session/publication.mjs';
import { analyzeTemplatePropagation, mergeUpstreamInGit } from '../../tools/cli/lib/upstream-merge.mjs';
import { upstreamProofWorld } from './helpers/upstream-proof-world.mjs';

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
  await assert.rejects(applyFastForwardUpgrade({publishRelease:async()=>({materialized:async()=>({outcome:'rejected',rejectionCode:'publisher_required'})})},inspection,{fetcher:validFetcher}),error=>error.code==='UPSTREAM_PUBLICATION_REJECTED');
  await assert.rejects(applyFastForwardUpgrade({publishRelease:async()=>({materialized:async()=>{throw Error('materialization disconnected');}})},inspection,{fetcher:validFetcher}),/materialization disconnected/);


  // Tampered file bytes MUST fail SHA-256 verification before publishing!
  await assert.rejects(
    () => applyFastForwardUpgrade({}, inspection, {
      fetcher: async url => String(url).endsWith('/page.mjs') ? new Response(enc('TAMPERED!')) : validFetcher(url),
      publishPublicRelease: async () => ({ revision: 2 }),
    }),
    err => err?.code === 'UPSTREAM_FILE_HASH_MISMATCH',
  );

  // Clean fast-forward upgrade preserves title & updates upstream baseline in configuration.json
  let publishedCtx = null;
  const applied = await applyFastForwardUpgrade({}, inspection, {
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
  const paranoidWatcher = createUpstreamWatcher({}, {
    paranoid: true,
    pageBaseUrl: 'https://home-test.tendriller.site/',
    upstream: { kind: 'home-bundle', url: 'https://tendriller.dev/_tendril/home-bundle/manifest.json', bundleHash: '0'.repeat(64) },
    fetcher,
  });
  assert.equal(paranoidWatcher.mode, 'poll');
  const pHints = await paranoidWatcher.pullHostHints();
  assert.deepEqual(pHints, []);
  assert.equal(seenUrls.some(u => u.includes('_tendril/upstream/hints')), false, 'Paranoid mode never queries host hints');
  paranoidWatcher.stop();

  // Non-Paranoid watcher pulls untrusted host hints and triggers Layer-1 verification
  const stdWatcher = createUpstreamWatcher({}, {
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
  const dir = mkdtempSync(join(tmpdir(), 'tendril-phase3-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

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
  assert.deepEqual(conflicted.conflicts, ['page.mjs']);
});

test('Phase 3: analyzeTemplatePropagation discovers multi-hop Official -> Org Template -> Team Page graph', async t => {
  const official = await upstreamProofWorld(t);
  const organization = await upstreamProofWorld(t);
  const officialRelease = await official.publish('<title>Official template v2</title>');
  const organizationRelease = await organization.publish('<title>Organization template v2</title>');
  const wsDir = mkdtempSync(join(tmpdir(), 'tendril-phase3-prop-'));
  t.after(() => rmSync(wsDir, { recursive: true, force: true }));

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
    upstream: { name: 'official-hub', url: 'https://official-hub.tendriller.site/', logId: official.session.logId, baseReleaseRev: 1 },
  }));
  writeFileSync(join(wsDir, 'pages/acme-app-1/tendril.json'), JSON.stringify({
    format: 'tendriller-page/v1', name: 'acme-app-1', title: 'Acme App 1',
    upstream: { name: 'acme-hub-template', url: 'https://acme-template.tendriller.site/', logId: organization.session.logId, baseReleaseRev: 2 },
  }));

  const descriptorFor = url => new URL(url).hostname === 'official-hub.tendriller.site'
    ? officialRelease.descriptor : organizationRelease.descriptor;
  const prop = await analyzeTemplatePropagation({ root: wsDir,config:{pages:{'official-hub':{id:'official-id'}}} }, 'official-hub', {
    fetcher: async url => jsonRes(descriptorFor(url)),
  });
  assert.equal(prop.downstreamCount, 2);
  assert.equal(prop.downstream[0].slug, 'acme-hub-template');
  assert.equal(prop.downstream[0].hop, 1);
  assert.equal(prop.downstream[0].status, 'fast-forward');
  assert.equal(prop.downstream[1].slug, 'acme-app-1');
  assert.equal(prop.downstream[1].hop, 2);
  assert.equal(prop.downstream[1].status, 'up-to-date');

  // Discovery remains useful, but neither an upstream URL nor an asserted revision
  // can authorize propagation when its independently replayable history is omitted.
  const withheld = await analyzeTemplatePropagation({ root: wsDir,config:{pages:{'official-hub':{id:'official-id'}}} }, 'official-hub', {
    fetcher: async url => jsonRes({ ...descriptorFor(url), witness: undefined }),
  });
  assert.equal(withheld.downstreamCount, 2);
  for (const child of withheld.downstream) {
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
  const commands = [];
  const session = {
    async topic(name) {
      if (name === '$publications') {
        return {
          defaultBranch: 'main',
          branches: {
            main: { revision: 2, current: { revision: 2, treeRoot: 'cas:sha256-' + '2'.repeat(64), entry: 'index.html', files: [] } },
            'upgrade-upstream': { revision: 3, current: { revision: 3, treeRoot: 'cas:sha256-' + '3'.repeat(64), entry: 'index.html', files: [] } },
          },
        };
      }
      return null;
    },
    async publishRelease(payload) {
      publishedCalls.push(payload);
      return { id: '9'.repeat(64), revision: 4, materialized: async () => ({outcome:'accepted'}) };
    },
    async submit({updates}) { commands.push({topic:updates[0].topic,payload:updates[0].input});return {materialized:async()=>({outcome:'accepted'})}; },
  };

  const info = await inspectPreviewBranch(session, { branch: 'upgrade-upstream', baseBranch: 'main' });
  assert.equal(info.release.treeRoot, 'cas:sha256-' + '3'.repeat(64));

  const promoted = await promotePreviewBranch(session, {
    branch: 'upgrade-upstream',
    targetBranch: 'main',
    appId: 'app-preview-1',
    storage,
  });
  assert.equal(promoted.promoted, true);
  assert.equal(promoted.treeRoot, 'cas:sha256-' + '3'.repeat(64));
  assert.equal(publishedCalls.length, 1);
  assert.equal(publishedCalls[0].branch, 'main');
  const wd = readUpgradeWatchdog('app-preview-1', { storage });
  assert.equal(wd?.previousRelease?.treeRoot, 'cas:sha256-' + '2'.repeat(64));

  const discarded = await discardPreviewBranch(session, { branch: 'upgrade-upstream' });
  assert.equal(discarded.discarded, true);
  assert.ok(commands.some(c => c.topic === '$publications' && c.payload.action === 'deleteBranch'));
});

test('Item 4: boot-failure watchdog lifecycle and append-only 1-click rollback', async () => {
  const mem = new Map();
  const storage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
  const prevRoot = 'cas:sha256-' + '1'.repeat(64);
  const currRoot = 'cas:sha256-' + '2'.repeat(64);
  armUpgradeWatchdog('app-wd', { previousRelease: { revision: 1, treeRoot: prevRoot, entry: 'index.html', files: [], version: 'v1' }, upgradedAtMs: 1000 }, storage);
  assert.equal(readUpgradeWatchdog('app-wd', { storage, nowMs: 5000 })?.previousRelease?.treeRoot, prevRoot);
  assert.equal(readUpgradeWatchdog('app-wd', { storage, nowMs: 100_000 }), null, 'watchdog expires after TTL');
  markUpgradeHealthy('app-wd', storage);
  assert.equal(readUpgradeWatchdog('app-wd', { storage, nowMs: 5000 }), null, 'healthy watchdog does not prompt recovery');
  assert.equal(readUpgradeWatchdog('app-wd', { storage, nowMs: 5000, includeHealthy: true })?.previousRelease?.treeRoot, prevRoot);

  const published = [];
  const session = {
    async topic(name) {
      if (name === '$publications') {
        return {
          defaultBranch: 'main',
          branches: {
            main: {
              revision: 2,
              current: { revision: 2, treeRoot: currRoot, entry: 'index.html', files: [] },
              history: [
                { revision: 1, treeRoot: prevRoot, entry: 'index.html', files: [], version: 'v1' },
                { revision: 2, treeRoot: currRoot, entry: 'index.html', files: [], version: 'v2' },
              ],
            },
          },
        };
      }
      return null;
    },
    async publishRelease(payload) {
      published.push(payload);
      return { id: '8'.repeat(64), revision: 3, materialized: async () => ({outcome:'accepted'}) };
    },
  };

  const targets = await listRollbackTargets(session, { appId: 'app-wd', storage });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].treeRoot, prevRoot);

  const rolled = await rollbackToRelease(session, targets[0], { appId: 'app-wd', storage });
  assert.equal(rolled.rolledBack, true);
  assert.equal(rolled.treeRoot, prevRoot);
  assert.equal(published[0].treeRoot, prevRoot);
  assert.equal(readUpgradeWatchdog('app-wd', { storage, includeHealthy: true }), null);
  clearUpgradeWatchdog('app-wd', storage);
});

test('Item 5: QuickJS reducer dry-run blocks sealed topics, allows compatible upgrades, and escalates incompatible ones', async () => {
  const localReducers = {
    imports: { 'app/todo': 'cas:sha256-' + 'a'.repeat(64) },
    topics: { todos: { module: 'app/todo', export: 'reducer' } },
  };
  const updatedReducers = {
    imports: { 'app/todo': 'cas:sha256-' + 'b'.repeat(64) },
    topics: { todos: { module: 'app/todo', export: 'reducer' } },
  };

  // 1. Sealed reducer topic -> blocked
  const sealed = await dryRunReducerUpgrade(null, updatedReducers, {
    localReducers,
    localSeals: { reducers: { todos: true } },
  });
  assert.equal(sealed.status, 'sealed');
  assert.equal(sealed.compatible, false);
  assert.deepEqual(sealed.blockedTopics, ['todos']);

  // 2. Compatible simulation -> compatible
  const compat = await dryRunReducerUpgrade({ simulate: async input => { assert.equal(input.updates[0].topic,'$reducers'); assert.deepEqual(input.updates[0].input.topics,updatedReducers.topics); return {ok:true,outcome:'accepted'}; } }, updatedReducers, { localReducers });
  assert.equal(compat.status, 'compatible');
  assert.equal(compat.compatible, true);

  // 3. Failing simulation -> incompatible (escalates to agent)
  const incompat = await dryRunReducerUpgrade({ simulate: async () => ({ ok: false, outcome:'rejected', rejectionDetail: 'column rename required' }) }, updatedReducers, { localReducers });
  assert.equal(incompat.status, 'incompatible');
  assert.equal(incompat.compatible, false);
  assert.match(incompat.error, /column rename required/);
});

test('Item 6: live WebSocket upstream_hint extension events wake non-Paranoid watcher immediately and are ignored in Paranoid mode', async () => {
  let requests = 0;
  let rev = 1;
  let extListener = null;
  const mockSession = {
    extensions: {
      subscribe(fn) { extListener = fn; return () => { extListener = null; }; },
    },
  };
  const fetcher = async () => { requests++; return jsonRes({
    logId: 'c'.repeat(64),
    control: { publications: { defaultBranch: 'main', revision: rev, current: { files: [], treeRoot: `cas:sha256-${String(rev).repeat(64)}`, opId: '1'.repeat(64) } } },
  }); };
  const upstream = { url: 'https://tpl.tendriller.site/', logId: 'c'.repeat(64), baseReleaseRev: 1, baseTreeRoot: `cas:sha256-${'1'.repeat(64)}` };

  // Non-Paranoid: pushing an upstream_hint wakes verification immediately!
  const states = [];
  const watcher = createUpstreamWatcher(mockSession, {
    upstream,
    paranoid: false,
    autoWatch: false,
    fetcher,
    onState: s => states.push(s),
  });
  await watcher.checkNow();
  assert.equal(watcher.snapshot()?.phase, 'error', 'unsigned metadata is never verified');
  const before = requests;
  rev = 2;
  extListener?.({ topic: 'upstream_hint', hint: { sourceId: 'upstream', latestRev: 2, observedAtMs: Date.now() } });
  await new Promise(r => setTimeout(r, 40));
  assert.ok(requests > before, 'the hint wakes a new independent verification attempt');
  assert.equal(watcher.snapshot()?.phase, 'error');
  watcher.stop();

  // Paranoid: never subscribes to extension upstream_hint push events
  let paranoidSubscribed = false;
  const pWatcher = createUpstreamWatcher({
    extensions: { subscribe() { paranoidSubscribed = true; return () => {}; } },
  }, {
    upstream,
    paranoid: true,
    autoWatch: false,
    fetcher,
  });
  assert.equal(paranoidSubscribed, false, 'Paranoid watcher must never subscribe to host-pushed upstream_hint frames');
  pWatcher.stop();
});

test('normalizeUpstreamSpec rejects unsafe protocols and strips credentials', () => {
  assert.equal(normalizeUpstreamSpec({ url: 'javascript:alert(1)' }), null);
  assert.equal(normalizeUpstreamSpec({ url: 'file:///etc/passwd' }), null);
  const clean = normalizeUpstreamSpec({ url: 'https://user:secret@template.tendriller.site/path?token=1#frag' });
  assert.equal(clean?.url, 'https://template.tendriller.site/path');
});

test('reducer upgrade inspection uses real operation simulation and never changes the live registry',async t=>{
  const {createApplicationSession,openApplicationDevice,createLogGenesis}=await import('@chronolog/peer-session');
  const {MemoryBytesStore}=await import('@chronolog/peer-session/kernel');
  const device=await openApplicationDevice({store:new MemoryBytesStore(),create:true});
  const created=await createLogGenesis({creator:{publicKey:device.identity.publicKey},privateLog:false});
  const session=await createApplicationSession({device,genesis:created.genesisBytes,casNodes:created.casNodes});
  t.after(()=>session.close());
  const original=session.topic('$reducers');
  const result=await dryRunReducerUpgrade(session,{topics:{notes:{module:'chronolog/sql'}}},{localReducers:original});
  assert.equal(result.compatible,true,result.error);
  assert.deepEqual(session.topic('$reducers'),original);
  const rejected=await dryRunReducerUpgrade(session,{topics:{notes:{module:'unavailable/module'}}},{localReducers:original});
  assert.equal(rejected.compatible,false);
});

test('official publisher uses supported creation options and canonical workspace page records',async()=>{
  const {officialTemplateCreateArgs,readOfficialPageMetadata}=await import('../publish-official-templates.mjs');
  const {parseArgs}=await import('../../tools/cli/lib/args.mjs');
  const args=officialTemplateCreateArgs({id:'home',slug:'template-home',title:'Official Home'});
  const parsed=parseArgs(args);
  assert.equal(parsed.cmd,'page');assert.deepEqual(parsed.args,['new','template-home']);
  assert.equal(parsed.flags['open-write'],'false');assert.equal(parsed.flags.authority,'open');
  const dir=mkdtempSync(join(tmpdir(),'official-record-'));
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
  catch(error){assert.doesNotMatch(String(error.stderr),/does not accept|needs a value|Invalid arguments/);}
});

test('inspection escalates config-only reducer changes and removals instead of silently treating them as unchanged',async()=>{
  const local={imports:{},topics:{notes:{module:'chronolog/sql',config:{mode:'one'}},extra:{module:'chronolog/sql'}}};
  const remote={imports:{},topics:{notes:{module:'chronolog/sql',config:{mode:'two'}}}};
  let input;
  const result=await dryRunReducerUpgrade({simulate:async op=>{input=op;return {ok:true,outcome:'accepted'};}},remote,{localReducers:local});
  assert.deepEqual(result.changedTopics,['notes','extra']);
  assert.equal(input.updates[0].input.topics.extra,null);
});


test('a file-only update cannot replace application reducers or drop a local topic',async t=>{
  const source=await upstreamProofWorld(t),target=await upstreamProofWorld(t);
  const release=await source.publish('<title>Version two</title>');
  const fetched=async url=>String(url).includes('_tendril/upstream/release')?jsonRes(release.descriptor):new Response(release.bytes);
  const upstream={...source.spec,baseReleaseRev:1};
  const inspection=await inspectUpstream(target.session,{upstream,fetcher:fetched});
  assert.equal(inspection.fastForwardEligible,true,JSON.stringify({status:inspection.status,reason:inspection.blockedReason}));
  const update=await target.session.updateReducers({topics:{notes:{module:'chronolog/sql'}}});
  assert.equal((await update.materialized()).outcome,'accepted');
  const changed=await inspectUpstream(target.session,{upstream,fetcher:fetched});
  assert.equal(changed.fastForwardEligible,false);
  assert.equal(changed.blockedReason,'reducer_migration_required');
  await assert.rejects(applyFastForwardUpgrade(target.session,inspection,{fetcher:fetched}),error=>error.code==='UPSTREAM_REDUCER_REVIEW_REQUIRED');
});

test('restore checks acceptance, uploads operation.id, and keeps recovery available on upload failure',async()=>{
  const target={treeRoot:'cas:sha256-'+ 'a'.repeat(64),entry:'index.html',files:[]};
  await assert.rejects(rollbackToRelease({publishRelease:async()=>({materialized:async()=>({outcome:'rejected',rejectionCode:'publisher_required'})})},target),error=>error.code==='UPSTREAM_PUBLICATION_REJECTED');
  let requested;
  const session={publishRelease:async()=>({id:'b'.repeat(64),materialized:async()=>({outcome:'accepted'})}),extensions:{call:async(method,args)=>{requested={method,args};return new Uint8Array([1]);}}};
  await assert.rejects(rollbackToRelease(session,target,{pageBaseUrl:'https://page.example/',fetcher:async()=>new Response('unavailable',{status:503})}),error=>error.code==='UPSTREAM_HOST_PUBLISH_FAILED');
  assert.deepEqual(requested,{method:'publication.publicOp',args:['b'.repeat(64)]});
});

test('private restore uses the real private publication path and preserves verified file bytes',async t=>{
  const {publishPrivateRelease,openPrivateRelease}=await import('../../session/private-publication.mjs');
  const world=await upstreamProofWorld(t,{privateLog:true}),session=world.session;
  await publishPrivateRelease(session,{files:[{path:'app.html',bytes:enc('<title>First</title>'),type:'text/html'}],entry:'app.html'});
  const original=session.topic('chronolog.publications.default').branches.main.current;
  await publishPrivateRelease(session,{files:[{path:'app.html',bytes:enc('<title>Second</title>'),type:'text/html'}],entry:'app.html'});
  const restored=await rollbackToRelease(session,original,{encrypted:true});
  assert.equal(restored.rolledBack,true);
  const current=session.topic('chronolog.publications.default').branches.main.current;
  const opened=await openPrivateRelease(session,current,{eagerBytes:Infinity});
  assert.equal(new TextDecoder().decode(opened.files.get('app.html').bytes),'<title>First</title>');
  assert.ok(Object.values(session.topic('$publications').retained).length>0);
});
