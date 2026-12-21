// The taskbar's window buttons (#window-tabs): the pinned apps first (.tb-pinned; a running pin is
// its app's window button and gets `data-tab-win-id`, Welcome's is 'welcome'), then a button for
// each other app's windows. A button with several windows (`data-stack`) opens a menu of them.
// Re-rendering updates the buttons in place and moves only what changed place, so a button with
// focus keeps it while windows come and go.
import { createIcon, displayTitle, iconKey, paintIcon } from './desktop-icons.mjs';
import { rovingTarget } from './desktop-a11y.mjs';

/** The stack `win` belongs to: all terminals together, else one per app (or per window). */
export const stackKey = win => win.kind === 'terminal' ? 'terminal'
  : JSON.stringify([win.kind, win.appName ?? win.app?.id ?? win.title ?? win.id]);

// Keep the order of the first window of each app. A foreground job can
// change inside a terminal without moving its taskbar entry.
export function taskStacks(windows) {
  const groups = new Map();
  for (const win of windows) {
    const key = stackKey(win);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(win);
  }
  return [...groups.values()];
}

// A pinned taskbar app (its `data-launch`) stands for these windows while they run. Other pins match
// their launcher's `data-app`. Terminals and Pi open as many windows as you like; Files is one.
const PINNED = {
  'open-local-shell': win => win.kind === 'terminal',
  'open-files': win => win.kind === 'file-explorer',
  'open-pi': win => (win.appName ?? win.app?.id) === 'pi',
};
const MULTI = new Set(['open-local-shell', 'open-pi']);

/** Which windows the pin launching `launch` (with launcher `data-app` `app`) stands for, or null. */
export function pinMatcher(launch, app = null) {
  if (PINNED[launch]) return PINNED[launch];
  return app ? win => (win.appName ?? win.app?.id) === app : null;
}

/**
 * The taskbar's entries: each pin (`{ launch, match }`, in pin order) with the windows it stands
 * for (a window belongs to the first pin that matches), and the other windows' stacks after them.
 */
export function pinnedTasks(windows, pins) {
  const claimed = new Set();
  const pinned = pins.map(pin => {
    const group = pin.match ? windows.filter(win => !claimed.has(win.id) && pin.match(win)) : [];
    for (const win of group) claimed.add(win.id);
    return group;
  });
  return { pinned, rest: taskStacks(windows.filter(win => !claimed.has(win.id))) };
}

// A native popover escapes the scrolling taskbar, supports light dismissal
// and keeps the window buttons separate from the taskbar arrow-key handler.
function showStack(anchor, heading, rows, create) {
  const menu = document.getElementById('window-stack');
  if (menu.matches(':popover-open')) menu.hidePopover();
  const title = document.createElement('strong');
  title.textContent = heading;
  const list = document.createElement('div');
  list.append(...rows);
  menu.replaceChildren(title, list);
  if (create) menu.append(create);
  menu.setAttribute('aria-label', heading);
  menu.showPopover({source:anchor});
  const rect = anchor.getBoundingClientRect();
  const bottom = innerHeight - document.getElementById('taskbar').getBoundingClientRect().top + 8;
  menu.style.bottom = bottom + 'px';
  menu.style.maxHeight = Math.max(100, innerHeight - bottom - 8) + 'px';
  menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + 'px';
  anchor.setAttribute('aria-expanded', 'true');
  menu.onbeforetoggle = event => {
    if (event.newState === 'closed') anchor.setAttribute('aria-expanded', 'false');
  };
  menu.onkeydown = event => {
    const buttons = [...menu.querySelectorAll('button')];
    const to = rovingTarget(event.key, buttons.indexOf(document.activeElement), buttons.length, { orientation: 'vertical' });
    if (to === null) return;
    event.preventDefault();
    event.stopPropagation();
    buttons[to].focus();
  };
  rows[0].focus({preventScroll:true});
}

