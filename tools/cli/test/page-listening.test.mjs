import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { beginListening, confirmListening, heardEvent, listeningHost, listeningStatus, listeningSteps, listenToPage } from '../lib/page-listening.mjs';
import { createPageFromTemplate } from '../lib/page-publish.mjs';
import { sweepLeases } from '../lib/session-leases.mjs';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';

const page = { slug: 'kitchen', id: 'abcdefghijkl', page_url: `https://abcdefghijkl.pages.test/s/${'k'.repeat(26)}/` };
const hex = letter => letter.repeat(3904), base64url = key => Buffer.from(key, 'hex').toString('base64url');

/** A workspace whose service answers the page log as `reach` says. */
function workspace(t, /** @type {any} */ { reach = { reachable: true, route: null }, handle = { ok: true, handle: 'cook' }, agents = [] } = {}) {
  const root = tempDir(t, 'page-listening-'), secret = join(root, '.tendriller'), checks = [];
  return { root, checks, paths: { secret, agent: join(secret, 'agent'), owner: join(secret, 'agent', 'owner') }, config: { service: 'https://service.test', agent: { handle: 'cook' } },
    resolvePageHandle: async () => handle,
    client: async () => ({ page: id => ({ request: async () => ({ agents }),
      logTransport: ({ pageUrl }) => ({ check: async () => { checks.push([id, pageUrl]); return reach; } }) }) }) };
}
const running = calls => async (_workspace, options) => { calls.push(options); return { running: true, spawned: true, mode: 'on-demand', pid: 7 }; };
const env = {};

test('a page is heard before it is published: the log is reached, then the agent program is started', async t => {
  const calls = [], ws = workspace(t);
  const listening = await beginListening(ws, page, { env, ensure: running(calls) });
  assert.deepEqual(ws.checks, [[page.id, page.page_url]]);
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...listening, now: undefined, next: undefined, note: undefined }, { state: 'open', since: 'before-publication', log: 'page-host', host: 'unknown', holds: 'turn', idleWake: 'not-established',
    agent: { mode: 'on-demand', started: true }, now: undefined, next: undefined, note: undefined });
  assert.match(listening.now, /tendril listen kitchen --timeout 45/u);
  // The lease keeps the program alive after the creating command has ended
  assert.deepEqual((await sweepLeases(ws)).active.map(lease => [lease.sessionId, lease.slug]), [['page:kitchen', 'kitchen']]);
  assert.equal((await beginListening(workspace(t, { reach: { reachable: true, route: 'https://pages.test/api/agent/pages/abcdefghijkl/log' } }), page, { env, ensure: running([]) })).log, 'service-route');
});

test('where nobody here could hear the page, creation stops before publishing and says what to do', async t => {
  const calls = [], ws = workspace(t, { reach: { reachable: false, route: null, reason: 'ECONNREFUSED' } });
  await assert.rejects(beginListening(ws, page, { env, ensure: running(calls) }), (/** @type {any} */ error) => {
    assert.equal(error.code, 'PAGE_LISTENER_UNAVAILABLE'); assert.equal(error.reason, 'page-log-unreachable');
    assert.match(error.message, /^Nothing was published:.*ECONNREFUSED.*reach service\.test and \*\.pages\.test.*--passive/u);
    assert.equal(error.nextActions.length, 3);
    return true;
  });
  assert.deepEqual(calls, [], 'no agent program is started for a page it cannot reach');
  await assert.rejects(beginListening(workspace(t), page, { env, ensure: async () => ({ running: false }) }), { code: 'PAGE_LISTENER_UNAVAILABLE', reason: 'agent-not-running' });
  await assert.rejects(beginListening(workspace(t), page, { env, ensure: async () => { throw Object.assign(Error('spawn'), { code: 'ENOENT' }); } }), { reason: 'agent-not-running', message: /ENOENT/u });
  await assert.rejects(beginListening(workspace(t, { handle: { ok: false, reason: 'conflict' } }), page, { env, ensure: running([]) }), { reason: 'agent-handle-required', message: /tendril page handle kitchen --handle/u });
  // A page with no source yet is still created, and says so
  const early = await beginListening(ws, page, { env, required: false, ensure: running(calls) });
  assert.deepEqual([early.state, early.reason], ['unavailable', 'page-log-unreachable']);
});

