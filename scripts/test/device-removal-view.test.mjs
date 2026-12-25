// Home's view of removing one's own device (docs/tutorial/shared/helpers/device-removal-view.mjs):
// what still has access and why, whose an entry is, and the lost device first after a recovery code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fake } from './helpers/fake.mjs';
import { miniDocument } from './helpers/mini-dom.mjs';

const doc = miniDocument();
Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
Object.defineProperty(globalThis, 'Node', { configurable: true, value: doc.createElement('div').constructor });
const { mountHomeListNote } = await import('../../docs/tutorial/shared/helpers/home-access.mjs');
const { mountDeviceRemovals } = await import('../../docs/tutorial/shared/helpers/device-removal-view.mjs');

const page = (/** @type {string} */ pageId, /** @type {object} */ more) => ({ pageId, url: `https://${pageId}.test/`, title: pageId, left: 0, ...more });
const removal = (/** @type {object} */ more) => ({ device: 'd'.repeat(64), label: 'Old laptop', startedAtMs: 1, running: false, home: { state: 'done' }, pages: [], others: [], done: false, everyBrowser: false, ...more });
const settled = () => new Promise(done => setTimeout(done, 5));

/** The view over a Home that answers with `state`; `answer` handles its other calls. */
async function mounted(/** @type {import('node:test').TestContext} */ t, /** @type {any} */ state, /** @type {(name: string, args: readonly any[]) => any} */ answer = () => null, onHomeRecovery = () => {}) {
  const root = /** @type {any} */ (doc.createElement('div'));
  /** @type {any[]} */
  const calls = [];
  const view = mountDeviceRemovals(fake({ root, onHomeRecovery, session: { extensions: { call: async (/** @type {string} */ name, /** @type {readonly any[]} */ args = []) => {
    if (name === 'homeRemoval.state') return state;
    calls.push([name, ...args]);
    return answer(name, args);
  } } } }));
  t.after(() => view.close());
  await settled();
  const press = async (/** @type {string} */ action) => { root.querySelector(`[data-action="${action}"]`).dispatchEvent(new Event('click')); await settled(); };
  return { root, view, calls, press, text: () => String(root.textContent) };
}

test('a page that did not answer keeps the device listed with the reason, and Try again finishes it', async t => {
  const open = removal({ pages: [page('notes', { state: 'done' }), page('shop', { state: 'open', reason: 'unreachable' })] });
  const state = { removals: [open], cameBack: false };
  const { text, press, calls, root } = await mounted(t, state, () => { state.removals = []; return removal({ done: true, pages: [page('notes', { state: 'done' }), page('shop', { state: 'done' })], others: [{ id: 'x', title: 'Their page', url: 'https://x.test/' }] }); });
  assert.match(text(), /Old laptop still has access.*Still has access to.*shop.*did not answer/su);
  assert.doesNotMatch(text(), /is removed/u);
  await press('removal-retry');
  assert.deepEqual(calls, [['homeRemoval.continue', 'd'.repeat(64), 'shop']]);
  assert.match(text(), /Old laptop is removed from Home and 2 pages.*Google or GitHub.*Their page/su);
  assert.equal(root.querySelector('[data-action="removal-new-code"]'), null, 'the code was not asked about: nothing to renew');
});

test('the same browser’s entries on several pages are one question', async t => {
  const entry = (/** @type {string} */ publicKey) => ({ publicKey, browser: 'b'.repeat(32), label: '', notedAtMs: 1 });
  const { root, press, calls } = await mounted(t, { cameBack: false, removals: [removal({ pages: [page('one', { state: 'open', reason: 'unclear', unclear: [entry('1'.repeat(64))] }), page('two', { state: 'open', reason: 'unclear', unclear: [entry('2'.repeat(64))] })] })] }, () => removal({}));
  assert.equal(root.querySelectorAll('[data-kind="unclear"]').length, 1);
  await press('removal-mine');
  assert.deepEqual(calls, [['homeRemoval.sort', 'd'.repeat(64), { mine: ['1'.repeat(64), '2'.repeat(64)] }]]);
});

test('back with a recovery code, removing the lost device comes first; Later leaves a note until it is settled', async t => {
  const state = { removals: [], cameBack: true }, member = (/** @type {object} */ more) => ({ subject: 'device', accountId: 'acct:me', label: 'Me', self: false, publicKey: /** @type {import('@chronolog/peer-session/log-service').LogApplicationSession['id']} */ ('e'.repeat(64)), ...more });
  const { view, text, press, calls, root } = await mounted(t, state, name => { if (name === 'homeRemoval.settled') state.cameBack = false; });
  view.update(fake({ members: [member({ self: true, publicKey: /** @type {import('@chronolog/peer-session/log-service').LogApplicationSession['id']} */ ('a'.repeat(64)) }), member({}), member({ accountId: 'acct:partner', publicKey: /** @type {import('@chronolog/peer-session/log-service').LogApplicationSession['id']} */ ('f'.repeat(64)) })] }));
  assert.match(text(), /Remove the lost device.*before anything else/su);
  assert.equal(root.querySelectorAll('[data-action="lost-remove"]').length, 1, 'the person’s own other device, nobody else’s');
  await press('lost-later');
  assert.match(text(), /can still do everything you can/u);
  await press('lost-none');
  assert.deepEqual(calls, [['homeRemoval.settled']]);
  assert.equal(root.hidden, true);
});

