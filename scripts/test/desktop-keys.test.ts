// The Desktop shortcut registry (docs/tutorial/templates/desktop/desktop-keys.ts): physical-key
// physical keys on a Mac, window-scoped keys first, and where focus goes when a window closes.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createShortcuts, registerDesktopKeys,
} from '../../docs/tutorial/templates/desktop/desktop-keys.ts';
import { fake } from './helpers/fake.ts';

interface PressOptions {
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  meta?: boolean;
  key?: string;
  target?: unknown;
}

// A keydown as a Mac or PC sends it: Option+Shift+M types 'Â' but its code is still KeyM.
const press = (code: string, { ctrl = false, alt = false, shift = false, meta = false, key = '?', target = null }: PressOptions = {}): KeyboardEvent & { stopped: boolean } => {
  const event = {
    code, key, ctrlKey: ctrl, altKey: alt, shiftKey: shift, metaKey: meta, target: target as EventTarget | null, repeat: false, isComposing: false,
    defaultPrevented: false, stopped: false,
    preventDefault() { event.defaultPrevented = true; },
    stopPropagation() { event.stopped = true; },
  };
  return fake<KeyboardEvent & { stopped: boolean }>(event); // partial: what the registry reads
};

interface FakeDomNode {
  parent: FakeDomNode | null;
  isConnected: boolean;
  contains(other: unknown): boolean;
  closest(): FakeDomNode | null;
}

// An element that contains its descendants, like the DOM.
const node = (parent: FakeDomNode | null = null, { editable = false } = {}): FakeDomNode => ({
  parent, isConnected: true,
  contains(other: unknown): boolean {
    for (let n = other as FakeDomNode | null; n; n = n.parent) if (n === this) return true;
    return false;
  },
  closest() { return editable ? this : null; },
});

test('Alt+digit switches windows on a Mac too, where Option+1 types ¡', () => {
  const keys = createShortcuts({ mac: true });
  const ran: number[] = [];
  registerDesktopKeys(keys, { 'window-1': () => ran.push(1), 'window-3': () => ran.push(3) });
  const event = press('Digit3', { alt: true, key: '£' });
  assert.equal(keys.handle(event), true);
  assert.deepEqual(ran, [3]);
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.stopped, true, 'consumed before a terminal sees it');
  // Alt+0 has no shortcut: the keystroke goes through untouched.
  const free = press('Digit0', { alt: true });
  assert.equal(keys.handle(free), false);
  assert.equal(free.defaultPrevented, false);
});

test('window keys work only inside their window, win over desktop keys, and may be plain keys', () => {
  const keys = createShortcuts({ mac: false });
  const page = node();
  const life = node(page), chess = node(page);
  const lifeCanvas = node(life), terminal = node(page, { editable: true });
  const ran: string[] = [];
  keys.register({ id: 'desk.next', keys: ['Alt+Shift+ArrowDown'], label: 'Next window', run: () => ran.push('desk') });
  keys.register({ id: 'life.step', keys: ['Alt+Shift+ArrowDown', 'Space'], label: 'Step', group: 'Game of Life', within: life as unknown as Element, run: () => ran.push('life') });
  keys.register({ id: 'chess.flip', keys: ['Space'], label: 'Flip the board', group: 'Chess', within: chess as unknown as Element, run: () => ran.push('chess') });
  keys.handle(press('ArrowDown', { alt: true, shift: true, target: lifeCanvas }));
  keys.handle(press('ArrowDown', { alt: true, shift: true, target: chess }));
  keys.handle(press('Space', { target: lifeCanvas }));
  keys.handle(press('Space', { target: chess }));
  assert.equal(keys.handle(press('Space', { target: terminal })), false, 'a plain key outside any window stays with the terminal');
  assert.deepEqual(ran, ['life', 'desk', 'life', 'chess']);
  // A closed window's keys stop.
  life.isConnected = false;
  keys.handle(press('Space', { target: lifeCanvas }));
  assert.deepEqual(ran, ['life', 'desk', 'life', 'chess']);
  // The help lists global keys and the focused window's keys only.
  life.isConnected = true;
  assert.deepEqual(keys.list({ focus: lifeCanvas as unknown as Element }).map(g => g.group), ['Desktop', 'Game of Life']);
  assert.deepEqual(keys.list({ focus: lifeCanvas as unknown as Element })[1].items[0].keys, ['Alt+Shift+↓', 'Space']);
});

