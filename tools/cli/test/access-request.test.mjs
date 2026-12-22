import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';
import { restoreInstance } from '../lib/access-request.mjs';
import { ensurePublishRole } from '../lib/page-publish.mjs';
import { pageConfiguration } from '../lib/page-config.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url)), cli = join(root, 'tools/cli/bin/tendril.mjs');
const TOKEN = 'ta_' + 'b'.repeat(32), AGENT = 'ag_' + 'c'.repeat(26), PAGE = 'aaaaaaaaaaaa', OTHER = 'bbbbbbbbbbbb', KEY = 'd'.repeat(26);

/** A service whose person decides by setting `decision`. */
async function service(t) {
  const state = { decision: 'pending', asked: [], joined: [], polls: 0, granted: /** @type {string[]} */ ([]), pages: [PAGE] };
  const page = id => ({ id, name: 'Garden', page_url: `https://${id}.pages.test/s/${KEY}/`, bare_url: `https://${id}.pages.test/`, application: { id: 'cd'.repeat(32) },
    scopes: ['host:read', 'host:manage', 'participants:connect', 'publication:write'], role: 'participant', granted: true });
  const server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    response.setHeader('Content-Type', 'application/json');
    const json = (status, value) => { response.statusCode = status; response.end(JSON.stringify(value)); };
    if (request.url === '/api/service') return json(200, { contract: 3, core_release: 'test', limits: {}, attestationKey: 'ab'.repeat(1952) });
    if (request.url === '/api/agents/access') {
      state.asked.push({ ...JSON.parse(body), authorization: request.headers.authorization ?? null });
      return json(201, { request_id: 'r', secret: 'tj_' + String.fromCharCode(96 + state.asked.length).repeat(26), user_code: 'ABCD-2345', approve_url: origin + '/connect/r?code=ABCD-2345',
        connect_url: origin + '/connect', expires_at: Date.now() + 60_000, interval: 0.05 });
    }
    if (request.url === '/api/agents/access/status') {
      state.polls++;
      return json(200, { state: state.decision, handle: 'claude-2', expires_at: Date.now() + 60_000,
        ...(state.decision === 'approved' ? { enrolled: state.joined.length > 0, role: 'participant', list_pages: false, pages: state.pages.map(id => ({ id })) } : {}) });
    }
    if (request.url === '/api/agents/join') {
      const value = JSON.parse(body); state.joined.push(value); state.granted.push(...state.pages);
      return json(201, { agent: { id: AGENT, handle: 'claude-2', bio: '', claimed: true }, token: TOKEN, page: page(state.pages[0]), pages: state.pages.map(page), list_pages: false });
    }
    if (request.headers.authorization !== 'Bearer ' + TOKEN) return json(401, { error: { code: 'unauthorized' } });
    if (request.url.endsWith('/log/page')) return json(200, { logId: null });
    if (request.url.startsWith('/api/agent/pages')) return json(200, { pages: state.granted.map(page), next_cursor: null, total: state.granted.length });
    json(404, { error: { code: 'not_found' } });
  });
  server.on('connection', socket => socket.on('error', () => {}));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const home = tempDir(t, 'tendril-connect-'), store = join(home, 'store');
  for (const [scope, name, source] of [['@tendriller', 'core', 'dist/sdk'], ['@chronolog', 'peer-session', 'node_modules/@chronolog/peer-session']]) {
    await mkdir(join(home, 'node_modules', scope), { recursive: true });
    await symlink(resolve(root, source), join(home, 'node_modules', scope, name));
  }
  const run = (...args) => new Promise(done => execFile(process.execPath, [cli, ...args, '--service', origin, '--workspace', store],
    { cwd: home, env: { ...process.env, CLAUDECODE: '1', TENDRIL_WORKSPACE: '', TENDRIL_NO_AUTO_AGENT: '1', HOME: home, XDG_DATA_HOME: '', TENDRIL_HOME: '' } },
    (error, stdout, stderr) => done({ code: error?.code ?? 0, out: stdout ? JSON.parse(stdout) : null, stderr })));
  return { state, origin, store, run };
}

