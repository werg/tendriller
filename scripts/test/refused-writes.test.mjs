// A write the page log refuses is told to the person and leaves a trace in the tray, whether
// this device refused it as it folded it or showed it first and the service refused it later.
import test from 'node:test';
import assert from 'node:assert/strict';
import { alreadyTold, describeWrite, followRefusals, mountRefusals, refusalLog, refusalTrayLabel, refusalWords } from '../../docs/tutorial/templates/desktop/refused-writes.mjs';
import { submitProcessWindow, writeRefusal } from '../../docs/tutorial/shared/helpers/proc-operation.mjs';
import { friendlyError } from '../../docs/tutorial/templates/desktop/friendly-failures.mjs';
import { fake } from './helpers/fake.mjs';

const update = (topic, command, args) => ({ topic, command, input: { command, arguments: args } });
const forkSubmission = {
  domain: 'os', operationId: 'proc.fork.pi-fabc', attest: true,
  updates: [update('proc-tree/pi', 'fork', { pid: 'pi', childPid: 'pi-fabc' }), update('wm', 'openWindow', { id: 'win-pi-fabc', pid: 'pi-fabc', title: 'pi · fork' })],
};
// A session whose writes fold here as `materialized` and are decided as `finalized` once `decide` runs
function fakeSession(outcomes) {
  const ops = [];
  let n = 0;
  const session = {
    publicKeyHex: 'bob',
    query: async (_topic, _input) => 'read',
    // `options`: what `followRefusals` takes beside the submission, never passed on
    async submit(submission, _options = undefined) {
      const { materialized, finalized } = outcomes(submission);
      let decide;
      const verdict = new Promise(resolve => { decide = () => resolve(finalized); });
      const op = { id: `op-${++n}`, finalizedCalls: 0, materialized: async () => materialized, finalized: () => { op.finalizedCalls++; return verdict; } };
      ops.push({ op, decide });
      return op;
    },
  };
  return { session, ops };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const fakeDocument = () => {
  const node = tag => ({ tag, children: [], dataset: {}, textContent: '', hidden: false, append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = c; } });
  return { createElement: node, node };
};
// Deliberately partial DOM elements: only the members the tray touches
const element = (/** @type {object} */ fake) => /** @type {HTMLElement} */ (fake);
const trayButton = (/** @type {object} */ fake) => /** @type {HTMLButtonElement} */ (fake);
/** A toast is shown and forgotten: nothing reads its handle. */
const shown = () => /** @type {ReturnType<typeof import('../../docs/tutorial/templates/desktop/desktop-design.mjs').toast>} */ ({});
const text = node => [node.textContent, ...(node.children ?? []).map(text)].join(' ');

test('a fork this device showed and the service then refused is told once, with its reason, and stays in the tray', async () => {
  const accepted = { outcome: 'accepted', rejectionCode: null };
  const refused = { outcome: 'rejected', rejectionCode: 'UNAUTHORIZED' };
  const { session, ops } = fakeSession(() => ({ materialized: accepted, finalized: refused }));
  const log = refusalLog({ now: () => 7 });
  const told = [];
  const followed = followRefusals(session, { explain: friendlyError, onRefused: refusal => { told.push(refusal); log.add(refusal); } });
  const doc = fakeDocument();
  const button = doc.node('button'), count = doc.node('b'), list = doc.node('ul');
  const toasts = [];
  mountRefusals({ log, button: trayButton(button), count: element(count), list: element(list), doc: fake(doc),
    toast: (message, options) => { toasts.push({ message, options }); return shown(); } });
  assert.equal(button.hidden, true, 'no refusal, no tray entry');

  const op = await followed.submit(forkSubmission);
  assert.equal(op, ops[0].op, 'the caller gets the write itself');
  assert.equal(await followed.query('proc-tree/pi', null), 'read', 'reads pass through');
  await settle();
  assert.deepEqual(told, [], 'nothing is told while the write stands here');
  ops[0].decide();
  await settle();
  assert.equal(told.length, 1, 'a write refused after this device showed it is told');
  assert.deepEqual(told[0], { id: 'op-1', label: 'Fork “pi · fork”', late: true, code: 'UNAUTHORIZED',
    title: 'This page did not let you make that change.', next: 'Ask an administrator of this page for access, then try again.' });
  assert.equal(button.hidden, false, 'a refused write leaves a trace in the tray');
  assert.equal(count.textContent, '1');
  assert.match(text(list), /Fork “pi · fork”.*This page did not let you make that change\..*UNAUTHORIZED/su);
  assert.deepEqual(toasts, [{ message: 'Fork “pi · fork” was refused. This page did not let you make that change.', options: { tone: 'danger', duration: 12_000 } }]);
  assert.equal(log.list()[0].atMs, 7);
});

