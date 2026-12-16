import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { encodeTreeNode, computeCasHash, computeBlobDagHash } from '@chronolog/peer-session/kernel';
import { LogApplicationSession, MemoryBytesStore, signMLDSA65Sync, createLogIdentity } from '@chronolog/peer-session';
import { openLogServiceHost, createLogServiceHandler } from '@chronolog/peer-session/log-service';
import { ReleaseChannelClient } from '@chronolog/pack';
import { releaseEntries } from '../../release-channel.mjs';
import { bootstrapAuthority } from '../../release-authority.mjs';

const key = signer => signer.publicKeyHex;
const members = Array.from({ length: 6 }, () => createLogIdentity());
const approval = createLogIdentity();
const offline = createLogIdentity();
const policy = { mergeRecovery: key(offline), mergeServer: approval.publicKeyHex, maintainers: members.slice(0, 3).map(key), builders: members.slice(3, 5).map(key), reviewers: [key(members[5])] };

export { policy, members, key, offline };
export async function releaseFixture(t, { ownerCI = false } = {}) {
  const roster = ownerCI ? { mode: 'owner-ci', owner: key(members[0]), executor: key(members[1]),
    mergeServer: policy.mergeServer, mergeRecovery: policy.mergeRecovery } : policy;
  const host = openLogServiceHost({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const genesis = await bootstrapAuthority(host, members[0], roster, new MemoryBytesStore());
  const apps = [];
  t.after(async () => { for (const app of apps) await app.close(); });
  for (const identity of ownerCI ? members.slice(0, 2) : members) apps.push(await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
  }));
  const clients = apps.map(app => new ReleaseChannelClient(app));
  const [first, second, , builder1, builder2, reviewer] = clients;
  const tree = Buffer.from('tree:v1');
  const hash = await apps[0].cas.put(tree, [], 'public');
  await apps[0].session.publishContent([hash]);
  async function approveSource(parent) {
    await apps[0].sync();
    await apps[0].caughtUp();
    const raw = Buffer.from('tree ' + createHash('sha1').update(tree).digest('hex') +
      (parent ? '\nparent ' + parent : '') + '\nauthor Release <release@example.test> 1760000000 +0000\ncommitter Release <release@example.test> 1760000000 +0000\n\nRelease\n');
    const commitSha = createHash('sha1').update(`commit ${raw.length}\0`).update(raw).digest('hex');
    const commit = { sha: commitSha, raw: raw.toString('base64'), treeHash: '1'.repeat(64), files: 1, bytes: tree.length,
      treeRef: { profile: 'chronolog-blob-v2', visibility: 'public', hash, bytes: tree.length, mediaType: 'application/vnd.chronolog.source-tree+json' } };
    const write = async input => (await (await apps[0].submit({ updates: [{ topic: 'source', input }] })).materialized()).outcome;
    const from = 'refs/heads/proposal-' + commitSha;
    const ref = 'refs/heads/main';
    const push = { action: 'push', ref, expectedOldSha: null, newSha: commitSha, commits: [commit] };
    assert.equal(await write(push), 'rejected');
    assert.equal(await write({ ...push, ref: from }), 'accepted');
    const { message } = await apps[0].query('source', { kind: 'mergeReview', from, topic: 'source', author: key(members[0]) });
    const issued = Date.now();
    const signature = Buffer.from(signMLDSA65Sync(approval.signingSeed, Buffer.from(message + ':' + issued))).toString('hex');
    assert.equal(await write({ action: 'mergeMain', ref, from, issued, message, signature }), 'accepted');
    await apps[0].sync();
    return commitSha;
  }
  const commitSha = await approveSource();
  const dir = await mkdtemp(join(tmpdir(), 'release-console-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const html = Buffer.from('Home');
  const digest = data => createHash('sha256').update(data).digest('hex');
  const node = encodeTreeNode({ format: 'chronolog-tree/v1', entries: { 'index.html': 'cas:sha256-' + computeBlobDagHash(html) } });
  const treeRoot = 'cas:sha256-' + computeCasHash(node.bytes, node.links);
  const home = JSON.stringify({ version: '1.0.0', sourceCommit: commitSha, treeRoot,
    files: [{ path: 'index.html', size: html.length, sha256: digest(html) }] });
  await writeFile(join(dir, 'manifest.json'), home);
  await writeFile(join(dir, 'index.html'), html);
  const bytes = Buffer.from(JSON.stringify({ format: 'tendriller-core-release', home: { treeRoot, manifestHash: digest(home) }, source_commit: commitSha, version: '1.0.0',
    artifacts: ['first-app', 'session', 'sea-linux-x64'].map((role, i) => ({
      role, file: role + '.tgz', sha256: String(i).repeat(64),
      url: `https://github.com/werg/tendriller/releases/download/source-${commitSha}/${role}.tgz`,
    })) }));
  const entries = releaseEntries(bytes);
  const handler = createLogServiceHandler(host, { prefix: '/_tendril/log' });
  const pin = { logId: genesis.logId, logUrl: 'https://channel.example/_tendril/log' };
  const transport = { fetcher: (input, init) => handler(new Request(input, init)) };
  return { approveSource, roster, host, genesis, apps, clients, first, second, builder1, builder2, reviewer, commitSha, dir, bytes, entries, pin, transport };
}
