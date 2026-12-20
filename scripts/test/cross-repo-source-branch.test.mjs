// Cross-repo integration tests spanning Chronolog (`chronolog/source` `applyFrom`), Tendriller
// (`contract/source.mjs` `readPublicSourceTree`, Published Branch Views & on-log routing/policies),
// and `tendriller-contrib` (bundling every official global template against this checkout's built
// `@tendriller/kit` and `@tendriller/core` packages).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from '../lib/esbuild.mjs';
import { encodeGitCommitPayload } from '@chronolog/peer-session/kernel';
import { seedStandardModules } from '@chronolog/peer-session/log-service';
import { readPublicSourceTree, SOURCE_TOPIC, SOURCE_TREE_FORMAT, SOURCE_TREE_MEDIA_TYPE } from '../../contract/source.mjs';
import { branchExtensions, releaseFileRecord } from '../../session/publication.mjs';
import { pageLogHost } from './page-log-fixture.mjs';

const root = resolve(import.meta.dirname, '../..');
const contribDir = resolve(root, '../tendriller-contrib');
const sdkDir = join(root, 'dist/sdk');
const kitDir = join(root, 'dist/kit');
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sha1 = bytes => createHash('sha1').update(bytes).digest('hex');
const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

/** Build a real Git commit + `chronolog-source-tree/v1` blob DAG in `app.content`, matching `chronolog/source` + `contract/source.mjs`. */
async function stageGitCommit(app, files, { parents = [], timestampSec = 1_700_000_000, message = 'VM commit\n' } = {}) {
  const entries = [];
  const gitEntries = [];
  let totalBytes = 0;
  for (const [name, text] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const bytes = encoder.encode(text);
    totalBytes += bytes.byteLength;
    const blobRef = await app.content.put(bytes, { visibility: 'public' });
    const gitSha = sha1(Buffer.concat([Buffer.from(`blob ${bytes.byteLength}\0`), bytes]));
    entries.push([name, '100644', gitSha, { profile: blobRef.profile, visibility: 'public', hash: blobRef.hash, bytes: bytes.byteLength }]);
    gitEntries.push(Buffer.concat([Buffer.from(`100644 ${name}\0`), Buffer.from(gitSha, 'hex')]));
  }
  const treePayload = Buffer.concat(gitEntries);
  const gitTreeSha = sha1(Buffer.concat([Buffer.from(`tree ${treePayload.byteLength}\0`), treePayload]));
  const treeDocBytes = encoder.encode(JSON.stringify({ format: SOURCE_TREE_FORMAT, entries }));
  const treeRef = await app.content.put(treeDocBytes, { visibility: 'public', mediaType: SOURCE_TREE_MEDIA_TYPE });
  const who = { name: 'Commons VM', email: 'vm@chronolog.local', timestampSec, tzOffset: '+0000' };
  const raw = encodeGitCommitPayload({ treeSha: gitTreeSha, parents, author: who, committer: who, message });
  const sha = sha1(Buffer.concat([Buffer.from(`commit ${raw.byteLength}\0`), raw]));
  return {
    sha,
    treeHash: treeRef.hash,
    item: {
      sha,
      raw: Buffer.from(raw).toString('base64'),
      treeHash: treeRef.hash,
      files: entries.length,
      bytes: totalBytes,
      treeRef: { profile: treeRef.profile, visibility: 'public', hash: treeRef.hash, bytes: treeDocBytes.byteLength, mediaType: SOURCE_TREE_MEDIA_TYPE },
    },
  };
}

/** Resolve `@tendriller/core` -> `dist/sdk` and `@tendriller/kit` -> `dist/kit` via their package exports. */
async function createBuiltPackagePlugin() {
  const sdkPkg = JSON.parse(await readFile(join(sdkDir, 'package.json'), 'utf8'));
  const kitPkg = JSON.parse(await readFile(join(kitDir, 'package.json'), 'utf8'));
  const resolveExport = (dir, pkg, subpath) => {
    const key = subpath ? `./${subpath}` : '.';
    const direct = pkg.exports?.[key];
    const target = typeof direct === 'string' ? direct : (direct?.browser ?? direct?.import ?? direct?.default);
    if (target) return join(dir, target);
    for (const [pattern, val] of Object.entries(pkg.exports ?? {})) {
      if (!pattern.includes('*')) continue;
      const [prefix, suffix] = pattern.split('*');
      if (key.startsWith(prefix) && key.endsWith(suffix)) {
        const match = key.slice(prefix.length, suffix ? -suffix.length : undefined);
        const mapped = (typeof val === 'string' ? val : (val?.browser ?? val?.import ?? val?.default))?.replace('*', match);
        if (mapped) return join(dir, mapped);
      }
    }
    return null;
  };
  return {
    name: 'resolve-built-tendriller-packages',
    setup(buildApi) {
      buildApi.onResolve({ filter: /^@tendriller\/(core|kit)(?:\/(.*))?$/ }, args => {
        const match = /^@tendriller\/(core|kit)(?:\/(.*))?$/.exec(args.path);
        const isCore = match[1] === 'core';
        const resolved = resolveExport(isCore ? sdkDir : kitDir, isCore ? sdkPkg : kitPkg, match[2] ?? '');
        if (!resolved) return { errors: [{ text: `Missing export ${args.path}` }] };
        return { path: resolved };
      });
      buildApi.onResolve({ filter: /^@(?:chronolog|jitl)\// }, async args => {
        if (args.resolveDir === root) return null;
        return buildApi.resolve(args.path, { resolveDir: root, kind: args.kind });
      });
    },
  };
}

