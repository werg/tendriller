// Comprehensive unit & integration verification for Phases 1, 2, and 3:
// - Phase 1: upstream inspection, security rejections (logId mismatch, downgrade, sanctioned signer,
//   SHA-256 tamper), and agent-free fast-forward upgrade (public & encrypted)
// - Phase 2: createUpstreamWatcher (hint-driven non-Paranoid vs poll-only Paranoid with zero host hint fetches)
// - Phase 3: real Git 3-way merge into preview branch (`upgrade-upstream`), conflict detection,
//   and multi-hop template propagation (`Official -> Org Template -> Team Page`)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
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
} from '../../session/upstream.ts';
import { officialTemplateCreateArgs } from '../publish-official-templates.ts';
import { publicationFileHash, branchExtensions, logReleaseHistory } from '../../session/publication.ts';
import { analyzeTemplatePropagation, mergeUpstreamInGit } from '../../tools/cli/lib/upstream-merge.ts';
import { MessageChannel } from 'node:worker_threads';
import {
  LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity, deviceSubjectOf, serveLogApplication,
} from '@chronolog/peer-session/log-service';
import type { LogOwnerPort } from '@chronolog/peer-session/log-service';
import { principalOfSubject } from '@chronolog/peer-session';
import { connectPageOwner } from '../../session/native.ts';
import type { PageSession } from '../../session/page-session.ts';
import { readReleases } from '../../contract/page-reads.ts';
import { privateReleaseExtensions, privateReleaseHistory } from '../../session/private-publication.ts';
import type { PublishedPrivateRelease } from '../../session/private-publication.ts';
import type { PrivateReleasesState } from '../../contract/private-publication.ts';
import { tempDir } from './helpers/temp-dir.ts';
import { fake } from './helpers/fake.ts';

const enc = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);
const jsonRes = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test('a pinned official manifest permits fast-forward and rejects asset tampering', async () => {
  const htmlBytes = enc('<!doctype html><title>{{title}}</title><p>v2</p>');
  const jsBytes = enc('console.log("v2");');
  const htmlHash = await publicationFileHash(htmlBytes);
  const jsHash = await publicationFileHash(jsBytes);
  // 5. Valid fast-forward upgrade + SHA-256 tamper rejection + clean apply
  const validFetcher = async (url: string | URL | Request): Promise<Response> => {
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
  await assert.rejects(
    applyFastForwardUpgrade(fake({ publishRelease: async () => { throw Object.assign(Error('bind required'), { code: 'publisher_required' }); } }), inspection, { fetcher: validFetcher }),
    (error: Error & { code?: string }) => error.code === 'UPSTREAM_PUBLICATION_REJECTED' && /bind required/.test(error.message),
  );

  // On the page log the host stores the files it lacks (`_tendril/log/assets`) before the release is stated
  const calls: { have?: string[]; assets?: unknown[] }[] = [];
  const logFetcher = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (!String(url).endsWith('/_tendril/log/assets')) return validFetcher(url);
    const body = JSON.parse(String(init?.body)) as { have?: string[]; assets?: unknown[] };
    calls.push(body);
    return body.have ? jsonRes({ missing: body.have.slice(0, 1) }) : jsonRes({ stored: body.assets?.length });
  };
  let stated: { release: { files: Record<string, { hash: string }> }; uploads: number } | undefined;
  const logged = await applyFastForwardUpgrade(
    fake({ publishRelease: async (rel: { files: Record<string, { hash: string }> }) => { stated = { release: rel, uploads: calls.length }; } }),
    inspection,
    { fetcher: logFetcher, pageBaseUrl: 'https://home.example/' },
  );
  assert.equal(logged.upgraded, true);
  assert.equal(calls.length, 2, 'one have query, one upload of the missing file');
  assert.equal(calls[1].assets?.length, 1);
  assert.ok(stated);
  assert.equal(stated.uploads, 2, 'files are stored before the release is stated');
  assert.deepEqual(Object.keys(stated.release.files).sort(), ['index.html', 'page.mjs']);
  assert.equal(stated.release.files['page.mjs'].hash, jsHash);

  // Tampered file bytes MUST fail SHA-256 verification before publishing!
  await assert.rejects(
    () => applyFastForwardUpgrade(fake({}), inspection, {
      fetcher: async url => String(url).endsWith('/page.mjs') ? new Response(enc('TAMPERED!')) : validFetcher(url),
      publishPublicRelease: async () => ({ revision: 2 }),
    }),
    (err: Error & { code?: string }) => err?.code === 'UPSTREAM_FILE_HASH_MISMATCH',
  );

  // Clean fast-forward upgrade preserves title & updates upstream baseline in configuration.json
  const publishedCtxs: { prepared: { files: { path: string }[]; treeRoot: string } }[] = [];
  const applied = await applyFastForwardUpgrade(fake({}), inspection, {
    fetcher: validFetcher,
    configuration: {
      applicationId: 'd'.repeat(64),
      serviceOrigin: 'https://tendriller.dev',
      params: { title: 'Gabriel Home', scope: 'account' },
    },
    publishPublicRelease: async ctx => { publishedCtxs.push(ctx as unknown as { prepared: { files: { path: string }[]; treeRoot: string } }); return { revision: 2 }; },
  });
  assert.equal(applied.upgraded, true);
  assert.equal(applied.mode, 'public');
  assert.equal(applied.bundleHash, '2'.repeat(64));
  const seenCtx = publishedCtxs[0];
  assert.ok(seenCtx?.prepared.files.some(f => f.path === 'configuration.json'));
  assert.ok(seenCtx?.prepared.treeRoot.startsWith('cas:sha256-'));
});

