// The Desktop shortcut registry (docs/tutorial/templates/desktop/desktop-keys.mjs): physical-key
// combos on every platform, one owner per key, no browser keys, no modifier-less global keys,
// window-scoped keys first, and the Desktop's own map.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DESKTOP_KEYS, comboOf, createShortcuts, keyLabel, parseCombo, registerDesktopKeys,
} from '../../docs/tutorial/templates/desktop/desktop-keys.mjs';

// A keydown as a Mac or PC sends it: Option+Shift+M types 'Â' but its code is still KeyM.
const press = (code, { ctrl = false, alt = false, shift = false, meta = false, key = '?', target = null } = {}) => {
  const event = { code, key, ctrlKey: ctrl, altKey: alt, shiftKey: shift, metaKey: meta, target, repeat: false, isComposing: false,
    defaultPrevented: false, stopped: false };
  event.preventDefault = () => { event.defaultPrevented = true; };
  event.stopPropagation = () => { event.stopped = true; };
  return event;
};
// An element that contains its descendants, like the DOM.
const node = (parent = null, { editable = false } = {}) => ({
  parent, isConnected: true,
  contains(other) { for (let n = other; n; n = n.parent) if (n === this) return true; return false; },
  closest() { return editable ? this : null; },
});

test('combos name physical keys, with Mod as ⌘ on a Mac and Ctrl elsewhere', () => {
  assert.equal(parseCombo('Alt+Shift+m', { mac: false }), 'Alt+Shift+KeyM');
  assert.equal(parseCombo('Shift+Alt+/', { mac: false }), 'Alt+Shift+Slash');
  assert.equal(parseCombo('Mod+K', { mac: true }), 'Meta+KeyK');
  assert.equal(parseCombo('Mod+K', { mac: false }), 'Ctrl+KeyK');
  assert.equal(parseCombo('Alt+3', { mac: true }), 'Alt+Digit3');
  assert.equal(comboOf(press('KeyM', { alt: true, shift: true, key: 'Â' })), 'Alt+Shift+KeyM');
  assert.equal(keyLabel('Alt+Shift+ArrowDown', { mac: false }), 'Alt+Shift+↓');
  assert.equal(keyLabel('Alt+Shift+M', { mac: true }), '⌥⇧M');
  assert.equal(keyLabel('Mod+K', { mac: true }), '⌘K');
  assert.throws(() => parseCombo('Hyper+K'), /Unknown modifier/u);
  assert.throws(() => parseCombo('Alt+'), /Bad combo/u);
});

