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
/** @type {(parent?: any, options?: { editable?: boolean }) => any} */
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
  /** @returns {any} */
  const el = (id, extra = {}) => ({ id, isConnected: true, attrs: {}, focused: 0, hasAttribute(k) { return k in this.attrs; },
    setAttribute(k, v) { this.attrs[k] = v; }, focus() { this.focused++; doc.activeElement = this; }, ...extra });
  const body = el('body');
  const terminal = el('terminal');
  const welcome = el('welcome', { hidden: true, contains: node => node === welcome });
  const tour = el('open-tour', { click: () => { welcome.hidden = !welcome.hidden; if (welcome.hidden && doc.activeElement === welcome) doc.activeElement = body; } });
  /** @type {any} */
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
  assert.equal(toggleWelcome(/** @type {any} */ ({ getElementById: () => null })), false, 'no guide on the page');
});

test('arrow keys move along a row or a column of items, wrapping, and other keys move nothing', async () => {
  const { rovingTarget } = await import('../../docs/tutorial/templates/desktop/desktop-a11y.mjs');
  // Settings tabs: a row of two
  assert.equal(rovingTarget('ArrowRight', 0, 2), 1);
  assert.equal(rovingTarget('ArrowRight', 1, 2), 0);
  assert.equal(rovingTarget('ArrowLeft', 0, 2), 1);
  assert.equal(rovingTarget('Home', 1, 2), 0);
  assert.equal(rovingTarget('End', 0, 2), 1);
  // A row ignores Up and Down; a menu (column) ignores Left and Right
  assert.equal(rovingTarget('ArrowDown', 0, 2), null);
  assert.equal(rovingTarget('ArrowRight', 0, 5, { orientation: 'vertical' }), null);
  assert.equal(rovingTarget('ArrowDown', 4, 5, { orientation: 'vertical' }), 0);
  assert.equal(rovingTarget('ArrowUp', 0, 5, { orientation: 'vertical' }), 4);
  // Nothing focused yet: Down enters at the top, Up at the bottom
  assert.equal(rovingTarget('ArrowDown', -1, 5, { orientation: 'vertical' }), 0);
  assert.equal(rovingTarget('ArrowUp', -1, 5, { orientation: 'vertical' }), 4);
  assert.equal(rovingTarget('Enter', 0, 5), null);
  assert.equal(rovingTarget('ArrowRight', 0, 0), null);
});

test('a status-bar popover sits under its trigger but never leaves a narrow view', async () => {
  const { popoverRight } = await import('../../docs/tutorial/templates/desktop/desktop-a11y.mjs');
  // Wide view: right edges aligned under the gear (trigger right edge 1180 of 1280)
  assert.equal(popoverRight({ viewport: 1280, triggerRight: 1180, width: 364 }), 92);
  // Phone (360 px): the session chip sits left of the middle; the popover would start at -236 px,
  // so it moves to 8 px from the right, its left edge 8 px inside the view
  const right = popoverRight({ viewport: 360, triggerRight: 100, width: 344 });
  assert.equal(right, 8);
  assert.equal(360 - right - 344, 8);
  // Tablet (768 px): fits under the trigger
  assert.equal(popoverRight({ viewport: 768, triggerRight: 600, width: 364 }), 160);
  // A hidden trigger (zero rect): the right edge
  assert.equal(popoverRight({ viewport: 768, triggerRight: 0, width: 364 }), 8);
  assert.equal(popoverRight({ viewport: 768, triggerRight: NaN, width: 364 }), 8);
});

