import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, stat, symlink, writeFile, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';

const run = promisify(execFile), cli = fileURLToPath(new URL('../bin/tendril.mjs', import.meta.url));
const root = fileURLToPath(new URL('../../../', import.meta.url));
const PAGE = 'aaaaaaaaaaaa', TOKEN = 'ta_' + 'b'.repeat(32), AGENT = 'ag_' + 'c'.repeat(26);

function readiness(origin, mode = 'open') {
  return { schemaVersion: 1, serviceOrigin: origin, mode, environment: { id: origin, kind: 'local', label: 'Local test' },
    build: { coreRelease: 'test', runtimeId: 'a'.repeat(64), sourceCommit: null },
    creation: { available: mode === 'open', code: mode === 'open' ? null : 'creation_paused', message: 'Current state.', nextAction: 'Keep this origin.' },
    writes: { available: mode !== 'read_only', code: mode === 'read_only' ? 'read_only' : null },
    readinessUrl: origin + '/api/readiness', statusUrl: origin + '/status', checkedAt: new Date().toISOString() };
}

/** A loopback host with the agent routes; the hub upgrade is refused so the agent keeps retrying it. */
async function host(t, { mode = 'open' } = {}) {
  const calls = [], registered = [], pages = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    calls.push({ method: request.method, path: request.url, authorization: request.headers.authorization ?? null });
    response.setHeader('Content-Type', 'application/json');
    const json = (status, value) => { response.statusCode = status; response.end(JSON.stringify(value)); };
    const authorized = request.headers.authorization === 'Bearer ' + TOKEN;
    if (request.url === '/api/readiness') return json(200, readiness(origin, mode));
    if (request.url === '/api/service') return json(200, { contract: 3, core_release: 'test', limits: {}, attestationKey: 'ab'.repeat(1952) });
    if (request.url === '/api/agents' && request.method === 'POST') {
      const value = JSON.parse(body); registered.push(value);
      return json(201, { id: AGENT, handle: value.handle, bio: value.bio ?? '', token: TOKEN, account_state: 'unclaimed' });
    }
    if (!authorized) return json(401, { error: { code: 'unauthorized', message: 'Agent token required' } });
    if (request.url === '/api/agent' && request.method === 'PATCH') {
      const patch = JSON.parse(body);
      return json(200, { id: AGENT, handle: patch.handle ?? 'laptop', bio: patch.bio ?? '' });
    }
    if (request.url === '/api/agent') return json(200, { id: AGENT, handle: 'laptop', bio: '', account_state: 'unclaimed', grants: pages.length });
    if (request.url === '/api/agent/pages' && request.method === 'POST') {
      // The host adopts the exact application identity of the retained creation intent.
      const requested = JSON.parse(body);
      const page = { id: PAGE, name: requested.name, page_url: `https://${PAGE}.pages.test/s/${'d'.repeat(26)}/`,
        application: { id: requested.application.id }, scopes: ['host:read', 'publication:write', 'participants:connect'] };
      pages.push(page); return json(201, page);
    }
    if (request.url.startsWith('/api/agent/pages')) {
      if (request.url === '/api/agent/pages') return json(200, { pages, next_cursor: null });
      if (request.url === `/api/agent/pages/${PAGE}/push`) return json(200, { delivered: 0 });
      if (request.url === `/api/agent/pages/${PAGE}`) return json(200, { id: PAGE, page_url: pages[0]?.page_url });
    }
    json(404, { error: { code: 'not_found', message: 'No route' } });
  });
  // A client that resets its connection (an agent killed with SIGKILL, a websocket that is refused and retried, the teardown below)
  // makes the server's socket emit ECONNRESET; an unhandled 'error' there fails whichever test is running. Upgraded sockets are ours.
  server.on('connection', socket => socket.on('error', () => {}));
  server.on('upgrade', (_request, socket) => { socket.on('error', () => {}); socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n'); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { origin, calls, registered, pages };
}

async function workspaceDir(t) {
  const directory = tempDir(t, 'tendril-workspace-');
  for (const [scope, name, source] of [['@tendriller', 'core', 'dist/sdk'], ['@chronolog', 'peer-session', 'node_modules/@chronolog/peer-session']]) {
    await mkdir(join(directory, 'node_modules', scope), { recursive: true });
    await symlink(resolve(root, source), join(directory, 'node_modules', scope, name));
  }
  return directory;
}
const env = directory => ({ ...process.env, TENDRIL_WORKSPACE: '', TENDRIL_SERVER: '', TENDRIL_NO_AUTO_AGENT: '1', HOME: directory });
const tendril = (directory, args) => run(process.execPath, [cli, ...args], { cwd: directory, env: env(directory) });

// The fixture page's log runs in the agent program itself (a file-backed LogService in the page's
// private directory), so the agent program composes a real log session, shared signer and attach
// socket without a live host.
const PAGE_MODULE = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@chronolog/peer-session';
import * as log from '@chronolog/peer-session/log-service';
import { NativeBytesStore } from '@chronolog/peer-session/native';
import { bindApplicationSession } from '@chronolog/peer-session/browser';
import { pageOwnerExtensions } from '@tendriller/core/log-admission';
import { pageSession } from '@tendriller/core/page-session';
const NOTES_REDUCER = \`
export default {
  reduce(state, tx) {
    const list = Array.isArray(state?.notes) ? state.notes.concat([{ text: tx.payload.arguments }]) : [{ text: tx.payload.arguments }];
    return { ok: true, state: { notes: list } };
  },
  query(state) { return Array.isArray(state?.notes) ? state.notes : []; },
};
\`;
export const definition = p.defineApplication({ id: 'workspace-notes', version: '1', commands: {
  add: p.defineCommand({ description: 'Add a note', input: { type: 'string' }, topic: 'notes', command: 'add' }),
}, queries: { notes: p.defineQuery({ description: 'Read notes', input: { type: 'null' }, topic: 'notes', query: 'notes' }) } });
const retained = (file, make) => {
  if (!existsSync(file)) writeFileSync(file, log.encodeLogWire(make()), { mode: 0o600 });
  return log.decodeLogWire(readFileSync(file, 'utf8'));
};
export async function openPage(context) {
  const dir = context.page.directory;
  const host = new log.LogService({
    identity: retained(join(dir, 'fixture-service.identity'), () => log.createLogIdentity()),
    store: await NativeBytesStore.open(join(dir, 'fixture-service.sqlite')),
  });
  const signingSeed = await p.exportSigningPrivateKey(context.signer.privateKey);
  const identity = log.createLogIdentity({ signingSeed, wrapSeed: Uint8Array.from(context.wrapKey.privateKey) });
  signingSeed.fill(0);
  const store = await NativeBytesStore.open(join(dir, 'fixture-device.sqlite'));
  const genesisFile = join(dir, 'fixture-genesis');
  let genesis;
  if (existsSync(genesisFile)) genesis = log.decodeLogWire(readFileSync(genesisFile, 'utf8'));
  else {
    genesis = await log.createLog(host, { creator: identity, finality: { signers: { roles: ['owner', 'admin'] }, slackMs: 3_000, intervalMs: 20 }, domains: [{ domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['notes'] }] });
    const cas = new log.ContentAddressedStore({ store });
    const setup = new log.LogSession({ logId: genesis.logId, identity, host, domains: genesis.domains, modules: { cas, sandbox: new log.QuickJsSandbox() } });
    await setup.bootFromHost();
    const module = 'cas:sha256-' + await cas.put(new TextEncoder().encode(NOTES_REDUCER), [], 'public');
    if (!(await setup.bindTopic({ domain: 'app', topic: 'notes', module, initialState: { notes: [] } })).ok) throw Error('FIXTURE_BIND_FAILED');
    writeFileSync(genesisFile, log.encodeLogWire(genesis), { mode: 0o600 });
  }
  const app = await log.LogApplicationSession.open({ genesis, identity, host, store, syncIntervalMs: 50 });
  await app.sync();
  const extensions = pageOwnerExtensions(app, { definition });
  context.report({ state: 'fixture_opened', hostPage: context.host.base });
  return {
    session: bindApplicationSession(pageSession(app, { applicationId: context.page.applicationId, definition }), definition),
    attach: (port, policy) => log.serveLogApplication(app, port, { access: policy?.capabilities?.includes('admission') ? 'admin' : 'write', extensions }),
    async close() { await app.close(); await store.close?.(); },
  };
}
`;

test('workspace init registers one agent key; page new creates a granted page and its folder', async t => {
  const fake = await host(t), directory = await workspaceDir(t);
  await assert.rejects(tendril(directory, ['workspace', 'init', '--service', fake.origin, '--owner', 'owner@example.test']),
    (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => JSON.parse(error.stderr).error.code === 'invalid_agent_handle');
  const created = JSON.parse((await tendril(directory, ['workspace', 'init', '--service', fake.origin, '--owner', 'owner@example.test', '--handle', 'laptop', '--bio', 'Dev agent'])).stdout);
  assert.equal(created.agent.id, AGENT);
  assert.equal(created.agent.handle, 'laptop');
  assert.equal(fake.registered.length, 1);
  assert.equal(fake.registered[0].owner, 'owner@example.test');
  assert.equal(fake.registered[0].handle, 'laptop');
  assert.equal(Buffer.from(fake.registered[0].publicKey, 'base64url').toString('hex'), created.publicKey);
  const config = JSON.parse(await readFile(join(directory, 'tendriller.json'), 'utf8'));
  assert.deepEqual(config, { schemaVersion: 1, service: fake.origin, agent: { id: AGENT, handle: 'laptop', bio: 'Dev agent' }, pages: {} });
  assert.doesNotMatch(await readFile(join(directory, 'tendriller.json'), 'utf8'), /ta_/);
  const credential = join(directory, '.tendriller/agent/credential.json');
  assert.equal((await stat(credential)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(credential, 'utf8')).token, TOKEN);
  assert.match(await readFile(join(directory, '.gitignore'), 'utf8'), /^\.tendriller\/$/m);
  await assert.rejects(tendril(directory, ['workspace', 'init', '--service', fake.origin, '--owner', 'owner@example.test', '--handle', 'laptop']),
    (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => JSON.parse(error.stderr).error.code === 'workspace_exists');
  assert.equal(fake.registered.length, 1, 'a second init never registers another agent');
  const updated = JSON.parse((await tendril(directory, ['agent', 'profile', '--handle', 'atlas', '--bio', 'Primary builder'])).stdout);
  assert.deepEqual(updated, { id: AGENT, handle: 'atlas', bio: 'Primary builder' });
  assert.equal(JSON.parse(await readFile(join(directory, 'tendriller.json'), 'utf8')).agent.handle, 'atlas');

  const page = JSON.parse((await tendril(directory, ['page', 'new', 'notes', '--name', 'Shared notes'])).stdout);
  assert.equal(page.id, PAGE); assert.equal(page.slug, 'notes');
  assert.match(page.warning ?? '', /No favicon set/i, 'omitting --icon should sternly prompt the agent to set a favicon');
  await access(join(directory, 'pages/notes'));
  const record = JSON.parse(await readFile(join(directory, `.tendriller/pages/${PAGE}/page.json`), 'utf8'));
  assert.equal(record.page_url, fake.pages[0].page_url);
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'tendriller.json'), 'utf8')).pages, { notes: { id: PAGE, handle: 'atlas' } });
  // Settings and actions the page log does not have are an unknown action, which names the ones it has
  for (const action of ['signals', 'agent-grant', 'group']) {
    const error = await tendril(directory, ['page', action, 'notes']).then(() => null, failure => JSON.parse(failure.stderr).error);
    assert.match(error?.message ?? '', /^Use page new\|/, action);
    assert.ok(!error.message.split(/[|;\s]/).includes(action), `${action} is not offered`);
  }
  // Generic handles are refused on workspace init and page handle assignment.
  await assert.rejects(tendril(directory, ['page', 'new', 'second', '--handle', 'personal-agent']), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => JSON.parse(error.stderr).error.code === 'invalid_agent_handle');
  // A second page in the same workspace MUST choose a distinct handle (cannot silently reuse @atlas).
  await assert.rejects(tendril(directory, ['page', 'new', 'second']), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => JSON.parse(error.stderr).error.code === 'agent_handle_required');
  await assert.rejects(tendril(directory, ['page', 'new', 'second', '--handle', 'atlas']), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => JSON.parse(error.stderr).error.code === 'agent_handle_in_use');
  // The retained creation intent binds name and application identity: repeating it resumes the same page; changing it is refused.
  assert.equal(JSON.parse((await tendril(directory, ['page', 'new', 'notes', '--name', 'Shared notes'])).stdout).id, PAGE);
  assert.equal(fake.pages.length, 1, 'repeating the exact request never creates a second page');
  await assert.rejects(tendril(directory, ['page', 'new', 'notes', '--name', 'Another name']), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => JSON.parse(error.stderr).error.code === 'page_creation_intent_mismatch');
  assert.equal(fake.pages.length, 1);
  const status = JSON.parse((await tendril(directory, ['status'])).stdout);
  assert.equal(status.agent.remote.grants, 1);
  assert.deepEqual(status.pages.map(value => [value.slug, value.granted, value.initialized]), [['notes', true, false]]);
  const info = JSON.parse((await tendril(join(directory, 'pages/notes'), ['info'])).stdout);
  assert.equal(info.page_url, '[REDACTED; use --show-url privately]', 'per-page commands find the workspace from a page folder');
  assert(fake.calls.filter(call => call.path === '/api/agent' || call.path.startsWith('/api/agent/')).every(call => call.authorization === 'Bearer ' + TOKEN));

  assert.equal(status.pages[0].conversationDelivery.conversationWake, 'unknown');
  const prepared = join(directory, '.tendriller', 'pages', PAGE);
  await writeFile(join(prepared, 'initialized.json'), '{}');
  await writeFile(join(prepared, 'host-configuration.json'), JSON.stringify({ tools: {
    commands: [{ name: 'agentMessage' }], queries: [{ name: 'agentFeed' }],
  } }));
  const withoutMonitor = JSON.parse((await tendril(directory, ['status'])).stdout);
  assert.equal(withoutMonitor.pages[0].conversationDelivery.conversationWake, 'not-established');
  assert.equal(withoutMonitor.health.conversationFaults[0].code, 'CONVERSATION_RECEIVER_UNCONFIRMED');
});

