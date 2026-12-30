import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import type { Page } from '@playwright/test';
import { build } from '../../lib/esbuild.ts';
import { waitFor } from '../../harness/wait-for.ts';
import type { Fake } from '../helpers/fake.ts';

/** The page runtime's stand-in: any member left out, each one given typed as the runtime's. */
type FakeRuntime = Fake<NonNullable<Window['tendril']>>;

interface SessionTemplateWindow extends Window {
  tendrilReady?: boolean;
  fixtureStatus?: Record<string, unknown>;
  fixtureRaw?: Record<string, unknown>;
  fixtureHang?: boolean;
  fixture: {
    calls: Array<{ name: string; input: Record<string, unknown>; options: { operationId: string } }>;
    raw: { points: Array<unknown[]> };
    changed: () => void;
    setStatus: (next: Record<string, unknown>) => void;
    agentSays: (text: string) => void;
  };
}

// The actual session companion template (docs/tutorial/templates/session) in Chromium: its
// components, phone tabs, deep links and Back, decisions, task ticks, quick actions and the
// text chat. Deterministic session boundary: the browser owner is a fixture whose
// `readView().query('session', { query: 'sessionView', arguments: null })` returns the
// pinned program's projection using its maintained pure shaper, and records commands.
// The reducer itself is covered by scripts/test/session-companion.test.mjs on a real session.
// Run: node --test scripts/test/browser/session-template.test.ts
const root = fileURLToPath(new URL('../../../', import.meta.url));
const session = root + 'node_modules/@chronolog/peer-session/index.mjs';