test('desktop keys inside a text field or terminal still need their modifiers; `when` gates a key', () => {
  const keys = createShortcuts({ mac: false });
  const input = node(null, { editable: true });
  let open = false;
  const ran: string[] = [];
  keys.register({ id: 'help', keys: ['Alt+Shift+/'], label: 'Help', run: () => ran.push('help') });
  keys.register({ id: 'close-lobby', keys: ['Alt+Shift+L'], label: 'Leave lobby', when: () => open, run: () => ran.push('lobby') });
  assert.equal(keys.handle(press('Slash', { alt: true, shift: true, target: input })), true);
  assert.equal(keys.handle(press('KeyL', { alt: true, shift: true })), false);
  open = true;
  assert.equal(keys.handle(press('KeyL', { alt: true, shift: true })), true);
  assert.deepEqual(ran, ['help', 'lobby']);
  // An event something else already handled is left alone.
  const handled = press('Slash', { alt: true, shift: true });
  handled.preventDefault();
  assert.equal(keys.handle(handled), false);
});

test('a window closed from the keyboard hands focus on when the window manager removes it, unless something took it', async () => {
  // Regression: a shared window closes when the Shared VM agrees, after focus has fallen to the page
  const { refocusWhenGone, removeWindowAnimated } = await import('../../docs/tutorial/templates/desktop/desktop-a11y.ts');
  const body = { tagName: 'BODY' };
  const run = async ({ asked = true, id = 'terminal', focus = body, askedAt = 0, removedAt = 1_000 } = {}) => {
    let refocused = 0;
    let removed = false;
    const doc = { body, activeElement: body, documentElement: { dataset: { motion: 'reduce' } } };
    const el = { dataset: { winId: 'terminal' }, contains: () => false, remove: () => { removed = true; } };
    if (asked) refocusWhenGone(id, { now: askedAt });
    // Something may take focus while the close is on its way
    doc.activeElement = focus;
    removeWindowAnimated(fake<HTMLElement>(el), { doc: fake<Document>(doc), now: removedAt, refocus: () => { refocused++; } });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(removed);
    return refocused;
  };
  assert.equal(await run({}), 1, 'the window in front gets focus once the closed one has gone');
  assert.equal(await run({ focus: { tagName: 'INPUT' } }), 0, 'focus someone moved meanwhile stays where it is');
  assert.equal(await run({ asked: false }), 0, 'a window closed some other way leaves focus alone');
  assert.equal(await run({ id: 'files' }), 0, 'only the window closed from the keyboard');
  assert.equal(await run({ removedAt: 40_000 }), 0, 'a close the Shared VM never carried out is forgotten');
  // Asked once per close: removing the window again (a remount) asks nothing
  refocusWhenGone('terminal', { now: 0 });
  assert.equal(await run({ asked: false }), 1);
  assert.equal(await run({ asked: false }), 0);
});

test('reaching the taskbar on a phone focuses a button it shows, never an idle pin the layout hides', async () => {
  // Regression: Alt+Shift+T and "Skip to taskbar" took the first button in #window-tabs, the
  // Welcome pin, which a phone layout hides (display: none), so focus went nowhere
  const { miniDocument } = await import('./helpers/mini-dom.ts');
  const { focusTaskbar } = await import('../../docs/tutorial/templates/desktop/desktop-a11y.ts');
  const doc = miniDocument();
  const bar = Object.assign(doc.createElement('div'), { id: 'window-tabs' });
  const pins = doc.createElement('div');
  const hiddenByCss = (button: ReturnType<typeof doc.createElement>) =>
    Object.assign(button, { getClientRects: () => [], focus() { /* display: none takes no focus */ } });
  const welcome = hiddenByCss(doc.createElement('button'));
  const terminal = hiddenByCss(doc.createElement('button'));
  pins.append(welcome, terminal);
  const life = doc.createElement('button');
  life.className = 'wtab';
  const apps = Object.assign(doc.createElement('button'), { id: 'dock-toggle' });
  bar.append(pins, life);
  doc.body.append(apps, bar);
  focusTaskbar(doc as unknown as Document);
  assert.equal(doc.activeElement, life, 'the first button it shows');
  const chess = doc.createElement('button');
  chess.className = 'wtab active';
  bar.append(chess);
  focusTaskbar(doc as unknown as Document);
  assert.equal(doc.activeElement, chess, "the current window's button first");
  life.remove();
  chess.remove();
  focusTaskbar(doc as unknown as Document);
  assert.equal(doc.activeElement, apps, 'nothing shown: the Apps button');
});