test('before a removal: could somebody else have the device, or the code? Yes stops the code and asks for a new one', async t => {
  const pid = (/** @type {string} */ s) => /** @type {import('@chronolog/peer-session/log-service').LogApplicationSession['id']} */ (s);
  const device = pid('d'.repeat(64)), stranger = pid('5'.repeat(64)), me = { subject: 'device', self: true, accountId: 'acct:me', label: 'Phone', publicKey: pid('a'.repeat(64)) };
  const members = [me, { ...me, self: false, label: 'Old laptop', publicKey: device }, { ...me, self: false, label: 'Unknown', publicKey: stranger }, { subject: 'keyring', self: false, publicKey: pid('c'.repeat(64)), scopes: ['keyring:recovery'] }];
  let made = 0, through = [{ publicKey: stranger, label: 'Unknown', atMs: 5 }];
  const { view, root, press, calls, text } = await mounted(t, { removals: [], cameBack: false }, name => (name === 'homeRemoval.code' ? { code: true, through } : removal({ done: true })), () => { made += 1; });
  view.update(fake({ phase: 'admitted', administrator: true, recovery: null, keyrings: [{ scope: 'recovery', publicKey: 'c'.repeat(64) }], members }));
  // Not now: nothing happens
  const none = view.start(device, 'Old laptop'); await settled();
  await press('code-cancel');
  assert.equal(await none, null);
  // Yes: said before, that the code stops at once
  const yes = view.start(device, 'Old laptop'); await settled();
  assert.match(text(), /Could somebody else have this device, or your code\?.*stops working at once.*Tick each one that isn’t yours/su);
  assert.doesNotMatch(text(), /your only device/u);
  root.querySelector('input').checked = true;
  await press('code-drop'); await yes;
  assert.deepEqual(calls.at(-1), ['homeRemoval.start', device, 'Old laptop', { dropCode: true, notMine: [stranger] }]);
  assert.equal(made, 1, 'the dialog for the next code');
  assert.match(text(), /Your old recovery code no longer works/u);
  // No: the removal as it was. With one device left it says what that means
  through = [];
  view.update(fake({ phase: 'admitted', administrator: true, recovery: null, keyrings: [{ scope: 'recovery', publicKey: 'c'.repeat(64) }], members: members.filter(m => m.publicKey !== stranger) }));
  const no = view.start(device, 'Old laptop'); await settled();
  assert.match(text(), /This will be your only device.*losing it means losing your pages/su);
  await press('code-keep'); await no;
  assert.deepEqual([calls.at(-1), made], [['homeRemoval.start', device, 'Old laptop'], 1]);
  // It came in with the code itself: the two go together
  through = [{ publicKey: device, label: 'Old laptop', atMs: 5 }];
  const both = view.start(device, 'Old laptop'); await settled();
  assert.equal(root.querySelector('[data-action="code-keep"]'), null);
  await press('code-cancel'); await both;
});

test('Home says that its list does not go out, what helps, and which pages lag; the note leaves once it goes out', async t => {
  /** @type {(message: object) => void} */
  let emit = () => {};
  let recovered = 0;
  /** @type {string[]} */
  const calls = [];
  const root = /** @type {any} */ (doc.createElement('div'));
  const view = mountHomeListNote(fake({ extensions: { subscribe: (/** @type {typeof emit} */ listener) => { emit = listener; return () => {}; }, call: async (/** @type {string} */ name) => { calls.push(name); return name === 'homeDelegation.behind' ? [{ pageId: 'shop' }] : null; } } }),
    fake({ root, document: /** @type {any} */ (doc), pages: () => [{ id: 'shop', title: 'The shop', url: 'https://shop.test/' }], onRecover: () => { recovered += 1; } }));
  t.after(() => view.close());
  await settled();
  assert.deepEqual([root.hidden, calls], [true, ['homeDelegation.failure']]);
  emit({ topic: 'homeList', failure: { code: 'VIEW_SIGNER_REQUIRED', message: 'x' } });
  assert.match(root.textContent, /Open Home once on the device you made it on.*has to be made anew/su);
  const press = async (/** @type {string} */ action) => { root.querySelector(`[data-action="${action}"]`).dispatchEvent(new Event('click')); await settled(); };
  await press('home-list-behind');
  assert.match(root.textContent, /The shop/u);
  await press('home-list-recover');
  assert.equal(recovered, 1);
  emit({ topic: 'homeList', failure: null });
  assert.equal(root.hidden, true);
});