test('a page template publishes only after its agent hears it', async t => {
  const ws = /** @type {any} */ (workspace(t)), order = [], tiny = join(ws.root, 'templates', 'tiny');
  await mkdir(tiny, { recursive: true });
  await writeFile(join(tiny, 'template.json'), JSON.stringify({ format: 'tendriller-template/v1', name: 'tiny', version: '1.0.0', title: 'Tiny', description: 'Test template.', params: {}, page: { name: 'Tiny', icon: '🧪' } }));
  const step = (name, value) => `import { appendFile } from 'node:fs/promises';\nexport async function ${name}() { await appendFile(${JSON.stringify(join(ws.root, 'order'))}, '${name} '); return ${value}; }\n`;
  for (const [file, name, value] of [['setup', 'initializePage', '{ creator: "agent" }'], ['build', 'buildPage', '"built"'], ['publish', 'publishPage', '{ publicationId: "p".repeat(64), version: 1 }']])
    await writeFile(join(tiny, file + '.mjs'), step(name, value));
  await writeFile(join(tiny, 'agent.mjs'), 'export const openPage = () => ({});\n');
  await writeFile(join(tiny, 'domain.mjs'), 'export const imports = {}; export const topics = {};\n');
  ws.paths.pages = join(ws.paths.secret, 'pages'); ws.config.pages = {};
  ws.createPage = async slug => (ws.config.pages[slug] = { ...page, slug });
  ws.page = async slug => ws.config.pages[slug];
  ws.pageContext = async slug => ({ page: { slug, id: page.id } });
  const steps = async () => (await readFile(join(ws.root, 'order'), 'utf8').catch(() => '')).trim();
  const refuse = Object.assign(Error('deaf'), { code: 'PAGE_LISTENER_UNAVAILABLE' });
  await assert.rejects(createPageFromTemplate(ws, { template: 'tiny', slug: 'kitchen', listen: async () => { throw refuse; } }), refuse);
  assert.equal(await steps(), '', 'nothing was initialized, built or published');
  // The same command again goes on with the same page
  const made = await createPageFromTemplate(ws, { template: 'tiny', slug: 'kitchen',
    listen: async heard => { order.push(['listen', heard.slug, await steps()]); return { state: 'open', next: 'Listen now.' }; },
    confirm: async (_page, listening) => { order.push(['confirm', await steps()]); return { ...listening, confirmed: true }; } });
  assert.deepEqual(order[0], ['listen', 'kitchen', '']);
  assert.match(order[1][1], /publishPage/u);
  assert.deepEqual(made.listening, { state: 'open', next: 'Listen now.', confirmed: true });
  assert.match(made.next, /^Listen now\. Give the person/u);
});

test('a page may decline its agent, once, and every later command knows it', async t => {
  const calls = [], ws = workspace(t);
  const listening = await beginListening(ws, page, { env, flags: { passive: true }, ensure: running(calls) });
  assert.deepEqual([listening.state, listening.reason], ['opted-out', 'passive']);
  assert.deepEqual(JSON.parse(await readFile(join(ws.root, 'pages/kitchen/conversation-delivery.json'), 'utf8')), { mode: 'passive' });
  assert.equal((await beginListening(ws, page, { env, ensure: running(calls) })).state, 'opted-out');
  assert.equal((await listeningStatus(ws, page, { env })).state, 'opted-out');
  assert.equal((await beginListening(workspace(t), page, { env, publishOnly: true, ensure: running(calls) })).reason, 'publish-only');
  assert.deepEqual([calls, ws.checks], [[], []]);
  // It replaces an earlier choice
  const changed = workspace(t), record = join(changed.root, 'pages/kitchen/conversation-delivery.json');
  await mkdir(join(changed.root, 'pages/kitchen'), { recursive: true });
  await writeFile(record, JSON.stringify({ mode: 'listen', route: 'codex' }));
  assert.equal((await beginListening(changed, page, { env, flags: { passive: true }, ensure: running(calls) })).state, 'opted-out');
  assert.deepEqual(JSON.parse(await readFile(record, 'utf8')), { mode: 'passive' });
});

