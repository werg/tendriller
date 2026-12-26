// What the Desktop does with writes the page refused: its toast and tray, each told once. They come
// from the page session (`refusedWrites`, refused-writes-everywhere.test.ts runs it on a real log).
import './helpers/public-sdk.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { submitProcessWindow, writeRefusal } from '../../docs/tutorial/shared/helpers/proc-operation.ts';
import { friendlyError } from '../../docs/tutorial/templates/desktop/friendly-failures.ts';
import { followRefusedWrites } from '../../session/refused-writes.ts';
import { fake } from './helpers/fake.ts';

import type { Args, Submission as DesktopSubmission, Update as DesktopUpdate } from '../../docs/tutorial/templates/desktop/refused-writes.ts';

const { alreadyTold, followRefusals, mountRefusals, refusalLog, refusalTrayLabel } = await import('../../docs/tutorial/templates/desktop/refused-writes.ts');

interface Verdict {
  outcome?: 'accepted' | 'rejected';
  rejectionCode?: string | null;
}
type TestUpdate = DesktopUpdate & {
  topic: string;
  command: string;
  input: { command: string; arguments: Args & Record<string, unknown> };
};
type TestSubmission = DesktopSubmission & {
  domain?: string;
  attest?: boolean;
  updates: TestUpdate[];
};
interface RefusalRecord {
  operationId: string;
  opId: string;
  domain: string;
  updates: TestUpdate[];
  code: string;
  late: boolean;
  final: boolean;
  rebased: unknown[];
  authorTimeMs: number;
}
interface FakeNode {
  tag: string;
  children: FakeNode[];
  dataset: Record<string, string>;
  textContent: string;
  hidden: boolean;
  onclick?: () => void;
  popoverTargetElement?: { open: boolean; matches: (selector: string) => boolean; hidePopover: () => void };
  setAttribute?: (name: string, value: string) => void;
  append(...c: FakeNode[]): void;
  replaceChildren(...c: FakeNode[]): void;
}

const update = (topic: string, command: string, args: Args & Record<string, unknown>): TestUpdate =>
  ({ topic, command, input: { command, arguments: args } });
const forkSubmission: TestSubmission = {
  domain: 'os',
  operationId: 'proc.fork.pi-fabc',
  attest: true,
  updates: [
    update('proc-tree/pi', 'fork', { pid: 'pi', childPid: 'pi-fabc' }),
    update('wm', 'openWindow', { id: 'win-pi-fabc', pid: 'pi-fabc', title: 'pi · fork' }),
  ],
};

type FollowRefusedPort = Parameters<typeof followRefusedWrites>[0];
type FollowRefusalsSession = Parameters<typeof followRefusals>[0];
type ToastHandle = ReturnType<typeof import('../../docs/tutorial/templates/desktop/desktop-design.ts').toast>;