test('a write refused as it folds is told in the OS\'s words without following it further; accepted, background and typed writes tell nothing', async () => {
  const outcomes = submission => {
    if (submission.operationId === 'proc.fork.denied') return { materialized: { outcome: 'rejected', rejectionCode: 'proc:fork_denied' } };
    if (/^(wake|sim)\./u.test(submission.operationId) || submission.updates.every(u => u.command === 'deliver')) {
      return { materialized: { outcome: 'rejected', rejectionCode: 'proc:prompt_changed' } };
    }
    return { materialized: { outcome: 'accepted' }, finalized: { outcome: 'accepted' } };
  };
  const { session, ops } = fakeSession(outcomes);
  const told = [];
  const followed = followRefusals(session, { explain: friendlyError, onRefused: refusal => told.push(refusal) });
  await followed.submit({ ...forkSubmission, operationId: 'proc.fork.denied' });
  await followed.submit({ operationId: 'wake.pi.4', updates: [update('proc-tree/pi', 'step', { pid: 'pi' })] });
  await followed.submit({ operationId: 'sim.life.seg', updates: [update('wm', 'simSegment', { id: 'life' })] });
  await followed.submit({ updates: [update('proc-tree/pi', 'deliver', { pid: 'pi', data: 'x' })] });
  await followed.submit({ ...forkSubmission, operationId: 'proc.fork.fine' });
  for (const { decide } of ops) decide();
  await settle();
  assert.deepEqual(told.map(r => [r.label, r.code, r.late, r.title]), [['Fork “pi · fork”', 'proc:fork_denied', false, 'You cannot copy this program.']],
    'only the refused fork is told here: due wake-ups, a simulation\'s clock and typed input are reported where they were made');
  assert.equal(ops[0].op.finalizedCalls, 0, 'a write refused here is not followed further');
  assert.equal(ops[4].op.finalizedCalls, 1, 'an accepted write is followed to its verdict');
});

test('a write names its window, or its commands; an unknown code still reads in plain words', () => {
  assert.equal(describeWrite({ updates: [{ topic: 'os/desktop', command: 'exec' },
    update('proc-tree/pi', 'applyFrom', {}), update('wm', 'openWindow', { title: 'Terminal' })] }), 'Start program');
  assert.equal(describeWrite({ updates: [update('wm', 'openWindow', { title: 'Chess' })] }), 'Open “Chess”');
  // Plain words, never a command name
  assert.equal(describeWrite({ updates: [{ command: 'closeWindow', input: { command: 'closeWindow', arguments: { id: 'w' } } }] }), 'Closing a window');
  assert.equal(describeWrite({ updates: [{ command: 'saveGui', input: { command: 'saveGui', arguments: {} } }] }), 'An app edit');
  // Process Manager's End of a process no window shows, and the index forgetting one that ended unseen
  const forget = update('wm', 'processEnded', { pid: 'pi-7', procTopic: 'proc-tree/pi-7' });
  assert.equal(describeWrite({ updates: [update('proc-tree/pi-7', 'signal', { pid: 'pi-7', signal: 'SIGKILL' }), forget] }), 'End pi-7');
  assert.equal(describeWrite({ updates: [forget] }), 'Ending a process');
  // Joining and leaving a game read as playing, never as seats
  assert.deepEqual([false, true].map(join => describeWrite({ updates: [update('wm', 'setSeat', { id: 'w', client: 't', join })] })),
    ['Stop playing', 'Join the game']);
  assert.equal(describeWrite({ updates: [{ command: 'fixtureInternal', input: { command: 'fixtureInternal', arguments: {} } }] }), 'A change');
  assert.deepEqual(refusalWords('wm:something_new'), { title: 'The page refused this change.', next: 'Nothing of it was applied.', code: 'wm:something_new' });
  assert.equal(refusalWords('wm:window_limit', friendlyError).title, 'You have as many shared windows as you can have.');
});

