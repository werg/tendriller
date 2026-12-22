// Desktop chrome around the tiling window manager: status bar, taskbar,
// app drawer, desktop shortcuts and the Welcome window. Window placement
// itself stays in page.mjs.
import { parseDeepLink } from '@tendriller/kit/helpers/deep-link';
import { parseRouteHash } from '@tendriller/kit/helpers/router';
import { hydrateIcons } from './desktop-icons.mjs';
import { copyWithFeedback } from './desktop-design.mjs';
import { keyLabel } from './desktop-keys.mjs';
import { popoverRight } from './desktop-a11y.mjs';
import { WELCOME_ANCHORS as ANCHORS, arrivalPlan, desktopLink } from './desktop-links.mjs';

/** @param {string} id @returns {PageElement} */
const $ = id => /** @type {PageElement} */ (document.getElementById(id));
// The old origin-wide flag was also set by peer windows during initial sync.
// Only an intentional dismissal counts, separately for each Desktop.
const seenKey = () => 'chronolog.desktop.welcome-dismissed:' + location.pathname;
const WELCOME_ANCHORS = new Set(ANCHORS);

function remember(state = 'minimized') { try { localStorage.setItem(seenKey(), state); } catch {} }
function rememberedState() {
  try {
    const value = localStorage.getItem(seenKey());
    if (value === 'closed') return 'closed';
    if (value === 'minimized' || value === '1') return 'minimized';
    return null;
  } catch { return null; }
}

function syncWelcomeTaskbar(/** @type {boolean} */ open) {
  const btn = $('tb-welcome');
  if (!btn) return;
  btn.classList.toggle('active', open);
  btn.setAttribute('aria-pressed', String(open));
}

export function welcomeTabState() {
  const welcome = $('welcome');
  if (!welcome) return 'closed';
  if (!welcome.hidden) return 'open';
  return welcome.dataset.state === 'minimized' ? 'minimized' : 'closed';
}

export function openWelcome(/** @type {string | undefined} */ anchor = undefined) {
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
    else /** @type {HTMLElement} in index.html */ (welcome.querySelector('.welcome-scroll')).scrollTop = 0;
  });
}

export function minimizeWelcome() {
  const welcome = $('welcome');
  if (!welcome || welcome.hidden) return;
  welcome.dataset.state = 'minimized';
  welcome.hidden = true;
  $('desktop').inert = false;
  syncWelcomeTaskbar(false);
  remember('minimized');
  welcome.dispatchEvent(new Event('welcomechange'));
}

