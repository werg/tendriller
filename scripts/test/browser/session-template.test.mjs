import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from '../../lib/esbuild.mjs';
import { waitFor } from '../../harness/wait-for.mjs';

/** The page runtime's stand-in: any member left out, each one given typed as the runtime's.
 * @typedef {import('../helpers/fake.mjs').Fake<NonNullable<Window['tendril']>>} FakeRuntime */

// The actual session companion template (docs/tutorial/templates/session) in Chromium: its
// components, phone tabs, deep links and Back, decisions, task ticks, quick actions and the
// text chat. Deterministic session boundary: the browser owner is a fixture whose
// `readView().query('session', { query: 'sessionView', arguments: null })` returns the
// pinned program's projection using its maintained pure shaper, and records commands.
// The reducer itself is covered by scripts/test/session-companion.test.mjs on a real session.
// Run: node --test scripts/test/browser/session-template.test.mjs
const root = fileURLToPath(new URL('../../../', import.meta.url));
const session = root + 'node_modules/@chronolog/peer-session/index.mjs';

async function bundles() {
  const page = await build({ entryPoints: [root + 'docs/tutorial/templates/session/page.mjs'], bundle: true, write: false, format: 'esm', platform: 'browser',
    plugins: [{ name: 'session-fixture', setup(builder) {
      builder.onResolve({ filter: /^@tendriller\/core\/(log-forks|browser-forks|home-link)$/ }, args => ({ path: root + 'dist/sdk/session/' + args.path.split('/').at(-1) + '.mjs' }));
      builder.onResolve({ filter: /^@tendriller\/core\/key-envelope$/ }, () => ({ path: root + 'dist/sdk/key-envelope.mjs' }));
      builder.onResolve({ filter: /^@tendriller\/kit(\/.*)?$/ }, args => {
        const sub = args.path.slice('@tendriller/kit'.length);
        const mapped = !sub ? 'index.mjs' : sub === '/starter-bar' ? 'ui/public-starter-bar.mjs' : `${sub.slice(1)}.mjs`;
        return { path: root + 'docs/tutorial/shared/' + mapped };
      });
      builder.onResolve({ filter: /^@tendriller\/core\/browser-owner$/ }, args => ({ path: args.path, namespace: 'fixture' }));
      builder.onResolve({ filter: /^@chronolog\/peer-session(\/browser)?$/ }, args => ({ path: args.path, namespace: 'fixture-session' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture-session' }, () => ({ resolveDir: root, contents:
        `export * from ${JSON.stringify(session)}; export const createApplicationBackend = () => ({});
         export { createIndexedDbSnapshotStorage, persistentStorageState } from ${JSON.stringify(root + 'node_modules/@chronolog/peer-session/browser.mjs')};` }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ resolveDir: root, contents: `
        import { definition } from ${JSON.stringify(root + 'docs/tutorial/templates/session/domain.mjs')};
        import { shapeSessionView } from ${JSON.stringify(root + 'docs/tutorial/shared/helpers/programs/session-views.mjs')};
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
          let version = 0, holdReads = false;
          const held = [];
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
              // A held read has already captured its coherent revision and value; its reply is still crossing the Worker port.
              if (holdReads) await new Promise(resolve => held.push(resolve));
              const capturedFeed = feed();
              return { applicationId, revision: capturedRevision, release() {}, query(topic, input) {
                if (topic !== 'session' || input.arguments !== null || Object.keys(input).length !== 2) throw Error('unsupported session query');
                if (input.query === 'agentFeed') return structuredClone(capturedFeed);
                if (input.query !== 'sessionView') throw Error('unsupported session query');
                return structuredClone(value);
              } };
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
          window.fixture = { calls, raw, changed, holdReads(value) { holdReads = value; }, get heldReads() { return held.length; }, releaseHeld(index) { held[index](); }, setStatus(next) { status = next; for (const fn of [...statusListeners]) fn({ ...status }); }, agentSays(text) { messages.push({ author: agent, operationId: 'agent-' + messages.length, atMs: Date.now(), channel: 'chat', to: [], text, inReplyTo: { author: me, operationId: messages.at(-1).operationId } }); changed(); } };
          return { session: owner, detach: async () => {}, suspend: async () => {}, resume: async () => {} };
        }
      ` }));
    } }] });
  return { page: page.outputFiles[0].text, html: (await readFile(root + 'docs/tutorial/templates/session/index.html', 'utf8')).replaceAll('{{title}}', 'Fix login').replaceAll('{{goal}}', 'Users can sign in') };
}

