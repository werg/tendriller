// The Desktop's status bar and taskbar give each thing one home: a running pinned app is its own
// window button, a launch asked for before the workspace opens shows on the control that asked,
// Page options sits in Settings with its attention dot on the gear, the name question is a short
// hint that keeps the shown name, and the OS update says what it does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pinMatcher, pinnedTasks } from '../../docs/tutorial/templates/desktop/task-stacks.mjs';
import { createLaunchQueue } from '../../docs/tutorial/templates/desktop/launch-queue.mjs';
import { hostDock, mountPageOptions, pageOptionsLabel } from '../../docs/tutorial/templates/desktop/page-options.mjs';
import { asksName, keepChoice } from '../../docs/tutorial/templates/desktop/name-prompt.mjs';
import { mountOsUpdate, OS_UPDATE_COMMAND } from '../../docs/tutorial/templates/desktop/os-update.mjs';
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
const text = node => typeof node === 'string' ? node : [node.textContent, ...(node.children ?? []).map(text)].join('');

test('a running pinned app takes its windows: terminals, Files and Pi each on their pin, the rest stacked after', () => {
  const windows = [
    { id: 't1', kind: 'terminal', title: 'Terminal' },
    { id: 'life', kind: 'gui', appName: 'life', title: 'Game of Life' },
    { id: 't2', kind: 'terminal', title: 'Terminal' },
    { id: 'pi1', kind: 'tui', appName: 'pi', title: 'pi' },
    { id: 'files', kind: 'file-explorer', title: 'File Explorer' },
    { id: 'life2', kind: 'gui', appName: 'life', title: 'Game of Life' },
  ];
  const pins = ['open-local-shell', 'open-files', 'open-pi', 'open-room-chat'].map(launch => ({ launch, match: pinMatcher(launch) }));
  const { pinned, rest } = pinnedTasks(windows, pins);
  assert.deepEqual(pinned.map(group => group.map(win => win.id)), [['t1', 't2'], ['files'], ['pi1'], []]);
  assert.deepEqual(rest.map(group => group.map(win => win.id)), [['life', 'life2']], 'each app once: no second Terminal or Game of Life button');
  // A pin for any other app matches its launcher's data-app
  const notebook = pinMatcher('open-notebook', 'notebook');
  assert.equal(notebook({ id: 'n', kind: 'gui', appName: 'notebook' }), true);
  assert.equal(notebook({ id: 'l', kind: 'gui', appName: 'life' }), false);
  assert.equal(pinMatcher('open-room-chat'), null, 'Chat is no window');
  // Nothing pinned: the old stacks, unchanged
  assert.deepEqual(pinnedTasks(windows, []).rest.map(group => group.length), [2, 2, 1, 1]);
});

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

test('Page options lives in Settings: the row opens it and the gear carries its dot and says why', () => {
  const row = fakeElement(), button = fakeElement('button'), dot = fakeElement('span'), gear = fakeElement('button'), gearDot = fakeElement('span');
  let listener = null, opened = 0, closed = 0;
  let status = { attention: false, tone: null, reason: null };
  const hostUi = { status: () => status, onStatus(fn) { listener = fn; return () => { listener = null; }; }, openPageOptions() { opened++; } };
  row.hidden = true;
  const stop = mountPageOptions({ hostUi, row: fake(row), button: fake(button), dot: fake(dot), gear: fake(gear), gearDot: fake(gearDot), closeSettings: () => closed++ });
  assert.equal(row.hidden, false);
  assert.equal(dot.hidden, true);
  assert.equal(gear.getAttribute('aria-label'), 'Settings');
  status = { attention: true, tone: 'update', reason: 'New version available' };
  listener(status);
  assert.equal(gearDot.hidden, false);
  assert.equal(gearDot.dataset.tone, 'update');
  assert.equal(gear.getAttribute('aria-label'), 'Settings, new version available');
  assert.equal(button.getAttribute('aria-label'), 'Page options: New version available');
  button.onclick();
  assert.deepEqual({ opened, closed, focused: gear.focused }, { opened: 1, closed: 1, focused: true });
  stop();
  assert.equal(listener, null);
  // Without the hosted runtime there is no Page options to show
  const bare = fakeElement();
  mountPageOptions({ hostUi: null, row: fake(bare), button: fake(fakeElement('button')) });
  assert.equal(bare.hidden, true);
  assert.deepEqual(pageOptionsLabel({ attention: true, reason: null, tone: 'danger' }), { gear: 'Settings, needs attention', row: 'Page options: Needs attention' });
});

