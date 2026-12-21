import { createIcon, displayTitle, iconKey } from './desktop-icons.mjs';

// Keep the order of the first window of each app. A foreground job can
// change inside a terminal without moving its taskbar entry.
export function taskStacks(windows) {
  const groups = new Map();
  for (const win of windows) {
    const key = win.kind === 'terminal' ? 'terminal'
      : JSON.stringify([win.kind, win.appName ?? win.app?.id ?? win.title ?? win.id]);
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
export function showStack(anchor, heading, rows, create) {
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
    const at = buttons.indexOf(document.activeElement);
    const index = { ArrowDown:at+1, ArrowUp:at-1, Home:0, End:buttons.length-1 }[event.key];
    if (index === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    buttons[(index + buttons.length) % buttons.length].focus();
  };
  rows[0].focus({preventScroll:true});
}

export function renderTasks(tabBar, all, {reconnecting, focused, visibleIds, minimized,
  running, bindDrag, select, sharedScope, createTerminal, welcomeOpen = false, welcomeState = null, onWelcome = null}) {
  if (!tabBar) return;
  const menu = document.getElementById('window-stack');
  menu.hidePopover();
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
    let create;
    if (terminal && !reconnecting) {
      create = document.createElement('button');
      create.type = 'button';
      create.dataset.newTerminal = '';
      const shared = sharedScope();
      create.textContent = shared ? '+ New shared terminal' : '+ New private terminal';
      create.onclick = () => {
        menu.hidePopover();
        createTerminal(shared);
      };
      // In a Shared VM a terminal may still open privately: the scope is chosen per window, at launch
      if (shared) {
        const privately = document.createElement('button');
        privately.type = 'button';
        privately.dataset.newPrivateTerminal = '';
        privately.textContent = '+ New private terminal';
        privately.onclick = () => {
          menu.hidePopover();
          createTerminal(false);
        };
        const both = document.createDocumentFragment();
        both.append(create, privately);
        create = both;
      }
    }
    if (!create && more && !reconnecting) create = more();
    showStack(anchor, terminal ? 'Switch terminal' : 'Switch window', rows, create);
  };
  const resolvedWelcome = welcomeState ?? (welcomeOpen ? 'open' : 'closed');
  const welcomeVisible = resolvedWelcome === 'open';
  // Pinned apps live at the start of the taskbar; a running one is its own window button
  const pinBox = tabBar.querySelector('.tb-pinned');
  const pinButtons = pinBox ? [...pinBox.querySelectorAll(':scope > button')] : [];
  const welcomePin = pinButtons.find(pin => pin.hasAttribute('data-toggle-welcome')) ?? null;
  const appPins = pinButtons.filter(pin => pin.dataset.launch);
  const launcherOf = pin => document.getElementById(pin.dataset.launch);
  const { pinned, rest } = pinnedTasks(all, appPins.map(pin => ({ launch: pin.dataset.launch, match: pinMatcher(pin.dataset.launch, launcherOf(pin)?.dataset.app) })));
  const nodes = [];
  if (resolvedWelcome === 'open' || resolvedWelcome === 'minimized') {
    const title = welcomeVisible ? 'Welcome · click to minimize to taskbar' : 'Welcome · click to reopen';
    const label = welcomeVisible ? 'Welcome · Private' : 'Welcome · Private · minimized';
    if (welcomePin) {
      // Its click is the pin's own (data-toggle-welcome): open or minimize
      runningPin(welcomePin, { id: 'welcome', label: 'Welcome', count: 0, local: true, active: welcomeVisible, title, ariaLabel: label });
    } else {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'wtab local' + (welcomeVisible ? ' active' : '');
      tab.dataset.tabWinId = 'welcome';
      tab.append(createIcon('home', 'Welcome'));
      const text = document.createElement('span');
      text.textContent = 'Welcome';
      tab.append(text);
      tab.title = title;
      tab.setAttribute('aria-label', label);
      if (welcomeVisible) tab.setAttribute('aria-current', 'true');
      tab.onclick = () => onWelcome?.();
      nodes.push(tab);
    }
  } else if (welcomePin) idlePin(welcomePin);
  const pick = group => group.find(w => w.id === focused) ?? group.find(w => visibleIds.has(w.id)) ?? group[0];
  appPins.forEach((pin, index) => {
    const group = pinned[index];
    if (!group.length) { idlePin(pin); return; }
    const win = pick(group);
    const stacked = group.length > 1;
    const terminal = win.kind === 'terminal';
    const isActive = !welcomeVisible && win.id === focused;
    const isStaged = !isActive && visibleIds.has(win.id);
    const name = pin.dataset.pinTitle ?? pin.title ?? displayTitle(win);
    const label = stacked ? (terminal ? 'Terminal' : name) : displayTitle(win);
    const base = label + ' · ' + (stacked ? group.length + ' windows' : win.isLocal ? 'Private' : 'Shared');
    const multi = MULTI.has(pin.dataset.launch);
    runningPin(pin, { id: win.id, label, count: stacked ? group.length : 0, local: win.isLocal, active: isActive, staged: isStaged,
      stack: stacked ? win.kind : null,
      title: base + (multi ? ' · Shift+click or middle-click opens another' : ''),
      ariaLabel: base + (minimized.has(win.id) ? ' · minimized' : '') });
    for (const w of group) tabs.set(w.id, pin);
    if (!reconnecting) bindDrag(pin, win);
    // Another window of a multi-window app: its launcher (the stack's "+ New …" row does the same)
    const another = multi && !terminal ? () => {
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
      if (stacked || (isActive && multi)) openStack(pin, group, another);
      else choose(win.id);
    };
  });
  for (const pin of appPins) {
    pin.onauxclick = event => {
      if (event.button !== 1 || !MULTI.has(pin.dataset.launch)) return;
      event.preventDefault();
      launcherOf(pin)?.click();
    };
  }
  nodes.push(...rest.map(group => {
    const win = pick(group);
    const tab = document.createElement('button');
    tab.type = 'button';
    const isActive = !welcomeVisible && win.id === focused;
    const isStaged = !isActive && visibleIds.has(win.id);
    tab.className = 'wtab ' + (win.isLocal ? 'local' : 'shared') + (isActive ? ' active' : isStaged ? ' staged' : '');
    tab.dataset.tabWinId = win.id;
    for (const w of group) tabs.set(w.id, tab);
    if (!reconnecting) bindDrag(tab, win);
    const label = document.createElement('span');
    const stacked = group.length > 1;
    const terminal = win.kind === 'terminal';
    label.textContent = stacked && terminal ? 'Terminal' : displayTitle(win);
    tab.append(createIcon(stacked && terminal ? 'terminal' : iconKey(win), label.textContent));
    if (stacked) {
      const count = document.createElement('b');
      count.textContent = String(group.length);
      tab.append(count);
      tab.dataset.stack = win.kind;
      tab.setAttribute('aria-controls','window-stack');
      tab.setAttribute('aria-expanded','false');
    }
    tab.append(label);
    tab.title = label.textContent + ' · ' + (stacked ? group.length + ' windows' : win.isLocal ? 'Private' : 'Shared');
    tab.setAttribute('aria-label', tab.title + (minimized.has(win.id) ? ' · minimized' : ''));
    if (isActive) tab.setAttribute('aria-current', 'true');
    tab.onclick = () => stacked ? openStack(tab, group) : choose(win.id);
    return tab;
  }));
  tabBar.replaceChildren(...(pinBox ? [pinBox] : []), ...nodes);
  if (!all.length && resolvedWelcome === 'closed') {
    const empty = document.createElement('span');
    empty.className = 'wtab-empty';
    empty.textContent = 'No open windows';
    tabBar.append(empty);
  }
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

// What a pin is when idle, remembered the first time it runs
function rememberPin(pin) {
  pin.dataset.pinTitle ??= pin.title;
  pin.dataset.pinLabel ??= pin.getAttribute('aria-label') ?? pin.title;
}

/** Show `pin` as its app's window button: label, window count, scope and focus state. */
function runningPin(pin, { id, label, count, local, active, staged = false, stack = null, title, ariaLabel }) {
  rememberPin(pin);
  pin.classList.add('wtab', 'running');
  pin.classList.toggle('local', Boolean(local));
  pin.classList.toggle('shared', !local);
  pin.classList.toggle('active', Boolean(active));
  pin.classList.toggle('staged', Boolean(staged));
  pin.dataset.tabWinId = id;
  pin.disabled = false;
  if (stack) {
    pin.dataset.stack = stack;
    pin.setAttribute('aria-controls', 'window-stack');
    if (!pin.hasAttribute('aria-expanded')) pin.setAttribute('aria-expanded', 'false');
  } else {
    delete pin.dataset.stack;
    pin.removeAttribute('aria-controls');
    pin.removeAttribute('aria-expanded');
  }
  if (active) pin.setAttribute('aria-current', 'true'); else pin.removeAttribute('aria-current');
  let countEl = pin.querySelector(':scope > b.wtab-count');
  let labelEl = pin.querySelector(':scope > span.wtab-label');
  if (count > 1) {
    if (!countEl) { countEl = document.createElement('b'); countEl.className = 'wtab-count'; }
    countEl.textContent = String(count);
  } else countEl?.remove();
  if (!labelEl) { labelEl = document.createElement('span'); labelEl.className = 'wtab-label'; }
  labelEl.textContent = label;
  // Icon, count, then the label last (the taskbar's CSS ellipsizes the last span)
  if (count > 1) pin.append(countEl);
  pin.append(labelEl);
  pin.title = title;
  pin.setAttribute('aria-label', ariaLabel);
}

/** Back to a plain pinned icon that launches its app. */
function idlePin(pin) {
  if (!pin.classList.contains('wtab')) return;
  pin.classList.remove('wtab', 'running', 'local', 'shared', 'active', 'staged');
  delete pin.dataset.tabWinId;
  delete pin.dataset.stack;
  pin.removeAttribute('aria-current');
  pin.removeAttribute('aria-controls');
  pin.removeAttribute('aria-expanded');
  pin.querySelector(':scope > b.wtab-count')?.remove();
  pin.querySelector(':scope > span.wtab-label')?.remove();
  pin.title = pin.dataset.pinTitle ?? pin.title;
  pin.setAttribute('aria-label', pin.dataset.pinLabel ?? pin.title);
  pin.onclick = null;
  pin.draggable = false;
  pin.ondragstart = pin.ondragend = pin.ondragover = pin.ondrop = null;
  if (pin.dataset.launch) pin.disabled = Boolean(document.getElementById(pin.dataset.launch)?.disabled);
}