const built = await bundles();
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://fixture').pathname;
  res.setHeader('Content-Type', path === '/page.mjs' ? 'text/javascript' : path === '/configuration.json' ? 'application/json' : 'text/html');
  res.end(path === '/page.mjs' ? built.page : path === '/configuration.json'
    ? JSON.stringify({ applicationId: 'c'.repeat(64), page_url: `http://127.0.0.1:${server.address().port}/`, params: { title: 'Fix login', goal: 'Users can sign in', layout: ['now', 'controls', 'decisions', 'todos', 'burndown', 'points', 'timeline', 'metrics', 'charts', 'artifacts', 'chat'], chat: true } })
    : built.html);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
test.after(async () => { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
const url = `http://127.0.0.1:${server.address().port}/`;

async function open(t, /** @type {{ viewport?: { width: number, height: number }, colorScheme?: 'light' | 'dark', hash?: string, init?: ((arg: unknown) => unknown) | null, initArg?: unknown }} */ { viewport = { width: 390, height: 844 }, colorScheme = 'light', hash = '', init = null, initArg } = {}) {
  const context = await browser.newContext({ viewport, colorScheme });
  t.after(() => context.close());
  const page = await context.newPage(), errors = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  if (init) await page.addInitScript(init, initArg);
  await page.addInitScript(() => {
    /** @type {FakeRuntime} */
    const runtime = { application: { install() {} }, signals: { install() {} }, transport: { install() {} }, on: () => () => {}, ready() { window.tendrilReady = true; },
      // No voice module here: the page falls back to its text chat over the same request pipe.
      loadVoice: async () => { throw Error('voice not available in this fixture'); } };
    window.tendril = /** @type {NonNullable<Window['tendril']>} */ (runtime);
  });
  await page.goto(url + hash);
  await page.waitForFunction(() => window.tendrilReady && document.querySelector('.sc-now-text')?.textContent === 'Running the auth tests');
  // TENDRIL_SCREENSHOTS=<dir> saves how each opened page looks, for design review.
  if (process.env.TENDRIL_SCREENSHOTS) await page.screenshot({ path: `${process.env.TENDRIL_SCREENSHOTS}/session-${t.name.replace(/\W+/g, '-').slice(0, 48)}-${viewport.width}-${colorScheme}.png`, fullPage: true });
  return { page, errors };
}

// A tab's panels render in the hashchange that shows them (ef0858b8: only panels on screen render),
// the same task that switches body[data-view], so nothing paints between the two. click() returns
// before that task runs: wait for the view, then read what it shows.
async function showTab(page, name) {
  const link = page.getByRole('link', { name });
  const view = await link.getAttribute('data-view');
  await link.click();
  await page.waitForFunction(view => document.body.dataset.view === view, view);
}

test('the session page renders every component from one snapshot, with safe links and no horizontal scroll at 390 px', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  assert.equal(await page.title(), 'Fix login');
  assert.equal(await page.locator('.sc-phase').textContent(), 'Working');
  assert.equal(await page.locator('[role=progressbar]').getAttribute('aria-valuenow'), '50');
  assert.equal(await page.locator('#needs-count').textContent(), '2');
  await showTab(page, 'Tasks');
  assert.match(await page.locator('#todos .sc-card-meta').textContent(), /1 of 3 done/);
  assert.equal(await page.locator('#burndown svg[role=img]').count(), 1);
  assert.match(await page.locator('#burndown svg').getAttribute('aria-label'), /Burn-down: 5 of 6 planned units remain/);
  await showTab(page, 'Activity');
  assert.match(await page.locator('#metrics').textContent(), /cpu62%/);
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
  await page.waitForFunction(() => document.body.dataset.view === 'tasks' && document.querySelector('#todo-t3'));
  await page.goto(url + '#decision-q1');
  await page.waitForFunction(() => document.body.dataset.view === 'now');
  assert.deepEqual(errors, []);
});

test('on a phone the runtime dock has its own slot at the tab bar’s right end and never covers page content', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  // Stand-in for the runtime's <tendril-utility> dock: fixed bottom-right, placed and sized with the
  // same expressions as runtime/src/utility-layout.ts and its measured --tendril-utility-* outputs.
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--tendril-utility-width', '102px');
    document.documentElement.style.setProperty('--tendril-utility-height', '54px');
    const dock = document.createElement('div'); dock.id = 'dock-fixture';
    dock.style.cssText = 'position:fixed;width:102px;height:54px;right:max(12px,env(safe-area-inset-right),var(--tendril-utility-inset-right,0px));bottom:max(12px,env(safe-area-inset-bottom),var(--tendril-utility-inset-bottom,0px))';
    document.body.append(dock);
  });
  const covered = () => page.evaluate(() => {
    const dock = document.getElementById('dock-fixture').getBoundingClientRect(), tabs = document.querySelector('.tabs').getBoundingClientRect();
    const out = [];
    if (dock.top < tabs.top || dock.bottom > tabs.bottom) out.push(`dock ${dock.top}-${dock.bottom} outside tab bar ${tabs.top}-${tabs.bottom}`);
    for (const link of document.querySelectorAll('.tabs a')) if (link.getBoundingClientRect().right > dock.left) out.push(`tab ${link.textContent} under the dock`);
    // Content visible above the tab bar never reaches under the dock; the last content scrolls clear of the bar.
    const last = [...document.querySelectorAll('main *')].filter(el => el.checkVisibility()).at(-1);
    const bottom = last?.getBoundingClientRect().bottom;
    if (last && bottom > tabs.top) out.push(`last content (${last.tagName.toLowerCase()}#${last.id}) ends at ${bottom}, under the tab bar at ${tabs.top}`);
    return out;
  });
  for (const view of ['now', 'tasks', 'activity', 'chat']) {
    await page.locator(`.tabs a[data-view=${view}]`).click();
    await page.waitForFunction(v => document.body.dataset.view === v, view);
    // A tab's charts re-render at their real width (ResizeObserver) in the frame after it first becomes
    // visible, which grows the page; scroll to the end only once the height has held for a few frames.
    await page.evaluate(async () => {
      const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve()));
      for (let stable = 0, height = -1; stable < 3;) { await frame(); const next = document.documentElement.scrollHeight; stable = next === height ? stable + 1 : 0; height = next; }
      window.scrollTo(0, document.documentElement.scrollHeight);
    });
    assert.deepEqual(await covered(), [], view);
  }
  await page.locator('.tabs a[data-view=tasks]').click();
  assert.equal(await page.locator('.sc-todo-icon').count(), 0, 'the checkbox and state text carry a task’s state; no extra status glyph');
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
  await page.evaluate(() => { fixture.raw.points.push(['p2', 'New point', 'risk', Date.now(), 'a'.repeat(64)]); fixture.changed(); });
  await page.waitForFunction(() => document.querySelectorAll('.sc-point').length === 2);
  assert.equal(await page.locator('#decision-q1 textarea').inputValue(), 'Keep it for one week');
  await page.locator('#decision-q1').getByRole('button', { name: 'Send answer' }).click();
  await page.locator('#todo-box-t3').check();
  await page.getByRole('button', { name: 'Pause' }).click();
  await page.getByRole('button', { name: 'What are you doing?' }).click();
  await page.locator('#fallback-text').fill('Use port 8080');
  await page.locator('#fallback-text').press('Enter');
  await page.waitForFunction(() => fixture.calls.length === 6);
  const calls = await page.evaluate(() => fixture.calls);
  assert.deepEqual(calls.map(call => call.name), ['agentDecide', 'agentDecide', 'upsertTodo', 'sessionControl', 'sessionControl', 'agentMessage']);
  assert.deepEqual(calls[0].input, { messageAuthor: 'a'.repeat(64), messageOperationId: 'ask-d1', decision: 'approve', note: 'staging first' });
  assert.deepEqual(calls[1].input, { messageAuthor: 'a'.repeat(64), messageOperationId: 'ask-q1', decision: 'Keep it for one week' });
  assert.deepEqual(calls[2].input, { id: 't3', state: 'done' });
  assert.deepEqual(calls.slice(3, 5).map(call => call.input.action), ['pause', 'status']);
  assert.deepEqual(calls[5].input, { channel: 'chat', to: [], text: 'Use port 8080' });
  assert.equal(new Set(calls.map(call => call.options.operationId)).size, 6);
  // The agent's reply appears in the chat; the delivery state of the person's message follows it.
  await page.evaluate(() => fixture.agentSays('Using port 8080 now.'));
  await page.waitForFunction(() => /Using port 8080 now\./.test(document.querySelector('.fallback-chat')?.textContent ?? ''));
  assert.match(await page.locator('.fallback-chat li[data-role=user]').last().textContent(), /Use port 8080Answered/);
  assert.deepEqual(errors, []);
});

