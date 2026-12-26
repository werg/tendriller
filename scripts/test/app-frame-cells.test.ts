// Cell links between the Desktop and an app's frame (chronolog-desktop/1): the Desktop asks the
// app to reveal a cell and hears whether it found it, and the app asks the Desktop for a link.
// The frame's DOM is faked; the messages travel over a real MessageChannel.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { fake } from './helpers/fake.ts';

interface FakeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface FakeFrameElement {
  dataset: Record<string, string>;
  style: Record<string, string>;
  attributes: Record<string, string>;
  name?: string;
  contentWindow: Record<string, unknown>;
  addEventListener(): void;
  setAttribute(k: string, v: string): void;
  remove(): void;
  dispatchEvent?: (ev: CustomEvent) => void;
  getBoundingClientRect?: () => FakeRect;
  closest?: (sel: string) => { getBoundingClientRect(): FakeRect } | null;
}

interface MessageEventLike {
  source: unknown;
  origin: string;
  data: Record<string, unknown>;
  ports: MessagePort[];
}

const listeners: Array<(event: MessageEventLike) => void> = [];
const frames: FakeFrameElement[] = [];

Object.assign(globalThis, {
  window: {
    addEventListener: (type: string, fn: (event: MessageEventLike) => void) => {
      if (type === 'message') listeners.push(fn);
    },
    removeEventListener: (_type: string, fn: (event: MessageEventLike) => void) => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
  },
});
if (!globalThis.location) Object.assign(globalThis, { location: { origin: 'https://desktop.test' } });
Object.assign(globalThis, { MutationObserver: class { observe(): void {} disconnect(): void {} } });
Object.assign(globalThis, {
  document: {
    documentElement: { dataset: {} },
    createElement(): FakeFrameElement {
      const frame: FakeFrameElement = {
        dataset: {},
        style: {},
        attributes: {},
        contentWindow: {},
        addEventListener() {},
        setAttribute(k: string, v: string) { this.attributes[k] = v; },
        remove() {},
      };
      frames.push(frame);
      return frame;
    },
  },
});

import type { FrameCallbacks } from '../../docs/tutorial/templates/desktop/app-frame.ts';
const { createAppFrame } = await import('../../docs/tutorial/templates/desktop/app-frame.ts');

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

function open(t: TestContext, callbacks: Partial<FrameCallbacks> = {}) {
  const view = createAppFrame(
    fake<HTMLElement>({ append() {} }),
    { title: 'Notebook', document: '<!doctype html>' },
    'b1',
    '/',
    { navigate() {}, ready() {}, changed() {}, focus() {}, ...callbacks },
  );
  const frame = frames.at(-1) as FakeFrameElement;
  const { protocol, token } = JSON.parse(frame.name ?? '{}') as { protocol: string; token: string };
  // The app's side: its document says hello with its port, as bridge.mjs does
  const connect = () => {
    const channel = new MessageChannel();
    const got: Array<Record<string, unknown>> = [];
    channel.port2.onmessage = ({ data }: MessageEvent<Record<string, unknown>>) => got.push(data);
    t.after(() => { channel.port1.close(); channel.port2.close(); });
    for (const fn of [...listeners]) {
      fn({ source: frame.contentWindow, origin: 'null', data: { protocol, token, type: 'hello' }, ports: [channel.port1] });
    }
    return { app: channel.port2, got };
  };
  t.after(() => view.destroy());
  return { view, connect };
}

// An answer that never comes fails the test at once rather than after the frame's 15 s
const within = <T>(promise: Promise<T>, ms = 5_000): Promise<T> =>
  Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(Error('no answer')), ms).unref())]);

test("a reveal waits for the app's document, reaches it once, and resolves with what the app found", async (t) => {
  const { view, connect } = open(t);
  const asked = view.reveal('total');
  const { app, got } = connect();
  await tick();
  assert.deepEqual(got.filter((m) => m.type === 'reveal'), [{ type: 'reveal', cell: 'total' }], 'a reveal asked before the document is sent when it connects');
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
  assert.equal(got.filter((m) => m.type === 'reveal').length, 2);
  // A later reveal replaces an unanswered one; closing the window answers false
  const first = view.reveal(1);
  const second = view.reveal(2);
  assert.equal(await within(first), false, 'a later reveal answers the one it replaces');
  view.destroy();
  assert.equal(await within(second), false, 'closing the window answers a pending reveal');
});

test('the app asks for a link to a cell and the Desktop hears only a part a link can name', async (t) => {
  const links: Array<string | number> = [];
  const { connect } = open(t, { link: (cell: string | number) => links.push(cell) });
  const { app } = connect();
  app.postMessage({ type: 'link', cell: 'total' });
  app.postMessage({ type: 'link', cell: 3 });
  app.postMessage({ type: 'link', cell: 'a b' });
  app.postMessage({ type: 'link', cell: -1 });
  await tick();
  assert.deepEqual(links, ['total', 3]);
});

test('restore progress extends only the active restore deadline', async (t) => {
  const { view, connect } = open(t);
  const { app, got } = connect();
  const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reply = view.request('restore', new Uint8Array([1]));
  const save = assert.rejects(view.request('save'), /did not finish/);
  await turn();
  await turn();
  const restore = got.find((m) => m.type === 'restore') as { id: unknown };
  const write = got.find((m) => m.type === 'save') as { id: unknown };
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(20000);
    for (const { id } of [restore, write]) app.postMessage({ type: 'restore-progress', id });
    await turn();
    await turn();
  }
  app.postMessage({ id: restore.id, restored: true });
  assert.equal(((await reply) as { restored?: boolean }).restored, true);
  await save;
});

test('iframe pointer messages map to .wm-body coordinates and relay via app-presence', async (t) => {
  const events: unknown[] = [];
  const { view } = open(t);
  const frame = frames.at(-1) as FakeFrameElement;
  frame.dispatchEvent = (ev: CustomEvent) => events.push(ev.detail);
  frame.getBoundingClientRect = () => ({ left: 100, top: 200, width: 400, height: 200 });
  frame.closest = (sel: string) => (sel === '.wm-body' ? { getBoundingClientRect: () => ({ left: 100, top: 160, width: 400, height: 240 }) } : null);
  const { protocol, token } = JSON.parse(frame.name ?? '{}') as { protocol: string; token: string };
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
