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
  const openStack = (anchor, group) => {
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
    showStack(anchor, terminal ? 'Switch terminal' : 'Switch window', rows, create);
  };
  const resolvedWelcome = welcomeState ?? (welcomeOpen ? 'open' : 'closed');
  const welcomeVisible = resolvedWelcome === 'open';
  const nodes = [];
  if (resolvedWelcome === 'open' || resolvedWelcome === 'minimized') {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'wtab local' + (welcomeVisible ? ' active' : '');
    tab.dataset.tabWinId = 'welcome';
    tab.append(createIcon('home', 'Welcome'));
    const label = document.createElement('span');
    label.textContent = 'Welcome';
    tab.append(label);
    tab.title = welcomeVisible ? 'Welcome · click to minimize to taskbar' : 'Welcome · click to reopen';
    tab.setAttribute('aria-label', welcomeVisible ? 'Welcome · Private' : 'Welcome · Private · minimized');
    if (welcomeVisible) tab.setAttribute('aria-current', 'true');
    tab.onclick = () => onWelcome?.();
    nodes.push(tab);
  }
  nodes.push(...taskStacks(all).map(group => {
    const win = group.find(w => w.id === focused) ?? group.find(w => visibleIds.has(w.id)) ?? group[0];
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
  tabBar.replaceChildren(...nodes);
  if (!all.length && resolvedWelcome === 'closed') {
    const empty = document.createElement('span');
    empty.className = 'wtab-empty';
    empty.textContent = 'No open windows';
    tabBar.append(empty);
  }
  for (const anchor of document.querySelectorAll('[data-launch="open-local-shell"]')) {
    anchor.onclick = event => {
      const terminals = all.filter(w => w.kind === 'terminal');
      if (!terminals.length) return;
      event.stopPropagation();
      openStack(anchor, terminals);
    };
  }
}