test('signed in, Tendriller\'s own dock has Chat and Page options; signed out, Settings has them', () => {
  /** @type {{ pageOptions?: string }[]} */
  const layers = [];
  /** @type {(boolean | undefined)[]} */
  const chat = [];
  const root = { on: false, toggleAttribute(_name, on) { this.on = on; } }, row = fakeElement(), gearDot = fakeElement('span');
  const hostUi = { status: () => ({ attention: true, tone: /** @type {const} */ ('update'), reason: 'New version available' }), onStatus: () => () => {}, openPageOptions() {},
    configure(/** @type {{ pageOptions?: string }} */ layer) { layers.push(layer); return () => { layers.splice(layers.indexOf(layer), 1); }; } };
  const show = hostDock(/** @type {typeof fake<Parameters<typeof hostDock>[0]>} */ (fake)({ hostUi, chat: { configure: patch => { chat.push(patch.hidden); return () => {}; } }, root, options: { row, button: fakeElement('button'), gearDot } }));
  const seen = () => ({ options: layers.map(layer => layer.pageOptions), hidden: chat.at(-1), row: !row.hidden, gearDot: !gearDot.hidden, dock: root.on });
  const signedOut = { options: ['page'], hidden: true, row: true, gearDot: true, dock: false };
  show(false); assert.deepEqual(seen(), signedOut);
  show(true); assert.deepEqual(seen(), { options: ['floating'], hidden: false, row: false, gearDot: false, dock: true });
  show(false); assert.deepEqual(seen(), signedOut);
});

test('the name hint asks only a signed-in member who has not answered, and keeping keeps the shown name', () => {
  assert.equal(asksName({ mode: 'member', signedIn: true, acknowledged: false, name: 'Ada' }), true);
  assert.equal(asksName({ mode: 'member', signedIn: true, acknowledged: true, name: 'Ada' }), false);
  assert.equal(asksName({ mode: 'guest', signedIn: true, acknowledged: false }), false);
  assert.equal(asksName({ mode: 'member', signedIn: false, acknowledged: false }), false);
  assert.equal(asksName(null), false);
  assert.deepEqual(keepChoice({ name: 'Ada' }), { choice: 'account' });
  assert.deepEqual(keepChoice({ name: null }), { choice: 'anonymous' });
});

