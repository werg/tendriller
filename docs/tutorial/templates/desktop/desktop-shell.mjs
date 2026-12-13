// Desktop chrome around the tiling window manager: status bar, taskbar,
// app drawer, desktop shortcuts and the Welcome window. Window placement
// itself stays in page.mjs.
import { decorateLauncher, hydrateIcons } from './desktop-icons.mjs';

const $ = id => document.getElementById(id);
const SEEN = 'chronolog.desktop.welcomed';
const WELCOME_ANCHORS = new Set(['overview', 'featured-apps', 'chronolog-crdt', 'process-reducer', 'shared-input', 'building-tools']);

function remember() { try { localStorage.setItem(SEEN, '1'); } catch {} }
function seen() { try { return localStorage.getItem(SEEN) === '1'; } catch { return false; } }

export function openWelcome(anchor) {
  const welcome = $('welcome');
  closeDrawer();
  welcome.hidden = false;
  const target = anchor && welcome.querySelector('#' + CSS.escape(anchor));
  requestAnimationFrame(() => {
    if (target) target.scrollIntoView({ block: 'start' });
    else welcome.querySelector('.welcome-scroll').scrollTop = 0;
  });
}

export function closeWelcome() {
  if ($('welcome').hidden) return;
  $('welcome').hidden = true;
  remember();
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
    $('sb-clock').dateTime = now.toISOString();
    $('widget-time').textContent = time.format(now);
    $('widget-date').textContent = long.format(now);
    setTimeout(tick, 60_000 - (Date.now() % 60_000) + 50);
  };
  tick();
}

// Shortcuts (taskbar, desktop, drawer) forward to the real launcher so the
// workspace's startup queue and enablement rules apply unchanged.
function mountShortcuts() {
  const proxies = [...document.querySelectorAll('[data-launch]')];
  const mirror = () => {
    for (const proxy of proxies) {
      const target = $(proxy.dataset.launch);
      if (!target) { proxy.hidden = true; continue; }
      // Writing an unchanged boolean attribute still queues a mutation.
      if (proxy.disabled !== target.disabled) proxy.disabled = target.disabled;
      if (proxy.hidden !== target.hidden) proxy.hidden = target.hidden;
    }
  };
  const targets = new Set(proxies.map(p => $(p.dataset.launch)).filter(Boolean));
  const watch = new MutationObserver(mirror);
  for (const target of targets) watch.observe(target, { attributes: true, attributeFilter: ['disabled', 'hidden'] });
  mirror();
  document.addEventListener('click', event => {
    const proxy = event.target.closest?.('[data-launch]');
    if (proxy) {
      closeDrawer();
      $(proxy.dataset.launch)?.click();
      return;
    }
    if (event.target.closest?.('[data-open-welcome]')) openWelcome();
    else if (event.target.closest?.('[data-close-welcome]')) closeWelcome();
    else if (event.target.closest?.('[data-open-apps]')) {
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
    const button = event.target.closest?.('#welcome button');
    if (button && !button.closest('.crdt-card') && button.id !== 'welcome-close') closeWelcome();
  }, true);
  for (const link of welcome.querySelectorAll('a[href^="#"]')) {
    const id = link.getAttribute('href').slice(1);
    if (!WELCOME_ANCHORS.has(id)) continue;
    link.addEventListener('click', event => {
      event.preventDefault();
      welcome.querySelector('#' + CSS.escape(id))?.scrollIntoView({ block: 'start' });
    });
  }
  new MutationObserver(records => {
    if (records.some(r => [...r.addedNodes].some(n => n.classList?.contains('wm-window')))) closeWelcome();
  }).observe($('desktop'), { childList: true });
  const fromHash = () => {
    const id = decodeURIComponent(location.hash.slice(1));
    if (WELCOME_ANCHORS.has(id)) openWelcome(id);
  };
  addEventListener('hashchange', fromHash);
  const params = new URLSearchParams(location.search);
  if (WELCOME_ANCHORS.has(location.hash.slice(1))) fromHash();
  else if (!seen() && !params.has('demo') && !location.hash.startsWith('#fifteen=')) openWelcome();
}

function mountDrawer() {
  const drawer = $('sidebar');
  const search = $('drawer-search');
  const toggle = $('dock-toggle');
  const sections = [...drawer.querySelectorAll('.drawer-cat')];
  const subs = [...drawer.querySelectorAll('.drawer-sub')];
  let subState = null;
  const filter = () => {
    const query = search.value.trim().toLowerCase();
    if (query && !subState) subState = subs.map(d => d.open);
    if (!query && subState) { subs.forEach((d, i) => { d.open = subState[i]; }); subState = null; }
    let any = false;
    for (const section of sections) {
      const buttons = section.querySelectorAll('.dock-grid > button, #room-packages button');
      let shown = 0;
      for (const button of buttons) {
        const match = !query || button.textContent.toLowerCase().includes(query);
        button.style.display = match ? '' : 'none';
        if (match && !button.hidden) shown++;
      }
      section.style.display = query && !shown ? 'none' : '';
      if (query && shown) for (const d of section.querySelectorAll('.drawer-sub')) d.open = true;
      any ||= shown > 0;
    }
    $('drawer-empty').hidden = !query || any;
  };
  search.addEventListener('input', filter);
  search.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      const first = [...drawer.querySelectorAll('.dock-grid > button, #room-packages button')]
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
    if (drawer.contains(event.target) || toggle.contains(event.target)) return;
    closeDrawer();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (drawer.classList.contains('dock-open')) { closeDrawer(); toggle.focus(); }
    else if (!$('welcome').hidden && !document.querySelector(':popover-open, dialog[open]')) closeWelcome();
  });
  // Launchers built by other modules get icons and a name element.
  for (const list of ['local-launchers', 'create-apps', 'puzzle-launchers'].map($)) {
    const decorate = () => { for (const b of list.querySelectorAll(':scope > button')) decorateLauncher(b); };
    new MutationObserver(decorate).observe(list, { childList: true });
    decorate();
  }
}