async function bundles() {
  const page = await build({
    entryPoints: [root + 'docs/tutorial/templates/session/page.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    plugins: [{
      name: 'session-fixture',
      setup(builder) {
        builder.onResolve({ filter: /^@tendriller\/core\/(log-forks|browser-forks|home-link|home-signin)$/ }, args => ({ path: root + 'dist/sdk/session/' + args.path.split('/').at(-1) + '.mjs' }));
        builder.onResolve({ filter: /^@tendriller\/core\/key-envelope$/ }, () => ({ path: root + 'dist/sdk/key-envelope.mjs' }));
        builder.onResolve({ filter: /^@tendriller\/kit(\/.*)?$/ }, args => {
          const sub = args.path.slice('@tendriller/kit'.length);
          const mapped = !sub ? 'index.ts' : sub === '/starter-bar' ? 'ui/public-starter-bar.ts' : `${sub.slice(1)}.ts`;
          return { path: root + 'docs/tutorial/shared/' + mapped };
        });
        builder.onResolve({ filter: /^@tendriller\/core\/browser-owner$/ }, args => ({ path: args.path, namespace: 'fixture' }));
        builder.onResolve({ filter: /^@chronolog\/peer-session(\/browser)?$/ }, args => ({ path: args.path, namespace: 'fixture-session' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture-session' }, () => ({
          resolveDir: root,
          contents: `export * from ${JSON.stringify(session)}; export const createApplicationBackend = () => ({});
         export { persistentStorageState, openPictures, profilePictures } from ${JSON.stringify(root + 'node_modules/@chronolog/peer-session/browser.mjs')};`,
        }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          resolveDir: root,
          contents: `
        import { definition } from ${JSON.stringify(root + 'docs/tutorial/templates/session/domain.ts')};
        import { shapeSessionView } from ${JSON.stringify(root + 'docs/tutorial/shared/helpers/programs/session-views.ts')};
        export const publishedPictures = () => new Promise(() => {});
        export async function openBrowserOwner() {
          const me = 'b'.repeat(64), agent = 'a'.repeat(64), applicationId = 'c'.repeat(64), now = Date.now();
          const raw = window.fixtureRaw ?? {
            meta: [['session', JSON.stringify({ title: 'Fix login', goal: 'Users can sign in', state: 'active' }), agent, now - 60000],
                   ['status', JSON.stringify({ text: 'Running the auth tests', phase: 'working', detail: 'Suite 3 of 4', progress: 0.5 }), agent, now - 30000]],
            todos: [['t1', 'Reproduce', 'done', 1, null, 0, now - 50000, now - 40000, null, now - 40000],
                    ['t2', 'Fix the cookie', 'active', 3, null, 1, now - 50000, null, null, now - 30000],
                    ['t3', 'Add a regression test', 'pending', 2, null, 2, now - 50000, null, null, now - 50000]],
            points: [['p1', 'The cookie is dropped on the 302', 'finding', now - 45000, agent]],
            events: [['e1', now - 20000, 'test', '41 passed, 1 failed', 'FAIL redirect.test.ts', null, agent], ['e2', now - 35000, 'milestone', 'Reproduced', null, 'https://example.test/log', agent]],
            charts: [['machine.cpu', 'cpu', 'line', '%', now - 1000], ['tests', 'Tests', 'bar', '', now - 1000]],
            series: [['machine.cpu', 'cpu', now - 3000, 40], ['machine.cpu', 'cpu', now - 1000, 62], ['tests', 'passed', 1, 38], ['tests', 'passed', 2, 41]],
            artifacts: [['a1', 'PR #12', 'pr', 'https://example.test/pr/12', null, now - 10000], ['a2', 'Bad link', 'link', 'javascript:alert(1)', null, now - 9000]],
            decisions: [['d1', 'approval', 'Run the migration?', 'Adds one column', JSON.stringify(['approve', 'deny']), agent, now - 5000, null, null, null, null],
                        ['q1', 'question', 'Keep the old endpoint?', null, JSON.stringify(['yes', 'no']), agent, now - 4000, null, null, null, null]],
          };
          const messages = [];
          const calls = [], changeListeners = new Set(), statusListeners = new Set();
          let version = 0;
          // \`window.fixtureStatus\` replaces the status (a first visit still catching up); \`fixture.setStatus\` changes it.
          let status = window.fixtureStatus ?? { canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 1, extensions: { history: 'current' } };
          const revision = () => ({ digest: 'revision-' + version, evidence: 'e'.repeat(32) });
          const changed = () => { version++; for (const fn of [...changeListeners]) fn({ kind: 'materialized', revision: revision(), changedTopics: [] }); };
          // Asks for people live in the conversation: each \`raw.decisions\` row is an agent's ask with its decision, if any.
          const asks = () => (raw.decisions ?? []).map(([id, kind, title, detail, options, author, atMs, decision, note, decidedBy, decidedAt]) => ({
            author, operationId: 'ask-' + id, atMs, room: 'main', text: detail ? title + '\\n' + detail : title,
            ask: { id, kind, title, options: JSON.parse(options) },
            decision: decision == null ? null : { decision, note, author: decidedBy, atMs: decidedAt } }));
          const feed = () => ({ messages: messages.map(m => ({ ...m })), activity: [], rooms: [], receipts: {}, asks: asks(), controls: [] });
          const owner = { applicationId, definition, identity: { publicKey: me }, signal: new AbortController().signal,
            extensions: { async call(name) { if (name !== 'admission.state') throw Error('unsupported ' + name);
              return { phase: 'admitted', publicKey: me, mode: 'attested', administrator: true, canAdmit: true, members: [{ publicKey: me, self: true, reader: true, writer: true, administrator: true, label: 'Browser device' }], keyrings: [], pending: [], invites: [], notices: [] }; },
              subscribe() { return () => {}; } },
            signals: { async send() {}, subscribe({ signal }) { return { async *[Symbol.asyncIterator]() { await new Promise(resolve => signal?.addEventListener('abort', resolve)); } }; } },
            // The page's one presence (session/presence.mjs \`pagePresence\`): nobody else here
            presence: { available: true, self: me, ttlMs: null, entries: () => [], online: () => [], get: () => undefined, section: () => null,
              fits: () => true, onChange: () => () => {}, async set() {} },
            get status() { return { ...status }; },
            onStatus(fn) { statusListeners.add(fn); fn({ ...status }); return () => statusListeners.delete(fn); },
            onChange(fn) { changeListeners.add(fn); return () => changeListeners.delete(fn); },
            async *changes({ signal } = {}) { while (!signal?.aborted) { await new Promise(resolve => { const off = owner.onChange(() => { off(); resolve(); }); signal?.addEventListener('abort', resolve); }); if (!signal?.aborted) yield { revision: revision() }; } },
            async diagnostics() { return []; },
            // \`window.fixtureHang\`: the Worker never answers a read (a reload whose session is still opening).
            async readView() {
              if (window.fixtureHang) await new Promise(() => {});
              const capturedRevision = revision(), value = shapeSessionView(structuredClone(raw));
              const capturedFeed = feed();
              const query = (topic, input) => {
                if (topic !== 'session' || input.arguments !== null || Object.keys(input).length !== 2) throw Error('unsupported session query');
                if (input.query === 'agentFeed') return structuredClone(capturedFeed);
                if (input.query !== 'sessionView') throw Error('unsupported session query');
                return structuredClone(value);
              };
              return { applicationId, revision: capturedRevision, release() {},
                topicSource: () => ({ domain: '/', root: capturedRevision.digest, throughMs: Date.now(), program: 'fixture', stateRoot: null, lastOpId: null }),
                query,
                queryMany: requests => Promise.resolve(requests.map(({ topic, input }) => ({ ok: true, value: query(topic, input) }))) };
            },
            async query(name) { if (name === 'agentFeed') return { value: feed() }; throw Error('unknown query ' + name); },
            async command(name, input, options) {
              calls.push({ name, input, options });
              if (name === 'agentDecide') { const row = raw.decisions.find(item => 'ask-' + item[0] === input.messageOperationId); row[7] = input.decision; row[8] = input.note ?? null; row[9] = me; row[10] = Date.now(); }
              if (name === 'upsertTodo') { const row = raw.todos.find(item => item[0] === input.id); row[2] = input.state; }
              if (name === 'agentMessage' || name === 'sessionControl' || name === 'agentDecide') messages.push({ author: me, operationId: options.operationId, atMs: Date.now(), channel: 'chat', to: [], text: input.text ?? name, expectReply: true, replyToUser: false, hopCount: 0 });
              changed();
              return { id: 'op', operationId: options.operationId, stored: true, inspect: () => ({ stored: true }), materialized: async () => ({ outcome: 'accepted' }) };
            },
          };
          window.fixture = { calls, raw, changed, setStatus(next) { status = next; for (const fn of [...statusListeners]) fn({ ...status }); }, agentSays(text) { messages.push({ author: agent, operationId: 'agent-' + messages.length, atMs: Date.now(), channel: 'chat', to: [], text, inReplyTo: { author: me, operationId: messages.at(-1).operationId } }); changed(); } };
          return { session: owner, detach: async () => {}, suspend: async () => {}, resume: async () => {} };
        }
      `,
        }));
      },
    }],
  });
  return {
    page: page.outputFiles[0].text,
    html: (await readFile(root + 'docs/tutorial/templates/session/index.html', 'utf8')).replaceAll('{{title}}', 'Fix login').replaceAll('{{goal}}', 'Users can sign in'),
  };
}

