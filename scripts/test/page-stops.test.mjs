// A page stopped at a command one of its devices cannot finish (contract/page-stops.mjs), as people
// and agents meet it: on the owner's own session and on a member's attachment to theirs, every write
// ends with words that name the command, nobody but a moderator takes it back, and then the page goes
// on. A run's output is read whichever way it was recorded.
import assert from 'node:assert/strict';
import test from 'node:test';
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService, notaryPolicy } from '@chronolog/peer-session';
import { connectLogApplication, serveLogApplication } from '@chronolog/peer-session/log-service';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createOs, putWasiToolPackage } from '@chronolog/wasm-os';
import { stopExtensions } from '../../contract/page-stops.mjs';
import { dispatchSandboxMcpTool } from '../../contract/sandbox-mcp.mjs';
import { PUBLIC_SANDBOX_TOOLS } from '../../contract/page-mcp.mjs';
import { diagnosePageSession } from '../../session/diagnostics.mjs';
import { createOsBridge } from '../../session/os-bridge.mjs';
import { pageSession } from '../../session/page-session.mjs';
import { friendlyError } from '../../docs/tutorial/templates/desktop/friendly-failures.mjs';
import { mountStoppedNotice, sentTime } from '../../docs/tutorial/templates/desktop/stopped-notice.mjs';
import { miniDocument } from './helpers/mini-dom.mjs';
import { failingProofs, STOPPING_WASM } from './helpers/stopping-program.mjs';

/** @import { TestContext } from 'node:test' */
const STOPS = 'check > /mnt/checked';

/** Ann's page, and a tab of Bob's: a writer's session in another realm, over its port. @param {TestContext} t */
async function openPage(t) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const ann = createLogIdentity(), bob = createLogIdentity();
  const genesis = await createLog(host, { finality: notaryPolicy(host.info().anchorKeyHex, { slackMs: 60_000, intervalMs: 0 }), creator: ann,
    domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' }, topics: ['vfs', 'os/dev'] }] });
  await admitPrincipal(host, genesis.logId, { admitter: ann, principalHex: bob.publicKeyHex, role: 'writer' });
  const open = async (/** @type {typeof ann} */ identity) => {
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, derive: failingProofs });
    t.after(() => app.close());
    await app.sync();
    return app;
  };
  const app = await open(ann);
  await app.setDisplayName('Ann');
  const { ref } = await putWasiToolPackage(app.cas, { name: 'check', wasmBytes: STOPPING_WASM });
  await createOs(app, { name: 'dev', packages: { check: ref } });
  const worker = await open(bob);
  const { port1, port2 } = new MessageChannel();
  const stop = serveLogApplication(worker, /** @type {any} */ (port1), { access: 'write', extensions: stopExtensions(worker) });
  const tab = await connectLogApplication(/** @type {any} */ (port2));
  t.after(() => { tab.close(); stop(); port1.close(); port2.close(); });
  return { app: pageSession(app), tab: pageSession(tab) };
}
const bridge = (/** @type {any} */ session) => createOsBridge(session, { topic: 'os/dev', domain: 'os' });
/** @param {Promise<unknown>} promise @returns {Promise<Error & { code: string }>} */
const failureOf = promise => promise.then(() => assert.fail('it did not fail'), error => error);

