// The Desktop's status bar and taskbar: a queued launch shows on its controls, anonymous writers can
// still sign in, and keyboard users keep focus and menus while others change the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLaunchQueue } from '../../docs/tutorial/templates/desktop/launch-queue.mjs';
import { answerBlock } from '../../docs/tutorial/templates/desktop/shell-window.mjs';
import { miniDocument, withDocument } from './helpers/mini-dom.mjs';
import { fake } from './helpers/fake.mjs';

// Just enough of an element for these modules: attributes, dataset, children, text
// any: partial elements and documents, read by the modules under test only
function fakeElement(tag = 'div', props = {}) {
  const attrs = new Map();
  
  const node = {
    tag, dataset: {}, children: [], focused: false, popoverHidden: false, hidden: false, title: '', textContent: '', onclick: null,
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    removeAttribute(name) { attrs.delete(name); },
    hasAttribute(name) { return attrs.has(name); },
    append(...children) { node.children.push(...children); },
    replaceChildren(...children) { node.children = children; },
    focus() { node.focused = true; },
    hidePopover() { node.popoverHidden = true; },
    ...props,
  };
  return node;
}
function fakeDocument(nodes) {
  return {
    getElementById: id => nodes.find(node => node.id === id) ?? null,
    querySelectorAll(selector) {
      const launch = /^\[data-launch="([^"]+)"\]$/u.exec(selector)?.[1];
      return launch ? nodes.filter(node => node.dataset.launch === launch) : [];
    },
    createElement: tag => fakeElement(tag),
  };
}

test('a launch queued before the workspace opens shows on every control for it until replayed or cancelled', () => {
  const launcher = fakeElement('button', { id: 'open-local-shell', title: '' });
  const pin = fakeElement('button', { title: 'Terminal' });
  pin.dataset.launch = 'open-local-shell';
  const other = fakeElement('button', { id: 'open-files', title: 'Files' });
  const notes = [];
  const queue = createLaunchQueue({ doc: fake(fakeDocument([launcher, pin, other])), notify: (id, _button, cancel) => {
    const note = { id, dismissed: 0, cancel, dismiss() { note.dismissed++; } };
    notes.push(note);
    return note;
  } });
  queue.set('open-local-shell', fake(launcher));
  queue.set('open-local-shell', fake(launcher));
  assert.equal(queue.size, 1);
  assert.equal(notes.length, 1, 'told once per app');
  for (const node of [launcher, pin]) {
    assert.equal('queued' in node.dataset, true);
    assert.equal(node.getAttribute('aria-busy'), 'true');
  }
  assert.match(pin.title, /^Terminal · opens as soon as the workspace is ready$/u);
  assert.equal('queued' in other.dataset, false);
  assert.deepEqual(queue.take(), [launcher], 'replayed in order');
  assert.equal(queue.size, 0);
  assert.equal(pin.title, 'Terminal', 'the pin says what it said before');
  assert.equal(pin.getAttribute('aria-busy'), null);
  assert.equal('queued' in pin.dataset, false);
  assert.equal(notes[0].dismissed, 1, 'its toast goes when it opens');

  // Cancelled from its toast, and dropped when the workspace does not open
  queue.set('open-files', fake(other));
  notes.at(-1).cancel();
  assert.equal(queue.size, 0);
  assert.equal(other.getAttribute('aria-busy'), null);
  assert.equal(other.title, 'Files');
  queue.set('open-local-shell', fake(launcher));
  assert.equal(queue.clear(), 1);
  assert.equal('queued' in launcher.dataset, false);
  assert.equal(queue.delete('open-local-shell'), false);
});

test('an account and the right to write are separate: an anonymous collaborator writes and is still offered Sign in', async () => {
  const { hasAccount, mayAuthor } = await import('../../docs/tutorial/templates/desktop/visitor-access.mjs');
  // Regression: `member || names.signedIn` stood for "has an account", so in a Shared VM open to
  // anonymous collaborators Sign in vanished, and Claim permanent VM, agent invites and the cloud
  // agent were offered to a visitor the server refuses for want of an account
  const anonymousCollaborator = { member: true, names: { mode: 'member', signedIn: false }, anonymousWrite: true };
  assert.equal(mayAuthor(anonymousCollaborator), true);
  assert.equal(hasAccount(anonymousCollaborator.names), false);
  const signedInReader = { member: false, names: { mode: 'member', signedIn: true }, anonymousWrite: false };
  assert.equal(mayAuthor(signedInReader), false, 'an account alone does not write');
  assert.equal(hasAccount(signedInReader.names), true);
  assert.equal(mayAuthor({ member: false, names: { mode: 'guest', signedIn: true } }), true, 'a signed-in guest writes');
  assert.equal(mayAuthor({ member: false, names: { mode: 'guest', signedIn: false } }), false);
  assert.equal(mayAuthor({ names: null, anonymousWrite: true }), true);
  assert.equal(hasAccount(null), false);
});

