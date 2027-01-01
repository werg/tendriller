// Desktop chrome around the tiling window manager: status bar, taskbar,
// app drawer, desktop shortcuts and the Welcome window. Window placement
// itself stays in page.mjs.
import { parseDeepLink } from '@tendriller/kit/helpers/deep-link';
import { parseRouteHash } from '@tendriller/kit/helpers/router';
import { hydrateIcons } from './desktop-icons.ts';
import { copyWithFeedback } from './desktop-design.ts';
import { keyLabel } from './desktop-keys.ts';
import { popoverRight } from './desktop-a11y.ts';
import { WELCOME_ANCHORS as ANCHORS, arrivalPlan, desktopLink } from './desktop-links.ts';

const $ = (id: string): PageElement => document.getElementById(id) as PageElement;
// The old origin-wide flag was also set by peer windows during initial sync.
// Only an intentional dismissal counts, separately for each Desktop.
const seenKey = () => 'chronolog.desktop.welcome-dismissed:' + location.pathname;
const WELCOME_ANCHORS = new Set(ANCHORS);

function remember(state = 'minimized'): void { try { localStorage.setItem(seenKey(), state); } catch {} }
function rememberedState(): 'closed' | 'minimized' | null {
  try {
    const value = localStorage.getItem(seenKey());
    if (value === 'closed') return 'closed';
    if (value === 'minimized' || value === '1') return 'minimized';
    return null;
  } catch { return null; }
}

function syncWelcomeTaskbar(open: boolean): void {
  const btn = $('tb-welcome');
  if (!btn) return;
  btn.classList.toggle('active', open);
  btn.setAttribute('aria-pressed', String(open));
}

export function welcomeTabState(): 'open' | 'minimized' | 'closed' {
  const welcome = $('welcome');
  if (!welcome) return 'closed';
  if (!welcome.hidden) return 'open';
  return welcome.dataset.state === 'minimized' ? 'minimized' : 'closed';
}

export function openWelcome(anchor?: string): void {
  const welcome = $('welcome');
  closeDrawer();
  $('desktop').inert = true;
  welcome.dataset.state = 'open';
  welcome.hidden = false;
  syncWelcomeTaskbar(true);
  welcome.focus({ preventScroll: true });
  welcome.dispatchEvent(new Event('welcomechange'));
  const target = anchor && welcome.querySelector('#' + CSS.escape(anchor));
  requestAnimationFrame(() => {
    if (target) target.scrollIntoView({ block: 'start' });
    else (welcome.querySelector('.welcome-scroll') as HTMLElement).scrollTop = 0; // in index.html
  });
}

export function minimizeWelcome(): void {
  const welcome = $('welcome');
  if (!welcome || welcome.hidden) return;
  welcome.dataset.state = 'minimized';
  welcome.hidden = true;
  $('desktop').inert = false;
  syncWelcomeTaskbar(false);
  remember('minimized');
  welcome.dispatchEvent(new Event('welcomechange'));
}

export function closeWelcome(): void {
  const welcome = $('welcome');
  if (!welcome) return;
  const wasChanged = !welcome.hidden || welcome.dataset.state !== 'closed';
  welcome.dataset.state = 'closed';
  welcome.hidden = true;
  $('desktop').inert = false;
  syncWelcomeTaskbar(false);
  remember('closed');
  if (wasChanged) welcome.dispatchEvent(new Event('welcomechange'));
}

function closeDrawer(): void {
  const drawer = $('sidebar');
  if (!drawer.classList.contains('dock-open')) return;
  drawer.classList.remove('dock-open');
  $('dock-toggle').setAttribute('aria-expanded', 'false');
}

function mountClock(): void {
  const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const tick = () => {
    const now = new Date();
    $('sb-clock').textContent = `${day.format(now)}  ${time.format(now)}`;
    ($('sb-clock') as HTMLTimeElement).dateTime = now.toISOString();
    setTimeout(tick, 60_000 - (Date.now() % 60_000) + 50);
  };
  tick();
}