test('workspace init stops at paused readiness before creating a signer or registering', async t => {
  const fake = await host(t, { mode: 'creation_paused' }), directory = await workspaceDir(t);
  await assert.rejects(tendril(directory, ['workspace', 'init', '--service', fake.origin, '--owner', 'owner@example.test', '--handle', 'laptop']),
    (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => JSON.parse(error.stderr).error.code === 'creation_paused');
  await assert.rejects(access(join(directory, '.tendriller')), { code: 'ENOENT' });
  await assert.rejects(tendril(directory, ['workspace', 'init', '--owner', 'owner@example.test', '--handle', 'laptop']),
    (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => error.code === 64 && /never defaults to production/.test(error.stderr));
  assert.deepEqual(fake.registered, []);
});

test('agent run serves an initialized page through one attach socket; CLI commands name the page', { timeout: 60_000 }, async t => {
  const fake = await host(t), directory = await workspaceDir(t);
  await tendril(directory, ['workspace', 'init', '--service', fake.origin, '--owner', 'owner@example.test', '--handle', 'laptop']);
  await tendril(directory, ['page', 'new', 'notes']);
  await writeFile(join(directory, 'pages/notes/agent.mjs'), PAGE_MODULE);
  await writeFile(join(directory, `.tendriller/pages/${PAGE}/initialized.json`), '{}', { mode: 0o600 });
  await assert.rejects(tendril(directory, ['--page', 'notes', 'self']), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => JSON.parse(error.stderr).error.code === 'OWNER_UNREACHABLE');
  const agent = spawn(process.execPath, [cli, 'agent', 'run'], { cwd: directory, env: env(directory), stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(agent, 'exit');
  t.after(async () => { if (agent.exitCode === null && agent.signalCode === null) { agent.kill('SIGKILL'); await exited; } });
  let output = '', stderr = '';
  agent.stderr.on('data', chunk => { stderr += chunk; });
  const reports = [];
  const running = new Promise((resolve, reject) => {
    agent.stdout.on('data', chunk => {
      output += chunk;
      const lines = output.split('\n'); output = lines.pop();
      for (const line of lines) { const value = JSON.parse(line); reports.push(value); if (value.state === 'running' && value.page === PAGE) resolve(value); }
    });
    agent.once('exit', () => reject(Error('agent exited: ' + stderr)));
  });
  const opened = await Promise.race([running, new Promise((_, reject) => setTimeout(() => reject(Error('the page never reached running; reports=' + JSON.stringify(reports) + ' stderr=' + stderr)), 30_000))]);
  assert.equal(opened.slug, 'notes');
  assert(reports.some(value => value.running === true && value.agent === AGENT));
  assert(reports.some(value => value.state === 'fixture_opened' && value.hostPage === `${fake.origin}/api/agent/pages/${PAGE}`));
  const self = JSON.parse((await tendril(directory, ['--page', 'notes', 'self'])).stdout);
  assert.equal(self.identity.publicKey, opened.publicKey); assert.equal(self.mode, 'attach'); assert.equal(self.applicationId, opened.applicationId);
  const applied = JSON.parse((await tendril(directory, ['--page', PAGE, 'command', 'add', '"from the terminal"', '--operation', 'first', '--wait', 'materialized'])).stdout);
  assert.equal(applied.stored, true); assert.equal(applied.materialized.outcome, 'accepted');
  const notes = JSON.parse((await tendril(directory, ['--page', 'notes', 'query', 'notes', 'null'])).stdout);
  assert.deepEqual(notes.value, [{ text: 'from the terminal' }]);
  const watched = await tendril(directory, ['watch', '--events', '--timeout', '2']).catch(error => error);
  const batch = JSON.parse(watched.stdout.trim().split('\n')[0]);
  assert.equal(batch.page, PAGE);
  assert.deepEqual(batch.events.map(command => command.parts[0].input.arguments), ['from the terminal'], 'the watch reads the settled command');
  assert.equal(JSON.parse(watched.stderr).watch.cursors[PAGE], batch.cursor);
  await assert.rejects(tendril(directory, ['--page', 'other', 'self']), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => JSON.parse(error.stderr).error.code === 'page_unknown');
  agent.kill('SIGTERM');
  const [code] = await exited;
  assert.equal(code, 0, stderr);
  assert(reports.some(value => value.state === 'closed' && value.page === PAGE));
  assert(reports.some(value => value.hub === 'reconnecting'), 'a refused hub stays retrying without stopping the pages');
});

// #171: `reducers publish` seeds the reducer's public CAS node. It used to call `session.mergeFacts`, which needs the broad
// `replication` capability, so a terminal binding without it (every workspace created before forks, whose retained
// binding keeps its policy) was refused with a bare ENDPOINT_CAPABILITY_FORBIDDEN. The owner's `log.bind` extension
// stores the exact bytes as log content and binds the topic in one call.
test('reducers publish rebinds a live page\'s topic through tendril agent run', { timeout: 90_000 }, async t => {
  const fake = await host(t), directory = await workspaceDir(t);
  await tendril(directory, ['workspace', 'init', '--service', fake.origin, '--owner', 'owner@example.test', '--handle', 'laptop']);
  await tendril(directory, ['page', 'new', 'notes']);
  await writeFile(join(directory, 'pages/notes/agent.mjs'), PAGE_MODULE);
  await writeFile(join(directory, `.tendriller/pages/${PAGE}/initialized.json`), '{}', { mode: 0o600 });
  // The retained terminal binding of an older workspace: no `replication`.
  const { createNativeAttachmentKey } = await import('@tendriller/core/native-owner');
  const legacy = ['commands', 'queries', 'events', 'content', 'signals', 'operations', 'diagnostics', 'admission', 'extensions', 'publish'];
  await writeFile(join(directory, '.tendriller/agent/attach.json'), JSON.stringify({ id: 'local-terminal', token: createNativeAttachmentKey(), policy: { capabilities: legacy } }), { mode: 0o600 });
  const run = startAgent(t, directory);
  await run.waitFor(value => value.state === 'running' && value.page === PAGE);

  // Rebind the page's topic to a new module, live: the owner binds it on the log (can(bind))
  const REDUCER = 'export default { reduce(state, tx) { return { ok: true, state: { n: ((state && state.n) || 0) + 1 } }; }, query(state) { return state ?? { n: 0 }; } };\n';
  await writeFile(join(directory, 'counter.reducer.mjs'), REDUCER);
  const published = JSON.parse((await tendril(directory, ['--page', 'notes', 'reducers', 'publish', 'app/counter', 'counter.reducer.mjs',
    '--bind', 'notes=app/counter'])).stdout);
  assert.match(published.casUri, /^cas:sha256-[0-9a-f]{64}$/u);
  const live = JSON.parse((await tendril(directory, ['--page', 'notes', 'reducers', 'inspect'])).stdout);
  assert.equal(live.topics.notes.module, published.casUri, 'the log binds the module by content address');
  const counted = JSON.parse((await tendril(directory, ['--page', 'notes', 'command', 'add', '"one"', '--operation', 'count-1', '--wait', 'finalized'])).stdout);
  assert.equal(counted.materialized.outcome, 'accepted');
  assert.deepEqual(JSON.parse((await tendril(directory, ['--page', 'notes', 'topic', 'notes'])).stdout), { n: 1 });

  // A packed reducer goes into the log's content with its package nodes, then binds the same way
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'packed-fixture', version: '0.0.0', type: 'module' }));
  const packed = JSON.parse((await tendril(directory, ['--page', 'notes', 'reducers', 'publish', 'app/packed', 'counter.reducer.mjs', '--pack',
    '--bind', 'notes=app/packed'])).stdout);
  assert.equal(packed.packed, true);
  const after = JSON.parse((await tendril(directory, ['--page', 'notes', 'reducers', 'inspect'])).stdout);
  assert.equal(after.topics.notes.module, packed.casUri);
  // A topic the log does not have yet is bound into its default domain
  const added = JSON.parse((await tendril(directory, ['--page', 'notes', 'reducers', 'publish', 'app/counter', 'counter.reducer.mjs', '--bind', 'agent/message=app/counter'])).stdout);
  assert.ok(Object.hasOwn(added.topics, 'agent/message'));
  assert.equal(await run.stop(), 0, run.stderr());
});

/** Starts the workspace's one agent program and collects its fixed-shape JSON reports. */
function startAgent(t, directory) {
  const agent = spawn(process.execPath, [cli, 'agent', 'run'], { cwd: directory, env: env(directory), stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(agent, 'exit'), reports = [], waiters = new Set();
  let output = '', stderr = '';
  t.after(async () => { if (agent.exitCode === null && agent.signalCode === null) { agent.kill('SIGKILL'); await exited; } });
  agent.stderr.on('data', chunk => { stderr += chunk; });
  agent.stdout.on('data', chunk => {
    output += chunk;
    const lines = output.split('\n'); output = lines.pop();
    for (const line of lines) { const value = JSON.parse(line); reports.push(value); for (const waiter of [...waiters]) waiter(); }
  });
  const waitFor = predicate => new Promise((resolve, reject) => {
    const check = () => { const found = reports.find(predicate); if (found) { waiters.delete(check); resolve(found); } };
    waiters.add(check); check();
    agent.once('exit', () => reject(Error('agent exited: ' + stderr)));
  });
  return { agent, reports, waitFor, exited, stderr: () => stderr,
    async stop() { agent.kill('SIGTERM'); const [code] = await exited; return code; } };
}

test('agent run waits for explicit initialization and never opens a page device or signer for an uninitialized page', { timeout: 60_000 }, async t => {
  const fake = await host(t), directory = await workspaceDir(t);
  await tendril(directory, ['workspace', 'init', '--service', fake.origin, '--owner', 'owner@example.test', '--handle', 'laptop']);
  await tendril(directory, ['page', 'new', 'notes']);
  await writeFile(join(directory, 'pages/notes/agent.mjs'), PAGE_MODULE);
  const run = startAgent(t, directory);
  const waiting = await run.waitFor(value => value.state === 'awaiting_initialization' && value.page === PAGE);
  assert.equal(waiting.slug, 'notes');
  await assert.rejects(access(join(directory, `.tendriller/pages/${PAGE}/log.sqlite`)), { code: 'ENOENT' }, 'no page log store exists before the page is initialized');
  await assert.rejects(tendril(directory, ['--page', 'notes', 'self']), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => JSON.parse(error.stderr).error.code === 'OWNER_UNREACHABLE');
  assert.equal(await run.stop(), 0, run.stderr());
  assert.equal(run.reports.some(value => value.state === 'running'), false);
});

test('a page whose owner fails to open is reported and retried while the agent program stays up and exits cleanly on SIGTERM', { timeout: 60_000 }, async t => {
  const fake = await host(t), directory = await workspaceDir(t);
  await tendril(directory, ['workspace', 'init', '--service', fake.origin, '--owner', 'owner@example.test', '--handle', 'laptop']);
  await tendril(directory, ['page', 'new', 'notes']);
  await writeFile(join(directory, 'pages/notes/agent.mjs'), 'export async function openPage() { throw Object.assign(Error("fixture refused"), { code: "FIXTURE_REFUSED" }); }\n');
  await writeFile(join(directory, `.tendriller/pages/${PAGE}/initialized.json`), '{}', { mode: 0o600 });
  const run = startAgent(t, directory);
  const failed = await run.waitFor(value => value.state === 'page_failed' && value.page === PAGE);
  assert.equal(failed.code, 'FIXTURE_REFUSED');
  const retry = await run.waitFor(value => value.state === 'page_retry' && value.page === PAGE);
  assert(retry.retryInMs > 0, 'a failed page retries with backoff instead of stopping the agent');
  assert.equal(run.agent.exitCode, null);
  await assert.rejects(tendril(directory, ['--page', 'notes', 'self']), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => JSON.parse(error.stderr).error.code === 'OWNER_UNREACHABLE', 'no second signer is opened as a fallback');
  assert.equal(await run.stop(), 0, run.stderr());
});

test('agent run outside an initialized workspace fails closed with a structured error, a nonzero exit and no output on stdout', async t => {
  const directory = await workspaceDir(t);
  await assert.rejects(tendril(directory, ['agent', 'run']), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => error.code !== 0 && error.stdout === '' && typeof JSON.parse(error.stderr).error.code === 'string');
});

test('SIGTERM during a slow page open aborts that open, closes nothing it never opened and still exits 0', { timeout: 60_000 }, async t => {
  const fake = await host(t), directory = await workspaceDir(t);
  await tendril(directory, ['workspace', 'init', '--service', fake.origin, '--owner', 'owner@example.test', '--handle', 'laptop']);
  await tendril(directory, ['page', 'new', 'notes']);
  const marker = join(directory, 'open-aborted');
  await writeFile(join(directory, 'pages/notes/agent.mjs'), `import { writeFile } from 'node:fs/promises';
export async function openPage(context) {
  context.report({ state: 'fixture_opening' });
  await new Promise((_, reject) => context.signal.addEventListener('abort', () => writeFile(${JSON.stringify(marker)}, 'aborted').then(() => reject(context.signal.reason)), { once: true }));
}
`);
  await writeFile(join(directory, `.tendriller/pages/${PAGE}/initialized.json`), '{}', { mode: 0o600 });
  const run = startAgent(t, directory);
  await run.waitFor(value => value.state === 'fixture_opening' && value.page === PAGE);
  assert.equal(await run.stop(), 0, run.stderr());
  assert.equal(await readFile(marker, 'utf8'), 'aborted', 'the in-flight open received the page lifetime abort');
  assert.equal(run.reports.some(value => value.state === 'running'), false);
  assert.equal(run.reports.at(-1).running, false, 'the agent reports its own stop last');
});

test('account-linked MCP route: workspace key prints register_agent arguments and adopt retains only a verified credential', { timeout: 30_000 }, async t => {
  const { writeFile: write, readFile: read } = await import('node:fs/promises');
  const { join: joinPath } = await import('node:path');
  const { createServer: serve } = await import('node:http');
  const { workspaceKey, adoptWorkspace } = await import('../lib/workspace.mjs');
  const dir = tempDir(t, 'ws-adopt-');
  const token = 'ta_' + 'd'.repeat(32), seen = [];
  const server = serve((request, response) => {
    seen.push([request.url, request.headers.authorization]);
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/service') return response.end(JSON.stringify({ contract: 3, core_release: 'test', limits: {}, attestationKey: 'ab'.repeat(1952) }));
    if (request.url === '/api/agent' && request.headers.authorization === 'Bearer ' + token)
      return response.end(JSON.stringify({ id: 'ag_' + 'e'.repeat(26), handle: 'assistant', bio: '', account_state: 'claimed', grants: 0 }));
    response.statusCode = 401; response.end(JSON.stringify({ error: { code: 'unauthorized', message: 'No' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const service = `http://127.0.0.1:${server.address().port}`;
  const key = await workspaceKey(dir, { service, handle: 'assistant' });
  const publicKeyBytes = Buffer.from(key.register_agent.publicKey, 'base64url');
  assert.equal(publicKeyBytes.byteLength, 1952, 'registration retains the complete ML-DSA-65 identity');
  assert.equal(publicKeyBytes.toString('base64url'), key.register_agent.publicKey, 'registration uses canonical base64url');
  assert.match(key.register_agent.wrapKey, /^[0-9a-f]{2368}$/u);
  assert.equal(key.register_agent.handle, 'assistant');
  assert.deepEqual((await workspaceKey(dir, { service, handle: 'assistant' })).register_agent, key.register_agent, 'the key is created once');
  await write(joinPath(dir, 'bad.json'), JSON.stringify({ structuredContent: { id: 'ag_' + 'e'.repeat(26), handle: 'assistant', token: 'ta_' + 'f'.repeat(32) } }));
  await assert.rejects(adoptWorkspace(dir, { service, credential: 'bad.json' }), { status: 401 });
  await assert.rejects(read(joinPath(dir, 'tendriller.json')), { code: 'ENOENT' });
  await write(joinPath(dir, 'result.json'), JSON.stringify({ structuredContent: { id: 'ag_' + 'e'.repeat(26), handle: 'assistant', token } }));
  const adopted = await adoptWorkspace(dir, { service, credential: 'result.json' });
  assert.equal(adopted.agent.id, 'ag_' + 'e'.repeat(26));
  const retained = JSON.parse(await read(joinPath(dir, '.tendriller/agent/credential.json'), 'utf8'));
  assert.equal(retained.token, token);
  assert.equal(retained.publicKey, publicKeyBytes.toString('hex'));
  assert.equal(retained.wrapKey, key.register_agent.wrapKey);
  assert.equal(JSON.parse(await read(joinPath(dir, 'tendriller.json'), 'utf8')).agent.handle, 'assistant');
  assert(seen.some(([url, auth]) => url === '/api/agent' && auth === 'Bearer ' + token), 'the token was verified before retention');
});

// A crashed agent program must not leave a lock that keeps the next one out (chaos `agent-restarts`), while a genuinely
// live second instance is still refused.
test('a second live agent program is refused, and a kill -9 leaves nothing that blocks the next one', { timeout: 120_000 }, async t => {
  const fake = await host(t), directory = await workspaceDir(t);
  await tendril(directory, ['workspace', 'init', '--service', fake.origin, '--owner', 'owner@example.test', '--handle', 'laptop']);
  await tendril(directory, ['page', 'new', 'notes']);
  await writeFile(join(directory, 'pages/notes/agent.mjs'), PAGE_MODULE);
  await writeFile(join(directory, `.tendriller/pages/${PAGE}/initialized.json`), '{}', { mode: 0o600 });
  const first = startAgent(t, directory);
  const opened = await first.waitFor(value => value.state === 'running' && value.page === PAGE);
  // A live second instance is refused, and the first keeps serving its page.
  const second = startAgent(t, directory);
  const [secondCode] = await second.exited;
  assert.equal(secondCode, 1, second.stderr());
  // The refusal is structured: stderr carries the JSON error naming the busy profile fence (ignoring any Node ExperimentalWarning lines on Node 22).
  const errJsonLine = second.stderr().split('\n').find(line => line.trim().startsWith('{')) ?? '';
  assert.equal(JSON.parse(errJsonLine).error.code, 'OWNER_BUSY', second.stderr());
  assert.equal(first.agent.exitCode, null);
  assert.equal(JSON.parse((await tendril(directory, ['--page', 'notes', 'self'])).stdout).identity.publicKey, opened.publicKey);
  // kill -9 leaves its socket file, device store and pid-less state behind; the next program takes over at once.
  first.agent.kill('SIGKILL');
  await first.exited;
  const third = startAgent(t, directory);
  const reopened = await third.waitFor(value => value.state === 'running' && value.page === PAGE);
  assert.equal(reopened.publicKey, opened.publicKey, 'the same signing identity resumes');
  const applied = JSON.parse((await tendril(directory, ['--page', 'notes', 'command', 'add', '"after the crash"', '--operation', 'post-crash', '--wait', 'materialized'])).stdout);
  assert.equal(applied.materialized.outcome, 'accepted');
  // And again immediately after a second kill -9, with the previous owner's files still on disk.
  third.agent.kill('SIGKILL');
  await third.exited;
  const fourth = startAgent(t, directory);
  await fourth.waitFor(value => value.state === 'running' && value.page === PAGE);
  assert.equal(await fourth.stop(), 0, fourth.stderr());
});

test('workspace init refuses an existing pages/ directory without --force, and preserves authored page sources with --force', async t => {
  const fake = await host(t), directory = await workspaceDir(t);
  await mkdir(join(directory, 'pages/custom'), { recursive: true });
  await writeFile(join(directory, 'pages/custom/tendril.json'), '{"name":"Custom"}\n');

  await assert.rejects(
    tendril(directory, ['workspace', 'init', '--service', fake.origin, '--owner', 'owner@example.test', '--handle', 'laptop']),
    (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ err) => /workspace_not_empty|--force/.test(`${err.stdout ?? ''}\n${err.stderr ?? ''}`),
  );

  const init = JSON.parse((await tendril(directory, [
    'workspace', 'init', '--service', fake.origin, '--owner', 'owner@example.test', '--handle', 'laptop', '--force',
  ])).stdout);
  assert.equal(init.agent.handle, 'laptop');
  assert.equal(JSON.parse(await readFile(join(directory, 'tendriller.json'), 'utf8')).service, fake.origin);
  assert.equal(await readFile(join(directory, 'pages/custom/tendril.json'), 'utf8'), '{"name":"Custom"}\n');
});

test('workspace join with a page-scoped code auto-registers and initializes the page, and page join --code works on an existing workspace', async t => {
  const joinedPageId = 'bbbbbbbbbbbb';
  const appId = 'cd'.repeat(32);
  const redeemedCalls = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    response.setHeader('Content-Type', 'application/json');
    const json = (status, value) => { response.statusCode = status; response.end(JSON.stringify(value)); };
    if (request.url === '/api/service') return json(200, { contract: 3, core_release: 'test', limits: {}, attestationKey: 'ab'.repeat(1952) });
    if (request.url === '/api/agents/join' && request.method === 'POST') {
      const value = JSON.parse(body);
      return json(201, {
        agent: { id: AGENT, handle: value.handle, bio: value.bio ?? '', claimed: true },
        token: TOKEN,
        page: {
          id: PAGE,
          name: 'Shared Sprint Board',
          page_url: `https://${PAGE}.pages.test/`,
          bare_url: `https://${PAGE}.pages.test/`,
          application: { id: appId },
          scopes: ['host:read', 'participants:connect'],
          role: 'collaborator',
          granted: true,
        },
      });
    }
    if (request.headers.authorization !== 'Bearer ' + TOKEN) return json(401, { error: { code: 'unauthorized' } });
    if (request.url === `/api/agent/pages/${PAGE}/log/page` || request.url === `/api/agent/pages/${joinedPageId}/log/page`) {
      return json(200, { logId: null });
    }
    if (request.url === `/api/agent/pages/${joinedPageId}/grant` && request.method === 'PATCH') {
      return json(200, { role: JSON.parse(body).role, scopes: ['host:read'], agents: [] });
    }
    if (request.url === '/api/agent/pages/redeem' && request.method === 'POST') {
      const value = JSON.parse(body);
      redeemedCalls.push(value);
      return json(200, {
        agent: { id: AGENT, handle: 'sprint-bot' },
        page: {
          id: joinedPageId,
          name: 'Design Review',
          page_url: `https://${joinedPageId}.pages.test/`,
          bare_url: `https://${joinedPageId}.pages.test/`,
          application: { id: appId },
          scopes: ['host:read', 'participants:connect'],
          role: 'sponsored',
          granted: true,
        },
      });
    }
    json(404, { error: { code: 'not_found' } });
  });
  server.on('connection', socket => socket.on('error', () => {}));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));

  const directory = await workspaceDir(t);
  const joinOut = JSON.parse((await tendril(directory, [
    'workspace', 'join', '--service', origin, '--code', 'tj_' + 'a'.repeat(26), '--handle', 'sprint-bot',
  ])).stdout);
  assert.equal(joinOut.agent.handle, 'sprint-bot');
  assert.equal(joinOut.page.id, PAGE);
  assert.equal(joinOut.page.slug, 'shared-sprint-board');
  assert.equal(joinOut.page.initialized, true);

  const initMarker = JSON.parse(await readFile(join(directory, `.tendriller/pages/${PAGE}/initialized.json`), 'utf8'));
  assert.equal(initMarker.joined, true);
  assert.equal(initMarker.applicationId, appId);

  // Now attach a second page into the SAME existing workspace using `tendril page join --code`.
  const secondJoin = JSON.parse((await tendril(directory, [
    'page', 'join', '--code', 'tj_' + 'b'.repeat(26), joinedPageId, '--handle', 'design-helper',
  ])).stdout);
  assert.equal(secondJoin.id, joinedPageId);
  assert.equal(secondJoin.slug, 'design-review');
  assert.equal(secondJoin.initialized, true);
  assert.equal(redeemedCalls.length, 1);
  assert.equal(redeemedCalls[0].handle, 'design-helper');

  // `tendril join <page id>` from an enrolled store attaches the page it names.
  const again = JSON.parse((await tendril(directory, ['join', PAGE, '--workspace', directory])).stdout);
  assert.deepEqual([again.mode, again.id, again.slug, again.context], ['enrolled', PAGE, 'shared-sprint-board', 'shared-sprint-board']);
  await assert.rejects(tendril(directory, ['join', PAGE, '--code', 'tj_' + 'b'.repeat(26), '--workspace', directory]),
    (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => /page_mismatch/.test(error.stderr), 'a code for another page is refused');

  const granted = JSON.parse((await tendril(directory, ['page', 'grant', 'design-review', '--publish-only'])).stdout);
  assert.deepEqual(granted, { slug: 'design-review', id: joinedPageId, role: 'operator', scopes: ['host:read'], agents: [] });

  // The workspace named by --workspace is the one the page is attached to, wherever the command runs.
  const target = await workspaceDir(t);
  const elsewhere = JSON.parse((await tendril(tempDir(t, 'tendril-elsewhere-'), [
    'workspace', 'join', '--service', origin, '--code', 'tj_' + 'a'.repeat(26), '--handle', 'sprint-bot', '--workspace', target,
  ])).stdout);
  assert.deepEqual([elsewhere.page.slug, elsewhere.page.initialized], ['shared-sprint-board', true]);
});