test('the name hint answers Escape from its buttons and its chip only, not from the windows the person is using', async () => {
  // Regression: the hint caught Escape anywhere on the page while it showed, so pressing Escape in
  // a terminal or a dialog also dismissed the hint and recorded the name as kept
  await withDocument(miniDocument(), async doc => {
    const { mountNameHome } = await import('../../docs/tutorial/templates/desktop/name-prompt.mjs');
    const chosen = [];
    /** @type {import('../../docs/tutorial/templates/desktop/name-prompt.mjs').NameState} */
    const known = { mode: 'member', signedIn: true, acknowledged: false, name: 'Ada', choice: null };
    const call = async (name, ...args) => { if (name === 'name.choose') chosen.push(args[0]?.choice); return { ...known, acknowledged: name === 'name.choose' }; };
    const section = doc.createElement('section'), line = doc.createElement('div'), chip = doc.createElement('button');
    const terminal = doc.createElement('textarea');
    doc.body.append(section, line, chip, terminal);
    const escape = () => Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' });
    const home = mountNameHome({ section, line, chip, call, doc, hint: true });
    home.update(known);
    const hint = home.hint;
    terminal.focus();
    // Escape in another window, as the page delivers it (capture through the document, then the target)
    doc.dispatchEvent(escape());
    terminal.dispatchEvent(escape());
    assert.equal(home.hint, hint, 'still showing');
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(chosen, [], 'nothing answered for the person');
    // Escape on its own buttons dismisses it and keeps the name; so does Escape on the chip
    const keep = hint.querySelector('[data-action="keep"]');
    keep.focus();
    hint.dispatchEvent(escape());
    assert.equal(home.hint, null);
    assert.equal(doc.activeElement, chip);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(chosen, ['account']);
    home.close();
    const again = mountNameHome({ section, line, chip, call, doc, hint: true });
    again.update(known);
    chip.dispatchEvent(escape());
    assert.equal(again.hint, null, 'Escape on the chip it points at');
    again.close();
    // The answer that Escape sent arrives after the close: it is recorded, and mounts nothing again
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(chosen, ['account', 'account']);
    assert.equal(line.children.length, 0, 'a closed home mounts no name line');
  });
});

// The taskbar as index.html has it: pins inside #window-tabs, the stack menu, the launchers
function taskbarDocument() {
  const doc = (miniDocument());
  const el = (tag, props = {}, dataset = {}) => Object.assign(doc.createElement(tag), props, { dataset: { ...dataset } });
  const tabBar = el('div', { id: 'window-tabs' });
  const pinBox = el('div', { className: 'tb-pinned' });
  const pin = (dataset, title) => {
    const node = el('button', { title }, dataset);
    node.setAttribute('aria-label', title);
    node.append(el('span', { className: 'app-icon' }));
    return node;
  };
  pinBox.append(pin({ toggleWelcome: '' }, 'Welcome'), pin({ launch: 'open-local-shell' }, 'Terminal'),
    pin({ launch: 'open-files' }, 'Files'), pin({ launch: 'open-pi' }, 'Pi Agent'));
  tabBar.append(pinBox, el('span', { className: 'wtab-empty', textContent: 'No open windows' }));
  doc.body.append(el('section', { id: 'window-stack' }), el('footer', { id: 'taskbar' }), tabBar,
    ...['open-local-shell', 'open-files', 'open-pi'].map(id => el('button', { id })));
  return doc;
}

