// The Desktop's status bar and taskbar give each thing one home: a running pinned app is its own
// window button, a launch asked for before the workspace opens shows on the control that asked,
// Page options sits in Settings with its attention dot on the gear, the name question is a short
// hint that keeps the shown name, and the OS update says what it does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pinMatcher, pinnedTasks } from '../../docs/tutorial/templates/desktop/task-stacks.mjs';
import { createLaunchQueue } from '../../docs/tutorial/templates/desktop/launch-queue.mjs';
import { mountPageOptions, pageOptionsLabel } from '../../docs/tutorial/templates/desktop/page-options.mjs';
import { asksName, keepChoice } from '../../docs/tutorial/templates/desktop/name-prompt.mjs';
import { mountOsUpdate, OS_UPDATE_COMMAND } from '../../docs/tutorial/templates/desktop/os-update.mjs';

// Just enough of an element for these modules: attributes, dataset, children, text
function fakeElement(tag = 'div', props = {}) {
  const attrs = new Map();
  const node = {
    tag, dataset: {}, children: [], hidden: false, title: '', textContent: '', onclick: null,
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
  assert.equal(notebook({ appName: 'notebook' }), true);
  assert.equal(notebook({ appName: 'life' }), false);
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
  const queue = createLaunchQueue({ doc: fakeDocument([launcher, pin, other]), notify: (id, button, cancel) => {
    const note = { id, dismissed: 0, cancel, dismiss() { note.dismissed++; } };
    notes.push(note);
    return note;
  } });
  queue.set('open-local-shell', launcher);
  queue.set('open-local-shell', launcher);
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
  queue.set('open-files', other);
  notes.at(-1).cancel();
  assert.equal(queue.size, 0);
  assert.equal(other.getAttribute('aria-busy'), null);
  assert.equal(other.title, 'Files');
  queue.set('open-local-shell', launcher);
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
  const stop = mountPageOptions({ hostUi, row, button, dot, gear, gearDot, closeSettings: () => closed++ });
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
  mountPageOptions({ hostUi: null, row: bare, button: fakeElement('button') });
  assert.equal(bare.hidden, true);
  assert.deepEqual(pageOptionsLabel({ attention: true, reason: null }), { gear: 'Settings, needs attention', row: 'Page options: Needs attention' });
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
  const ui = mountOsUpdate({ button, pop, doc: fakeDocument([]), clipboard: { writeText: async value => { copied.push(value); } }, storage });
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
  showSignIn(status, { url: '/signin', writer: false });
  const link = status.firstElementChild;
  assert.equal(status.textContent, 'Sign in to collaborate');
  showSignIn(status, { url: '/signin', writer: false });
  showSignIn(status, { url: '/signin', writer: false });
  assert.equal(status.firstElementChild, link, 'the same link: a keyboard user on it keeps focus');
  assert.equal(mutations, 1, 'an unchanged status is not rewritten');
  showSignIn(status, { url: '/signin', writer: true });
  assert.equal(status.textContent, 'Sign in');
  assert.equal(mutations, 2);
  showSignIn(status, { url: null });
  assert.equal(status.textContent, '');
  showSignIn(status, { url: null });
  assert.equal(mutations, 3, 'an empty status stays untouched');
});

test('a copy button says Copied for a moment and goes back to its own words, also when clicked twice', async () => {
  // Regression: the invite buttons remembered whatever they said when clicked, so a second click
  // while they said "Copied ✓" left them saying it for good
  const { copyWithFeedback } = await import('../../docs/tutorial/templates/desktop/desktop-design.mjs');
  const copied = [];
  const clipboard = { writeText: async value => { copied.push(value); } };
  const button = fakeElement('button', { textContent: 'Copy invite link' });
  assert.equal(await copyWithFeedback(button, 'https://a.example/x', { clipboard, ms: 20 }), true);
  assert.equal(button.textContent, 'Copied ✓');
  await copyWithFeedback(button, 'https://a.example/x', { clipboard, ms: 20 });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(button.textContent, 'Copy invite link');
  assert.deepEqual(copied, ['https://a.example/x', 'https://a.example/x']);
  // Without a clipboard nothing claims to be copied
  const bare = fakeElement('button', { textContent: 'Copy' });
  assert.equal(await copyWithFeedback(bare, 'x', { clipboard: null }), false);
  assert.equal(bare.textContent, 'Copy');
  const refused = fakeElement('button', { textContent: 'Copy' });
  assert.equal(await copyWithFeedback(refused, 'x', { clipboard: { writeText: async () => { throw Error('denied'); } } }), false);
  assert.equal(refused.textContent, 'Copy');
});

