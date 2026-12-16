import { isDeepStrictEqual } from 'node:util';
// Device-side operations. Each caller holds only its own identity. The relay
// collects public signatures and cannot change the manifest any device saw.
import { createReleaseChannelLog, ReleaseChannelClient } from '@chronolog/pack';
import {
  deriveInitialQuorumFromGenesis, signQuorumRotationCert, verifyQuorumRotationChain, verifyQuorumRotationCert,
  admitPrincipal, buildProllyTree, canonicalJson, LogApplicationSession,
  signExportedViewCutQuorum, signHostRequest, verifyExportedViewCutQuorum,
} from '@chronolog/peer-session';
import { historicalOSRow } from './os-release.mjs';
import { releaseEntries } from './release-channel.mjs';

export function releasePolicy({ mode, owner, executor, maintainers, builders, reviewers, mergeServer, mergeRecovery }) {
  if (mode === 'owner-ci') {
    const roles = [owner, executor, mergeServer, mergeRecovery];
    if (new Set(roles).size !== roles.length || roles.some(k => typeof k !== 'string' || !/^[0-9a-f]{3904}$/u.test(k)) ||
        maintainers || builders || reviewers) throw Error('Use distinct owner, CI, approval server and recovery keys');
    return { ownerCI: owner, maintainers: [executor], quorumThreshold: 1, builders: [executor], minBuilders: 1,
      requiredStagingVerifiers: [executor] };
  }
  if (mode !== undefined) throw Error('Unknown release policy');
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
  const automated = policy.mode === 'owner-ci';
  if (automated ? policy.owner !== creator.publicKeyHex : !config.maintainers.includes(creator.publicKeyHex)) throw Error('The creator must be an enrolled maintainer');
  const genesis = await createReleaseChannelLog(host, { creator, finality: {
    signers: { keys: config.maintainers }, quorum: config.quorumThreshold, slackMs: 5000, intervalMs: 0,
  } });
  for (const principalHex of new Set([...config.maintainers, ...config.builders, ...config.requiredStagingVerifiers])) {
    if (automated || principalHex === creator.publicKeyHex) continue;
    await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex,
      role: config.maintainers.includes(principalHex) ? 'admin' : 'writer' });
  }
  const session = await LogApplicationSession.open({ genesis, host, identity: creator, store, syncIntervalMs: 0 });
  try {
    if (automated) {
      await session.defineRole('release-export', { label: 'Publish release cuts', caps: ['bind'] });
      await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex: policy.executor, role: 'writer',
        also: [{ role: 'release-export', target: 'topic:release-export' }] });
      await session.sync();
    }
    const client = await ReleaseChannelClient.bind(session);
    const protect = await session.submit({ updates: [{ topic: 'source', input: {
      action: 'protectMain', mode: 'dual', server: policy.mergeServer, recovery: policy.mergeRecovery,
    } }] });
    if ((await protect.materialized()).outcome !== 'accepted') throw Error('Cannot protect release source');
    const seal = await session.session.submitAuthority(['source', 'releases'].map(resource => ({ relation: 'seal', action: 'bind', resource })));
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
  const { config, rotationChain } = await client.session.query('releases', { kind: 'config' });
  if (!Array.isArray(rotationChain) || !client.session.session.authority.latest().registers.isSealed('bind', 'releases'))
    throw Error('A sealed, rotatable release program is required');
  const initial = deriveInitialQuorumFromGenesis(client.session.genesis, 'channel/production');
  const chain = rotationChain.map(cert => ({ ...cert, signatures: cert.signatures.map(decodeVote) }));
  const seq = config.authoritySeq ?? 0;
  const verified = verifyQuorumRotationChain(logId, initial, seq, chain);
  if (!verified.ok || seq !== chain.length || verified.state.threshold !== expected.quorumThreshold ||
      !isDeepStrictEqual(verified.state.signers, expected.maintainers)) throw Error('Unverified release quorum transition');
  for (const field of Object.keys(expected)) {
    if (!isDeepStrictEqual(config[field], expected[field])) throw Error('Unreviewed release policy change');
  }
  const protection = await client.session.query('source', { kind: 'mainApproval' });
  if (protection?.mode !== 'dual' || protection.server !== policy.mergeServer || protection.recovery !== policy.mergeRecovery ||
      (policy.mode === 'owner-ci' ? client.session.genesis.creatorPublicKeyHex !== policy.owner || protection.owner !== policy.owner || seq !== 0 ||
        client.session.can('administrator', policy.executor) || !client.session.can('writer', policy.executor)
        : !expected.maintainers.includes(protection.owner)) ||
      !client.session.session.authority.latest().registers.isSealed('bind', 'source')) {
    throw Error('Unreviewed source approval policy');
  }
  return { ...expected, authoritySeq: seq, rotationChain: chain, initial, owner: protection.owner };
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
  const os = JSON.parse(bytes).format === 'chronolog-os-release/v1';
  const retained = os ? rows.filter(([key, row]) => historicalOSRow(key, row, items[0].commitSha)).length : 0;
  if (actual.size !== items.length + retained || actual.size !== rows.length) throw Error('Unexpected release entry set');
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
  return { draft: { logId, domain: 'release', viewName, viewRoot, cutTimeMs, authoritySeq: expected.authoritySeq },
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
  const cut = { v: 2, ...fields, auth: { kind: 'quorum', authoritySeq, rotationChain: expected.rotationChain, signers } };
  const result = verifyExportedViewCutQuorum(cut, expected.initial);
  if (!result.ok) throw Error(result.reason);
  return host.publishExportedView(draft.logId, signHostRequest({ logId: draft.logId, action: 'publish_export',
    body: { ...body, cut }, signer: publisher, issuedAtMs: Date.now() }));
}

