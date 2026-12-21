import { openWelcome, minimizeWelcome } from './desktop-shell.mjs';
import { createIcon, displayTitle, iconKey } from './desktop-icons.mjs';
import { keyLabel } from './desktop-keys.mjs';

/** What the full-screen button says where a page cannot go full screen (iPhone Safari). */
export const FULLSCREEN_UNAVAILABLE = 'This browser shows only videos full screen. On an iPhone, Share → Add to Home Screen opens the Desktop without Safari\'s bars.';

const $ = id => document.getElementById(id);

export function closeDesktopDock() {
  $('sidebar').classList.remove('dock-open');
  $('dock-toggle').setAttribute('aria-expanded', 'false');
}

export function mountDesktopDock({ getOs, canWrite, launchProcApp, launchDemoWorkspace,
  wmCommand, openLocalWorkspaceApp, openFileInWorkspace, focusAnyWindow, syncWindows, reportError = () => {},
  openConnectAgent = () => {}, openTerminal, openPrivately = () => null,
  openCustomize = null, openSharedRooms = null, toggleTheme = null, showDesktop = null, commands = () => [],
  getTour, setTour, setFocused, getWindows, onFullscreenToggle = () => {}, toggleLayout, toggleFollow }) {
  // "New Terminal" always opens a fresh terminal in the active scope (private or shared).
  $('open-local-shell').onclick = () => {
    setTour(false);
    void openTerminal({ forceNew: true }).catch(reportError);
  };
  if ($('open-pi')) $('open-pi').onclick = () => void launchProcApp('pi', { kind: 'tui', tty: { cols: 72, rows: 16, raw: true }, args: ['pi', '/mnt/shared'] });
  if ($('open-files')) $('open-files').onclick = () => { setTour(false); openLocalWorkspaceApp('local-files', 'File Explorer', 'file-explorer'); };
  if ($('open-preview')) $('open-preview').onclick = () => { setTour(false); openLocalWorkspaceApp('local-preview', 'Live Preview', 'live-preview'); };
  const openForksGallery = () => {
    setTour(false);
    closeDesktopDock();
    openLocalWorkspaceApp('local-forks-gallery', 'Remix Workspace', 'forks-gallery');
  };
  if (typeof window !== 'undefined') window.__tendrilOpenForks = () => $('open-forks')?.click();
  if ($('open-forks')) $('open-forks').onclick = openForksGallery;
  if ($('open-connect-agent')) $('open-connect-agent').onclick = () => openConnectAgent();
  if ($('open-connect-agent-side')) $('open-connect-agent-side').onclick = () => openConnectAgent();
  $('sidebar').addEventListener('click', event => {
    if (event.target.closest('button[id^="open-"]')) closeDesktopDock();
  });
  $('dock-toggle').onclick = () => {
    const open = $('sidebar').classList.toggle('dock-open');
    $('dock-toggle').setAttribute('aria-expanded', String(open));
  };
  function updateConfiguration(configuration) {
    if (!configuration?.page_url || !$('open-forks')) return;
    fetch(new URL('_tendril/forks', configuration.page_url), { credentials: 'same-origin', cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        const n = Array.isArray(data?.forks) ? data.forks.length : 0;
        const forksBtn = $('open-forks');
        if (n > 0 && forksBtn) {
          const nameEl = forksBtn.querySelector('.app-name');
          if (nameEl) nameEl.textContent = `Remix Workspace (${n})`;
          else forksBtn.textContent = `Remix Workspace (${n})`;
        }
      })
      .catch(() => {});
  }
  $('open-procs').onclick = () => {
    setTour(false);
    openLocalWorkspaceApp('local-procs', 'Process Manager', 'procs');
  };
  $('follow-toggle').onclick = toggleFollow;
  // The page already fills the window; full screen hides the browser too.
  document.addEventListener('fullscreenchange', () => {
    const on = Boolean(document.fullscreenElement);
    $('expand-deck').title = on ? 'Exit full screen' : 'Full screen';
    $('expand-deck').setAttribute('aria-pressed', String(on));
    onFullscreenToggle(on);
  });
  $('expand-deck').onclick = () => {
    if (document.fullscreenElement) void document.exitFullscreen?.();
    else if (document.fullscreenEnabled && document.documentElement.requestFullscreen) void document.documentElement.requestFullscreen().catch(reportError);
    // iPhone Safari shows only videos full screen; a Home Screen web app opens without its bars.
    else void import('./desktop-design.mjs').then(({ toast }) => toast(FULLSCREEN_UNAVAILABLE, { tone: 'info' }));
  };
  $('open-tour').onclick = () => {
    setTour(false);
    if ($('welcome').hidden) openWelcome(); else minimizeWelcome();
  };
  const triggerDemo = () => {
    minimizeWelcome();
    void launchDemoWorkspace();
  };
  if ($('launch-demo')) $('launch-demo').onclick = triggerDemo;
  if ($('deck-open-shell')) $('deck-open-shell').onclick = () => $('open-local-shell')?.click();
  if ($('tour-palette')) $('tour-palette').onclick = () => void openPalette();
  for (const card of document.querySelectorAll('[data-quick-exp]')) {
    card.addEventListener('click', () => {
      const target = card.getAttribute('data-quick-exp');
      const wins = getWindows();
      if (target === 'connect') {
        openConnectAgent();
      } else if (target === 'pi') {
        const existing = wins.find(w => w.appName === 'pi');
        if (existing) focusAnyWindow(existing);
        else $('open-pi')?.click();
      } else if (target === 'life') {
        const existing = wins.find(w => w.appName === 'life');
        if (existing) focusAnyWindow(existing);
        else $('open-life')?.click();
      } else if (target === 'shell') {
        $('open-local-shell')?.click();
      }
    });
  }

  // --- Quick Command Palette (Ctrl+K / Cmd+K) & Ctrl/Cmd+1..9 window switcher ---
  const paletteEl = $('cmd-palette');
  const paletteInput = $('palette-input');
  const paletteList = $('palette-list');
  let paletteItems = [];
  let paletteIdx = 0;

  let paletteSeq = 0;

  function buildStaticPaletteItems() {
    const launchers = [...document.querySelectorAll('#sidebar .dock-grid > button[id^="open-"]')]
      .filter(button => !button.hidden && !button.disabled);
    const appItem = button => ({
      cat: 'App',
      icon: button.querySelector('.app-icon')?.dataset?.icon || 'app',
      label: button.querySelector('.app-name')?.textContent?.trim() || button.textContent.trim(),
      hint: button.closest('.drawer-cat')?.querySelector('h3')?.textContent?.replace(/\s*\d+$/u, '').trim() || '',
      run: () => button.click(),
    });
    const items = launchers.map(appItem);
    // In a Shared VM an app opens shared; its "· private" row opens it in this browser instead
    for (const button of launchers) {
      const run = openPrivately(button);
      if (run) items.push({ ...appItem(button), label: appItem(button).label + ' · private', hint: 'Open privately', run });
    }
    const allWins = getWindows();
    if (openSharedRooms) items.push({ cat: 'Action', icon: 'rooms', label: 'Shared VMs · Join or Launch', hint: 'Multiplayer VM', run: () => openSharedRooms() });
    if (openCustomize) items.push({ cat: 'Action', icon: 'palette', label: 'Customize OS · Wallpaper, Theme & Name', hint: 'Appearance', run: () => openCustomize() });
    if (toggleTheme) items.push({ cat: 'Action', icon: 'palette', label: 'Toggle Dark / Light Theme', hint: 'Theme', run: () => toggleTheme() });
    // What the status bar keeps in popovers (session, agent, trust, time travel) is one search away here.
    try { items.push(...commands().filter(Boolean)); } catch (error) { reportError(error); }
    if (allWins.length > 0 && showDesktop) items.push({ cat: 'Action', icon: 'home', label: 'Show Desktop (Minimize all windows)', hint: 'Windows', run: () => showDesktop() });
    if (allWins.length > 1 && toggleLayout) items.push({ cat: 'Action', icon: 'app', label: 'Switch Side-by-Side / Focus Layout', hint: 'Layout', run: () => toggleLayout() });
    items.push({ cat: 'Help', icon: 'home', label: 'Welcome to Chronolog OS', hint: '', run: () => openWelcome() });
    allWins.forEach((w, idx) => {
      items.push({ cat: 'Window', icon: iconKey(w), label: displayTitle(w), hint: idx < 9 ? keyLabel(`Alt+${idx + 1}`) : w.kind, run: () => focusAnyWindow(w) });
    });
    return items;
  }

  function renderPalette() {
    const q = paletteInput.value.trim().toLowerCase();
    const filtered = q
      ? paletteItems.filter(i => `${i.cat} ${i.label} ${i.hint}`.toLowerCase().includes(q))
      : paletteItems;
    paletteIdx = Math.max(0, Math.min(paletteIdx, filtered.length - 1));
    if (filtered.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'palette-empty';
      empty.textContent = `No apps, windows, or files match “${paletteInput.value.trim()}”.`;
      paletteList.replaceChildren(empty);
      return;
    }
    paletteList.replaceChildren(...filtered.slice(0, 24).map((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `palette-item${idx === paletteIdx ? ' selected' : ''}`;
      const ico = createIcon(item.icon || 'app', item.label);
      const cat = document.createElement('span');
      cat.className = 'palette-cat';
      cat.textContent = item.cat;
      const lbl = document.createElement('span');
      lbl.className = 'palette-label';
      lbl.textContent = item.label;
      const hint = document.createElement('span');
      hint.className = 'palette-hint';
      hint.textContent = item.hint;
      btn.append(ico, lbl, cat, hint);
      btn.onclick = () => {
        closePalette();
        if (item.cat !== 'Help' && !item.keepWelcome) minimizeWelcome();
        item.run();
      };
      return btn;
    }));
    paletteList.querySelector('.palette-item.selected')?.scrollIntoView?.({ block: 'nearest' });
  }

  function openPalette() {
    const seq = ++paletteSeq;
    paletteEl.hidden = false;
    // A modal: the desktop behind it takes no focus or clicks (desktop-a11y.mjs keeps Tab inside).
    $('computer-chassis').inert = true;
    paletteInput.value = '';
    paletteIdx = 0;
    paletteItems = buildStaticPaletteItems();
    renderPalette();
    paletteInput.focus();
    const os = getOs();
    if (!os) return;
    void os.tree('/shared').walk(3).then(files => {
      if (seq !== paletteSeq || paletteEl.hidden) return;
      const fileItems = [];
      for (const f of files) {
        if (f.kind === 'file') {
          fileItems.push({ cat: 'File', icon: 'folder', label: f.path, hint: `${f.size} B`, run: () => void openFileInWorkspace(f.path) });
        }
      }
      if (fileItems.length > 0) {
        paletteItems = [...paletteItems, ...fileItems];
        renderPalette();
      }
    }).catch(() => {});
  }

  function closePalette() {
    paletteEl.hidden = true;
    $('computer-chassis').inert = false;
    $('open-palette').focus();
  }

  $('open-palette').onclick = () => void openPalette();
  paletteEl.addEventListener('click', ev => { if (ev.target === paletteEl) closePalette(); });
  paletteInput.addEventListener('input', () => { paletteIdx = 0; renderPalette(); });
  paletteInput.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') { ev.preventDefault(); closePalette(); return; }
    const buttons = paletteList.querySelectorAll('.palette-item');
    if (ev.key === 'ArrowDown') { ev.preventDefault(); paletteIdx = Math.min(buttons.length - 1, paletteIdx + 1); renderPalette(); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); paletteIdx = Math.max(0, paletteIdx - 1); renderPalette(); }
    else if (ev.key === 'Enter' && buttons[paletteIdx]) { ev.preventDefault(); buttons[paletteIdx].click(); }
  });

  // Ctrl/⌘+K and Alt+1…9 are registered with the other Desktop keys (desktop-a11y.mjs).
  const togglePalette = () => { if (paletteEl.hidden) void openPalette(); else closePalette(); };

  return { updateConfiguration, togglePalette };
}