// Shortcuts (taskbar, desktop, drawer) forward to the real launcher so the
// workspace's startup queue and enablement rules apply unchanged.
function mountShortcuts(): void {
  const proxies = [...document.querySelectorAll('[data-launch]')] as HTMLButtonElement[];
  const mirror = () => {
    for (const proxy of proxies) {
      const target = $(proxy.dataset.launch as string); // the selector requires it
      if (!target) { proxy.hidden = true; continue; }
      // Writing an unchanged boolean attribute still queues a mutation.
      if (proxy.disabled !== target.disabled) proxy.disabled = target.disabled as boolean;
      if (proxy.hidden !== target.hidden) proxy.hidden = target.hidden;
    }
  };
  const targets = new Set(proxies.map(p => $(p.dataset.launch as string)).filter(Boolean));
  const watch = new MutationObserver(mirror);
  for (const target of targets) watch.observe(target, { attributes: true, attributeFilter: ['disabled', 'hidden'] });
  mirror();
  document.addEventListener('click', event => {
    const proxy = (event.target as HTMLElement).closest?.('[data-launch]');
    if (proxy) {
      closeDrawer();
      $((proxy as HTMLElement).dataset.launch as string)?.click();
      return;
    }
    if ((event.target as HTMLElement).closest?.('[data-toggle-welcome]')) {
      if ($('welcome').hidden) openWelcome(); else minimizeWelcome();
    } else if ((event.target as HTMLElement).closest?.('[data-open-welcome]')) openWelcome();
    else if ((event.target as HTMLElement).closest?.('[data-close-welcome]')) minimizeWelcome();
    else if ((event.target as HTMLElement).closest?.('[data-open-apps]')) {
      if (!$('sidebar').classList.contains('dock-open')) $('dock-toggle').click();
    }
  });
}

function mountWelcome(): void {
  const welcome = $('welcome');
  $('welcome-close').onclick = closeWelcome;
  // Anything launched from the Welcome window reveals the desktop. This runs
  // before the startup queue, which may stop the event at the document.
  window.addEventListener('click', event => {
    if (welcome.hidden) return;
    const button = (event.target as HTMLElement).closest?.('button');
    if (!button || button.disabled || button.matches('[data-open-welcome], [data-stay-welcome]')) return;
    if (button.closest('#welcome') && button.id !== 'welcome-close'
      && (!button.closest('.crdt-card') || button.matches('[data-scene]'))) minimizeWelcome();
    else if (button.matches('#sidebar .dock-grid > button, #room-packages button, #app-copies button')) minimizeWelcome();
  }, true);
  const secondTab = $('welcome-second-tab');
  if (secondTab) {
    const url = new URL(location.href);
    url.hash = '';
    secondTab.href = url.toString();
  }
  const copyLink = $('welcome-copy-link');
  if (copyLink) {
    copyLink.addEventListener('click', () => {
      const url = new URL(location.href);
      url.hash = '';
      void copyWithFeedback(copyLink, url.toString());
    });
  }
  for (const btn of welcome.querySelectorAll('[data-copy-cmd]')) {
    btn.addEventListener('click', () => void copyWithFeedback(btn, btn.dataset.copyCmd as string));
  }
  for (const link of welcome.querySelectorAll('a[href^="#"]')) {
    const id = (link.getAttribute('href') as string).slice(1);
    if (!WELCOME_ANCHORS.has(id)) continue;
    link.addEventListener('click', event => {
      event.preventDefault();
      welcome.querySelector('#' + CSS.escape(id))?.scrollIntoView({ block: 'start' });
    });
  }
  // The room can restore or mount windows at any time. Only this visitor's
  // navigation may reveal them or persist a dismissal.
  // A Welcome link opens its section; any other desktop link (desktop-links.mjs) keeps the window
  // closed, so the visitor lands in what the link opens. A plain first visit opens it at the top.
  const link = (): { kind: string; anchor?: string } | null => {
    const route = parseRouteHash(location.hash, { defaultPath: '/' });
    return (desktopLink({ route, search: location.search }) ?? parseDeepLink(route)) as { kind: string; anchor?: string } | null;
  };
  addEventListener('hashchange', () => {
    const next = link();
    if (next?.kind === 'welcome') openWelcome(next.anchor);
    else if (next) minimizeWelcome();
  });
  const saved = rememberedState();
  const { welcome: anchor } = arrivalPlan(link(), { seen: saved !== null });
  if (anchor) openWelcome(anchor);
  else if (saved !== 'closed') {
    // Returning visitor (minimized) or deep-link arrival: keep Welcome tucked in the taskbar.
    welcome.dataset.state = 'minimized';
    welcome.hidden = true;
    syncWelcomeTaskbar(false);
  }
}

