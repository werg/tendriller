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
import {
  createTeamAuthorityBridge,
  createTeamAuthorityGrant,
  endorseTeamAuthorityGrant,
} from '../../session/team-authority.mjs';
import { createLogGenesis, createSigningIdentity, exportSigningIdentity } from '@chronolog/peer-session';
import { authorityRecord } from '../../contract/authority.mjs';
import { buildOfficialTemplateManifest, listOfficialTemplates } from '../publish-official-templates.mjs';
import { publicationFileHash } from '../../session/publication.mjs';
import { analyzeTemplatePropagation, mergeUpstreamInGit } from '../../tools/cli/lib/upstream-merge.mjs';

const enc = s => new TextEncoder().encode(s);
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test('Phase 1: inspectUpstream enforces logId pinning, monotonic revision, sanctioned signers, runtime compatibility, and SHA-256 integrity', async () => {
  const upstreamLogId = 'a'.repeat(64);
  const honestSigner = 'b'.repeat(128);
  const badSigner = 'c'.repeat(128);
  const htmlBytes = enc('<!doctype html><title>{{title}}</title><p>v2</p>');
  const jsBytes = enc('console.log("v2");');
  const htmlHash = await publicationFileHash(htmlBytes);
  const jsHash = await publicationFileHash(jsBytes);

  // 1. logId mismatch must fail closed
  await assert.rejects(
    () => inspectUpstream(null, {
      upstream: { url: 'https://template.tendriller.site/', logId: upstreamLogId, branch: 'main' },
      fetcher: async () => jsonRes({
        logId: 'f'.repeat(64),
        control: { publications: { defaultBranch: 'main', revision: 2, current: { files: [] } } },
      }),
    }),
    err => err?.code === 'UPSTREAM_LOG_ID_MISMATCH',
  );

  // 2. Downgrade revision must fail closed
  await assert.rejects(
    () => inspectUpstream(null, {
      upstream: { url: 'https://template.tendriller.site/', logId: upstreamLogId, baseReleaseRev: 5, branch: 'main' },
      fetcher: async () => jsonRes({
        logId: upstreamLogId,
        control: { publications: { defaultBranch: 'main', revision: 4, current: { files: [], opId: '1'.repeat(64) } } },
      }),
    }),
    err => err?.code === 'UPSTREAM_DOWNGRADE_REFUSED',
  );

  // 3. Sanctioned signer in $builders must fail closed
  await assert.rejects(
    () => inspectUpstream(null, {
      upstream: { url: 'https://template.tendriller.site/', logId: upstreamLogId, branch: 'main' },
      fetcher: async () => jsonRes({
        logId: upstreamLogId,
        control: {
          builders: { distrusted: [badSigner] },
          publications: { defaultBranch: 'main', revision: 2, current: { files: [], author: badSigner, opId: '1'.repeat(64) } },
        },
      }),
    }),
    err => err?.code === 'UPSTREAM_SIGNER_SANCTIONED',
  );

  // 4. Incompatible QuickJS runtime blocks cleanly instead of breaking replay
  const mockSessionRuntime = {
    async topic(name) {
      if (name === '$reducers') return { runtime: { js: 'quickjs-ng@0.32.0-chronolog.3' } };
      return null;
    },
  };
  const blocked = await inspectUpstream(mockSessionRuntime, {
    upstream: { url: 'https://template.tendriller.site/', logId: upstreamLogId, branch: 'main' },
    fetcher: async () => jsonRes({
      logId: upstreamLogId,
      control: {
        reducers: { runtime: { js: 'quickjs-ng@9.9.9-future' } },
        publications: { defaultBranch: 'main', revision: 2, current: { files: [], author: honestSigner, opId: '1'.repeat(64) } },
      },
    }),
  });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.blockedReason, 'runtime_incompatible');
  assert.equal(blocked.fastForwardEligible, false);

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
        },
      },
    },
    fetcher: validFetcher,
  });
  assert.equal(inspection.status, 'fast-forward');
  assert.equal(inspection.fastForwardEligible, true);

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
  const wsDir = mkdtempSync(join(tmpdir(), 'tendril-phase3-prop-'));
  t.after(() => rmSync(wsDir, { recursive: true, force: true }));

  mkdirSync(join(wsDir, 'pages/official-hub'), { recursive: true });
  mkdirSync(join(wsDir, 'pages/acme-hub-template'), { recursive: true });
  mkdirSync(join(wsDir, 'pages/acme-app-1'), { recursive: true });
  mkdirSync(join(wsDir, '.tendriller/pages'), { recursive: true });

  writeFileSync(join(wsDir, '.tendriller/pages/official-hub.json'), JSON.stringify({ bare_url: 'https://official-hub.tendriller.site/' }));
  writeFileSync(join(wsDir, '.tendriller/pages/acme-hub-template.json'), JSON.stringify({ bare_url: 'https://acme-template.tendriller.site/' }));
  writeFileSync(join(wsDir, '.tendriller/pages/acme-app-1.json'), JSON.stringify({ bare_url: 'https://acme-app-1.tendriller.site/' }));

  writeFileSync(join(wsDir, 'pages/official-hub/tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'official-hub', title: 'Official Hub' }));
  writeFileSync(join(wsDir, 'pages/acme-hub-template/tendril.json'), JSON.stringify({
    format: 'tendriller-page/v1', name: 'acme-hub-template', title: 'Acme Hub Template',
    upstream: { name: 'official-hub', url: 'https://official-hub.tendriller.site/', baseReleaseRev: 1 },
  }));
  writeFileSync(join(wsDir, 'pages/acme-app-1/tendril.json'), JSON.stringify({
    format: 'tendriller-page/v1', name: 'acme-app-1', title: 'Acme App 1',
    upstream: { name: 'acme-hub-template', url: 'https://acme-template.tendriller.site/', baseReleaseRev: 2 },
  }));

  const prop = await analyzeTemplatePropagation({ dir: wsDir }, 'official-hub', {
    fetcher: async () => jsonRes({
      logId: 'a'.repeat(64),
      control: { publications: { defaultBranch: 'main', revision: 2, current: { files: [], opId: '1'.repeat(64) } } },
    }),
  });
  assert.equal(prop.downstreamCount, 2);
  assert.equal(prop.downstream[0].slug, 'acme-hub-template');
  assert.equal(prop.downstream[0].hop, 1);
  assert.equal(prop.downstream[0].status, 'fast-forward');
  assert.equal(prop.downstream[1].slug, 'acme-app-1');
  assert.equal(prop.downstream[1].hop, 2);
  assert.equal(prop.downstream[1].status, 'up-to-date');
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
      return { opId: '9'.repeat(64), revision: 4, materialized: async () => {} };
    },
    async command(topic, payload) {
      commands.push({ topic, payload });
      return { ok: true };
    },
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
      return { opId: '8'.repeat(64), revision: 3, materialized: async () => {} };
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
  const compat = await dryRunReducerUpgrade({ simulate: async () => ({ ok: true }) }, updatedReducers, { localReducers });
  assert.equal(compat.status, 'compatible');
  assert.equal(compat.compatible, true);

  // 3. Failing simulation -> incompatible (escalates to agent)
  const incompat = await dryRunReducerUpgrade({ simulate: async () => ({ ok: false, error: 'column rename required' }) }, updatedReducers, { localReducers });
  assert.equal(incompat.status, 'incompatible');
  assert.equal(incompat.compatible, false);
  assert.match(incompat.error, /column rename required/);
});