test('chronolog/source applyFrom staged commits verify via readPublicSourceTree and drive branch view routing/policies', { timeout: 120_000 }, async t => {
  const host = pageLogHost();
  t.after(() => host.close());

  // Staging reducer matching chronolog-os's vm-topic staging `staged.topics.source`
  const stageModule = `
    export default {
      reduce(state, tx) {
        return { ok: true, state: { staged: { opId: tx.opId, topics: tx.payload.topics } } };
      },
      query(state) { return state ?? null; },
    };
  `;
  const owner = await host.open({
    privateLog: false,
    imports: { 'app/stage': stageModule },
    topics: { stage: { module: 'app/stage' } },
  });
  const app = owner.app;
  const stdImports = await seedStandardModules(app.cas);
  const bound = await app.session.bindTopic({
    domain: 'app',
    topic: SOURCE_TOPIC,
    module: stdImports['chronolog/source'],
    exportName: 'sourceRepo',
    imports: stdImports,
  });
  assert.equal(bound.ok, true);
  await app.sync();

  // Stage real Git commits on main + supervisor branch in ONE atomic fact via `applyFrom`
  const cMain = await stageGitCommit(app, { 'index.html': '<h1>Main UI</h1>\n', 'app.mjs': 'export const view = "main";\n' }, { timestampSec: 1_700_000_000, message: 'Main view\n' });
  const cSup = await stageGitCommit(app, { 'index.html': '<h1>Supervisor UI</h1>\n', 'app.mjs': 'export const view = "supervisor";\n' }, { parents: [cMain.sha], timestampSec: 1_700_000_060, message: 'Supervisor branch view\n' });

  const op = await app.submit({
    operationId: 'vm-source-apply-1',
    updates: [
      {
        topic: 'stage',
        command: 'run',
        input: {
          topics: {
            source: [
              { command: 'push', arguments: { ref: 'refs/heads/main', expectedOldSha: null, newSha: cMain.sha, commits: [cMain.item] } },
              { command: 'push', arguments: { ref: 'refs/heads/supervisor', expectedOldSha: null, newSha: cSup.sha, commits: [cSup.item] } },
            ],
          },
        },
      },
      { topic: SOURCE_TOPIC, command: 'applyFrom', input: { topic: 'stage' } },
    ],
  });
  const done = await op.finalized();
  assert.equal(done.outcome, 'accepted', `applyFrom rejected: ${done.rejectionCode}`);

  // Query `source` refs + verify EVERY blob & directory against its real Git SHA-1 via readPublicSourceTree
  const mainResolved = await app.query(SOURCE_TOPIC, { kind: 'resolve', ref: 'main' });
  const supResolved = await app.query(SOURCE_TOPIC, { kind: 'resolve', ref: 'supervisor' });
  assert.equal(mainResolved.sha, cMain.sha);
  assert.equal(supResolved.sha, cSup.sha);
  const verifiedSupFiles = await readPublicSourceTree(app.cas, `cas:sha256-${cSup.treeHash}`);
  assert.equal(decoder.decode(verifiedSupFiles.get('app.mjs').bytes), 'export const view = "supervisor";\n');
  assert.equal(decoder.decode(verifiedSupFiles.get('index.html').bytes), '<h1>Supervisor UI</h1>\n');

  // Atomic rollback check: a second staged command deleting the default branch rejects the entire fact
  const cBad = await stageGitCommit(app, { 'index.html': '<h1>Bad</h1>\n' }, { parents: [cSup.sha], timestampSec: 1_700_000_120, message: 'Should rollback\n' });
  const badOp = await app.submit({
    operationId: 'vm-source-apply-bad',
    updates: [
      {
        topic: 'stage',
        command: 'run',
        input: {
          topics: {
            source: [
              { command: 'push', arguments: { ref: 'refs/heads/supervisor', expectedOldSha: cSup.sha, newSha: cBad.sha, commits: [cBad.item] } },
              { command: 'deleteRef', arguments: { ref: 'refs/heads/main' } },
            ],
          },
        },
      },
      { topic: SOURCE_TOPIC, command: 'applyFrom', input: { topic: 'stage' } },
    ],
  });
  const badDone = await badOp.finalized();
  assert.equal(badDone.outcome, 'rejected');
  assert.equal(badDone.rejectionCode, 'source:cannot_delete_default_branch');
  assert.equal((await app.query(SOURCE_TOPIC, { kind: 'resolve', ref: 'supervisor' })).sha, cSup.sha, 'supervisor ref unchanged after atomic rollback');

  // Publish distinct on-log releases for `main` and `supervisor` + restrict & route `supervisor`
  const mainBytes = encoder.encode('<h1>Main UI</h1>\n');
  const supBytes = encoder.encode('<h1>Supervisor UI</h1>\n');
  const mainFiles = [{ path: 'index.html', hash: sha256Hex(mainBytes), size: mainBytes.byteLength, type: 'text/html' }];
  const supFiles = [{ path: 'index.html', hash: sha256Hex(supBytes), size: supBytes.byteLength, type: 'text/html' }];
  await app.publishRelease({ branch: 'main', treeRoot: `cas:sha256-${cMain.treeHash}`, entry: 'index.html', files: releaseFileRecord(mainFiles) });
  await app.publishRelease({ branch: 'supervisor', treeRoot: `cas:sha256-${cSup.treeHash}`, entry: 'index.html', files: releaseFileRecord(supFiles) });
  const branches = branchExtensions(app);
  await branches.methods['branches.setPolicy']('supervisor', { read: { mode: 'restricted', accounts: ['acct:boss'], hidden: true } });
  await branches.methods['branches.route']('account:acct:boss', 'supervisor');
  await assert.rejects(
    () => branches.methods['branches.setPolicy']('supervisor', { write: { mode: 'restricted' }, read: { mode: 'all' } }),
    err => err?.code === 'branch_write_policy_unported',
    'unsupported branch write policy must be rejected explicitly',
  );
  await app.sync();

  const listed = await branches.methods['branches.list']();
  const byName = new Map(listed.branches.map(b => [b.name, b]));
  assert.equal(listed.defaultBranch, 'main');
  assert.equal(byName.get('main')?.treeRoot, `cas:sha256-${cMain.treeHash}`);
  assert.equal(byName.get('supervisor')?.treeRoot, `cas:sha256-${cSup.treeHash}`);
  assert.equal(listed.routes['account:acct:boss'], 'supervisor');
  assert.equal(byName.get('supervisor')?.policy?.read?.mode, 'restricted');
  assert.deepEqual(byName.get('supervisor')?.policy?.read?.accounts, ['acct:boss']);
  assert.equal(byName.get('supervisor')?.policy?.read?.hidden, true);
});

