import { isDeepStrictEqual } from 'node:util';
// Device-side operations. Each caller holds only its own identity. The relay
// collects public signatures and cannot change the manifest any device saw.
import { createReleaseChannelLog, ReleaseChannelClient } from '@chronolog/pack';
import {
  admitPrincipal, buildProllyTree, canonicalJson, LogApplicationSession,
  signExportedViewCutQuorum, signHostRequest, verifyExportedViewCutQuorum,
} from '@chronolog/peer-session';
import { releaseEntries } from './release-channel.mjs';

export function releasePolicy({ maintainers, builders, reviewers, mergeServer, mergeRecovery }) {
  const keys = new Set();
  for (const [role, list, min] of [['maintainer', maintainers, 3], ['builder', builders, 2], ['reviewer', reviewers, 1]]) {
    if (!Array.isArray(list) || list.length < min) throw Error(`Need at least ${min} ${role} keys`);
    for (const key of list) {
      if (typeof key !== 'string' || !/^[0-9a-f]{3904}$/u.test(key) || keys.has(key)) throw Error('All enrolled device keys must be valid and distinct');
      keys.add(key);
    }
  }
  if (typeof mergeServer !== 'string' || !/^[0-9a-f]{3904}$/u.test(mergeServer) || keys.has(mergeServer))
    throw Error('A distinct approval server key is required');
  if (typeof mergeRecovery !== 'string' || !/^[0-9a-f]{3904}$/u.test(mergeRecovery) || keys.has(mergeRecovery) || mergeRecovery === mergeServer)
    throw Error('A distinct offline recovery key is required');
  return { maintainers: [...maintainers].sort(), quorumThreshold: Math.floor(maintainers.length / 2) + 1,
    builders: [...builders].sort(), minBuilders: 2, requiredStagingVerifiers: [...reviewers].sort() };
}

export async function bootstrapAuthority(host, creator, policy, store) {
  const config = releasePolicy(policy);
  if (!config.maintainers.includes(creator.publicKeyHex)) throw Error('The creator must be an enrolled maintainer');
  const genesis = await createReleaseChannelLog(host, { creator, finality: {
    signers: { keys: config.maintainers }, quorum: config.quorumThreshold, slackMs: 5000, intervalMs: 0,
  } });
  for (const principalHex of [...config.maintainers, ...config.builders, ...config.requiredStagingVerifiers]) {
    if (principalHex === creator.publicKeyHex) continue;
    await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex,
      role: config.maintainers.includes(principalHex) ? 'admin' : 'writer' });
  }
  const session = await LogApplicationSession.open({ genesis, host, identity: creator, store, syncIntervalMs: 0 });
  try {
    const client = await ReleaseChannelClient.bind(session);
    const protect = await session.submit({ updates: [{ topic: 'source', input: {
      action: 'protectMain', mode: 'dual', server: policy.mergeServer, recovery: policy.mergeRecovery,
    } }] });
    if ((await protect.materialized()).outcome !== 'accepted') throw Error('Cannot protect release source');
    const seal = await session.session.submitAuthority([{ relation: 'seal', action: 'bind', resource: 'source' }]);
    if (!seal.ok) throw Error('Cannot seal release source binding');
    await client.configure(config);
  } finally { await session.close(); }
  return genesis;
}

// This first authority signs only a complete Tendriller distribution. It must
// never authorize unrelated entries alongside a reviewed group of artifacts.
export async function checkAuthority(client, { policy, logId }) {
  if (client.session.logId !== logId) throw Error('Wrong release log');
  const expected = releasePolicy(policy);
  await client.session.sync();
  const { config } = await client.session.query('releases', { kind: 'config' });
  for (const field of Object.keys(expected)) {
    if (!isDeepStrictEqual(config[field], expected[field])) throw Error('Unreviewed release policy change');
  }
  const protection = await client.session.query('source', { kind: 'mainApproval' });
  if (protection?.mode !== 'dual' || protection.server !== policy.mergeServer || protection.recovery !== policy.mergeRecovery ||
      !expected.maintainers.includes(protection.owner) ||
      !client.session.session.authority.latest().registers.isSealed('bind', 'source')) {
    throw Error('Unreviewed source approval policy');
  }
  return expected;
}

