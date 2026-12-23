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
async function mounted(/** @type {import('node:test').TestContext} */ t, /** @type {any} */ state, /** @type {(name: string, args: readonly any[]) => any} */ answer = () => null) {
  const root = /** @type {any} */ (doc.createElement('div'));
  /** @type {any[]} */
  const calls = [];
  const view = mountDeviceRemovals(fake({ root, onHomeRecovery: () => {}, session: { extensions: { call: async (/** @type {string} */ name, /** @type {readonly any[]} */ args = []) => {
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
  assert.ok(root.querySelector('[data-action="removal-new-code"]'), 'and a new recovery code is offered');
});

test('the same browser’s entries on several pages are one question', async t => {
  const entry = (/** @type {string} */ publicKey) => ({ publicKey, browser: 'b'.repeat(32), label: '', notedAtMs: 1 });
  const { root, press, calls } = await mounted(t, { cameBack: false, removals: [removal({ pages: [page('one', { state: 'open', reason: 'unclear', unclear: [entry('1'.repeat(64))] }), page('two', { state: 'open', reason: 'unclear', unclear: [entry('2'.repeat(64))] })] })] }, () => removal({}));
  assert.equal(root.querySelectorAll('[data-kind="unclear"]').length, 1);
  await press('removal-mine');
  assert.deepEqual(calls, [['homeRemoval.sort', 'd'.repeat(64), { mine: ['1'.repeat(64), '2'.repeat(64)] }]]);
});

test('back with a recovery code, removing the lost device comes first; Later leaves a note until it is settled', async t => {
  const state = { removals: [], cameBack: true }, member = (/** @type {object} */ more) => ({ subject: 'device', accountId: 'acct:me', label: 'Me', self: false, publicKey: 'e'.repeat(64), ...more });
  const { view, text, press, calls, root } = await mounted(t, state, name => { if (name === 'homeRemoval.settled') state.cameBack = false; });
  view.update(fake({ members: [member({ self: true, publicKey: 'a'.repeat(64) }), member({}), member({ accountId: 'acct:partner', publicKey: 'f'.repeat(64) })] }));
  assert.match(text(), /Remove the lost device.*before anything else/su);
  assert.equal(root.querySelectorAll('[data-action="lost-remove"]').length, 1, 'the person’s own other device, nobody else’s');
  await press('lost-later');
  assert.match(text(), /can still do everything you can/u);
  await press('lost-none');
  assert.deepEqual(calls, [['homeRemoval.settled']]);
  assert.equal(root.hidden, true);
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
