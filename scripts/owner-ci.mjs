// Runs with the delegated writer. No owner key is used by release jobs.
import { isDeepStrictEqual } from 'node:util';
import { reviewDistribution, prepareCut, signReviewedCut, publishReviewedCut } from './release-authority.mjs';
import { publishHomeTree } from './release-home.mjs';
import { verifyDeployment } from './release-channel.mjs';
import { verifyPair } from './paired-release.mjs';

async function publish(ctx, review, stream) {
  const { host, client, signer, pin, bytes, transport } = ctx;
  const draft = await prepareCut(client, review, stream, Date.now());
  const vote = await signReviewedCut(client, review, draft, signer);
  await publishReviewedCut(host, client, review, draft, [vote], signer);
  const actual = await verifyDeployment(bytes, stream, pin, transport);
  if (actual.viewRoot !== draft.viewRoot || actual.cutTimeMs !== draft.cutTimeMs) throw Error('Publication not confirmed');
  return actual;
}

async function inspect(ctx) {
  const { client, signer, pin, bytes } = ctx;
  const { policy, logId } = pin;
  if (policy.mode !== 'owner-ci' || policy.executor !== signer.publicKeyHex ||
      client.session.publicKeyHex !== policy.executor || client.session.logId !== logId) throw Error('Wrong owner or CI device');
  const review = { policy, logId, bytes };
  const { items, status } = await reviewDistribution(client, review);
  return { items, status, review: { ...review, candidateId: status.candidateId } };
}

export async function stageQualified(ctx) {
  const { client, homeFolder } = ctx;
  const { items } = await inspect(ctx);
  const home = items.find(item => item.key === 'template/home');
  const rows = await client.streamEntries('channel/staging');
  const previous = new Map(rows.map(([key, { seq, publishedAtMs, security, revoked, ...value }]) => [key, { key, ...value }]));
  if (!items.every(item => isDeepStrictEqual(item, previous.get(item.key)))) {
    if (JSON.parse(ctx.bytes).format === 'chronolog-os-release/v1' && previous.has(items[0].key))
      throw Error('OS set already bound to another source');
    if (rows.some(([, entry]) => entry.commitSha === items[0].commitSha))
      throw Error('A different build of this commit is already staged');
    if (home) await publishHomeTree(client.session, home, homeFolder);
    await client.stage('channel/staging', items);
  }
  const { review, status } = await inspect(ctx);
  if (status.failedAuditors.length) throw Error('Staging review failed');
  await client.session.sync();
  for (const item of items) {
    const hash = item.sha256 ?? item.treeRoot.slice(11);
    const parity = status.builderParityByKey[item.key];
    if (parity?.agreedHash !== hash) throw Error('Staged build changed');
    if (!parity.matchingBuilders) await client.recordBuild({ commitSha: item.commitSha,
      candidateId: review.candidateId, key: item.key, artifactHash: hash });
  }
  return publish(ctx, review, 'staging');
}

async function promote(ctx, traceRef) {
  const { client } = ctx;
  const { items, status, review } = await inspect(ctx);
  const target = { commitSha: items[0].commitSha, candidateId: review.candidateId };
  await prepareCut(client, review, 'staging', Date.now());
  if (!status.auditsMet) {
    await client.session.sync();
    await client.recordAudit({ ...target, verdict: 'pass', stream: 'channel/staging', traceRef });
  }
  await client.session.sync();
  if (!status.quorumMet) await client.approve(target);
  return publish(ctx, review, 'production');
}

export async function promoteOS(ctx, stagedDigest, traceRef) {
  if (JSON.parse(ctx.bytes).format !== 'chronolog-os-release/v1') throw Error('Expected OS catalog');
  const staged = await verifyDeployment(ctx.bytes, 'staging', ctx.pin, ctx.transport);
  if (staged.sha256 !== stagedDigest) throw Error('OS release differs from staging');
  return promote(ctx, traceRef);
}

export async function promoteQualified(host, packages, receipt, traceRef, fetcher) {
  if (!/^[a-f0-9]{64}$/u.test(receipt ?? '')) throw Error('Missing staging receipt');
  const pins = { host: host.pin, packages: packages.pin, os: host.osPin };
  await verifyPair(host.bytes, 'staging', pins, { expected: receipt, npm: JSON.parse(packages.bytes), fetcher });
  await inspect(host);
  // A host-only release can reuse an already signed package set even after
  // development has advanced main. Never republish or reapprove those bytes.
  try {
    await verifyDeployment(packages.bytes, 'production', packages.pin, { fetcher });
  } catch {
    // Includes an interrupted run after approval but before export. Recheck
    // policy, approved main and the full candidate before signing anything.
    await promote(packages, traceRef);
  }
  await promote(host, traceRef);
  return verifyPair(host.bytes, 'production', pins, { expected: receipt, npm: JSON.parse(packages.bytes), fetcher });
}
