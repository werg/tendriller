// Device-side publication. Use a local, independently verified roster and
// manifest on every signer. Only public drafts and votes travel between them.
import { readFile, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { ReleaseChannelClient } from '@chronolog/pack';
import { computeGenesisLogId, createLogIdentity, LogApplicationSession } from '@chronolog/peer-session';
import { NativeBytesStore } from '@chronolog/peer-session/native';
import { connectReleaseChannel } from '../session/release-channel.mjs';
import { publishHomeTree } from './release-home.mjs';
import { verifyDeployment } from './release-channel.mjs';
import { checkAuthority, releasePolicy, prepareCut, publishReviewedCut, reviewDistribution, signReviewedCut } from './release-authority.mjs';

export function releaseSummary({ items, status }) {
  const matches = items.length === Object.keys(status.builderParityByKey).length &&
    items.every(item => status.builderParityByKey[item.key]?.agreedHash === (item.sha256 ?? item.treeRoot.slice(11)));
  const lines = [
    'Source ' + items[0].commitSha + '   Version ' + JSON.stringify(items[0].version),
    'Candidate ' + status.candidateId,
    ...items.map(({ key, sha256, treeRoot }) => {
      const digest = sha256 ?? treeRoot.slice(11);
      const row = status.builderParityByKey[key];
      const count = row?.agreedHash === digest ? row.matchingBuilders : 0;
      return key + '  ' + count + '/' + status.minBuilders + ' matching builds  ' + digest;
    }),
    'Staging reviews   ' + status.passedAuditors.length + ' passed, ' + status.missingVerifiers.length +
      ' missing, ' + status.failedAuditors.length + ' failed',
    'Promotion votes   ' + status.approvals.length + '/' + status.quorumThreshold,
  ];
  if (!matches) lines.push('The staged entries differ from this manifest. Review the differences before staging.');
  else if (status.failedAuditors.length) lines.push('Blocked by a failed review. Investigate before continuing.');
  else if (!status.buildersMet) lines.push('Waiting for independent builds of the staged manifest.');
  else if (!status.auditsMet) lines.push('Publish staging and complete the staging review.');
  else if (!status.quorumMet) lines.push('Waiting for maintainer promotion votes.');
  else lines.push('Promotion criteria met. Prepare a production draft to check the exact channel entries.');
  return lines.join('\n');
}

const json = async file => JSON.parse(await readFile(file, 'utf8'));
const save = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

// The builder runs in an isolated checkout with its own sealed outputs.
export async function attestBuild(client, items, status, root = process.cwd()) {
  if (items[0].key === 'shell/chronolog-peer-session/npm') {
    const { npmManifest, npmEntries } = await import('./chronolog-npm.mjs');
    const { execFileSync } = await import('node:child_process');
    const { join } = await import('node:path');
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const built = npmEntries(npmManifest(join(root, 'artifacts'), commit));
    if (JSON.stringify(built) !== JSON.stringify(items)) throw Error('Chronolog build differs from the candidate');
  } else {
    const { verifyRestoredDeployment } = await import('./deployment-bundle.mjs');
    verifyRestoredDeployment(root, items[0].sha256);
  }
  if (Object.keys(status.builderParityByKey).length !== items.length ||
      items.some(item => status.builderParityByKey[item.key]?.agreedHash !== (item.sha256 ?? item.treeRoot.slice(11))))
    throw Error('Staged entries differ from the independently built release');
  for (const item of items) {
    await client.recordBuild({ commitSha: item.commitSha, candidateId: status.candidateId,
      key: item.key, artifactHash: item.sha256 ?? item.treeRoot.slice(11) });
  }
}

export async function releaseAction({ client, host, signer, pin, bytes, action, stream, files, confirm,
  report = console.log, transport, homeFolder }) {
  if (stream === 'source' && ['request', 'recover'].includes(action)) {
    const expected = await checkAuthority(client, pin);
    const allowed = expected.ownerCI ? signer.publicKeyHex === expected.owner : expected.maintainers.includes(signer.publicKeyHex);
    if (!allowed || signer.publicKeyHex !== client.session.publicKeyHex)
      throw Error('Recover on an authorized owner or maintainer device');
    const { mergeServer, mergeRecovery } = JSON.parse(bytes);
    releasePolicy({ ...pin.policy, mergeServer, mergeRecovery });
    const keys = { server: mergeServer, recovery: mergeRecovery };
    const request = await client.session.query('source', {
      kind: 'recoveryReview', topic: 'source', owner: signer.publicKeyHex, ...keys,
    });
    if (!request || files.length !== 1) throw Error('Use fresh keys and supply one request or signature file');
    report(JSON.stringify(request, null, 2));
    if (action === 'request') return save(files[0], request);
    const signature = (await readFile(files[0], 'utf8')).trim();
    await confirm('recover ' + request.message);
    const op = await client.session.submit({ updates: [{ topic: 'source', input: { action: 'recoverMain', ...keys, signature } }] });
    const result = await op.materialized();
    if (result.outcome !== 'accepted') throw Error(result.rejectionCode || 'Recovery refused');
    await client.session.sync();
    report('Recovery accepted locally. Verify finality and distribute the reviewed policy to signers before publishing.');
    return;
  }
  if (!['staging', 'production'].includes(stream)) throw Error('Choose staging or production');
  const review = { policy: pin.policy, logId: pin.logId, bytes };
  const distribution = await reviewDistribution(client, review);
  const { items, status } = distribution;
  review.candidateId = status.candidateId;
  report('Release log ' + pin.logId + '\n' + releaseSummary(distribution));
  if (action === 'status') return;
  if (pin.policy.mode === 'owner-ci') throw Error('This log delegates release decisions to CI');
  if (action === 'attest') {
    if (stream !== 'staging' || files.length || !distribution.expected.builders.includes(signer.publicKeyHex) ||
        client.session.publicKeyHex !== signer.publicKeyHex) throw Error('Use an enrolled builder on staging');
    await attestBuild(client, items, status);
    report('Recorded matching build for ' + status.candidateId);
    return;
  }
  if (!distribution.expected.maintainers.includes(signer.publicKeyHex)) throw Error('Use an enrolled maintainer device');
  const [file, ...rest] = files;
  if (action === 'stage') {
    if (stream !== 'staging' || files.length) throw Error('Stage only into staging');
    await confirm('stage ' + items[0].sha256);
    const home = items.find(e => e.key === 'template/home');
    if (home) await publishHomeTree(client.session, home, homeFolder);
    await client.stage('channel/staging', items);
    report('Staged locally. Check status and collect independent builds before publication.');
    return;
  }
  if (action === 'approve') {
    if (stream !== 'production' || files.length || !status.auditsMet || !status.buildersMet)
      throw Error('Production approval requires matching builds and successful staging reviews');
    // Match all staging entries, including the manifest, before voting.
    await prepareCut(client, review, 'staging', Date.now());
    const staging = await verifyDeployment(bytes, 'staging', pin, transport);
    if (staging.authoritySeq !== distribution.expected.authoritySeq) throw Error('Republish staging under the current quorum');
    await confirm('approve ' + status.candidateId);
    await client.approve({ commitSha: items[0].commitSha, candidateId: status.candidateId });
    report('Promotion vote submitted. Check status before preparing production.');
    return;
  }
  if (!file) throw Error('Provide a draft file');
  const draft = action === 'prepare' ? await prepareCut(client, review, stream, Date.now()) : await json(file);
  if (draft.viewName !== 'channel/' + stream || draft.logId !== pin.logId || !/^[a-f0-9]{64}$/u.test(draft.viewRoot) ||
      !Number.isSafeInteger(draft.cutTimeMs)) throw Error('Wrong draft, stream or log');
  report('Channel ' + stream + '   Root ' + draft.viewRoot + '\nExpires ' + new Date(draft.cutTimeMs + 300000).toISOString());
  if (action === 'prepare' && !rest.length) {
    await save(file, draft);
    report('Share the draft with maintainers. Collect ' + status.quorumThreshold + ' independent signatures before expiry.');
    return;
  }
  if (action === 'sign' && rest.length === 1) {
    await confirm('sign ' + stream + ' ' + draft.viewRoot);
    const { key, signature } = await signReviewedCut(client, review, draft, signer);
    await save(rest[0], { key, signature: Buffer.from(signature).toString('hex') });
    report('Signature saved. Return only the vote file to the publisher.');
    return;
  }
  if (action === 'publish' && rest.length >= status.quorumThreshold) {
    const votes = await Promise.all(rest.map(async path => {
      const { key, signature } = await json(path);
      if (!distribution.expected.maintainers.includes(key) || typeof signature !== 'string' || !/^[0-9a-f]{6618}$/u.test(signature))
        throw Error('Invalid vote file');
      return { key, signature: Buffer.from(signature, 'hex') };
    }));
    await confirm('publish ' + stream + ' ' + draft.viewRoot);
    await publishReviewedCut(host, client, review, draft, votes, signer);
    report('Publication submitted. Checking the public reader…');
    const actual = await verifyDeployment(bytes, stream, pin, transport);
    if (actual.viewRoot !== draft.viewRoot || actual.cutTimeMs !== draft.cutTimeMs) throw Error('Reader did not return this publication');
    report('Verified ' + stream + ' publication. Deployment is separate.');
    return actual;
  }
  throw Error('Use prepare DRAFT, sign DRAFT VOTE or publish DRAFT VOTE... with a quorum');
}

const usage = 'node scripts/release-console.mjs DEVICE.json manifest.json serve\nnode scripts/release-console.mjs DEVICE.json manifest.json status|stage|attest|approve|prepare|sign|publish staging|production [DRAFT [VOTE...]]\nnode scripts/release-console.mjs DEVICE.json replacements.json request|recover source REQUEST_OR_SIGNATURE';
async function main([config, manifest, action, stream, ...files]) {
  if (config === '--help') { console.log(usage); return; }
  if (!stream && action !== 'serve') throw Error(usage);
  if ((await stat(config)).mode & 0o077) throw Error('Use a private device configuration with mode 0600');
  const pin = await json(config);
  process.umask(0o077);
  if (![pin.signingSeed, pin.logId].every(value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)) ||
      !/^[0-9a-f]{128}$/u.test(pin.wrapSeed) || !pin.store || !pin.logId || pin.genesis?.logId !== pin.logId || computeGenesisLogId(pin.genesis) !== pin.logId ||
      new URL(pin.logUrl).protocol !== 'https:') throw Error('Check device seeds, store, HTTPS endpoint and pinned genesis');
  const signer = createLogIdentity({ signingSeed: Buffer.from(pin.signingSeed, 'hex'), wrapSeed: Buffer.from(pin.wrapSeed, 'hex') });
  const host = await connectReleaseChannel({ logUrl: pin.logUrl });
  const store = await NativeBytesStore.open(pin.store);
  let session;
  try {
    session = await LogApplicationSession.open({ genesis: pin.genesis, identity: signer, store, host, syncIntervalMs: 0 });
    if (action === 'serve') {
      const { serveDashboard } = await import('./release-dashboard.mjs');
      return await serveDashboard({ client: new ReleaseChannelClient(session), host, signer, journal: pin.store,
        pin: { logUrl: pin.logUrl, logId: pin.logId, policy: pin.policy, targets: pin.targets, teamSlug: pin.teamSlug, teamHomeOrigin: pin.teamHomeOrigin },
        bytes: await readFile(manifest) });
    }
    const confirm = async phrase => {
      if (!process.stdin.isTTY) throw Error('A maintainer must confirm in an interactive terminal');
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      try {
        if (await terminal.question('Type "' + phrase + '" to confirm\n> ') !== phrase) throw Error('Cancelled');
      } finally { terminal.close(); }
    };
    await releaseAction({ client: new ReleaseChannelClient(session), host, signer, pin: {
      logUrl: pin.logUrl, logId: pin.logId, policy: pin.policy,
    }, bytes: await readFile(manifest), action, stream, files, confirm });
  } finally { await session?.close(); await store.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