test('Alt+digit switches windows on a Mac too, where Option+1 types ¡', () => {
  const keys = createShortcuts({ mac: true });
  const ran = [];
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

test('a key has one owner, browser keys and modifier-less global keys are refused', () => {
  const keys = createShortcuts({ mac: false });
  const off = keys.register({ id: 'a', keys: ['Alt+Shift+M'], label: 'Maximize', run() {} });
  assert.throws(() => keys.register({ id: 'b', keys: ['Shift+Alt+m'], label: 'Other', run() {} }), /Alt\+Shift\+M is already “Maximize” \(a\)/u);
  assert.throws(() => keys.register({ id: 'a', keys: ['Alt+Shift+N'], label: 'Again', run() {} }), /already registered/u);
  assert.throws(() => keys.register({ id: 'c', keys: ['Ctrl+W'], label: 'Close', run() {} }), /belongs to the browser/u);
  assert.throws(() => keys.register({ id: 'd', keys: ['Shift+X'], label: 'Typing', run() {} }), /needs Ctrl, Alt or ⌘/u);
  assert.throws(() => keys.register({ id: 'e', keys: ['Alt+X'], label: 'No run' }), /needs id, keys, label and run/u);
  // Unregistering frees the key.
  off();
  assert.doesNotThrow(() => keys.register({ id: 'b', keys: ['Alt+Shift+M'], label: 'Other', run() {} }));
});

test('window keys work only inside their window, win over desktop keys, and may be plain keys', () => {
  const keys = createShortcuts({ mac: false });
  const page = node();
  const life = node(page), chess = node(page);
  const lifeCanvas = node(life), terminal = node(page, { editable: true });
  const ran = [];
  keys.register({ id: 'desk.next', keys: ['Alt+Shift+ArrowDown'], label: 'Next window', run: () => ran.push('desk') });
  keys.register({ id: 'life.step', keys: ['Alt+Shift+ArrowDown', 'Space'], label: 'Step', group: 'Game of Life', within: life, run: () => ran.push('life') });
  keys.register({ id: 'chess.flip', keys: ['Space'], label: 'Flip the board', group: 'Chess', within: chess, run: () => ran.push('chess') });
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
  assert.deepEqual(keys.list({ focus: lifeCanvas }).map(g => g.group), ['Desktop', 'Game of Life']);
  assert.deepEqual(keys.list({ focus: lifeCanvas })[1].items[0].keys, ['Alt+Shift+↓', 'Space']);
});

test('desktop keys inside a text field or terminal still need their modifiers; `when` gates a key', () => {
  const keys = createShortcuts({ mac: false });
  const input = node(null, { editable: true });
  let open = false;
  const ran = [];
  keys.register({ id: 'help', keys: ['Alt+Shift+/'], label: 'Help', run: () => ran.push('help') });
  keys.register({ id: 'close-lobby', keys: ['Alt+Shift+L'], label: 'Leave lobby', when: () => open, run: () => ran.push('lobby') });
  assert.equal(keys.handle(press('Slash', { alt: true, shift: true, target: input })), true);
  assert.equal(keys.handle(press('KeyL', { alt: true, shift: true })), false);
  open = true;
  assert.equal(keys.handle(press('KeyL', { alt: true, shift: true })), true);
  assert.deepEqual(ran, ['help', 'lobby']);
  // An event something else already handled is left alone.
  const handled = press('Slash', { alt: true, shift: true });
  handled.defaultPrevented = true;
  assert.equal(keys.handle(handled), false);
});

test('the Desktop map: every key distinct, registered without conflicts, labelled for the help overlay', () => {
  const keys = createShortcuts({ mac: false });
  const ids = DESKTOP_KEYS.map(k => k.id);
  assert.equal(new Set(ids).size, ids.length);
  registerDesktopKeys(keys, Object.fromEntries(ids.map(id => [id, () => {}])));
  const shown = keys.list({ focus: null });
  assert.deepEqual(shown.map(g => g.group), ['Desktop', 'Windows']);
  assert.deepEqual(Object.fromEntries(shown.flatMap(g => g.items).map(i => [i.id, i.keys.join(' ')])), {
    palette: 'Ctrl+K', apps: 'Alt+Shift+A', help: 'Alt+Shift+/', taskbar: 'Alt+Shift+T', welcome: 'Alt+Shift+G',
    'window-next': 'Alt+Shift+↓', 'window-previous': 'Alt+Shift+↑', 'window-1': 'Alt+1',
    'window-left': 'Alt+Shift+←', 'window-right': 'Alt+Shift+→', 'split-narrower': 'Alt+Shift+−', 'split-wider': 'Alt+Shift+=',
    'window-maximize': 'Alt+Shift+M', 'window-minimize': 'Alt+Shift+H', 'window-close': 'Alt+Shift+W',
  });
  assert.equal(keyLabel('Mod+K', { mac: true }), '⌘K');
});

test('the Welcome guide: its key opens it with focus inside, and closing returns focus or falls back to its button', async () => {
  const { toggleWelcome, welcomeClosed } = await import('../../docs/tutorial/templates/desktop/desktop-a11y.mjs');
  const el = (id, extra = {}) => ({ id, isConnected: true, attrs: {}, focused: 0, hasAttribute(k) { return k in this.attrs; },
    setAttribute(k, v) { this.attrs[k] = v; }, focus() { this.focused++; doc.activeElement = this; }, ...extra });
  const body = el('body');
  const terminal = el('terminal');
  const welcome = el('welcome', { hidden: true, contains: node => node === welcome });
  const tour = el('open-tour', { click: () => { welcome.hidden = !welcome.hidden; if (welcome.hidden && doc.activeElement === welcome) doc.activeElement = body; } });
  const doc = { body, activeElement: terminal, getElementById: id => ({ welcome, 'open-tour': tour })[id] ?? null };
  assert.equal(toggleWelcome(doc), true);
  assert.equal(welcome.hidden, false);
  assert.equal(doc.activeElement, welcome, 'focus moves into the guide');
  assert.equal(welcome.attrs.tabindex, '-1');
  toggleWelcome(doc);
  welcomeClosed(doc);
  assert.equal(doc.activeElement, terminal, 'focus returns to the terminal');
  // Opened from its button and closed by Escape: focus goes back to the button, not <body>
  doc.activeElement = body;
  tour.click();
  doc.activeElement = welcome;
  tour.click();
  welcomeClosed(doc);
  assert.equal(doc.activeElement, tour);
  // Focus that is already somewhere else stays there
  tour.click(); tour.click();
  doc.activeElement = terminal;
  welcomeClosed(doc);
  assert.equal(doc.activeElement, terminal);
  assert.equal(toggleWelcome({ getElementById: () => null }), false, 'no guide on the page');
});