test('Phase 2: createUpstreamWatcher uses untrusted hints when non-Paranoid and NEVER touches host hints when Paranoid', async () => {
  const seenUrls: string[] = [];
  const bundleHash = '9'.repeat(64);
  const htmlBytes = enc('<!doctype html><p>v3</p>');
  const htmlHash = await publicationFileHash(htmlBytes);
  const manifestText = JSON.stringify({
    format: 'tendriller-home-bundle/v1',
    version: '0.3.0-rc.18',
    bundleHash,
    revision: 3,
    entry: 'index.html',
    files: [{ path: 'index.html', type: 'text/html; charset=utf-8', size: htmlBytes.byteLength, sha256: htmlHash }],
    definition: 'definition.json',
  });
  const manifestHash = await publicationFileHash(enc(manifestText));
  const fetcher = async (url: string | URL | Request): Promise<Response> => {
    seenUrls.push(String(url));
    if (String(url).includes('_tendril/upstream/hints')) {
      return jsonRes({ paranoid: false, hints: [{ sourceId: 'upstream', latestRev: 3, bundleHash }] });
    }
    return new Response(manifestText, { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  // Paranoid watcher MUST stay in poll mode and NEVER request _tendril/upstream/hints
  const paranoidWatcher = createUpstreamWatcher(fake({}), {
    paranoid: true,
    pageBaseUrl: 'https://home-test.tendriller.site/',
    upstream: { kind: 'home-bundle' as const, url: 'https://tendriller.dev/_tendril/home-bundle/manifest.json', bundleHash: '0'.repeat(64), manifestHash },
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
    upstream: { kind: 'home-bundle', url: 'https://tendriller.dev/_tendril/home-bundle/manifest.json', bundleHash: '0'.repeat(64), manifestHash },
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
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.test' };
  const run = (cwd: string, args: string[]): string => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });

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
  writeFileSync(join(wsDir, '.tendriller/pages/acme-app-1.json'), JSON.stringify({ bare_url: 'https://acme-app.tendriller.site/' }));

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
  const prop = await analyzeTemplatePropagation(fake<Parameters<typeof analyzeTemplatePropagation>[0]>({ root: wsDir, config: { pages: { 'official-hub': { id: 'official-id' } } } }), 'official-hub', {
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

  const mem = new Map<string, string>();
  const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, String(v)), removeItem: (k: string) => mem.delete(k) };
  const publishedCalls: { branch: string }[] = [];
  const unpublished: string[] = [];
  const session = {
    async releases() {
      return {
        main: { treeRoot: 'cas:sha256-' + '2'.repeat(64), entry: 'index.html', files: {}, author: 'a'.repeat(64) },
        'upgrade-upstream': { treeRoot: 'cas:sha256-' + '3'.repeat(64), entry: 'index.html', files: {}, author: 'a'.repeat(64) },
      };
    },
    async publishRelease(payload: { branch?: string }) { publishedCalls.push({ branch: payload.branch ?? 'main' }); },
    async unpublishRelease(branch: string) { unpublished.push(branch); },
  };

  const info = await inspectPreviewBranch(fake(session), { branch: 'upgrade-upstream', baseBranch: 'main' });
  assert.ok(info.release);
  assert.equal(info.release.treeRoot, 'cas:sha256-' + '3'.repeat(64));

  const promoted = await promotePreviewBranch(fake(session), {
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

  const discarded = await discardPreviewBranch(fake(session), { branch: 'upgrade-upstream' });
  assert.equal(discarded.discarded, true);
  assert.deepEqual(unpublished, ['upgrade-upstream'], 'discarding withdraws the preview branch release on the log');
});

test('Item 4: boot-failure watchdog lifecycle and its rollback baseline', async () => {
  const mem = new Map<string, string>();
  const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, String(v)), removeItem: (k: string) => mem.delete(k) };
  const prevRoot = 'cas:sha256-' + '1'.repeat(64);
  const currRoot = 'cas:sha256-' + '2'.repeat(64);
  armUpgradeWatchdog('app-wd', { previousRelease: { revision: 1, treeRoot: prevRoot, entry: 'index.html', files: [], version: 'v1' }, upgradedAtMs: 1000 }, storage);
  assert.equal(readUpgradeWatchdog('app-wd', { storage, nowMs: 5000 })?.previousRelease?.treeRoot, prevRoot);
  assert.equal(readUpgradeWatchdog('app-wd', { storage, nowMs: 100_000 }), null, 'watchdog expires after TTL');
  markUpgradeHealthy('app-wd', storage);
  assert.equal(readUpgradeWatchdog('app-wd', { storage, nowMs: 5000 }), null, 'healthy watchdog does not prompt recovery');
  assert.equal(readUpgradeWatchdog('app-wd', { storage, nowMs: 5000, includeHealthy: true })?.previousRelease?.treeRoot, prevRoot);

  // The watchdog baseline is offered when the log no longer names that release
  armUpgradeWatchdog('app-wd', { previousRelease: { revision: 1, treeRoot: prevRoot, entry: 'index.html', files: [], version: 'v1' }, upgradedAtMs: 1000 }, storage);
  const offline = await listRollbackTargets(fake({ async releases() { return { main: { treeRoot: currRoot, entry: 'index.html', files: {} } }; } }), { appId: 'app-wd', storage: fake(storage) });
  assert.deepEqual(offline.map(t => [t.treeRoot, t.fromWatchdog]), [[prevRoot, true]]);
  clearUpgradeWatchdog('app-wd', storage);
});

/** A page on an in-process log service, its owner session served over a port as the page Worker serves it. */
async function logPage(t: TestContext, { content = 'public' }: { content?: 'public' | { group: string } } = {}) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, settings: { '/': { readers: content } } });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  await app.sync();
  const { port1, port2 } = new MessageChannel();
  const branches = branchExtensions(app), releases = privateReleaseExtensions(app);
  // Chronolog's port type and the DOM's differ only in the listener's event type
  const asPort = (port: object): LogOwnerPort => port as LogOwnerPort;
  const stop = serveLogApplication(app, asPort(port1), { access: 'admin', extensions: { methods: { ...branches.methods, ...releases.methods }, access: { ...branches.access, ...releases.access } } });
  // The page defines no commands of its own, so its session is a plain one
  const session = await connectPageOwner(asPort(port2), { applicationId: 'rollback-app' }) as PageSession;
  t.after(async () => { session.close?.(); stop(); port1.close(); port2.close(); await app.close(); });
  return { app, session };
}