function decodeVote({ key, signature }) {
  if (typeof signature !== 'string' || !/^[0-9a-f]{6618}$/u.test(signature)) throw Error('Malformed quorum signature');
  return { key, signature: Buffer.from(signature, 'hex') };
}

// Only a one-for-one replacement. The source owner must recover first if lost.
export async function planRotation(client, pin, { remove, add, effectiveAtMs = Date.now() }) {
  if (pin.policy.mode === 'owner-ci') throw Error('Owner-pinned executor requires fresh enrollment');
  const held = await checkAuthority(client, pin);
  if (!held.maintainers.includes(remove) || held.maintainers.includes(add) || held.owner === remove)
    throw Error('Replace a current non-owner maintainer with a distinct key. Recover source ownership first if needed.');
  const nextSigners = held.maintainers.map(key => key === remove ? add : key).sort();
  releasePolicy({ ...pin.policy, maintainers: nextSigners });
  if (!client.session.can('administrator', add)) throw Error('Admit the replacement administrator before rotation');
  if (!Number.isSafeInteger(effectiveAtMs) || effectiveAtMs <= (held.rotationChain.at(-1)?.effectiveAtMs ?? 0) || effectiveAtMs > Date.now())
    throw Error('Check rotation time');
  return { logId: pin.logId, authoritySeq: held.authoritySeq + 1, nextSigners, nextThreshold: held.quorumThreshold, effectiveAtMs };
}

export async function rotateMaintainer(client, pin, signer, draft, votes) {
  const old = pin.policy.maintainers;
  if (!old.includes(signer.publicKeyHex) || signer.publicKeyHex !== client.session.publicKeyHex) throw Error('Use an outgoing maintainer');
  const check = await planRotation(client, pin, {
    remove: old.find(key => !draft.nextSigners.includes(key)),
    add: draft.nextSigners.find(key => !old.includes(key)), effectiveAtMs: draft.effectiveAtMs,
  });
  if (!isDeepStrictEqual(check, draft)) throw Error('Rotation draft changed');
  if (!votes) {
    const { key, signature } = signQuorumRotationCert([signer], check).signatures[0];
    return { key, signature: Buffer.from(signature).toString('hex') };
  }
  const signatures = votes.map(decodeVote);
  const held = { authoritySeq: check.authoritySeq - 1, signers: [...old].sort(), threshold: check.nextThreshold };
  const verified = verifyQuorumRotationCert(check.logId, held, { ...check, signatures });
  if (!verified.ok) throw Error(verified.reason);
  const op = await client.session.submit({ updates: [{ topic: 'releases', command: 'rotate', input: { ...check, signatures: votes } }] });
  const result = await op.materialized();
  if (result.outcome !== 'accepted') throw Error(result.rejectionCode || 'Rotation refused');
  await client.session.sync();
  const next = { ...pin.policy, maintainers: check.nextSigners };
  await checkAuthority(client, { ...pin, policy: next });
  return next;
}
