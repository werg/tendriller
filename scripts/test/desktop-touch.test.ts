// Phones and touch on the Desktop: the terminal key bar's bytes (key-bar.ts) and the title-bar swipe
// (touch-wm.ts).
import assert from 'node:assert/strict';
import test from 'node:test';
import { keySequence, modifyText } from '../../docs/tutorial/templates/desktop/key-bar.ts';
import { fake } from './helpers/fake.ts';

test('the key bar sends what xterm sends, and Ctrl latched on it applies to the next letter', () => {
  assert.equal(keySequence('ctrl-c'), '\x03', 'Ctrl-C is ETX, which interrupts a job');
  // Full-screen programs (nano, less) switch arrows to application mode.
  assert.equal(keySequence('up'), '\x1b[A');
  assert.equal(keySequence('up', { appCursor: true }), '\x1bOA');
  assert.equal(modifyText('d', { ctrl: true }), '\x04');
});

test('a phone swipe may start on a title-bar button: it switches windows and the button is not pressed', async () => {
  // Regression: a phone's title bar is mostly buttons (Share, ⋯, maximise, close) and a swipe that
  // began on one was ignored
  const { mountTouchWm } = await import('../../docs/tutorial/templates/desktop/touch-wm.ts');
  const doc = new EventTarget();
  const desktop = new EventTarget();
  Object.assign(desktop, { querySelectorAll: () => [] });
  const pressed: string[] = [];
  const tab = (id: string, active: boolean) => ({
    hidden: false, disabled: false, dataset: { tabWinId: id }, classList: { contains: (c: string) => c === 'active' && active },
    click() { const e = new Event('click', { cancelable: true }); doc.dispatchEvent(e); if (!e.defaultPrevented) pressed.push(id); },
  });
  const tabs = [tab('welcome', false), tab('terminal', true), tab('agent', false)];
  Object.assign(doc, { querySelectorAll: () => tabs });

  const win = { matchMedia: () => ({ matches: true }) };
  const source = { dataset: { winId: 'terminal' }, classList: { add() {}, remove() {} }, style: { setProperty() {}, removeProperty() {} } };
  const bar = { closest: (s: string) => (s === '.wm-window' ? source : null), setPointerCapture() {} };
  const maximise: { closest: (s: string) => unknown } = {
    closest: (s: string) => (s === '.wm-titlebar' ? bar : s.includes('button') ? maximise : null),
  };
  const focused: string[] = [];
  mountTouchWm({ desktop: fake(desktop), swap() {}, focus: id => focused.push(id), doc: fake(doc), win: fake(win) });
  const pointer = (type: string, x: number) => Object.defineProperties(
    Object.assign(new Event(type), { pointerType: 'touch', isPrimary: true, pointerId: 1, clientX: x, clientY: 100 }),
    { target: { value: maximise } },
  );
  desktop.dispatchEvent(pointer('pointerdown', 300));
  desktop.dispatchEvent(pointer('pointermove', 200));
  desktop.dispatchEvent(pointer('pointerup', 100));
  // It focuses the window, never clicks its button: a stacked button (two terminals) opens a menu
  assert.deepEqual(focused, ['agent'], 'the swipe went to the next window, never to Welcome');
  assert.deepEqual(pressed, [], 'no taskbar button is pressed');
  // The click the browser sends after the swipe, to the button it started on, is swallowed
  const late = new Event('click', { cancelable: true });
  doc.dispatchEvent(late);
  assert.equal(late.defaultPrevented, true, 'maximise is not pressed by a swipe');
  await new Promise(resolve => setTimeout(resolve, 350));
  const tap = new Event('click', { cancelable: true });
  doc.dispatchEvent(tap);
  assert.equal(tap.defaultPrevented, false, 'a later tap presses buttons again');
});