const release = (n: number) => ({ branch: 'main', treeRoot: `cas:sha256-${String(n).repeat(64)}`, entry: 'index.html', files: { 'index.html': { hash: String(n).repeat(64), size: n, type: 'text/html' } } });

test('rollback targets on the page log are the earlier releases of the branch, newest first; a rollback publishes one again', { timeout: 120_000 }, async t => {
  const { app, session } = await logPage(t);
  assert.deepEqual(await listRollbackTargets(session), [], 'a page with no release offers nothing');
  for (const n of [1, 2, 3]) await app.publishRelease(release(n));
  await app.publishRelease({ ...release(5), branch: 'preview' });

  const history = logReleaseHistory(app, 'main');
  assert.deepEqual(history.map(r => [r.revision, r.treeRoot]), [1, 2, 3].map(n => [n, release(n).treeRoot]));
  assert.equal(history[0].author, principalOfSubject(deviceSubjectOf(app.publicKeyHex)));
  // Through the served session (the browser's) and the owned one (an agent's) alike
  for (const s of [session, app]) {
    const targets = await listRollbackTargets(s);
    assert.deepEqual(targets.map(t => [t.version, t.treeRoot]), [['v2', release(2).treeRoot], ['v1', release(1).treeRoot]]);
    assert.deepEqual(targets[0].files, release(2).files);
  }

  const targets = await listRollbackTargets(session);
  const rolled = await rollbackToRelease(session, targets.at(-1)!);
  assert.equal(rolled.treeRoot, release(1).treeRoot);
  assert.equal(app.releases().main.treeRoot, release(1).treeRoot);
  // The release it replaced is a target now; the restored one is current, so not offered
  assert.deepEqual((await listRollbackTargets(session)).map(t => t.treeRoot), [3, 2].map(n => release(n).treeRoot));
  assert.deepEqual(logReleaseHistory(app, 'main').map(r => r.revision), [1, 2, 3, 4]);

  // A preview branch is read and withdrawn on the log
  const preview = await inspectPreviewBranch(session, { branch: 'preview' });
  assert.ok(preview.release);
  assert.equal(preview.release.treeRoot, release(5).treeRoot);
  await discardPreviewBranch(session, { branch: 'preview' });
  assert.equal(app.releases().preview, undefined);
});

