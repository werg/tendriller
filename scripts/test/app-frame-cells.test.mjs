// Cell links between the Desktop and an app's frame (chronolog-desktop/1): the Desktop asks the
// app to reveal a cell and hears whether it found it, and the app asks the Desktop for a link.
// The frame's DOM is faked; the messages travel over a real MessageChannel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fake } from './helpers/fake.mjs';

const listeners = [];
const frames = [];
Object.assign(globalThis, { window: { addEventListener: (type, fn) => type === 'message' && listeners.push(fn), removeEventListener: (_type, fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); } } });
if (!globalThis.location) Object.assign(globalThis, { location: { origin: 'https://desktop.test' } });
Object.assign(globalThis, { MutationObserver: class { observe() {} disconnect() {} } });
Object.assign(globalThis, { document: {
  documentElement: { dataset: {} },
  createElement() {
    const frame = { dataset: {}, style: {}, attributes: {}, contentWindow: {}, addEventListener() {}, setAttribute(k, v) { this.attributes[k] = v; }, remove() {} };
    frames.push(frame);
    return frame;
  },
} });
const { createAppFrame, validPart } = await import('../../docs/tutorial/templates/desktop/app-frame.mjs');

const tick = () => new Promise(resolve => setTimeout(resolve, 50));
function open(t, callbacks = {}) {
  const view = createAppFrame(/** @type {HTMLElement} */ (fake({ append() {} })), /* partial container */ { title: 'Notebook', document: '<!doctype html>' }, 'b1', '/', { navigate() {}, ready() {}, changed() {}, focus() {}, ...callbacks });
  const frame = frames.at(-1);
  const { protocol, token } = JSON.parse(frame.name);
  // The app's side: its document says hello with its port, as bridge.mjs does
  const connect = () => {
    const channel = new MessageChannel();
    const got = [];
    channel.port2.onmessage = ({ data }) => got.push(data);
    t.after(() => { channel.port1.close(); channel.port2.close(); });
    for (const fn of [...listeners]) fn({ source: frame.contentWindow, origin: 'null', data: { protocol, token, type: 'hello' }, ports: [channel.port1] });
    return { app: channel.port2, got };
  };
  t.after(() => view.destroy());
  return { view, connect };
}
// An answer that never comes fails the test at once rather than after the frame's 15 s
const within = (promise, ms = 5_000) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(Error('no answer')), ms).unref())]);

test('a reveal waits for the app\'s document, reaches it once, and resolves with what the app found', async t => {
  const { view, connect } = open(t);
  const asked = view.reveal('total');
  const { app, got } = connect();
  await tick();
  assert.deepEqual(got.filter(m => m.type === 'reveal'), [{ type: 'reveal', cell: 'total' }], 'a reveal asked before the document is sent when it connects');
  // An answer for another cell does not settle it
  app.postMessage({ type: 'revealed', cell: 'other', found: false });
  app.postMessage({ type: 'revealed', cell: 'total', found: true });
  assert.equal(await within(asked), true);
  // The nearest refusal: the app does not have the cell
  const missing = view.reveal(7);
  await tick();
  app.postMessage({ type: 'revealed', cell: 7, found: false });
  assert.equal(await within(missing), false);
  // Not a part a link can name: never sent
  assert.equal(await view.reveal('../x'), false);
  await tick();
  assert.equal(got.filter(m => m.type === 'reveal').length, 2);
  // A later reveal replaces an unanswered one; closing the window answers false
  const first = view.reveal(1);
  const second = view.reveal(2);
  assert.equal(await within(first), false, 'a later reveal answers the one it replaces');
  view.destroy();
  assert.equal(await within(second), false, 'closing the window answers a pending reveal');
});

test('the app asks for a link to a cell and the Desktop hears only a part a link can name', async t => {
  const links = [];
  const { connect } = open(t, { link: cell => links.push(cell) });
  const { app } = connect();
  app.postMessage({ type: 'link', cell: 'total' });
  app.postMessage({ type: 'link', cell: 3 });
  app.postMessage({ type: 'link', cell: 'a b' });
  app.postMessage({ type: 'link', cell: -1 });
  await tick();
  assert.deepEqual(links, ['total', 3]);
  assert.deepEqual([validPart(0), validPart('x_-9'), validPart(1.5), validPart('x'.repeat(65))], [true, true, false, false]);
});

test('restore progress extends only the active restore deadline', async t => {
  const { view, connect } = open(t);
  const { app, got } = connect();
  const turn = () => new Promise(resolve => setImmediate(resolve));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reply = view.request('restore', new Uint8Array([1]));
  const save = assert.rejects(view.request('save'), /did not finish/);
  await turn();
  await turn();
  const restore = got.find(m => m.type === 'restore');
  const write = got.find(m => m.type === 'save');
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(20000);
    for (const { id } of [restore, write]) app.postMessage({ type: 'restore-progress', id });
    await turn();
    await turn();
  }
  app.postMessage({ id: restore.id, restored: true });
  assert.equal((await reply).restored, true);
  await save;
});

test('iframe pointer messages map to .wm-body coordinates and relay via app-presence', async t => {
  const events = [];
  const { view } = open(t);
  const frame = frames.at(-1);
  assert.match(frame.srcdoc, /type: 'pointer'/, 'app-frame injects pointer relay into srcdoc');
  frame.dispatchEvent = ev => events.push(ev.detail);
  frame.getBoundingClientRect = () => ({ left: 100, top: 200, width: 400, height: 200 });
  frame.closest = sel => (sel === '.wm-body' ? { getBoundingClientRect: () => ({ left: 100, top: 160, width: 400, height: 240 }) } : null);
  const { protocol, token } = JSON.parse(frame.name);
  // Center of iframe (y = 200 + 100 = 300) is (300 - 160) / 240 = 0.583 of .wm-body
  for (const fn of [...listeners]) fn({ source: frame.contentWindow, origin: 'null', data: { protocol, token, type: 'pointer', at: [0.5, 0.5] }, ports: [] });
  for (const fn of [...listeners]) fn({ source: frame.contentWindow, origin: 'null', data: { protocol, token, type: 'pointer', at: [2, -1] }, ports: [] });
  for (const fn of [...listeners]) fn({ source: frame.contentWindow, origin: 'null', data: { protocol, token, type: 'pointer', at: null }, ports: [] });
  assert.deepEqual(events, [
    { at: [0.5, 0.583], surface: 'body' },
    { at: null, surface: 'body' },
  ]);
  void view;
});