test('a guest\'s kill of someone else\'s process is refused and told; its ^C is typed input the terminal reports', async () => {
  // Since Chronolog 48f5e9e1 the interrupt keys follow the deliver rule, so a guest who types into a
  // shared terminal interrupts it too; ending a process stays with its owner (roomProcessPermissions)
  const { session } = fakeSession(submission => {
    const { signal, immediate } = submission.updates[0].input.arguments;
    return { materialized: signal === 'SIGINT' && !immediate ? { outcome: 'accepted' } : { outcome: 'rejected', rejectionCode: 'proc:signal_denied' }, finalized: { outcome: 'accepted' } };
  });
  const told = [];
  const followed = followRefusals(session, { explain: friendlyError, onRefused: refusal => told.push(refusal) });
  const signal = (pid, name, extra = {}) => ({ domain: 'os', updates: [update('proc-tree/pi', 'signal', { pid, signal: name, ...extra })] });
  await followed.submit(signal('adas-shell', 'SIGKILL'));
  await followed.submit(signal('adas-shell', 'SIGQUIT'));
  await followed.submit(signal('adas-shell', 'SIGINT', { immediate: true }));
  await followed.submit(signal('adas-shell', 'SIGINT'));
  await settle();
  assert.deepEqual(told.map(r => [r.label, r.code, r.title]), [
    ['End adas-shell', 'proc:signal_denied', 'You cannot stop this program.'],
    ['End adas-shell', 'proc:signal_denied', 'You cannot stop this program.'],
  ], 'a refused kill is told; a refused interrupt key is left to the terminal that sent it');
});

test('typed input this device showed and the log refused later is told once and kept in the tray; refused at once, its terminal tells it', async () => {
  // A terminal's pill shows a late refusal only while its window is open, and a reload loses it:
  // the tray keeps it (the Desktop e2e lost a guest's '/model beta' this way, refused after it showed)
  const { session, ops } = fakeSession(submission => {
    const { data } = submission.updates[0].input.arguments;
    if (data === 'now') return { materialized: { outcome: 'rejected', rejectionCode: 'proc:deliver_denied' } };
    return { materialized: { outcome: 'accepted' }, finalized: data === 'late' ? { outcome: 'rejected', rejectionCode: 'proc:deliver_denied' } : { outcome: 'accepted' } };
  });
  const log = refusalLog();
  const followed = followRefusals(session, { explain: friendlyError, onRefused: log.add });
  const typed = data => ({ domain: 'os', updates: [update('proc-tree/pi', 'deliver', { pid: 'pi', kind: 'stdin', data, step: true })] });
  await followed.submit(typed('now'));
  await followed.submit(typed('late'));
  await followed.submit(typed('fine'));
  for (const { decide } of ops) decide();
  await settle();
  await settle();
  assert.deepEqual(log.list().map(r => [r.label, r.code, r.late]), [['Typed input', 'proc:deliver_denied', true]], 'only the input refused after it showed is told');
  assert.equal(ops[0].op.finalizedCalls, 0, 'input its terminal never showed is not followed further');
});

test('the tray counter says what it counts, and Clear empties it without a toast', () => {
  assert.deepEqual(refusalTrayLabel(1), { label: '1 change refused: show which and why',
    title: '1 change refused by this page, so not applied anywhere. Click to see which and why.' });
  assert.match(refusalTrayLabel(3).label, /^3 changes refused/u);
  const log = refusalLog();
  const doc = fakeDocument();
  const attrs = {};
  // The popover the button opens (popovertarget): whatever its id, clearing closes it
  const pop = { open: true, matches: selector => selector === ':popover-open' && pop.open, hidePopover() { pop.open = false; } };
  const button = { ...doc.node('button'), popoverTargetElement: pop, setAttribute(name, value) { attrs[name] = value; } };
  const count = doc.node('b'), list = doc.node('ul'), clear = doc.node('button');
  const toasts = [];
  mountRefusals({ log, button: trayButton(button), count: element(count), list: element(list), clear: element(clear), doc: fake(doc),
    toast: message => { toasts.push(message); return shown(); } });
  log.add({ id: 'op-1', label: 'Open “Files”', late: false, title: 'Refused.', next: '', code: 'UNAUTHORIZED' });
  assert.equal(button.hidden, false);
  assert.equal(attrs['aria-label'], '1 change refused: show which and why');
  clear.onclick();
  assert.equal(button.hidden, true, 'cleared: the tray entry goes');
  assert.equal(pop.open, false, 'and the emptied list with it');
  assert.equal(count.textContent, '0');
  assert.equal(toasts.length, 1, 'clearing tells nothing');
});

