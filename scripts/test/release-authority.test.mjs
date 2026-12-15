import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { releaseAction } from '../release-console.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { LogApplicationSession, MemoryBytesStore, signMLDSA65Sync, createLogIdentity } from '@chronolog/peer-session';
import { openLogServiceHost, createLogServiceHandler } from '@chronolog/peer-session/log-service';
import { ReleaseChannelClient } from '@chronolog/pack';
import { releaseEntries, verifyDeployment } from '../release-channel.mjs';
import { bootstrapAuthority, releasePolicy, prepareCut, signReviewedCut, publishReviewedCut } from '../release-authority.mjs';

const key = signer => signer.publicKeyHex;
const members = Array.from({ length: 6 }, () => createLogIdentity());
const approval = createLogIdentity();
const offline = createLogIdentity();
const policy = { mergeRecovery: key(offline), mergeServer: approval.publicKeyHex, maintainers: members.slice(0, 3).map(key), builders: members.slice(3, 5).map(key), reviewers: [key(members[5])] };

test('release authority requires separate keys for builders, reviewers and maintainers', () => {
  assert.throws(() => releasePolicy({ ...policy, mergeRecovery: policy.mergeServer }), /distinct/);
  assert.throws(() => releasePolicy({ ...policy, mergeServer: key(members[0]) }), /distinct/);
  assert.throws(() => releasePolicy({ ...policy, reviewers: [] }), /reviewer/);
  assert.throws(() => releasePolicy({ ...policy, builders: [key(members[0]), key(members[4])] }), /distinct/);
  assert.throws(() => releasePolicy({ ...policy, maintainers: policy.maintainers.slice(0, 2) }), /maintainer/);
});