const built = await bundles();
const server = createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://fixture').pathname;
  res.setHeader('Content-Type', path === '/page.mjs' ? 'text/javascript' : path === '/configuration.json' ? 'application/json' : 'text/html');
  res.end(
    path === '/page.mjs'
      ? built.page
      : path === '/configuration.json'
        ? JSON.stringify({
            applicationId: 'c'.repeat(64),
            page_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
            params: { title: 'Fix login', goal: 'Users can sign in', layout: ['now', 'controls', 'decisions', 'todos', 'burndown', 'points', 'timeline', 'metrics', 'charts', 'artifacts', 'chat'], chat: true },
          })
        : built.html,
  );
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
test.after(async () => {
  await browser.close();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

async function open(
  t: TestContext,
  {
    viewport = { width: 390, height: 844 },
    hash = '',
    init = null,
    initArg,
  }: {
    viewport?: { width: number; height: number };
    hash?: string;
    init?: ((arg: Record<string, unknown>) => unknown) | null;
    initArg?: Record<string, unknown>;
  } = {},
) {
  const context = await browser.newContext({ viewport });
  t.after(() => context.close());
  const page = await context.newPage();
  const errors: string[] = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  if (init && initArg !== undefined) await page.addInitScript(init, initArg);
  await page.addInitScript(() => {
    const win = window as unknown as SessionTemplateWindow;
    const runtime: FakeRuntime = {
      application: { install() {} },
      signals: { install() {} },
      transport: { install() {} },
      on: () => () => {},
      ready() { win.tendrilReady = true; },
      // No voice module here: the page falls back to its text chat over the same request pipe.
      loadVoice: async () => { throw Error('voice not available in this fixture'); },
    };
    window.tendril = runtime as NonNullable<Window['tendril']>;
  });
  await page.goto(url + hash);
  await page.waitForFunction(() => (window as unknown as SessionTemplateWindow).tendrilReady && document.querySelector('.sc-now-text')?.textContent === 'Running the auth tests');
  return { page, errors };
}

// A tab's panels render in the hashchange that shows them (ef0858b8: only panels on screen render),
// the same task that switches body[data-view], so nothing paints between the two. click() returns
// before that task runs: wait for the view, then read what it shows.
async function showTab(page: Page, name: string) {
  const link = page.getByRole('link', { name });
  const view = await link.getAttribute('data-view');
  await link.click();
  await page.waitForFunction(v => document.body.dataset.view === v, view);
}

test('the session page renders every component from one snapshot, with safe links and no horizontal scroll at 390 px', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  assert.equal(await page.title(), 'Fix login');
  assert.equal(await page.locator('.sc-phase').textContent(), 'Working');
  assert.equal(await page.locator('[role=progressbar]').getAttribute('aria-valuenow'), '50');
  assert.equal(await page.locator('#needs-count').textContent(), '2');
  await showTab(page, 'Tasks');
  assert.match((await page.locator('#todos .sc-card-meta').textContent()) ?? '', /1 of 3 done/);
  assert.equal(await page.locator('#burndown svg[role=img]').count(), 1);
  assert.match((await page.locator('#burndown svg').getAttribute('aria-label')) ?? '', /Burn-down: 5 of 6 planned units remain/);
  await showTab(page, 'Activity');
  assert.match((await page.locator('#metrics').textContent()) ?? '', /cpu62%/);
  assert.equal(await page.locator('#charts h3').textContent(), 'Tests');
  assert.equal(await page.locator('#timeline a').getAttribute('href'), 'https://example.test/log');
  await showTab(page, 'Now');
  assert.equal(await page.locator('#artifacts a').count(), 1, 'a javascript: link renders as text, never an anchor');
  assert.equal(await page.locator('#artifacts strong').textContent(), 'Bad link');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(errors, []);
});

test('phone tabs are hash views: Back returns to the previous view and item deep links open their tab', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'now');
  assert.equal(await page.locator('#todos').isVisible(), false);
  await showTab(page, 'Tasks');
  await page.locator('#todos').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#now').isVisible(), false);
  assert.equal(await page.getByRole('link', { name: 'Tasks' }).getAttribute('aria-current'), 'page');
  await showTab(page, 'Chat');
  await page.locator('#chat').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#todos').isVisible(), false);
  await page.goBack();
  await page.waitForFunction(() => document.body.dataset.view === 'tasks');
  await page.goto(url + '#todo-t3');
  await page.waitForFunction(() => document.body.dataset.view === 'tasks' && Boolean(document.querySelector('#todo-t3')));
  await page.goto(url + '#decision-q1');
  await page.waitForFunction(() => document.body.dataset.view === 'now');
  assert.deepEqual(errors, []);
});