// A page session whose writes fold here as `outcomes(submission)` says; a refused one is listed on
// the device, as Chronolog lists it, and `refuse(submission)` refuses one that stood here
function fakeSession(outcomes: (submission: TestSubmission) => Verdict = () => ({ outcome: 'accepted' })) {
  const listed = new Map<string, RefusalRecord>();
  const listeners = new Set<(event: { topic: string }) => void>();
  let n = 0;
  const changed = () => { for (const fn of listeners) fn({ topic: 'refusals' }); };
  const refuse = (submission: TestSubmission, code: string, late = true) => {
    const operationId = submission.operationId ?? `op-${++n}`;
    listed.set(operationId, {
      operationId,
      opId: 'f',
      domain: 'os',
      updates: submission.updates,
      code,
      late,
      final: true,
      rebased: [],
      authorTimeMs: 7,
    });
    changed();
  };
  const port = {
    refusals: async () => [...listed.values()],
    simulate: async (submission: TestSubmission) => ({ outcomes: [outcomes(submission)], states: {} }),
    async submit(submission: TestSubmission, options: unknown = undefined) {
      assert.equal(options, undefined, 'what the caller expects never reaches the page session');
      const operationId = submission.operationId ?? `op-${++n}`;
      const verdict = outcomes(submission);
      if (verdict.outcome === 'rejected') refuse({ ...submission, operationId }, verdict.rejectionCode ?? 'refused', false);
      return { id: operationId, operationId, materialized: async () => verdict };
    },
  };
  const { refusedWrites, noted } = followRefusedWrites(port as unknown as FollowRefusedPort, {
    call: async (name: string, [operationId]: string[]) => {
      assert.equal(name, 'refusals.dismiss');
      listed.delete(operationId);
      changed();
    },
    subscribe: (fn: (event: { topic: string }) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
  });
  const submit = async (submission: TestSubmission) => noted(await port.submit(submission));
  const session = {
    publicKeyHex: 'bob',
    refusedWrites,
    query: async (_topic: string, _input: unknown) => 'read',
    simulate: port.simulate,
    submit,
    command: async (name: string, args: Args & Record<string, unknown>, options?: Omit<TestSubmission, 'updates'>) =>
      submit({ ...options, updates: [update('wm', name, args)] }),
  };
  return { session: session as unknown as FollowRefusalsSession & typeof session, refuse, listed };
}

const settle = (ms = 20): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const rejected = (rejectionCode: string): Verdict => ({ outcome: 'rejected', rejectionCode });
const actions = { dismiss: () => {}, sendAgain: () => {} };
const fakeDocument = () => {
  const node = (tag: string): FakeNode => ({
    tag,
    children: [],
    dataset: {},
    textContent: '',
    hidden: false,
    append(...c) { this.children.push(...c); },
    replaceChildren(...c) { this.children = c; },
  });
  return { createElement: node, node };
};
// Deliberately partial DOM elements: only the members the tray touches
const element = (value: FakeNode): HTMLElement => value as unknown as HTMLElement;
const trayButton = (value: FakeNode): HTMLButtonElement => value as unknown as HTMLButtonElement;
/** A toast is shown and forgotten: nothing reads its handle. */
const shown = (): ToastHandle => ({} as ToastHandle);
const text = (node: FakeNode): string => [node.textContent, ...(node.children ?? []).map(text)].join(' ');

test('a fork this device showed and the page then refused is told once, with its reason, and stays in the tray until dismissed', async () => {
  const { session, refuse } = fakeSession();
  const log = refusalLog();
  const told: ReturnType<typeof log.list>[number][] = [];
  const followed = followRefusals(session, { explain: friendlyError, onRefused: refusal => { told.push(refusal); log.add(refusal); }, onGone: log.remove });
  const doc = fakeDocument();
  const button = doc.node('button');
  const count = doc.node('b');
  const list = doc.node('ul');
  const toasts: { message: string; options: unknown }[] = [];
  mountRefusals({
    log,
    dismiss: session.refusedWrites.dismiss,
    sendAgain: session.refusedWrites.sendAgain,
    button: trayButton(button),
    count: element(count),
    list: element(list),
    doc: fake(doc),
    toast: (message, options) => { toasts.push({ message, options }); return shown(); },
  });
  assert.equal(button.hidden, true, 'no refusal, no tray entry');

  await followed.submit(forkSubmission);
  assert.equal(await followed.query('proc-tree/pi', null), 'read', 'reads pass through');
  await settle();
  assert.deepEqual(told, [], 'nothing is told while the write stands here');
  refuse(forkSubmission, 'UNAUTHORIZED');
  await settle();
  assert.equal(told.length, 1, 'a write refused after this device showed it is told');
  assert.deepEqual(
    told.map(({ id, label, late, code, again }) => ({ id, label, late, code, again })),
    [{ id: 'proc.fork.pi-fabc', label: 'Fork “pi · fork”', late: true, code: 'UNAUTHORIZED', again: false }],
  );
  assert.equal(button.hidden, false, 'a refused write leaves a trace in the tray');
  assert.equal(count.textContent, '1');
  assert.match(text(list), /Fork “pi · fork”.*You may not make this change here\..*UNAUTHORIZED/su);
  assert.deepEqual(toasts, [{
    message: 'Fork “pi · fork” was refused. You may not make this change here.',
    options: { tone: 'danger', duration: 12_000 },
  }]);

  // Dismissed (here, or in another tab: the same news), it leaves the tray without a word
  await session.refusedWrites.dismiss('proc.fork.pi-fabc');
  await settle();
  assert.equal(button.hidden, true);
  assert.equal(toasts.length, 1);
});

test('what was refused before this page opened is in the tray, without a toast', async () => {
  const { session, refuse } = fakeSession();
  refuse({ operationId: 'wm.moveWindow.1', updates: [update('wm', 'moveWindow', { id: 'w' })] }, 'late');
  const log = refusalLog();
  const toasts: string[] = [];
  const doc = fakeDocument();
  mountRefusals({
    log,
    ...actions,
    button: trayButton(doc.node('button')),
    list: element(doc.node('ul')),
    doc: fake(doc),
    toast: message => { toasts.push(message); return shown(); },
  });
  followRefusals(session, { onRefused: log.add, onGone: log.remove });
  await settle(1_700);
  assert.deepEqual(log.list().map(r => [r.label, r.again]), [['Moving a window', true]]);
  assert.deepEqual(toasts, []);
});

test('a write refused as it folds is told in the OS\'s words; accepted, background and typed writes tell nothing', async () => {
  const { session, listed } = fakeSession(submission => (
    submission.operationId === 'proc.fork.denied'
      ? rejected('proc:fork_denied')
      : /^(wake|sim)\./u.test(submission.operationId ?? '') || submission.updates.every(u => u.command === 'deliver')
        ? rejected('proc:prompt_changed')
        : { outcome: 'accepted' }
  ));
  const told: { label: string; code: string; late: boolean; title: string }[] = [];
  const followed = followRefusals(session, { explain: friendlyError, onRefused: refusal => told.push(refusal) });
  await followed.submit({ ...forkSubmission, operationId: 'proc.fork.denied' });
  await followed.submit({ operationId: 'wake.pi.4', updates: [update('proc-tree/pi', 'step', { pid: 'pi' })] });
  await followed.submit({ operationId: 'sim.life.seg', updates: [update('wm', 'simSegment', { id: 'life' })] });
  await followed.submit({ operationId: 'typed.1', updates: [update('proc-tree/pi', 'deliver', { pid: 'pi', data: 'x' })] });
  await followed.submit({ ...forkSubmission, operationId: 'proc.fork.fine' });
  await settle();
  assert.deepEqual(
    told.map(r => [r.label, r.code, r.late, r.title]),
    [['Fork “pi · fork”', 'proc:fork_denied', false, 'You cannot copy this program.']],
    'only the refused fork is told here: due wake-ups, a simulation\'s clock and typed input are reported where they were made',
  );
  assert.deepEqual([...listed.keys()], ['proc.fork.denied', 'wake.pi.4', 'sim.life.seg'], 'its terminal told the typed input; background work stays for diagnostics');
});

test('a guest\'s kill of someone else\'s process is refused and told; its ^C is typed input the terminal reports', async () => {
  // Since Chronolog 48f5e9e1 the interrupt keys follow the deliver rule, so a guest who types into a
  // shared terminal interrupts it too; ending a process stays with its owner (roomProcessPermissions)
  const { session } = fakeSession(submission => {
    const { signal, immediate } = submission.updates[0].input.arguments;
    return signal === 'SIGINT' && !immediate ? { outcome: 'accepted' } : rejected('proc:signal_denied');
  });
  const told: { label: string; code: string; title: string }[] = [];
  const followed = followRefusals(session, { explain: friendlyError, onRefused: refusal => told.push(refusal) });
  const signal = (pid: string, name: string, extra: Record<string, unknown> = {}): TestSubmission =>
    ({ domain: 'os', updates: [update('proc-tree/pi', 'signal', { pid, signal: name, ...extra })] });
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
  const { session, refuse } = fakeSession(submission => (submission.operationId === 'now' ? rejected('proc:deliver_denied') : { outcome: 'accepted' }));
  const log = refusalLog();
  const followed = followRefusals(session, { explain: friendlyError, onRefused: log.add });
  const typed = (operationId: string): TestSubmission =>
    ({ domain: 'os', operationId, updates: [update('proc-tree/pi', 'deliver', { pid: 'pi', kind: 'stdin', data: operationId, step: true })] });
  await followed.submit(typed('now'));
  await followed.submit(typed('late'));
  await followed.submit(typed('fine'));
  refuse(typed('late'), 'proc:deliver_denied');
  await settle();
  assert.deepEqual(log.list().map(r => [r.label, r.code, r.late]), [['Typed input', 'proc:deliver_denied', true]], 'only the input refused after it showed is told');
});

test('the tray counter says what it counts, and Clear empties it without a toast', () => {
  assert.deepEqual(refusalTrayLabel(1), {
    label: '1 change refused: show which and why',
    title: '1 change refused by this page, so not applied anywhere. Click to see which and why.',
  });
  assert.match(refusalTrayLabel(3).label, /^3 changes refused/u);
  const log = refusalLog();
  const doc = fakeDocument();
  const attrs: Record<string, string> = {};
  // The popover the button opens (popovertarget): whatever its id, clearing closes it
  const pop = { open: true, matches: (selector: string) => selector === ':popover-open' && pop.open, hidePopover() { pop.open = false; } };
  const button: FakeNode = { ...doc.node('button'), popoverTargetElement: pop, setAttribute(name, value) { attrs[name] = value; } };
  const count = doc.node('b');
  const list = doc.node('ul');
  const clear = doc.node('button');
  const toasts: string[] = [];
  mountRefusals({
    log,
    ...actions,
    dismiss: log.remove,
    button: trayButton(button),
    count: element(count),
    list: element(list),
    clear: element(clear),
    doc: fake(doc),
    toast: message => { toasts.push(message); return shown(); },
  });
  log.add({ id: 'op-1', label: 'Open “Files”', late: false, title: 'Refused.', next: '', code: 'UNAUTHORIZED', text: 'Files', again: true, earlier: false });
  assert.deepEqual(list.children[0].children.at(-1)?.children.map(act => act.textContent), ['Send again', 'Copy', 'Dismiss']);
  assert.equal(button.hidden, false);
  assert.equal(attrs['aria-label'], '1 change refused: show which and why');
  clear.onclick?.();
  assert.equal(button.hidden, true, 'cleared: the tray entry goes');
  assert.equal(pop.open, false, 'and the emptied list with it');
  assert.equal(count.textContent, '0');
  assert.equal(toasts.length, 1, 'clearing tells nothing');
});

test('a refused desktop write is told once, by the tray: its caller\'s error, a command\'s or a launch\'s, is recognised as told', async () => {
  // Regression: closing someone else's window told the refusal twice (the tray's toast and the
  // close button's error report), and a refused shared launch did the same through processRefusal
  const { session } = fakeSession(submission => rejected(submission.updates.some(u => u.command === 'spawn') ? 'proc:spawn_denied' : 'wm:not_owner'));
  const told: string[] = [];
  const reported: string[] = [];
  const followed = followRefusals(session, { explain: friendlyError, onRefused: refusal => told.push(refusal.label) });
  const reportError = (error: unknown) => {
    if (!alreadyTold(error)) reported.push(error instanceof Error ? error.message : String(error));
  };
  // As page.mjs's wmCommand does
  const wmCommand = async (name: string, args: Record<string, unknown>) => {
    const op = await followed.command(name, args, { operationId: `wm.${name}.1` });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw writeRefusal(done, { operation: op, fallback: 'wm_refused' });
  };
  await wmCommand('closeWindow', { id: 'chess' }).catch(reportError);
  // A shared launch: the process and its window in one write (proc-operation.ts)
  await submitProcessWindow(fake<Parameters<typeof submitProcessWindow>[0]>(followed as unknown as Parameters<typeof submitProcessWindow>[0]), update('proc-tree/pi', 'spawn', { pid: 'pi' }), { id: 'win-pi', title: 'pi' }, 'proc.spawn.pi').catch(reportError);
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
  const { session } = fakeSession(submission => (
    submission.updates.some(u => u.command === 'signal')
      ? rejected('proc:signal_denied')
      : { outcome: 'accepted' }
  ));
  const told: string[] = [];
  const followed = followRefusals(session, { onRefused: refusal => told.push(refusal.code) });
  const denied = (code?: string | null): boolean => /denied|permission|unauthori[sz]ed/iu.test(code ?? '');
  // As page.mjs's closeWindowAndProcess does, through submitShared
  const submitWithExpected = followed.submit as (submission: { updates: TestUpdate[] }, options?: { expected?: ((code?: string | null) => boolean) | null }) => ReturnType<typeof followed.submit>;
  const submitShared = async (updates: TestUpdate[], { expected = null }: { expected?: ((code?: string | null) => boolean) | null } = {}) => {
    const op = await submitWithExpected({ updates }, { expected });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw writeRefusal(done, { operation: op });
  };
  const closed: string[] = [];
  try {
    await submitShared([update('wm', 'closeWindow', { id: 'term' }), update('proc-tree/sh', 'signal', { pid: 'sh', signal: 'SIGKILL' })], { expected: denied });
  } catch (error) {
    assert.equal(denied((error as Error).message), true);
    assert.equal(alreadyTold(error), false, 'not told, so a caller that rethrows it still reports it');
    await submitShared([update('wm', 'closeWindow', { id: 'term' })]);
    closed.push('term');
  }
  await settle();
  assert.deepEqual(closed, ['term']);
  assert.deepEqual(told, [], 'the handled denial is no news');
  // An unexpected refusal of the same write is still told
  await submitWithExpected({ updates: [update('proc-tree/sh', 'signal', { pid: 'sh', signal: 'SIGKILL' })] }, { expected: code => code === 'other' });
  await settle();
  assert.deepEqual(told, ['proc:signal_denied']);
});