export function closeWelcome() {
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

function closeDrawer() {
  const drawer = $('sidebar');
  if (!drawer.classList.contains('dock-open')) return;
  drawer.classList.remove('dock-open');
  $('dock-toggle').setAttribute('aria-expanded', 'false');
}

function mountClock() {
  const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const long = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  const tick = () => {
    const now = new Date();
    $('sb-clock').textContent = `${day.format(now)}  ${time.format(now)}`;
    /** @type {HTMLTimeElement} */ ($('sb-clock')).dateTime = now.toISOString();
    $('widget-time').textContent = time.format(now);
    $('widget-date').textContent = long.format(now);
    setTimeout(tick, 60_000 - (Date.now() % 60_000) + 50);
  };
  tick();
}

// Shortcuts (taskbar, desktop, drawer) forward to the real launcher so the
// workspace's startup queue and enablement rules apply unchanged.
function mountShortcuts() {
  const proxies = /** @type {HTMLButtonElement[]} */ ([...document.querySelectorAll('[data-launch]')]);
  const mirror = () => {
    for (const proxy of proxies) {
      const target = $(/** @type {string} the selector requires it */ (proxy.dataset.launch));
      if (!target) { proxy.hidden = true; continue; }
      // Writing an unchanged boolean attribute still queues a mutation.
      if (proxy.disabled !== target.disabled) proxy.disabled = /** @type {boolean} */ (target.disabled);
      if (proxy.hidden !== target.hidden) proxy.hidden = target.hidden;
    }
  };
  const targets = new Set(proxies.map(p => $(/** @type {string} */ (p.dataset.launch))).filter(Boolean));
  const watch = new MutationObserver(mirror);
  for (const target of targets) watch.observe(target, { attributes: true, attributeFilter: ['disabled', 'hidden'] });
  mirror();
  document.addEventListener('click', event => {
    const proxy = /** @type {HTMLElement} */ (event.target).closest?.('[data-launch]');
    if (proxy) {
      closeDrawer();
      $(/** @type {string} */ (/** @type {HTMLElement} */ (proxy).dataset.launch))?.click();
      return;
    }
    if (/** @type {HTMLElement} */ (event.target).closest?.('[data-toggle-welcome]')) {
      if ($('welcome').hidden) openWelcome(); else minimizeWelcome();
    } else if (/** @type {HTMLElement} */ (event.target).closest?.('[data-open-welcome]')) openWelcome();
    else if (/** @type {HTMLElement} */ (event.target).closest?.('[data-close-welcome]')) minimizeWelcome();
    else if (/** @type {HTMLElement} */ (event.target).closest?.('[data-open-apps]')) {
      if (!$('sidebar').classList.contains('dock-open')) $('dock-toggle').click();
    }
  });
}

function mountWelcome() {
  const welcome = $('welcome');
  $('welcome-close').onclick = closeWelcome;
  // Anything launched from the Welcome window reveals the desktop. This runs
  // before the startup queue, which may stop the event at the document.
  window.addEventListener('click', event => {
    if (welcome.hidden) return;
    const button = /** @type {HTMLElement} */ (event.target).closest?.('button');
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
    btn.addEventListener('click', () => void copyWithFeedback(btn, /** @type {string} the selector requires it */ (btn.dataset.copyCmd)));
  }
  for (const link of welcome.querySelectorAll('a[href^="#"]')) {
    const id = /** @type {string} the selector requires it */ (link.getAttribute('href')).slice(1);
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
  /** @returns {{ kind: string, anchor?: string } | null} */
  const link = () => {
    const route = parseRouteHash(location.hash, { defaultPath: '/' });
    return /** @type {{ kind: string, anchor?: string } | null} */ (desktopLink({ route, search: location.search }) ?? parseDeepLink(route));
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

function mountDrawer() {
  const drawer = $('sidebar');
  const search = $('drawer-search');
  const toggle = $('dock-toggle');
  const sections = [...drawer.querySelectorAll('.drawer-cat')];
  const filter = () => {
    const query = /** @type {string} an input */ (search.value).trim().toLowerCase();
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
    if (event.key === 'Enter') {
      const first = /** @type {HTMLButtonElement[]} */ ([...drawer.querySelectorAll('.dock-grid > button, #room-packages button')])
        .find(b => b.style.display !== 'none' && !b.hidden && !b.disabled && b.offsetParent);
      if (first) { event.preventDefault(); first.click(); }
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
    if (drawer.contains(/** @type {Node} */ (event.target)) || toggle.contains(/** @type {Node} */ (event.target))) return;
    closeDrawer();
  });
  // Tabbing out of the drawer closes it, as a click outside does (a click on its own background moves focus nowhere)
  drawer.addEventListener('focusout', event => {
    const next = /** @type {Node | null} */ (event.relatedTarget);
    if (!next || drawer.contains(next) || toggle.contains(next)) return;
    closeDrawer();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (drawer.classList.contains('dock-open')) { closeDrawer(); toggle.focus(); }
    else if (!$('welcome').hidden && !document.querySelector(':popover-open, dialog[open]')) minimizeWelcome();
  });
}

function mountStatusBar() {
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
  const place = (/** @type {Element} */ pop, /** @type {number} */ width) => {
    const button = document.querySelector(`[popovertarget="${pop.id}"]`);
    const rect = button?.getBoundingClientRect();
    const viewport = document.documentElement.clientWidth || innerWidth;
    /** @type {HTMLElement} */ (pop).style.right = popoverRight({ viewport, triggerRight: rect?.width ? rect.right : NaN, width }) + 'px';
  };
  for (const pop of document.querySelectorAll('.sb-pop')) {
    pop.addEventListener('beforetoggle', event => {
      if (/** @type {ToggleEvent} */ (event).newState !== 'open') return;
      // Not laid out yet: assume the CSS width, min(364px, 100vw - 16px)
      place(pop, Math.min(364, (document.documentElement.clientWidth || innerWidth) - 16));
      closeDrawer();
    });
    pop.addEventListener('toggle', event => { const width = /** @type {HTMLElement} */ (pop).offsetWidth; if (/** @type {ToggleEvent} */ (event).newState === 'open' && width) place(pop, width); });
  }
}

function hydrateKeyHints() {
  const modK = keyLabel('Mod+K');
  for (const el of document.querySelectorAll('[data-kbd="mod-k"]')) el.textContent = modK;
  const pal = $('open-palette');
  if (pal) pal.title = `Search apps, windows and files (${modK})`;
}

export function mountDesktopShell() {
  hydrateIcons();
  hydrateKeyHints();
  mountClock();
  mountShortcuts();
  mountWelcome();
  mountDrawer();
  mountStatusBar();
}