test('with automatic start off nothing is started, and nothing is claimed', async t => {
  for (const options of [{ env: { TENDRIL_NO_AUTO_AGENT: '1' } }, { env, flags: { 'no-auto-agent': true } }]) {
    const calls = [], listening = await beginListening(workspace(t), page, { ...options, ensure: running(calls) });
    assert.equal(listening.state, 'not-started'); assert.match(listening.next, /Start `tendril agent run`/u); assert.deepEqual(calls, []);
  }
  const elsewhere = await beginListening(workspace(t, { reach: { reachable: false, reason: 'ENOTFOUND' } }), page, { env, flags: { 'no-auto-agent': true }, ensure: running([]) });
  assert.deepEqual([elsewhere.state, elsewhere.log], ['not-started', 'unreachable']); assert.match(elsewhere.note, /ENOTFOUND/u);
  const status = await listeningStatus(workspace(t), page, { env });
  assert.equal(status.state, 'not-started'); assert.match(status.note, /people will write to it unheard/u);
});

test('listening is confirmed by the open page, never assumed', async () => {
  const open = { state: 'open', next: 'x' };
  let tries = 0, detached = 0;
  assert.equal((await confirmListening(page, open, { attach: async (_slug, options) => {
    assert.equal(options.autoStart, false);
    if (++tries < 3) throw Object.assign(Error('later'), { code: 'OWNER_UNREACHABLE' });
    return { detach: async () => { detached++; } };
  } })).confirmed, true);
  assert.deepEqual([tries, detached], [3, 1]);
  const late = await confirmListening(page, open, { waitMs: 0, attach: async () => { throw Object.assign(Error('no'), { code: 'OWNER_UNREACHABLE' }); } });
  assert.equal(late.state, 'opening'); assert.equal(late.confirmed, undefined); assert.match(late.note, /OWNER_UNREACHABLE/u);
  assert.equal((await confirmListening(page, open, { browserFirst: true, attach: async () => assert.fail('there is no log yet') })).state, 'awaiting-owner');
  const passive = { state: 'opted-out' };
  assert.equal(await confirmListening(page, passive, { attach: async () => assert.fail('nothing to attach') }), passive);
});

test('each host is told how long its listener lasts, and none is told that it will be woken', () => {
  const hosts = { 'claude-cloud': { CLAUDE_CODE_REMOTE: 'true', CLAUDECODE: '1' }, 'claude-code': { CLAUDECODE: '1' }, codex: { CODEX_THREAD_ID: 't' }, antigravity: { ANTIGRAVITY_CONVERSATION_ID: 'c' }, unknown: {} };
  for (const [name, values] of Object.entries(hosts)) {
    const host = listeningHost(values), steps = listeningSteps(host, { slug: page.slug, id: page.id, service: 'https://service.test' });
    assert.equal(host.host, name); assert.equal(host.holds, name === 'claude-code' ? 'background' : 'turn');
    assert.match(steps.now, name === 'claude-code' ? /background command/u : /--timeout 45/u);
  }
  const cloud = listeningSteps(listeningHost(hosts['claude-cloud']), { slug: page.slug, id: page.id, service: 'https://service.test' });
  assert.match(cloud.wake, /https:\/\/service\.test\/mcp.*wait_for_messages\(\{"page":"abcdefghijkl"\}\)/u);
  assert.match(cloud.wake, /confirm that once on this host before you rely on it/u);
});

const command = (author, text, extra = {}) => ({ factId: `f-${text}`, domain: 'app', authorHex: hex(author), authorTimeMs: 1, final: false, parts: [{ kind: 'command', topic: 'stock', command: 'add', input: { command: 'add', arguments: { text } }, outcome: 'accepted' }], ...extra });

