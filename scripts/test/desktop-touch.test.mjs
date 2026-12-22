// Phones and touch on the Desktop: the terminal key bar's bytes (key-bar.mjs), which must equal
// what a hardware keyboard sends through xterm, and the touch window manager's gestures and soft
// keyboard inset (touch-wm.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import { KEY_BAR_KEYS, ctrlChar, keySequence, modifyText } from '../../docs/tutorial/templates/desktop/key-bar.mjs';
import { focusesInput, keyboardInset, swipeDirection } from '../../docs/tutorial/templates/desktop/touch-wm.mjs';
import { fake } from './helpers/fake.mjs';

test('the bar has the keys a phone keyboard lacks, Ctrl-C included', () => {
  assert.deepEqual(KEY_BAR_KEYS.map(k => k.id), ['esc', 'tab', 'ctrl', 'alt', 'left', 'up', 'down', 'right', 'ctrl-c', 'pipe', 'tilde', 'slash', 'dash']);
  for (const key of KEY_BAR_KEYS) assert.ok(key.name.length > 2, key.id + ' has an accessible name');
});

test('each key sends what xterm sends for the same key', () => {
  assert.equal(keySequence('ctrl-c'), '\x03', 'Ctrl-C is ETX, which interrupts a job');
  assert.equal(keySequence('ctrl-c', { ctrl: true, alt: true }), '\x03');
  assert.equal(keySequence('esc'), '\x1b');
  assert.equal(keySequence('tab'), '\t');
  assert.deepEqual(['up', 'down', 'right', 'left'].map(id => keySequence(id)), ['\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D']);
  // Full-screen programs (nano, less) switch arrows to application mode.
  assert.deepEqual(['up', 'down', 'right', 'left'].map(id => keySequence(id, { appCursor: true })), ['\x1bOA', '\x1bOB', '\x1bOC', '\x1bOD']);
  assert.equal(keySequence('left', { ctrl: true }), '\x1b[1;5D');
  assert.equal(keySequence('right', { alt: true }), '\x1b[1;3C');
  assert.equal(keySequence('up', { ctrl: true, alt: true, appCursor: true }), '\x1b[1;7A');
  assert.equal(keySequence('esc', { alt: true }), '\x1b\x1b');
  assert.equal(keySequence('pipe'), '|');
  assert.equal(keySequence('pipe', { ctrl: true }), '\x1c');
  assert.equal(keySequence('slash', { ctrl: true }), '\x1f');
  assert.equal(keySequence('dash', { alt: true }), '\x1b-');
  assert.throws(() => keySequence('ctrl'), /Unknown key bar key/u);
});

test('Ctrl latched on the bar turns the next typed letter into its control code', () => {
  assert.equal(modifyText('c', { ctrl: true }), '\x03');
  assert.equal(modifyText('C', { ctrl: true }), '\x03');
  assert.equal(modifyText('d', { ctrl: true }), '\x04');
  assert.equal(modifyText('[', { ctrl: true }), '\x1b');
  assert.equal(modifyText(' ', { ctrl: true }), '\x00');
  assert.equal(modifyText('x', { alt: true }), '\x1bx');
  assert.equal(modifyText('ls', { ctrl: true }), '\x0cs', 'only the first character is modified');
  assert.equal(modifyText('q', {}), 'q');
  assert.equal(modifyText('', { ctrl: true }), '');
  assert.equal(ctrlChar('?'), '\x7f');
  assert.equal(ctrlChar('é'), 'é', 'no control code: the character itself');
});

test('a title-bar swipe switches windows only when it is long and mostly sideways', () => {
  assert.equal(swipeDirection(-90, 10), 'next');
  assert.equal(swipeDirection(120, -20), 'previous');
  assert.equal(swipeDirection(40, 0), null, 'too short');
  assert.equal(swipeDirection(-90, 60), null, 'too diagonal');
});

test('showing a window puts the caret in its terminal with a mouse or keyboard, never on a touch screen', () => {
  assert.equal(focusesInput(true), true, 'a desktop types into the terminal it switched to');
  assert.equal(focusesInput(false), false, 'a window not asked to take the caret');
  assert.equal(focusesInput(true, { touch: true }), false, 'a swipe or tab on a phone raises no keyboard and no key bar');
});