// A small DOM for modules that build real nodes: children, attributes, events, focus, and the
// selectors they use ('#id', '.class', '[data-x="v"]', 'tag')
function miniDocument() {
  const doc = new EventTarget();
  const matches = (node, selector) => {
    const attr = /^\[data-([a-z-]+)="([^"]*)"\]$/u.exec(selector);
    if (attr) return node.dataset[attr[1].replace(/-([a-z])/gu, (_, c) => c.toUpperCase())] === attr[2];
    if (selector.startsWith('#')) return node.id === selector.slice(1);
    if (selector.startsWith('.')) return node.className.split(/\s+/u).includes(selector.slice(1));
    return node.tagName === selector.toUpperCase();
  };
  class Node extends EventTarget {
    constructor(tag) {
      super();
      Object.assign(this, { tagName: tag.toUpperCase(), id: '', className: '', hidden: false, title: '', value: '', type: '', dataset: {}, children: [], parentNode: null, attrs: new Map() });
      this.style = { setProperty() {} };
    }
    get textContent() { return this.children.map(c => typeof c === 'string' ? c : c.textContent).join(''); }
    set textContent(text) { this.replaceChildren(String(text)); }
    append(...kids) { for (const kid of kids) { if (typeof kid !== 'string') { kid.remove(); kid.parentNode = this; } this.children.push(kid); } }
    prepend(...kids) { this.append(...kids); this.children.unshift(...this.children.splice(this.children.length - kids.length)); }
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(c => c !== this); this.parentNode = null; }
    replaceChildren(...kids) { for (const kid of this.children) if (typeof kid !== 'string') kid.parentNode = null; this.children = []; this.append(...kids); }
    setAttribute(name, value) { this.attrs.set(name, String(value)); }
    getAttribute(name) { return this.attrs.get(name) ?? null; }
    removeAttribute(name) { this.attrs.delete(name); }
    hasAttribute(name) { return this.attrs.has(name); }
    contains(node) { for (let at = node; at; at = at.parentNode) if (at === this) return true; return false; }
    focus() { doc.activeElement = this; }
    click() { this.dispatchEvent(new Event('click')); }
    select() {}
    getBoundingClientRect() { return { left: 120, top: 0, width: 90, height: 28 }; }
    querySelectorAll(selector) { return this.children.filter(c => typeof c !== 'string').flatMap(c => [...(matches(c, selector) ? [c] : []), ...c.querySelectorAll(selector)]); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  }
  Object.assign(doc, {
    head: new Node('head'), body: new Node('body'), documentElement: { clientWidth: 1200 }, activeElement: null,
    createElement: tag => new Node(tag),
    getElementById: id => doc.head.querySelector('#' + id) ?? doc.body.querySelector('#' + id),
  });
  doc.activeElement = doc.body;
  return doc;
}

test('the name home reads the state it holds: no second name.state per update, and the hint hands focus back to the chip', async () => {
  // Regression: every update fetched name.state again (one more after mounting, one per access
  // refresh and per choice), right after the page had fetched it
  const doc = miniDocument();
  const previous = globalThis.document;
  globalThis.document = doc;
  try {
    const { mountNameHome } = await import('../../docs/tutorial/templates/desktop/name-prompt.mjs');
    const calls = [];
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
  } finally {
    globalThis.document = previous;
  }
});
