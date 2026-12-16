// Device-side gateway. Team Home gets a public report over postMessage. Only
// the paired loopback UI can send commands. No paths or keys come from Home.
import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { admitPrincipal, verifyQuorumRotationCert } from '@chronolog/peer-session';
import { reviewDistribution, prepareCut, signReviewedCut, publishReviewedCut, planRotation, rotateMaintainer, releasePolicy } from './release-authority.mjs';
import { verifyDeployment } from './release-channel.mjs';
import { publishHomeTree } from './release-home.mjs';

const fingerprint = key => createHash('sha256').update(key).digest('hex');
const hexKey = value => typeof value === 'string' && /^[a-f0-9]{3904}$/u.test(value);
const requireThat = (ok, message) => { if (!ok) throw Error(message); };
const channels = ['staging', 'production'];
const decode = votes => {
  requireThat(Array.isArray(votes) && votes.length > 0, 'Choose signed vote files.');
  return votes.map(({ key, signature }) => {
    requireThat(hexKey(key) && typeof signature === 'string' && /^[a-f0-9]{6618}$/u.test(signature), 'Invalid vote file');
    return { key, signature: Buffer.from(signature, 'hex') };
  });
};

async function deployed(target, commit, fetcher) {
  if (!target) return 'No deployment target configured';
  try {
    const origin = new URL(target);
    if (origin.protocol !== 'https:' || origin.origin !== target) throw Error();
    const res = await fetcher(target + '/api/readiness', { signal: AbortSignal.timeout(6000), redirect: 'error', credentials: 'omit', cache: 'no-store' });
    if (!res.ok) throw Error();
    const payload = await res.json();
    if (payload.serviceOrigin !== target) throw Error();
    const sha = payload.build?.sourceCommit;
    if (!/^[a-f0-9]{40}$/u.test(sha)) return 'Host did not report a commit';
    return sha === commit ? 'Host reports this commit' : 'Host reports ' + sha;
  } catch { return 'Host status unavailable'; }
}

export async function dashboardReport({ client, pin, bytes, signer, transport, fetcher = fetch }) {
  const { items, status, expected } = await reviewDistribution(client, { policy: pin.policy, logId: pin.logId, bytes });
  const commit = items[0].commitSha;
  const artifacts = items.map(item => {
    const hash = item.sha256 ?? item.treeRoot.slice(11);
    const parity = status.builderParityByKey[item.key];
    return { key: item.key, hash, matched: parity?.agreedHash === hash, builders: parity?.agreedHash === hash ? parity.matchingBuilders : 0 };
  });
  const staged = artifacts.every(a => a.matched) && artifacts.length === Object.keys(status.builderParityByKey).length;
  const views = await Promise.all(channels.map(async stream => {
    const deployment = items[0].key.endsWith('/npm') ? 'Chronolog npm packages' : await deployed(pin.targets?.[stream], commit, fetcher);
    try {
      const cut = await verifyDeployment(bytes, stream, pin, { ...transport, signal: AbortSignal.timeout(8000) });
      return { stream, deployment, published: cut.authoritySeq === expected.authoritySeq,
        root: cut.viewRoot, at: cut.cutTimeMs, seq: cut.authoritySeq };
    } catch { return { stream, deployment, published: false }; }
  }));
  const me = signer.publicKeyHex;
  const { os } = JSON.parse(bytes);
  return { os, delegated: Boolean(expected.ownerCI), team: pin.teamSlug, log: pin.logId, seq: expected.authoritySeq, commit, version: items[0].version,
    candidate: status.candidateId, staged, artifacts, min: status.minBuilders, built: staged && status.buildersMet,
    failed: status.failedAuditors.length, missing: status.missingVerifiers.length, passed: status.passedAuditors.length,
    approvals: status.approvals.length, threshold: status.quorumThreshold, eligible: staged && status.promotionEligible,
    views, role: expected.ownerCI ? 'observer' : expected.maintainers.includes(me) ? 'maintainer' : expected.requiredStagingVerifiers.includes(me) ? 'reviewer' : 'observer',
    voted: status.approvals.includes(me), signedIn: fingerprint(me), owner: fingerprint(expected.owner),
    maintainers: expected.maintainers.map(fingerprint), updated: Date.now() };
}