test('dark mode and keyboard: every control is reachable and charts expose a readout', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t, { viewport: { width: 1280, height: 900 }, colorScheme: 'dark' });
  const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  assert.equal(background, 'rgb(16, 17, 19)', 'the dark paper token');
  await page.locator('#charts svg').focus();
  await page.keyboard.press('ArrowLeft');
  assert.match(await page.locator('#charts .viz-readout').textContent(), /passed 38/);
  const reached = new Set();
  for (let i = 0; i < 40; i++) { await page.keyboard.press('Tab'); reached.add(await page.evaluate(() => document.activeElement?.textContent?.trim() || document.activeElement?.id)); }
  for (const name of ['What are you doing?', 'Pause', 'Stop', 'Approve', 'Deny']) assert.ok(reached.has(name), `${name} is reachable by keyboard`);
  assert.deepEqual(errors, []);
});

const CATCHING_UP = { canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 0, extensions: { history: 'catching-up', snapshot: 'provisional' } };

test('first visit: the first result renders while the device still catches up, marked Syncing…, with no empty claims', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t, { init: status => {
    window.fixtureStatus = status;
    const now = Date.now();
    // The provisional presentation so far: the session's status, no tasks or points yet.
    window.fixtureRaw = { meta: [['status', JSON.stringify({ text: 'Running the auth tests', phase: 'working' }), 'a'.repeat(64), now]],
      todos: [], points: [], events: [], charts: [], series: [], artifacts: [], decisions: [] };
  }, initArg: CATCHING_UP });
  assert.equal(await page.locator('#open-status').textContent(), 'Syncing…');
  assert.equal(await page.locator('#open-status').isVisible(), true);
  await showTab(page, 'Tasks');
  assert.equal(await page.locator('#todos .sc-empty').textContent(), 'Syncing existing records…');
  assert.doesNotMatch(await page.locator('main').innerText(), /No tasks yet|No key points yet|No activity yet/, 'nothing claims the session is empty while it syncs');
  // A converged host round: the page's own empty states, and the syncing line goes away.
  await page.evaluate(() => fixture.setStatus({ canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 1, extensions: { history: 'current' } }));
  await page.waitForFunction(() => document.querySelector('#todos .sc-empty')?.textContent === 'No tasks yet.');
  assert.equal(await page.locator('#open-status').isVisible(), false);
  assert.deepEqual(errors, []);
});

