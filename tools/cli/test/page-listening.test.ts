import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { beginListening, confirmListening, heardEvent, listeningStatus, listenToPage, type HeardCommand, type Listening } from '../lib/page-listening.ts';
import { alreadyInitialized, createPageFromTemplate, type AttachPage } from '../lib/page-publish.ts';
import { sweepLeases } from '../lib/session-leases.ts';
import type { AttachedSession } from '../lib/agent.ts';
import type { Workspace } from '../lib/workspace.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';

const page = { slug: 'kitchen', id: 'abcdefghijkl', page_url: `https://abcdefghijkl.pages.test/s/${'k'.repeat(26)}/` };
const hex = (letter: string) => letter.repeat(3904), base64url = (key: string) => Buffer.from(key, 'hex').toString('base64url');

interface WorkspaceOptions {
  reach?: { reachable: boolean; route?: string | null; reason?: string };
  handle?: { ok: true; handle?: string; reason?: null } | { ok: false; handle?: string | null; reason?: string };
  agents?: { public_key: string }[];
}

/** A workspace whose service answers the page log as `reach` says. */
function workspace(t: TestContext, { reach = { reachable: true, route: null }, handle = { ok: true, handle: 'cook' }, agents = [] }: WorkspaceOptions = {}): Workspace & { checks: [string, string][] } {
  const root = tempDir(t, 'page-listening-'), secret = join(root, '.tendriller'), checks: [string, string][] = [];
  return fake({ root, checks, paths: { secret, agent: join(secret, 'agent'), owner: join(secret, 'agent', 'owner') }, config: { service: 'https://service.test', agent: { handle: 'cook' } },
    resolvePageHandle: async () => handle,
    client: async () => ({ page: (id: string) => ({ request: async () => ({ agents }),
      logTransport: ({ pageUrl }: { pageUrl: string }) => ({ check: async () => { checks.push([id, pageUrl]); return reach; } }) }) }) });
}
const running = (calls: unknown[]) => async (_workspace: Workspace, options?: unknown) => { calls.push(options); return { running: true, spawned: true, mode: 'on-demand', pid: 7 }; };
const env: Record<string, string | undefined> = {};

