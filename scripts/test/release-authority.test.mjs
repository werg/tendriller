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

test('owner delegates release execution without granting CI administrative rights', async t => {
  const { roster, apps, first, second, commitSha, entries, pin, bytes, transport } = await releaseFixture(t, { ownerCI: true });
  assert.equal(apps[1].can('administrator', roster.executor), false);
  assert.equal(apps[1].can('publisher', roster.executor), false);
  assert.throws(() => releasePolicy({ ...roster, executor: roster.owner }), /distinct/);
  const { dashboardAction, dashboardReport } = await import('../release-dashboard.mjs');
  const context = { client: first, signer: members[0], pin: { ...pin, policy: roster }, bytes, transport };
  const report = await dashboardReport(context);
  assert.equal(report.delegated, true);
  assert.equal(report.role, 'observer');
  await assert.rejects(dashboardAction(context, { action: 'approve' }), /delegates/);
  await assert.rejects(second.configure(releasePolicy(roster)));
  await assert.rejects(first.stage('channel/staging', entries));
  await apps[1].sync();
  await apps[1].caughtUp();
  await second.stage('channel/staging', entries);
  await apps[1].sync();
  assert.equal((await second.candidateStatus(commitSha)).buildersMet, false);
});

test('CI executes a paired release only after the same staging receipt passes', { timeout: 90000 }, async t => {
  const { stageQualified, promoteQualified } = await import('../owner-ci.mjs');
  const { verifyPair } = await import('../paired-release.mjs');
  const open = async () => {
    const f = await releaseFixture(t, { ownerCI: true });
    return { ...f, pin: { ...f.pin, policy: f.roster }, signer: members[1], client: f.second, homeFolder: f.dir };
  };
  const { osNames, osCatalog, osBytes, osEntry } = await import('../os-release.mjs');
  const { promoteOS } = await import('../owner-ci.mjs');
  const host = await open(), packages = await open(), os = await open();
  os.pin.logUrl = 'https://system.example/_tendril/log';
  host.osPin = os.pin;
  const archives = osNames.map((name, i) => ({ name, version: '1.0.' + i, integrity: 'sha512-' + 'A'.repeat(86) + '==' }));
  const catalog = osCatalog(archives, os.commitSha);
  os.bytes = Buffer.from(osBytes(catalog));
  await stageQualified(os);
  await assert.rejects(promoteOS(os, '0'.repeat(64), 'run'), /differs from staging/);
  await promoteOS(os, osEntry(catalog).sha256, 'run');
  packages.pin.logUrl = 'https://packages.example/_tendril/log';
  const fetcher = (url, init) => (String(url.url ?? url).startsWith('https://system.example/') ? os : String(url.url ?? url).startsWith('https://packages.example/') ? packages : host).transport.fetcher(url, init);
  const npm = { format: 'chronolog-npm-release/v1', source_commit: packages.commitSha, version: '2.0.0',
    artifacts: ['peer-session', 'pack', 'protocol', 'crypto', 'records', 'prolly', 'datalog', 'kernel', 'chronolog-db', 'materializer', 'derivations']
      .map(id => ({ name: id === 'chronolog-db' ? id : '@chronolog/' + id, sha256: '1'.repeat(64) })) };
  packages.bytes = Buffer.from(JSON.stringify(npm));
  host.bytes = Buffer.from(JSON.stringify({ ...JSON.parse(host.bytes), os: { archives },
    chronolog: { source: packages.commitSha, packSha256: '1'.repeat(64) } }));
  await stageQualified(packages);
  await stageQualified(host);
  await stageQualified(host);
  const pins = { host: host.pin, packages: packages.pin, os: os.pin };
  const { pair } = await verifyPair(host.bytes, 'staging', pins, { npm, fetcher });
  await assert.rejects(promoteQualified(host, packages, undefined, 'run', fetcher), /Missing staging receipt/);
  await assert.rejects(promoteQualified(host, packages, '0'.repeat(64), 'run', fetcher), /differs from staging/);
  assert.equal((await host.second.candidateStatus(host.commitSha)).auditsMet, false);
  const interrupted = { ...packages, host: { publishExportedView() { throw Error('Interrupted before export'); } } };
  await assert.rejects(promoteQualified(host, interrupted, pair, 'run', fetcher), /Interrupted before export/);
  assert.equal((await host.second.candidateStatus(host.commitSha)).auditsMet, false);
  assert.equal((await promoteQualified(host, packages, pair, 'run', fetcher)).pair, pair);
  packages.signer = null; // No signing required for unchanged packages.
  assert.equal((await promoteQualified(host, packages, pair, 'retry', fetcher)).pair, pair);
});

test('owner enrollment can be reopened by a fresh runner without exposing the owner identity', { timeout: 60000 }, async t => {
  const { enroll, openExecutor } = await import('../owner-release.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { openLogServiceHost, MemoryBytesStore } = await import('@chronolog/peer-session/log-service');
  const host = openLogServiceHost({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const dir = await mkdtemp(join(tmpdir(), 'ci-bootstrap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'device');
  const config = { product: 'chronolog', logUrl: 'https://example.test/_tendril/log',
    mergeServer: policy.mergeServer, mergeRecovery: policy.mergeRecovery };
  const connect = async () => host;
  const pin = await enroll(path, config, connect);
  await assert.rejects(enroll(path, config, connect), /EEXIST/);
  const encoded = await readFile(join(path, 'executor.b64'), 'utf8');
  assert.ok(encoded.length < 48 * 1024);
  await assert.rejects(openExecutor(encoded, 'tendriller', pin, connect), /Wrong release device/);
  const fresh = await openExecutor(encoded, 'chronolog', pin, connect);
  try {
    assert.equal(fresh.client.session.can('administrator', fresh.signer.publicKeyHex), false);
    assert.notEqual(fresh.signer.publicKeyHex, fresh.pin.policy.owner);
  } finally { await fresh.client.session.close(); }
});

test('a later OS release preserves the original approved set and rejects republishing it under another commit', { timeout: 90000 }, async t => {
  const { osNames, osCatalog, osBytes, osEntry, verifyOS } = await import('../os-release.mjs');
  const { stageQualified, promoteOS } = await import('../owner-ci.mjs');
  const f = await releaseFixture(t, { ownerCI: true });
  const ctx = { ...f, pin: { ...f.pin, policy: f.roster }, signer: members[1], client: f.second };
  const publish = async (archives, commit) => {
    const catalog = osCatalog(archives, commit);
    ctx.bytes = Buffer.from(osBytes(catalog));
    await stageQualified(ctx);
    await promoteOS(ctx, osEntry(catalog).sha256, 'run');
  };
  const first = osNames.map((name, i) => ({ name, version: '1.0.' + i, integrity: 'sha512-' + 'A'.repeat(86) + '==' }));
  await publish(first, f.commitSha);
  const next = await f.approveSource(f.commitSha);
  await f.apps[1].sync();
  await f.apps[1].caughtUp();
  await assert.rejects(publish(first, next), /already bound/);
  const second = first.map((pkg, i) => i === 1 ? { ...pkg, version: '1.1.0' } : pkg);
  await publish(second, next);
  assert.equal((await verifyOS(first, f.pin, f.transport)).source, f.commitSha);
  assert.equal((await verifyOS(second, f.pin, f.transport)).source, next);
});
