#!/usr/bin/env node
// The self-hosted service end to end, from this checkout's build: `tendril host` on the pinned workerd.
// It creates pages, kills workerd (also while it writes), upgrades, and tries a release that cannot start. The page and its
// account must be there each time. Run `npm run build` first.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { hostStatus, initHost, setHost, upgradeHost } from '../tools/cli/lib/host.ts';
import { ownedTempDir } from './lib/owned-temp-dir.ts';
import { freePort } from './lib/free-port.ts';
import { caller, createPage, launchHost, step, until } from './lib/self-host-process.ts';
import { addAccountMigration, makeSelfHostRelease } from './lib/self-host-release.ts';

const work = ownedTempDir('tendriller-self-host-');
const directory = join(work, 'host');
const port = await freePort();
const call = caller(port);

const [first, second, broken] = await step('three releases', async () => [
  makeSelfHostRelease({ directory: work, commit: '1'.repeat(40) }),
  makeSelfHostRelease({ directory: work, commit: '2'.repeat(40), edit: engine => addAccountMigration(engine, '9998_self_host_test.sql', ['CREATE TABLE self_host_test (id INTEGER PRIMARY KEY)']) }),
  makeSelfHostRelease({ directory: work, commit: '3'.repeat(40), edit: engine => addAccountMigration(engine, '9999_broken.sql', ['CREATE TABLE half_done (id INTEGER)', 'ALTER TABLE no_such_table ADD COLUMN x']) }),
]);
await step('init', () => initHost(directory, {
  origin: 'https://app.example.org',
  pages: 'pages.example.org',
  port,
  release: first.commit,
  artifacts: first.artifacts,
  email: 'owner@example.org',
  password: 'correct horse battery',
}));

const host = launchHost(directory);
const { ready } = host;
const running = (): { running: boolean; workerdProcess: number } => JSON.parse(readFileSync(join(directory, 'status.json'), 'utf8')) as { running: boolean; workerdProcess: number };

try {
  await step('first start', () => ready(first.commit));
  const { page, authorization } = await createPage(call);
  const pageId = page.id as string;
  const pageUrl = page.page_url as string;
  assert.match(pageUrl, new RegExp(`^https://${pageId}\\.pages\\.example\\.org/s/`), 'pages get https addresses under their own domain');
  const pageKept = async (): Promise<void> => {
    const listed = await call('/api/agent/pages', { headers: authorization });
    assert.equal(listed.status, 200, listed.text);
    assert.ok(listed.text.includes(pageId), 'the page and its account are still there');
    // The page's own object, not only the accounts database
    const info = await call(`/api/agent/pages/${pageId}`, { headers: authorization });
    assert.equal(info.status, 200, info.text);
  };
  await step('a page', pageKept);

  await step('certificates only for hostnames this host serves', async () => {
    const ask = (domain: string, headers: Record<string, string> = {}): Promise<number | undefined> =>
      new Promise((done, reject) => request({ host: '127.0.0.1', port, agent: false, path: `/_tendril/self-host/certificate?domain=${domain}`, headers }, response => { response.resume(); done(response.statusCode); }).on('error', reject).end());
    assert.equal(await ask('app.example.org'), 200);
    assert.equal(await ask(`${pageId}.pages.example.org`), 200);
    assert.equal(await ask('aaaaaaaaaaaa.pages.example.org'), 404);
    assert.equal(await ask('attacker.example'), 404);
    assert.equal(await ask('app.example.org', { 'cf-connecting-ip': '198.51.100.7' }), 404, 'a visitor cannot ask which pages exist');
  });
  await step('the owner signs in with the password', async () => {
    const signIn = (password: string) => call('/auth/password', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://app.example.org' },
      body: new URLSearchParams({ password }).toString(),
    });
    const wrong = await signIn('wrong horse battery');
    const right = await signIn('correct horse battery');
    assert.ok(!String(wrong.headers['set-cookie']).includes('session'), 'a wrong password signs nobody in');
    assert.ok([302, 303].includes(right.status ?? 0), `${right.status} ${right.text.slice(0, 200)}`);
    assert.match(String(right.headers['set-cookie']), /Secure/);
  });

  await step('workerd killed: it comes back with everything', async () => {
    const { workerdProcess } = running();
    process.kill(workerdProcess, 'SIGKILL');
    await until('a new workerd', async () => running().running && running().workerdProcess !== workerdProcess);
    await pageKept();
  });
  await step('a changed setting takes effect', async () => {
    await setHost(directory, 'PUBLIC_CREATIONS_PER_HOUR', '100000');
    await until('a restart', async () => (host.log().match(/^Ready: /gmu) ?? []).length === 3);
    await pageKept();
  });
  await step('workerd killed while it writes: everything it acknowledged is still there', async () => {
    const acknowledged: Array<{ page: Record<string, unknown>; authorization: { authorization: string } }> = [];
    const before = running().workerdProcess;
    let writing = true;
    const writers = Array.from({ length: 6 }, async (_, writer) => {
      // Each from its own address: the per-address limits are not what this measures
      for (let turn = 0; writing; turn++) {
        await createPage(call, { address: `198.18.${writer}.${turn % 250}`, handle: `writer-${writer}-${turn}` }).then(made => { acknowledged.push(made); }, () => {});
      }
    });
    await until('some writes', async () => acknowledged.length >= 12);
    process.kill(before, 'SIGKILL');
    writing = false;
    await Promise.all(writers);
    await until('a new workerd', async () => running().running && running().workerdProcess !== before);
    for (const made of acknowledged) {
      const madeId = made.page.id as string;
      const info = await call(`/api/agent/pages/${madeId}`, { headers: made.authorization });
      assert.equal(info.status, 200, `${madeId}: ${info.text}`);
    }
    await pageKept();
  });
  await step('upgrade', async () => {
    const result = await upgradeHost(directory, { release: second.commit, artifacts: second.artifacts });
    assert.equal(result.upgraded, true);
    await pageKept();
    assert.match(host.log(), /applied 9998_self_host_test\.sql/);
    assert.equal((await hostStatus(directory)).backups.length, 1);
    const old = await call(`/_tendril/runtime/${first.runtime}/manifest.json`, { host: new URL(pageUrl).host });
    assert.notEqual(old.status, 404, 'the runtime earlier pages use is still served');
  });
  await step('an upgrade that cannot start goes back', async () => {
    await assert.rejects(upgradeHost(directory, { release: broken.commit, artifacts: broken.artifacts }), { code: 'host_upgrade_failed' });
    await ready(second.commit);
    await pageKept();
    assert.match(host.log(), /Account migration 9999_broken\.sql failed, and nothing of it was applied/);
  });
  await step('stop', async () => {
    assert.equal(await host.stop(), 0);
    assert.equal(existsSync(join(directory, 'host.lock')), false);
    assert.ok(readdirSync(join(directory, 'data')).length > 0);
  });
  console.log('Self-hosting works on this machine.');
} catch (error) {
  console.error(host.log().split('\n').slice(-40).join('\n'));
  throw error;
}