test('a refused desktop write is told once, by the tray: its caller\'s error, a command\'s or a launch\'s, is recognised as told', async () => {
  // Regression: closing someone else's window told the refusal twice (the tray's toast and the
  // close button's error report), and a refused shared launch did the same through processRefusal
  const { session } = fakeSession(submission => ({ materialized: { outcome: 'rejected', rejectionCode: submission.updates.some(u => u.command === 'spawn') ? 'proc:spawn_denied' : 'wm:not_owner' } }));
  session.command = async (name, args, options) => session.submit({ ...options, updates: [update(undefined, name, args)] });
  const told = [], reported = [];
  const followed = followRefusals(session, { explain: friendlyError, onRefused: refusal => told.push(refusal.label) });
  const reportError = error => { if (!alreadyTold(error)) reported.push(error.message); };
  // As page.mjs's wmCommand does
  const wmCommand = async (name, args) => {
    const op = await followed.command(name, args, { operationId: `wm.${name}.1` });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw writeRefusal(done, { operation: op, fallback: 'wm_refused' });
  };
  await wmCommand('closeWindow', { id: 'chess' }).catch(reportError);
  // A shared launch: the process and its window in one write (proc-operation.mjs)
  await submitProcessWindow(fake(followed), update('proc-tree/pi', 'spawn', { pid: 'pi' }), { id: 'win-pi', title: 'pi' }, 'proc.spawn.pi').catch(reportError);
  await settle();
  assert.deepEqual(told, ['Closing a window', 'Open “pi”']);
  assert.deepEqual(reported, [], 'neither is told a second time');
  // Its message is still the refusal code, for callers that look at it
  const error = writeRefusal({ outcome: 'rejected', rejectionCode: 'wm:not_owner' });
  assert.deepEqual([error.message, error.outcome], ['wm:not_owner', 'rejected']);
  assert.equal(alreadyTold(error), false, 'a refusal of a write this tab did not follow is reported');
  assert.equal(alreadyTold(Error('network down')), false, 'other failures are still reported');
  // Typed input refused at once is its terminal's to tell, so its caller reports it
  const typed = await followed.submit({ updates: [update('proc-tree/pi', 'deliver', { pid: 'pi', data: 'x' })] });
  assert.equal(alreadyTold(writeRefusal(await typed.materialized(), { operation: typed })), false);
});

test('a refusal its caller expects is not told: closing a window whose process is someone else\'s ends in one quiet close', async () => {
  // Regression: the close tried to end the process too, was denied, closed the window alone, and
  // still toasted the denial it had handled
  const { session } = fakeSession(submission => submission.updates.some(u => u.command === 'signal')
    ? { materialized: { outcome: 'rejected', rejectionCode: 'proc:signal_denied' } }
    : { materialized: { outcome: 'accepted' }, finalized: { outcome: 'accepted' } });
  const told = [];
  const followed = followRefusals(session, { onRefused: refusal => told.push(refusal.code) });
  const denied = code => /denied|permission|unauthori[sz]ed/iu.test(code ?? '');
  // As page.mjs's closeWindowAndProcess does, through submitShared
  const submitShared = async (updates, { expected = null } = {}) => {
    const op = await followed.submit({ updates }, { expected });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw writeRefusal(done, { operation: op });
  };
  const closed = [];
  try {
    await submitShared([update('wm', 'closeWindow', { id: 'term' }), update('proc-tree/sh', 'signal', { pid: 'sh', signal: 'SIGKILL' })], { expected: denied });
  } catch (error) {
    assert.equal(denied(/** @type {Error} */ (error).message), true);
    assert.equal(alreadyTold(error), false, 'not told, so a caller that rethrows it still reports it');
    await submitShared([update('wm', 'closeWindow', { id: 'term' })]);
    closed.push('term');
  }
  await settle();
  assert.deepEqual(closed, ['term']);
  assert.deepEqual(told, [], 'the handled denial is no news');
  // An unexpected refusal of the same write is still told
  await followed.submit({ updates: [update('proc-tree/sh', 'signal', { pid: 'sh', signal: 'SIGKILL' })] }, { expected: code => code === 'other' });
  await settle();
  assert.deepEqual(told, ['proc:signal_denied']);
});