test('a page is heard from its creation: the log is reached, then the agent program is started', async t => {
  const calls: unknown[] = [], ws = workspace(t);
  const listening = await beginListening(ws, page, { env, ensure: running(calls) });
  assert.deepEqual(ws.checks, [[page.id, page.page_url]]);
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...listening, now: undefined, next: undefined, note: undefined }, { state: 'open', since: 'creation', log: 'page-host', host: 'unknown', holds: 'turn', idleWake: 'not-established',
    agent: { mode: 'on-demand', started: true }, now: undefined, next: undefined, note: undefined });
  assert.match(listening.now ?? '', /tendril listen kitchen --stay` now.*Do not end your turn/u);
  // The lease keeps the program alive after the creating command has ended
  assert.deepEqual((await sweepLeases(ws)).active.map(lease => [lease.sessionId, lease.slug]), [['page:kitchen', 'kitchen']]);
  assert.equal((await beginListening(workspace(t, { reach: { reachable: true, route: 'https://pages.test/api/agent/pages/abcdefghijkl/log' } }), page, { env, ensure: running([]) })).log, 'service-route');
});

test('where nobody here could hear the page, creation stops before publishing and says what to do', async t => {
  const calls: unknown[] = [], ws = workspace(t, { reach: { reachable: false, route: null, reason: 'ECONNREFUSED' } });
  await assert.rejects(beginListening(ws, page, { env, ensure: running(calls) }), (error: Error & { code?: string; reason?: string; nextActions?: unknown[] }) => {
    assert.equal(error.code, 'PAGE_LISTENER_UNAVAILABLE'); assert.equal(error.reason, 'page-log-unreachable');
    assert.match(error.message, /^Nothing was published:.*ECONNREFUSED.*reach service\.test and \*\.pages\.test.*--passive/u);
    assert.equal(error.nextActions?.length, 3);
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

type MutableWorkspace = Omit<Workspace, 'paths' | 'config' | 'createPage' | 'page' | 'pageContext'> & {
  paths: { -readonly [K in keyof Workspace['paths']]: Workspace['paths'][K] };
  config: Omit<Workspace['config'], 'pages'> & { pages: Record<string, typeof page | undefined> };
  createPage: (slug: string) => Promise<typeof page>;
  page: (slug: string) => Promise<typeof page | undefined>;
  pageContext: (slug: string) => Promise<{
    page: { slug: string; id: string };
    readPrivate?: (name: string) => Promise<unknown>;
    savePrivate?: (name: string, value: unknown) => Promise<void>;
  }>;
};

test('a page template publishes only after its agent hears it', async t => {
  const ws = workspace(t) as unknown as MutableWorkspace, order: unknown[][] = [], tiny = join(ws.root, 'templates', 'tiny');
  await mkdir(tiny, { recursive: true });
  await writeFile(join(tiny, 'template.json'), JSON.stringify({ format: 'tendriller-template/v1', name: 'tiny', version: '1.0.0', title: 'Tiny', description: 'Test template.', params: {}, page: { name: 'Tiny', icon: '🧪' } }));
  const step = (name: string, value: string) => `import { appendFile } from 'node:fs/promises';\nexport async function ${name}() { await appendFile(${JSON.stringify(join(ws.root, 'order'))}, '${name} '); return ${value}; }\n`;
  for (const [file, name, value] of [['setup', 'initializePage', '{ creator: "agent" }'], ['build', 'buildPage', '"built"'], ['publish', 'publishPage', '{ publicationId: "p".repeat(64), version: 1 }']])
    await writeFile(join(tiny, file + '.mjs'), step(name, value));
  // As the Desktop's setup does: the build starts beside it, and its own session offers to publish
  await writeFile(join(tiny, 'setup.mjs'), step('initializePage', '{ creator: "agent" }')
    .replace('initializePage() {', 'initializePage(_context, _options, publication) { publication.prepare(); await publication.publish({});'));
  await writeFile(join(tiny, 'agent.mjs'), 'export const openPage = () => ({});\n');
  await writeFile(join(tiny, 'domain.mjs'), 'export const imports = {}; export const topics = {};\n');
  ws.paths.pages = join(ws.paths.secret, 'pages'); ws.config.pages = {};
  ws.createPage = async (slug: string) => (ws.config.pages[slug] = { ...page, slug });
  ws.page = async (slug: string) => ws.config.pages[slug];
  ws.pageContext = async (slug: string) => ({ page: { slug, id: page.id } });
  const steps = async () => (await readFile(join(ws.root, 'order'), 'utf8').catch(() => '')).trim();
  const refuse = Object.assign(Error('deaf'), { code: 'PAGE_LISTENER_UNAVAILABLE' });
  await assert.rejects(createPageFromTemplate(ws as unknown as Workspace, { template: 'tiny', slug: 'kitchen', listen: async () => { throw refuse; } }), refuse);
  assert.equal(await steps(), '', 'nothing was initialized, built or published');
  // The same command again goes on with the same page
  const made = await createPageFromTemplate(ws as unknown as Workspace, { template: 'tiny', slug: 'kitchen',
    listen: async heard => { order.push(['listen', heard.slug, await steps()]); return { state: 'open', next: 'Listen now.' }; },
    confirm: async (_page, listening) => { order.push(['confirm', await steps()]); return { ...listening, confirmed: true }; } });
  assert.deepEqual(order[0], ['listen', 'kitchen', '']);
  assert.equal(order[1][1], 'initializePage', 'the listener is confirmed on the page’s log, before it is published');
  assert.match(await steps(), /publishPage$/u);
  assert.deepEqual(made.listening, { state: 'open', next: 'Listen now.', confirmed: true });
  assert.match(String(made.next), /^Listen now\. Give the person/u);
  // An agent program that cannot open the page stops the creation there
  await rm(join(ws.root, 'order'));
  ws.config.pages.larder = undefined;
  await assert.rejects(createPageFromTemplate(ws as unknown as Workspace, { template: 'tiny', slug: 'larder', listen: async () => ({ state: 'open' }), confirm: async () => { throw refuse; } }), refuse);
  assert.equal(await steps(), 'initializePage');
});

test('a session whose page could not be heard goes on with it on the next try, and is resumed once it is up', async t => {
  const ws = workspace(t) as unknown as MutableWorkspace, tiny = join(ws.root, 'templates', 'tiny'), records = new Map<string, unknown>();
  await mkdir(tiny, { recursive: true });
  await writeFile(join(tiny, 'template.json'), JSON.stringify({ format: 'tendriller-template/v1', name: 'tiny', version: '1.0.0', title: 'Tiny', description: 'Test template.', params: {}, page: { name: 'Tiny', icon: '🧪' } }));
  for (const [file, name, value] of [['setup', 'initializePage', '{ creator: "agent" }'], ['build', 'buildPage', '"built"'], ['publish', 'publishPage', '{ publicationId: "p".repeat(64), version: 1 }']])
    await writeFile(join(tiny, file + '.mjs'), `export async function ${name}() { return ${value}; }\n`);
  await writeFile(join(tiny, 'agent.mjs'), 'export const openPage = () => ({});\n');
  await writeFile(join(tiny, 'domain.mjs'), 'export const imports = {}; export const topics = {};\n');
  ws.paths.pages = join(ws.paths.secret, 'pages'); ws.config.pages = {};
  ws.createPage = async (slug: string) => (ws.config.pages[slug] = { ...page, slug });
  ws.page = async (slug: string) => ws.config.pages[slug];
  ws.pageContext = async (slug: string) => ({ page: { slug, id: page.id }, readPrivate: async (name: string) => records.get(name) ?? null, savePrivate: async (name: string, value: unknown) => { records.set(name, value); } });
  const refuse = Object.assign(Error('deaf'), { code: 'PAGE_LISTENER_UNAVAILABLE' });
  const start = (listen: () => Promise<Listening>) => createPageFromTemplate(ws as unknown as Workspace, { template: 'tiny', session: { id: 's-1', title: 'Fix the oven' }, listen, confirm: async (_page, listening) => ({ ...listening, confirmed: true }) });
  await assert.rejects(start(async () => { throw refuse; }), refuse);
  await assert.rejects(start(async () => { throw refuse; }), refuse);
  const made = await start(async () => ({ state: 'open' }));
  assert.equal(made.resumed, undefined); assert.equal((made.listening as Listening).confirmed, true); assert.equal(made.version, 1);
  assert.equal((await start(async () => assert.fail('the page is up'))).resumed, true);
});

test('a page may decline its agent, once, and every later command knows it', async t => {
  const calls: unknown[] = [], ws = workspace(t);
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
    const calls: unknown[] = [], listening = await beginListening(workspace(t), page, { ...options, ensure: running(calls) });
    assert.equal(listening.state, 'not-started'); assert.match(listening.next ?? '', /Start `tendril agent run`/u); assert.deepEqual(calls, []);
  }
  const elsewhere = await beginListening(workspace(t, { reach: { reachable: false, reason: 'ENOTFOUND' } }), page, { env, flags: { 'no-auto-agent': true }, ensure: running([]) });
  assert.deepEqual([elsewhere.state, elsewhere.log], ['not-started', 'unreachable']); assert.match(elsewhere.note ?? '', /ENOTFOUND/u);
  const status = await listeningStatus(workspace(t), page, { env });
  assert.equal(status.state, 'not-started'); assert.match(status.note ?? '', /people will write to it unheard/u);
});

test('listening is confirmed by the open page, never assumed', async () => {
  const open: Listening = { state: 'open', next: 'x' };
  let tries = 0, detached = 0;
  assert.equal((await confirmListening(page, open, { attach: async (_slug, options) => {
    assert.equal(options?.autoStart, false);
    if (++tries < 3) throw Object.assign(Error('later'), { code: 'OWNER_UNREACHABLE' });
    return { detach: async () => { detached++; } };
  } })).confirmed, true);
  assert.deepEqual([tries, detached], [3, 1]);
  await assert.rejects(confirmListening(page, open, { waitMs: 0, attach: async () => { throw Object.assign(Error('no'), { code: 'OWNER_UNREACHABLE' }); } }),
    { code: 'PAGE_LISTENER_UNAVAILABLE', reason: 'page-not-opened', message: /^Nothing was published:.*OWNER_UNREACHABLE.*run the same command again/u });
  // People can open the page already: the error says so
  await assert.rejects(confirmListening(page, open, { shown: true, waitMs: 0, attach: async () => { throw Object.assign(Error('no'), { code: 'OWNER_UNREACHABLE' }); } }),
    { code: 'PAGE_LISTENER_UNAVAILABLE', reason: 'page-not-opened', published: true, message: /^pages\/kitchen is published, but this agent does not hear it yet\. What people write there is kept\..*run the same command again/u });
  const owner = await confirmListening(page, { ...open, now: 'x' }, { browserFirst: true, attach: async () => assert.fail('there is no log yet') });
  assert.equal(owner.state, 'awaiting-owner');
  assert.deepEqual([owner.now, owner.next], [undefined, undefined], 'nothing says to listen before there is a log');
  const passive: Listening = { state: 'opted-out' };
  assert.equal(await confirmListening(page, passive, { attach: async () => assert.fail('nothing to attach') }), passive);
});

const command = (author: string, text: string, extra: Partial<HeardCommand> = {}): HeardCommand => ({ factId: `f-${text}`, domain: 'app', authorHex: hex(author), authorTimeMs: 1, final: false, parts: [{ kind: 'command', topic: 'stock', command: 'add', input: { command: 'add', arguments: { text } }, outcome: 'accepted' }], ...extra });

test('only a new write by a person is heard', () => {
  const ignored = new Set([hex('a')]);
  assert.deepEqual(heardEvent(command('b', 'milk'), ignored), { id: 'f-milk', author: 'b'.repeat(16), at: '1970-01-01T00:00:00.001Z', changes: [{ topic: 'stock', command: 'add', input: { text: 'milk' } }] });
  for (const quiet of [command('a', 'x'), command('b', 'x', { refused: true }), command('b', 'x', { revised: true }), command('b', 'x', { withdrawn: true }), command('b', 'x', { parts: [] }),
    command('b', 'x', { parts: [{ kind: 'command', topic: 'stock', outcome: 'rejected' }] })]) assert.equal(heardEvent(quiet, ignored), null);
});

test('a write that is accepted only after an earlier one arrives is heard then, once', () => {
  const rejected = new Set<string>(), refused = command('b', 'x', { parts: [{ kind: 'command', topic: 'stock', outcome: 'rejected' }] });
  assert.equal(heardEvent(refused, new Set(), rejected), null);
  assert.equal(heardEvent(command('b', 'x', { revised: true }), new Set(), rejected)?.id, 'f-x');
  assert.equal(heardEvent(command('b', 'x', { revised: true, final: true }), new Set(), rejected), null);
});

/** A page session over a list of commands, as `history()` answers: final ones by place, no tail. */
function pageSession(log: HeardCommand[]): AttachedSession & { push(...commands: HeardCommand[]): void } {
  const waiting = new Set<(value?: unknown) => void>();
  return fake({ identity: { publicKey: hex('a') }, push(...commands: HeardCommand[]) { log.push(...commands); for (const wake of waiting) wake(); },
    history: async ({ final, limit = 100, cursor }: { final?: boolean; limit?: number; cursor?: string } = {}) => {
      const from = Number(cursor ?? 0);
      const commands = (final ? log.slice(from, from + limit) : []) as unknown as NonNullable<Awaited<ReturnType<NonNullable<AttachedSession['history']>>>['commands']>;
      return { commands, next: String(from + commands.length), more: final === true && from + commands.length < log.length };
    },
    async *changes({ signal }: { signal?: AbortSignal } = {}) { await new Promise((resolve, reject) => { waiting.add(resolve); signal?.addEventListener('abort', () => reject(signal.reason), { once: true }); }); yield {}; } });
}

interface ListenResult {
  heard: { id: string; changes: { input: { text: string } }[] }[];
  earlier?: { id: string }[];
  timedOut?: boolean;
  next?: string;
}

test('tendril listen returns what people did since creation, misses nothing between calls, and can repeat a lost batch', async t => {
  const ws = workspace(t, { agents: [{ public_key: base64url(hex('c')) }, { public_key: hex('d') }] }), log = [command('a', 'made by this agent')];
  const session = pageSession(log), texts = (result: ListenResult) => result.heard.flatMap(event => event.changes.map(change => change.input.text));
  const listen = (flags: Record<string, string | boolean> = {}, signal?: AbortSignal) => listenToPage(ws, page, flags, { env: { TENDRIL_NO_AUTO_AGENT: '1' }, attach: async (_slug, options) => { assert.equal(options?.autoStart, false, 'automatic start stays off'); return { session, detach: async () => {} }; }, ...(signal ? { signal } : {}) }) as Promise<ListenResult>;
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
  assert.equal(quiet.timedOut, true); assert.match(quiet.next ?? '', /You are not listening any more/u);
  await assert.rejects(listen({ timeout: 'soon' }), { code: 'invalid_arguments' });
  await assert.rejects(listen({}, AbortSignal.abort(Object.assign(Error('stop'), { code: 'invocation_interrupted' }))), { code: 'invocation_interrupted' });
  assert.deepEqual((await sweepLeases(ws)).active.map(lease => lease.sessionId), ['page:kitchen'], 'the waiter lets go of its own lease');
});

test('a page this workspace never listened to is heard from now, not from its whole history', async t => {
  const ws = workspace(t), session = pageSession([command('b', 'last year')]);
  const listen = (flags: Record<string, string | boolean>) => listenToPage(ws, page, flags, { env: { TENDRIL_NO_AUTO_AGENT: '1' }, attach: async () => ({ session, detach: async () => {} }) }) as Promise<ListenResult>;
  const first = await listen({ timeout: '0' });
  assert.deepEqual(first.heard, []);
  assert.deepEqual(first.earlier?.map(event => event.id), ['f-last year']); assert.match(first.next ?? '', /had not listened to this page before/u);
  session.push(command('b', 'today'));
  assert.deepEqual((await listen({ timeout: '0' })).heard.map(event => event.id), ['f-today']);
  assert.ok(existsSync(join(ws.paths.agent, 'listening', `${page.id}.json`)));
});

test('a lost first result, with what came before it, can be returned again', async t => {
  const ws = workspace(t), session = pageSession([command('b', 'last year')]);
  const listen = (flags: Record<string, string | boolean>) => listenToPage(ws, page, flags, { env: { TENDRIL_NO_AUTO_AGENT: '1' }, attach: async () => ({ session, detach: async () => {} }) }) as Promise<ListenResult>;
  await listen({ timeout: '0' });
  for (const timeout of ['0', '30']) assert.deepEqual((await listen({ timeout, 'replay-pending': true })).earlier?.map(event => event.id), ['f-last year']);
  session.push(command('b', 'today'));
  assert.equal((await listen({ timeout: '0' })).earlier, undefined);
  assert.equal((await listen({ timeout: '0', 'replay-pending': true })).earlier, undefined, 'only the last result is returned again');
});

test('a first listen that hears something at once still shows what came before it', async t => {
  const ws = workspace(t), session = pageSession([command('b', 'last year')]);
  // Somebody writes between the read of the history and the first read after it
  const announce = async () => { session.push(command('b', 'just now')); return { close: async () => {} }; };
  const first = (await listenToPage(ws, page, { timeout: '20' }, { env: { TENDRIL_NO_AUTO_AGENT: '1' }, attach: async () => ({ session, detach: async () => {} }), announce })) as ListenResult;
  assert.deepEqual([first.heard, first.earlier ?? []].map(events => events.map(event => event.id)), [['f-just now'], ['f-last year']]);
});

test('more unsettled writes than one cursor holds are returned, not read over and over', async t => {
  const ws = workspace(t), log = Array.from({ length: 2_100 }, (_, i) => command('b', `w${i}`));
  let reads = 0;
  // Nothing settles: the final history stays empty and every write is in the tail
  const session: AttachedSession = fake({ identity: { publicKey: hex('a') }, history: async ({ final, limit, cursor }: { final?: boolean; limit: number; cursor?: string }) => {
    reads++;
    const from = Number(cursor ?? 0), commands = final ? [] : log.slice(from, from + limit);
    return { commands, next: String(from + commands.length), more: !final && from + commands.length < log.length };
  }, async *changes() { yield {}; } } as unknown as Parameters<typeof fake<AttachedSession>>[0]);
  await beginListening(ws, page, { env, ensure: running([]) });
  const result = await listenToPage(ws, page, { timeout: '30' }, { env: { TENDRIL_NO_AUTO_AGENT: '1' }, attach: async () => ({ session, detach: async () => {} }) });
  assert.equal(result.heard.length, 2_048);
  assert.ok(reads < 200, `${reads} reads`);
});

test('a refused write that is not settled yet is remembered past any number of settled ones', async t => {
  const ws = workspace(t), refusal = [{ kind: 'command', topic: 'stock', outcome: 'rejected' as const }];
  const settled: HeardCommand[] = [], tail = [command('b', 'waits for an earlier one', { parts: refusal })];
  let changed = () => {};
  const session: AttachedSession = fake({ identity: { publicKey: hex('a') }, history: async ({ final, limit = 100, cursor }: { final?: boolean; limit?: number; cursor?: string } = {}) => {
    const from = Number(cursor ?? 0), all = final ? settled : [...settled, ...tail];
    const commands = all.slice(from, from + limit) as unknown as NonNullable<Awaited<ReturnType<NonNullable<AttachedSession['history']>>>['commands']>;
    return { commands, next: String(from + commands.length), more: from + commands.length < all.length };
  }, async *changes({ signal }: { signal?: AbortSignal } = {}) { await new Promise((resolve, reject) => { changed = () => resolve(undefined); signal?.addEventListener('abort', () => reject(signal.reason), { once: true }); }); yield {}; } });
  const listen = () => listenToPage(ws, page, { timeout: '30' }, { env: { TENDRIL_NO_AUTO_AGENT: '1' }, attach: async () => ({ session, detach: async () => {} }) });
  const texts = (result: { heard: { id: string }[] }) => result.heard.map(event => event.id);
  await beginListening(ws, page, { env, ensure: running([]) });
  const first = listen();
  await new Promise(resolve => setTimeout(resolve, 100));
  settled.push(...Array.from({ length: 2_100 }, (_, i) => command('b', `r${i}`, { parts: refusal })), command('b', 'milk')); changed();
  assert.deepEqual(texts(await first), ['f-milk']);
  tail[0] = command('b', 'waits for an earlier one');
  assert.deepEqual(texts(await listen()), ['f-waits for an earlier one']);
  const saved = JSON.parse(await readFile(join(ws.paths.agent, 'listening', `${page.id}.json`), 'utf8'));
  assert.deepEqual([saved.rejected, saved.ackedRejected], [[], ['f-waits for an earlier one']], 'settled refusals are not kept');
});

test('repeating a creation the agent program already holds needs the settings the page has', async t => {
  const ws = workspace(t) as unknown as MutableWorkspace, inUse = Object.assign(Error('in use'), { code: 'BYTES_STORE_IN_USE' });
  ws.pageContext = async () => ({ page: { slug: 'kitchen', id: page.id }, readPrivate: async () => ({ creator: 'agent' }) });
  const state = { access: 'read', ownerGrant: 'admin', paranoid: false };
  const attach: AttachPage = fake(async () => ({ session: { extensions: { call: async (name: string) => { assert.equal(name, 'admission.state'); return state; } } }, detach: async () => {} }));
  const again = (genesis: Record<string, unknown>, options: Record<string, unknown> = {}) => alreadyInitialized(ws as unknown as Workspace, 'kitchen', genesis, inUse, { attach, waitMs: 0, ...options });
  for (const same of [{}, { access: 'read' }, { access: 'read', paranoid: false, ownerGrant: 'admin' }]) assert.equal((await again(same)).resumed, true);
  await assert.rejects(again({ access: 'read', paranoid: true }), { code: 'page_already_initialized', message: /paranoid is false/u });
  await assert.rejects(again({ access: 'write' }), { code: 'page_already_initialized', message: /access is read/u });
  // Nobody here can say what the page has: the lock is the answer
  await assert.rejects(again({ paranoid: true }, { attach: async () => { throw Error('no agent program'); } }), inUse);
  await assert.rejects(alreadyInitialized(ws as unknown as Workspace, 'kitchen', {}, Error('other')), /other/u);
});

test('with automatic start off, a running agent program is used and none is ever started', async t => {
  const ws = workspace(t), socket = createServer(connection => connection.destroy());
  await new Promise(resolve => socket.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => socket.close());
  await mkdir(ws.paths.owner, { recursive: true });
  await writeFile(join(ws.paths.owner, 'endpoint.json'), JSON.stringify({ transport: 'loopback-tcp', port: (socket.address() as AddressInfo).port }), { mode: 0o600 });
  const begin = () => beginListening(ws, page, { flags: { 'no-auto-agent': true }, env, ensure: async () => assert.fail('this could start another one') });
  const record = await begin();
  assert.deepEqual([record.state, record.agent], ['open', { mode: 'standing', started: false }]);
  await new Promise(resolve => socket.close(() => resolve(undefined)));
  assert.equal((await begin()).state, 'not-started');
});