test('all official tendriller-contrib global templates bundle cleanly against built @tendriller/kit and @tendriller/core', { timeout: 120_000, skip: !existsSync(join(contribDir, 'templates/index.json')) }, async t => {
  const index = JSON.parse(await readFile(join(contribDir, 'templates/index.json'), 'utf8'));
  const templates = Array.isArray(index.templates) ? index.templates : [];
  assert.ok(templates.length >= 5, `expected >= 5 contrib templates, found ${templates.length}`);
  const outRoot = await mkdtemp(join(tmpdir(), 'contrib-tpl-build-'));
  t.after(() => rm(outRoot, { recursive: true, force: true }));
  const builtPlugin = await createBuiltPackagePlugin();

  for (const tpl of templates) {
    const dir = join(contribDir, 'templates', tpl.name);
    const entryPoints = ['page.mjs', 'worker.mjs', 'worker-extensions.mjs'].map(f => join(dir, f)).filter(existsSync);
    assert.ok(existsSync(join(dir, 'page.mjs')), `${tpl.name} must have page.mjs`);
    assert.ok(existsSync(join(dir, 'worker.mjs')) || existsSync(join(dir, 'tendril.json')), `${tpl.name} must have tendril.json or worker.mjs`);
    const result = await build({
      entryPoints,
      outdir: join(outRoot, tpl.name),
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      conditions: ['browser', 'import', 'default'],
      nodePaths: [join(root, 'node_modules')],
      plugins: [builtPlugin],
      loader: { '.wasm': 'file' },
      logLevel: 'silent',
    });
    assert.equal(result.errors.length, 0, `${tpl.name} bundled without errors`);
  }
});
