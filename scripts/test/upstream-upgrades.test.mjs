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
  createUpstreamWatcher,
  inspectUpstream,
  normalizeUpstreamSpec,
} from '../../session/upstream.mjs';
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

test('normalizeUpstreamSpec rejects unsafe protocols and strips credentials', () => {
  assert.equal(normalizeUpstreamSpec({ url: 'javascript:alert(1)' }), null);
  assert.equal(normalizeUpstreamSpec({ url: 'file:///etc/passwd' }), null);
  const clean = normalizeUpstreamSpec({ url: 'https://user:secret@template.tendriller.site/path?token=1#frag' });
  assert.equal(clean?.url, 'https://template.tendriller.site/path');
});