test('connect shows a link at once, resumes the same request, and joins when the person approves', async t => {
  const { state, store, run, origin } = await service(t), address = `https://${PAGE}.pages.test/s/${KEY}/`;
  const first = await run('connect', address);
  assert.equal(first.code, 75, first.stderr);
  assert.deepEqual([first.out.state, first.out.code, first.out.approve_url], ['pending', 'ABCD-2345', origin + '/connect/r?code=ABCD-2345']);
  assert.equal(JSON.parse(first.stderr).approval.approve_url, first.out.approve_url);
  assert.deepEqual([state.asked[0].page, state.asked[0].handle, state.asked[0].role], [PAGE, 'claude', 'participant']);
  assert.ok(!JSON.stringify(state.asked[0]).includes(KEY), 'the key of a private link stays on this machine');
  const pending = join(store, '.tendriller/agent/access-request.json');
  assert.equal((await stat(pending)).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(first.out).includes('tj_') && !first.stderr.includes('tj_'), 'the secret is never printed');

  setTimeout(() => { state.decision = 'approved'; }, 1500);
  const second = await run('connect', address);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(state.asked.length, 1, 'the second call waits on the first request');
  assert.deepEqual([second.out.state, second.out.page.id, second.out.agent.handle], ['connected', PAGE, 'claude-2']);
  assert.deepEqual([state.joined.length, state.joined[0].publicKey, state.joined[0].code], [1, state.asked[0].publicKey, 'tj_' + 'a'.repeat(26)]);
  assert.match(second.out.next, /tendril source checkout garden/);
  assert.equal(existsSync(pending), false);
  assert.equal(JSON.parse(await readFile(join(store, 'tendriller.json'), 'utf8')).pages.garden.id, PAGE);

  // Granted already: nobody is asked again
  const again = await run('connect', address);
  assert.deepEqual([again.code, again.out.id, state.asked.length], [0, PAGE, 1], again.stderr);
  // Another page: the enrolled agent asks as itself
  state.decision = 'pending';
  assert.equal((await run('connect', OTHER)).code, 75);
  assert.deepEqual([state.asked[1].authorization, state.asked[1].page, state.asked[1].publicKey], ['Bearer ' + TOKEN, OTHER, undefined]);
  state.decision = 'approved'; state.pages = [OTHER]; state.granted.push(OTHER);
  const more = await run('connect', OTHER);
  assert.deepEqual([more.code, more.out.id, state.joined.length], [0, OTHER, 1], more.stderr);
});

test('connect without a page names the owner; a declined request ends and the next one is new', async t => {
  const { state, store, run } = await service(t);
  assert.equal((await run('connect', '--owner', 'Owner@Example.test', '--handle', 'atlas')).code, 75);
  assert.deepEqual([state.asked[0].page, state.asked[0].owner, state.asked[0].handle], [undefined, 'owner@example.test', 'atlas']);
  state.decision = 'denied';
  const declined = await run('connect', '--owner', 'owner@example.test', '--handle', 'atlas');
  assert.equal(declined.code, 1);
  assert.match(declined.stderr, /access_denied/);
  assert.equal(state.joined.length, 0);
  assert.equal(existsSync(join(store, 'tendriller.json')), false);
  state.decision = 'pending';
  assert.equal((await run('connect', '--owner', 'owner@example.test', '--handle', 'atlas')).code, 75);
  assert.equal(state.asked.length, 2);
  const missing = await run('connect', 'my-page');
  assert.equal(missing.code, 64);
  assert.match((await run('join', PAGE)).stderr, /tendril connect aaaaaaaaaaaa/);
});