test('a status-bar popover: its triggers say open or closed, focus moves in on open and back on close', async () => {
  const { mountStatusPopovers } = await import('../../docs/tutorial/templates/desktop/desktop-a11y.mjs');
  /** @type {any} */ (globalThis).CSS ??= { escape: text => String(text) };
  /** @type {any} */
  const doc = { body: { tag: 'body' }, activeElement: null };
  const element = (name, { inside = null, haspopup = false } = {}) => {
    const attrs = new Map(haspopup ? [['aria-haspopup', 'dialog']] : []);
    return {
      name, inside, dataset: {}, tabIndex: 0, disabled: false, isConnected: true, listeners: {},
      setAttribute(key, value) { attrs.set(key, String(value)); },
      getAttribute: key => attrs.get(key) ?? null,
      hasAttribute: key => attrs.has(key),
      matches(selector) { return selector === '[aria-haspopup]' ? attrs.has('aria-haspopup') : false; },
      closest: () => null,
      getClientRects: () => [{}],
      addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
      focus() { doc.activeElement = this; },
    };
  };
  const pop = element('pop');
  pop.id = 'people-pop';
  const first = element('share', { inside: pop });
  pop.contains = node => node === pop || node?.inside === pop;
  pop.querySelectorAll = () => [first];
  const chip = element('chip');
  doc.querySelectorAll = selector => (selector.startsWith('.sb-pop') ? [pop] : selector === '[popovertarget="people-pop"]' ? [chip] : []);
  const fire = (type, newState) => { for (const fn of pop.listeners[type] ?? []) fn({ newState }); };

  mountStatusPopovers(doc);
  assert.equal(pop.getAttribute('role'), 'dialog');
  assert.equal(chip.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(chip.getAttribute('aria-expanded'), 'false');

  // Opened from its chip with the keyboard: expanded, and focus on the popover's first button
  chip.focus();
  fire('beforetoggle', 'open');
  fire('toggle', 'open');
  assert.equal(chip.getAttribute('aria-expanded'), 'true');
  assert.equal(doc.activeElement, first);
  // Closed from script (an item hid it) with focus inside: focus goes back to the chip
  fire('beforetoggle', 'closed');
  fire('toggle', 'closed');
  assert.equal(chip.getAttribute('aria-expanded'), 'false');
  assert.equal(doc.activeElement, chip);

  // Opened from another button (the desktop name): that button is expanded too; focus that moved
  // on to something else (a dialog the item opened) stays there when the popover closes
  const name = element('desktop-name', { haspopup: true });
  name.focus();
  fire('beforetoggle', 'open');
  fire('toggle', 'open');
  assert.equal(name.getAttribute('aria-expanded'), 'true');
  const dialogButton = element('dialog-button');
  dialogButton.focus();
  fire('beforetoggle', 'closed');
  fire('toggle', 'closed');
  assert.equal(name.getAttribute('aria-expanded'), 'false');
  assert.equal(doc.activeElement, dialogButton);

  // Opened from a menu item that has since hidden, closed with focus inside: the chip takes focus
  const item = element('menu-item', { haspopup: false });
  item.focus();
  fire('beforetoggle', 'open');
  fire('toggle', 'open');
  item.getClientRects = () => [];
  fire('beforetoggle', 'closed');
  fire('toggle', 'closed');
  assert.equal(doc.activeElement, chip);
});

test('a window closed from the keyboard hands focus on when the window manager removes it, unless something took it', async () => {
  // Regression: a shared window closes when the Shared VM agrees, after focus has fallen to the page
  const { refocusWhenGone, removeWindowAnimated } = await import('../../docs/tutorial/templates/desktop/desktop-a11y.mjs');
  const body = { tag: 'body' };
  const run = async ({ asked = true, id = 'terminal', focus = body, askedAt = 0, removedAt = 1_000 }) => {
    let refocused = 0, removed = false;
    /** @type {any} */
    const doc = { body, activeElement: body, documentElement: { dataset: { motion: 'reduce' } } };
    const el = { dataset: { winId: 'terminal' }, contains: () => false, remove: () => { removed = true; } };
    if (asked) refocusWhenGone(id, { now: askedAt });
    // Something may take focus while the close is on its way
    doc.activeElement = focus;
    removeWindowAnimated(el, { doc, now: removedAt, refocus: () => { refocused++; } });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(removed);
    return refocused;
  };
  assert.equal(await run({}), 1, 'the window in front gets focus once the closed one has gone');
  assert.equal(await run({ focus: { tag: 'input' } }), 0, 'focus someone moved meanwhile stays where it is');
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
  const { miniDocument } = await import('./helpers/mini-dom.mjs');
  const { focusTaskbar } = await import('../../docs/tutorial/templates/desktop/desktop-a11y.mjs');
  const doc = /** @type {any} */ (miniDocument());
  const bar = Object.assign(doc.createElement('div'), { id: 'window-tabs' });
  const pins = doc.createElement('div');
  const hiddenByCss = button => Object.assign(button, { getClientRects: () => [], focus() { /* display: none takes no focus */ } });
  const welcome = hiddenByCss(doc.createElement('button'));
  const terminal = hiddenByCss(doc.createElement('button'));
  pins.append(welcome, terminal);
  const life = doc.createElement('button');
  life.className = 'wtab';
  const apps = Object.assign(doc.createElement('button'), { id: 'dock-toggle' });
  bar.append(pins, life);
  doc.body.append(apps, bar);
  focusTaskbar(doc);
  assert.equal(doc.activeElement, life, 'the first button it shows');
  const chess = doc.createElement('button');
  chess.className = 'wtab active';
  bar.append(chess);
  focusTaskbar(doc);
  assert.equal(doc.activeElement, chess, 'the current window\'s button first');
  life.remove();
  chess.remove();
  focusTaskbar(doc);
  assert.equal(doc.activeElement, apps, 'nothing shown: the Apps button');
});

// WCAG 2.5.3 Label in Name, as axe-core's label-content-name-mismatch rule decides it: the words the
// control shows (its visible text, decoration included) are a contiguous run of words in its name.
const words = text => text.normalize('NFKD').replace(/\([^()]*\)/gu, ' ').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const nameHasWords = (name, shown) => {
  const have = words(name), want = words(shown);
  return want.every(Boolean) && have.some((_, at) => want.every((word, i) => have[at + i] === word));
};

test('the session chip is named with the words it shows, in a Shared and a Private VM, and its avatars add no words', async () => {
  const { sessionChipLabel, sessionChipName } = await import('../../docs/tutorial/templates/desktop/desktop-a11y.mjs');
  const { readFileSync } = await import('node:fs');
  const read = file => readFileSync(new URL(`../../docs/tutorial/templates/desktop/${file}`, import.meta.url), 'utf8');
  const html = read('index.html'), pageSrc = read('page.mjs');
  const chipHtml = html.slice(html.indexOf('<button type="button" class="sb-chip" id="sb-session"'));
  const chip = chipHtml.slice(0, chipHtml.indexOf('</button>'));
  // What the eye reads on the chip: its label, and the Share cue while it is shown (a Private VM)
  const shownPrivate = chip.replace(/<b [^>]*\bhidden\b[^>]*>.*?<\/b>/gsu, '').replace(/<[^>]*>/gu, ' ').replace(/\s+/gu, ' ').trim();
  assert.equal(shownPrivate, 'Private VM Share', 'the Private VM chip shows its label and a Share cue');
  assert.match(html, /#sb-session\[data-mode=shared\] \.sb-session-share \{ display: none; \}/u, 'a Shared VM chip shows no Share cue');

  for (const [online, cap] of [[1, null], [3, null], [3, 10], [1, 10]]) {
    const name = sessionChipName({ shared: true, online, cap });
    assert.ok(nameHasWords(name, sessionChipLabel(true)), `a Shared VM chip's name has the words it shows: ${name}`);
    assert.ok(name.startsWith('Shared VM · '), `a Shared VM chip's name starts with the words it shows: ${name}`);
    assert.ok(/\bhere$/u.test(name), `and says how many are here: ${name}`);
  }
  assert.equal(sessionChipName({ shared: true, online: 1 }), 'Shared VM · 1 person here');
  assert.equal(sessionChipName({ shared: true, online: 3, cap: 10 }), 'Shared VM · 3 of 10 people here');
  assert.equal(sessionChipName({ shared: true, online: 2, degraded: 'Offline' }), 'Shared VM · 2 people here · connection: Offline');

  const priv = sessionChipName({ shared: false });
  assert.ok(nameHasWords(priv, shownPrivate), `a Private VM chip's name carries Private VM and Share together: ${priv}`);
  assert.ok(priv.startsWith('Private VM · Share'), `a Private VM chip's name starts with them: ${priv}`);
  assert.ok(nameHasWords(sessionChipName({ shared: false, degraded: 'Offline' }), 'Private VM'), 'a degraded connection follows the words');
  // The page shows the same name before the script runs, and renders it with this function
  assert.match(chip, new RegExp(`aria-label="${priv}"`, 'u'), 'the markup names the chip as the script does');
  assert.match(pageSrc, /chip\.setAttribute\('aria-label', sessionChipName\(\{ shared, online, cap, degraded: networkDegraded\?\.label \?\? '' \}\)\);/u);

  // A mismatch the rule found: avatar initials sit in the chip as text, visible though aria-hidden, and
  // the name has none of them. They are drawn by CSS instead, so the chip's text is its label alone.
  assert.match(html, /\.sb-avatar::before \{ content: attr\(data-initial\); \}/u, 'the avatar draws its initial');
  assert.match(pageSrc, /dot\.dataset\.initial = initial;/u, 'an avatar keeps its initial in data-initial');
  assert.doesNotMatch(pageSrc, /(?:dot|avatar|more)\.textContent\s*=|className: 'sb-avatar[^']*', textContent/u, 'an avatar has no text of its own');
});