test('only a new write by a person is heard', () => {
  const ignored = new Set([hex('a')]);
  assert.deepEqual(heardEvent(command('b', 'milk'), ignored), { id: 'f-milk', author: 'b'.repeat(16), at: '1970-01-01T00:00:00.001Z', changes: [{ topic: 'stock', command: 'add', input: { text: 'milk' } }] });
  for (const quiet of [command('a', 'x'), command('b', 'x', { refused: true }), command('b', 'x', { revised: true }), command('b', 'x', { withdrawn: true }), command('b', 'x', { parts: [] }),
    command('b', 'x', { parts: [{ kind: 'command', topic: 'stock', outcome: 'rejected' }] })]) assert.equal(heardEvent(quiet, ignored), null);
});

/** A page session over a list of commands, as `history()` answers: final ones by place, no tail. */
function pageSession(log) {
  const waiting = new Set();
  return { identity: { publicKey: hex('a') }, push(...commands) { log.push(...commands); for (const wake of waiting) wake(); },
    history: async ({ final, limit, cursor }) => { const from = Number(cursor ?? 0), commands = final ? log.slice(from, from + limit) : []; return { commands, next: String(from + commands.length), more: final === true && from + commands.length < log.length }; },
    async *changes({ signal }) { await new Promise((resolve, reject) => { waiting.add(resolve); signal.addEventListener('abort', () => reject(signal.reason), { once: true }); }); yield {}; } };
}

test('tendril listen returns what people did since creation, misses nothing between calls, and can repeat a lost batch', async t => {
  const ws = workspace(t, { agents: [{ public_key: base64url(hex('c')) }, { public_key: hex('d') }] }), log = [command('a', 'made by this agent')];
  const session = pageSession(log), texts = result => result.heard.flatMap(event => event.changes.map(change => change.input.text));
  const listen = (flags = {}, signal) => listenToPage(ws, page, flags, { env: { TENDRIL_NO_AUTO_AGENT: '1' }, attach: async () => ({ session, detach: async () => {} }), ...(signal ? { signal } : {}) });
  await beginListening(ws, page, { env, ensure: running([]) });
  session.push(command('b', 'before the first listen'), command('c', 'another agent'), command('d', 'a third agent'));
  assert.deepEqual(texts(await listen()), ['before the first listen']);
  assert.deepEqual(texts(await listen({ 'replay-pending': true })), ['before the first listen']);
  const none = await listen({ timeout: '0' });
  assert.deepEqual([none.heard, none.timedOut], [[], true]);
  const waiting = listen({ timeout: '20' });
  setTimeout(() => session.push(command('b', 'while waiting')), 50);
  assert.deepEqual(texts(await waiting), ['while waiting']);
  const quiet = await listen({ timeout: '1' });
  assert.equal(quiet.timedOut, true); assert.match(quiet.next, /You are not listening any more/u);
  await assert.rejects(listen({ timeout: 'soon' }), { code: 'invalid_arguments' });
  await assert.rejects(listen({}, AbortSignal.abort(Object.assign(Error('stop'), { code: 'invocation_interrupted' }))), { code: 'invocation_interrupted' });
  assert.deepEqual((await sweepLeases(ws)).active.map(lease => lease.sessionId), ['page:kitchen'], 'the waiter lets go of its own lease');
});

test('a page this workspace never listened to is heard from now, not from its whole history', async t => {
  const ws = workspace(t), session = pageSession([command('b', 'last year')]);
  const listen = flags => listenToPage(ws, page, flags, { env: { TENDRIL_NO_AUTO_AGENT: '1' }, attach: async () => ({ session, detach: async () => {} }) });
  assert.deepEqual((await listen({ timeout: '0' })).heard, []);
  session.push(command('b', 'today'));
  assert.deepEqual((await listen({ timeout: '0' })).heard.map(event => event.id), ['f-today']);
  assert.ok(existsSync(join(ws.paths.agent, 'listening', `${page.id}.json`)));
});