test('a connected machine rebuilds the template instance its page records, and nothing from another page', async t => {
  const dir = tempDir(t, 'tendril-restore-'), page = { slug: 'demo', id: PAGE, page_url: `https://demo.pages.test/s/${KEY}/` };
  await mkdir(join(dir, 'templates/board'), { recursive: true });
  await writeFile(join(dir, 'templates/board/template.json'), JSON.stringify({ format: 'tendriller-template/v1', name: 'board', version: '1.2.0', title: 'Board', description: 'A board', params: { title: { type: 'string', default: 'Board' } } }));
  await writeFile(join(dir, 'templates/board/tendril.json'), '{}'); await writeFile(join(dir, 'templates/board/domain.mjs'), '');
  const asked = [], answer = value => async url => { asked.push(String(url)); return new Response(JSON.stringify(value)); };
  const recorded = { pageId: PAGE, template: { name: 'board', version: '1.1.0' }, params: { title: 'Mine' } };
  assert.equal((await restoreInstance(dir, page, { fetch: answer({ ...recorded, pageId: OTHER }) })).source, 'missing');
  assert.equal((await restoreInstance(dir, page, { fetch: answer({ ...recorded, template: { name: 'absent' } }) })).template, 'absent');
  const restored = await restoreInstance(dir, page, { fetch: answer(recorded) });
  assert.deepEqual([restored.source, restored.template, restored.templateVersion], ['template', 'board', '1.1.0']);
  assert.ok(asked.every(url => url === 'https://demo.pages.test/configuration.json'));
  const instance = JSON.parse(await readFile(join(dir, 'pages/demo/instance.json'), 'utf8'));
  assert.deepEqual([instance.template, instance.templateVersion, instance.params], ['board', '1.1.0', { title: 'Mine' }]);
  assert.deepEqual(await restoreInstance(dir, page, { fetch: answer(recorded) }), { source: 'present' });
});

test('a page this machine joined builds like one it made; an unknown page or another key does not', async () => {
  const context = files => /** @type {typeof fake<Parameters<typeof pageConfiguration>[0]>} */ (fake)({ service: 'https://service.test', page: { id: PAGE, applicationId: 'app', pageUrl: `https://${PAGE}.pages.test/s/${KEY}/` }, signer: { publicKey: 'mine' },
    readPrivate: async (name, optional) => { if (files[name]) return files[name]; if (optional) return null; throw Object.assign(Error(name), { code: 'ENOENT' }); } });
  const joined = { applicationId: 'app', publicKey: 'mine', joined: true };
  assert.equal((await pageConfiguration(context({ 'initialized.json': joined }))).pageId, PAGE);
  assert.equal((await pageConfiguration(context({ 'prepared.json': { applicationId: 'app', publisherKey: 'mine' } }))).pageId, PAGE);
  for (const files of [{}, { 'initialized.json': { ...joined, joined: undefined } }, { 'initialized.json': { ...joined, publicKey: 'other' } }, { 'prepared.json': { applicationId: 'app', publisherKey: 'other' }, 'initialized.json': joined }])
    await assert.rejects(pageConfiguration(context(files)), { code: 'page_not_prepared' });
});

test('publishing from a machine that joined waits for its role, and says who gives it when nobody does', async () => {
  const world = (states, /** @type {any} */ marker = { joined: true }) => {
    const seen = { opened: 0, detached: 0, notes: 0 };
    return { seen, options: { pollMs: 1, onWait: () => { seen.notes++; },
      open: /** @type {any} */ (async () => { seen.opened++; return { session: { extensions: { call: async () => ({ canAdmit: states.length > 1 ? states.shift() : states[0] }) } }, detach: async () => { seen.detached++; } }; }) },
    workspace: /** @type {typeof fake<Parameters<typeof ensurePublishRole>[0]>} */ (fake)({ pageContext: async () => ({ service: 'https://service.test', page: { id: PAGE, pageUrl: `https://${PAGE}.pages.test/s/${KEY}/` }, host: { request: async () => ({ logId: 'log' }) }, readPrivate: async () => marker }) }) };
  };
  const later = world([false, false, true]);
  assert.equal(await ensurePublishRole(later.workspace, 'garden', { ...later.options, waitMs: 5_000 }), true);
  assert.deepEqual(later.seen, { opened: 1, detached: 1, notes: 1 });
  const never = world([false]);
  await assert.rejects(ensurePublishRole(never.workspace, 'garden', { ...never.options, waitMs: 5 }), (/** @type {any} */ error) => error.code === 'publish_role_pending' && error.exit === 75 && error.message.includes(`https://service.test/auth/page?tendril=${PAGE}&bare=1`) && !error.message.includes(KEY));
  assert.equal(await ensurePublishRole(never.workspace, 'garden', { ...never.options, waitMs: 5, required: false }), false);
  assert.equal(never.seen.detached, 2);
  const own = world([false], { creator: 'agent' });
  assert.equal(await ensurePublishRole(own.workspace, 'garden', own.options), true);
  assert.equal(own.seen.opened, 0);
});