test('independent signing devices approve one candidate and clients verify its published production cut', { timeout: 90000 }, async t => {
  const host = openLogServiceHost({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const genesis = await bootstrapAuthority(host, members[0], policy, new MemoryBytesStore());
  const apps = [];
  t.after(async () => { for (const app of apps) await app.close(); });
  for (const identity of members) apps.push(await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
  }));
  const clients = apps.map(app => new ReleaseChannelClient(app));
  const [first, second, , builder1, builder2, reviewer] = clients;
  const tree = Buffer.from('tree:v1');
  const hash = await apps[0].cas.put(tree, [], 'public');
  await apps[0].session.publishContent([hash]);
  const raw = Buffer.from('tree ' + createHash('sha1').update(tree).digest('hex') +
    '\nauthor Release <release@example.test> 1760000000 +0000\ncommitter Release <release@example.test> 1760000000 +0000\n\nRelease\n');
  const commitSha = createHash('sha1').update(`commit ${raw.length}\0`).update(raw).digest('hex');
  const commit = { sha: commitSha, raw: raw.toString('base64'), treeHash: '1'.repeat(64), files: 1, bytes: tree.length,
    treeRef: { profile: 'chronolog-blob-v2', visibility: 'public', hash, bytes: tree.length, mediaType: 'application/vnd.chronolog.source-tree+json' } };
  const write = async input => (await (await apps[0].submit({ updates: [{ topic: 'source', input }] })).materialized()).outcome;
  const from = 'refs/heads/proposal';
  const ref = 'refs/heads/main';
  const push = { action: 'push', ref, expectedOldSha: null, newSha: commitSha, commits: [commit] };
  assert.equal(await write(push), 'rejected');
  assert.equal(await write({ ...push, ref: from }), 'accepted');
  const { message } = await apps[0].query('source', { kind: 'mergeReview', from, topic: 'source', author: key(members[0]) });
  const issued = Date.now();
  const signature = Buffer.from(signMLDSA65Sync(approval.signingSeed, Buffer.from(message + ':' + issued))).toString('hex');
  assert.equal(await write({ action: 'mergeMain', ref, from, issued, message, signature }), 'accepted');
  await apps[0].sync();
  const bytes = Buffer.from(JSON.stringify({ format: 'tendriller-core-release', source_commit: commitSha, version: '1.0.0',
    artifacts: ['first-app', 'session', 'sea-linux-x64'].map((role, i) => ({
      role, file: role + '.tgz', sha256: String(i).repeat(64),
      url: `https://github.com/werg/tendriller/releases/download/source-${commitSha}/${role}.tgz`,
    })) }));
  const entries = releaseEntries(bytes);
  const handler = createLogServiceHandler(host, { prefix: '/_tendril/log' });
  const pin = { logId: genesis.logId, logUrl: 'https://channel.example/_tendril/log' };
  const transport = { fetcher: (input, init) => handler(new Request(input, init)) };
  const dir = await mkdtemp(join(tmpdir(), 'release-console-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const messages = [];
  const run = (action, stream, files = [], index = 0, confirm = async phrase => messages.push(phrase)) =>
    releaseAction({ client: clients[index], signer: members[index], host, pin: { ...pin, policy }, bytes,
      action, stream, files, confirm, transport, report: line => messages.push(line) });
  await run('status', 'staging');
  assert.match(messages.at(-1), /staged entries differ/);
  await assert.rejects(run('stage', 'staging', [], 0, async () => { throw Error('Cancelled'); }), /Cancelled/);
  await run('stage', 'staging');
  await run('status', 'staging');
  assert.match(messages.at(-1), /0\/2 matching builds/);
  await assert.rejects(run('approve', 'production'), /matching builds/);
  const { candidateId } = await first.candidateStatus(commitSha);
  const review = { policy, logId: genesis.logId, candidateId, bytes };
  await assert.rejects(prepareCut(first, review, 'production', Date.now()), /eligible/);
  for (const client of [builder1, builder2]) {
    await client.session.sync();
    for (const item of entries) await client.recordBuild({ commitSha, candidateId, key: item.key, artifactHash: item.sha256 });
  }
  await assert.rejects(prepareCut(first, { ...review, policy: { ...policy, mergeServer: createLogIdentity().publicKeyHex } }, 'staging', Date.now()), /source approval/);
  const stage = await prepareCut(first, review, 'staging', Date.now());
  const votes = await Promise.all([first, second].map((client, i) => signReviewedCut(client, review, stage, members[i])));
  await publishReviewedCut(host, first, review, stage, votes, members[0]);
  assert.equal((await verifyDeployment(bytes, 'staging', pin, transport)).viewRoot, stage.viewRoot);
  await assert.rejects(verifyDeployment(bytes, 'production', pin, transport));
  await assert.rejects(prepareCut(first, review, 'production', Date.now()), /eligible/);
  await assert.rejects(prepareCut(first, { ...review, candidateId: '0'.repeat(64) }, 'staging', Date.now()), /changed/);
  await assert.rejects(prepareCut(first, { ...review, policy: { ...policy,
    reviewers: [key(createLogIdentity())] } }, 'staging', Date.now()), /policy change/);
  await apps[5].sync();
  await reviewer.recordAudit({ commitSha, candidateId, verdict: 'pass' });
  await run('approve', 'production');
  await run('approve', 'production', [], 1);
  const time = Date.now();
  const draft = await prepareCut(first, review, 'production', time);
  const a = await signReviewedCut(first, review, draft, members[0]);
  await assert.rejects(signReviewedCut(second, review, { ...draft, viewRoot: 'f'.repeat(64) }, members[1]), /changed/);
  await assert.rejects(publishReviewedCut(host, first, review, draft, [a, a], members[0]), /quorum|duplicate/);
  const files = ['draft', 'first', 'second'].map(name => join(dir, name));
  await run('prepare', 'production', files.slice(0, 1));
  await assert.rejects(run('sign', 'staging', files.slice(0, 2)), /Wrong draft/);
  await run('sign', 'production', files.slice(0, 2));
  await run('sign', 'production', [files[0], files[2]], 1);
  await assert.rejects(run('publish', 'production', files.slice(0, 2)), /quorum/);
  const published = await run('publish', 'production', files);
  assert.equal(published.viewRoot, JSON.parse(await readFile(files[0], 'utf8')).viewRoot);
  assert.match(messages.at(-1), /Verified production/);
  const verified = await verifyDeployment(bytes, 'production', pin, transport);
  assert.equal(verified.viewRoot, draft.viewRoot);

  // The enrolling device and approval service are both offline.
  const next = { mergeServer: key(createLogIdentity()), mergeRecovery: key(createLogIdentity()) };
  const recover = (action, file) => releaseAction({ client: second, signer: members[1], host, pin: { ...pin, policy },
    bytes: Buffer.from(JSON.stringify(next)), action, stream: 'source', files: [file], confirm: async () => {}, report: () => {} });
  const request = join(dir, 'request.json');
  const proofFile = join(dir, 'proofFile');
  await recover('request', request);
  const { message: recoveryMessage } = JSON.parse(await readFile(request, 'utf8'));
  await writeFile(proofFile, Buffer.from(signMLDSA65Sync(offline.signingSeed, Buffer.from(recoveryMessage))).toString('hex'));
  await recover('recover', proofFile);
  await assert.rejects(prepareCut(first, review, 'production', Date.now()), /source approval/);
  const rotated = await prepareCut(second, { ...review, policy: { ...policy, ...next } }, 'production', Date.now());
  assert.equal(rotated.viewRoot, verified.viewRoot);
  assert.equal((await second.session.query('source', { kind: 'mainApproval' })).owner, key(members[1]));
});
