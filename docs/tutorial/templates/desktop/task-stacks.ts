// The taskbar's window buttons (#window-tabs): the pinned apps first (.tb-pinned; a running pin is
// its app's window button and gets `data-tab-win-id`, Welcome's is 'welcome'), then a button for
// each other app's windows. A button with several windows (`data-stack`) opens a menu of them.
// Re-rendering updates the buttons in place and moves only what changed place, so a button with
// focus keeps it while windows come and go.
import type { ProgramStatusSummary } from '@tendriller/kit/helpers/terminal-osc';
import { createIcon, displayTitle, iconKey, paintIcon } from './desktop-icons.ts';
import { rovingTarget } from './desktop-a11y.ts';
import { applyTabProgramStatus, highestProgramStatus, programStatusDescriptor } from './program-chrome.ts';
import type { DesktopWindow } from './desktop-store.ts';

/** A window as the taskbar sees it: a private app window carries its catalog entry. */
export type TaskWindow = DesktopWindow & { app?: { id?: string } };

/** The stack `win` belongs to: all terminals together, else one per app (or per window). */
export const stackKey = (win: TaskWindow): string => win.kind === 'terminal' ? 'terminal'
  : JSON.stringify([win.kind, win.appName ?? win.app?.id ?? win.title ?? win.id]);

// Keep the order of the first window of each app. A foreground job can
// change inside a terminal without moving its taskbar entry.
export function taskStacks(windows: readonly TaskWindow[]): TaskWindow[][] {
  const groups = new Map<string, TaskWindow[]>();
  for (const win of windows) {
    const key = stackKey(win);
    if (!groups.has(key)) groups.set(key, []);
    (groups.get(key) as TaskWindow[]).push(win);
  }
  return [...groups.values()];
}

// A pinned taskbar app (its `data-launch`) stands for these windows while they run. Other pins match
// their launcher's `data-app`. Terminals and Pi open as many windows as you like; Files is one.
export type WindowTest = (win: TaskWindow) => boolean;

const PINNED: Record<string, WindowTest> = {
  'open-local-shell': win => win.kind === 'terminal',
  'open-files': win => win.kind === 'file-explorer',
  'open-pi': win => (win.appName ?? win.app?.id) === 'pi',
};
const MULTI = new Set(['open-local-shell', 'open-pi']);

/** Which windows the pin launching `launch` (with launcher `data-app` `app`) stands for, or null. */
export function pinMatcher(launch: string, app: string | null | undefined = null): WindowTest | null {
  if (PINNED[launch]) return PINNED[launch];
  return app ? (win: TaskWindow) => (win.appName ?? win.app?.id) === app : null;
}

/**
 * The taskbar's entries: each pin (`{ launch, match }`, in pin order) with the windows it stands
 * for (a window belongs to the first pin that matches), and the other windows' stacks after them.
 */
export function pinnedTasks(windows: readonly TaskWindow[], pins: readonly { launch: string; match: WindowTest | null }[]) {
  const claimed = new Set<string>();
  const pinned = pins.map(pin => {
    const match = pin.match;
    const group = match ? windows.filter(win => !claimed.has(win.id) && match(win)) : [];
    for (const win of group) claimed.add(win.id);
    return group;
  });
  return { pinned, rest: taskStacks(windows.filter(win => !claimed.has(win.id))) };
}

export interface RenderTasksOptions {
  reconnecting?: boolean;
  focused?: string | null;
  visibleIds: Set<string>;
  minimized: Set<string>;
  running: (win: TaskWindow) => unknown;
  bindDrag: (element: HTMLElement, win: TaskWindow) => unknown;
  select: (id: string) => unknown;
  sharedScope: () => boolean;
  createTerminal: (shared: boolean) => unknown;
  welcomeState?: 'open' | 'minimized' | 'closed';
  statusOf?: (win: TaskWindow) => ProgramStatusSummary | null | undefined;
}