test('the OS update is a button whose popover says what updating does and copies the command that installs it', async () => {
  const button = fakeElement('button'), pop = fakeElement('div');
  button.hidden = true;
  const copied = [];
  const store = new Map();
  
  const storage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  const ui = mountOsUpdate({ button: fake(button), pop: fake(pop), doc: fake(fakeDocument([])), clipboard: { writeText: async value => { copied.push(value); } }, storage });
  assert.match(text(pop), /older OS image.*newer commands and programs.*keep going/su);
  assert.match(text(pop), /tendril agent run/u);
  ui.set(true);
  assert.equal(button.hidden, false);
  const find = (node, action) => node.dataset?.action === action ? node : (node.children ?? []).map(child => find(child, action)).find(Boolean);
  await find(pop, 'copy-os-update').onclick();
  assert.deepEqual(copied, [OS_UPDATE_COMMAND]);
  find(pop, 'later').onclick();
  assert.equal(button.hidden, true);
  ui.set(true);
  assert.equal(button.hidden, true, 'Later holds until the tab reloads');
  ui.set(false);
  assert.equal(button.hidden, true);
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

test('the status bar keeps its Sign in link across re-renders: focus stays on it and it is not announced again', async () => {
  const { showSignIn } = await import('../../docs/tutorial/templates/desktop/visitor-access.mjs');
  const doc = {
    createElement(tag) {
      const attrs = new Map();
      return { tag, dataset: {}, textContent: '', set href(value) { attrs.set('href', value); },
        getAttribute: name => attrs.get(name) ?? null };
    },
  };
  let mutations = 0;
  const status = {
    ownerDocument: doc, nodes: [],
    get firstChild() { return status.nodes[0] ?? null; },
    get firstElementChild() { return status.nodes.find(node => typeof node === 'object') ?? null; },
    get textContent() { return status.nodes.map(node => typeof node === 'string' ? node : node.textContent).join(''); },
    replaceChildren(...nodes) { mutations++; status.nodes = nodes; },
  };
  showSignIn(/** @type {HTMLElement} */ (fake(status)), { url: '/signin', writer: false });
  const link = status.firstElementChild;
  assert.equal(status.textContent, 'Sign in to collaborate');
  showSignIn(/** @type {HTMLElement} */ (fake(status)), { url: '/signin', writer: false });
  showSignIn(/** @type {HTMLElement} */ (fake(status)), { url: '/signin', writer: false });
  assert.equal(status.firstElementChild, link, 'the same link: a keyboard user on it keeps focus');
  assert.equal(mutations, 1, 'an unchanged status is not rewritten');
  showSignIn(/** @type {HTMLElement} */ (fake(status)), { url: '/signin', writer: true });
  assert.equal(status.textContent, 'Sign in');
  assert.equal(mutations, 2);
  showSignIn(/** @type {HTMLElement} */ (fake(status)), { url: null });
  assert.equal(status.textContent, '');
  showSignIn(/** @type {HTMLElement} */ (fake(status)), { url: null });
  assert.equal(mutations, 3, 'an empty status stays untouched');
});

test('a copy button says Copied for a moment and goes back to its own words, also when clicked twice', async () => {
  // Regression: the invite buttons remembered whatever they said when clicked, so a second click
  // while they said "Copied ✓" left them saying it for good
  const { copyWithFeedback } = await import('../../docs/tutorial/templates/desktop/desktop-design.mjs');
  const copied = [];
  
  const clipboard = { writeText: async value => { copied.push(value); } };
  const button = fakeElement('button', { textContent: 'Copy invite link' });
  assert.equal(await copyWithFeedback(fake(button), 'https://a.example/x', { clipboard: fake(clipboard), ms: 20 }), true);
  assert.equal(button.textContent, 'Copied ✓');
  await copyWithFeedback(fake(button), 'https://a.example/x', { clipboard: fake(clipboard), ms: 20 });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(button.textContent, 'Copy invite link');
  assert.deepEqual(copied, ['https://a.example/x', 'https://a.example/x']);
  // Without a clipboard nothing claims to be copied
  const bare = fakeElement('button', { textContent: 'Copy' });
  assert.equal(await copyWithFeedback(fake(bare), 'x', { clipboard: null }), false);
  assert.equal(bare.textContent, 'Copy');
  const refused = fakeElement('button', { textContent: 'Copy' });
  assert.equal(await copyWithFeedback(fake(refused), 'x', { clipboard: fake({ writeText: async () => { throw Error('denied'); } }) }), false);
  assert.equal(refused.textContent, 'Copy');
});

test('the name home reads the state it holds: no second name.state per update, and the hint hands focus back to the chip', async () => {
  // Regression: every update fetched name.state again (one more after mounting, one per access
  // refresh and per choice), right after the page had fetched it
  await withDocument(miniDocument(), async doc => {
    const { mountNameHome } = await import('../../docs/tutorial/templates/desktop/name-prompt.mjs');
    const calls = [];
    /** @type {import('../../docs/tutorial/templates/desktop/name-prompt.mjs').NameState} */
    const known = { mode: 'member', signedIn: true, acknowledged: false, name: 'Ada', choice: null };
    const call = async (name, ...args) => {
      calls.push(name);
      return name === 'name.choose' ? { ...known, acknowledged: true, choice: args[0]?.choice } : known;
    };
    const section = doc.createElement('section'), line = doc.createElement('div'), chip = doc.createElement('button');
    doc.body.append(section, line, chip);
    const changes = [];
    const home = mountNameHome({ section, line, chip, call, doc, hint: true, onChange: next => changes.push(next) });
    home.update(known);
    home.update({ ...known });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(calls, [], 'the page owner is not asked again for what it just said');
    assert.equal(section.hidden, false);
    assert.match(line.textContent, /Ada/u, 'the popover line shows the name it was given');
    // The hint: a group of buttons; keeping from the keyboard returns focus to the session chip
    const hint = home.hint;
    assert.equal(hint?.getAttribute('role'), 'group');
    const ok = hint.querySelector('[data-action="keep"]');
    ok.focus();
    ok.click();
    assert.equal(home.hint, null);
    assert.equal(doc.activeElement, chip, 'focus is not dropped on the page');
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(calls, ['name.choose'], 'keeping asks once, and nothing after');
    assert.equal(changes.at(-1)?.acknowledged, true);
    home.close();
  });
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

test('the Welcome pin says open or minimized, and closed it is the plain pin again', async () => {
  await withDocument(taskbarDocument(), async doc => {
    const { renderTasks } = await import('../../docs/tutorial/templates/desktop/task-stacks.mjs');
    const tabBar = doc.getElementById('window-tabs');
    const welcome = tabBar.querySelector('[data-toggle-welcome]');
    const render = welcomeState => renderTasks(tabBar, [], { reconnecting: false, focused: null, visibleIds: new Set(), minimized: new Set(),
      running: () => false, bindDrag() {}, select() {}, sharedScope: () => false, createTerminal() {}, welcomeState });
    render('open');
    assert.equal(welcome.dataset.tabWinId, 'welcome');
    assert.equal(welcome.getAttribute('aria-current'), 'true');
    render('minimized');
    assert.equal(welcome.getAttribute('aria-label'), 'Welcome · Private · minimized');
    render('closed');
    assert.equal(welcome.title, 'Welcome', 'its own title, not the last running one');
    assert.equal(welcome.getAttribute('aria-label'), 'Welcome');
    assert.equal(welcome.dataset.tabWinId, undefined);
  });
});

test('a stack of terminals opens a menu whose arrow keys wrap through its rows', async () => {
  await withDocument(taskbarDocument(), async doc => {
    const { renderTasks } = await import('../../docs/tutorial/templates/desktop/task-stacks.mjs');
    const tabBar = doc.getElementById('window-tabs');
    const terms = ['t1', 't2'].map((id, i) => ({ id, kind: 'terminal', title: 'Terminal', isLocal: true, order: i + 1 }));
    renderTasks(tabBar, terms, { reconnecting: false, focused: 't1', visibleIds: new Set(['t1']), minimized: new Set(), running: () => false,
      bindDrag() {}, select() {}, sharedScope: () => true, createTerminal() {}, welcomeState: 'closed' });
    const pin = tabBar.querySelector('[data-launch="open-local-shell"]');
    assert.equal(pin.dataset.stack, 'terminal');
    assert.equal(pin.querySelector('.wtab-count').textContent, '2');
    pin.onclick(new Event('click'));
    const menu = doc.getElementById('window-stack');
    assert.equal(menu.popoverOpen, true);
    assert.equal(pin.getAttribute('aria-expanded'), 'true');
    const buttons = menu.querySelectorAll('button');
    assert.deepEqual(buttons.map(b => b.dataset.tabWinId ?? ['data-new-terminal', 'data-new-private-terminal'].find(a => b.hasAttribute(a))),
      ['t1', 't2', 'data-new-terminal', 'data-new-private-terminal']);
    assert.equal(doc.activeElement, buttons[0]);
    const key = name => menu.onkeydown(Object.assign(new Event('keydown'), { key: name }));
    key('ArrowUp');
    assert.equal(doc.activeElement, buttons.at(-1), 'up from the first row wraps to the last');
    key('ArrowDown');
    assert.equal(doc.activeElement, buttons[0]);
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
