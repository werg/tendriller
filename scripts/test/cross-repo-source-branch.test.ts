// `chronolog/source` `applyFrom` staged commits read back through `contract/source.mjs`, and drive published
// branch views and their on-log routing and policies.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import { contentListNodes, encodeGitCommitPayload } from '@chronolog/peer-session/kernel';
import { seedStandardModules } from '@chronolog/peer-session/log-service';
import { readPublicSourceTree, SOURCE_TOPIC, SOURCE_TREE_FORMAT, SOURCE_TREE_MEDIA_TYPE } from '../../contract/source.ts';
import { branchExtensions, releaseFileRecord } from '../../session/publication.ts';
import { pageLogHost } from './page-log-fixture.ts';
import type { Thrown } from './helpers/present.ts';

interface BranchEntry {
  name: string;
  treeRoot?: string;
  policy?: {
    read?: {
      mode?: string;
      accounts?: string[];
      hidden?: boolean;
    };
  };
}

interface BranchListResult {
  defaultBranch: string;
  branches: BranchEntry[];
  routes: Record<string, string>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sha1 = (bytes: Uint8Array): string => createHash('sha1').update(bytes).digest('hex');
const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Build a real Git commit + source directory (a content list) in `app.content`, matching `chronolog/source` + `contract/source.mjs`. */
async function stageGitCommit(
  app: Awaited<ReturnType<ReturnType<typeof pageLogHost>['open']>>['app'],
  files: Record<string, string>,
  { parents = [], timestampSec = 1_700_000_000, message = 'VM commit\n' }: { parents?: string[]; timestampSec?: number; message?: string } = {},
) {
  const entries: [string, string, string, { profile: string; visibility: 'public'; hash: string; bytes: number }][] = [];
  const gitEntries: Buffer[] = [];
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
  const textRef = await app.content.put(treeDocBytes, { visibility: 'public', mediaType: SOURCE_TREE_MEDIA_TYPE });
  const { root, nodes } = contentListNodes(textRef, entries.map(entry => entry[3]));
  for (const node of nodes) await app.cas.put(node.bytes, node.links, 'public');
  await app.session.publishContent([root]);
  const who = { name: 'Commons VM', email: 'vm@chronolog.local', timestampSec, tzOffset: '+0000' };
  const raw = encodeGitCommitPayload({ treeSha: gitTreeSha, parents, author: who, committer: who, message });
  const sha = sha1(Buffer.concat([Buffer.from(`commit ${raw.byteLength}\0`), raw]));
  return {
    sha,
    treeHash: root,
    item: {
      sha,
      raw: Buffer.from(raw).toString('base64'),
      files: entries.length,
      bytes: totalBytes,
      treeRef: `cas:sha256-${root}`,
    },
  };
}

test('chronolog/source applyFrom staged commits verify via readPublicSourceTree and drive branch view routing/policies', { timeout: 120_000 }, async (t: TestContext) => {
  const host = pageLogHost();
  t.after(() => host.close());

  // Staging reducer matching chronolog-os's vm-topic staging `staged.topics.source`
  const stageModule = `
    export default {
      reduce(state, tx) {
        return {
          ok: true,
          state: { staged: { opId: tx.opId, topics: tx.payload.topics } },
          applies: [{ topic: 'source', commands: tx.payload.topics.source }],
        };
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
    config: { takesFrom: ['stage'] },
  });
  assert.equal(bound.ok, true);
  await app.sync();

  // Stage real Git commits on main + supervisor branch in ONE atomic fact via `applyFrom`
  const cMain = await stageGitCommit(app, { 'index.html': '<h1>Main UI</h1>\n', 'app.mjs': 'export const view = "main";\n' }, { timestampSec: 1_700_000_000, message: 'Main view\n' });
  const cSup = await stageGitCommit(app, { 'index.html': '<h1>Supervisor UI</h1>\n', 'app.mjs': 'export const view = "supervisor";\n' }, { parents: [cMain.sha], timestampSec: 1_700_000_060, message: 'Supervisor branch view\n' });

  const op = await app.submit({
    operationId: 'vm-source-apply-1',
    content: [cMain.treeHash, cSup.treeHash],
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
    ],
  });
  const done = await op.finalized();
  assert.equal(done.outcome, 'accepted', `applyFrom rejected: ${done.rejectionCode}`);

  // Query `source` refs + verify EVERY blob & directory against its real Git SHA-1 via readPublicSourceTree
  const mainResolved = (await app.query(SOURCE_TOPIC, { kind: 'resolve', ref: 'main' })) as { sha: string };
  const supResolved = (await app.query(SOURCE_TOPIC, { kind: 'resolve', ref: 'supervisor' })) as { sha: string };
  assert.equal(mainResolved.sha, cMain.sha);
  assert.equal(supResolved.sha, cSup.sha);
  const verifiedSupFiles = await readPublicSourceTree(app.cas, `cas:sha256-${cSup.treeHash}`);
  assert.equal(decoder.decode(verifiedSupFiles.get('app.mjs')?.bytes), 'export const view = "supervisor";\n');
  assert.equal(decoder.decode(verifiedSupFiles.get('index.html')?.bytes), '<h1>Supervisor UI</h1>\n');

  // Atomic rollback check: a second staged command deleting the default branch rejects the entire fact
  const cBad = await stageGitCommit(app, { 'index.html': '<h1>Bad</h1>\n' }, { parents: [cSup.sha], timestampSec: 1_700_000_120, message: 'Should rollback\n' });
  const badOp = await app.submit({
    operationId: 'vm-source-apply-bad',
    content: [cBad.treeHash],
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
    ],
  });
  const badDone = await badOp.finalized();
  assert.equal(badDone.outcome, 'rejected');
  assert.match(badDone.rejectionCode ?? '', /^source:cannot_delete_default_branch(?::|$)/u);
  assert.equal(((await app.query(SOURCE_TOPIC, { kind: 'resolve', ref: 'supervisor' })) as { sha: string }).sha, cSup.sha, 'supervisor ref unchanged after atomic rollback');

  // Publish distinct on-log releases for `main` and `supervisor` + restrict & route `supervisor`
  const mainBytes = encoder.encode('<h1>Main UI</h1>\n');
  const supBytes = encoder.encode('<h1>Supervisor UI</h1>\n');
  const mainFiles = [{ path: 'index.html', hash: sha256Hex(mainBytes), size: mainBytes.byteLength, type: 'text/html' }];
  const supFiles = [{ path: 'index.html', hash: sha256Hex(supBytes), size: supBytes.byteLength, type: 'text/html' }];
  await app.publishRelease({ branch: 'main', treeRoot: `cas:sha256-${cMain.treeHash}`, entry: 'index.html', files: releaseFileRecord(mainFiles) });
  await app.publishRelease({ branch: 'supervisor', treeRoot: `cas:sha256-${cSup.treeHash}`, entry: 'index.html', files: releaseFileRecord(supFiles) });
  const branches = branchExtensions(app);
  await branches.methods['branches.setPolicy']('supervisor', { read: { mode: 'restricted', accounts: ['acct:boss'], hidden: true } });
  // An account as Chronolog's authority names it, which is what a page's own-branch view sends
  assert.deepEqual(await branches.methods['branches.route']('account:acct:boss', 'supervisor'), { key: 'acct:acct:boss', branch: 'supervisor' });
  await assert.rejects(() => branches.methods['branches.route']('nobody', 'supervisor'),
    (err: Thrown) => err?.code === 'route_key_invalid');
  await assert.rejects(
    () => branches.methods['branches.setPolicy']('supervisor', { write: { mode: 'restricted' }, read: { mode: 'all' } }),
    (err: Thrown) => err?.code === 'branch_write_policy_unported',
    'unsupported branch write policy must be rejected explicitly',
  );
  await app.sync();

  const listed = (await branches.methods['branches.list']()) as BranchListResult;
  const byName = new Map(listed.branches.map(b => [b.name, b]));
  assert.equal(listed.defaultBranch, 'main');
  assert.equal(byName.get('main')?.treeRoot, `cas:sha256-${cMain.treeHash}`);
  assert.equal(byName.get('supervisor')?.treeRoot, `cas:sha256-${cSup.treeHash}`);
  assert.equal(listed.routes['acct:acct:boss'], 'supervisor');
  assert.equal(byName.get('supervisor')?.policy?.read?.mode, 'restricted');
  assert.deepEqual(byName.get('supervisor')?.policy?.read?.accounts, ['acct:boss']);
  assert.equal(byName.get('supervisor')?.policy?.read?.hidden, true);
});