export function renderTasks(tabBar: HTMLElement | null | undefined, all: TaskWindow[], {
  reconnecting,
  focused,
  visibleIds,
  minimized,
  running,
  bindDrag,
  select,
  sharedScope,
  createTerminal,
  welcomeState = 'closed',
  statusOf = () => null,
}: RenderTasksOptions): void {
  if (!tabBar) return;
  // The strip scrolls sideways and shows no scrollbar: a mouse wheel moves it too
  tabBar.onwheel = event => { if (!event.deltaX) tabBar.scrollLeft += event.deltaY; };
  // The stack menu (#window-stack), a native popover: it escapes the scrolling taskbar, closes on
  // a click outside and keeps its rows apart from the taskbar's arrow keys. `data-stack-menu`
  // says which stack it lists, so a re-render updates it in place and closes it only when that
  // stack has gone.
  const menu = document.getElementById('window-stack') as HTMLElement; // in the Desktop's markup
  const stacks = new Map<string | undefined, () => void>();
  const tabs = new Map<string, HTMLElement>();
  /** A row that opens another window. */
  type More = { attribute: string; value?: string; text: string; run: () => unknown };
  function choose(id: string) {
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
  // `more`: a row that opens another window ({ attribute, value, text, run }), or null
  const showStack = (key: string, anchor: HTMLElement, group: TaskWindow[], more: More | null = null, { refresh = false } = {}) => {
    const terminal = group[0]?.kind === 'terminal';
    const hadFocus = menu.contains(document.activeElement);
    // Rows are kept by what they stand for, so the one with focus keeps it
    const old = new Map([...menu.querySelectorAll('button')].map(row => [row.dataset.row, row]));
    const rowFor = (rowKey: string) => {
      const row = old.get(rowKey) ?? document.createElement('button');
      row.type = 'button';
      row.dataset.row = rowKey;
      return row;
    };
    // Put the current window and idle shells within easy reach.
    const priority = (win: TaskWindow) => win.id === focused ? 0 : terminal && running(win) ? 2 : 1;
    const rows = [...group].sort((a, b) => priority(a) - priority(b)).map(win => {
      const row = rowFor('window:' + win.id);
      row.dataset.tabWinId = win.id;
      const text = document.createElement('span');
      const ordinal = win.order ?? group.indexOf(win) + 1;
      const label = displayTitle(win) + (terminal ? ' ' + ordinal : '');
      text.textContent = label;
      const detail = document.createElement('small');
      const statusDesc = programStatusDescriptor(statusOf(win));
      const state = win.id === focused ? 'Current' : minimized.has(win.id) ? 'Minimized' : visibleIds.has(win.id) ? 'On screen' : '';
      detail.textContent = reconnecting ? 'Focus when connected' : [win.isLocal ? 'Local' : 'Shared',
        terminal ? running(win) ? win.appName || 'Running' : 'Shell' : '', statusDesc?.label || '', state].filter(Boolean).join(' · ');
      if (statusDesc) row.dataset.programStatus = statusDesc.state;
      else delete row.dataset.programStatus;
      text.append(detail);
      row.replaceChildren(createIcon(iconKey(win), label), text);
      if (win.id === focused) row.setAttribute('aria-current', 'true'); else row.removeAttribute('aria-current');
      row.onclick = () => {
        menu.hidePopover();
        choose(win.id);
      };
      if (reconnecting) unbindDrag(row); else bindDrag(row, win);
      return row;
    });
    const newRow = ({ attribute, value = '', text, run }: More) => {
      const row = rowFor(attribute);
      row.setAttribute(attribute, value);
      if (row.textContent !== text) row.textContent = text;
      row.onclick = () => { menu.hidePopover(); run(); };
      return row;
    };
    const extra = [];
    if (terminal && !reconnecting) {
      // In a Shared VM a terminal may still open locally: the scope is chosen per window, at launch
      const shared = sharedScope();
      extra.push(newRow({ attribute: 'data-new-terminal', text: shared ? '+ New shared terminal' : '+ New local terminal', run: () => createTerminal(shared) }));
      if (shared) extra.push(newRow({ attribute: 'data-new-private-terminal', text: '+ New local terminal', run: () => createTerminal(false) }));
    } else if (more && !reconnecting) extra.push(newRow(more));
    const heading = terminal ? 'Switch terminal' : 'Switch window';
    const title = menu.querySelector('strong') ?? document.createElement('strong');
    if (title.textContent !== heading) title.textContent = heading;
    const list = menu.querySelector('div') ?? document.createElement('div');
    placeChildren(list, rows);
    placeChildren(menu, [title, list, ...extra]);
    menu.setAttribute('aria-label', heading);
    menu.dataset.stackMenu = key;
    if (!refresh) {
      if (menu.matches(':popover-open')) menu.hidePopover();
      menu.showPopover({ source: anchor } as Parameters<HTMLElement['showPopover']>[0]); // `source` is newer than the DOM types
    }
    const rect = anchor.getBoundingClientRect();
    const bottom = innerHeight - (document.getElementById('taskbar') as HTMLElement).getBoundingClientRect().top + 8;
    menu.style.bottom = bottom + 'px';
    menu.style.maxHeight = Math.max(100, innerHeight - bottom - 8) + 'px';
    menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + 'px';
    anchor.setAttribute('aria-expanded', 'true');
    menu.onbeforetoggle = (event: Event & { newState?: string }) => {
      if (event.newState !== 'closed') return;
      // A button that no longer opens a menu (an idle pin now) says nothing about one
      if (anchor.hasAttribute('aria-expanded')) anchor.setAttribute('aria-expanded', 'false');
      delete menu.dataset.stackMenu;
    };
    menu.onkeydown = event => {
      const buttons = [...menu.querySelectorAll('button')];
      const to = rovingTarget(event.key, buttons.indexOf(document.activeElement as HTMLButtonElement), buttons.length, { orientation: 'vertical' });
      if (to === null) return;
      event.preventDefault();
      event.stopPropagation();
      buttons[to]?.focus();
    };
    // Opening focuses the first row; updating keeps focus, unless its row went with its window
    if (!refresh || (hadFocus && !menu.contains(document.activeElement))) rows[0]?.focus({ preventScroll: true });
  };
  // A stack its button can open: kept for the open menu's update
  const stack = (key: string, anchor: HTMLElement, group: TaskWindow[], more: More | null = null) => {
    stacks.set(key, () => showStack(key, anchor, group, more, { refresh: true }));
    return () => showStack(key, anchor, group, more);
  };
  const welcomeVisible = welcomeState === 'open';
  const pick = (group: TaskWindow[]) => group.find(w => w.id === focused) ?? group.find(w => visibleIds.has(w.id)) ?? group[0];
  // What a window button says for `group`, whose shown window is `win`
  const describe = (group: TaskWindow[], win: TaskWindow, name = '') => {
    const stacked = group.length > 1;
    const terminal = win.kind === 'terminal';
    const isActive = !welcomeVisible && win.id === focused;
    const label = stacked ? (terminal ? 'Terminal' : name || displayTitle(win)) : displayTitle(win);
    return {
      id: win.id, label, count: stacked ? group.length : 0, local: win.isLocal, active: isActive,
      staged: !isActive && visibleIds.has(win.id), stack: stacked ? win.kind ?? 'window' : null,
      base: label + ' · ' + (stacked ? group.length + ' windows' : win.isLocal ? 'Local' : 'Shared'),
      minimized: minimized.has(win.id),
    };
  };

  // Pinned apps live at the start of the taskbar; a running one is its own window button
  const pinBox = tabBar.querySelector('.tb-pinned');
  const pinButtons = pinBox ? ([...pinBox.children].filter(node => node.tagName === 'BUTTON') as HTMLButtonElement[]) : [];
  const welcomePin = pinButtons.find(pin => 'toggleWelcome' in pin.dataset) ?? null;
  const appPins = pinButtons.filter(pin => pin.dataset.launch);
  const launcherOf = (pin: HTMLElement) => document.getElementById(pin.dataset.launch as string);
  const { pinned, rest } = pinnedTasks(all, appPins.map(pin => ({ launch: pin.dataset.launch as string, match: pinMatcher(pin.dataset.launch as string, launcherOf(pin)?.dataset.app) })));
  if (welcomePin) {
    // Its click is the pin's own (data-toggle-welcome): open or minimize
    if (welcomeState === 'open' || welcomeState === 'minimized') {
      const base = 'Welcome · Local';
      rememberPin(welcomePin);
      paintTask(welcomePin, {
        id: 'welcome', label: 'Welcome', count: 0, local: true, active: welcomeVisible,
        title: welcomeVisible ? 'Welcome · click to minimize to taskbar' : 'Welcome · click to reopen',
        ariaLabel: welcomeVisible ? base : base + ' · minimized',
      });
    } else idlePin(welcomePin);
  }
  appPins.forEach((pin, index) => {
    const launch = pin.dataset.launch as string;
    const multi = MULTI.has(launch);
    // Middle-click opens another window of a multi-window app, running or not
    pin.onauxclick = multi ? event => {
      if (event.button !== 1) return;
      event.preventDefault();
      launcherOf(pin)?.click();
    } : null;
    const group = pinned[index];
    if (!group?.length) { idlePin(pin); return; }
    const win = pick(group);
    if (!win) { idlePin(pin); return; }
    rememberPin(pin);
    const name = pin.dataset.pinTitle || displayTitle(win);
    const task = describe(group, win, name);
    paintTask(pin, {
      ...task, title: task.base + (multi ? ' · Shift+click or middle-click opens another' : ''),
      ariaLabel: task.base + (task.minimized ? ' · minimized' : ''),
    });
    applyTabProgramStatus(pin, highestProgramStatus(group.map(w => statusOf(w))));
    for (const w of group) tabs.set(w.id, pin);
    if (reconnecting) unbindDrag(pin); else bindDrag(pin, win);
    // Another window of a multi-window app: its launcher (the stack's "+ New …" row does the same)
    const another = multi && win.kind !== 'terminal'
      ? { attribute: 'data-new-window', value: launch, text: '+ New ' + name, run: () => launcherOf(pin)?.click() } : null;
    const openStack = stack('pin:' + launch, pin, group, another);
    pin.onclick = event => {
      // Shift+click opens another: the click reaches the launcher (desktop-shell.mjs's shortcuts)
      if (event.shiftKey && multi) return;
      event.stopPropagation();
      // A second click on the current window offers the others and a new one
      if (task.count || (task.active && multi)) openStack();
      else choose(win.id);
    };
  });

  // The other apps' buttons, kept by their stack so a re-render reuses them
  const previous = new Map(([...tabBar.children] as HTMLButtonElement[]).filter(node => node.dataset.taskKey).map(node => [node.dataset.taskKey, node]));
  const nodes = rest.flatMap(group => {
    const win = pick(group);
    if (!win) return [];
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
    const glyph = tab.firstElementChild as HTMLElement; // made with the button
    if (glyph.dataset.painted !== icon + '\n' + task.label) {
      paintIcon(glyph, icon, task.label);
      glyph.dataset.painted = icon + '\n' + task.label;
    }
    paintTask(tab, { ...task, title: task.base, ariaLabel: task.base + (task.minimized ? ' · minimized' : '') });
    applyTabProgramStatus(tab, highestProgramStatus(group.map(w => statusOf(w))));
    for (const w of group) tabs.set(w.id, tab);
    if (reconnecting) unbindDrag(tab); else bindDrag(tab, win);
    const openStack = task.count ? stack('tab:' + key, tab, group) : null;
    tab.onclick = () => openStack ? openStack() : choose(win.id);
    return [tab];
  });
  let empty = tabBar.querySelector<HTMLElement>('.wtab-empty');
  if (!empty) {
    empty = document.createElement('span');
    empty.className = 'wtab-empty';
    empty.textContent = 'No open windows';
  }
  const nothing = !all.length && welcomeState === 'closed';
  if (empty.hidden === nothing) empty.hidden = !nothing;
  placeChildren(tabBar, [...(pinBox ? [pinBox] : []), ...nodes, empty]);

  // Other Terminal shortcuts (the desktop's icon) offer the open terminals and a new one
  const terminals = all.filter(w => w.kind === 'terminal');
  [...document.querySelectorAll<HTMLElement>('[data-launch="open-local-shell"]')].forEach((anchor, index) => {
    if (pinBox?.contains(anchor)) return;
    const openStack = terminals.length ? stack('terminals:' + index, anchor, terminals) : null;
    anchor.onclick = event => {
      if (!openStack) return;
      event.stopPropagation();
      openStack();
    };
  });

  // The open menu follows its stack: updated in place, closed once the stack has gone
  if (menu.matches(':popover-open')) {
    const update = stacks.get(menu.dataset.stackMenu);
    if (update) update(); else menu.hidePopover();
  }
}

/**
 * Make `nodes` the children of `parent`, in order, moving only what is out of place: a button that
 * stays is never taken out of the page, so it keeps focus (and a screen reader its place).
 */
export function placeChildren(parent: Element, nodes: readonly Element[]): void {
  nodes.forEach((node, index) => {
    const at = parent.children[index] ?? null;
    if (at !== node) parent.insertBefore(node, at);
  });
  for (const extra of [...parent.children].slice(nodes.length)) extra.remove();
}

// What a pin is when idle, remembered the first time it runs
function rememberPin(pin: HTMLButtonElement): void {
  pin.dataset.pinTitle ??= pin.title;
  pin.dataset.pinLabel ??= pin.getAttribute('aria-label') ?? pin.title;
}

/** What a window button shows. */
type TaskPaint = {
  id: string;
  label: string;
  count: number;
  local?: boolean;
  active: boolean;
  staged?: boolean;
  stack?: string | null;
  title: string;
  ariaLabel: string;
};

/**
 * Show `button` as a window button: label, window count, scope and focus state. Its icon stays
 * first; the count and the label follow (the taskbar's CSS ellipsizes the last span).
 */
function paintTask(button: HTMLButtonElement, { id, label, count, local, active, staged = false, stack = null, title, ariaLabel }: TaskPaint): void {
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
  if (count > 1 && (countEl as Element).nextElementSibling !== labelEl) button.append(countEl as Element);
  if (button.lastElementChild !== labelEl) button.append(labelEl);
  button.title = title;
  button.setAttribute('aria-label', ariaLabel);
}

function unbindDrag(button: HTMLElement): void {
  button.draggable = false;
  button.ondragstart = button.ondragend = button.ondragover = button.ondrop = null;
}

/** Back to a plain pinned icon that launches its app. */
function idlePin(pin: HTMLButtonElement): void {
  if (!pin.classList.contains('wtab')) return;
  pin.classList.remove('wtab', 'local', 'shared', 'active', 'staged');
  delete pin.dataset.tabWinId;
  delete pin.dataset.stack;
  pin.removeAttribute('aria-current');
  pin.removeAttribute('aria-controls');
  pin.removeAttribute('aria-expanded');
  pin.querySelector('.wtab-count')?.remove();
  pin.querySelector('.wtab-label')?.remove();
  applyTabProgramStatus(pin, null);
  pin.title = pin.dataset.pinTitle ?? pin.title;
  pin.setAttribute('aria-label', pin.dataset.pinLabel ?? pin.title);
  pin.onclick = null;
  unbindDrag(pin);
  if (pin.dataset.launch) pin.disabled = Boolean((document.getElementById(pin.dataset.launch) as HTMLButtonElement | null)?.disabled);
}
