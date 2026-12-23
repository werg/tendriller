// A write the page refused is told to whoever made it, on every page and once: two tabs of one
// device over a real page log and one device store, with the owner extensions a page Worker serves.
import './helpers/public-sdk.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import {
  ContentAddressedStore, LogApplicationSession, LogService, LogSession, MemoryBytesStore, QuickJsSandbox, admitPrincipal, connectLogApplication,
  createLog, createLogIdentity, notaryPolicy, serveLogApplication,
} from '@chronolog/peer-session/log-service';
import { backgroundWrite, describeWrite, refusalReport, refusalWords, writtenText } from '../../contract/refused-writes.mjs';
import { pageOwnerExtensions } from '../../session/log-admission.mjs';
import { notedWrites } from '../../session/log-refusals.mjs';
import { diagnosePageSession } from '../../session/diagnostics.mjs';
import { pageNotices } from '../../session/page-notices.mjs';
import { pageSession } from '../../session/page-session.mjs';
import { noticeRefusedWrites } from '../../session/refused-writes.mjs';

const NOTES = `export default {
  reduce(state, tx) {
    const { command, arguments: args } = tx.payload;
    if (command !== 'addNote' || args.text === 'forbidden') return { ok: false, code: 'note_not_allowed' };
    return { ok: true, state: [...(state ?? []), args.text] };
  },
  query(state) { return state ?? []; },
}`;
const until = async (/** @type {() => unknown} */ done, what = 'condition') => {
  for (let i = 0; i < 400; i++) { if (await done()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
  assert.fail(`timed out: ${what}`);
};
const pause = (/** @type {number} */ ms) => new Promise(resolve => setTimeout(resolve, ms));

/** A page log that closes its past after `slackMs`, and one device's store. */
async function world(/** @type {import('node:test').TestContext} */ t, slackMs = 1_500) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity(), somebody = createLogIdentity(), store = new MemoryBytesStore();
  const genesis = await createLog(host, { creator: identity, finality: notaryPolicy(host.info().anchorKeyHex, { slackMs, intervalMs: 0 }), domains: [{ domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['notes'] }] });
  await admitPrincipal(host, genesis.logId, { admitter: identity, principalHex: somebody.publicKeyHex, role: 'writer' });
  const cas = new ContentAddressedStore({ store });
  const setup = new LogSession({ logId: genesis.logId, identity, host, domains: genesis.domains, modules: { cas, sandbox: new QuickJsSandbox() } });
  await setup.bootFromHost();
  assert.equal((await setup.bindTopic({ domain: 'app', topic: 'notes', module: `cas:sha256-${await cas.put(new TextEncoder().encode(NOTES), [], 'public')}`, initialState: [] })).ok, true);
  /** One tab: the session its Worker runs and the page session its code gets. */
  const tab = async ({ offline = false } = {}) => {
    const app = await LogApplicationSession.open({ genesis, identity, host, store, syncIntervalMs: 50, ...(offline ? { network: 'paused' } : {}) });
    const owned = pageOwnerExtensions(app), { port1, port2 } = /** @type {any} worker ports, which the log owner protocol takes */ (new MessageChannel());
    const stop = serveLogApplication(app, port1, { access: 'admin', extensions: owned });
    const session = pageSession(await connectLogApplication(port2));
    let closed = false;
    const close = async () => { if (closed) return; closed = true; stop(); port1.close(); port2.close(); await owned.close(); await app.close(); };
    t.after(close);
    return { app, session, close };
  };
  /** The page goes on without this device until a write made before now comes too late. */
  const goOn = async () => {
    const other = await LogApplicationSession.open({ genesis, identity: somebody, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
    await other.caughtUp();
    await pause(100);
    assert.equal((await (await other.submit(add('from somebody else'))).finalized()).outcome, 'accepted');
    await other.close();
  };
  return { tab, goOn };
}
// A write dated by its caller: Chronolog itself writes one it dated again when it comes too late
const add = (/** @type {string} */ text, extra = {}) => ({ updates: [{ topic: 'notes', command: 'addNote', input: { command: 'addNote', arguments: { text } } }], ...extra });
const refusedNotices = () => pageNotices().filter(notice => notice.id.startsWith('refused:'));

test('a note written offline that arrives too late is told once, over a reload, and one Dismiss takes it from every tab', { timeout: 60_000 }, async t => {
  const { tab, goOn } = await world(t);
  const first = await tab();
  await first.app.sync();
  first.app.setOnline(false);
  await first.session.submit(add('Buy milk', { operationId: 'note.late', authorTimeMs: Date.now() }));
  await pause(100);
  assert.deepEqual(await first.session.refusedWrites.list(), [], 'it stands here while offline');
  await first.close();
  await goOn();

  // The reload: nothing of the page's own code knows of refusals
  const reloaded = await tab(), other = await tab();
  noticeRefusedWrites(reloaded.session);
  await until(() => refusedNotices().length === 1, 'the notice');
  const [notice] = refusedNotices();
  assert.equal(notice.title, 'Not saved: “Buy milk”');
  assert.doesNotMatch(`${notice.title} ${notice.advice}`, /\blate\b.*:|note\.late/u, 'codes stay under Details');
  assert.match(notice.details ?? '', /^late[^]*Add note “Buy milk” \(note\.late\)$/u);
  assert.deepEqual(notice.actions?.map(action => action.label), ['Send again', 'Copy']);
  assert.equal((await other.session.refusedWrites.list()).length, 1, 'the other tab lists it too');

  // The other tab shows it as well, and hears that it was dismissed here
  /** @type {string[]} */
  const events = [];
  other.session.refusedWrites.tell({ show: refusal => events.push(`show ${refusal.operationId}`), hide: id => events.push(`hide ${id}`) });
  await until(() => events.length === 1, 'the other tab to show it');
  await notice.onDismiss?.();
  await until(() => events.length === 2, 'the other tab to hide it');
  assert.deepEqual(events, ['show note.late', 'hide note.late']);
  assert.deepEqual(refusedNotices(), []);
  await reloaded.close(); await other.close();
  const again = await tab();
  assert.deepEqual(await again.session.refusedWrites.list(), [], 'gone after a reload');
});

test('Send again makes the change now, as a new write, and the refusal goes', { timeout: 60_000 }, async t => {
  const { tab, goOn } = await world(t);
  const { app, session } = await tab();
  await app.sync();
  app.setOnline(false);
  await session.submit(add('Call Ada', { operationId: 'note.again', authorTimeMs: Date.now() }));
  await goOn();
  noticeRefusedWrites(session);
  app.setOnline(true);
  await until(() => refusedNotices().some(n => n.id === 'refused:note.again'), 'the notice');
  await refusedNotices().find(n => n.id === 'refused:note.again')?.actions?.[0]?.run();
  await until(async () => /** @type {string[]} */ (await session.query('notes')).includes('Call Ada'), 'the note');
  assert.deepEqual(await session.refusedWrites.list(), []);
  assert.deepEqual(refusedNotices(), []);
});

test('a change an owner took back is told as that, and Send again makes it as a new change', { timeout: 60_000 }, async t => {
  const { tab } = await world(t);
  const { app, session } = await tab();
  await app.sync();
  noticeRefusedWrites(session);
  // Taken back before the page's host had it, so the host never takes it
  app.setOnline(false);
  const written = await app.submit(add('Paint the door', { operationId: 'note.back' }));
  assert.equal((await written.materialized()).outcome, 'accepted');
  await app.withdraw([written.id]);
  app.setOnline(true);
  await until(() => refusedNotices().length === 1, 'the notice');
  assert.deepEqual(await session.query('notes'), []);
  const [notice] = refusedNotices();
  assert.equal(notice.title, 'Taken back: “Paint the door”');
  assert.match(notice.advice ?? '', /owner of this page.*gone.*new change/u);
  const [told] = (await session.refusedWrites.list()).map(refusalReport);
  assert.deepEqual([told?.code, told?.canSendAgain, `${told?.why} ${told?.next}`], ['withdrawn', true, notice.advice], 'agents and the CLI read the same');

  await notice.actions?.find(action => action.label === 'Send again')?.run();
  await until(async () => /** @type {string[]} */ (await session.query('notes')).includes('Paint the door'), 'the note');
  await app.sync();
  assert.deepEqual(await session.query('notes'), ['Paint the door']);
  assert.deepEqual([await session.refusedWrites.list(), refusedNotices()], [[], []]);
});

test('a refusal is told by one: page code that reads the verdict, a page that tells refusals itself, or the notice', { timeout: 60_000 }, async t => {
  const { tab } = await world(t);
  const { session } = await tab();
  noticeRefusedWrites(session);
  // This page looks at its write's outcome, so it tells it
  const read = await session.submit(add('forbidden', { operationId: 'note.read' }));
  assert.equal((await read.materialized()).outcome, 'rejected');
  // This one waits and never looks
  const unread = await session.submit(add('forbidden', { operationId: 'note.unread' }));
  await unread.materialized();
  await until(() => refusedNotices().length > 0, 'the notice');
  assert.deepEqual(refusedNotices().map(n => [n.id, n.advice]), [['refused:note.unread', 'The page\'s rules did not allow it: note not allowed. Nothing of it was applied.']]);
  assert.deepEqual(refusedNotices()[0].actions?.map(a => a.label), ['Copy'], 'a rule would refuse it again');

  // A page that takes over gets what is there, and the notice goes quiet
  /** @type {string[]} */
  const own = [];
  const stop = session.refusedWrites.tell({ show: refusal => own.push(refusal.operationId) });
  assert.deepEqual(refusedNotices(), []);
  await session.submit(add('forbidden', { operationId: 'note.own' }));
  await until(() => own.length === 2, 'the page to be told');
  assert.deepEqual(own, ['note.unread', 'note.own']);
  assert.deepEqual(refusedNotices(), []);
  stop();
  await until(() => refusedNotices().length === 2, 'the notice to take over again');
  for (const { onDismiss } of refusedNotices()) await onDismiss?.();
});

test('work no person made stays out of the notice and is counted in diagnostics with the rest', { timeout: 60_000 }, async t => {
  const { tab } = await world(t);
  const { app, session } = await tab();
  noticeRefusedWrites(session);
  await session.submit(add('forbidden', { operationId: 'background.feed.1' }));
  await until(async () => (await app.refusals()).length === 1, 'the refusal');
  await pause(1_800);
  assert.deepEqual(refusedNotices(), []);
  const report = await diagnosePageSession(session);
  assert.equal(report.status['refusedWrites'], 1);
  assert.ok(report.findings.some(finding => finding.code === 'WRITES_REFUSED' && finding.severity === 'warning'));
  // A write made right after its simulation is the person's, whatever Chronolog names it
  const hex = 'ab'.repeat(16);
  assert.deepEqual(['wake.1', 'sim.life.0.4', `sim.${hex}`, 'note.1'].map(operationId => backgroundWrite({ operationId, updates: [{ topic: 'notes' }] })), [true, true, false, false]);
  assert.equal(backgroundWrite({ operationId: 'x', updates: [{ topic: 'homeAccess' }] }), true);
});

test('a write is named by what the person did and copied as what they wrote; every reason has words', () => {
  const routed = (/** @type {string} */ command, /** @type {object} */ args) => ({ updates: [{ topic: 'tasks', command, input: { command, arguments: args } }] });
  assert.equal(describeWrite(routed('addTask', { title: 'Water the plants' })), 'Add task “Water the plants”');
  assert.equal(describeWrite(routed('move_card', { id: 4 })), 'Move card');
  assert.equal(writtenText(routed('addTask', { title: 'A', body: 'Long text\nover lines' })), 'A');
  assert.equal(writtenText(routed('move_card', { id: 4 })), '{\n  "id": 4\n}');
  for (const code of ['UNAUTHORIZED', 'late', 'quota', 'undetermined', 'ASSUMPTION_FAILED:notes', 'LOG_GONE', 'task_not_found', '']) {
    const { title, next } = refusalWords(code);
    assert.ok(title.endsWith('.') && next.endsWith('.') && !title.includes('_') && !/ASSUMPTION|UNAUTH|undetermined/u.test(title), `${code}: ${title} ${next}`);
  }
});

test('waiting for a write on a page that was deleted meanwhile says that the page no longer exists', async () => {
  const gone = Object.assign(Error('LOG_GONE: this page was deleted'), { code: 'LOG_GONE' });
  const port = /** @type {any} only what a write needs */ ({ applicationId: 'a', publicKeyHex: 'b', refusals: async () => [], operations: {}, isMember: () => true, status: {},
    submit: async () => ({ id: 'f', operationId: 'n', materialized: async () => ({ outcome: 'accepted' }), finalized: async () => { throw gone; }, inspect: async () => ({}) }) });
  const operation = await pageSession(port).submit(add('x'));
  await assert.rejects(operation.finalized(), { code: 'LOG_GONE', message: 'This page no longer exists.' });
});

test('a page that asks whether its write came too late has heard it; one that only waits has not', async () => {
  /** @type {string[]} */
  const heard = [];
  const op = notedWrites(id => { heard.push(id); })({ operationId: 'note.x', materialized: async () => null, inspect: async () => ({ stored: true, excluded: true, materialized: null }) });
  const inspection = await op.inspect();
  assert.equal(inspection.stored, true);
  assert.deepEqual(heard, []);
  assert.equal(inspection.excluded, true);
  await until(() => heard.length > 0, 'the page to have heard');
  assert.deepEqual(heard, ['note.x']);
});