export function renderTasks(tabBar, all, {reconnecting, focused, visibleIds, minimized,
  running, bindDrag, select, sharedScope, createTerminal, welcomeState = 'closed'}) {
  if (!tabBar) return;
  const menu = document.getElementById('window-stack');
  if (menu.matches(':popover-open')) menu.hidePopover();
  const tabs = new Map();
  function choose(id) {
    if (reconnecting) {
      for (const tab of new Set(tabs.values())) {
        tab.classList.toggle('active', tab === tabs.get(id));
        if (tab === tabs.get(id)) tab.setAttribute('aria-current', 'true');
        else tab.removeAttribute('aria-current');
      }
      focused = id;
    }
    select(id);
  }
  const openStack = (anchor, group, more = null) => {
    const terminal = group[0].kind === 'terminal';
    // Put the current window and idle shells within easy reach.
    const priority = win => win.id === focused ? 0 : terminal && running(win) ? 2 : 1;
    const rows = [...group].sort((a,b) => priority(a) - priority(b)).map(win => {
      const row = document.createElement('button');
      row.type = 'button';
      row.dataset.tabWinId = win.id;
      const text = document.createElement('span');
      const ordinal = win.order ?? group.indexOf(win) + 1;
      const label = displayTitle(win) + (terminal ? ' ' + ordinal : '');
      text.textContent = label;
      const detail = document.createElement('small');
      const state = win.id === focused ? 'Current' : minimized.has(win.id) ? 'Minimized' : visibleIds.has(win.id) ? 'On screen' : '';
      detail.textContent = reconnecting ? 'Focus when connected' : [win.isLocal ? 'Private' : 'Shared',
        terminal ? running(win) ? win.appName || 'Running' : 'Shell' : '', state].filter(Boolean).join(' · ');
      text.append(detail);
      row.append(createIcon(iconKey(win), label), text);
      if (win.id === focused) row.setAttribute('aria-current','true');
      row.onclick = () => {
        menu.hidePopover();
        choose(win.id);
      };
      if (!reconnecting) bindDrag(row, win);
      return row;
    });
    const newRow = (text, attribute, run) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.setAttribute(attribute, '');
      row.textContent = text;
      row.onclick = () => { menu.hidePopover(); run(); };
      return row;
    };
    let create = null;
    if (terminal && !reconnecting) {
      // In a Shared VM a terminal may still open privately: the scope is chosen per window, at launch
      const shared = sharedScope();
      create = document.createDocumentFragment();
      create.append(newRow(shared ? '+ New shared terminal' : '+ New private terminal', 'data-new-terminal', () => createTerminal(shared)));
      if (shared) create.append(newRow('+ New private terminal', 'data-new-private-terminal', () => createTerminal(false)));
    } else if (more && !reconnecting) create = more();
    showStack(anchor, terminal ? 'Switch terminal' : 'Switch window', rows, create);
  };
  const welcomeVisible = welcomeState === 'open';
  const pick = group => group.find(w => w.id === focused) ?? group.find(w => visibleIds.has(w.id)) ?? group[0];
  // What a window button says for `group`, whose shown window is `win`
  const describe = (group, win, name) => {
    const stacked = group.length > 1;
    const terminal = win.kind === 'terminal';
    const isActive = !welcomeVisible && win.id === focused;
    const label = stacked ? (terminal ? 'Terminal' : name ?? displayTitle(win)) : displayTitle(win);
    return {
      id: win.id, label, count: stacked ? group.length : 0, local: win.isLocal, active: isActive,
      staged: !isActive && visibleIds.has(win.id), stack: stacked ? win.kind ?? 'window' : null,
      base: label + ' · ' + (stacked ? group.length + ' windows' : win.isLocal ? 'Private' : 'Shared'),
      minimized: minimized.has(win.id),
    };
  };

  // Pinned apps live at the start of the taskbar; a running one is its own window button
  const pinBox = tabBar.querySelector('.tb-pinned');
  const pinButtons = pinBox ? [...pinBox.children].filter(node => node.tagName === 'BUTTON') : [];
  const welcomePin = pinButtons.find(pin => 'toggleWelcome' in pin.dataset) ?? null;
  const appPins = pinButtons.filter(pin => pin.dataset.launch);
  const launcherOf = pin => document.getElementById(pin.dataset.launch);
  const { pinned, rest } = pinnedTasks(all, appPins.map(pin => ({ launch: pin.dataset.launch, match: pinMatcher(pin.dataset.launch, launcherOf(pin)?.dataset.app) })));
  if (welcomePin) {
    // Its click is the pin's own (data-toggle-welcome): open or minimize
    if (welcomeState === 'open' || welcomeState === 'minimized') {
      const base = 'Welcome · Private';
      rememberPin(welcomePin);
      paintTask(welcomePin, { id: 'welcome', label: 'Welcome', count: 0, local: true, active: welcomeVisible,
        title: welcomeVisible ? 'Welcome · click to minimize to taskbar' : 'Welcome · click to reopen',
        ariaLabel: welcomeVisible ? base : base + ' · minimized' });
    } else idlePin(welcomePin);
  }
  appPins.forEach((pin, index) => {
    const multi = MULTI.has(pin.dataset.launch);
    // Middle-click opens another window of a multi-window app, running or not
    pin.onauxclick = multi ? event => {
      if (event.button !== 1) return;
      event.preventDefault();
      launcherOf(pin)?.click();
    } : null;
    const group = pinned[index];
    if (!group.length) { idlePin(pin); return; }
    const win = pick(group);
    rememberPin(pin);
    const name = pin.dataset.pinTitle || displayTitle(win);
    const task = describe(group, win, name);
    paintTask(pin, { ...task, title: task.base + (multi ? ' · Shift+click or middle-click opens another' : ''),
      ariaLabel: task.base + (task.minimized ? ' · minimized' : '') });
    for (const w of group) tabs.set(w.id, pin);
    if (reconnecting) unbindDrag(pin); else bindDrag(pin, win);
    // Another window of a multi-window app: its launcher (the stack's "+ New …" row does the same)
    const another = multi && win.kind !== 'terminal' ? () => {
      const row = document.createElement('button');
      row.type = 'button';
      row.dataset.newWindow = pin.dataset.launch;
      row.textContent = '+ New ' + name;
      row.onclick = () => { menu.hidePopover(); launcherOf(pin)?.click(); };
      return row;
    } : null;
    pin.onclick = event => {
      // Shift+click opens another: the click reaches the launcher (desktop-shell.mjs's shortcuts)
      if (event.shiftKey && multi) return;
      event.stopPropagation();
      // A second click on the current window offers the others and a new one
      if (task.count || (task.active && multi)) openStack(pin, group, another);
      else choose(win.id);
    };
  });

  // The other apps' buttons, kept by their stack so a re-render reuses them
  const previous = new Map([...tabBar.children].filter(node => node.dataset.taskKey).map(node => [node.dataset.taskKey, node]));
  const nodes = rest.map(group => {
    const win = pick(group);
    const key = stackKey(win);
    let tab = previous.get(key);
    if (!tab) {
      tab = document.createElement('button');
      tab.type = 'button';
      tab.dataset.taskKey = key;
      tab.append(document.createElement('span'));
    }
    const task = describe(group, win);
    // The icon follows the window shown (a stack of terminals shows the terminal glyph)
    const icon = task.stack === 'terminal' ? 'terminal' : iconKey(win);
    const glyph = tab.firstElementChild;
    if (glyph.dataset.painted !== icon + '\n' + task.label) {
      paintIcon(glyph, icon, task.label);
      glyph.dataset.painted = icon + '\n' + task.label;
    }
    paintTask(tab, { ...task, title: task.base, ariaLabel: task.base + (task.minimized ? ' · minimized' : '') });
    for (const w of group) tabs.set(w.id, tab);
    if (reconnecting) unbindDrag(tab); else bindDrag(tab, win);
    tab.onclick = () => task.count ? openStack(tab, group) : choose(win.id);
    return tab;
  });
  let empty = tabBar.querySelector('.wtab-empty');
  if (!empty) {
    empty = document.createElement('span');
    empty.className = 'wtab-empty';
    empty.textContent = 'No open windows';
  }
  const nothing = !all.length && welcomeState === 'closed';
  if (empty.hidden === nothing) empty.hidden = !nothing;
  placeChildren(tabBar, [...(pinBox ? [pinBox] : []), ...nodes, empty]);

  // Other Terminal shortcuts (the desktop's icon) offer the open terminals and a new one
  for (const anchor of document.querySelectorAll('[data-launch="open-local-shell"]')) {
    if (pinBox?.contains(anchor)) continue;
    anchor.onclick = event => {
      const terminals = all.filter(w => w.kind === 'terminal');
      if (!terminals.length) return;
      event.stopPropagation();
      openStack(anchor, terminals);
    };
  }
}