test('a stopped page answers every write, and only a moderator frees it', { timeout: 120_000 }, async t => {
  const { app, tab } = await openPage(t);
  assert.deepEqual(await app.stopped.list(), []);
  assert.equal((await bridge(app).run('echo ready > /mnt/ready', { cwd: '/mnt', mode: 'commit' })).exitCode, 0);

  // A command tried here first is not recorded: the page goes on, and the words say so
  const faulted = await failureOf(bridge(app).run(STOPS, { cwd: '/mnt', mode: 'commit' }));
  assert.equal(faulted.code, 'OS_RUN_FAULT');
  assert.doesNotMatch(faulted.message, /Command status unknown/u, 'its outcome is known');
  assert.deepEqual(await app.stopped.list(), []);

  // One recorded without that holds the page
  const op = await app.submit({ operationId: 'stops', updates: [
    { topic: 'os/dev', command: 'run', input: { command: { cmd: STOPS, cwd: '/mnt' } } },
  ] });
  const own = await failureOf(op.materialized());
  assert.equal(own.code, 'FOLD_STOPPED');
  const [stop] = await app.stopped.list();
  assert.equal(stop.what, STOPS);
  assert.equal(friendlyError(own)?.title, stop.title, 'the Desktop says it as the page does');

  // Bob's tab reads the same, from its Worker, and may not take it back
  await tab.sync();
  const [seen] = await tab.stopped.list();
  assert.deepEqual([seen.factId, seen.author?.name, seen.takeBack.allowed], [stop.factId, 'Ann', false]);
  assert.match(seen.next, /Ann can take this one command back/u);
  assert.match(seen.title, /sent on \d{4}-\d\d-\d\d \d\d:\d\d UTC/u, 'an exact time, unless');
  // …a person reads it by their own clock, in the errors of this session too
  tab.stopped.tellTime(sentTime);
  assert.match((await tab.stopped.list())[0].title, /which Ann sent today at \d/u);
  const late = await failureOf(bridge(tab).run('echo later > /mnt/later', { cwd: '/mnt', mode: 'commit' }));
  assert.match(late.message, /Ann sent today at \d/u);
  assert.equal((await failureOf(bridge(tab).run('echo late > /mnt/late', { cwd: '/mnt', mode: 'commit' }))).code, 'FOLD_STOPPED');
  const kept = await tab.write('vfs', 'mkdir', { command: 'mkdir', arguments: { path: '/kept' } }, { operationId: 'kept' }).then(op => failureOf(op.materialized()));
  assert.equal(kept.code, 'FOLD_STOPPED', 'a write to the drive is answered too');
  assert.match(kept.message, /saved and goes on once the page does/u);
  const factId = String(stop.factId);
  const denied = await failureOf(dispatchSandboxMcpTool(/** @type {any} */ (tab), 'sandbox_take_back_command', { factId, confirmed: true }));
  assert.equal(denied.code, 'OS_TAKE_BACK_DENIED');
  assert.match(denied.message, /Ann can take/u);

  // The diagnostics name it in words, never by key
  const report = await diagnosePageSession(tab);
  assert.deepEqual(report.stopped.map(({ factId: id, what, author }) => [id, what, author]), [[factId, STOPS, 'Ann']]);
  assert.doesNotMatch(JSON.stringify(report.stopped), /[0-9a-f]{200}/u);

  // An agent of Ann's is asked first
  const ask = await failureOf(dispatchSandboxMcpTool(/** @type {any} */ (app), 'sandbox_take_back_command', { factId }));
  assert.equal(ask.code, 'OS_TAKE_BACK_UNCONFIRMED');
  assert.match(ask.message, /cannot be undone/u);
  assert.equal((await app.stopped.list()).length, 1);
  assert.deepEqual(await dispatchSandboxMcpTool(/** @type {any} */ (app), 'sandbox_take_back_command', { factId, confirmed: true }),
    { factId, what: STOPS, takenBack: true, stopped: [] });
  await tab.sync();
  assert.deepEqual(await tab.stopped.list(), []);
  assert.equal((await bridge(tab).run('echo on > /mnt/on; cat /mnt/on', { cwd: '/mnt', mode: 'commit' })).stdout, 'on\n');
  assert.equal((/** @type {{ kind?: string } | null} */ (await tab.query('vfs', { query: 'stat', arguments: { path: '/kept' } })))?.kind, 'dir', 'the change that waited is there');
  assert.ok(!PUBLIC_SANDBOX_TOOLS.some(tool => tool.name === 'sandbox_take_back_command'), 'an anonymous guest is not offered it');
});