test('Item 6: live WebSocket upstream_hint extension events wake non-Paranoid watcher immediately and are ignored in Paranoid mode', async () => {
  let rev = 1;
  let extListener = null;
  const mockSession = {
    extensions: {
      subscribe(fn) { extListener = fn; return () => { extListener = null; }; },
    },
  };
  const fetcher = async () => jsonRes({
    logId: 'c'.repeat(64),
    control: { publications: { defaultBranch: 'main', revision: rev, current: { files: [], treeRoot: `cas:sha256-${String(rev).repeat(64)}`, opId: '1'.repeat(64) } } },
  });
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
  assert.equal(watcher.snapshot()?.phase, 'current');
  rev = 2;
  extListener?.({ topic: 'upstream_hint', hint: { sourceId: 'upstream', latestRev: 2, observedAtMs: Date.now() } });
  await new Promise(r => setTimeout(r, 40));
  assert.equal(watcher.snapshot()?.phase, 'update-available');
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

test('Signed _tendril/upstream/release verifies genesis logId cryptographically and fails closed on tampering', async () => {
  const signer = await createSigningIdentity();
  const exported = await exportSigningIdentity(signer);
  const created = await createLogGenesis({
    creator: { publicKey: exported.publicKey, wrapKey: '0'.repeat(2432) },
    privateLog: false,
  });
  const spec = normalizeUpstreamSpec({ url: 'https://template-home.tendriller.site/', logId: created.logId });

  const valid = await fetchUpstreamDescriptor(spec, {
    fetcher: async () => jsonRes({
      format: 'tendriller-upstream-release/v1',
      logId: created.logId,
      branch: 'main',
      revision: 3,
      servedVersion: 3,
      treeRoot: 'cas:sha256-' + '3'.repeat(64),
      entry: 'index.html',
      files: [{ path: 'index.html', type: 'text/html', size: 10, hash: 'a'.repeat(64) }],
      genesis: authorityRecord(created.genesisBytes),
    }),
  });
  assert.equal(valid.verified, true);
  assert.equal(valid.logId, created.logId);
  assert.equal(valid.revision, 3);

  // Claiming a different logId than the genesis bytes must fail closed!
  await assert.rejects(
    () => fetchUpstreamDescriptor(spec, {
      fetcher: async () => jsonRes({
        format: 'tendriller-upstream-release/v1',
        logId: 'f'.repeat(64),
        branch: 'main',
        revision: 3,
        files: [],
        genesis: authorityRecord(created.genesisBytes),
      }),
    }),
    err => err?.code === 'UPSTREAM_LOG_ID_MISMATCH',
  );
});

test('Team Authority Bridge verifies 2-hop Personal Home <-> Team Home delegation and enforces Paranoid mode', async () => {
  const teamLogId = '1'.repeat(64);
  const aliceHomeLogId = '2'.repeat(64);
  const targetLogId = '3'.repeat(64);

  const admin1 = await createSigningIdentity();
  const admin2 = await createSigningIdentity();
  const aliceHome = await createSigningIdentity();
  const alicePhone = await createSigningIdentity();

  const teamPolicy = {
    format: 'chronolog-team-authority/v1',
    logId: teamLogId,
    controllers: [admin1.publicKey, admin2.publicKey],
    threshold: 2,
    epoch: 1,
  };
  const homePolicy = {
    format: 'chronolog-team-authority/v1',
    logId: aliceHomeLogId,
    controllers: [aliceHome.publicKey],
    threshold: 1,
    epoch: 1,
  };

  const g1 = await endorseTeamAuthorityGrant(
    await createTeamAuthorityGrant({
      issuerLogId: teamLogId,
      epoch: 1,
      nonce: 'a'.repeat(32),
      issuedAtMs: 1_000,
      expiresAtMs: 90_000,
      subject: { kind: 'home-log', delegateLogId: aliceHomeLogId },
      capabilities: ['team:eng'],
      audiences: 'any',
    }, admin1),
    admin2,
  );
  const g2 = await createTeamAuthorityGrant({
    issuerLogId: aliceHomeLogId,
    epoch: 1,
    nonce: 'b'.repeat(32),
    issuedAtMs: 2_000,
    subject: { kind: 'device', publicKey: alicePhone.publicKey },
    capabilities: ['device:self'],
    audiences: 'any',
  }, aliceHome);

  const bridge = createTeamAuthorityBridge(null, {
    teamLogId,
    targetLogId,
    rules: [{ sourceTeamLogId: teamLogId, capability: 'team:eng', writer: true, publisher: true, scopes: ['deploy'] }],
    paranoid: true,
  });
  assert.equal(bridge.mode, 'poll');
  const { verification, access } = await bridge.verifyMemberChain(
    { teamGrant: g1, teamPolicy, homeGrant: g2, homePolicy },
    { devicePublicKey: alicePhone.publicKey, requiredCapability: 'team:eng', nowMs: 5_000 },
  );
  assert.equal(verification.ok, true);
  assert.equal(verification.hops, 2);
  assert.equal(access.admitted, true);
  assert.equal(access.writer, true);
  assert.equal(access.publisher, true);
  bridge.stop();
});

test('normalizeUpstreamSpec rejects unsafe protocols and strips credentials', () => {
  assert.equal(normalizeUpstreamSpec({ url: 'javascript:alert(1)' }), null);
  assert.equal(normalizeUpstreamSpec({ url: 'file:///etc/passwd' }), null);
  const clean = normalizeUpstreamSpec({ url: 'https://user:secret@template.tendriller.site/path?token=1#frag' });
  assert.equal(clean?.url, 'https://template.tendriller.site/path');
});