/**
 * Make `nodes` the children of `parent`, in order, moving only what is out of place: a button that
 * stays is never taken out of the page, so it keeps focus (and a screen reader its place).
 */
export function placeChildren(parent, nodes) {
  nodes.forEach((node, index) => {
    const at = parent.children[index] ?? null;
    if (at !== node) parent.insertBefore(node, at);
  });
  for (const extra of [...parent.children].slice(nodes.length)) extra.remove();
}

// What a pin is when idle, remembered the first time it runs
function rememberPin(pin) {
  pin.dataset.pinTitle ??= pin.title;
  pin.dataset.pinLabel ??= pin.getAttribute('aria-label') ?? pin.title;
}

/**
 * Show `button` as a window button: label, window count, scope and focus state. Its icon stays
 * first; the count and the label follow (the taskbar's CSS ellipsizes the last span).
 */
function paintTask(button, { id, label, count, local, active, staged = false, stack = null, title, ariaLabel }) {
  button.classList.add('wtab');
  button.classList.toggle('local', Boolean(local));
  button.classList.toggle('shared', !local);
  button.classList.toggle('active', Boolean(active));
  button.classList.toggle('staged', Boolean(staged));
  button.dataset.tabWinId = id;
  button.disabled = false;
  if (stack) {
    button.dataset.stack = stack;
    button.setAttribute('aria-controls', 'window-stack');
    if (!button.hasAttribute('aria-expanded')) button.setAttribute('aria-expanded', 'false');
  } else {
    delete button.dataset.stack;
    button.removeAttribute('aria-controls');
    button.removeAttribute('aria-expanded');
  }
  if (active) button.setAttribute('aria-current', 'true'); else button.removeAttribute('aria-current');
  let countEl = button.querySelector('.wtab-count');
  let labelEl = button.querySelector('.wtab-label');
  if (count > 1) {
    if (!countEl) { countEl = document.createElement('b'); countEl.className = 'wtab-count'; }
    countEl.textContent = String(count);
  } else countEl?.remove();
  if (!labelEl) { labelEl = document.createElement('span'); labelEl.className = 'wtab-label'; }
  if (labelEl.textContent !== label) labelEl.textContent = label;
  // Append only what is missing or out of order: moving a node is a mutation, and nothing else changed
  if (count > 1 && countEl.nextElementSibling !== labelEl) button.append(countEl);
  if (button.lastElementChild !== labelEl) button.append(labelEl);
  button.title = title;
  button.setAttribute('aria-label', ariaLabel);
}

function unbindDrag(button) {
  button.draggable = false;
  button.ondragstart = button.ondragend = button.ondragover = button.ondrop = null;
}

/** Back to a plain pinned icon that launches its app. */
function idlePin(pin) {
  if (!pin.classList.contains('wtab')) return;
  pin.classList.remove('wtab', 'local', 'shared', 'active', 'staged');
  delete pin.dataset.tabWinId;
  delete pin.dataset.stack;
  pin.removeAttribute('aria-current');
  pin.removeAttribute('aria-controls');
  pin.removeAttribute('aria-expanded');
  pin.querySelector('.wtab-count')?.remove();
  pin.querySelector('.wtab-label')?.remove();
  pin.title = pin.dataset.pinTitle ?? pin.title;
  pin.setAttribute('aria-label', pin.dataset.pinLabel ?? pin.title);
  pin.onclick = null;
  unbindDrag(pin);
  if (pin.dataset.launch) pin.disabled = Boolean(document.getElementById(pin.dataset.launch)?.disabled);
}