export async function reviewDistribution(client, { policy, logId, bytes }) {
  const expected = await checkAuthority(client, { policy, logId });
  const items = releaseEntries(bytes);
  const main = await client.session.query('source', { kind: 'resolve', ref: 'refs/heads/main' });
  if (!main?.sha || main.sha !== items[0].commitSha) throw Error('Release must match approved main');
  const status = await client.candidateStatus(items[0].commitSha);
  return { items, status, expected };
}

async function inspect(client, { policy, logId, candidateId, bytes }, stream, cutTimeMs) {
  if (!['staging', 'production'].includes(stream) || client.session.logId !== logId) throw Error('Wrong channel or release log');
  if (!Number.isSafeInteger(cutTimeMs) || Math.abs(Date.now() - cutTimeMs) > 300000) throw Error('Stale cut time');
  const { items, status, expected } = await reviewDistribution(client, { policy, logId, bytes });
  if (status.candidateId !== candidateId) throw Error('Release candidate changed');
  if (status.failedAuditors.length || !status.buildersMet || (stream === 'production' && !status.promotionEligible))
    throw Error('Candidate is not eligible for this channel');
  const viewName = 'channel/' + stream;
  const rows = await client.streamEntries(viewName);
  const actual = new Map(rows);
  if (actual.size !== items.length || actual.size !== rows.length) throw Error('Unexpected release entry set');
  for (const { key, ...item } of items) {
    const value = actual.get(key);
    if (!value || value.revoked !== false || value.security !== 'normal' ||
        !Number.isSafeInteger(value.seq) || value.seq < 1 || !Number.isSafeInteger(value.publishedAtMs) ||
        value.publishedAtMs > cutTimeMs || (stream === 'production' &&
        (value.promotedFrom !== 'channel/staging' || !Number.isSafeInteger(value.sourceSeq))))
      throw Error('Invalid release entry ' + key);
    const { seq, security, publishedAtMs, revoked, ...rest } = value;
    if (stream === 'production') { delete rest.promotedFrom; delete rest.sourceSeq; }
    if (canonicalJson(item) !== canonicalJson(rest)) throw Error('Release entry changed ' + key);
  }
  const entries = rows.map(([key, value]) => [key, new TextEncoder().encode(canonicalJson(value))]);
  const keyMode = 'order-keyed';
  const viewRoot = await buildProllyTree(client.session.cas,
    entries.map(([key, value]) => ({ key: new TextEncoder().encode(key), value })), { keyMode, domain: 'export:' + viewName });
  return { draft: { logId, domain: 'release', viewName, viewRoot, cutTimeMs, authoritySeq: 0 },
    body: { domain: 'release', viewName, keyMode, entries }, expected };
}

export async function prepareCut(client, review, stream, cutTimeMs) {
  return (await inspect(client, review, stream, cutTimeMs)).draft;
}

async function checkDraft(client, review, draft) {
  const checked = await inspect(client, review, draft.viewName.slice('channel/'.length), draft.cutTimeMs);
  if (canonicalJson(draft) !== canonicalJson(checked.draft)) throw Error('Release cut changed');
  return checked;
}

export async function signReviewedCut(client, review, draft, signer) {
  const { expected } = await checkDraft(client, review, draft);
  if (!expected.maintainers.includes(signer.publicKeyHex)) throw Error('Not an enrolled maintainer');
  return signExportedViewCutQuorum([signer], draft).auth.signers[0];
}

export async function publishReviewedCut(host, client, review, draft, signatures, publisher) {
  const { body, expected } = await checkDraft(client, review, draft);
  const signers = [...signatures].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  if (new Set(signers.map(s => s.key)).size !== signers.length) throw Error('duplicate signer');
  const { authoritySeq, ...fields } = draft;
  const cut = { v: 2, ...fields, auth: { kind: 'quorum', authoritySeq, rotationChain: [], signers } };
  const result = verifyExportedViewCutQuorum(cut, { authoritySeq, signers: expected.maintainers, threshold: expected.quorumThreshold });
  if (!result.ok) throw Error(result.reason);
  return host.publishExportedView(draft.logId, signHostRequest({ logId: draft.logId, action: 'publish_export',
    body: { ...body, cut }, signer: publisher, issuedAtMs: Date.now() }));
}