export async function dashboardAction(context, request) {
  const { client, pin, bytes, signer, host, transport, homeFolder, journal } = context;
  const { action, stream, draft, votes } = request;
  if (action === 'status') return { report: await dashboardReport(context) };
  if (pin.policy.mode === 'owner-ci') throw Error('This log delegates release decisions to CI');
  const { items, status, expected } = await reviewDistribution(client, { policy: pin.policy, logId: pin.logId, bytes });
  requireThat(request.candidate === status.candidateId, 'Candidate changed. Refresh and review again.');
  const review = { policy: pin.policy, bytes, logId: pin.logId, candidateId: status.candidateId };
  const commitSha = items[0].commitSha;
  const me = signer.publicKeyHex;
  requireThat(client.session.publicKeyHex === me, 'Wrong signing device');
  if (action === 'pass' || action === 'fail') {
    requireThat(expected.requiredStagingVerifiers.includes(me), 'Use the enrolled staging reviewer');
    const staging = await verifyDeployment(bytes, 'staging', pin, transport);
    if (staging.authoritySeq !== expected.authoritySeq) throw Error('Republish staging under the current quorum');
    await client.recordAudit({ commitSha, candidateId: status.candidateId, verdict: action, stream: 'channel/staging' });
    return { message: 'Staging review recorded.' };
  }
  requireThat(expected.maintainers.includes(me), 'Use an enrolled maintainer');
  if (action === 'admit') {
    requireThat(hexKey(request.add) && !expected.maintainers.includes(request.add), 'Check the replacement public key');
    releasePolicy({ ...pin.policy, maintainers: [...expected.maintainers, request.add] });
    await admitPrincipal(host, pin.logId, { admitter: signer, principalHex: request.add, role: 'admin' });
    return { message: 'Administrator admitted. A quorum must still approve signing rights.' };
  }
  if (action === 'plan') {
    const remove = expected.maintainers.find(key => fingerprint(key) === request.remove);
    return { file: 'rotation.json', value: await planRotation(client, pin, { remove, add: request.add }) };
  }
  if (action === 'endorse') {
    const vote = await rotateMaintainer(client, pin, signer, draft);
    // Never release competing succession signatures from this device store.
    const path = journal + '.rotation-' + pin.logId + '-' + fingerprint(me) + '-' + draft.authoritySeq;
    const digest = fingerprint(JSON.stringify([draft.logId, draft.authoritySeq, draft.nextSigners, draft.nextThreshold, draft.effectiveAtMs]));
    try { await writeFile(path, digest, { flag: 'wx', mode: 0o600, flush: true }); }
    catch (error) {
      if (error.code !== 'EEXIST' || await readFile(path, 'utf8') !== digest) throw Error('This device already endorsed another rotation at that sequence.');
    }
    return { file: 'rotation-' + fingerprint(me).slice(0, 12) + '.json', value: vote };
  }
  if (action === 'rotate') {
    const verified = verifyQuorumRotationCert(pin.logId, { signers: expected.maintainers, threshold: expected.quorumThreshold,
      authoritySeq: expected.authoritySeq }, { ...draft, signatures: decode(votes) });
    requireThat(verified.ok, verified.reason);
    const value = await rotateMaintainer(client, pin, signer, draft, votes);
    return { file: 'reviewed-public-policy.json', value, message: 'Rotation accepted locally. Verify finality, update public policy pins and restart each console.' };
  }
  if (action === 'stage') {
    const home = items.find(e => e.key === 'template/home');
    if (home) await publishHomeTree(client.session, home, homeFolder);
    await client.stage('channel/staging', items);
    return { message: 'Staged. Independent builders can now record results.' };
  }
  if (action === 'approve') {
    requireThat(status.auditsMet && status.buildersMet, 'Wait for builds and staging reviews');
    await prepareCut(client, review, 'staging', Date.now());
    const cut = await verifyDeployment(bytes, 'staging', pin, transport);
    requireThat(cut.authoritySeq === expected.authoritySeq, 'Republish staging under the current quorum');
    await client.approve({ commitSha, candidateId: status.candidateId });
    return { message: 'Promotion vote submitted.' };
  }
  requireThat(channels.includes(stream), 'Choose a release channel');
  if (action === 'prepare') return { file: stream + '-draft.json', value: await prepareCut(client, review, stream, Date.now()) };
  requireThat(draft?.viewName === 'channel/' + stream, 'Draft belongs to another channel');
  if (action === 'sign') {
    const vote = await signReviewedCut(client, review, draft, signer);
    return { file: stream + '-' + fingerprint(me).slice(0, 12) + '.json',
      value: { key: vote.key, signature: Buffer.from(vote.signature).toString('hex') } };
  }
  requireThat(action === 'publish', 'Unknown release action');
  await publishReviewedCut(host, client, review, draft, decode(votes), signer);
  const actual = await verifyDeployment(bytes, stream, pin, transport);
  requireThat(actual.viewRoot === draft.viewRoot && actual.cutTimeMs === draft.cutTimeMs, 'Submitted. Reader has not confirmed this exact publication.');
  return { message: 'Verified ' + stream + ' publication. Check deployment separately.' };
}