test('the taskbar updates its buttons in place: a focused window button or pin keeps focus as windows come and go', async () => {
  // Regression: each render rebuilt the other apps' buttons and took the pins out of the page and
  // back (replaceChildren), so a keyboard user in the taskbar lost focus whenever a window changed
  await withDocument(taskbarDocument(), async doc => {
    const { renderTasks } = await import('../../docs/tutorial/templates/desktop/task-stacks.mjs');
    const tabBar = doc.getElementById('window-tabs');
    const selected = [];
    const render = (windows, extra = {}) => renderTasks(tabBar, windows, {
      reconnecting: false, focused: 't1', visibleIds: new Set(['t1']), minimized: new Set(), running: () => false,
      bindDrag() {}, select: id => selected.push(id), sharedScope: () => false, createTerminal() {}, welcomeState: 'closed', ...extra });
    const t1 = { id: 't1', kind: 'terminal', title: 'Terminal', isLocal: true };
    const life = { id: 'life', kind: 'gui', appName: 'life', title: 'Game of Life', isLocal: false };
    render([t1, life]);
    const lifeTab = tabBar.querySelector('[data-tab-win-id="life"]');
    assert.ok(lifeTab, 'Game of Life has its window button');
    lifeTab.focus();
    render([t1, life, { id: 'chess', kind: 'gui', appName: 'chess', title: 'Chess', isLocal: false }]);
    assert.equal(tabBar.querySelector('[data-tab-win-id="life"]'), lifeTab, 'the same button, updated');
    assert.equal(doc.activeElement, lifeTab, 'focus stays on it');
    const terminalPin = tabBar.querySelector('[data-launch="open-local-shell"]');
    terminalPin.focus();
    const before = doc.mutations;
    render([t1, life, { id: 'chess', kind: 'gui', appName: 'chess', title: 'Chess', isLocal: false }]);
    assert.equal(doc.activeElement, terminalPin, 'the running pin keeps focus');
    assert.equal(doc.mutations, before, 'an unchanged taskbar moves nothing');
    lifeTab.click();
    assert.deepEqual(selected, ['life']);
    assert.equal(lifeTab.querySelector('.wtab-label').textContent, 'Game of Life', 'its label has the class a pin\'s has');
    // Its window gone, the button goes; all gone, the empty note shows again
    render([t1]);
    assert.equal(tabBar.querySelector('[data-tab-win-id="life"]'), null);
    render([]);
    assert.equal(terminalPin.dataset.tabWinId, undefined, 'the pin is idle again');
    assert.equal(terminalPin.title, 'Terminal');
    assert.equal(tabBar.querySelector('.wtab-empty').hidden, false);
  });
});

test('an open stack menu follows its stack: a peer\'s change updates it in place, and it closes only when the stack has gone', async () => {
  // Regression: any taskbar render closed the menu, so a peer retitling a terminal (its foreground
  // job) shut the menu under the person choosing from it
  await withDocument(taskbarDocument(), async doc => {
    const { renderTasks } = await import('../../docs/tutorial/templates/desktop/task-stacks.mjs');
    const tabBar = doc.getElementById('window-tabs');
    const menu = doc.getElementById('window-stack');
    const render = terms => renderTasks(tabBar, terms, { reconnecting: false, focused: 't1', visibleIds: new Set(['t1']), minimized: new Set(),
      running: win => win.appName === 'python', bindDrag() {}, select() {}, sharedScope: () => false, createTerminal() {}, welcomeState: 'closed' });
    const term = (id, extra = {}) => ({ id, kind: 'terminal', title: 'Terminal', isLocal: true, ...extra });
    render([term('t1'), term('t2')]);
    const pin = tabBar.querySelector('[data-launch="open-local-shell"]');
    pin.onclick(new Event('click'));
    const second = menu.querySelector('[data-tab-win-id="t2"]');
    second.focus();
    // Someone runs python in t2: its row says so, in the same open menu, with focus where it was
    render([term('t1'), term('t2', { appName: 'python' })]);
    assert.equal(menu.popoverOpen, true, 'still open');
    assert.equal(menu.querySelector('[data-tab-win-id="t2"]'), second, 'the same row');
    assert.equal(doc.activeElement, second, 'focus stays on it');
    assert.match(second.textContent, /python/u);
    assert.equal(pin.getAttribute('aria-expanded'), 'true');
    // A third terminal joins the list
    render([term('t1'), term('t2', { appName: 'python' }), term('t3')]);
    assert.equal(menu.querySelectorAll('[data-tab-win-id]').length, 3);
    // The focused row's window closes: focus moves to the first row, the menu stays
    render([term('t1'), term('t3')]);
    assert.equal(menu.popoverOpen, true);
    assert.equal(doc.activeElement, menu.querySelector('[data-tab-win-id]'));
    // Every terminal gone: the stack has gone, and so does its menu
    render([]);
    assert.equal(menu.popoverOpen, false);
    assert.equal(pin.getAttribute('aria-expanded'), null, 'an idle pin controls no menu');
  });
});

test('a failed command keeps its output plain and puts only its errors in red', () => {
  assert.deepEqual(answerBlock({ accepted: true, stdout: 'src\n', stderr: 'ls: x: No such file\n' }), { text: 'src\n', errorText: 'ls: x: No such file\n' });
  assert.deepEqual(answerBlock({ accepted: true, stdout: '', stderr: 'no\n' }), { text: '', errorText: 'no\n' });
  assert.deepEqual(answerBlock({ accepted: true, stdout: '', stderr: '' }), { text: '(ok)', errorText: '' });
  assert.deepEqual(answerBlock({ accepted: false, stdout: 'x', reason: 'quota' }), { text: 'quota', error: true });
});