for (const existing of [false, true]) {
  test(`a held pre-current empty read never claims no tasks; the post-current ${existing ? 'nonempty' : 'unchanged empty'} view settles`, { timeout: 30000 }, async t => {
    const { page, errors } = await open(t, { init: status => {
      window.fixtureStatus = status;
      const now = Date.now();
      window.fixtureRaw = { meta: [['status', JSON.stringify({ text: 'Running the auth tests', phase: 'working' }), 'a'.repeat(64), now]],
        todos: [], points: [], events: [], charts: [], series: [], artifacts: [], decisions: [] };
    }, initArg: CATCHING_UP });
    await showTab(page, 'Tasks');
    assert.equal(await page.locator('#todos .sc-empty').textContent(), 'Syncing existing records…');
    await page.evaluate(() => { fixture.holdReads(true); fixture.changed(); });
    await page.waitForFunction(() => fixture.heldReads === 1);
    await page.evaluate(existing => {
      // The first read already captured the older empty state. A later host round can be
      // current while its reply is still crossing the Worker port.
      if (existing) { fixture.raw.todos.push(['t-held', 'Already held by the host', 'pending', 1, null, 0, Date.now(), null, null, Date.now()]); fixture.changed(); }
      fixture.setStatus({ canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 1, extensions: { history: 'current' } });
      fixture.releaseHeld(0);
    }, existing);
    await page.waitForFunction(() => fixture.heldReads === 2);
    assert.equal(await page.locator('#todos .sc-empty').textContent(), 'Syncing existing records…');
    assert.doesNotMatch(await page.locator('main').innerText(), /No tasks yet|No key points yet|No activity yet/);
    await page.evaluate(() => { fixture.holdReads(false); fixture.releaseHeld(1); });
    if (existing) {
      await page.waitForFunction(() => document.querySelector('#todos')?.textContent.includes('Already held by the host'));
    } else {
      await page.waitForFunction(() => document.querySelector('#todos .sc-empty')?.textContent === 'No tasks yet.');
    }
    assert.deepEqual(errors, []);
  });
}

test('a reload during the first visit paints the saved first snapshot before the session can read', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t, { init: status => {
    window.fixtureStatus = status;
    if (sessionStorage.getItem('fixture-hang')) window.fixtureHang = true;
  }, initArg: CATCHING_UP });
  // Establish the view database before reloading; the saved-paint assertions below
  // independently prove the snapshot rows survived and were actually restored.
  await waitFor(() => page.evaluate(async () => {
    const names = (await indexedDB.databases()).map(db => db.name);
    return names.some(name => name?.startsWith('chronolog-views:'));
  }), 'the saved view database exists before reloading', 8000);
  await page.waitForTimeout(300);
  await page.evaluate(() => sessionStorage.setItem('fixture-hang', '1'));
  const started = Date.now();
  await page.reload();
  await page.waitForFunction(() => document.querySelector('.sc-now-text')?.textContent === 'Running the auth tests');
  const paintMs = Date.now() - started;
  assert.equal(await page.evaluate(() => window.fixtureHang), true, 'the session never answered a read on this load');
  assert.equal(await page.locator('#open-status').textContent(), 'Showing the copy saved on this device; refreshing…');
  assert.equal(await page.locator('#needs-count').textContent(), '2', 'the saved decisions render too');
  assert.ok(paintMs < 5000, `painted from the saved copy in ${paintMs} ms`);
  assert.deepEqual(errors, []);
});