export function dashboardServer(context, token) {
  const { teamHomeOrigin, teamSlug } = context.pin;
  requireThat(/^https:\/\/[a-z0-9.-]+$/.test(teamHomeOrigin) && new URL(teamHomeOrigin).origin === teamHomeOrigin &&
    /^[a-z0-9-]+$/.test(teamSlug) && token?.length >= 24, 'Pin the exact teamHomeOrigin and teamSlug on this device');
  let busy = false;
  const files = new Map([['/', './release-dashboard.html'], ['/controls.mjs', './release-controls.mjs'],
    ['/report.mjs', '../docs/tutorial/templates/home/release-report.mjs']]);
  const server = createServer(async (req, res) => {
    const origin = 'http://127.0.0.1:' + server.address().port;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if ('http://' + req.headers.host !== origin) return send(403, {});
    try {
      if (req.method === 'GET' && files.has(req.url)) {
        res.setHeader('Content-Type', req.url === '/' ? 'text/html; charset=utf-8' : 'text/javascript');
        res.end(await readFile(new URL(files.get(req.url), import.meta.url)));
        return;
      }
      if (req.method !== 'POST' || req.url !== '/review' || req.headers.origin !== origin ||
          req.headers.authorization !== 'Bearer ' + token) return send(403, { error: 'Check the pairing code in your terminal.' });
      if (busy) return send(409, { error: 'Another request is running.' });
      busy = true;
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          requireThat(size < 1024 * 1024, 'Review files too large');
          chunks.push(chunk);
        }
        const result = await dashboardAction(context, JSON.parse(Buffer.concat(chunks).toString()));
        send(200, { ...result, teamHomeOrigin });
      } finally { busy = false; }
    } catch (error) { send(400, { error: error.message }); }
  });
  return server;
}

export async function serveDashboard(context) {
  const token = randomBytes(18).toString('base64url');
  const server = dashboardServer(context, token);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(8792, '127.0.0.1', resolve);
  });
  console.log('Open Releases in your Team Home. Use this pairing code only at http://127.0.0.1:8792/');
  console.log(token);
  await new Promise(resolve => {
    const stop = () => { server.close(resolve); server.closeIdleConnections(); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}
