import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { build } from '../../lib/esbuild.mjs';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { canonicalJson } from '@chronolog/peer-session';
import { readFile } from 'node:fs/promises';
import { signMLDSA65Sync, verifyMLDSA65Sync } from '@chronolog/peer-session/signing';
import { approvalService } from '../../../server/approval-service.mjs';
import { createSourceRepo } from '../../../contract/source.mjs';
import { sourceExtensions } from '../../../session/log-source.mjs';
import { LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity } from '@chronolog/peer-session/log-service';
import { createServer } from 'node:http';

test('a separate origin verifies a passkey for one exact merge and consumes the challenge', async t => {
  const open = async server => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return 'http://localhost:' + server.address().port;
  };
  const pageOrigin = await open(createServer((_req, res) => res.end('<!doctype html>Home')));
  const probe = createServer();
  const origin = await open(probe);
  await new Promise(resolve => probe.close(resolve));
  const port = Number(new URL(origin).port);
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, domains: [{ domain: 'app', isDefaultDomain: true, topics: ['source'] }] });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  t.after(() => app.close());
  await app.sync();
  const { methods } = sourceExtensions(app);
  const repo = createSourceRepo({ identity: { publicKey: owner.publicKeyHex }, content: app.content,
    query: app.query.bind(app), submit: app.submit.bind(app), extensions: { call: async (name, args) => methods[name](...args) },
  }, { topic: 'repo.admin' });
  const config = { pageOrigin, origin, logId: genesis.logId, topics: ['repo.admin'], seed: randomBytes(32).toString('hex') };
  const start = async options => {
    const service = approvalService(options);
    service.listen(port, '127.0.0.1');
    await once(service, 'listening');
    t.after(() => service.close());
    return service;
  };
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const home = await context.newPage();
  await home.goto(pageOrigin);
  // Keep the virtual authenticator attached to one tab for enrollment and use.
  const opened = context.waitForEvent('page');
  await home.evaluate(() => {
    const open = window.open.bind(window);
    window.testApproval = open('about:blank', 'test-approval');
    window.open = url => { window.testApproval.location.href = url; return window.testApproval; };
  });
  const page = await opened;
  const client = await context.newCDPSession(page);
  await client.send('WebAuthn.enable');
  await client.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal',
    hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  const register = await start(config);
  await page.goto(origin);
  const click = async label => {
    const result = page.waitForResponse(r => r.url().endsWith('/finish'), { timeout: 10000 });
    await page.getByText(label, { exact: true }).click({ timeout: 10000 });
    return result;
  };
  const enrollment = await (await click('Create passkey')).json();
  register.closeAllConnections();
  await new Promise(resolve => register.close(resolve));
  await start({ ...config, credential: enrollment.credential });
  const sha = value => createHash('sha256').update(value).digest('hex');
  const offline = createLogIdentity();
  await repo.protectMain({ mode: 'dual', server: enrollment.server, recovery: offline.publicKeyHex });
  await repo.commit({ ref: 'review', files: { 'README.md': 'Proposed text' }, message: 'Propose' });
  const review = await repo.mergeReview('review');
  const { body } = review;
  assert.equal(body.server, sha(enrollment.server));
  await page.goto(pageOrigin);
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('../../../docs/tutorial/templates/home/repositories.mjs', import.meta.url))],
    alias: { '@tendriller/core/source': fileURLToPath(new URL('../../../contract/source.mjs', import.meta.url)) },
    bundle: true, write: false, format: 'iife', globalName: 'HomePanel' });
  await home.addScriptTag({ content: bundle.outputFiles[0].text });
  await home.exposeFunction('ownerCall', (name, args) => methods[name](...args));
  await home.exposeFunction('readTopic', (topic, query) => app.query(topic, query));
  await home.exposeFunction('getContent', async ref => [...await app.content.get(ref)]);
  await home.exposeFunction('submitMerge', async input => (await app.submit(input)).materialized());
  await home.evaluate(publicKey => window.HomePanel.renderRepositories(document.body, {
    identity: { publicKey }, extensions: { call: window.ownerCall }, query: window.readTopic,
    content: { get: async ref => Uint8Array.from(await window.getContent(ref)) },
    submit: async input => ({ materialized: () => window.submitMerge(input) }),
  }), owner.publicKeyHex);
  home.setDefaultTimeout(5000);
  await home.locator('select').first().selectOption('repo.admin');
  await home.getByLabel('Approval origin').fill(origin);
  await home.getByText('Review changes').click();
  await home.getByText(/added +README.md/u).waitFor();
  await home.getByText('Confirm merge', { exact: true }).click();
  const response = await click('Confirm merge with passkey');
  const receipt = await response.json();
  assert.equal(receipt.message, 'chronolog/source/merge/v1:' + sha(canonicalJson(body)));
  assert.equal(verifyMLDSA65Sync(Buffer.from(enrollment.server, 'hex'), Buffer.from(receipt.message + ':' + receipt.issued), Buffer.from(receipt.signature, 'hex')), true);
  assert.equal(receipt.message, review.message);
  await home.getByText(/Merge accepted for/u).waitFor();
  assert.equal(await repo.resolve('main'), review.head);
  const post = (path, data) => page.evaluate(async ([path, data]) => (await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: data })).status, [path, data]);
  assert.equal(await post('/finish', response.request().postData()), 403);
  assert.equal(await post('/begin', JSON.stringify({ ...body, topic: 'repo.other' })), 403);
  await home.getByText('Recover or rotate keys').click();
  const next = createLogIdentity().publicKeyHex;
  await home.getByLabel('New offline recovery public key').fill(next);
  const download = home.waitForEvent('download');
  await home.getByText('Download recovery request').click();
  const request = JSON.parse(await readFile(await (await download).path(), 'utf8'));
  assert.equal(request.body.recovery, sha(next));
  assert.equal(request.message, 'chronolog/source/recover/v1:' + sha(canonicalJson(request.body)));
  const proof = signMLDSA65Sync(offline.signingSeed, Buffer.from(request.message));
  await home.getByLabel('Offline signature').fill(Buffer.from(proof).toString('hex'));
  home.once('dialog', dialog => dialog.accept());
  await home.getByText('Apply recovery').click();
  await home.getByText(/Recovery accepted locally/u).waitFor();
  assert.equal((await repo.mainApproval()).recovery, next);
  assert.equal(await repo.resolve('main'), review.head);
});