test('people decide, tick tasks, steer and chat; each is one recorded command with a fresh operation id', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t, { viewport: { width: 1280, height: 900 } });
  const approval = page.locator('#decision-d1');
  await approval.getByText('Add a note for the agent').click();
  await approval.locator('textarea').fill('staging first');
  await approval.getByRole('button', { name: 'Approve' }).click();
  await page.waitForFunction(() => /Approved — staging first/.test(document.querySelector('#decision-d1')?.textContent ?? ''));
  // A question keeps its typed draft while other data updates arrive.
  await page.locator('#decision-q1 textarea').fill('Keep it for one week');
  await page.evaluate(() => {
    const win = window as unknown as SessionTemplateWindow;
    win.fixture.raw.points.push(['p2', 'New point', 'risk', Date.now(), 'a'.repeat(64)]);
    win.fixture.changed();
  });
  await page.waitForFunction(() => document.querySelectorAll('.sc-point').length === 2);
  assert.equal(await page.locator('#decision-q1 textarea').inputValue(), 'Keep it for one week');
  await page.locator('#decision-q1').getByRole('button', { name: 'Send answer' }).click();
  await page.locator('#todo-box-t3').check();
  await page.getByRole('button', { name: 'Pause' }).click();
  await page.getByRole('button', { name: 'What are you doing?' }).click();
  await page.locator('#fallback-text').fill('Use port 8080');
  await page.locator('#fallback-text').press('Enter');
  await page.waitForFunction(() => (window as unknown as SessionTemplateWindow).fixture.calls.length === 6);
  const calls = await page.evaluate(() => (window as unknown as SessionTemplateWindow).fixture.calls);
  assert.deepEqual(calls.map(call => call.name), ['agentDecide', 'agentDecide', 'upsertTodo', 'sessionControl', 'sessionControl', 'agentMessage']);
  assert.deepEqual(calls[0].input, { messageAuthor: 'a'.repeat(64), messageOperationId: 'ask-d1', decision: 'approve', note: 'staging first' });
  assert.deepEqual(calls[1].input, { messageAuthor: 'a'.repeat(64), messageOperationId: 'ask-q1', decision: 'Keep it for one week' });
  assert.deepEqual(calls[2].input, { id: 't3', state: 'done' });
  assert.deepEqual(calls.slice(3, 5).map(call => call.input.action), ['pause', 'status']);
  assert.deepEqual(calls[5].input, { channel: 'chat', to: [], text: 'Use port 8080' });
  assert.equal(new Set(calls.map(call => call.options.operationId)).size, 6);
  // The agent's reply appears in the chat; the delivery state of the person's message follows it.
  await page.evaluate(() => (window as unknown as SessionTemplateWindow).fixture.agentSays('Using port 8080 now.'));
  await page.waitForFunction(() => /Using port 8080 now\./.test(document.querySelector('.fallback-chat')?.textContent ?? ''));
  assert.match((await page.locator('.fallback-chat li[data-role=user]').last().textContent()) ?? '', /Use port 8080Answered/);
  assert.deepEqual(errors, []);
});