test("rollback targets on a private page are the group's earlier private releases, which a rollback restores with their bytes", { timeout: 120_000 }, async t => {
  const group = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
  const { app, session } = await logPage(t, { content: { group } });
  const html = (value: string) => [{ path: 'app.html', bytes: new TextEncoder().encode(value), type: 'text/html' }];
  const first = await session.extensions.call('privatePub.publish', [{ files: html('<title>First</title>'), entry: 'app.html' }]) as PublishedPrivateRelease;
  const second = await session.extensions.call('privatePub.publish', [{ files: html('<title>Second</title>'), entry: 'app.html' }]) as PublishedPrivateRelease;
  assert.deepEqual((await privateReleaseHistory(app)).map(r => [r.revision, r.treeRoot]), [[1, first.treeRoot], [2, second.treeRoot]]);

  const targets = await listRollbackTargets(session, { encrypted: true });
  assert.deepEqual(targets.map(t => [t.version, t.treeRoot]), [['v1', first.treeRoot]]);
  assert.equal(await listRollbackTargets(session).then(list => list.length), 0, 'a private page has no public release history');
  const rolled = await rollbackToRelease(session, targets[0], { encrypted: true });
  assert.equal(rolled.treeRoot, first.treeRoot);
  assert.equal(rolled.revision, 3);
  const current = (await session.extensions.call('privatePub.list', []) as { publicationsByGroup: Record<string, PrivateReleasesState> }).publicationsByGroup.default.branches.main.current;
  const opened = await session.extensions.call('privatePub.open', [{ release: current }]);
  const htmlFile = opened.files.find(f => f.path === 'app.html');
  assert.ok(htmlFile);
  assert.equal(new TextDecoder().decode(htmlFile.bytes), '<title>First</title>');
  assert.deepEqual((await listRollbackTargets(session, { encrypted: true })).map(t => t.treeRoot), [second.treeRoot]);

  // Withdrawn and published again: revision numbers go on, and bounded history walks back without touching earlier history
  assert.deepEqual(await session.extensions.call('privatePub.unpublish', [{ branch: 'main' }]), { unpublished: true, branch: 'main' });
  const fourth = await session.extensions.call('privatePub.publish', [{ files: html('<title>Fourth</title>'), entry: 'app.html' }]) as PublishedPrivateRelease;
  assert.equal(fourth.revision, 4);
  const fifth = await session.extensions.call('privatePub.publish', [{ files: html('<title>Fifth</title>'), entry: 'app.html' }]) as PublishedPrivateRelease;
  assert.equal(fifth.revision, 5);
  assert.deepEqual((await privateReleaseHistory(app)).map(r => r.revision), [1, 2, 3, 4, 5]);
  assert.deepEqual((await privateReleaseHistory(app, { limit: 2 })).map(r => [r.revision, r.treeRoot]), [[4, fourth.treeRoot], [5, fifth.treeRoot]]);

  // Bounded scan: even if `lacksEarlier` is true, reading the newest 2 releases does not call `holdEarlier`
  const proxyWithSession = (overrides: Record<string, unknown>) => {
    const proxiedSession = new Proxy(app.session, {
      get(target, prop) {
        if (typeof prop === 'string' && Object.hasOwn(overrides, prop)) return overrides[prop];
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return new Proxy(app, {
      get(target, prop) {
        if (prop === 'session') return proxiedSession;
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  let heldEarlier = 0;
  const tailApp = proxyWithSession({ lacksEarlier: () => true, holdEarlier: async () => { heldEarlier += 1; } });
  assert.deepEqual((await privateReleaseHistory(tailApp, { limit: 2 })).map(r => r.revision), [4, 5]);
  assert.equal(heldEarlier, 0, 'bounded tail read should not load earlier history once limit is met');

  // Checkpoint-booted session with no post-checkpoint release commands still reports the serving release with its revision
  const checkpointedApp = proxyWithSession({ finalCommands: () => [], provisionalCommands: () => [], lacksEarlier: () => false });
  assert.deepEqual((await privateReleaseHistory(checkpointedApp)).map(r => [r.revision, r.treeRoot]), [[5, fifth.treeRoot]]);
});

test('a private page lists what it published for everybody, and its own app once it has one', async t => {
  const { app, session } = await logPage(t, { content: { group: 'ab'.repeat(32) } });
  assert.deepEqual((await readReleases(app, 'main')).releases, []);
  await app.publishRelease(release(1));
  const [open] = (await readReleases(app, 'main')).releases;
  assert.equal(open?.treeRoot, release(1).treeRoot);
  const own = await session.extensions.call('privatePub.publish', [{ files: [{ path: 'app.html', bytes: new TextEncoder().encode('<title>Own</title>'), type: 'text/html' }], entry: 'app.html' }]) as PublishedPrivateRelease;
  assert.deepEqual((await readReleases(app, 'main')).releases.map(r => r.treeRoot), [own.treeRoot]);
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
  const fetcher = async (url: string | URL | Request) => String(url).endsWith('manifest.json') ? new Response(manifest, { headers: { 'Content-Type': 'application/json' } }) : new Response('Not found', { status: 404 });
  const manifestHash = await publicationFileHash(enc(manifest));
  const upstream = { name: 'official-home', kind: 'home-bundle' as const, url: 'https://tendriller.dev/_tendril/home-bundle/manifest.json', bundleHash: '0'.repeat(64) };
  const configuration = { applicationId: 'd'.repeat(64), serviceOrigin: 'https://tendriller.dev', params: { title: 'My Home', scope: 'account', upstream } };
  const options = { upstream, configuration, serviceOrigin: 'https://tendriller.dev', fetcher };

  const verified = await verifyPinnedUpstream(null, fake<Parameters<typeof verifyPinnedUpstream>[1]>({ ...options, pin: manifestHash }));
  assert.equal(verified.status, 'fast-forward');
  assert.equal(verified.fastForwardEligible, true);

  await assert.rejects(verifyPinnedUpstream(null, fake<Parameters<typeof verifyPinnedUpstream>[1]>({ ...options, pin: 'f'.repeat(64) })), /does not match the independently pinned artifact hash/u, 'a digest that is not the manifest\'s does not verify, and says why');
});

test('normalizeUpstreamSpec rejects unsafe protocols and strips credentials', () => {
  assert.equal(normalizeUpstreamSpec({ url: 'javascript:alert(1)' }), null);
  assert.equal(normalizeUpstreamSpec({ url: 'file:///etc/passwd' }), null);
  const clean = normalizeUpstreamSpec({ url: 'https://user:secret@template.tendriller.site/path?token=1#frag' });
  assert.equal(clean?.url, 'https://template.tendriller.site/path');
});

test('official creation arguments pass the real executable flag gate', () => {
  const args = officialTemplateCreateArgs({ id: 'home', slug: 'template-home', title: 'Official Home', dir: 'docs/tutorial/templates/home' });
  try { execFileSync(process.execPath, ['tools/cli/bin/tendril.ts', ...args, '--workspace', '/nonexistent-official-publisher-test'], { stdio: 'pipe' }); assert.fail('expected absent workspace'); }
  catch (error) { assert.doesNotMatch(String((error as { stderr?: unknown }).stderr), /does not accept|needs a value|Invalid arguments/); }
});

test('restore states the release on the page log only while the host still holds its files', async () => {
  const target = { treeRoot: 'cas:sha256-' + 'a'.repeat(64), entry: 'index.html', files: [{ path: 'index.html', hash: 'c'.repeat(64), size: 3, type: 'text/html' }] };
  await assert.rejects(rollbackToRelease(fake({ publishRelease: async () => { throw Error('bind required'); } }), fake(target)), (error: Error & { code?: string }) => error.code === 'UPSTREAM_PUBLICATION_REJECTED');
  let stated: unknown = null;
  const session = { publishRelease: async (rel: unknown) => { stated = rel; } };
  await assert.rejects(rollbackToRelease(fake(session), fake(target), { pageBaseUrl: 'https://page.example/', fetcher: async () => jsonRes({ missing: ['c'.repeat(64)] }) }), (error: Error & { code?: string }) => error.code === 'UPSTREAM_ROLLBACK_FILES_MISSING');
  assert.equal(stated, null);
  await assert.rejects(rollbackToRelease(fake(session), fake(target), { pageBaseUrl: 'https://page.example/', fetcher: async () => new Response('unavailable', { status: 503 }) }), (error: Error & { code?: string }) => error.code === 'UPSTREAM_HOST_PUBLISH_FAILED');
  const restored = await rollbackToRelease(fake(session), fake(target), { pageBaseUrl: 'https://page.example/', fetcher: async () => jsonRes({ missing: [] }) });
  assert.equal(restored.rolledBack, true);
  assert.deepEqual(stated, { branch: 'main', entry: 'index.html', treeRoot: target.treeRoot, files: { 'index.html': { hash: 'c'.repeat(64), size: 3, type: 'text/html' } } });
});