test('Team Home receives the release report while only the paired device stages and signs', { timeout: 90000 }, async t => {
  const { dashboardServer, dashboardAction } = await import('../../release-dashboard.mjs');
  const { releaseFixture, members, policy } = await import('../helpers/release-fixture.mjs');
  const f = await releaseFixture(t);
  const teamHomeOrigin = 'https://team.example';
  const context = { client: f.first, host: f.host, signer: members[0], pin: { ...f.pin, policy, teamSlug: 'tendriller', teamHomeOrigin,
    targets: { staging: 'https://staging.example' } }, bytes: f.bytes, transport: f.transport, homeFolder: f.dir,
    fetcher: async () => Response.json({ serviceOrigin: 'https://staging.example', build: { sourceCommit: f.commitSha } }) };
  const token = randomBytes(18).toString('base64url');
  const server = dashboardServer(context, token);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (from, secret) => fetch(origin + '/review', { method: 'POST', headers: { origin: from, authorization: 'Bearer ' + secret }, body: '{}' });
  assert.equal((await post(teamHomeOrigin, token)).status, 403);
  assert.equal((await post(origin, 'wrong')).status, 403);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const home = await browser.newPage();
  const report = await readFile(new URL('../../../docs/tutorial/templates/home/release-report.mjs', import.meta.url), 'utf8');
  await home.route(teamHomeOrigin + '/**', route => route.fulfill({ contentType: 'text/html',
    body: '<!doctype html><body><script type="module">' + report.replace('http://127.0.0.1:8792', origin) +
      ';mountTeamReleases(document.body,"tendriller")</script></body>' }));
  await home.goto(teamHomeOrigin);
  const popup = home.waitForEvent('popup');
  await home.getByText('Connect release console').click();
  const device = await popup;
  device.setDefaultTimeout(10000);
  device.on('dialog', dialog => dialog.accept());
  await device.getByLabel('Pairing code').fill(token);
  await device.getByRole('button', { name: 'Connect', exact: true }).click();
  await home.getByText('Host reports this commit').waitFor({ timeout: 12000 });
  assert.equal((await home.content()).includes(token), false);
  await device.getByText('Stage candidate').click();
  await device.getByText('Waiting for builders').waitFor();
  const { candidateId } = await f.first.candidateStatus(f.commitSha);
  for (const builder of [f.builder1, f.builder2]) {
    await builder.session.sync();
    for (const item of f.entries) await builder.recordBuild({ commitSha: f.commitSha, candidateId, key: item.key,
      artifactHash: item.sha256 ?? item.treeRoot.slice(11) });
  }
  await device.getByText('Refresh').click();
  await device.getByText('Publish staging', { exact: true }).waitFor();
  const save = async label => {
    const download = device.waitForEvent('download');
    await device.getByText(label, { exact: true }).click();
    return (await download).path();
  };
  const draftFile = await save('Download draft');
  await device.locator('#draft').setInputFiles(draftFile);
  const voteFile = await save('Sign and download vote');
  const draft = JSON.parse(await readFile(draftFile, 'utf8'));
  const other = await dashboardAction({ ...context, client: f.second, signer: members[1] },
    { action: 'sign', stream: 'staging', draft, candidate: candidateId });
  await device.locator('#votes').setInputFiles([
    { name: 'one.json', mimeType: 'application/json', buffer: await readFile(voteFile) },
    { name: 'two.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(other.value)) },
  ]);
  await device.getByText('Publish and verify').click();
  await home.getByText('Publication verified').waitFor({ timeout: 12000 });
  await assert.rejects(dashboardAction(context, { action: 'approve', candidate: 'stale' }), /Candidate changed/);
});

test('Team Home opens isolated setup and a paired service registers the owner passkey', async t => {
  const { setupServer } = await import('../../team-setup.mjs');
  const code = randomBytes(24).toString('hex');
  const token = randomBytes(32).toString('hex');
  const state = { step: 'connect' };
  const setup = setupServer({ state, async action(input) {
    if (input.action === 'inspect') Object.assign(state, { step: 'owner', origin: 'https://approve.test',
      home: 'https://home.test', team: input.team, account: 'owner', owner: 'demo', directory: '/offline/releases' });
    else if (input.action === 'create' && input.confirm) Object.assign(state, { step: 'authorize', logs: ['one', 'two', 'three'] });
    else if (input.action === 'authorize' && input.confirm) state.step = 'done';
    else throw Error('Confirm recovery');
  } }, code);
  setup.listen(0, '127.0.0.1');
  await once(setup, 'listening');
  t.after(() => setup.close());
  const local = 'http://127.0.0.1:' + setup.address().port;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const ctx = await browser.newContext();
  ctx.setDefaultTimeout(10000);
  const home = await ctx.newPage();
  const report = await readFile(new URL('../../../docs/tutorial/templates/home/release-report.mjs', import.meta.url), 'utf8');
  await home.route('https://home.test/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><body><script type="module">' + report.replace('http://127.0.0.1:8793', local) +
      ';mountTeamReleases(document.body,"example")</script></body>' }));
  await home.goto('https://home.test');
  await home.getByText('Set up releases', { exact: true }).click();
  const opened = ctx.waitForEvent('page');
  await home.getByText('Open owner setup ↗').click();
  const page = await opened;
  assert.equal(await page.getByLabel('Team handle').inputValue(), 'example');
  assert.equal(await page.evaluate(() => window.opener), null);
  await page.getByLabel('Local pairing code').fill(code);
  await page.getByLabel('GitHub account or organization').fill('demo');
  await page.getByLabel('Private setup link').fill('https://approve.test#' + token);
  await page.getByText('Check team and GitHub access').click();
  await page.getByText('Create owner passkey ↗').waitFor();
  assert.equal(await page.locator('#passkey').getAttribute('href'), 'https://approve.test/#setup=' + token);
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const origin = 'http://localhost:' + port;
  let pinned;
  const logs = [1,2,3].map(() => randomBytes(32).toString('hex'));
  const seed = randomBytes(32);
  const { mldsa65PublicKeyFromSeedSync } = await import('@chronolog/peer-session/signing');
  const fingerprint = createHash('sha256').update(Buffer.from(mldsa65PublicKeyFromSeedSync(seed)).toString('hex')).digest('hex');
  const approval = approvalService({ origin, pageOrigin: 'https://home.test', topics: ['source'], seed: seed.toString('hex'),
    setup: { token, logs: () => logs, register: key => { pinned = key; } } });
  approval.listen(port, '127.0.0.1');
  await once(approval, 'listening');
  t.after(() => approval.close());
  const passkey = await ctx.newPage();
  const cdp = await ctx.newCDPSession(passkey);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal',
    hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await passkey.goto(origin);
  await passkey.getByText('Approval stopped').waitFor();
  await passkey.goto('about:blank');
  await passkey.goto(origin + '/#setup=' + token);
  await passkey.getByText('Create passkey', { exact: true }).click();
  await passkey.getByText(/Owner confirmed/).waitFor();
  assert.ok(pinned.id);
  const review = async log => {
    const body = { log, topic: 'source', to: 'refs/heads/main', from: 'refs/heads/review', source: ['1'.repeat(40)],
      target: null, treeHash: '2'.repeat(64), server: fingerprint, mode: 'dual' };
    await passkey.goto('about:blank');
    await passkey.goto(origin + '/#' + encodeURIComponent(JSON.stringify(body)));
  };
  for (const [i, label] of ['Tendriller','Chronolog','Chronolog OS'].entries()) {
    await review(logs[i]);
    await passkey.getByText('Confirm merge with passkey').waitFor();
    assert.equal((await passkey.locator('#details').textContent()).split('\n')[0], 'Project  ' + label);
    await passkey.getByText('Confirm merge with passkey').click();
    await passkey.getByText(/Passkey confirmed/).waitFor();
  }
  await review('f'.repeat(64));
  await passkey.getByText('Approval stopped').waitFor();
  await page.locator('#confirm').check();
  await page.locator('#create').click();
  await page.getByText('demo/chronolog-os', { exact: false }).waitFor();
  await page.locator('#authorize').click();
  await page.getByText('Confirm recovery', { exact: true }).waitFor();
  await page.locator('#backup').check();
  await page.locator('#authorize').click();
  await page.getByText('Automated releases enabled').waitFor();
  for (const secret of [token, code]) assert.equal((await home.content()).includes(secret), false);
});