test('the soft keyboard inset: what iOS covers, nothing when the layout resizes or the page is zoomed', () => {
  assert.equal(keyboardInset({ height: 420, offsetTop: 0, scale: 1 }, 760), 340);
  assert.equal(keyboardInset({ height: 400, offsetTop: 20, scale: 1 }, 760), 340);
  assert.equal(keyboardInset({ height: 760, offsetTop: 0, scale: 1 }, 760), 0, 'Android resized the layout instead');
  assert.equal(keyboardInset({ height: 740, offsetTop: 0, scale: 1 }, 760), 0, 'small differences are not a keyboard');
  assert.equal(keyboardInset({ height: 380, offsetTop: 0, scale: 2 }, 760), 0, 'a pinch zoom is not a keyboard');
  assert.equal(keyboardInset({}, 760), 0);
});

test('a taskbar drop previews the chosen split only over a single wide pane', async () => {
  const { tileDropSide } = await import('../../docs/tutorial/templates/desktop/touch-wm.mjs');
  const pane = { left: 10, width: 1000 };
  assert.equal(tileDropSide(200, pane, '35%', true), 'left');
  assert.equal(tileDropSide(360, pane, '35%', true), 'right');
  assert.equal(tileDropSide(400, pane, '50%', true), 'left');
  assert.equal(tileDropSide(200, pane, '50%', false), '');
});

test('taskbar groups terminals across scopes and foreground jobs while keeping different apps separate', async () => {
  const { taskStacks } = await import('../../docs/tutorial/templates/desktop/task-stacks.mjs');
  const windows = [
    {id:'a',kind:'terminal',appName:'nano'}, {id:'b',kind:'gui',appName:'life'},
    {id:'c',kind:'terminal',isLocal:true}, {id:'d',kind:'gui',appName:'fifteen'},
    {id:'e',kind:'gui',appName:'life'},
  ];
  const stacks = taskStacks(windows);
  assert.deepEqual(stacks.map(group => group.map(w => w.id)), [['a','c'],['b','e'],['d']]);
  assert.deepEqual(taskStacks(windows.slice(0,1)), [[windows[0]]]);
  assert.deepEqual(taskStacks([]), []);
});

test('a phone swipe may start on a title-bar button: it switches windows and the button is not pressed', async () => {
  // Regression: a phone's title bar is mostly buttons (Share, ⋯, maximise, close) and a swipe that
  // began on one was ignored
  const { mountTouchWm } = await import('../../docs/tutorial/templates/desktop/touch-wm.mjs');
  const doc = new EventTarget();
  const desktop = new EventTarget();
  Object.assign(desktop, { querySelectorAll: () => [] });
  const pressed = [];
  const tab = (id, active) => ({ hidden: false, disabled: false, dataset: { tabWinId: id }, classList: { contains: c => c === 'active' && active },
    click() { const e = new Event('click', { cancelable: true }); doc.dispatchEvent(e); if (!e.defaultPrevented) pressed.push(id); } });
  const tabs = [tab('welcome', false), tab('terminal', true), tab('agent', false)];
  Object.assign(doc, { querySelectorAll: () => tabs });
  
  const win = { matchMedia: () => ({ matches: true }) };
  const source = { dataset: { winId: 'terminal' }, classList: { add() {}, remove() {} }, style: { setProperty() {}, removeProperty() {} } };
  const bar = { closest: s => (s === '.wm-window' ? source : null), setPointerCapture() {} };
  const maximise = { closest: s => (s === '.wm-titlebar' ? bar : s.includes('button') ? maximise : null) };
  const focused = [];
  mountTouchWm({ desktop: fake(desktop), swap() {}, focus: id => focused.push(id), doc: fake(doc), win: fake(win) });
  const pointer = (type, x) => Object.defineProperties(Object.assign(new Event(type), { pointerType: 'touch', isPrimary: true, pointerId: 1, clientX: x, clientY: 100 }),
    { target: { value: maximise } });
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
