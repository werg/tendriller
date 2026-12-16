import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { teamService } from '../../server/team-release-service.mjs';
import { teamSetup } from '../team-setup.mjs';
import { targets } from '../team-github.mjs';

test('one passkey, three durable logs, four GitHub environments and safe retries', { timeout: 90000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'team-setup-'));
  const directory = join(dir, 'server');
  const options = { directory, team: 'example', origin: 'https://approve.example', pageOrigin: 'https://home.example' };
  const host = async () => {
    const { server, pairing } = await teamService(options);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const fetcher = async (url, init) => {
      const headers = new Headers(init.headers);
      headers.set('host', 'approve.example');
      const http = await import('node:http');
      return new Promise((resolve, reject) => {
        const req = http.request('http://127.0.0.1:' + server.address().port + new URL(url).pathname,
          { method: init.method, headers: Object.fromEntries(headers) }, async res => {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers }));
          });
        req.on('error', reject);
        req.end(init.body);
      });
    };
    return { server, pairing, fetcher };
  };
  let service = await host();
  t.after(async () => { service.server.close(); await rm(dir, { recursive: true, force: true }); });
  const input = { action: 'inspect', team: 'example', owner: 'demo', link: service.pairing };
  const installed = [];
  const vars = [];
  const run = async ([op, path, method, , repo, , env], value) => {
    if (op === 'secret') { installed.push([method, repo, env, value]); return; }
    if (path === 'user') return { login: 'owner', id: 12 };
    if (path.endsWith('/branches/main')) return { protected: true };
    if (path.endsWith('/environments?per_page=100')) return { total_count: 0, environments: [] };
    if (path.endsWith('/variables')) vars.push([path, JSON.parse(value)]);
    if (!method) return { full_name: path.slice(6), permissions: { admin: true }, default_branch: 'main' };
  };
  const start = () => teamSetup({ directory: join(dir, 'backup'), fetcher: service.fetcher, run });
  const initial = start();
  await assert.rejects(initial.action({ ...input, team: 'other' }), /team or approval/);
  await initial.action(input);
  const create = { action: 'create', confirm: true };
  await assert.rejects(initial.action(create), /passkey/);
  await assert.rejects(initial.action({ action: 'authorize', confirm: true }), /current step/);
  service.server.close();
  // Stand in for a previously registered passkey. Browser coverage exercises WebAuthn.
  const path = join(directory, 'team.json');
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path)), credential: { id: 'public' } }));
  service = await host();
  const first = start();
  await first.action(input);
  await first.action(create);
  assert.equal(new Set(first.state.logs).size, 3);
  const localOwner = JSON.parse(await readFile(join(dir, 'backup', 'chronolog', 'owner.json')));
  assert.equal(localOwner.teamSlug, 'example');
  assert.equal(localOwner.teamHomeOrigin, options.pageOrigin);
  await first.action(input);
  assert.equal(first.state.step, 'authorize');
  const headers = { authorization: 'Bearer ' + input.link.split('#')[1] };
  assert.equal((await service.fetcher(options.origin + '/team', { method: 'POST', headers,
    body: JSON.stringify({ logs: [...first.state.logs].reverse() }) })).status, 403);
  assert.equal((await service.fetcher(options.origin + '/_tendril/log/openLog', { method: 'POST', headers })).status, 403);
  assert.equal(installed.length, 0);
  assert.equal(JSON.stringify(first.state).includes(input.link.split('#')[1]), false);
  await assert.rejects(first.action({ action: 'authorize' }), /recovery copy/);
  service.server.close();
  service = await host();
  const resumed = start();
  await resumed.action(input);
  await resumed.action(create);
  assert.deepEqual(resumed.state.logs, first.state.logs);
  await resumed.action({ action: 'authorize', confirm: true });
  assert.equal(resumed.state.step, 'done');
  assert.equal(installed.length, 5);
  assert.deepEqual(installed.map(row => row[0]), ['OS_RELEASE_EXECUTOR', 'CHRONOLOG_RELEASE_EXECUTOR', 'TENDRIL_RELEASE_EXECUTOR', 'TENDRIL_RELEASE_EXECUTOR', 'CHRONOLOG_RELEASE_EXECUTOR']);
  assert.deepEqual(installed.map(row => row.slice(1,3)), [['demo/chronolog-os','release'], ['demo/chronolog','release'],
    ['demo/tendriller','staging'], ['demo/tendriller','production'], ['demo/tendriller','production']]);
  assert.equal(new Set(installed.map(row => row[3])).size, 3);
  assert.equal(vars.filter(([,v]) => v.name === 'RELEASE_MODE').length, targets.length);
  assert.equal(vars.filter(([,v]) => v.name === 'OS_RELEASE_CHANNEL_LOG_ID' && v.value === first.state.logs[2]).length, 4);
});

test('GitHub setup requires consent for branch changes and stops before writes on conflicting pins', async () => {
  const { configureGithub } = await import('../team-github.mjs');
  const changes = [];
  let conflict = true;
  const run = async ([op, path, method], input) => {
    if (op === 'secret') { changes.push({ secret: method }); return; }
    if (method) { changes.push({ path, value: JSON.parse(input) }); return; }
    if (path === 'user') return { login: 'owner', id: 42 };
    if (path.endsWith('/branches/main')) return { protected: changes.some(row => row.path === path.replace('/branches/main', '/rulesets')) };
    if (path.endsWith('/environments?per_page=100')) return { total_count: 1, environments: [{ name: 'production' }] };
    if (path.endsWith('/production')) return { protection_rules: [], deployment_branch_policy: null };
    if (path.endsWith('/variables?per_page=100')) return { total_count: 1, variables: [{ name: 'OS_RELEASE_CHANNEL_LOG_ID', value: conflict ? 'unrelated' : '2' }] };
    if (path.endsWith('/secrets?per_page=100')) return { total_count: 0, secrets: [] };
    return { full_name: path.slice(6), permissions: { admin: true }, default_branch: 'main' };
  };
  const args = { owner: 'demo', account: 'owner', accountId: 42, unprotected: ['demo/tendriller','demo/chronolog','demo/chronolog-os'], run, remember() {}, progress() {},
    channels: ['0','1','2'].map(logId => ({ logId, logUrl: 'https://test', executor: 'fixture' })) };
  await assert.rejects(configureGithub(args), /Approve main protection/);
  await assert.rejects(configureGithub({ ...args, protect: true }), /Conflicting OS/);
  assert.deepEqual(changes, []);
  conflict = false;
  await configureGithub({ ...args, protect: true });
  assert.equal(changes.filter(row => row.value?.bypass_actors?.[0].actor_id === 42).length, 3);
  assert.equal(changes.filter(row => row.value?.type === 'branch' && row.value.name === 'main').length, 4);
  assert.equal(changes.filter(row => row.secret).length, 5);
});