function mountDrawer(): void {
  const drawer = $('sidebar');
  const search = $('drawer-search');
  const toggle = $('dock-toggle');
  const sections = [...drawer.querySelectorAll('.drawer-cat')];
  const filter = () => {
    const query = (search.value as string).trim().toLowerCase();
    let any = false;
    for (const section of sections) {
      const buttons = section.querySelectorAll('.dock-grid > button, #room-packages button');
      let shown = 0;
      for (const button of buttons) {
        // A launcher can list what it contains, e.g. the games in Puzzles.
        const match = !query || `${button.textContent} ${button.dataset.keywords ?? ''}`.toLowerCase().includes(query);
        button.style.display = match ? '' : 'none';
        if (match && !button.hidden) shown++;
      }
      section.style.display = query && !shown ? 'none' : '';
      any ||= shown > 0;
    }
    $('drawer-empty').hidden = !query || any;
  };
  search.addEventListener('input', filter);
  search.addEventListener('keydown', event => {
    const visibleButtons = () => ([...drawer.querySelectorAll('.dock-grid > button, #room-packages button')] as HTMLButtonElement[])
      .filter(b => b.style.display !== 'none' && !b.hidden && !b.disabled && b.offsetParent);
    if (event.key === 'Enter') {
      const first = visibleButtons()[0];
      if (first) { event.preventDefault(); first.click(); }
    } else if (event.key === 'ArrowDown') {
      const first = visibleButtons()[0];
      if (first) { event.preventDefault(); first.focus(); }
    }
  });
  new MutationObserver(() => {
    const open = drawer.classList.contains('dock-open');
    if (open) {
      search.value = '';
      filter();
      drawer.dispatchEvent(new Event('drawer:open'));
      requestAnimationFrame(() => search.focus({ preventScroll: true }));
    }
  }).observe(drawer, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('pointerdown', event => {
    if (!drawer.classList.contains('dock-open')) return;
    if (drawer.contains(event.target as Node) || toggle.contains(event.target as Node)) return;
    closeDrawer();
  });
  // Tabbing out of the drawer closes it, as a click outside does (a click on its own background moves focus nowhere)
  drawer.addEventListener('focusout', event => {
    const next = event.relatedTarget as Node | null;
    if (!next || drawer.contains(next) || toggle.contains(next)) return;
    closeDrawer();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (drawer.classList.contains('dock-open')) { closeDrawer(); toggle.focus(); }
    else if (!$('welcome').hidden && !document.querySelector(':popover-open, dialog[open]')) minimizeWelcome();
  });
}

function mountStatusBar(): void {
  // Window titles name the focused window; the status bar keeps the session, agent and trust chips.
  const people = () => {
    // `#presence-list` renders remote peers only; total participants includes this tab.
    const remote = $('presence-list').querySelectorAll('.presence-pill').length;
    $('people-count').textContent = String(remote + 1);
  };
  new MutationObserver(people).observe($('presence-list'), { childList: true, subtree: true });
  people();
  // Popovers open under their status bar button (or at the right edge when it is hidden), moved
  // left only as far as keeps them inside a narrow view. Under 520 px CSS spans them edge to edge.
  // The desktop name opens Settings from script: it is a popup trigger too (desktop-a11y.mjs).
  $('sb-desktop-name')?.setAttribute('aria-haspopup', 'dialog');
  $('sb-desktop-name')?.setAttribute('aria-expanded', 'false');
  const place = (pop: Element, width: number) => {
    const button = document.querySelector(`[popovertarget="${pop.id}"]`);
    const rect = button?.getBoundingClientRect();
    const viewport = document.documentElement.clientWidth || innerWidth;
    (pop as HTMLElement).style.right = popoverRight({ viewport, triggerRight: rect?.width ? rect.right : NaN, width }) + 'px';
  };
  for (const pop of document.querySelectorAll('.sb-pop')) {
    pop.addEventListener('beforetoggle', event => {
      if ((event as ToggleEvent).newState !== 'open') return;
      // Not laid out yet: assume the CSS width, min(364px, 100vw - 16px)
      place(pop, Math.min(364, (document.documentElement.clientWidth || innerWidth) - 16));
      closeDrawer();
    });
    pop.addEventListener('toggle', event => { const width = (pop as HTMLElement).offsetWidth; if ((event as ToggleEvent).newState === 'open' && width) place(pop, width); });
  }
}

function hydrateKeyHints(): void {
  const modK = keyLabel('Mod+K');
  for (const el of document.querySelectorAll('[data-kbd="mod-k"]')) el.textContent = modK;
  const pal = $('open-palette');
  if (pal) pal.title = `Search apps, windows and files (${modK})`;
}

export function mountDesktopShell(): void {
  hydrateIcons();
  hydrateKeyHints();
  mountClock();
  mountShortcuts();
  mountWelcome();
  mountDrawer();
  mountStatusBar();
}