test('keyboard: every control is reachable and charts expose a readout', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t, { viewport: { width: 1280, height: 900 } });
  await page.locator('#charts svg').focus();
  await page.keyboard.press('ArrowLeft');
  assert.match((await page.locator('#charts .viz-readout').textContent()) ?? '', /passed 38/);
  const reached = new Set<string | undefined>();
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press('Tab');
    reached.add(await page.evaluate(() => document.activeElement?.textContent?.trim() || document.activeElement?.id));
  }
  for (const name of ['What are you doing?', 'Pause', 'Stop', 'Approve', 'Deny']) {
    assert.ok(reached.has(name), `${name} is reachable by keyboard`);
  }
  assert.deepEqual(errors, []);
});

const CATCHING_UP = { canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 0, extensions: { history: 'catching-up', snapshot: 'provisional' } };

test('first visit: the first result renders while the device still catches up, marked Syncing…, with no empty claims', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t, {
    init: status => {
      const win = window as unknown as SessionTemplateWindow;
      win.fixtureStatus = status;
      const now = Date.now();
      // The provisional presentation so far: the session's status, no tasks or points yet.
      win.fixtureRaw = {
        meta: [['status', JSON.stringify({ text: 'Running the auth tests', phase: 'working' }), 'a'.repeat(64), now]],
        todos: [],
        points: [],
        events: [],
        charts: [],
        series: [],
        artifacts: [],
        decisions: [],
      };
    },
    initArg: CATCHING_UP,
  });
  assert.equal(await page.locator('#open-status').textContent(), 'Syncing…');
  assert.equal(await page.locator('#open-status').isVisible(), true);
  await showTab(page, 'Tasks');
  assert.equal(await page.locator('#todos .sc-empty').textContent(), 'Syncing existing records…');
  assert.doesNotMatch(await page.locator('main').innerText(), /No tasks yet|No key points yet|No activity yet/, 'nothing claims the session is empty while it syncs');
  // A converged host round: the page's own empty states, and the syncing line goes away.
  await page.evaluate(() => (window as unknown as SessionTemplateWindow).fixture.setStatus({ canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 1, extensions: { history: 'current' } }));
  await page.waitForFunction(() => document.querySelector('#todos .sc-empty')?.textContent === 'No tasks yet.');
  assert.equal(await page.locator('#open-status').isVisible(), false);
  assert.deepEqual(errors, []);
});

test('a reload during the first visit paints the saved first snapshot before the session can read', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t, {
    init: status => {
      const win = window as unknown as SessionTemplateWindow;
      win.fixtureStatus = status;
      if (sessionStorage.getItem('fixture-hang')) win.fixtureHang = true;
    },
    initArg: CATCHING_UP,
  });
  // Wait until this device's own picture is stored (after the live view's rest window) before reloading.
  await waitFor(() => page.evaluate(async () => {
    const name = (await indexedDB.databases()).find(db => db.name?.startsWith('chronolog-views:'))?.name;
    if (!name) return false;
    return await new Promise<boolean>(resolve => {
      const req = indexedDB.open(name);
      req.onerror = () => resolve(false);
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('pictures')) { db.close(); resolve(false); return; }
        const count = db.transaction('pictures', 'readonly').objectStore('pictures').count();
        count.onsuccess = () => { db.close(); resolve(count.result > 0); };
        count.onerror = () => { db.close(); resolve(false); };
      };
    });
  }), 'this device saved its own picture before reloading', 8000);
  await page.evaluate(() => sessionStorage.setItem('fixture-hang', '1'));
  await page.reload();
  await page.waitForFunction(() => document.querySelector('.sc-now-text')?.textContent === 'Running the auth tests');
  assert.equal(await page.evaluate(() => (window as unknown as SessionTemplateWindow).fixtureHang), true, 'the session never answered a read on this load');
  assert.equal(await page.locator('#open-status').textContent(), 'Showing the copy saved on this device; refreshing…');
  assert.equal(await page.locator('#needs-count').textContent(), '2', 'the saved decisions render too');
  assert.deepEqual(errors, []);
});