test('output kept as a blob is read for people and agents; what is not text is a line that says so', async () => {
  const blobs = new Map([['a'.repeat(64), new Uint8Array([0xff, 0xfe, 0, 1])], ['b'.repeat(64), new TextEncoder().encode('a long line\n')]]);
  const recorded = { exitCode: 0, stdout: '', stderr: '', stdoutRef: `cas:sha256-${'a'.repeat(64)}`, stderrRef: `cas:sha256-${'b'.repeat(64)}` };
  const session = /** @type {any} */ ({
    genesis: { domains: [{ domain: 'os', topics: ['os/dev', 'vfs'] }] },
    content: { get: async (/** @type {string} */ hash) => blobs.get(hash) ?? null },
    simulate: async () => ({ outcomes: [{ outcome: 'accepted', result: { result: recorded } }], states: {} }),
    submit: async () => ({ id: 'f', materialized: async () => ({ outcome: 'accepted' }) }),
    query: async (/** @type {string} */ _topic, /** @type {any} */ input) => ({ operationId: input?.operationId, result: recorded }),
  });
  const agent = (/** @type {string} */ ephemeral) => dispatchSandboxMcpTool(session, 'page_os_exec', { topic: 'os/dev', cmd: 'show', ephemeral });
  for (const answer of [await bridge(session).run('show', { mode: 'ephemeral' }), await bridge(session).run('show', { mode: 'commit' }), await agent('always'), await agent('never')]) {
    const { stdout, stderr, binary } = /** @type {{ stdout: string, stderr: string, binary?: { stdout?: { size: number } } }} */ (answer);
    assert.match(stdout, /^4 bytes of binary output/u);
    assert.equal(stderr, 'a long line\n');
    assert.equal(binary?.stdout?.size, 4);
  }
});

test('a time is today’s, or has its date', () => {
  const now = new Date(2026, 11, 23, 18, 0).getTime();
  assert.match(sentTime(new Date(2026, 11, 23, 5, 41).getTime(), now), /^today at 0?5:41/u);
  assert.match(sentTime(new Date(2026, 11, 22, 17, 3).getTime(), now), /^on .*22.* at .*03/u);
  assert.match(sentTime(new Date(2025, 11, 22, 17, 3).getTime(), now), /2025/u);
});

test('the Desktop’s notice asks before it takes a command back, and gives no button to who may not', async () => {
  const stop = { code: 'FOLD_STOPPED', codes: [], kind: 'conflict', details: null, title: 'This page stopped at “x”, which Ann sent.', next: 'Ann can take it back.',
    domain: 'os', factId: 'f', what: 'x', topics: [], author: null, atMs: null, takeBack: { allowed: true, confirm: 'Take back “x”?', by: [] } };
  let /** @type {(typeof stop)[]} */ stops = [stop];
  let /** @type {() => void} */ changed = () => {};
  const /** @type {unknown[]} */ taken = [];
  const doc = /** @type {Document} */ (/** @type {unknown} */ (miniDocument())), button = doc.createElement('button'), pop = doc.createElement('div');
  const notice = mountStoppedNotice({ button, pop, doc, explain: friendlyError, stopped: {
    list: async () => stops, tellTime: () => {}, onChange: listener => { changed = listener; return () => {}; },
    takeBack: async (factId, options) => { taken.push([factId, options]); stops = []; return { factId, what: 'x', stopped: [] }; },
  } });
  const press = (/** @type {string} */ action) => /** @type {HTMLElement | null} */ (pop.querySelector(`[data-action="${action}"]`));
  await notice.refresh();
  assert.equal(button.hidden, false);
  assert.match(String(pop.textContent), /which Ann sent.*Ann can take it back/su);
  press('take-back')?.click();
  assert.match(String(pop.textContent), /Take back “x”\?/u);
  assert.deepEqual(taken, [], 'the first press only asks');
  press('take-back-cancel')?.click();
  assert.equal(press('take-back-confirm'), null);

  // Moderation was taken from this person meanwhile
  stops = [{ ...stop, takeBack: { ...stop.takeBack, allowed: false } }];
  changed();
  await notice.refresh();
  assert.equal(press('take-back'), null);
  stops = [stop];
  await notice.refresh();
  press('take-back')?.click();
  press('take-back-confirm')?.click();
  await notice.refresh();
  assert.deepEqual(taken, [['f', { confirmed: true }]]);
  assert.equal(button.hidden, true);
});