function mountStatusBar() {
  // The focused window's name, as on a classic menu bar.
  const desktop = $('desktop');
  const focus = $('sb-focus');
  const syncFocus = () => {
    const title = desktop.querySelector('.wm-window.focused:not([hidden]) .wm-title')?.textContent ?? '';
    if (focus.textContent !== title) focus.textContent = title;
  };
  new MutationObserver(syncFocus).observe(desktop, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'], childList: true, characterData: true });
  const people = () => {
    const n = $('presence-list').querySelectorAll('.presence-pill').length;
    $('people-count').textContent = String(Math.max(1, n));
  };
  new MutationObserver(people).observe($('presence-list'), { childList: true, subtree: true });
  people();
  const inbox = () => {
    const n = $('inbox-count').textContent.trim() || '0';
    if ($('sb-inbox').dataset.count !== n) $('sb-inbox').dataset.count = n;
  };
  new MutationObserver(inbox).observe($('inbox-count'), { childList: true, characterData: true, subtree: true });
  inbox();
  const admin = () => {
    const hide = $('demo-lock-toggle').hidden && $('demo-reset').hidden;
    if ($('admin-row').hidden !== hide) $('admin-row').hidden = hide;
  };
  const adminWatch = new MutationObserver(admin);
  for (const id of ['demo-lock-toggle', 'demo-reset']) adminWatch.observe($(id), { attributes: true, attributeFilter: ['hidden'] });
  admin();
  // Popovers open under their status bar button.
  for (const pop of document.querySelectorAll('.sb-pop')) {
    pop.addEventListener('beforetoggle', event => {
      if (event.newState !== 'open') return;
      const button = document.querySelector(`[popovertarget="${pop.id}"]`);
      const rect = button.getBoundingClientRect();
      pop.style.right = Math.max(8, innerWidth - rect.right - 8) + 'px';
      closeDrawer();
    });
  }
}

export function mountDesktopShell() {
  hydrateIcons();
  mountClock();
  mountShortcuts();
  mountWelcome();
  mountDrawer();
  mountStatusBar();
}
