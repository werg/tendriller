import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { releaseAction } from '../release-console.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { admitPrincipal, signMLDSA65Sync, createLogIdentity } from '@chronolog/peer-session';
import { verifyDeployment } from '../release-channel.mjs';
import { planRotation, rotateMaintainer, releasePolicy, prepareCut, signReviewedCut, publishReviewedCut } from '../release-authority.mjs';
import { releaseFixture, members, policy, key, offline } from './helpers/release-fixture.mjs';

test('release authority requires separate keys for builders, reviewers and maintainers', () => {
  assert.throws(() => releasePolicy({ ...policy, mergeRecovery: policy.mergeServer }), /distinct/);
  assert.throws(() => releasePolicy({ ...policy, mergeServer: key(members[0]) }), /distinct/);
  assert.throws(() => releasePolicy({ ...policy, reviewers: [] }), /reviewer/);
  assert.throws(() => releasePolicy({ ...policy, builders: [key(members[0]), key(members[4])] }), /distinct/);
  assert.throws(() => releasePolicy({ ...policy, maintainers: policy.maintainers.slice(0, 2) }), /maintainer/);
});

test('independent signing devices approve one candidate and clients verify its published production cut', { timeout: 90000 }, async t => {
  const { host, genesis, apps, clients, first, second, builder1, builder2, reviewer, commitSha, dir, bytes, entries, pin, transport } = await releaseFixture(t);
  const messages = [];
  const run = (action, stream, files = [], index = 0, confirm = async phrase => messages.push(phrase)) =>
    releaseAction({ client: clients[index], signer: members[index], host, pin: { ...pin, policy }, bytes,
      action, stream, files, confirm, transport, homeFolder: dir, report: line => messages.push(line) });
  await run('status', 'staging');
  assert.match(messages.at(-1), /staged entries differ/);
  await assert.rejects(run('stage', 'staging', [], 0, async () => { throw Error('Cancelled'); }), /Cancelled/);
  await run('stage', 'staging');
  await assert.rejects(run('attest', 'staging'), /enrolled builder/);
  await assert.rejects(run('attest', 'staging', [], 3), /manifest.json|Deployment manifest SHA-256 mismatch/);
  await run('status', 'staging');
  assert.match(messages.at(-1), /0\/2 matching builds/);
  await assert.rejects(run('approve', 'production'), /matching builds/);
  const { candidateId } = await first.candidateStatus(commitSha);
  const review = { policy, logId: genesis.logId, candidateId, bytes };
  await assert.rejects(prepareCut(first, review, 'production', Date.now()), /eligible/);
  for (const client of [builder1, builder2]) {
    await client.session.sync();
    for (const item of entries) await client.recordBuild({ commitSha, candidateId, key: item.key, artifactHash: item.sha256 ?? item.treeRoot.slice(11) });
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

  const replacement = createLogIdentity();
  const current = { ...pin, policy: { ...policy, ...next } };
  const change = { remove: key(members[0]), add: key(replacement) };
  await assert.rejects(planRotation(second, current, change), /Admit/);
  await admitPrincipal(host, genesis.logId, { admitter: members[1], principalHex: key(replacement), role: 'admin' });
  const proposal = await planRotation(second, current, change);
  const oldVotes = await Promise.all([1, 2].map(i => rotateMaintainer(clients[i], current, members[i], proposal)));
  await assert.rejects(rotateMaintainer(second, current, members[1], proposal, [oldVotes[0], oldVotes[0]]), /quorum/);
  const newPolicy = await rotateMaintainer(second, current, members[1], proposal, oldVotes);
  await assert.rejects(planRotation(second, current, change), /policy|quorum/);
  const freshReview = { ...review, policy: newPolicy, candidateId: (await second.candidateStatus(commitSha)).candidateId };
  assert.notEqual(freshReview.candidateId, candidateId);
  await assert.rejects(prepareCut(second, freshReview, 'staging', Date.now()), /eligible/);
  for (const builder of [builder1, builder2]) {
    await builder.session.sync();
    for (const item of entries) await builder.recordBuild({ commitSha, candidateId: freshReview.candidateId, key: item.key,
      artifactHash: item.sha256 ?? item.treeRoot.slice(11) });
  }
  const fresh = await prepareCut(second, freshReview, 'staging', Date.now());
  assert.equal(fresh.authoritySeq, 1);
  await assert.rejects(signReviewedCut(first, freshReview, fresh, members[0]), /enrolled/);
  const newVotes = await Promise.all([1, 2].map(i => signReviewedCut(clients[i], freshReview, fresh, members[i])));
  await publishReviewedCut(host, second, freshReview, fresh, newVotes, members[1]);
  assert.equal((await verifyDeployment(bytes, 'staging', pin, transport)).cutTimeMs, fresh.cutTimeMs);
});

test('Team Home stages a Chronolog source candidate without publishing a Home tree', { timeout: 60000 }, async t => {
  const { dashboardAction, dashboardReport } = await import('../release-dashboard.mjs');
  const { first, commitSha, host, pin, transport } = await releaseFixture(t);
  const bytes = Buffer.from(JSON.stringify({ format: 'chronolog-npm-release/v1', source_commit: commitSha, version: '2.0.1',
    artifacts: ['peer-session', 'pack', 'protocol', 'crypto', 'records', 'prolly', 'datalog', 'kernel', 'chronolog-db', 'materializer', 'derivations']
      .map(id => ({ name: id === 'chronolog-db' ? id : '@chronolog/' + id, sha256: '1'.repeat(64) })) }));
  const context = { client: first, host, signer: members[0], pin: { ...pin, policy, teamSlug: 'tendriller' }, transport, bytes };
  const initial = await dashboardReport(context);
  await dashboardAction(context, { action: 'stage', candidate: initial.candidate });
  const result = await dashboardReport(context);
  assert.equal(result.staged, true);
  assert.equal(result.artifacts.length, 11);
  assert.equal(result.built, false);
  await assert.rejects(dashboardAction(context, { action: 'approve', candidate: result.candidate }), /Wait for builds/);
});
